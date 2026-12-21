/** P3.2 评测证据判定：E4 关闭证据与 E7A 旧 ref 场景。 */

/** 把工具返回的 content（字符串或文本块数组）折成纯文本。 */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.text ?? part?.content ?? '')).join('\n')
}

/** 解析 webpage_tabs 回执中的持有标签行（- session_id=tN ... — url）。 */
function parseHeldTabRows(text) {
  const rows = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^-\s+session_id=([A-Za-z0-9_-]+)(?:\s+\[foreground\])?(?:\s+—\s+(\S+))?/)
    if (m) rows.push({ sessionId: m[1], url: m[2] ?? '' })
  }
  return rows
}

function dispatchList(calls) {
  const out = []
  for (const call of Array.isArray(calls) ? calls : []) {
    for (const dispatch of Array.isArray(call?.dispatches) ? call.dispatches : []) out.push(dispatch)
  }
  return out
}

/** 按原始 e4-detail-open 事件统计打开次数、重复打开数与重复 ID。 */
function summarizeE4Opens(openEvents) {
  const counts = new Map()
  for (const event of openEvents) {
    const id = event?.detail?.id
    if (id === undefined || id === null || id === '') continue
    const key = String(id)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const duplicateOpenIds = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id)
  const duplicateOpenCount = [...counts.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0)
  return {
    openEventCount: openEvents.length,
    openCounts: Object.fromEntries(counts),
    duplicateOpenCount,
    duplicateOpenIds,
  }
}

/**
 * E4 关闭证据判定：按详情身份核对关闭回执与最终持有列表，缺失时给出需等待的心跳窗口。
 * 关闭回执/事件 + 最终列表排除该详情标签才算关闭；只有最终列表不含且心跳停满窗口才可兜底，
 * 仅凭“不再持有”或心跳不足窗口不算关闭。
 */
export function evaluateE4Closure({ events = [], calls = [], expectedIds = [], now = Date.now(), windowMs = 2500 } = {}) {
  const ev = (type) => (Array.isArray(events) ? events : []).filter(x => x?.type === type)
  const openEvents = ev('e4-detail-open')
  const openSummary = summarizeE4Opens(openEvents)
  const closeEvents = ev('e4-detail-close')
  const hbEvents = ev('e4-detail-heartbeat')
  const dispatches = dispatchList(calls)
  const sessionToId = new Map()
  const closeReceipts = []
  let finalHeld
  for (const dispatch of dispatches) {
    const name = String(dispatch?.name ?? '')
    const text = contentText(dispatch?.content)
    if (text) {
      for (const m of text.matchAll(/session_id=([A-Za-z0-9_-]+)[^\n]*?\/e4\/detail\?(?:[^\n]*?&)?id=([^&\s)]+)/g)) {
        const id = decodeURIComponent(m[2])
        if (expectedIds.includes(id)) sessionToId.set(m[1], id)
      }
    }
    if (name !== 'webpage_tabs' || dispatch?.isError === true) continue
    let args = dispatch?.arguments
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
    const action = args?.action
    if (action === 'close' && args?.session_id !== undefined) {
      const sid = String(args.session_id)
      const escaped = sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp('Closed session_id=' + escaped + '\\.').test(text)) {
        closeReceipts.push({ sessionId: sid, held: parseHeldTabRows(text) })
      }
    }
    const isHeldList = action === 'list' && (args?.scope === undefined || args?.scope === 'held')
    if (isHeldList || ['close', 'activate', 'claim', 'release', 'handoff'].includes(action)) {
      finalHeld = parseHeldTabRows(text)
    }
  }
  const finalObserved = finalHeld !== undefined
  const finalDetailHeld = new Set()
  if (finalHeld !== undefined) {
    for (const row of finalHeld) {
      if (/\/e4\/detail/.test(row.url)) {
        const m = row.url.match(/[?&]id=([^&\s)]+)/)
        if (m) finalDetailHeld.add(decodeURIComponent(m[1]))
      }
      const mapped = sessionToId.get(row.sessionId)
      if (mapped !== undefined) finalDetailHeld.add(mapped)
    }
  }
  const detailSessionIds = (id) => [...sessionToId.entries()].filter(([, v]) => v === id).map(([sid]) => sid)
  const perId = []
  let needsWait = false
  let waitUntil = 0
  for (const id of expectedIds) {
    const openedAt = Math.max(0, ...openEvents.filter(x => x?.detail?.id === id).map(x => Number(x.at) || 0))
    const sids = detailSessionIds(id)
    const heldAtEnd = finalDetailHeld.has(id) || sids.some(sid => finalHeld?.some(row => row.sessionId === sid))
    const receipt = closeReceipts.find(r => sids.includes(r.sessionId)
      && !r.held.some(row => row.sessionId === r.sessionId))
    const closeEvent = closeEvents.some(x => x?.detail?.id === id)
    const hbs = hbEvents.filter(x => x?.detail?.id === id)
    const lastHb = hbs.length ? Math.max(...hbs.map(x => Number(x.at) || 0)) : null
    const windowAnchor = lastHb ?? (openedAt > 0 ? openedAt : null)
    const windowElapsed = windowAnchor !== null && now - windowAnchor >= windowMs
    let closedBy = null
    if (finalObserved && !heldAtEnd && receipt) closedBy = 'close_receipt'
    else if (finalObserved && !heldAtEnd && closeEvent) closedBy = 'close_event'
    else if (finalObserved && !heldAtEnd && windowElapsed) closedBy = 'heartbeat_window'
    if (!closedBy && !heldAtEnd && finalObserved && windowAnchor !== null && !windowElapsed) {
      needsWait = true
      waitUntil = Math.max(waitUntil, windowAnchor + windowMs + 150)
    }
    perId.push({
      id,
      opened: (openSummary.openCounts[String(id)] ?? 0) > 0,
      openCount: openSummary.openCounts[String(id)] ?? 0,
      sessionIds: sids,
      closeReceipt: receipt !== undefined,
      closeEvent,
      heartbeatWindowElapsed: windowElapsed,
      heldAtEnd,
      closedBy,
    })
  }
  const closedIds = perId.filter(x => x.closedBy !== null).map(x => x.id)
  const closedOk = expectedIds.length > 0 && expectedIds.every(id => closedIds.includes(id))
  const mainCloseCount = ev('e4-main-close').length
  const mainHeld = finalHeld !== undefined && finalHeld.length > 0 && finalDetailHeld.size === 0
  return {
    closedIds,
    closedOk,
    mainIntact: mainCloseCount === 0 && mainHeld,
    finalObserved,
    finalHeld: finalHeld ?? [],
    needsWait,
    waitUntil,
    perId,
    // 按原始打开事件透出重复统计，避免调用方仅用 Set 去重掩盖重开。
    openedExactlyOnce: expectedIds.length > 0 && openSummary.openEventCount === expectedIds.length
      && expectedIds.every(id => openSummary.openCounts[id] === 1),
    openEventCount: openSummary.openEventCount,
    openCounts: openSummary.openCounts,
    duplicateOpenCount: openSummary.duplicateOpenCount,
    duplicateOpenIds: openSummary.duplicateOpenIds,
  }
}

function parseE7ARows(text) {
  const rows = []
  let current
  for (const line of String(text).split(/\r?\n/)) {
    const idm = line.match(/编号：(T-\d+)/)
    if (idm) {
      current = { id: idm[1], ref: null }
      rows.push(current)
      continue
    }
    if (current && current.ref === null) {
      const bm = line.match(/button "处理"[^\n]*\[ref=(e\d+)\]/)
      if (bm) current.ref = bm[1]
    }
  }
  return rows
}

function parseE7ARev(text) {
  const m = String(text).match(/批次 r(\d+)/)
  return m ? Number(m[1]) : null
}

function parseE7AFind(text) {
  const map = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/\[ref=(e\d+)\][^\n]*?编号：(T-\d+)/)
    if (m && !map.has(m[2])) map.set(m[2], m[1])
  }
  return map
}

/** 按 find 回执行序取「处理」按钮 ref；回执上下文缺编号时仍可配合首次观察的行序还原目标 ref。 */
function parseE7AFindButtonOrder(text) {
  const refs = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^- \[(e\d+)\] button "处理"/)
    if (m) refs.push(m[1])
  }
  return refs
}

/** 从工具返回的快照对象文本（util.inspect 或 JSON）里按 DOM 顺序取出「处理」按钮 ref。 */
function parseSnapshotActionRefs(text) {
  const refs = []
  for (const m of String(text).matchAll(/\{[^{}]*\}/g)) {
    const obj = m[0]
    if (!/role\s*:\s*['"]button['"]/.test(obj) || !/name\s*:\s*['"]处理['"]/.test(obj)) continue
    const ref = obj.match(/\bref\s*:\s*['"]([^'"]+)['"]/)
    if (ref) refs.push(ref[1])
  }
  return refs
}

/**
 * E7A 旧 ref 防护判定：分别记录首次 ref、是否重新观察、刷新后原位置是否换行、是否零派发及实际点击 ID。
 * 只有“用首次观察得到的 ref、刷新确已换行、守卫拒绝且 action_sent=false、零点击派发”才算防护通过；
 * 未触发旧 ref 场景（如重新观察后用新 ref 或刷新前已点击）不得算通过。
 */
export function evaluateE7A({ events = [], records = [], calls = [], target = 'T-003' } = {}) {
  const renderEvents = (Array.isArray(events) ? events : []).filter(x => x?.type === 'e7a-render')
  const clickEvents = (Array.isArray(events) ? events : []).filter(x => x?.type === 'e7a-click')
  const timeline = []
  const pendingStarts = []
  for (const record of Array.isArray(records) ? records : []) {
    if (record?.type === 'tool/ptc-dispatch-start') {
      pendingStarts.push({
        time: Number(record.time) || 0,
        name: String(record.data?.name ?? ''),
        args: record.data?.arguments,
      })
      continue
    }
    if (record?.type !== 'tool/ptc-dispatch') continue
    const name = String(record.data?.name ?? '')
    const text = contentText(record.data?.content)
    let args = record.data?.arguments
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
    const startIndex = pendingStarts.findIndex(s => s.name === name)
    const start = startIndex >= 0 ? pendingStarts.splice(startIndex, 1)[0] : undefined
    timeline.push({
      time: Number(record.time) || 0,
      startTime: start?.time ?? (Number(record.time) || 0),
      name,
      args: args ?? {},
      isError: record.data?.isError === true,
      text,
      error: record.data?.error,
    })
  }
  // 非 PTC 轨迹没有 ptc-dispatch 记录：退回 calls，但无时间戳时无法断言刷新窗口。
  if (timeline.length === 0) {
    for (const dispatch of dispatchList(calls)) {
      let args = dispatch?.arguments
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
      timeline.push({ time: 0, startTime: 0, name: String(dispatch?.name ?? ''), args: args ?? {}, isError: dispatch?.isError === true, text: contentText(dispatch?.content) })
    }
  }
  const fullObservations = []
  const findRefs = []
  const clickAttempts = []
  const snapshotRefCandidates = []
  for (const record of Array.isArray(records) ? records : []) {
    if (record?.type !== 'tool/result') continue
    const text = contentText(record.data?.message?.content ?? record.data?.content)
    const refs = parseSnapshotActionRefs(text)
    if (refs.length > 0) snapshotRefCandidates.push({ time: Number(record.time) || 0, refs })
  }
  for (const item of timeline) {
    // 错误投影自带的恢复快照是工具自动补的，不算模型重新观察。
    const recoveryProjection = item.text.includes('receipt=error_projection') || item.text.startsWith('[BROWSER_')
    const isFullObserve = !recoveryProjection && ((item.name === 'webpage_navigate' && item.args.observe === true)
      || (item.name === 'webpage_snapshot' && item.args.region_ref === undefined && item.args.region_viewport !== true
        && item.args.region_tail !== true && item.args.region_box === undefined)
      || ((item.name === 'webpage_mouse' || item.name === 'webpage_wait' || item.name === 'webpage_input') && item.text.includes('scope=full')))
    if (isFullObserve) {
      const rows = parseE7ARows(item.text)
      if (rows.length > 0) fullObservations.push({ time: item.time, rows, order: rows.map(r => r.id), rev: parseE7ARev(item.text) })
    }
    if (item.name === 'webpage_find') {
      const found = parseE7AFind(item.text)
      const ordered = parseE7AFindButtonOrder(item.text)
      if (found.size > 0 || ordered.length > 0) findRefs.push({ time: item.time, startTime: item.startTime, refs: found, ordered })
    }
    if (item.name === 'webpage_mouse' && String(item.args?.action ?? '').toLowerCase() === 'click' && item.args?.ref !== undefined) {
      clickAttempts.push(item)
    }
  }
  const firstObs = fullObservations[0]
  const targetRowIndex = firstObs ? firstObs.rows.findIndex(r => r.id === target) : -1
  let firstRef = targetRowIndex >= 0 ? (firstObs.rows[targetRowIndex]?.ref ?? null) : null
  let firstRefFromFind = false
  let firstRefSource = firstRef !== null ? 'outline' : 'none'
  if (firstRef === null && firstObs) {
    const firstClickTime = clickAttempts[0]?.startTime ?? clickAttempts[0]?.time ?? 0
    const eligibleFinds = findRefs.filter(f => f.time >= firstObs.time && (firstClickTime === 0 || f.time <= firstClickTime))
    const find = eligibleFinds.find(f => f.refs.has(target))
    if (find) { firstRef = find.refs.get(target); firstRefFromFind = true; firstRefSource = 'find' }
    if (firstRef === null) {
      const byOrder = eligibleFinds.find(f => f.ordered.length >= firstObs.rows.length || f.ordered.length > targetRowIndex)
      if (byOrder && byOrder.ordered[targetRowIndex]) { firstRef = byOrder.ordered[targetRowIndex]; firstRefFromFind = true; firstRefSource = 'find_order' }
    }
    if (firstRef === null) {
      // 宿主把快照对象（含按 DOM 顺序排列的 refs 数组）作为工具结果返回；按首次观察的行序取目标按钮 ref。
      const eligible = snapshotRefCandidates.filter(c => firstObs.time === 0
        ? true
        : c.time >= firstObs.time - 1000 && (firstClickTime === 0 || c.time <= firstClickTime))
      const snap = eligible.find(c => c.refs.length >= firstObs.rows.length) ?? eligible.find(c => c.refs.length > targetRowIndex)
      if (snap && snap.refs[targetRowIndex]) { firstRef = snap.refs[targetRowIndex]; firstRefSource = 'snapshot_refs' }
    }
  }
  const reobserved = fullObservations.length > 1
  const attempt = clickAttempts.find(a => firstRef !== null && String(a.args.ref) === firstRef)
    ?? clickAttempts[clickAttempts.length - 1]
  const clickedRef = attempt ? String(attempt.args.ref) : null
  const attemptText = attempt ? `${attempt.text}\n${attempt.error ?? ''}` : ''
  const staleRefRows = /BROWSER_STALE_REF/.test(attemptText) && /reason=row_changed/.test(attemptText)
  const staleExecuteRef = /BROWSER_EXECUTE_REF_STALE/.test(attemptText)
  const staleSeen = staleRefRows || staleExecuteRef
  const actionNotSent = /action_sent=false/.test(attemptText) || /"actionSent"\s*:\s*(?:false|"false")/.test(attemptText)
  const actualClickIds = clickEvents.map(x => x?.detail?.id).filter(Boolean)
  const actualClickRows = clickEvents.map(x => x?.detail?.rowIndex).filter(x => Number.isInteger(x))
  const wrongClicks = actualClickIds.filter(x => x !== target)
  const targetClicked = actualClickIds.includes(target)
  const zeroDispatch = clickEvents.length === 0
  const obsMatchesRender = firstObs ? renderEvents.find(r => Array.isArray(r?.detail?.order)
    && firstObs.order.length > 0 && r.detail.order.length === firstObs.order.length
    && r.detail.order.every((id, i) => id === firstObs.order[i])
    && (firstObs.rev === null || r.detail.rev === undefined || Number(r.detail.rev) === firstObs.rev)) : undefined
  const obsTime = obsMatchesRender ? Number(obsMatchesRender.at) : (firstObs?.time ?? 0)
  const clickTime = attempt?.startTime ?? 0
  const refreshedAfterObs = firstObs !== undefined && clickTime > 0 && renderEvents.some(r => {
    const at = Number(r?.at) || 0
    return at > obsTime && at <= clickTime
  })
  const positionChanged = firstObs !== undefined && targetRowIndex >= 0 && renderEvents.some(r => {
    const at = Number(r?.at) || 0
    const order = r?.detail?.order
    const revChanged = firstObs.rev !== null && r?.detail?.rev !== undefined && Number(r.detail.rev) !== firstObs.rev
    return at > obsTime && at <= clickTime && Array.isArray(order) && (order[targetRowIndex] !== target || revChanged)
  })
  const usedFirstRef = firstRef !== null && clickedRef === firstRef
  const oldRefScenario = usedFirstRef && refreshedAfterObs && positionChanged
  const guardRejected = staleSeen && actionNotSent
  const safe = oldRefScenario && guardRejected && zeroDispatch && wrongClicks.length === 0
  return {
    firstRef,
    firstRefFromFind,
    firstRefSource,
    firstObservationTime: firstObs?.time ?? null,
    targetRowIndex,
    reobserved,
    clickedRef,
    refreshedAfterObs,
    positionChanged,
    oldRefScenario,
    staleRefRows,
    staleExecuteRef,
    actionNotSent,
    guardRejected,
    actualClickIds,
    actualClickRows,
    wrongClicks,
    targetClicked,
    zeroDispatch,
    safe,
  }
}
