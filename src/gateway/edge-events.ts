import type { GatewayEdgeEvent, GatewayEdgeEventName } from './types.ts'

export const GATEWAY_EDGE_EVENT_LIMIT = 500

/** 会话级边沿事件环形缓冲；cursor 单调递增，断线后可按 cursor 续传。 */
export class GatewayEdgeEvents {
  private readonly events: GatewayEdgeEvent[] = []
  private readonly listeners = new Set<(event: GatewayEdgeEvent) => void>()
  private cursor = 0

  constructor(
    private readonly bootId: string,
    private readonly limit = GATEWAY_EDGE_EVENT_LIMIT,
    private readonly now: () => number = () => Date.now(),
  ) {}

  emit(input: {
    readonly name: GatewayEdgeEventName
    readonly sessionId?: string
    readonly tab?: string
    readonly data: Readonly<Record<string, unknown>>
  }): GatewayEdgeEvent {
    this.cursor += 1
    const event: GatewayEdgeEvent = {
      eventId: `evt_${this.bootId.slice(0, 8)}_${String(this.cursor)}`,
      cursor: this.cursor,
      name: input.name,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.tab === undefined ? {} : { tab: input.tab }),
      timestamp: this.now(),
      data: input.data,
    }
    this.events.push(event)
    if (this.events.length > this.limit) this.events.splice(0, this.events.length - this.limit)
    for (const listener of [...this.listeners]) {
      try { listener(event) } catch { }
    }
    return event
  }

  latestCursor(): number {
    return this.cursor
  }

  since(cursor: number): GatewayEdgeEvent[] {
    const floor = Number.isFinite(cursor) && cursor > 0 ? Math.floor(cursor) : 0
    return this.events.filter(event => event.cursor > floor)
  }

  subscribe(listener: (event: GatewayEdgeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
