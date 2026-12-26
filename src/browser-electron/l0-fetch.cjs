const { resolveEgress } = require('./egress-proxy.cjs')
const { decodeFetchText } = require('./fetch-decode.cjs')

const MAX_FETCH_REDIRECTS = 20
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const FETCH_HEADER_NAME_RE = /^[\w-]+$/
const FETCH_FORBIDDEN_HEADER_RE = /^(cookie|authorization|host|content-length|connection|proxy-.*|sec-.*)$/i
const VALID_FETCH_CACHE_MODES = new Set(['default', 'no-store', 'reload'])

function validateFetchCache(rawCache) {
  if (rawCache === undefined) return undefined
  if (typeof rawCache !== 'string' || !VALID_FETCH_CACHE_MODES.has(rawCache)) {
    const error = new Error('ops.fetch cache 仅支持 default、no-store 或 reload。')
    error.code = 'BROWSER_INVALID_PARAMS'
    throw error
  }
  return rawCache
}

/** 与 src/browser/fetch-types.ts 的 validateFetchHeaders 保持同一黑白名单与字符规则。 */
function validateFetchHeaders(rawHeaders) {
  if (rawHeaders === undefined || rawHeaders === null || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return {}
  const headers = {}
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (!FETCH_HEADER_NAME_RE.test(key) || FETCH_FORBIDDEN_HEADER_RE.test(key)
      || typeof value !== 'string' || /[\r\n]/.test(value)) {
      const error = new Error('ops.fetch 请求头不受支持，请使用浏览器现有会话。')
      error.code = 'BROWSER_INVALID_PARAMS'
      throw error
    }
    headers[key] = value
  }
  return headers
}

/** 流式读取并在累计字节超过 maxBytes 时立即取消流，避免主进程全量缓冲大响应。 */
async function readBoundedBody(response, maxBytes) {
  const stream = response.body
  if (stream === null || stream === undefined) return { buffer: Buffer.alloc(0), bytes: 0, retained: 0, truncated: false }
  const chunks = []
  let retained = 0
  let bytes = 0
  let truncated = false
  if (typeof stream.getReader === 'function') {
    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined || value === null) continue
        const part = Buffer.from(value)
        bytes += part.length
        if (retained < maxBytes) {
          const keep = part.subarray(0, maxBytes - retained)
          chunks.push(keep)
          retained += keep.length
        }
        if (bytes > maxBytes) {
          truncated = true
          try { await reader.cancel() } catch { }
          break
        }
      }
    } finally {
      try { reader.releaseLock() } catch { }
    }
  } else if (typeof stream[Symbol.asyncIterator] === 'function') {
    for await (const value of stream) {
      const part = Buffer.from(value)
      bytes += part.length
      if (retained < maxBytes) {
        const keep = part.subarray(0, maxBytes - retained)
        chunks.push(keep)
        retained += keep.length
      }
      if (bytes > maxBytes) {
        truncated = true
        if (typeof stream.destroy === 'function') stream.destroy()
        break
      }
    }
  } else {
    const part = Buffer.from(await response.arrayBuffer())
    bytes = part.length
    truncated = bytes > maxBytes
    const kept = part.subarray(0, maxBytes)
    retained = kept.length
    chunks.push(kept)
  }
  return { buffer: Buffer.concat(chunks), bytes, retained, truncated }
}

function assertFetchableUrl(rawUrl, label) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    const error = new Error(`${label}: invalid URL ${String(rawUrl)}`)
    error.errorCode = 'L0_FETCH_FAILED'
    throw error
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const error = new Error(label === 'unsupported URL scheme' ? 'unsupported URL scheme' : `unsupported URL scheme: ${parsed.protocol}`)
    error.errorCode = 'L0_FETCH_FAILED'
    throw error
  }
  if (parsed.username || parsed.password) {
    const error = new Error(`${label}: credentials in URL are not allowed`)
    error.errorCode = 'L0_FETCH_FAILED'
    throw error
  }
  return parsed.href
}

async function cancelBodyQuietly(response) {
  try {
    if (response.body && typeof response.body.cancel === 'function') await response.body.cancel()
  } catch { }
}

/** Electron session.fetch 在 redirect: manual 下遇到 3xx 会直接抛 Redirect was cancelled；改用 net.request 读取单跳 redirect 目标后 abort。 */
function probeRedirectWithNetRequest({ netModule, targetSession, url, method, headers, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    const req = netModule.request({
      url,
      method,
      session: targetSession,
      redirect: 'manual',
    })
    for (const [key, value] of Object.entries(headers || {})) {
      req.setHeader(key, value)
    }
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      try { req.abort() } catch { }
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    const cleanup = () => {
      signal?.removeEventListener?.('abort', onAbort)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    req.on('redirect', (statusCode, _method, redirectUrl) => {
      if (settled) return
      settled = true
      cleanup()
      try { req.abort() } catch { }
      resolve({ status: statusCode, location: redirectUrl })
    })
    req.on('response', (response) => {
      if (settled) return
      settled = true
      cleanup()
      try { req.abort() } catch { }
      const rawLoc = response.headers?.location
      const location = Array.isArray(rawLoc) ? rawLoc[0] : (typeof rawLoc === 'string' ? rawLoc : null)
      resolve({ status: response.statusCode, location })
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
    req.end()
  })
}

/** 单条 L0 抓取：manual 逐跳重定向，每一跳重做协议检查与 resolveEgress 分流。 */
async function fetchElectronResource(options) {
  const { url, headers, method, maxBytes, signal, egressConfig, explicitEgress, egressManager, netModule } = options
  const resolve = options.resolveEgressFn ?? resolveEgress
  const methodName = method === 'HEAD' ? 'HEAD' : 'GET'
  let resolvedEgress
  try {
    const cache = validateFetchCache(options.cache)
    let currentUrl = assertFetchableUrl(url, 'unsupported URL scheme')
    for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop++) {
      const parsed = new URL(currentUrl)
      const resolved = resolve(egressConfig, { explicit: explicitEgress, url: currentUrl })
      resolvedEgress = resolved.name
      const targetSession = await egressManager.ensureSession(resolved)
      let response
      let status
      let location
      try {
        response = await targetSession.fetch(currentUrl, {
          method: methodName,
          headers,
          redirect: 'manual',
          signal,
          ...(cache !== undefined ? { cache } : {}),
        })
        status = response.status
        location = response.headers.get('location')
      } catch (fetchError) {
        const msg = fetchError instanceof Error ? fetchError.message : String(fetchError)
        if (!/redirect was cancelled/i.test(msg) || !netModule || typeof netModule.request !== 'function') {
          throw fetchError
        }
        const probed = await probeRedirectWithNetRequest({
          netModule, targetSession, url: currentUrl, method: methodName, headers, signal,
        })
        status = probed.status
        location = probed.location
        response = undefined
      }
      if (REDIRECT_STATUSES.has(status) && location !== null) {
        if (response !== undefined) await cancelBodyQuietly(response)
        if (hop === MAX_FETCH_REDIRECTS) {
          const error = new Error(`redirect limit exceeded (max ${String(MAX_FETCH_REDIRECTS)})`)
          error.errorCode = 'L0_FETCH_FAILED'
          throw error
        }
        let nextUrl
        try {
          nextUrl = new URL(location, parsed.href).href
        } catch {
          const error = new Error(`invalid redirect location: ${location}`)
          error.errorCode = 'L0_FETCH_FAILED'
          throw error
        }
        currentUrl = assertFetchableUrl(nextUrl, 'unsupported redirect URL')
        continue
      }
      if (response === undefined) {
        const error = new Error('redirect response missing location header')
        error.errorCode = 'L0_FETCH_FAILED'
        throw error
      }
      const contentType = response.headers.get('content-type') || ''
      const contentLengthRaw = response.headers.get('content-length')
      const contentLength = contentLengthRaw !== null && /^\d+$/.test(contentLengthRaw.trim()) ? Number(contentLengthRaw.trim()) : undefined
      const { buffer, bytes: readBytes, retained, truncated } = await readBoundedBody(response, maxBytes)
      // 截断后 readBytes 受网络分块大小影响不稳定；优先返回 Content-Length，否则退回实际保留字节数 retained。
      const bytes = truncated
        ? (contentLength !== undefined && Number.isSafeInteger(contentLength) ? contentLength : retained)
        : readBytes
      const textLike = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|xhtml\+xml)|image\/svg)/i.test(contentType)
      const selected = {}
      for (const name of ['content-type', 'content-length', 'location', 'last-modified', 'etag', 'cache-control', 'vary', 'content-language']) {
        const value = response.headers.get(name)
        if (value !== null) selected[name] = value
      }
      return {
        url, finalUrl: currentUrl, status: response.status, ok: response.ok, contentType,
        bytes, truncated, ...(truncated ? { retained_bytes: retained } : {}), headers: selected, egress: resolvedEgress,
        ...(textLike ? { text: decodeFetchText(buffer, contentType) } : { base64: buffer.toString('base64') }),
      }
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    return {
      url, ok: false, error: message,
      ...(resolvedEgress !== undefined ? { egress: resolvedEgress } : {}),
      errorCode: error?.errorCode ?? (error?.code === 'BROWSER_INVALID_PARAMS'
        ? 'BROWSER_INVALID_PARAMS'
        : /unsupported .*URL scheme/i.test(message) ? 'L0_FETCH_FAILED' : 'NETWORK_ERROR'),
    }
  }
}

module.exports = {
  MAX_FETCH_REDIRECTS,
  REDIRECT_STATUSES,
  assertFetchableUrl,
  cancelBodyQuietly,
  fetchElectronResource,
  probeRedirectWithNetRequest,
  readBoundedBody,
  validateFetchCache,
  validateFetchHeaders,
}
