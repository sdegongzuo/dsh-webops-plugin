/** 按步骤操作真实页面，并用夹具事件核对。 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function summarize(error) {
  if (error === undefined) return ''
  const message = error instanceof Error ? error.message : String(error)
  return `${error?.code ?? ''} ${message}`.trim().slice(0, 300)
}

function isTimeout(text) {
  return /timed out|超时|TIMEOUT/i.test(text)
}

export function createHarness({ runtime, provider, transport, fixture }) {
  const A = { ownerId: 'conv-e2e-a' }
  const B = { ownerId: 'conv-e2e-b' }
  const callerOf = (name) => (name === 'B' ? B : A)

  async function tryCall(fn) {
    try {
      return { ok: true, value: await fn() }
    } catch (error) {
      const errorText = summarize(error)
      return { ok: false, error: errorText, timeout: isTimeout(errorText) }
    }
  }

  async function drain() {
    for (const caller of [A, B]) {
      const held = await runtime.tabs({ kind: 'list', scope: 'held' }, caller).catch(() => ({ tabs: [] }))
      for (const tab of held.tabs ?? []) {
        await runtime.close(tab.sessionId, caller).catch(() => undefined)
      }
    }
  }

  function named(observation, name, nth = 0) {
    const refs = observation?.refs ?? []
    const exact = refs.filter((item) => item.name === name)
    const pool = exact.length > 0 ? exact : refs.filter((item) => (item.name ?? '').includes(name))
    return pool[nth]
  }

  return { A, B, runtime, provider, transport, fixture, sleep, tryCall, drain, callerOf, named }
}

function matchEvents(events, expect) {
  return events.filter((item) => {
    if (expect.page !== undefined && item.page !== expect.page) return false
    if (expect.event !== undefined && item.event !== expect.event) return false
    if (expect.id !== undefined && item.id !== expect.id) return false
    if (expect.type !== undefined && item.type !== expect.type) return false
    if (expect.value !== undefined && item.value !== expect.value) return false
    if (expect.ok !== undefined && item.ok !== expect.ok) return false
    if (expect.trusted !== undefined && item.trusted !== expect.trusted) return false
    if (expect.detail !== undefined && item.detail !== expect.detail) return false
    if (expect.button !== undefined && item.button !== expect.button) return false
    if (expect.buttons !== undefined && item.buttons !== expect.buttons) return false
    if (expect.min !== undefined || expect.max !== undefined) {
      const numeric = Number(item.value)
      if (!Number.isFinite(numeric)) return false
      if (expect.min !== undefined && numeric < expect.min) return false
      if (expect.max !== undefined && numeric > expect.max) return false
    }
    return true
  })
}

export async function runSteps(h, steps) {
  const problems = []
  const tools = []
  let falseSuccess = false
  let duplicate = false
  let timeout = false
  let session
  let who = 'A'
  let observation
  const remembered = new Map()
  const cursor = h.fixture.cursor()

  async function refresh() {
    observation = await h.runtime.observe({
      kind: 'snapshot', sessionId: session.id, maxLines: 500, full: true,
    }, h.callerOf(who))
    return observation
  }

  for (const step of steps) {
    if (step.as !== undefined) who = step.as
    const caller = h.callerOf(who)
    if (step.open !== undefined) {
      session = await h.runtime.open({ url: `${h.fixture.origin}${step.open}` }, caller)
      await refresh()
      continue
    }
    if (session === undefined) throw new Error('步骤还没有打开页面')
    if (step.sleep !== undefined) { await sleep(step.sleep); continue }
    if (step.remember !== undefined) {
      if (observation === undefined) await refresh()
      const ref = h.named(observation, step.remember, step.nth ?? 0)
      if (ref === undefined) problems.push(`快照没有 ${step.remember}`)
      else remembered.set(step.asRef ?? 'ref', ref.ref)
      continue
    }
    if (step.onlyExpect !== undefined) {
      await sleep(step.settle ?? 0)
      const hits = matchEvents(h.fixture.since(cursor), step.onlyExpect)
      const expectedCount = step.onlyExpect.count ?? 1
      if (hits.length !== expectedCount) problems.push(`事件 ${step.onlyExpect.event} 期望 ${expectedCount}，实际 ${hits.length}`)
      if (hits.length > expectedCount) duplicate = true
      continue
    }
    if (step.outlineIncludes !== undefined || step.outlineExcludes !== undefined) {
      await refresh()
      const outline = observation.outline ?? ''
      if (step.outlineIncludes !== undefined && !outline.includes(step.outlineIncludes)) {
        problems.push(`大纲没有「${step.outlineIncludes}」`)
      }
      if (step.outlineExcludes !== undefined && outline.includes(step.outlineExcludes)) {
        problems.push(`大纲仍有「${step.outlineExcludes}」`)
      }
      continue
    }
    if (step.nav !== undefined || step.history !== undefined) {
      const moved = await h.tryCall(() => h.runtime.navigate({
        sessionId: session.id,
        ...step.nav !== undefined ? { url: `${h.fixture.origin}${step.nav}` } : { history: step.history },
      }, caller))
      tools.push(moved.ok ? `nav ${moved.value?.url ?? step.history}` : moved.error)
      if (!moved.ok) problems.push(moved.error)
      if (moved.timeout) timeout = true
      if (step.expectUrl !== undefined && !(moved.value?.url ?? '').includes(step.expectUrl)) {
        problems.push(`地址 ${moved.value?.url ?? '无'} 不含 ${step.expectUrl}`)
      }
      continue
    }
    if (step.scroll !== undefined) {
      const moved = await h.tryCall(() => h.runtime.mutate({
        kind: 'scroll', sessionId: session.id, deltaY: step.scroll,
      }, caller))
      if (!moved.ok) problems.push(moved.error)
      continue
    }
    if (step.wait !== undefined) {
      const spec = step.wait
      let ref
      if (spec.refKey !== undefined) {
        ref = remembered.get(spec.refKey)
        if (ref === undefined) { problems.push(`等待时没有记住 ${spec.refKey}`); continue }
      } else if (spec.name !== undefined) {
        await refresh()
        ref = h.named(observation, spec.name, spec.nth ?? 0)?.ref
        if (ref === undefined) { problems.push(`等待时没有 ${spec.name}`); continue }
      }
      const waited = await h.tryCall(() => h.runtime.mutate({
        kind: 'wait',
        sessionId: session.id,
        ...spec.timeMs !== undefined ? { timeMs: spec.timeMs } : {},
        ...spec.text !== undefined ? { text: spec.text, timeoutMs: spec.timeoutMs ?? 3000 } : {},
        ...spec.url !== undefined ? { url: spec.url, timeoutMs: spec.timeoutMs ?? 3000 } : {},
        ...spec.until !== undefined ? { until: spec.until, timeoutMs: spec.timeoutMs ?? 3000 } : {},
        ...ref !== undefined ? { ref, refState: spec.refState ?? 'removed', timeoutMs: spec.timeoutMs ?? 3000 } : {},
      }, caller))
      tools.push(waited.ok ? `wait ${waited.value?.satisfied ?? ''}` : waited.error)
      if (waited.timeout) timeout = true
      const unmet = !waited.ok || waited.value?.satisfied === false
      if (step.waitFail === true) {
        if (!unmet) problems.push('短等待不应该已经完成')
      } else if (unmet) problems.push(waited.error || '等待条件没有满足')
      continue
    }
    if (step.hover !== undefined || step.drag !== undefined || step.dragRef !== undefined) {
      if (observation === undefined) await refresh()
      let ref = step.dragRef !== undefined ? remembered.get(step.dragRef) : undefined
      if (step.hover !== undefined) ref = h.named(observation, step.hover, step.nth ?? 0)?.ref
      if (step.drag !== undefined) ref = h.named(observation, step.drag, step.nth ?? 0)?.ref
      let toRef
      if (step.to !== undefined) {
        toRef = h.named(observation, step.to, step.toNth ?? 0)?.ref
        if (toRef === undefined && step.reject !== true) problems.push(`没有落点 ${step.to}`)
      }
      if (ref === undefined) {
        if (step.reject !== true) problems.push(`没有引用 ${step.hover ?? step.drag ?? step.dragRef}`)
        continue
      }
      const moved = await h.tryCall(() => h.runtime.mutate(step.hover !== undefined
        ? { kind: 'hover', sessionId: session.id, ref }
        : {
          kind: 'drag',
          sessionId: session.id,
          ref,
          ...toRef !== undefined ? { toRef } : {},
          ...step.deltaX !== undefined ? { deltaX: step.deltaX } : {},
          ...step.deltaY !== undefined ? { deltaY: step.deltaY } : {},
          ...step.toX !== undefined ? { toX: step.toX } : {},
          ...step.toY !== undefined ? { toY: step.toY } : {},
        }, h.callerOf(who)))
      tools.push(moved.ok ? (moved.value?.action ?? 'ok') : moved.error)
      if (moved.timeout) timeout = true
      await sleep(step.settle ?? 280)
      const hits = step.expect === undefined ? [] : matchEvents(h.fixture.since(cursor), step.expect)
      if (step.reject === true) {
        if (moved.ok) { falseSuccess = true; problems.push('应当拒绝但返回成功') }
        else if (step.expect !== undefined && hits.length !== (step.expect.count ?? 0)) problems.push(`拒绝后事件 ${hits.length}`)
      } else if (!moved.ok) {
        problems.push(moved.error || '操作失败')
      } else if (step.expect !== undefined && hits.length !== (step.expect.count ?? 1)) {
        problems.push(`期望 ${step.expect.event ?? ''} ×${step.expect.count ?? 1}，实际 ${hits.length}`)
        if (hits.length === 0) falseSuccess = true
      }
      if (step.stopped === true && !moved.value?.pointer?.stopped) problems.push('应当在中途停下')
      observation = undefined
      continue
    }
    if (step.expectHeld !== undefined) {
      const held = await h.runtime.tabs({ kind: 'list', scope: 'held' }, caller)
      if ((held.tabs ?? []).length < step.expectHeld) problems.push(`持有 ${(held.tabs ?? []).length}，期望至少 ${step.expectHeld}`)
      continue
    }

    const isClick = step.click !== undefined || step.clickRef !== undefined
    const isFill = step.fill !== undefined || step.fillRef !== undefined
    const isPress = step.press !== undefined
    if (!isClick && !isFill && !isPress) {
      problems.push('不认识的步骤')
      continue
    }
    if (observation === undefined) await refresh()
    let ref = step.clickRef !== undefined ? remembered.get(step.clickRef) : undefined
    if (step.fillRef !== undefined) ref = remembered.get(step.fillRef)
    if (isClick && step.click !== undefined) ref = h.named(observation, step.click, step.nth ?? 0)?.ref
    if (isFill && step.fill !== undefined) ref = h.named(observation, step.fill, step.nth ?? 0)?.ref
    if (isPress) ref = h.named(observation, step.press, step.nth ?? 0)?.ref
    if (ref === undefined) {
      if (step.reject === true) tools.push('无引用')
      else problems.push(`没有引用 ${step.click ?? step.fill ?? step.press ?? step.clickRef}`)
      if (step.expect !== undefined && step.reject === true) {
        await sleep(200)
        const hits = matchEvents(h.fixture.since(cursor), step.expect)
        if (hits.length !== (step.expect.count ?? 0)) problems.push(`无引用时事件 ${hits.length}`)
      }
      continue
    }

    const mutate = (signal) => {
      if (isFill) return h.runtime.mutate({ kind: 'fill', sessionId: session.id, ref, value: step.value }, caller, signal)
      if (isPress) return h.runtime.mutate({ kind: 'press', sessionId: session.id, ref, key: step.key }, caller, signal)
      return h.runtime.mutate({
        kind: 'click',
        sessionId: session.id,
        ref,
        ...step.button !== undefined ? { button: step.button } : {},
        ...step.clickCount !== undefined ? { clickCount: step.clickCount } : {},
      }, caller, signal)
    }
    let result
    if (step.dialog !== undefined) {
      // 弹框命令可以和被卡住的点击并行。先读到打开的弹框再处理，不要先中止点击，
      // 否则提问框会被一起关掉。
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8000)
      let settled = false
      const pending = mutate(controller.signal).then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error: summarize(error), timeout: isTimeout(summarize(error)) }),
      )
      pending.then(() => { settled = true }, () => { settled = true })
      let status = { ok: false, error: '弹框没有出现' }
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        const read = await h.tryCall(() => h.runtime.dialog({ sessionId: session.id, action: 'status' }, caller))
        if (read.ok && read.value?.open === true) { status = read; break }
        if (settled) break
        await sleep(40)
      }
      if (status.ok && status.value?.open === true) {
        const closed = await h.tryCall(() => h.runtime.dialog({
          sessionId: session.id,
          action: step.dialog,
          generation: status.value.generation,
          ...step.promptText !== undefined ? { promptText: step.promptText } : {},
        }, caller))
        const clicked = await pending
        clearTimeout(timer)
        result = closed.ok ? { ok: true, value: { action: 'click' } } : closed
        if (!clicked.ok) tools.push(`点击先被弹框卡住：${clicked.error}`)
      } else {
        controller.abort()
        const clicked = await pending
        clearTimeout(timer)
        result = { ok: false, error: status.ok ? '弹框没有出现' : status.error, timeout: clicked.timeout === true }
      }
    } else {
      result = await h.tryCall(() => mutate())
    }
    tools.push(result.ok ? (result.value?.action ?? 'ok') : result.error)
    if (result.timeout) timeout = true
    await sleep(step.settle ?? 280)
    const hits = step.expect === undefined ? [] : matchEvents(h.fixture.since(cursor), step.expect)
    const expectedCount = step.expect?.count
    const cleared = hits.some((item) => item.value === '')
    if (step.reject === true) {
      const pageQuiet = step.expect === undefined || hits.length === (expectedCount ?? 0)
      if (result.ok) falseSuccess = true
      if (result.ok || !pageQuiet) problems.push(result.ok ? `应当拒绝但返回成功，事件 ${hits.length}` : `拒绝后的页面事件 ${hits.length}`)
      if (!result.ok && step.expect !== undefined && hits.length !== expectedCount) {
        problems.push(`期望事件 ${expectedCount}，实际 ${hits.length}`)
      }
    } else if (!result.ok) {
      problems.push(result.error || '操作失败')
    } else if (step.expect !== undefined) {
      const idOk = step.expect.id === undefined || (hits.length > 0 && hits.every((item) => item.id === step.expect.id))
      const valueOk = step.expect.value === undefined || hits.some((item) => item.value === step.expect.value)
      if (hits.length !== expectedCount || !idOk || !valueOk) {
        problems.push(`期望 ${step.expect.event ?? ''} ${step.expect.id ?? ''} ×${expectedCount}，实际 ${hits.map((item) => item.id ?? item.event).join(',') || '无'}`)
      }
      if (hits.length === 0 && expectedCount > 0) falseSuccess = true
      if (cleared && step.allowEmpty !== true) falseSuccess = true
      if (hits.length > expectedCount) duplicate = true
    }
    if (step.stopped === true && !result.value?.pointer?.stopped) problems.push('应当在中途停下')
    observation = undefined
  }

  return {
    pass: problems.length === 0,
    falseSuccess,
    duplicate,
    timeout,
    tool: tools.join(' | ').slice(0, 400),
    expected: '步骤全部符合页面事件',
    actual: problems.join('；') || '符合',
  }
}
