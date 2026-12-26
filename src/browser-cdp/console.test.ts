import { describe, expect, it } from 'vitest'
import {
  CONSOLE_RESULT_MAX_CHARS,
  CONSOLE_RING_CAPACITY,
  CONSOLE_TEXT_MAX_CHARS,
  ConsoleCollector,
  normalizeTimestamp,
} from './console.ts'
import { CdpConnection } from './protocol.ts'
import type { CdpSocket } from './protocol.ts'

class EventSocket implements CdpSocket {
  closed = false
  readonly methods: string[] = []
  private readonly handlers = new Map<string, ((event: unknown) => void)[]>()

  send(data: string): void {
    const request = JSON.parse(data) as { id: number; method: string }
    this.methods.push(request.method)
    queueMicrotask(() => {
      this.dispatch('message', { data: JSON.stringify({ id: request.id, result: {} }) })
    })
  }

  close(): void {
    this.closed = true
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(listener)
    this.handlers.set(type, list)
  }

  emit(method: string, params: unknown): void {
    this.dispatch('message', { data: JSON.stringify({ method, params }) })
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of [...this.handlers.get(type) ?? []]) listener(event)
  }
}

function rtParams(timestampMicros: number, text: string, type = 'log', contextId = 1): Record<string, unknown> {
  return {
    type,
    timestamp: timestampMicros,
    executionContextId: contextId,
    args: [{ type: 'string', value: text }],
  }
}

function logParams(timestamp: number, text: string, source = 'javascript', level = 'error'): Record<string, unknown> {
  return { entry: { source, level, text, timestamp } }
}

async function enableAndReplay(socket: EventSocket, collector: ConsoleCollector, replay: () => void): Promise<void> {
  await collector.refresh({ timeoutMs: 100 })
  replay()
}

describe('ConsoleCollector', () => {
  it('survives three enable/replay rounds with exactly four distinct entries ([V13])', async () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'M1'))
    socket.emit('Runtime.consoleAPICalled', rtParams(1000_700, 'M2'))

    await enableAndReplay(socket, collector, () => {
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'M1'))
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_700, 'M2'))
    })
    socket.emit('Runtime.consoleAPICalled', rtParams(1000_900, 'M3'))

    await enableAndReplay(socket, collector, () => {
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'M1'))
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_700, 'M2'))
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_900, 'M3'))
    })
    socket.emit('Runtime.consoleAPICalled', rtParams(1001_200, 'M4'))

    await enableAndReplay(socket, collector, () => {
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'M1'))
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_700, 'M2'))
      socket.emit('Runtime.consoleAPICalled', rtParams(1000_900, 'M3'))
      socket.emit('Runtime.consoleAPICalled', rtParams(1001_200, 'M4'))
    })

    const result = collector.read({ limit: 50 })
    expect(result.entries.map(entry => entry.text)).toEqual(['M4', 'M3', 'M2', 'M1'])
    expect(result.buffered).toBe(4)
    expect(result.truncated).toBe(false)
  })

  it('dedupes a 1000-entry replay after 1500 realtime entries ([V24]) without any duplication', async () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    for (let index = 1; index <= 1500; index += 1) {
      socket.emit('Runtime.consoleAPICalled', rtParams(index * 1000 + 7, `msg-${index}`))
    }

    await enableAndReplay(socket, collector, () => {
      for (let index = 501; index <= 1500; index += 1) {
        socket.emit('Runtime.consoleAPICalled', rtParams(index * 1000 + 7, `msg-${index}`))
      }
    })

    const result = collector.read({ limit: 2000 })
    expect(result.buffered).toBe(1000)
    expect(result.entries.map(entry => entry.text)).toEqual(
      Array.from({ length: 1000 }, (_, offset) => `msg-${1500 - offset}`),
    )
    expect(new Set(result.entries.map(entry => entry.text)).size).toBe(1000)
  })

  it('clips the ring buffer to its capacity, dropping the oldest entries first', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    for (let index = 1; index <= CONSOLE_RING_CAPACITY + 5; index += 1) {
      socket.emit('Runtime.consoleAPICalled', rtParams(index * 1000 + 7, `msg-${index}`))
    }

    expect(collector.buffered).toBe(CONSOLE_RING_CAPACITY)
    const oldest = collector.read({ limit: CONSOLE_RING_CAPACITY }).entries.at(-1)
    const newest = collector.read({ limit: 1 }).entries[0]
    expect(oldest?.text).toBe('msg-6')
    expect(newest?.text).toBe(`msg-${CONSOLE_RING_CAPACITY + 5}`)
  })

  it('lets the [V39] truncation notice (timestamp=0) through the watermark exactly once', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Log.entryAdded', logParams(5000, 'boom'))
    socket.emit('Log.entryAdded', logParams(0, '2010 log entries are not shown.', 'other', 'info'))
    socket.emit('Log.entryAdded', logParams(0, '2010 log entries are not shown.', 'other', 'info'))
    socket.emit('Log.entryAdded', logParams(6000, 'after'))

    expect(collector.truncatedReplay).toBe(true)
    const texts = collector.read({ limit: 50 }).entries.map(entry => entry.text)
    expect(texts).toEqual(['after', '2010 log entries are not shown.', 'boom'])
    expect(texts.filter(text => text.includes('log entries are not shown'))).toHaveLength(1)
  })

  it('survives a detach/re-enable round after 3000 log entries: no duplicates, notice kept, buckets apart', async () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    for (let index = 1; index <= 3000; index += 1) {
      socket.emit('Log.entryAdded', logParams(index * 10, `log-${index}`))
    }
    socket.emit('Log.entryAdded', logParams(0, '2990 log entries are not shown.', 'other', 'info'))
    socket.emit('Runtime.consoleAPICalled', rtParams(30_000_000, 'from-runtime'))
    const before = collector.buffered

    await enableAndReplay(socket, collector, () => {
      for (let index = 2001; index <= 3000; index += 1) {
        socket.emit('Log.entryAdded', logParams(index * 10, `log-${index}`))
      }
      socket.emit('Log.entryAdded', logParams(0, '2990 log entries are not shown.', 'other', 'info'))
    })

    const result = collector.read({ limit: CONSOLE_RING_CAPACITY + 50 })
    expect(result.buffered).toBe(before)
    expect(new Set(result.entries.map(entry => entry.text)).size).toBe(result.entries.length)
    expect(result.entries.filter(entry => entry.text.includes('log entries are not shown'))).toHaveLength(1)
    expect(result.entries.some(entry => entry.text === 'from-runtime')).toBe(true)
  })

  it('keeps per-domain buckets independent: identical timestamps in different domains both survive', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1789289442861_960, 'from-runtime'))
    socket.emit('Log.entryAdded', logParams(1789289442861.96, 'from-log'))

    const entries = collector.read({ limit: 50 }).entries
    expect(entries.map(entry => entry.text).sort()).toEqual(['from-log', 'from-runtime'])
    expect(entries.map(entry => entry.source).sort()).toEqual(['log', 'runtime'])
    expect(Math.abs((entries[0]?.timestamp ?? 0) - (entries[1]?.timestamp ?? 0))).toBeLessThan(1)
  })

  it('drops the second of two same-bucket entries with an identical timestamp (documented side effect)', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'first'))
    socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'second'))

    expect(collector.read({ limit: 50 }).entries.map(entry => entry.text)).toEqual(['first'])
  })

  it('reads newest first and applies level and case-insensitive text filters', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000, 'Cache miss', 'log'))
    socket.emit('Runtime.consoleAPICalled', rtParams(2000, 'Failed to load', 'error'))
    socket.emit('Runtime.consoleAPICalled', rtParams(3000, 'Another error', 'error'))
    socket.emit('Log.entryAdded', logParams(4000, 'network hiccup', 'network', 'warning'))

    expect(collector.read({ limit: 2 }).entries.map(entry => entry.text)).toEqual(['network hiccup', 'Another error'])
    expect(collector.read({ limit: 50, level: 'ERROR' }).entries.map(entry => entry.text))
      .toEqual(['Another error', 'Failed to load'])
    expect(collector.read({ limit: 50, text: 'CACHE' }).entries.map(entry => entry.text)).toEqual(['Cache miss'])
    expect(collector.read({ limit: 50, text: 'nomatch' }).entries).toEqual([])
  })

  it('separates a limit cut from the text size budget — only one of them is fixed by a bigger limit', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    for (let index = 0; index < 25; index += 1) {
      const text = `${String(index).padStart(4, '0')}${'x'.repeat(CONSOLE_TEXT_MAX_CHARS - 4)}`
      socket.emit('Runtime.consoleAPICalled', rtParams(1000 + index * 10, text, 'log', 1))
    }

    const fitsByBudget = Math.ceil(CONSOLE_RESULT_MAX_CHARS / CONSOLE_TEXT_MAX_CHARS)
    const budgeted = collector.read({ limit: 50 })
    expect(budgeted.entries).toHaveLength(fitsByBudget)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.truncatedByBudget).toBe(true)

    const byLimit = collector.read({ limit: 3 })
    expect(byLimit.entries).toHaveLength(3)
    expect(byLimit.truncated).toBe(true)
    expect(byLimit.truncatedByBudget).toBe(false)

    expect(collector.read({ limit: 50, level: 'nomatch' }))
      .toMatchObject({ truncated: false, truncatedByBudget: false })
  })

  it('sends Runtime.enable before Log.enable on every refresh and never disables anything', async () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    await collector.refresh({ timeoutMs: 100 })
    await collector.refresh({ timeoutMs: 100 })

    expect(socket.methods.filter(method => method === 'Runtime.enable')).toHaveLength(2)
    expect(socket.methods.filter(method => method === 'Log.enable')).toHaveLength(2)
    expect(socket.methods.some(method => method.includes('disable'))).toBe(false)
  })

  it('hides earlier-document entries by default and reports how many are hidden (2026-09-14)', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000_500, 'from-wikipedia'))
    socket.emit('Log.entryAdded', logParams(1000_900, 'also-wikipedia'))
    collector.noteNavigation()
    socket.emit('Runtime.consoleAPICalled', rtParams(2000_500, 'from-httpbin'))

    const current = collector.read({ limit: 50 })
    expect(current.document).toBe(1)
    expect(current.entries.map(entry => entry.text)).toEqual(['from-httpbin'])
    expect(current.earlierDocuments).toBe(2)
    expect(current.buffered).toBe(3)
    expect(collector.read({ limit: 50, allDocuments: true }).entries.map(entry => entry.text))
      .toEqual(['from-httpbin', 'also-wikipedia', 'from-wikipedia'])
  })

  it('lets the [V39] truncation notice through once per document, not once per session', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Log.entryAdded', logParams(0, '2010 log entries are not shown.', 'other', 'info'))
    socket.emit('Log.entryAdded', logParams(0, '2010 log entries are not shown.', 'other', 'info'))
    expect(collector.read({ limit: 50 }).entries).toHaveLength(1)

    collector.noteNavigation()
    socket.emit('Log.entryAdded', logParams(0, '2010 log entries are not shown.', 'other', 'info'))
    expect(collector.read({ limit: 50 }).entries).toHaveLength(1)
    expect(collector.read({ limit: 50, allDocuments: true }).entries).toHaveLength(2)
  })

  it('captures Runtime.exceptionThrown with description/location and assigns monotonic seq (AC-31)', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000, 'first log', 'log', 1))
    socket.emit('Runtime.exceptionThrown', {
      timestamp: 2000,
      exceptionDetails: {
        executionContextId: 1,
        text: 'Uncaught',
        url: 'https://app.example/main.js',
        lineNumber: 41,
        exception: { description: 'TypeError: cannot read x' },
      },
    })
    socket.emit('Runtime.exceptionThrown', {
      timestamp: 3000,
      exceptionDetails: {
        executionContextId: 1,
        text: 'Uncaught Promise rejection',
        url: 'https://app.example/chunk.js',
        lineNumber: 9,
      },
    })
    socket.emit('Runtime.exceptionThrown', {
      timestamp: 4000,
      exceptionDetails: {
        executionContextId: 1,
        text: 'Uncaught',
        url: 'https://app.example/stack.js',
        lineNumber: 1,
        exception: { description: 'Error: boom\n  at foo (https://app.example/stack.js:2:5)' },
      },
    })
    socket.emit('Runtime.exceptionThrown', {
      timestamp: 4500,
      exceptionDetails: {
        executionContextId: 1,
        text: 'Uncaught (in promise)',
        exception: { type: 'string', value: 'bad token format' },
      },
    })
    socket.emit('Log.entryAdded', logParams(5000, 'log error', 'javascript', 'error'))

    const all = collector.read({ limit: 10 }).entries
    expect(all.map(e => e.seq)).toEqual([6, 5, 4, 3, 2, 1])

    const errors = collector.read({ limit: 10, level: 'error' }).entries
    expect(errors).toHaveLength(5)
    expect(errors[0]).toMatchObject({ source: 'log', level: 'error', text: 'log error', seq: 6 })
    expect(errors[1]).toMatchObject({ source: 'runtime', level: 'error', text: 'Uncaught (in promise): bad token format', seq: 5 })
    expect(errors[2]).toMatchObject({ source: 'runtime', level: 'error', seq: 4 })
    expect(errors[2]?.text).toBe('Error: boom\n  at foo (https://app.example/stack.js:2:5)')
    expect(errors[3]).toMatchObject({ source: 'runtime', level: 'error', text: 'Uncaught Promise rejection (https://app.example/chunk.js:10)', seq: 3 })
    expect(errors[4]).toMatchObject({ source: 'runtime', level: 'error', text: 'TypeError: cannot read x (https://app.example/main.js:42)', seq: 2 })
  })
})

describe('normalizeTimestamp', () => {
  it('puts the Runtime and Log domains on the same millisecond scale whatever unit they use', () => {
    const epochMs = 1_789_316_204_273
    for (const raw of [epochMs / 1000, epochMs, epochMs * 1000]) {
      expect(normalizeTimestamp(raw)).toBeCloseTo(epochMs, 0)
    }
  })

  it('leaves the [V39] notice sentinel (0) and non-positive values untouched', () => {
    expect(normalizeTimestamp(0)).toBe(0)
    expect(normalizeTimestamp(-1)).toBe(-1)
  })

  it('keeps two domains comparable inside one read (the bug the report found)', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1_789_316_252_000, 'dsh-probe-s5'))
    socket.emit('Log.entryAdded', logParams(1_789_316_204_273, 'dsh-probe-warn'))

    const [log, runtime] = collector.read({ limit: 50 }).entries
    expect(runtime?.source).toBe('runtime')
    expect(runtime?.timestamp).toBe(1_789_316_252_000)
    expect(log?.source).toBe('log')
    expect(log?.timestamp).toBe(1_789_316_204_273)
    const gapMs = Math.abs((runtime?.timestamp ?? 0) - (log?.timestamp ?? 0))
    expect(gapMs).toBeLessThan(120_000)
  })
})

describe('ConsoleCollector redaction (Step 0.5 #16)', () => {
  const marker = 'sec-marker-9f4e2a7b-1234-5678-9abc'
  const basicB64 = 'dXNlcjpzZWNyZXQtdGVzdA=='

  it('redacts sensitive key=value, dual-arg, object, auth headers, exceptions, log entries, and cross-clip secrets', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000, `password=${marker} public-control`))
    socket.emit('Runtime.consoleAPICalled', {
      type: 'log',
      timestamp: 2000,
      executionContextId: 1,
      args: [{ type: 'string', value: 'password=' }, { type: 'string', value: marker }],
    })
    socket.emit('Runtime.consoleAPICalled', {
      type: 'log',
      timestamp: 3000,
      executionContextId: 1,
      args: [{ type: 'object', value: { password: marker, nested: { api_key: marker }, public: 'public-control' } }],
    })
    socket.emit('Runtime.consoleAPICalled', rtParams(4000, `Authorization: Bearer ${marker}`))
    socket.emit('Runtime.consoleAPICalled', rtParams(5000, `Authorization: Basic ${basicB64}`))
    socket.emit('Runtime.exceptionThrown', {
      timestamp: 6000,
      exceptionDetails: {
        executionContextId: 1,
        text: 'Uncaught',
        exception: { description: `Error: login failed password=${marker}` },
      },
    })
    socket.emit('Log.entryAdded', logParams(7000, `Request failed with password=${marker}`, 'network', 'error'))
    socket.emit('Runtime.consoleAPICalled', rtParams(8000, `${'a'.repeat(1995)}password=${marker}`))

    const entries = collector.read({ limit: 50 }).entries
    expect(entries).toHaveLength(8)
    for (const entry of entries) {
      expect(entry.text).not.toContain(marker)
      expect(entry.text).not.toContain(marker.slice(0, 6))
      expect(entry.text).not.toContain(basicB64)
    }

    const bySeq = new Map(entries.map(e => [e.seq, e.text]))
    expect(bySeq.get(1)).toBe('password=[REDACTED] public-control')
    expect(bySeq.get(2)).toBe('password= [REDACTED]')
    const objParsed = JSON.parse(bySeq.get(3)!) as Record<string, unknown>
    expect(objParsed).toEqual({ password: '[REDACTED]', nested: { api_key: '[REDACTED]' }, public: 'public-control' })
    expect(bySeq.get(4)).toContain('Authorization: Bearer [REDACTED]')
    expect(bySeq.get(5)).toContain('Authorization: Basic [REDACTED]')
    expect(bySeq.get(6)).toBe('Error: login failed password=[REDACTED]')
    expect(bySeq.get(7)).toBe('Request failed with password=[REDACTED]')
    expect(bySeq.get(8)).toContain('…[truncated')
  })

  it('preserves non-sensitive prose, controls, and documented token error text verbatim', () => {
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket))

    socket.emit('Runtime.consoleAPICalled', rtParams(1000, 'Uncaught (in promise): bad token format'))
    socket.emit('Runtime.consoleAPICalled', rtParams(2000, 'token count is 42'))
    socket.emit('Runtime.consoleAPICalled', rtParams(3000, 'Bearer format docs'))
    socket.emit('Runtime.consoleAPICalled', rtParams(4000, 'public-control'))

    const texts = collector.read({ limit: 50 }).entries.map(e => e.text).reverse()
    expect(texts).toEqual([
      'Uncaught (in promise): bad token format',
      'token count is 42',
      'Bearer format docs',
      'public-control',
    ])
  })

  it('supports opt-in per-session random-salt fingerprints shared with network redaction', async () => {
    const { createRedactionFingerprintSalt } = await import('./redaction-fingerprint.ts')
    const secret = 'SYNTH_CONSOLE_SECRET_777'
    const salt = createRedactionFingerprintSalt()
    const socket = new EventSocket()
    const collector = new ConsoleCollector(new CdpConnection(socket), { redactionSalt: salt })
    try {
      socket.emit('Runtime.consoleAPICalled', rtParams(1000, `token=${secret}`))
      expect(collector.read({ limit: 5 }).entries[0]?.text).toBe('token=[REDACTED]')
      const fpText = collector.read({ limit: 5, redactionFingerprint: true }).entries[0]?.text ?? ''
      expect(fpText).toBe(`token=${salt.tag(secret)}`)
      expect(fpText).not.toContain(secret)
    } finally {
      collector.dispose()
    }
  })
})
