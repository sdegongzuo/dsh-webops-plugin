import type { IncomingMessage, ServerResponse } from 'node:http'

export type LabScenarioId =
  | 'virtual-list'
  | 'detached-portal'
  | 'cross-origin-iframe'
  | 'shadow-dom'
  | 'network-faults'

export interface LabScenarioMeta {
  readonly id: LabScenarioId
  readonly path: string
  readonly title: string
  readonly summary: string
  readonly source: string
}

export const LAB_SCENARIO_LIST: readonly LabScenarioMeta[] = [
  {
    id: 'virtual-list',
    path: '/lab/virtual-list',
    title: '虚拟列表复用',
    summary: '500 条确定性数据复用固定 12 个 DOM 槽位，支持跳转与原地数据重排，检验 stale ref 与误写防护。',
    source: '沉淀自 step0/ref-identity 槽位复用与业务行变化用例',
  },
  {
    id: 'detached-portal',
    path: '/lab/detached-portal',
    title: 'Detached Portal',
    summary: '挂载在 body 末尾的瞬态固定浮层，支持 TTL 自动卸载、同名原地替换、点击外部关闭与 isTrusted 校验。',
    source: '沉淀自 .probes/.g14-client.js、.g15-widget.js 与 capabilities 瞬态门户',
  },
  {
    id: 'cross-origin-iframe',
    path: '/lab/cross-origin-iframe',
    title: '跨源 iframe',
    summary: '独立随机端口提供真正的跨源子框（OOIF），覆盖同名按钮碰撞、延迟挂载、框内滚动与框内导航。',
    source: '沉淀自 .probes/.probe-capabilities-fixture.mjs 与 e2e iframe 场景',
  },
  {
    id: 'shadow-dom',
    path: '/lab/shadow-dom',
    title: 'Shadow DOM',
    summary: '覆盖 open / nested-open / closed 三层影子根、Light DOM 同名按钮碰撞以及宿主原地重建。',
    source: '沉淀自 e2e/lib/fixture.mjs /shadow 与跨帧/影子用例',
  },
  {
    id: 'network-faults',
    path: '/lab/network-faults',
    title: '慢网 / 断连',
    summary: '覆盖可控延迟、半截断流、零字节 RST、前 N 次 503 抖动重试、分块流式、大响应体与幂等提交去重。',
    source: '沉淀自 step0/09 大响应与慢响应、e2e 网络失败与超时用例',
  },
]

export interface LabScenarioEvent {
  readonly scenario: string
  readonly action: string
  readonly at: number
  readonly [key: string]: unknown
}

export interface LabScenariosState {
  events: LabScenarioEvent[]
  virtualList: {
    confirms: Array<{ itemId: string; rowSlot: number; isTrusted: boolean }>
    replaced: number
  }
  portal: {
    opens: number
    confirms: Array<{ channel: string; mountId: number; isTrusted: boolean }>
    replaces: number
    expires: number
    rejected: number
  }
  crossOrigin: {
    frameLoads: number
    frameNavigations: number
    frameClicks: Array<{ label: string; isTrusted: boolean; page: string }>
    parentClicks: number
  }
  shadowDom: {
    clicks: Array<{ source: string; label: string; isTrusted: boolean }>
    inputs: Array<{ source: string; value: string }>
    rebuilds: number
  }
  network: {
    slow: number
    drops: number
    resets: number
    flakyHits: Record<string, number>
    flakyFailures: Record<string, number>
    flakySuccesses: Record<string, number>
    chunkedStarts: number
    chunkedAborts: number
    large: number
    idempotentTotal: number
    idempotentByKey: Record<string, number>
  }
}

export const MAX_SCENARIO_EVENTS = 500

export function emptyScenariosState(): LabScenariosState {
  return {
    events: [],
    virtualList: { confirms: [], replaced: 0 },
    portal: { opens: 0, confirms: [], replaces: 0, expires: 0, rejected: 0 },
    crossOrigin: { frameLoads: 0, frameNavigations: 0, frameClicks: [], parentClicks: 0 },
    shadowDom: { clicks: [], inputs: [], rebuilds: 0 },
    network: {
      slow: 0,
      drops: 0,
      resets: 0,
      flakyHits: {},
      flakyFailures: {},
      flakySuccesses: {},
      chunkedStarts: 0,
      chunkedAborts: 0,
      large: 0,
      idempotentTotal: 0,
      idempotentByKey: {},
    },
  }
}

export function resetScenariosState(state: LabScenariosState, caseName?: string): void {
  const empty = emptyScenariosState()
  if (caseName === undefined || caseName === 'all') {
    Object.assign(state, empty)
    return
  }
  if (caseName === 'virtual-list') state.virtualList = empty.virtualList
  else if (caseName === 'detached-portal') state.portal = empty.portal
  else if (caseName === 'cross-origin-iframe') state.crossOrigin = empty.crossOrigin
  else if (caseName === 'shadow-dom') state.shadowDom = empty.shadowDom
  else if (caseName === 'network-faults') state.network = empty.network
  if (caseName !== 'events') {
    state.events = state.events.filter(event => event.scenario !== caseName)
  } else {
    state.events = []
  }
}

export function recordScenarioEvent(state: LabScenariosState, raw: Record<string, unknown>): void {
  const scenario = typeof raw.scenario === 'string' ? raw.scenario : 'unknown'
  const action = typeof raw.action === 'string' ? raw.action : 'unknown'
  const event: LabScenarioEvent = { ...raw, scenario, action, at: Date.now() }
  if (state.events.length < MAX_SCENARIO_EVENTS) state.events.push(event)

  const isTrusted = raw.isTrusted === true
  if (scenario === 'virtual-list') {
    if (action === 'confirm') {
      state.virtualList.confirms.push({
        itemId: typeof raw.itemId === 'string' ? raw.itemId : '',
        rowSlot: typeof raw.rowSlot === 'number' ? raw.rowSlot : -1,
        isTrusted,
      })
    } else if (action === 'replace') {
      state.virtualList.replaced += 1
    }
  } else if (scenario === 'detached-portal') {
    if (action === 'open') state.portal.opens += 1
    else if (action === 'confirm') {
      state.portal.confirms.push({
        channel: typeof raw.channel === 'string' ? raw.channel : '',
        mountId: typeof raw.mountId === 'number' ? raw.mountId : 0,
        isTrusted,
      })
    } else if (action === 'replace') state.portal.replaces += 1
    else if (action === 'expire') state.portal.expires += 1
    else if (action === 'reject') state.portal.rejected += 1
  } else if (scenario === 'cross-origin-iframe') {
    if (action === 'parent-click') state.crossOrigin.parentClicks += 1
  } else if (scenario === 'shadow-dom') {
    if (action === 'click') {
      state.shadowDom.clicks.push({
        source: typeof raw.source === 'string' ? raw.source : 'unknown',
        label: typeof raw.label === 'string' ? raw.label : '',
        isTrusted,
      })
    } else if (action === 'input') {
      state.shadowDom.inputs.push({
        source: typeof raw.source === 'string' ? raw.source : 'unknown',
        value: typeof raw.value === 'string' ? raw.value : '',
      })
    } else if (action === 'rebuild') {
      state.shadowDom.rebuilds += 1
    }
  }
}

export function sendHtml(response: ServerResponse, html: string, status = 200): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(html)
}

export function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    request.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? parsed as Record<string, unknown>
          : undefined)
      } catch {
        resolve(undefined)
      }
    })
    request.on('error', () => resolve(undefined))
  })
}
