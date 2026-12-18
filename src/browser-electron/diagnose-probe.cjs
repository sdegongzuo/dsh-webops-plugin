/**
 * 运行检查的只读探测。返回值里只有 ok / failed / 未测 和我们自己的症状词。
 * 页面树、截图像素和请求地址在这里丢掉，不进入回执。
 */

const UNTESTED = { cdp: '未测', page: '未测', ax: '未测', screenshot: '未测', network: '未测' }

function symptomOf(error) {
  const message = String(error?.message ?? error).toLowerCase()
  if (message.includes('unresponsive')) return 'main thread unresponsive'
  if (message.includes('dialog')) return 'javascript dialog'
  if (message.includes('renderer gone') || message.includes('crashed')) return 'renderer gone'
  if (message.includes('slow load') || message.includes('timed out') || message.includes('timeout')) return 'slow load'
  if (message.includes('detached') || message.includes('disconnected')) return 'debugger detached'
  if (message.includes('destroyed') || message.includes('unknown tab')) return 'target destroyed'
  return undefined
}

function withTimeout(work, timeoutMs) {
  return Promise.race([
    work,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('slow load')), timeoutMs)),
  ])
}

async function probeTab(send, timeoutMs = 700) {
  if (typeof send !== 'function') return { caps: { ...UNTESTED } }
  const caps = { ...UNTESTED }
  let symptom
  const once = (method, params) => withTimeout(send(method, params), timeoutMs)
  try {
    const result = await once('Runtime.evaluate', { expression: '1', returnByValue: true })
    const ok = result?.result?.value === 1
    caps.cdp = ok ? 'ok' : 'failed'
    caps.page = caps.cdp
  } catch (error) {
    caps.cdp = 'failed'
    caps.page = 'failed'
    symptom = symptomOf(error)
  }
  if (caps.page !== 'ok') return { caps, ...(symptom === undefined ? {} : { symptom }) }
  caps.ax = await flag(once, 'Accessibility.getFullAXTree', {}, value => Array.isArray(value?.nodes))
  caps.screenshot = await flag(once, 'Page.captureScreenshot', { format: 'png', fromSurface: false }, value => typeof value?.data === 'string' && value.data.length > 0)
  caps.network = await probeNetwork(once)
  return { caps }
}

async function flag(once, method, params, accept) {
  try {
    const value = await once(method, params)
    return accept(value) ? 'ok' : 'failed'
  } catch (error) {
    return symptomOf(error) === 'slow load' ? 'failed' : 'failed'
  }
}

async function probeNetwork(once) {
  try {
    await once('Network.enable', { maxPostDataSize: 0 })
    try {
      await once('Network.disable', {})
    } catch {
      return 'failed'
    }
    return 'ok'
  } catch {
    return 'failed'
  }
}

/**
 * 点选命中。坐标只用于这次 CDP 调用，不出现在返回值里。
 * iframe、shadow、canvas 直接失败。
 */
async function describePick(send, x, y) {
  if (typeof send !== 'function' || !Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: 'miss' }
  const kind = await pageKind(send, x, y)
  if (kind !== 'element') return { ok: false, reason: kind }
  const tree = await send('Page.getFrameTree', {})
  const main = tree?.frameTree?.frame?.id
  const located = await send('DOM.getNodeForLocation', { x, y })
  const backendNodeId = located?.backendNodeId
  const frameId = located?.frameId
  if (typeof backendNodeId !== 'number') return { ok: false, reason: 'miss' }
  if (typeof main === 'string' && typeof frameId === 'string' && frameId !== main) return { ok: false, reason: 'iframe' }
  const described = await send('DOM.describeNode', { backendNodeId })
  const nodeName = typeof described?.node?.nodeName === 'string' ? described.node.nodeName : ''
  if (nodeName === 'IFRAME' || nodeName === 'FRAME') return { ok: false, reason: 'iframe' }
  if (nodeName === 'CANVAS') return { ok: false, reason: 'canvas' }
  if (described?.node?.shadowRootType !== undefined) return { ok: false, reason: 'shadow' }
  return { ok: true, backendNodeId, nodeName }
}

async function pageKind(send, x, y) {
  const expression = `(() => { const el = document.elementFromPoint(${x}, ${y}); if (!el) return 'miss'; const tag = el.tagName; if (tag === 'IFRAME' || tag === 'FRAME') return 'iframe'; if (tag === 'CANVAS') return 'canvas'; const root = el.getRootNode && el.getRootNode(); if (root && root.host) return 'shadow'; return 'element'; })()`
  const result = await send('Runtime.evaluate', { expression, returnByValue: true })
  const value = result?.result?.value
  return value === 'iframe' || value === 'canvas' || value === 'shadow' || value === 'miss' ? value : 'element'
}

module.exports = { probeTab, describePick }
