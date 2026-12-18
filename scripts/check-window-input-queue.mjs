#!/usr/bin/env node
/**
 * 穷尽检查一个窗口的输入权。直接驱动 src/browser-electron/window-input-queue.cjs，
 * 不用手写的第二份状态机代替实现。
 *
 * 用法：node scripts/check-window-input-queue.mjs
 * 通过 exit 0；发现打破不变量的操作顺序 exit 1。
 *
 * 覆盖与边界写在输出里，也写在 .cursor/skills/verify-window-input-queue/SKILL.md。
 */

import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)
const { WindowInputQueue } = nodeRequire('../src/browser-electron/window-input-queue.cjs')

const REQUESTS = [
  { requestId: 'a', tabId: 'ta' },
  { requestId: 'b', tabId: 'tb' },
]
const MAX_CONTROL_EPOCH = 3
const MAX_WINDOW_EPOCH = 2
const MAX_STATES = 100_000

/** @type {Map<number, () => void>} */
let timers = new Map()
let timerSeq = 1

function installTimers() {
  timers = new Map()
  timerSeq = 1
  globalThis.setTimeout = (fn) => {
    const id = timerSeq
    timerSeq += 1
    timers.set(id, fn)
    return id
  }
  globalThis.clearTimeout = (id) => {
    timers.delete(id)
  }
}

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function label(action) {
  switch (action.type) {
    case 'acquire':
      return `申请 ${action.requestId}`
    case 'timeout':
      return `${action.requestId} 排队超时`
    case 'cancel':
      return `取消 ${action.requestId}`
    case 'release':
      return action.stale ? `释放旧票 ${action.requestId}` : `释放 ${action.requestId}`
    case 'dispatch':
      return '派发按下'
    case 'settle-ok':
      return '按下已回包'
    case 'settle-bare':
      return '按下回包失败'
    case 'begin-finish':
      return 'blocked 中收尾仍按下的按钮'
    case 'resolve':
      return `按「${action.evidence}」解除 blocked`
    case 'confirm-endpoint':
      return '确认端点已销毁'
    case 'bump-control':
      return '控制代次变化（接管）'
    case 'bump-window':
      return '重建窗口'
    case 'human-on':
      return '人工占住前台'
    case 'human-off':
      return '人工放开前台'
    case 'foreground':
      return '前台变化后重新调度'
    case 'write-now':
      return '用当前票做一次窗口写'
    case 'write-then-cancel':
      return '窗口写刚入队就取消当前票'
    default:
      return action.type
  }
}

function snapshot(queue) {
  const current = queue.current
  return {
    requestId: current?.requestId ?? null,
    ticketId: current?.view.ticketId ?? null,
    stage: current?.stage ?? null,
    inFlight: current?.inFlight ?? 0,
    pressed: current?.pressed.size ?? 0,
    writes: current?.writes ?? 0,
    endpointDestroyed: current?.endpointDestroyed === true,
    pending: queue.pending.map((entry) => entry.requestId),
  }
}

function endsOk(action, ticket) {
  if (action.type === 'release' || action.type === 'cancel') {
    return action.id === ticket.ticketId || action.id === ticket.requestId
  }
  if (action.type === 'write-then-cancel') return true
  if (action.type === 'bump-control' || action.type === 'bump-window' || action.type === 'confirm-endpoint') {
    return true
  }
  return false
}

function legalUnblock(action, before) {
  if (action.type === 'bump-window' || action.type === 'confirm-endpoint') return true
  if (action.type !== 'resolve') return false
  if (action.evidence === 'reconnected') return false
  if (action.evidence === 'endpoint-destroyed') return before.endpointDestroyed
  if (action.evidence === 'settled') {
    return before.inFlight === 0 && before.pressed === 0 && before.writes === 0
  }
  return false
}

function fingerprint(queue, human, boxes) {
  /** @type {Record<string, string>} */
  const verdicts = {}
  for (const [requestId, box] of boxes) {
    if (!box.settled) verdicts[requestId] = 'waiting'
    else if (box.value?.status === 'acquired') {
      verdicts[requestId] = queue.verifyTicket(box.value.ticket, box.value.ticket.tabId)
    } else verdicts[requestId] = box.value?.status ?? 'done'
  }
  const current = queue.current
  return JSON.stringify({
    human: human.on,
    epoch: queue.epoch,
    controlEpoch: queue.controlEpoch,
    current: current === undefined ? null : {
      requestId: current.requestId,
      stage: current.stage,
      inFlight: current.inFlight,
      pressed: current.pressed.size,
      writes: current.writes,
      dispatched: current.dispatched,
      endpointDestroyed: current.endpointDestroyed === true,
    },
    pending: queue.pending.map((entry) => entry.requestId),
    lastBlocked: queue.lastBlocked !== undefined,
    verdicts,
  })
}

function enabled(queue, human, boxes) {
  /** @type {Array<Record<string, unknown>>} */
  const actions = []
  for (const request of REQUESTS) {
    if (!boxes.has(request.requestId)) {
      actions.push({ type: 'acquire', requestId: request.requestId, tabId: request.tabId })
    }
  }
  for (const entry of queue.pending) {
    if (timers.has(entry.timer)) actions.push({ type: 'timeout', requestId: entry.requestId })
    actions.push({ type: 'cancel', id: entry.requestId, requestId: entry.requestId })
  }
  const current = queue.current
  if (current !== undefined) {
    actions.push({
      type: 'cancel',
      id: current.view.ticketId,
      requestId: current.requestId,
    })
    actions.push({
      type: 'release',
      id: current.view.ticketId,
      requestId: current.requestId,
      stale: false,
    })
  }
  for (const [requestId, box] of boxes) {
    if (!box.settled || box.value?.status !== 'acquired') continue
    if (current?.view.ticketId === box.value.ticket.ticketId) continue
    actions.push({
      type: 'release',
      id: box.value.ticket.ticketId,
      requestId,
      stale: true,
    })
  }
  if (current !== undefined && queue.verifyTicket(current.view, current.tabId) === 'ok'
    && current.inFlight === 0 && current.dispatched === false) {
    actions.push({ type: 'dispatch' })
  }
  if (current !== undefined && current.inFlight > 0) {
    actions.push({ type: 'settle-ok' })
    actions.push({ type: 'settle-bare' })
  }
  if (current?.stage === 'blocked' && current.inFlight === 0 && current.pressed.size > 0) {
    actions.push({ type: 'begin-finish' })
  }
  if (current?.stage === 'blocked') {
    actions.push({ type: 'resolve', evidence: 'settled' })
    actions.push({ type: 'resolve', evidence: 'reconnected' })
    actions.push({ type: 'resolve', evidence: 'endpoint-destroyed' })
  }
  if (current !== undefined) actions.push({ type: 'confirm-endpoint' })
  if (queue.controlEpoch < MAX_CONTROL_EPOCH) actions.push({ type: 'bump-control' })
  if (queue.epoch < MAX_WINDOW_EPOCH) actions.push({ type: 'bump-window' })
  actions.push(human.on ? { type: 'human-off' } : { type: 'human-on' })
  actions.push({ type: 'foreground' })
  if (current !== undefined && queue.verifyTicket(current.view, current.tabId) === 'ok') {
    actions.push({ type: 'write-now' })
    actions.push({ type: 'write-then-cancel' })
  }
  return actions
}

/**
 * @param {Array<Record<string, unknown>>} actions
 */
async function replay(actions) {
  installTimers()
  const human = { on: false }
  const queue = new WindowInputQueue({
    now: () => 1_700_000_000_000,
    humanForegroundAllows: () => human.on,
  })
  /** @type {Map<string, { settled: boolean, value: Record<string, unknown> | undefined }>} */
  const boxes = new Map()
  /** @type {Array<{ requestId: string, ticket: Record<string, unknown> }>} */
  const tickets = []
  /** @type {Set<string>} */
  let okNow = new Set()
  /** @type {Set<string>} */
  const onceNonOk = new Set()

  const fail = (text) => ({ text, queue, human, boxes, tickets })

  for (const action of actions) {
    const before = snapshot(queue)
    const humanBefore = human.on
    const acquiredBefore = tickets.length
    let violation = await apply(queue, human, boxes, action)
    await flush()
    for (const [requestId, box] of boxes) {
      if (!box.settled || box.value?.status !== 'acquired') continue
      if (tickets.some((item) => item.requestId === requestId)) continue
      tickets.push({ requestId, ticket: box.value.ticket })
    }
    if (violation === null && humanBefore && tickets.length > acquiredBefore) {
      violation = '人工占着前台时发出了新的输入票'
    }
    if (violation === null && tickets.length > acquiredBefore + 1) {
      violation = '同一步发出了两张输入票'
    }
    if (violation === null && tickets.length === acquiredBefore + 1) {
      const granted = tickets[tickets.length - 1].requestId
      if (before.pending.length > 0 && before.pending[0] !== granted && before.pending.includes(granted)) {
        violation = '候补不是按申请顺序取得输入权'
      }
      if (before.pending.length > 0 && !before.pending.includes(granted)) {
        violation = '队列里还有候补时，新申请直接拿到了输入权'
      }
    }
    const afterBlocked = queue.current?.stage === 'blocked'
    const leftBlocked = before.stage === 'blocked'
      && (!afterBlocked || queue.current?.requestId !== before.requestId)
    if (violation === null && leftBlocked && !legalUnblock(action, before)) {
      violation = 'blocked 没有终态证据就把窗口交给了别人'
    }
    if (violation === null && queue.current?.stage === 'blocked') {
      const verdict = queue.verifyTicket(queue.current.view, queue.current.tabId)
      if (verdict !== 'blocked') violation = 'blocked 的当前票没有被投递门拒绝'
    }
    /** @type {Set<string>} */
    const nextOk = new Set()
    for (const item of tickets) {
      const verdict = queue.verifyTicket(item.ticket, item.ticket.tabId)
      if (verdict === 'ok') {
        if (onceNonOk.has(item.requestId)) violation ??= '已经不能派发的票又通过了投递门'
        if (queue.current?.requestId !== item.requestId) {
          violation ??= `请求 ${item.requestId} 通过了投递门，但不是当前票`
        }
        nextOk.add(item.requestId)
      } else if (okNow.has(item.requestId) && !endsOk(action, item.ticket)) {
        violation ??= `请求 ${item.requestId} 的有效票在「${label(action)}」之后不能派发了`
      }
      if (verdict !== 'ok') onceNonOk.add(item.requestId)
    }
    const okCount = tickets.filter((item) => queue.verifyTicket(item.ticket, item.ticket.tabId) === 'ok').length
    if (okCount > 1) violation ??= '同时有两张票通过投递门'
    if (action.type === 'bump-control' || action.type === 'bump-window') {
      for (const requestId of okNow) {
        if (nextOk.has(requestId)) violation ??= '接管或重建窗口之后，原来的票还能派发'
      }
    }
    if (violation !== null) return fail(violation)
    okNow = nextOk
  }

  return { text: null, queue, human, boxes, tickets }
}

async function apply(queue, human, boxes, action) {
  switch (action.type) {
    case 'acquire': {
      const box = { settled: false, value: undefined }
      const pending = queue.acquire({
        requestId: action.requestId,
        tabId: action.tabId,
        budgetMs: 60_000,
      })
      boxes.set(action.requestId, box)
      pending.then((value) => {
        box.settled = true
        box.value = value
      })
      return null
    }
    case 'timeout': {
      const entry = queue.pending.find((item) => item.requestId === action.requestId)
      const fire = entry === undefined ? undefined : timers.get(entry.timer)
      if (fire === undefined) return '要触发的排队超时已经不在'
      timers.delete(entry.timer)
      fire()
      return null
    }
    case 'cancel':
      await queue.cancel(action.id)
      return null
    case 'release': {
      const beforeId = queue.current?.view.ticketId ?? null
      const result = queue.release(action.id)
      if (action.stale) {
        if (result.ok !== false) return '释放一张已经不是当前的票，却返回成功'
        if ((queue.current?.view.ticketId ?? null) !== beforeId) return '释放旧票改动了当前输入权'
      }
      return null
    }
    case 'dispatch': {
      const current = queue.current
      const accepted = queue.noteDispatched(current.view.ticketId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
      })
      if (accepted !== true) return '投递门已经通过，按下却没有记上'
      return null
    }
    case 'settle-ok':
      queue.noteSettled(queue.current.view.ticketId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
      })
      return null
    case 'settle-bare':
      queue.noteSettled(queue.current.view.ticketId)
      return null
    case 'begin-finish': {
      const ticketId = queue.current.view.ticketId
      queue.noteDispatched(ticketId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left' })
      queue.blockCurrent()
      return null
    }
    case 'resolve': {
      const accepted = queue.resolveBlocked(queue.current.view.ticketId, action.evidence)
      if (action.evidence === 'reconnected' && accepted !== false) return '重连被当成解除 blocked 的证据'
      return null
    }
    case 'confirm-endpoint':
      queue.confirmEndpointDestroyed()
      return null
    case 'bump-control':
      queue.bumpControlEpoch()
      return null
    case 'bump-window':
      queue.bumpWindowEpoch()
      return null
    case 'human-on':
      human.on = true
      return null
    case 'human-off':
      human.on = false
      return null
    case 'foreground':
      queue.foregroundChanged()
      return null
    case 'write-now':
      return runWrite(queue, human, false)
    case 'write-then-cancel':
      return runWrite(queue, human, true)
    default:
      return `未知动作 ${String(action.type)}`
  }
}

async function runWrite(queue, human, cancelAfter) {
  const ticket = { ...queue.current.view }
  let ran = false
  const write = queue.enqueueWindowWrite(() => {
    ran = true
  }, { ticket, kind: 'agent' })
  const cancel = cancelAfter ? queue.cancel(ticket.ticketId) : null
  await write
  if (cancel !== null) await cancel
  if (cancelAfter && ran) return '票已经取消，排队中的窗口写仍然执行了'
  if (!cancelAfter && !human.on && !ran) return '有效票上的窗口写没有执行'
  if (!cancelAfter && human.on && ran) return '人工占着前台时，agent 的窗口写仍然执行了'
  return null
}

function pathOf(nodes, index) {
  /** @type {Array<Record<string, unknown>>} */
  const actions = []
  for (let cursor = index; cursor >= 0; cursor = nodes[cursor].parent) {
    if (nodes[cursor].action !== null) actions.push(nodes[cursor].action)
  }
  actions.reverse()
  return actions
}

async function search() {
  /** @type {Array<{ parent: number, action: Record<string, unknown> | null }>} */
  const nodes = [{ parent: -1, action: null }]
  const seen = new Set()
  let cursor = 0
  while (cursor < nodes.length) {
    const actions = pathOf(nodes, cursor)
    const world = await replay(actions)
    if (world.text !== null) {
      return {
        ok: false,
        text: world.text,
        steps: actions.map(label),
        states: seen.size,
        paths: cursor + 1,
      }
    }
    const key = fingerprint(world.queue, world.human, world.boxes)
    if (!seen.has(key)) {
      if (seen.size >= MAX_STATES) {
        return {
          ok: false,
          text: `状态超过 ${MAX_STATES}，这次搜索不完整，不能当成通过`,
          steps: [],
          states: seen.size,
          paths: cursor + 1,
        }
      }
      seen.add(key)
      for (const action of enabled(world.queue, world.human, world.boxes)) {
        nodes.push({ parent: cursor, action })
      }
    }
    cursor += 1
  }
  return { ok: true, text: null, steps: [], states: seen.size, paths: cursor }
}

const result = await search()
if (!result.ok) {
  const lines = [
    `不变量被打破：${result.text}`,
    `不同状态 ${result.states}，已检查路径 ${result.paths}`,
  ]
  if (result.steps.length > 0) {
    lines.push('步骤：')
    result.steps.forEach((step, index) => lines.push(`${index + 1}. ${step}`))
  }
  process.stderr.write(`${lines.join('\n')}\n`)
  process.exit(1)
}

process.stdout.write([
  '窗口输入权检查通过。',
  `不同状态 ${result.states}，路径 ${result.paths}。`,
  '两个请求各申请一次；控制代次 < 3；窗口代次 < 2；每张票最多一次按下。',
  '同一时刻最多一张票能通过投递门；失效的票不会再变成能派发；人工占前台时不发新票；blocked 不能靠重连解开。',
  '未覆盖：无票窗口写、人工选择代次、同一票的第二次按下，以及定时器回调已经取出后 clearTimeout 挡不住的那次竞态。',
].join('\n') + '\n')
