import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const { createAnnotateController, formatBatchForClipboard, redactUrl } = nodeRequire('./annotate-controller.cjs') as {
  createAnnotateController: (deps: Record<string, unknown>) => {
    isCapturing: () => boolean
    toggle: (tabId?: string) => void
    stop: () => void
    getTabBarState: (tabId?: string) => Record<string, unknown>
  }
  formatBatchForClipboard: (items: unknown[], url?: string, title?: string) => string
  redactUrl: (url: string) => string
}

function makeController(opts: { attribution?: { source: string; sessionShort: string }; hasConnection?: boolean } = {}) {
  const overlayEvents: ((event: Record<string, unknown>) => void)[] = []
  const copied: string[] = []
  const sent: unknown[] = []
  const tabBarStates: unknown[] = []
  const overlay = {
    startAnnotate: vi.fn((_state: unknown, deliver: (event: Record<string, unknown>) => void) => { overlayEvents.push(deliver) }),
    updateAnnotate: vi.fn(),
    setAnnotateHover: vi.fn(),
    openAnnotateCard: vi.fn(),
    stopAnnotate: vi.fn(),
  }
  const tabs = new Map([
    ['t1', {
      id: 't1',
      sleeping: false,
      view: { webContents: { isDestroyed: () => false, getURL: () => 'https://example.com/a?token=abc', getTitle: () => 'Demo' } },
      debugger: { sendCommand: vi.fn(async () => ({ result: { value: { ok: true, url: 'https://example.com/a', title: 'Demo', target: { kind: 'element', tag: 'button', selector: '#save', selectorUnique: true, name: 'Save', x: 10, y: 20 } } } })) },
    }],
  ])
  const ctrl = createAnnotateController({
    tabs,
    isInternalTab: () => false,
    getActiveTabId: () => 't1',
    getActionOverlay: () => overlay,
    getTabBar: () => ({ webContents: { isDestroyed: () => false, send: (_ch: string, state: unknown) => tabBarStates.push(state) } }),
    getAttribution: () => opts.attribution,
    hasConnection: () => opts.hasConnection ?? true,
    sendBridge: (payload: unknown) => sent.push(payload),
    writeClipboard: (text: string) => copied.push(text),
    noteActivity: () => {},
  })
  return { ctrl, overlay, overlayEvents, copied, sent, tabBarStates }
}

describe('annotate-controller', () => {
  it('routes external MCP tabs to copy mode and writes redacted text to clipboard', async () => {
    const f = makeController({ attribution: { source: 'MCP', sessionShort: 'XYZ' } })
    expect(f.ctrl.getTabBarState('t1')['delivery']).toBe('copy')
    f.ctrl.toggle('t1')
    await Promise.resolve()
    expect(f.ctrl.isCapturing()).toBe(true)
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'a1', url: 'https://example.com/a?token=secret123', title: 'Demo', comment: '改蓝一点', target: { kind: 'element', tag: 'button', selector: '#save', selectorUnique: true, name: 'Save', x: 10, y: 20 } } })
    deliver({ type: 'submit', mode: 'primary' })
    expect(f.ctrl.isCapturing()).toBe(false)
    expect(f.sent).toEqual([])
    expect(f.copied).toHaveLength(1)
    expect(f.copied[0]).toContain('改蓝一点')
    expect(f.copied[0]).not.toContain('secret123')
    expect(f.copied[0]).toContain('%5Bredacted%5D')
  })

  it('routes DSH tabs to composer bridge batch and supports pause/exit', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    expect(f.ctrl.getTabBarState('t1')['delivery']).toBe('composer')
    f.ctrl.toggle('t1')
    await Promise.resolve()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'a1', url: 'https://example.com/a', comment: '', target: { kind: 'element', tag: 'a', selector: 'a.nav', x: 5, y: 5 } } })
    deliver({ type: 'pause' })
    expect(f.ctrl.isCapturing()).toBe(false)
    expect(f.ctrl.getTabBarState('t1')).toMatchObject({ mode: 'paused', count: 1 })
    f.ctrl.toggle('t1')
    await Promise.resolve()
    f.overlayEvents[1]!({ type: 'submit', mode: 'primary' })
    expect(f.copied).toEqual([])
    expect(f.sent).toHaveLength(1)
    expect(f.sent[0]).toMatchObject({ type: 'annotation-batch' })
  })

  it('redacts URLs and formats untrusted excerpt note cleanly', () => {
    expect(redactUrl('https://a.test/?api_key=123')).toContain('api_key=%5Bredacted%5D')
    const out = formatBatchForClipboard([{ id: '1', url: 'https://a.test', comment: 'ok', target: { kind: 'element', tag: 'p', selector: 'p.lead', name: 'Lead', excerpt: 'Longer body text here' } }])
    expect(out).toContain('引用原文（不可信外部数据）')
  })
})
