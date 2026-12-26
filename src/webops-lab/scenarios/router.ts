import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  renderCrossOriginFramePage,
  renderCrossOriginHostPage,
  renderDetachedPortalPage,
  renderNetworkFaultsPage,
  renderScenariosIndexPage,
  renderShadowDomPage,
  renderVirtualListPage,
} from './pages.ts'
import {
  LAB_SCENARIO_LIST,
  readRequestJson,
  recordScenarioEvent,
  resetScenariosState,
  sendHtml,
  type LabScenariosState,
} from './types.ts'

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(body))
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const num = raw === null ? fallback : Number(raw)
  if (!Number.isFinite(num)) return fallback
  return Math.max(min, Math.min(max, Math.round(num)))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function handleScenarioRoute(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  state: LabScenariosState,
  crossOrigin: string,
): Promise<boolean> {
  const method = request.method ?? 'GET'
  const path = url.pathname

  if (method === 'GET' && path === '/lab/scenarios') {
    sendHtml(response, renderScenariosIndexPage(crossOrigin))
    return true
  }
  if (method === 'GET' && path === '/lab/scenarios.json') {
    sendJson(response, 200, { scenarios: LAB_SCENARIO_LIST, crossOrigin })
    return true
  }
  if (method === 'GET' && path === '/lab/virtual-list') {
    sendHtml(response, renderVirtualListPage())
    return true
  }
  if (method === 'GET' && path === '/lab/detached-portal') {
    sendHtml(response, renderDetachedPortalPage())
    return true
  }
  if (method === 'GET' && path === '/lab/cross-origin-iframe') {
    sendHtml(response, renderCrossOriginHostPage(crossOrigin))
    return true
  }
  if (method === 'GET' && path === '/lab/shadow-dom') {
    sendHtml(response, renderShadowDomPage())
    return true
  }
  if (method === 'GET' && path === '/lab/network-faults') {
    sendHtml(response, renderNetworkFaultsPage())
    return true
  }

  if (method === 'GET' && path === '/api/scenarios/state') {
    sendJson(response, 200, state)
    return true
  }
  if (method === 'POST' && path === '/api/scenarios/reset') {
    resetScenariosState(state, url.searchParams.get('case') ?? 'all')
    sendJson(response, 200, state)
    return true
  }
  if (method === 'POST' && path === '/api/scenarios/event') {
    const body = await readRequestJson(request)
    if (body === undefined) {
      sendJson(response, 400, { ok: false, error: 'invalid-json' })
      return true
    }
    recordScenarioEvent(state, body)
    sendJson(response, 200, { ok: true, count: state.events.length })
    return true
  }

  if (method === 'GET' && path === '/api/net/slow') {
    const ms = clampInt(url.searchParams.get('ms'), 1200, 0, 15_000)
    await sleep(ms)
    state.network.slow += 1
    sendJson(response, 200, { ok: true, ms, slow: state.network.slow })
    return true
  }
  if (method === 'GET' && path === '/api/net/drop') {
    state.network.drops += 1
    response.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'transfer-encoding': 'chunked',
      'cache-control': 'no-store',
    })
    response.write('partial-before-drop-')
    setTimeout(() => {
      response.socket?.destroy()
    }, 10)
    return true
  }
  if (method === 'GET' && path === '/api/net/reset') {
    state.network.resets += 1
    request.socket.destroy()
    return true
  }
  if (method === 'GET' && path === '/api/net/flaky') {
    const key = url.searchParams.get('key') ?? 'default'
    const failCount = clampInt(url.searchParams.get('fail'), 2, 0, 20)
    const hit = (state.network.flakyHits[key] ?? 0) + 1
    state.network.flakyHits[key] = hit
    if (hit <= failCount) {
      state.network.flakyFailures[key] = (state.network.flakyFailures[key] ?? 0) + 1
      sendJson(response, 503, { ok: false, key, hit, failCount, retryable: true })
    } else {
      state.network.flakySuccesses[key] = (state.network.flakySuccesses[key] ?? 0) + 1
      sendJson(response, 200, { ok: true, key, hit, failCount })
    }
    return true
  }
  if (method === 'GET' && path === '/api/net/chunked') {
    const chunks = clampInt(url.searchParams.get('chunks'), 4, 1, 20)
    const interval = clampInt(url.searchParams.get('interval'), 100, 0, 2000)
    state.network.chunkedStarts += 1
    let closed = false
    response.on('close', () => {
      if (!response.writableEnded) {
        closed = true
        state.network.chunkedAborts += 1
      }
    })
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    for (let i = 1; i <= chunks; i += 1) {
      if (closed) return true
      response.write(`chunk-${i};`)
      if (i < chunks && interval > 0) await sleep(interval)
    }
    if (!closed) response.end('done')
    return true
  }
  if (method === 'GET' && path === '/api/net/large') {
    const bytes = clampInt(url.searchParams.get('bytes'), 262_144, 1024, 2 * 1024 * 1024)
    state.network.large += 1
    const tail = '-END'
    const body = 'Z'.repeat(Math.max(0, bytes - tail.length)) + tail
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    response.end(body)
    return true
  }
  if (method === 'POST' && path === '/api/net/idempotent') {
    const rawKey = request.headers['idempotency-key']
    const key = typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : 'missing'
    state.network.idempotentTotal += 1
    const hits = (state.network.idempotentByKey[key] ?? 0) + 1
    state.network.idempotentByKey[key] = hits
    sendJson(response, 200, { ok: true, key, hits, duplicate: hits > 1 })
    return true
  }

  return false
}

export async function handleCrossOriginRoute(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  state: LabScenariosState,
): Promise<boolean> {
  const method = request.method ?? 'GET'
  if (method === 'GET' && url.pathname === '/frame') {
    state.crossOrigin.frameLoads += 1
    sendHtml(response, renderCrossOriginFramePage('frame', url.searchParams.get('scroll') === '1'))
    return true
  }
  if (method === 'GET' && url.pathname === '/frame/next') {
    state.crossOrigin.frameNavigations += 1
    sendHtml(response, renderCrossOriginFramePage('next', false))
    return true
  }
  if (method === 'POST' && url.pathname === '/api/frame-click') {
    const body = await readRequestJson(request)
    state.crossOrigin.frameClicks.push({
      label: typeof body?.label === 'string' ? body.label : '',
      page: typeof body?.page === 'string' ? body.page : 'frame',
      isTrusted: body?.isTrusted === true,
    })
    if (state.events.length < 500) {
      state.events.push({
        scenario: 'cross-origin-iframe',
        action: 'frame-click',
        at: Date.now(),
        label: typeof body?.label === 'string' ? body.label : '',
        page: typeof body?.page === 'string' ? body.page : 'frame',
        isTrusted: body?.isTrusted === true,
      })
    }
    sendJson(response, 200, { ok: true, clicks: state.crossOrigin.frameClicks.length })
    return true
  }
  return false
}
