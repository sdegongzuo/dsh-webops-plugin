import type { CdpSocket, CdpWindowTicket } from '../browser-cdp/protocol.ts'
import type { TabHostChannel } from './bridge.ts'

type SocketEvent = 'open' | 'message' | 'close' | 'error'

export class WindowCdpSocket implements CdpSocket {
  private readonly listeners = new Map<SocketEvent, Set<(event: unknown) => void>>()
  private readonly detachEvents: () => void
  private readonly detachClose: () => void
  private closed = false
  private ticket: CdpWindowTicket | undefined

  constructor(
    private readonly bridge: TabHostChannel,
    private readonly tabId: string,
  ) {
    this.detachEvents = bridge.onEvent(tabId, (method, params) => {
      this.emit('message', { data: JSON.stringify({ method, params }) })
    })
    this.detachClose = bridge.onClose(() => { this.shutdown() })
    queueMicrotask(() => { this.emit('open', {}) })
  }

  setWindowTicket(ticket: CdpWindowTicket | undefined): void {
    this.ticket = ticket
  }

  send(data: string): void {
    if (this.closed) return
    let message: { id?: unknown; method?: unknown; params?: unknown; sessionId?: unknown }
    try {
      message = JSON.parse(data) as typeof message
    } catch {
      return
    }
    const { id, method } = message
    if (typeof id !== 'number' || typeof method !== 'string') return
    const params = message.params === undefined || message.params === null
      ? {}
      : message.params as Record<string, unknown>
    const cdpSessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined
    void this.bridge.command(this.tabId, method, params, this.ticket, cdpSessionId).then(
      (result) => {
        this.emit('message', { data: JSON.stringify({ id, result: result ?? {} }) })
      },
      (error: unknown) => {
        const timedOut = error instanceof Error && (error as { code?: unknown }).code === 'CDP_COMMAND_TIMEOUT'
        const timeoutMs = (error as { timeoutMs?: unknown } | null)?.timeoutMs
        const timedOutMethod = (error as { method?: unknown } | null)?.method
        this.emit('message', {
          data: JSON.stringify({
            id,
            error: {
              message: error instanceof Error ? error.message : String(error),
              ...(timedOut ? {
                data: {
                  kind: 'command-timeout',
                  ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
                  ...(typeof timedOutMethod === 'string' ? { method: timedOutMethod } : {}),
                },
              } : {}),
            },
          }),
        })
      },
    )
  }

  close(): void {
    this.shutdown()
  }

  addEventListener(type: SocketEvent, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set<(event: unknown) => void>()
    set.add(listener)
    this.listeners.set(type, set)
  }

  private emit(type: SocketEvent, event: unknown): void {
    for (const listener of [...this.listeners.get(type) ?? []]) listener(event)
  }

  private shutdown(): void {
    if (this.closed) return
    this.closed = true
    this.detachEvents()
    this.detachClose()
    this.emit('close', {})
    this.listeners.clear()
  }
}
