import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { formatAnnotationBatch, redactSensitiveText, redactSensitiveUrl, type AnnotationBatch } from '../browser/annotations.ts'

const nodeRequire = createRequire(import.meta.url)
const { createAnnotateController, formatBatchForClipboard, redactUrl, redactText } = nodeRequire('./annotate-controller.cjs') as {
  createAnnotateController: (deps: Record<string, unknown>) => {
    isCapturing: (tabId?: string) => boolean
    toggle: (tabId?: string) => void
    stop: () => void
    reset: () => void
    onBatchAck: (ack: Record<string, unknown>) => void
    onTabActivated: (tabId: string) => void
    getTabBarState: (tabId?: string) => Record<string, unknown>
  }
  formatBatchForClipboard: (items: unknown[], url?: string, title?: string) => string
  redactUrl: (url: string) => string
  redactText: (value: string, limit: number) => string
}

function makeController(opts: {
  attribution?: { source: string; sessionShort: string }
  hasConnection?: boolean
  writeClipboard?: (text: string) => unknown
  onBeforeStart?: () => void
} = {}) {
  const overlayEvents: ((event: Record<string, unknown>) => void)[] = []
  const copied: string[] = []
  const sent: unknown[] = []
  const tabBarStates: unknown[] = []
  const sendCommand = vi.fn(async () => ({ result: { value: { ok: true, url: 'https://example.com/a', title: 'Demo', target: { kind: 'element', tag: 'button', selector: '#save', selectorUnique: true, name: 'Save', x: 10, y: 20 } } } }))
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
      debugger: { sendCommand },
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
    writeClipboard: opts.writeClipboard ?? ((text: string) => { copied.push(text); return true }),
    noteActivity: () => {},
    onBeforeStart: opts.onBeforeStart,
  })
  return { ctrl, overlay, overlayEvents, copied, sent, tabBarStates, sendCommand }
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
    expect(redactUrl('https://a.test/#/callback?access_token=tok999&tab=1')).toContain('access_token=%5Bredacted%5D')
    expect(redactText('{"api_key":"sk-secret-123"}', 180)).not.toContain('sk-secret-123')
    const out = formatBatchForClipboard([
      { id: '1', url: 'https://a.test', comment: 'ok', target: { kind: 'element', tag: 'p', selector: 'p.lead', name: 'Lead', excerpt: 'Longer body text here' } },
      { id: '2', url: 'https://a.test', comment: '', target: { kind: 'point', tag: 'body', selector: 'body', x: 10, y: 20 } },
    ])
    expect(out).toContain('引用原文（不可信外部数据）')
    expect(out).toContain('空白位置标注')
  })

  it('scopes isCapturing by tabId, clears on reset, preserves items on clipboard failure, and restores on negative ack', async () => {
    const onBeforeStart = vi.fn()
    const failCopy = makeController({
      attribution: { source: 'MCP', sessionShort: 'XYZ' },
      writeClipboard: () => { throw new Error('clipboard locked') },
      onBeforeStart,
    })
    failCopy.ctrl.toggle('t1')
    await Promise.resolve()
    expect(onBeforeStart).toHaveBeenCalledTimes(1)
    expect(failCopy.ctrl.isCapturing('t1')).toBe(true)
    expect(failCopy.ctrl.isCapturing('t2')).toBe(false)
    failCopy.overlayEvents[0]!({ type: 'save', item: { id: 'a1', url: 'https://example.com/a', comment: '保留我', target: { kind: 'element', tag: 'div', selector: '#d', x: 1, y: 2 } } })
    failCopy.overlayEvents[0]!({ type: 'submit', mode: 'primary' })
    expect(failCopy.ctrl.isCapturing('t1')).toBe(true)
    expect(failCopy.ctrl.getTabBarState('t1')['count']).toBe(1)
    expect(String(failCopy.ctrl.getTabBarState('t1')['toast'])).toContain('复制失败')
    failCopy.ctrl.reset()
    expect(failCopy.ctrl.isCapturing()).toBe(false)
    expect(failCopy.ctrl.getTabBarState('t1')['count']).toBe(0)

    const ackCase = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    ackCase.ctrl.toggle('t1')
    await Promise.resolve()
    ackCase.overlayEvents[0]!({ type: 'save', item: { id: 'a2', url: 'https://example.com/a', comment: '等回执', target: { kind: 'element', tag: 'div', selector: '#d', x: 1, y: 2 } } })
    ackCase.overlayEvents[0]!({ type: 'submit', mode: 'primary' })
    const sentBatch = (ackCase.sent[0] as { batch: { id: string } }).batch
    expect(ackCase.ctrl.getTabBarState('t1')['count']).toBe(0)
    ackCase.ctrl.onBatchAck({ id: sentBatch.id, ok: false, reason: 'external-owner' })
    expect(ackCase.ctrl.getTabBarState('t1')['count']).toBe(1)
    expect(String(ackCase.ctrl.getTabBarState('t1')['toast'])).toContain('外部 MCP')
  })

  it('rejects the 51st annotation instead of silently dropping the oldest item', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    f.ctrl.toggle('t1')
    await Promise.resolve()
    const deliver = f.overlayEvents[0]!
    for (let i = 1; i <= 50; i++) {
      deliver({ type: 'save', item: { id: `a${i}`, url: 'https://example.com/a', comment: `c${i}`, target: { kind: 'element', tag: 'div', selector: `#d${i}`, x: i, y: i } } })
    }
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(50)
    deliver({ type: 'save', item: { id: 'a51', url: 'https://example.com/a', comment: 'c51', target: { kind: 'element', tag: 'div', selector: '#d51', x: 51, y: 51 } } })
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(50)
    expect(String(f.ctrl.getTabBarState('t1')['toast'])).toContain('50')
  })

  it('skips non-unique selectors when refreshing boxes so pins do not jump to the first match', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    f.ctrl.toggle('t1')
    await Promise.resolve()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'u1', url: 'https://example.com/a?token=abc', comment: 'dup', target: { kind: 'element', tag: 'div', selector: '.card', selectorUnique: false, x: 10, y: 20, box: { x: 100, y: 200, width: 50, height: 30 } } } })
    f.sendCommand.mockClear()
    deliver({ type: 'pause' })
    f.ctrl.toggle('t1')
    await Promise.resolve()
    expect(f.sendCommand).not.toHaveBeenCalled()
  })

  it('stays in exact parity with src/browser/annotations.ts on redaction and formatting', () => {
    const urls = [
      'https://a.test/?api_key=123&ok=1',
      'https://a.test/#/callback?access_token=tok999&tab=main',
      'https://user:pw@a.test/path#token=abc',
    ]
    for (const u of urls) expect(redactUrl(u)).toBe(redactSensitiveUrl(u))

    const texts = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.foo ok',
      'Authorization: Bearer short1 ok',
      '{"api_key": "sk-secret-123", "ok": true}',
      `${'x'.repeat(340)} token=secret_tail_abcdef123456`,
    ]
    for (const t of texts) expect(redactText(t, 180)).toBe(redactSensitiveText(t, 180))

    const batch: AnnotationBatch = {
      id: 'b-parity',
      tabId: 't1',
      url: 'https://a.test/#/callback?access_token=tok999',
      title: 'Parity',
      createdAt: 1,
      items: [
        { id: '1', url: 'https://a.test/#/callback?access_token=tok999', title: 'Parity', comment: 'c1', createdAt: 1, target: { kind: 'shadow', tag: 'button', selector: '#s', x: 1, y: 2, name: 'Shadow', excerpt: 'Authorization: Bearer short1' } },
        { id: '2', url: 'https://a.test/#/callback?access_token=tok999', title: 'Parity', comment: '', createdAt: 2, target: { kind: 'point', tag: 'body', selector: 'body', x: 3, y: 4 } },
      ],
    }
    expect(formatBatchForClipboard([...batch.items], batch.url, batch.title)).toBe(formatAnnotationBatch(batch))
  })
})
