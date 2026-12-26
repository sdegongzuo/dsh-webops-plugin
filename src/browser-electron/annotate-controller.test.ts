import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { formatAnnotationBatch, redactSensitiveText, redactSensitiveUrl, type AnnotationBatch } from '../browser/annotations.ts'

const nodeRequire = createRequire(import.meta.url)
const { createAnnotateController, formatBatchForClipboard, redactUrl, redactText } = nodeRequire('./annotate-controller.cjs') as {
  createAnnotateController: (deps: Record<string, unknown>) => {
    isCapturing: (tabId?: string) => boolean
    toggle: (tabId?: string) => void
    pause: () => void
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

const flush = () => new Promise<void>(resolve => { setTimeout(resolve, 0) })

function makeController(opts: {
  attribution?: { source: string; sessionShort: string }
  hasConnection?: boolean
  writeClipboard?: (text: string) => unknown
  onBeforeStart?: () => void
  captureEvidence?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  readFrameState?: (tabId: string) => Promise<Record<string, unknown> | null>
} = {}) {
  const overlayEvents: ((event: Record<string, unknown>) => void)[] = []
  const copied: string[] = []
  const sent: unknown[] = []
  const tabBarStates: unknown[] = []
  const sendCommand = vi.fn(async (): Promise<unknown> => ({ result: { value: { ok: true, url: 'https://example.com/a', title: 'Demo', target: { kind: 'element', tag: 'button', selector: '#save', selectorUnique: true, name: 'Save', x: 10, y: 20 } } } }))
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
    ...(opts.captureEvidence ? { captureEvidence: opts.captureEvidence } : {}),
    ...(opts.readFrameState ? { readFrameState: opts.readFrameState } : {}),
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
    expect(f.sent).toHaveLength(1)
    expect((f.sent[0] as { type: string; externalEvent?: boolean }).externalEvent).toBe(true)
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
      'Authorization: Basic dXNlcjpzZWNyZXRwYXNz ok',
      'Authorization: Digest username="u", response=deadbeef',
      'X-Auth: Token tok_123456',
      '{"api_key": "sk-secret-123", "ok": true}',
      `${'x'.repeat(340)} token=secret_tail_abcdef123456`,
    ]
    for (const t of texts) expect(redactText(t, 180)).toBe(redactSensitiveText(t, 180))

    const batch: AnnotationBatch = {
      id: 'b-parity',
      tabId: 't1',
      url: 'https://a.test/#/callback?access_token=tok999',
      title: 'Parity token=titleSecret',
      createdAt: 1,
      items: [
        { id: '1', url: 'https://a.test/#/callback?access_token=tok999', title: 'Parity token=itemTitleSecret', comment: 'c1', createdAt: 1, target: { kind: 'shadow', tag: 'button', selector: '#s[data-x="api_key=selectorSecret"]', x: 1, y: 2, name: 'Shadow Authorization: Basic bmFtZVNlY3JldA==', excerpt: 'Authorization: Bearer short1' } },
        { id: '2', url: 'https://a.test/#/callback?access_token=tok999', title: 'Parity', comment: '', createdAt: 2, target: { kind: 'point', tag: 'body', selector: 'body', x: 3, y: 4 } },
      ],
    }
    const clipboard = formatBatchForClipboard([...batch.items], batch.url, batch.title)
    expect(clipboard).toBe(formatAnnotationBatch(batch))
    for (const secret of ['titleSecret', 'itemTitleSecret', 'selectorSecret', 'bmFtZVNlY3JldA==']) {
      expect(clipboard).not.toContain(secret)
    }
  })

  it('auto-copies pending batch when ack reports no active consumer', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'a1', url: 'https://example.com/a?token=secret123', comment: '没有会话也能保留', target: { kind: 'element', tag: 'button', selector: '#save', x: 1, y: 2 } } })
    deliver({ type: 'submit', mode: 'primary' })
    const batch = (f.sent[0] as { batch: { id: string } }).batch
    f.ctrl.onBatchAck({ id: batch.id, ok: false, reason: 'no-consumer' })
    expect(f.copied).toHaveLength(1)
    expect(f.copied[0]).toContain('没有会话也能保留')
    expect(f.copied[0]).not.toContain('secret123')
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(0)
    expect(f.ctrl.isCapturing()).toBe(false)
    expect(String(f.ctrl.getTabBarState('t1')['toast'])).toContain('未找到活跃对话')

    const failing = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' }, writeClipboard: () => { throw new Error('clipboard locked') } })
    failing.ctrl.toggle('t1')
    await flush()
    failing.overlayEvents[0]!({ type: 'save', item: { id: 'a2', url: 'https://example.com/a', comment: '保留我', target: { kind: 'element', tag: 'div', selector: '#d', x: 1, y: 2 } } })
    failing.overlayEvents[0]!({ type: 'submit', mode: 'primary' })
    const failBatch = (failing.sent[0] as { batch: { id: string } }).batch
    failing.ctrl.onBatchAck({ id: failBatch.id, ok: false, reason: 'no-consumer' })
    expect(failing.ctrl.getTabBarState('t1')['count']).toBe(1)
    expect(String(failing.ctrl.getTabBarState('t1')['toast'])).toContain('批注已保留')
  })

  it('blocks resubmitting a restored merge over 50 items instead of truncating', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    for (let i = 1; i <= 50; i++) {
      deliver({ type: 'save', item: { id: `a${i}`, url: 'https://example.com/a', comment: `c${i}`, target: { kind: 'element', tag: 'div', selector: `#d${i}`, x: i, y: i } } })
    }
    deliver({ type: 'submit', mode: 'primary' })
    expect(f.sent).toHaveLength(1)
    const sentBatch = (f.sent[0] as { batch: { id: string } }).batch
    f.ctrl.toggle('t1')
    await flush()
    const deliver2 = f.overlayEvents[1]!
    deliver2({ type: 'save', item: { id: 'new1', url: 'https://example.com/a', comment: 'new1', target: { kind: 'element', tag: 'div', selector: '#new1', x: 1, y: 1 } } })
    deliver2({ type: 'save', item: { id: 'new2', url: 'https://example.com/a', comment: 'new2', target: { kind: 'element', tag: 'div', selector: '#new2', x: 2, y: 2 } } })
    f.ctrl.onBatchAck({ id: sentBatch.id, ok: false, reason: 'timeout' })
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(52)
    deliver2({ type: 'submit', mode: 'primary' })
    expect(f.sent).toHaveLength(1)
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(52)
    expect(String(f.ctrl.getTabBarState('t1')['toast'])).toContain('50')
  })

  it('refreshes boxes by annotation id when an earlier item is deleted mid-flight', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'a1', url: 'https://example.com/a?token=abc', comment: 'one', target: { kind: 'element', tag: 'div', selector: '#a', x: 1, y: 2, box: { x: 1, y: 1, width: 10, height: 10 } } } })
    deliver({ type: 'save', item: { id: 'a2', url: 'https://example.com/a?token=abc', comment: 'two', target: { kind: 'element', tag: 'div', selector: '#b', x: 3, y: 4, box: { x: 2, y: 2, width: 10, height: 10 } } } })
    f.ctrl.pause()
    let resolveCommand: ((value: unknown) => void) | undefined
    f.sendCommand.mockImplementationOnce(() => new Promise((resolve) => { resolveCommand = resolve }))
    f.ctrl.toggle('t1')
    await flush()
    deliver({ type: 'delete', id: 'a1' })
    resolveCommand?.({ result: { value: [{ x: 1, y: 1, width: 10, height: 10 }, { x: 99, y: 88, width: 20, height: 30 }] } })
    await flush()
    await flush()
    const payload = (f.overlay.startAnnotate as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[0] as { items: { id: string; target: { box?: { x: number } } }[] }
    expect(payload.items).toHaveLength(1)
    expect(payload.items[0]?.id).toBe('a2')
    expect(payload.items[0]?.target.box).toMatchObject({ x: 99, y: 88, width: 20, height: 30 })
  })

  it('ignores a stale pick result so rapid clicks keep the latest card', async () => {
    const f = makeController({ attribution: { source: 'DSH', sessionShort: 'AAA' } })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    let resolveFirst: ((value: unknown) => void) | undefined
    f.sendCommand
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(async () => ({ result: { value: { ok: true, url: 'https://example.com/b', title: 'B', target: { kind: 'element', tag: 'button', selector: '#b', x: 20, y: 20 } } } }))
    deliver({ type: 'pick', x: 10, y: 10 })
    deliver({ type: 'pick', x: 20, y: 20 })
    await flush()
    resolveFirst?.({ result: { value: { ok: true, url: 'https://example.com/a', title: 'A', target: { kind: 'element', tag: 'button', selector: '#a', x: 10, y: 10 } } } })
    await flush()
    const openCard = f.overlay.openAnnotateCard as unknown as { mock: { calls: [ { target: { x: number } } ][] } }
    expect(openCard.mock.calls).toHaveLength(1)
    expect(openCard.mock.calls[0]?.[0].target.x).toBe(20)
  })

  it('attaches captured evidence without leaking image base64 to overlay or clipboard, and reconciles stale items before submit', async () => {
    const baseFrame = { tabId: 't1', documentId: 'doc-1', url: 'https://example.com/a?token=%5Bredacted%5D', scrollX: 0, scrollY: 0, dpr: 1 }
    const captureEvidence = vi.fn(async () => ({
      frame: baseFrame,
      image: { data: 'SECRET_BASE64_PNG_DATA', mediaType: 'image/png', width: 80, height: 40, marks: [{ id: 'ev1', index: 1, box: { x: 1, y: 2, width: 80, height: 40 } }], frame: baseFrame },
      ax: '- button "Save"',
      evidenceStatus: { status: 'ok' },
    }))
    let currentFrame: Record<string, unknown> = { ...baseFrame, scrollY: 300 }
    const readFrameState = vi.fn(async () => currentFrame)
    const f = makeController({
      attribution: { source: 'DSH', sessionShort: 'AAA' },
      captureEvidence,
      readFrameState,
    })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'ev1', url: 'https://example.com/a?token=abc', comment: '看这个按钮', target: { kind: 'element', tag: 'button', selector: '#save', box: { x: 1, y: 2, width: 80, height: 40 }, x: 10, y: 20 } } })
    await flush()
    await flush()
    // Overlay never receives image base64 data
    const overlayUpdates = (f.overlay.updateAnnotate as unknown as { mock: { calls: unknown[][] } }).mock.calls
    for (const call of overlayUpdates) {
      expect(JSON.stringify(call[0])).not.toContain('SECRET_BASE64_PNG_DATA')
    }
    // Copy mode never leaks image base64
    deliver({ type: 'submit', mode: 'copy' })
    expect(f.copied).toHaveLength(1)
    expect(f.copied[0]).not.toContain('SECRET_BASE64_PNG_DATA')

    // Now test stale-scroll rejection on composer submit
    f.ctrl.toggle('t1')
    await flush()
    const deliver2 = f.overlayEvents[1]!
    deliver2({ type: 'save', item: { id: 'ev1', url: 'https://example.com/a?token=abc', comment: '滚走了', target: { kind: 'element', tag: 'button', selector: '#save', box: { x: 1, y: 2, width: 80, height: 40 }, x: 10, y: 20 } } })
    await flush()
    await flush()
    currentFrame = { ...baseFrame, scrollY: 300 }
    deliver2({ type: 'submit', mode: 'primary' })
    await flush()
    await flush()
    expect(f.sent).toHaveLength(1)
    const sentItem = (f.sent[0] as { batch: { items: Record<string, unknown>[] } }).batch.items[0]!
    expect(sentItem['image']).toBeUndefined()
    expect(sentItem['ax']).toBeUndefined()
    expect(sentItem['evidenceStatus']).toEqual({ status: 'rejected', reason: 'stale-scroll' })

    // Fresh frame keeps image and ax
    f.ctrl.toggle('t1')
    await flush()
    const deliver3 = f.overlayEvents[2]!
    deliver3({ type: 'save', item: { id: 'ev1', url: 'https://example.com/a?token=abc', comment: '没滚走', target: { kind: 'element', tag: 'button', selector: '#save', box: { x: 1, y: 2, width: 80, height: 40 }, x: 10, y: 20 } } })
    await flush()
    await flush()
    currentFrame = { ...baseFrame }
    deliver3({ type: 'submit', mode: 'primary' })
    await flush()
    await flush()
    expect(f.sent).toHaveLength(2)
    const freshItem = (f.sent[1] as { batch: { items: Record<string, unknown>[] } }).batch.items[0]!
    expect(freshItem['image']).toBeDefined()
    expect(freshItem['ax']).toBe('- button "Save"')
    expect(freshItem['evidenceStatus']).toEqual({ status: 'ok' })
  })

  it('ignores late captureEvidence result after reset or delete so no ghost items are written', async () => {
    let resolveCap: ((value: Record<string, unknown>) => void) | undefined
    const captureEvidence = vi.fn(() => new Promise<Record<string, unknown>>(resolve => { resolveCap = resolve }))
    const f = makeController({
      attribution: { source: 'DSH', sessionShort: 'AAA' },
      captureEvidence,
    })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'g1', url: 'https://example.com/a', comment: 'ghost', target: { kind: 'element', tag: 'button', selector: '#g', x: 1, y: 2 } } })
    f.ctrl.reset()
    resolveCap?.({
      frame: { tabId: 't1', documentId: 'doc-1' },
      image: { data: 'LATE', mediaType: 'image/png' },
      evidenceStatus: { status: 'ok' },
    })
    await flush()
    await flush()
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(0)
  })

  it('keeps clipboard copy fallback and emits externalEvent batch on non-DSH tabs', async () => {
    const f = makeController({
      attribution: { source: 'Claude', sessionShort: 'EXT' },
      captureEvidence: async () => ({
        frame: { tabId: 't1', documentId: 'doc-1', url: 'https://example.com/a', scrollX: 0, scrollY: 0, dpr: 1 },
        image: { data: 'iVBORw0KGgo=', mediaType: 'image/png', width: 10, height: 10 },
        ax: '- button "Save"',
        evidenceStatus: { status: 'ok' },
      }),
      readFrameState: async () => ({ tabId: 't1', documentId: 'doc-1', url: 'https://example.com/a', scrollX: 0, scrollY: 0, dpr: 1 }),
    })
    f.ctrl.toggle('t1')
    await flush()
    const deliver = f.overlayEvents[0]!
    deliver({ type: 'save', item: { id: 'ext1', url: 'https://example.com/a?token=sec1', comment: '外部批注', target: { kind: 'element', tag: 'button', selector: '#save', x: 1, y: 2 } } })
    await flush()
    await flush()
    deliver({ type: 'submit', mode: 'primary' })
    await flush()
    await flush()
    expect(f.copied).toHaveLength(1)
    expect(f.copied[0]).toContain('外部批注')
    expect(f.copied[0]).not.toContain('sec1')
    expect(f.sent).toHaveLength(1)
    const msg = f.sent[0] as { type: string; externalEvent?: boolean; batch: { items: Record<string, unknown>[] } }
    expect(msg.type).toBe('annotation-batch')
    expect(msg.externalEvent).toBe(true)
    expect(msg.batch.items[0]?.['ax']).toBe('- button "Save"')
    expect(msg.batch.items[0]?.['image']).toBeDefined()
    expect(f.ctrl.getTabBarState('t1')['count']).toBe(0)
  })
})
