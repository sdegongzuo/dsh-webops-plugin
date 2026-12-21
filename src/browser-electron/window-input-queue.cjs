// 一个窗口最多一个有效输入权；人工接管立即撤权；已派发或状态未知的动作不自动重放。
// blocked 只能凭显式恢复证据解除；票在取得时冻结 epoch/controlEpoch/selectEpoch，迟到写入按代次拒绝。
// WRITE_AGENT 受人工前台保护；WRITE_BG_READ 是后台读的共享窗口写入，不授予输入权，可在人工接管期间执行。
const QUEUED = 'queued'
const PREPARING = 'preparing'
const DISPATCHING = 'dispatching'
const FINISHING = 'finishing'
const RELEASED = 'released'
const CANCELLED = 'cancelled'
const REVOKED = 'revoked'
const BLOCKED = 'blocked'
const ACQUIRED = 'acquired'

const WRITE_AGENT = 'agent'
const WRITE_BG_READ = 'read'
const WRITE_HUMAN = 'human'

function makeEntry(request, queue) {
  const requestedAt = queue.now()
  const view = {
    ticketId: `${request.requestId}:${requestedAt}`,
    requestId: request.requestId,
    tabId: request.tabId,
    epoch: queue.epoch,
    controlEpoch: queue.controlEpoch,
    selectEpoch: queue.selectEpoch,
    acquiredAt: requestedAt,
  }
  return {
    requestId: request.requestId,
    tabId: request.tabId,
    stage: QUEUED,
    dispatched: false,
    settled: false,
    requestedAt,
    inFlight: 0,
    writes: 0,
    pressed: new Map(),
    view,
    resolve: undefined,
    timer: undefined,
    ticketIdOf: (ticketId) => view.ticketId === ticketId,
  }
}

class WindowInputQueue {
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now())
    this.onRevoke = options.onRevoke
    this.onStateChange = options.onStateChange
    this.humanForegroundAllows = options.humanForegroundAllows ?? (() => false)
    this.epoch = 0
    this.controlEpoch = 0
    this.selectEpoch = 0
    this.current = undefined
    this.pending = []
    this.cancelledWrites = new Set()
    this.writeTail = Promise.resolve()
    this.windowWrites = []
    this.activeWrite = false
    this.ticketWriteTail = Promise.resolve()
    this.ticketSequence = 0
    this.releaseWaiters = new Set()
    this.lastBlocked = undefined
  }

  bumpWindowEpoch() {
    this.epoch += 1
    this.revokeAll('window-recreated')
    this.confirmEndpointDestroyed()
  }

  bumpControlEpoch() {
    this.controlEpoch += 1
    this.revokeAll('control-changed')
  }

  noteHumanSelect() {
    this.selectEpoch += 1
  }

  autoDisplayEpochAllowed(capturedSelectEpoch) {
    return capturedSelectEpoch === this.selectEpoch
  }

  acquire(request) {
    const entry = makeEntry(request, this)
    entry.defer = request.defer
    return new Promise((resolve) => {
      entry.resolve = resolve
      entry.timer = setTimeout(() => {
        this.removePending(entry)
        entry.stage = CANCELLED
        resolve({ status: this.humanForegroundAllows() || entry.defer?.() ? 'human-foreground' : 'timeout' })
      }, Math.max(0, request.budgetMs))
      this.pending.push(entry)
      this.startNext()
    })
  }

  release(ticketId) {
    const current = this.current
    if (current === undefined) return { ok: false, reason: 'idle' }
    if (!current.ticketIdOf(ticketId)) return { ok: false, reason: 'stale-ticket' }
    if (current.stage === BLOCKED) return { ok: false, reason: 'blocked' }
    if (current.inFlight > 0 || current.writes > 0 || current.pressed.size > 0) {
      this.blockCurrent()
      return { ok: false, reason: 'blocked', stage: BLOCKED }
    }
    const stage = current.stage
    current.stage = RELEASED
    this.current = undefined
    this.cancelledWrites.delete(ticketId)
    this.notifyRelease()
    this.startNext()
    return { ok: true, stage }
  }

  async cancel(ticketIdOrRequestId) {
    const index = this.pending.findIndex(entry => entry.requestId === ticketIdOrRequestId)
    if (index >= 0) {
      const [entry] = this.pending.splice(index, 1)
      clearTimeout(entry.timer)
      entry.stage = CANCELLED
      entry.resolve({ status: 'cancelled' })
      return { status: 'cancelled', stage: QUEUED }
    }
    const current = this.current
    if (current === undefined || (!current.ticketIdOf(ticketIdOrRequestId) && current.requestId !== ticketIdOrRequestId)) {
      return { status: 'stale-ticket', stage: current === undefined ? 'idle' : current.stage }
    }
    if (current.inFlight > 0 || current.pressed.size > 0) {
      this.blockCurrent()
      return { status: 'blocked', stage: DISPATCHING }
    }
    if (current.stage === PREPARING || current.stage === FINISHING) {
      const ticketId = current.view.ticketId
      this.cancelledWrites.add(ticketId)
      await this.ticketWriteTail.catch(() => undefined)
      const still = this.current
      if (still === undefined || !still.ticketIdOf(ticketId)) {
        return { status: 'stale-ticket', stage: RELEASED }
      }
      if (still.stage !== PREPARING && still.stage !== FINISHING) {
        return { status: 'stale-ticket', stage: still.stage }
      }
      still.stage = CANCELLED
      this.current = undefined
      this.cancelledWrites.delete(ticketId)
      this.notifyRelease()
      this.startNext()
      return { status: 'cancelled', stage: PREPARING }
    }
    return { status: 'stale-ticket', stage: current.stage }
  }

  revokeAll(reason) {
    const current = this.current
    if (current === undefined || current.stage === RELEASED) return []
    const snapshot = {
      ticketId: current.view.ticketId,
      requestId: current.requestId,
      tabId: current.tabId,
      stage: current.stage,
      dispatched: current.dispatched || current.stage === BLOCKED,
      reason,
    }
    if (current.stage === BLOCKED) {
      if (this.onRevoke !== undefined) this.onRevoke(snapshot)
      return [snapshot]
    }
    if (current.inFlight > 0 || current.writes > 0 || current.pressed.size > 0) {
      this.cancelledWrites.add(current.view.ticketId)
      this.blockCurrent()
      if (this.onRevoke !== undefined) this.onRevoke(snapshot)
      return [snapshot]
    }
    current.stage = REVOKED
    this.current = undefined
    this.notifyRelease()
    this.startNext()
    if (this.onRevoke !== undefined) this.onRevoke(snapshot)
    return [snapshot]
  }

  resolveBlocked(ticketId, evidence) {
    const current = this.current
    if (current === undefined || current.stage !== BLOCKED) return false
    if (!current.ticketIdOf(ticketId)) return false
    if (evidence !== 'settled' && evidence !== 'endpoint-destroyed') return false
    if (evidence === 'endpoint-destroyed' && !current.endpointDestroyed) return false
    if (!current.endpointDestroyed && (current.inFlight > 0 || current.writes > 0 || current.pressed.size > 0)) return false
    current.stage = RELEASED
    this.current = undefined
    this.lastBlocked = undefined
    this.cancelledWrites.delete(ticketId)
    this.notifyRelease()
    this.startNext()
    this.onStateChange?.()
    return true
  }

  noteDispatched(ticketId, method, params = {}) {
    const current = this.current
    if (current === undefined || !current.ticketIdOf(ticketId)) return false
    current.dispatched = true
    current.inFlight += 1
    current.settled = false
    current.stage = DISPATCHING
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') current.pressed.set(`mouse:${params.button}`, { method, params })
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown') current.pressed.set(`key:${params.code ?? params.key}`, { method, params })
    return true
  }

  noteSettled(ticketId, method, params = {}) {
    const current = this.current
    if (current === undefined || !current.ticketIdOf(ticketId)) return false
    current.inFlight = Math.max(0, current.inFlight - 1)
    current.settled = current.inFlight === 0
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') current.pressed.delete(`mouse:${params.button}`)
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') current.pressed.delete(`key:${params.code ?? params.key}`)
    if (current.settled && current.stage === DISPATCHING) current.stage = FINISHING
    return true
  }

  verifyTicket(ticket, tabId) {
    if (ticket === undefined || ticket === null || typeof ticket['ticketId'] !== 'string') {
      return 'missing-ticket'
    }
    const current = this.current
    if (current === undefined) return 'stale-ticket'
    if (!current.ticketIdOf(ticket['ticketId'])) return 'stale-ticket'
    if (current.stage === BLOCKED) return 'blocked'
    if (this.cancelledWrites.has(ticket.ticketId)) return 'stale-ticket'
    if (current.stage !== PREPARING && current.stage !== DISPATCHING && current.stage !== FINISHING) {
      return 'stale-ticket'
    }
    if (ticket['epoch'] !== current.view.epoch || ticket['controlEpoch'] !== current.view.controlEpoch) {
      return 'stale-ticket'
    }
    if (tabId !== undefined && tabId !== current.tabId) return 'tab-mismatch'
    return 'ok'
  }

  enqueueWindowWrite(task, options = {}) {
    if (options.ticket !== undefined) {
      const run = this.ticketWriteTail.then(() => this.runWindowWrite(task, options))
      this.ticketWriteTail = run.then(() => undefined, () => undefined)
      return run
    }
    return new Promise((resolve, reject) => {
      this.windowWrites.push({ task, options, resolve, reject })
      queueMicrotask(() => this.startNext())
    })
  }

  async runWindowWrite(task, options) {
    const { kind = WRITE_AGENT, ticket } = options
    const agentPaused = kind === WRITE_AGENT && this.humanForegroundAllows()
    if (ticket !== undefined) {
      if (this.cancelledWrites.has(ticket.ticketId)) return
      if (this.verifyTicket(ticket, undefined) !== 'ok') return
      if (agentPaused) return
      const current = this.current
      current.writes += 1
      try { return await task() } finally { current.writes -= 1 }
    }
    if (kind === WRITE_AGENT && this.humanForegroundAllows()) return
    return await task()
  }

  waitRelease() {
    return new Promise((resolve) => { this.releaseWaiters.add(resolve) })
  }

  notifyRelease() {
    const waiters = [...this.releaseWaiters]
    this.releaseWaiters.clear()
    for (const resolve of waiters) resolve()
  }

  startNext() {
    if (this.current !== undefined || this.activeWrite) return
    if (this.windowWrites.length > 0) {
      const human = this.windowWrites.findLastIndex(write => write.options.kind === WRITE_HUMAN)
      if (human >= 0) {
        for (let i = human - 1; i >= 0; i -= 1) {
          if (this.windowWrites[i].options.kind === WRITE_HUMAN) this.windowWrites.splice(i, 1)[0].resolve()
        }
      }
      const index = this.windowWrites.findLastIndex(write => write.options.kind === WRITE_HUMAN)
      const write = this.windowWrites.splice(index < 0 ? 0 : index, 1)[0]
      this.activeWrite = true
      const run = this.runWindowWrite(write.task, write.options)
      this.writeTail = Promise.resolve(run).then(write.resolve, write.reject).finally(() => {
        this.activeWrite = false
        this.startNext()
      })
      return
    }
    if (this.humanForegroundAllows()) return
    while (this.current === undefined && this.pending.length > 0) {
      const next = this.pending.findIndex(item => !item.defer?.())
      if (next < 0) return
      const entry = this.pending.splice(next,1)[0]
      clearTimeout(entry.timer)
      if (entry.stage !== QUEUED) continue
      entry.stage = PREPARING
      entry.view = {
        ticketId: `${entry.requestId}:${++this.ticketSequence}:${entry.requestedAt}`,
        requestId: entry.requestId,
        tabId: entry.tabId,
        epoch: this.epoch,
        controlEpoch: this.controlEpoch,
        selectEpoch: this.selectEpoch,
        acquiredAt: this.now(),
      }
      entry.ticketIdOf = (ticketId) => entry.view.ticketId === ticketId
      this.current = entry
      entry.resolve({ status: ACQUIRED, ticket: { ...entry.view } })
      return
    }
  }

  removePending(entry) {
    const index = this.pending.indexOf(entry)
    if (index >= 0) this.pending.splice(index, 1)
  }

  foregroundChanged() { this.startNext() }

  blockCurrent() {
    this.current.stage = BLOCKED
    this.lastBlocked = { ...this.current.view }
    this.onStateChange?.()
  }

  pendingReleases(ticketId) {
    const current = this.current
    if (!current?.ticketIdOf(ticketId) || current.inFlight > 0 || current.writes > 0) return undefined
    return [...current.pressed.values()]
  }

  noteDialogBlocked(tabId) {
    const current = this.current
    if (current === undefined || current.tabId !== tabId) return false
    if (current.inFlight === 0 && current.pressed.size === 0 && current.stage !== BLOCKED) return false
    current.inFlight = 0
    current.settled = true
    current.pressed.clear()
    if (current.stage === DISPATCHING) {
      current.stage = FINISHING
      return true
    }
    if (current.stage === BLOCKED) {
      const ticketId = current.view.ticketId
      current.stage = RELEASED
      this.current = undefined
      this.lastBlocked = undefined
      this.cancelledWrites.delete(ticketId)
      this.notifyRelease()
      this.startNext()
      this.onStateChange?.()
      return true
    }
    return false
  }

  confirmEndpointDestroyed(tabId) {
    const current = this.current
    if (!current || (tabId !== undefined && current.tabId !== tabId)) return
    current.endpointDestroyed = true
    this.blockCurrent()
    this.resolveBlocked(current.view.ticketId, 'endpoint-destroyed')
  }

  status() {
    return {
      epoch: this.epoch,
      controlEpoch: this.controlEpoch,
      selectEpoch: this.selectEpoch,
      current: this.current === undefined ? null : {
        requestId: this.current.requestId,
        tabId: this.current.tabId,
        stage: this.current.stage,
        dispatched: this.current.dispatched,
        settled: this.current.settled,
        inFlight: this.current.inFlight,
        writes: this.current.writes,
        pressed: this.current.pressed.size,
      },
      queued: this.pending.length,
      blocked: this.lastBlocked !== undefined,
      activeWrite: this.activeWrite,
    }
  }
}

module.exports = {
  WindowInputQueue,
  QUEUED,
  PREPARING,
  DISPATCHING,
  FINISHING,
  RELEASED,
  CANCELLED,
  REVOKED,
  BLOCKED,
  ACQUIRED,
  WRITE_AGENT,
  WRITE_BG_READ,
  WRITE_HUMAN,
}
