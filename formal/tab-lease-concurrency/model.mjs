export function createModel(tabIds) {
  return {
    tabs: Object.fromEntries(tabIds.map(id => [id, {
      phase:  ('absent'),
      owner:  (null),
      active: 0,
      closing: false,
      hasCode: false,
    }])),
    calls: {},
    queue: Object.fromEntries(tabIds.map(id => [id, []])),
  }
}

export function applyModel(model, action) {
  const dispatched = []
  const error = step(model, action, dispatched)
  return { error, dispatched }
}

export function absorbModel(model, observed) {
  for (const [id, tab] of Object.entries(observed.tabs)) {
    model.tabs[id] = {
      phase: tab.phase,
      owner: tab.owner,
      active: tab.active,
      closing: tab.closing,
      hasCode: tab.hasCode,
    }
  }
  model.calls = {}
  for (const [id, call] of Object.entries(observed.calls)) {
    model.calls[id] = { ...call }
  }
  model.queue = {}
  for (const [id, queue] of Object.entries(observed.queue)) model.queue[id] = [...queue]
}

export function viewModel(model) {
  return {
    tabs: Object.fromEntries(Object.entries(model.tabs).map(([id, tab]) => [id, {
      phase: tab.phase,
      owner: tab.owner,
      active: tab.active,
      closing: tab.closing,
    }])),
    calls: Object.fromEntries(Object.entries(model.calls).map(([id, call]) => [id, {
      status: call.status,
      dispatched: call.dispatched,
      owner: call.owner,
      tab: call.tab,
    }])),
  }
}

function step(model, action, dispatched) {
  switch (action.type) {
    case 'open':
      return open(model, action)
    case 'exec':
      return exec(model, action, dispatched)
    case 'abort':
      return abort(model, action, dispatched)
    case 'settle':
      return settle(model, action, dispatched)
    case 'release':
      return release(model, action)
    case 'handoff':
      return handoff(model, action)
    case 'claim':
      return claim(model, action)
    case 'close-begin':
      return closeBegin(model, action)
    case 'close-end':
      return closeEnd(model, action)
    default:
      return `model has no action ${String(action.type)}`
  }
}

function open(model, action) {
  const tab = model.tabs[String(action.tab)]
  if (tab === undefined) return 'BROWSER_TAB_NOT_HELD'
  if (tab.phase === 'absent') {
    tab.phase = 'held'
    tab.owner = String(action.owner)
    tab.active = 0
    tab.closing = false
    tab.hasCode = false
    return null
  }
  if (tab.phase === 'held' && tab.owner === action.owner) return null
  return 'BROWSER_TAB_OCCUPIED'
}

function exec(model, action, dispatched) {
  const tabId = String(action.tab)
  const tab = model.tabs[tabId]
  const callId = String(action.call)
  if (tab === undefined || tab.phase !== 'held' || tab.owner !== action.owner) {
    model.calls[callId] = { id: callId, owner: String(action.owner), tab: tabId, status: 'failed', dispatched: false }
    return 'BROWSER_TAB_NOT_HELD'
  }
  if (tab.closing) {
    model.calls[callId] = { id: callId, owner: String(action.owner), tab: tabId, status: 'failed', dispatched: false }
    return 'BROWSER_TAB_BUSY'
  }
  tab.active += 1
  model.calls[callId] = { id: callId, owner: String(action.owner), tab: tabId, status: 'queued', dispatched: false }
  model.queue[tabId].push(callId)
  pump(model, tabId, dispatched)
  return null
}

function abort(model, action, dispatched) {
  const call = model.calls[String(action.call)]
  if (call === undefined || call.status === 'done' || call.status === 'failed') return null
  if (call.status === 'running') {
    return settle(model, { type: 'settle', call: call.id, how: 'err' }, dispatched)
  }
  const tab = model.tabs[call.tab]
  const queue = model.queue[call.tab]
  const at = queue.indexOf(call.id)
  if (at >= 0) queue.splice(at, 1)
  if (tab !== undefined && tab.active > 0) tab.active -= 1
  call.status = 'failed'
  pump(model, call.tab, dispatched)
  return null
}

function settle(model, action, dispatched) {
  const call = model.calls[String(action.call)]
  if (call === undefined || call.status !== 'running') return 'NOT_RUNNING'
  const tab = model.tabs[call.tab]
  const queue = model.queue[call.tab]
  if (queue[0] === call.id) queue.shift()
  if (tab !== undefined && tab.active > 0) tab.active -= 1
  call.status = action.how === 'err' ? 'failed' : 'done'
  pump(model, call.tab, dispatched)
  return null
}

function release(model, action) {
  const tab = model.tabs[String(action.tab)]
  if (tab === undefined || tab.phase !== 'held' || tab.owner !== action.owner) return 'BROWSER_TAB_NOT_HELD'
  if (tab.active > 0 || tab.closing) return 'BROWSER_TAB_BUSY'
  tab.phase = 'available'
  tab.owner = null
  tab.hasCode = false
  return null
}

function handoff(model, action) {
  const tab = model.tabs[String(action.tab)]
  if (tab === undefined || tab.phase !== 'held' || tab.owner !== action.owner) return 'BROWSER_TAB_NOT_HELD'
  if (tab.active > 0 || tab.closing) return 'BROWSER_TAB_BUSY'
  tab.phase = 'handoff'
  tab.owner = null
  tab.hasCode = true
  return null
}

function claim(model, action) {
  const tab = model.tabs[String(action.tab)]
  if (tab === undefined || tab.phase === 'absent') return 'BROWSER_TAB_NOT_HELD'
  if (tab.closing) return 'BROWSER_TAB_BUSY'
  if (action.codeMatches !== undefined && tab.phase !== 'handoff') return 'BROWSER_HANDOFF_INVALID'
  if (tab.phase === 'held') {
    if (tab.owner === action.owner) return null
    return 'BROWSER_TAB_OCCUPIED'
  }
  if (tab.phase === 'handoff') {
    if (action.codeMatches !== true || tab.hasCode !== true) return 'BROWSER_HANDOFF_INVALID'
    tab.hasCode = false
  }
  tab.phase = 'held'
  tab.owner = String(action.owner)
  tab.closing = false
  return null
}

function closeBegin(model, action) {
  const tab = model.tabs[String(action.tab)]
  if (tab === undefined || tab.phase !== 'held' || tab.owner !== action.owner) return 'BROWSER_TAB_NOT_HELD'
  if (tab.active > 0) return 'BROWSER_TAB_BUSY'
  tab.closing = true
  return null
}

function closeEnd(model, action) {
  const tab = model.tabs[String(action.tab)]
  if (tab === undefined || tab.closing !== true) return 'NOT_CLOSING'
  if (action.how === 'err') {
    tab.closing = false
    return null
  }
  if (tab.active > 0) return 'BROWSER_TAB_BUSY'
  tab.phase = 'absent'
  tab.owner = null
  tab.active = 0
  tab.closing = false
  tab.hasCode = false
  model.queue[String(action.tab)] = []
  return null
}

function pump(model, tabId, dispatched) {
  const tab = model.tabs[tabId]
  const queue = model.queue[tabId]
  if (tab === undefined || queue === undefined) return
  while (queue.length > 0) {
    const call = model.calls[queue[0]]
    if (call === undefined) {
      queue.shift()
      continue
    }
    if (call.status === 'running') return
    if (call.status !== 'queued') {
      queue.shift()
      continue
    }
    if (tab.closing || tab.phase !== 'held' || tab.owner !== call.owner) {
      queue.shift()
      if (tab.active > 0) tab.active -= 1
      call.status = 'failed'
      continue
    }
    call.status = 'running'
    call.dispatched = true
    dispatched.push(call.id)
    return
  }
}
