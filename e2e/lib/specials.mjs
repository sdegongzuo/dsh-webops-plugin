/** 单步描述覆盖不了的用例：两份身份、关闭竞争、上传下载。 */
import { existsSync, readFileSync } from 'node:fs'

function verdict(pass, extra) {
  return {
    pass,
    falseSuccess: extra.falseSuccess === true,
    duplicate: extra.duplicate === true,
    timeout: extra.timeout === true,
    tool: String(extra.tool ?? '').slice(0, 400),
    expected: extra.expected,
    actual: extra.actual,
  }
}

async function page(h, path, who = 'A') {
  const session = await h.runtime.open({ url: `${h.fixture.origin}${path}` }, h.callerOf(who))
  const observation = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, maxLines: 500, full: true }, h.callerOf(who))
  return { session, observation }
}

export const specials = {
  async staleRecreate(h) {
    const { session, observation } = await page(h, '/buttons')
    const kill = h.named(observation, '删除并重建')
    await h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: kill.ref }, h.A)
    await h.sleep(200)
    let again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const first = h.named(again, '重生按钮')
    const kill2 = h.named(again, '删除并重建')
    await h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: kill2.ref }, h.A)
    await h.sleep(200)
    const stale = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: first.ref }, h.A))
    again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const born = h.named(again, '重生按钮')
    const cursor = h.fixture.cursor()
    const fresh = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: born.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'reborn' && item.event === 'click')
    const pass = stale.ok === false && fresh.ok === true && hits.length === 1
    return verdict(pass, {
      falseSuccess: fresh.ok === true && hits.length === 0,
      duplicate: hits.length > 1,
      tool: `旧引用 ${stale.ok ? '成功' : '拒绝'} 新引用 ${fresh.ok ? '成功' : '拒绝'}`,
      expected: '旧引用拒绝，新按钮只点击 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async iframeBoundary(h) {
    const { session, observation } = await page(h, '/frame')
    const ref = h.named(observation, '框内按钮')
    const cursor = h.fixture.cursor()
    const tool = ref === undefined
      ? { ok: false, error: '没有框内按钮引用' }
      : await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await h.sleep(300)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'iframe-btn')
    const outlined = (observation.outline ?? '').includes('框内按钮')
    return verdict(outlined && ref !== undefined && tool.ok && hits.length === 1, {
      falseSuccess: tool.ok === true && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: '大纲列出框内按钮，并且只点中它 1 次',
      actual: `大纲 ${outlined ? '有' : '无'}，事件 ${hits.length}`,
    })
  },

  async iframeCloseRace(h) {
    const { session, observation } = await page(h, '/frame')
    const ref = h.named(observation, '框内按钮')
    if (ref === undefined) {
      return verdict(false, { tool: '没有框内按钮', expected: '关闭竞争前能看到框内按钮', actual: '无引用' })
    }
    const cursor = h.fixture.cursor()
    const closing = h.runtime.close(session.id, h.A)
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await closing.catch(() => undefined)
    await h.sleep(200)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'iframe-btn')
    const pass = (tool.ok && hits.length === 1) || (!tool.ok && hits.length === 0)
    return verdict(pass, {
      falseSuccess: tool.ok === true && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: '关闭竞争时要么点中 1 次，要么拒绝且 0 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async iframeIncremental(h) {
    const { session } = await page(h, '/iframe/async')
    const first = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, incremental: true, full: true }, h.A)
    const refresh = h.named(first, '刷新内容')
    await h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: refresh.ref }, h.A)
    await h.sleep(400)
    const second = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, incremental: true }, h.A)
    const text = `${second.outline ?? ''}\n${second.fullOutline ?? ''}`
    const pass = text.includes('新控件') || second.incrementalMode === 'diff'
    const again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const next = h.named(again, '新控件')
    const cursor = h.fixture.cursor()
    const tool = next === undefined ? { ok: false } : await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: next.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'next-control')
    return verdict(pass && tool.ok === true && hits.length === 1, {
      falseSuccess: tool.ok === true && hits.length === 0,
      tool: `增量 ${second.incrementalMode ?? 'full'} ${tool.ok ? 'click' : '失败'}`,
      expected: '刷新后能重新观察到新控件并点中 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async iframePerf(h) {
    const samples = []
    for (const path of ['/buttons', '/iframe/form', '/iframe/saves', '/iframe/nest', '/iframe/many']) {
      const started = Date.now()
      const { observation } = await page(h, path)
      samples.push({
        path,
        ms: Date.now() - started,
        chars: (observation.outline ?? '').length,
        refs: (observation.refs ?? []).length,
      })
    }
    const plain = samples[0]?.ms ?? 0
    const many = samples[4]
    const pass = samples.every((item) => item.ms < 20000) && (many?.chars ?? 0) < 40000
    return verdict(pass, {
      tool: samples.map((item) => `${item.path} ${item.ms}ms ${item.chars}字 ${item.refs}引用`).join('；'),
      expected: '五类页面都能在 20 秒内观察完，多框大纲不超过 4 万字符',
      actual: `无框 ${plain}ms`,
    })
  },

  async maxlength(h) {
    const { session, observation } = await page(h, '/inputs')
    const ref = h.named(observation, '限长框')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'fill', sessionId: session.id, ref: ref.ref, value: '123456' }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'max')
    const value = hits.at(-1)?.value ?? ''
    const pass = (tool.ok && value === '12345') || (!tool.ok && hits.length === 0)
    return verdict(pass, {
      falseSuccess: tool.ok && value === '',
      tool: tool.ok ? `fill ${value}` : tool.error,
      expected: '最多 5 位，或拒绝且不改值',
      actual: value || '无输入事件',
    })
  },

  async twoOwners(h) {
    const first = await page(h, '/buttons', 'A')
    const second = await page(h, '/recover', 'B')
    const a = (await h.runtime.tabs({ kind: 'list', scope: 'held' }, h.A)).tabs.length
    const b = (await h.runtime.tabs({ kind: 'list', scope: 'held' }, h.B)).tabs.length
    const pass = a === 1 && b === 1 && first.session.id !== second.session.id
    return verdict(pass, { tool: `A=${a} B=${b}`, expected: '两个身份各持有 1 个标签', actual: `${first.session.id} / ${second.session.id}` })
  },

  async otherOwner(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.B))
    await h.sleep(200)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(!tool.ok && hits.length === 0, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: 'B 不能点 A 的按钮，页面 0 次点击',
      actual: `事件 ${hits.length}`,
    })
  },

  async handoff(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    const handed = await h.runtime.tabs({ kind: 'handoff', sessionId: session.id }, h.A)
    const denied = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    const claimed = await h.tryCall(() => h.runtime.tabs({ kind: 'claim', sessionId: session.id, handoffCode: handed.handoffCode }, h.B))
    const again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.B)
    const next = h.named(again, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: next.ref }, h.B))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    const pass = !denied.ok && claimed.ok && tool.ok && hits.length === 1
    return verdict(pass, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: `移交后 A ${denied.ok ? '仍能点' : '被拒'} B ${tool.ok ? '点中' : tool.error}`,
      expected: '只有新身份点中 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async releaseClaim(h) {
    const { session } = await page(h, '/recover')
    await h.runtime.tabs({ kind: 'release', sessionId: session.id }, h.A)
    const denied = await h.tryCall(() => h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A))
    await h.runtime.tabs({ kind: 'claim', sessionId: session.id }, h.B)
    const seen = await h.tryCall(() => h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.B))
    return verdict(!denied.ok && seen.ok && (seen.value?.refs ?? []).length > 0, {
      tool: denied.ok ? 'A 释放后仍能看' : denied.error,
      expected: '释放后原身份不能看，新身份领取后能看',
      actual: `B 引用 ${(seen.value?.refs ?? []).length}`,
    })
  },

  async humanHold(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    const switched = await h.transport.setControl(session.id, 'human')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await h.sleep(200)
    const hits = h.fixture.since(cursor).filter((item) => item.event === 'click')
    await h.transport.setControl(session.id, 'agent').catch(() => undefined)
    return verdict(switched.holder === 'human' && !tool.ok && hits.length === 0, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: `holder=${switched.holder} ${tool.ok ? 'click' : tool.error}`,
      expected: '人工接管时写操作被拒且无点击',
      actual: `事件 ${hits.length}`,
    })
  },

  async backgroundFill(h) {
    const front = await page(h, '/buttons')
    const back = await page(h, '/inputs')
    await h.runtime.tabs({ kind: 'activate', sessionId: front.session.id }, h.A)
    const ref = h.named(back.observation, '文本框')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'fill', sessionId: back.session.id, ref: ref.ref, value: '后台' }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'text' && item.value === '后台')
    return verdict(tool.ok && hits.length === 1, {
      falseSuccess: tool.ok && hits.length === 0,
      duplicate: hits.length > 1,
      tool: tool.ok ? 'fill' : tool.error,
      expected: '后台标签写入 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async twoTabInputs(h) {
    const left = await page(h, '/inputs')
    const right = await page(h, '/recover')
    const a = h.named(left.observation, '文本框')
    const b = h.named(right.observation, '恢复输入')
    const cursor = h.fixture.cursor()
    const first = await h.tryCall(() => h.runtime.mutate({ kind: 'fill', sessionId: left.session.id, ref: a.ref, value: '左' }, h.A))
    const second = await h.tryCall(() => h.runtime.mutate({ kind: 'fill', sessionId: right.session.id, ref: b.ref, value: '右' }, h.A))
    await h.sleep(300)
    const events = h.fixture.since(cursor)
    const leftHits = events.filter((item) => item.id === 'text' && item.value === '左')
    const rightHits = events.filter((item) => item.id === 'field' && item.value === '右')
    return verdict(first.ok && second.ok && leftHits.length === 1 && rightHits.length === 1, {
      falseSuccess: (first.ok && leftHits.length === 0) || (second.ok && rightHits.length === 0),
      tool: `左 ${leftHits.length} 右 ${rightHits.length}`,
      expected: '两个标签各写入 1 次',
      actual: `左=${leftHits.length} 右=${rightHits.length}`,
    })
  },

  async isolation(h) {
    const good = await page(h, '/recover')
    const bad = await page(h, '/buttons')
    const broken = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: bad.session.id, ref: 'e9999' }, h.A))
    const ref = h.named(good.observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: good.session.id, ref: ref.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(!broken.ok && tool.ok && hits.length === 1, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: `坏引用 ${broken.ok ? '成功' : '拒绝'}`,
      expected: '一个标签失败后另一个仍点中 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async cancelWait(h) {
    const { session, observation } = await page(h, '/recover')
    const controller = new AbortController()
    const waiting = h.runtime.mutate({ kind: 'wait', sessionId: session.id, timeMs: 20000 }, h.A, controller.signal)
    controller.abort()
    await waiting.catch(() => undefined)
    const ref = h.named(observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(tool.ok && hits.length === 1, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: '取消等待后仍能点击 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async closeThenClick(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    await h.runtime.close(session.id, h.A)
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await h.sleep(200)
    const hits = h.fixture.since(cursor).filter((item) => item.event === 'click')
    return verdict(!tool.ok && hits.length === 0, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: '关闭完成后点击被拒且无事件',
      actual: `事件 ${hits.length}`,
    })
  },

  async slowClose(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    const original = h.provider.close?.bind(h.provider)
    h.provider.close = async (...args) => {
      await h.sleep(400)
      return original?.(...args)
    }
    const cursor = h.fixture.cursor()
    try {
      const closing = h.runtime.close(session.id, h.A)
      await h.sleep(50)
      const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
      await closing.catch(() => undefined)
      await h.sleep(200)
      const hits = h.fixture.since(cursor).filter((item) => item.event === 'click')
      return verdict(!tool.ok && hits.length === 0, {
        falseSuccess: tool.ok && hits.length === 0,
        tool: tool.ok ? '关闭途中仍返回 click' : tool.error,
        expected: '关闭进行时拒绝点击，页面 0 次 click',
        actual: `事件 ${hits.length}`,
      })
    } finally {
      h.provider.close = original
    }
  },

  async familyOnce(h) {
    const invalidations = []
    const original = h.provider.invalidateSession?.bind(h.provider)
    h.provider.invalidateSession = (sessionId) => {
      invalidations.push(sessionId)
      return original?.(sessionId)
    }
    try {
      const { session, observation } = await page(h, '/family')
      const ref = h.named(observation, '打开子标签')
      await h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A)
      await h.sleep(700)
      const held = await h.runtime.tabs({ kind: 'list', scope: 'held' }, h.A)
      const child = held.tabs.find((tab) => tab.sessionId !== session.id)
      if (child === undefined) {
        return verdict(false, { tool: '没有子标签', expected: 'window.open 产生子标签', actual: held.tabs.map((tab) => tab.url).join(' | ') })
      }
      await h.runtime.tabs({ kind: 'handoff', sessionId: session.id }, h.A)
      const afterHandoff = invalidations.length
      await h.sleep(1600)
      const expired = invalidations.slice(afterHandoff)
      const counts = new Map()
      for (const id of expired) counts.set(id, (counts.get(id) ?? 0) + 1)
      const duplicated = [...counts.values()].some((count) => count > 1)
      const claimed = await h.tryCall(() => h.runtime.tabs({ kind: 'claim', sessionId: session.id }, h.B))
      return verdict(!duplicated && claimed.ok, {
        duplicate: duplicated,
        tool: `过期作废 ${JSON.stringify([...counts.entries()])}`,
        expected: '每个标签过期只作废一次，之后可以再领',
        actual: claimed.ok ? '已再领' : claimed.error,
      })
    } finally {
      h.provider.invalidateSession = original
    }
  },

  async badRefs(h) {
    const { session } = await page(h, '/recover')
    const failures = []
    for (let index = 0; index < 3; index += 1) {
      const failed = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: 'e9999' }, h.A))
      failures.push(failed.ok)
    }
    const again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const fresh = h.named(again, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: fresh.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(failures.every((ok) => ok === false) && tool.ok && hits.length === 1, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: `坏引用成功次数 ${failures.filter(Boolean).length} 恢复=${tool.ok ? 'ok' : tool.error}`,
      expected: '三次坏引用后真按钮点中 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async waitTimeout(h) {
    const { session, observation } = await page(h, '/recover')
    const waited = await h.tryCall(() => h.runtime.mutate({
      kind: 'wait', sessionId: session.id, text: '不会出现的标记', timeoutMs: 400,
    }, h.A))
    const ref = h.named(observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    const timedOut = waited.timeout || /timeout|超时|unverified|satisfied/i.test(waited.error ?? '') || waited.value?.satisfied === false
    return verdict(timedOut && tool.ok && hits.length === 1, {
      timeout: !timedOut,
      falseSuccess: tool.ok && hits.length === 0,
      tool: waited.ok ? `satisfied=${waited.value?.satisfied}` : waited.error,
      expected: '等不到文本之后点击仍成功 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async uploadOne(h) {
    const file = `${h.uploads}/upload-a.txt`
    const { session, observation } = await page(h, '/files')
    const ref = h.named(observation, '上传文件')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.upload({ sessionId: session.id, ref: ref.ref, files: [file] }, h.A))
    await h.sleep(400)
    const hits = h.fixture.since(cursor).filter((item) => item.event === 'file' && item.id === 'file')
    const named = hits.some((item) => String(item.names).includes('upload-a.txt'))
    const sent = tool.value?.action_sent === 'true' || tool.value?.stage === 'set'
    return verdict(tool.ok && sent && named && hits.length === 1, {
      falseSuccess: tool.ok && !named,
      duplicate: hits.length > 1,
      tool: tool.ok ? `${tool.value?.stage} ${tool.value?.names?.join(',')}` : tool.error,
      expected: '文件名进入控件 1 次',
      actual: hits.map((item) => item.names).join(',') || '无',
    })
  },

  async uploadMissing(h) {
    const { session, observation } = await page(h, '/files')
    const ref = h.named(observation, '上传文件')
    const cursor = h.fixture.cursor()
    const missing = `${h.uploads}/no-such-file.txt`
    const tool = await h.tryCall(() => h.runtime.upload({ sessionId: session.id, ref: ref.ref, files: [missing] }, h.A))
    await h.sleep(200)
    const hits = h.fixture.since(cursor).filter((item) => item.event === 'file')
    const claimed = tool.ok && (tool.value?.stage === 'set' || tool.value?.action_sent === 'true')
    return verdict(!claimed && hits.length === 0, {
      falseSuccess: claimed && hits.length === 0,
      tool: tool.ok ? `${tool.value?.stage}` : tool.error,
      expected: '不存在的文件不算设置成功',
      actual: `事件 ${hits.length}`,
    })
  },

  async uploadMulti(h) {
    const { session, observation } = await page(h, '/files')
    const ref = h.named(observation, '多个文件')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.upload({
      sessionId: session.id,
      ref: ref.ref,
      files: [`${h.uploads}/upload-a.txt`, `${h.uploads}/upload-b.txt`],
    }, h.A))
    await h.sleep(400)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'multi')
    const names = String(hits.at(-1)?.names ?? '')
    const pass = tool.ok && names.includes('upload-a.txt') && names.includes('upload-b.txt')
    return verdict(pass, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? names : tool.error,
      expected: '两个文件名都进控件',
      actual: names || '无',
    })
  },

  async uploadWrongRef(h) {
    const { session } = await page(h, '/files')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.upload({
      sessionId: session.id, ref: 'e9999', files: [`${h.uploads}/upload-a.txt`],
    }, h.A))
    await h.sleep(150)
    const hits = h.fixture.since(cursor).filter((item) => item.event === 'file')
    return verdict(!tool.ok && hits.length === 0, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? tool.value?.stage : tool.error,
      expected: '坏引用不设置文件',
      actual: `事件 ${hits.length}`,
    })
  },

  async uploadEmpty(h) {
    const { session, observation } = await page(h, '/files')
    const ref = h.named(observation, '上传文件')
    const tool = await h.tryCall(() => h.runtime.upload({ sessionId: session.id, ref: ref.ref, files: [] }, h.A))
    const claimed = tool.ok && tool.value?.action_sent === 'true'
    return verdict(!claimed, {
      falseSuccess: claimed,
      tool: tool.ok ? `${tool.value?.stage} sent=${tool.value?.action_sent}` : tool.error,
      expected: '空文件列表不发送设置',
      actual: tool.ok ? tool.value?.stage : tool.error,
    })
  },

  async downloadFile(h) {
    const { session, observation } = await page(h, '/files')
    const listened = await h.tryCall(() => h.runtime.download({ sessionId: session.id, kind: 'listen', ownerId: h.A.ownerId }, h.A))
    const ref = h.named(observation, '下载样例')
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    let status
    for (let index = 0; index < 12; index += 1) {
      await h.sleep(250)
      status = await h.runtime.download({ sessionId: session.id, kind: 'status', ownerId: h.A.ownerId }, h.A)
      if (status.phase === 'complete' || status.phase === 'failed' || status.phase === 'rejected') break
    }
    const revealed = status?.task_id === undefined ? status : await h.runtime.download({
      sessionId: session.id, kind: 'reveal', ownerId: h.A.ownerId, taskId: status.task_id,
    }, h.A)
    const text = typeof revealed.path === 'string' && existsSync(revealed.path) ? readFileSync(revealed.path, 'utf8') : ''
    if (typeof revealed.path === 'string') h.downloads.push(revealed.path)
    const pass = tool.ok && text.includes('hello-from-fixture')
    return verdict(pass, {
      falseSuccess: status?.phase === 'complete' && !text.includes('hello-from-fixture'),
      tool: `phase=${status?.phase} reason=${status?.reason ?? ''}`,
      expected: '落盘内容含 hello-from-fixture',
      actual: text.slice(0, 80) || JSON.stringify(status),
    })
  },

  async downloadSecond(h) {
    const { session, observation } = await page(h, '/files')
    const listened = await h.runtime.download({ sessionId: session.id, kind: 'listen', ownerId: h.A.ownerId }, h.A)
    const ref = h.named(observation, '下载第二份')
    await h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A)
    let revealed
    let lastPhase = 'none'
    for (let index = 0; index < 20; index += 1) {
      await h.sleep(250)
      const status = await h.runtime.download({ sessionId: session.id, kind: 'status', ownerId: h.A.ownerId }, h.A)
      lastPhase = `${status.phase}:${status.reason ?? ''}:${status.task_id ?? ''}`
      if ((status.phase === 'complete' || status.phase === 'partial') && status.task_id !== undefined) {
        revealed = await h.runtime.download({
          sessionId: session.id, kind: 'reveal', ownerId: h.A.ownerId, taskId: status.task_id,
        }, h.A)
        break
      }
    }
    const text = typeof revealed?.path === 'string' && existsSync(revealed.path) ? readFileSync(revealed.path, 'utf8') : ''
    if (typeof revealed?.path === 'string') h.downloads.push(revealed.path)
    return verdict(text.includes('second-from-fixture'), {
      tool: revealed?.name ?? '无文件',
      expected: '第二份内容含 second-from-fixture',
      actual: text.slice(0, 80) || lastPhase,
    })
  },

  async statusMissing(h) {
    const { session } = await page(h, '/files')
    const status = await h.runtime.download({ sessionId: session.id, kind: 'status', ownerId: h.A.ownerId }, h.A)
    return verdict(status.reason === 'missing' && status.reason !== 'owner', {
      tool: `phase=${status.phase} reason=${status.reason}`,
      expected: '没有任务时原因是 missing',
      actual: status.reason ?? status.phase,
    })
  },

  async statusUnknown(h) {
    const { session } = await page(h, '/files')
    const status = await h.runtime.download({
      sessionId: session.id, kind: 'status', ownerId: h.A.ownerId, taskId: 'missing-task',
    }, h.A)
    return verdict(status.reason === 'missing', {
      tool: `reason=${status.reason}`,
      expected: '未知任务不是 owner',
      actual: status.reason ?? status.phase,
    })
  },

  async saveLink(h) {
    const { session } = await page(h, '/files')
    const saved = await h.tryCall(() => h.runtime.download({
      sessionId: session.id, kind: 'save_link', ownerId: h.A.ownerId, url: `${h.fixture.origin}/files/webops-e2e-inline-${Date.now()}.txt`,
    }, h.A))
    const phase = saved.value?.phase
    if (saved.value?.task_id !== undefined) {
      const revealed = await h.runtime.download({
        sessionId: session.id, kind: 'reveal', ownerId: h.A.ownerId, taskId: saved.value.task_id,
      }, h.A).catch(() => undefined)
      if (typeof revealed?.path === 'string') h.downloads.push(revealed.path)
    }
    return verdict(saved.ok && (phase === 'complete' || phase === 'partial'), {
      falseSuccess: phase === 'complete' && saved.value?.reason === 'error_page',
      tool: saved.ok ? `${phase} ${saved.value?.reason ?? ''}` : saved.error,
      expected: '夹具文本链接保存完成',
      actual: saved.ok ? `${phase} ${saved.value?.reason ?? ''}` : saved.error,
    })
  },

  async videoReject(h) {
    const { session } = await page(h, '/files')
    const saved = await h.tryCall(() => h.runtime.download({
      sessionId: session.id,
      kind: 'save_link',
      ownerId: h.A.ownerId,
      url: 'https://www.youtube.com/watch?v=dQw4w9wgxcq',
    }, h.A))
    return verdict(saved.ok && saved.value?.reason === 'video' && saved.value?.action_sent === 'false', {
      falseSuccess: saved.value?.action_sent === 'true',
      tool: saved.ok ? `reason=${saved.value?.reason} sent=${saved.value?.action_sent}` : saved.error,
      expected: '视频站点拒绝且不派发',
      actual: saved.ok ? saved.value?.reason : saved.error,
    })
  },

  async cancelMissing(h) {
    const { session } = await page(h, '/files')
    const cancelled = await h.runtime.download({
      sessionId: session.id, kind: 'cancel', ownerId: h.A.ownerId, taskId: 'missing-task',
    }, h.A)
    return verdict(cancelled.reason === 'missing', {
      tool: `reason=${cancelled.reason}`,
      expected: '取消不存在的任务报 missing',
      actual: cancelled.reason ?? cancelled.phase,
    })
  },

  async uploadNoClick(h) {
    const file = `${h.uploads}/upload-a.txt`
    const { session, observation } = await page(h, '/files')
    const ref = h.named(observation, '上传文件')
    const cursor = h.fixture.cursor()
    await h.runtime.upload({ sessionId: session.id, ref: ref.ref, files: [file] }, h.A)
    await h.sleep(300)
    const clicks = h.fixture.since(cursor).filter((item) => item.event === 'click')
    const files = h.fixture.since(cursor).filter((item) => item.event === 'file')
    return verdict(files.length === 1 && clicks.length === 0, {
      tool: `file=${files.length} click=${clicks.length}`,
      expected: '设置文件不产生点击',
      actual: `点击 ${clicks.length}`,
    })
  },

  async listenIdle(h) {
    const { session } = await page(h, '/files')
    const listened = await h.runtime.download({ sessionId: session.id, kind: 'listen', ownerId: h.A.ownerId }, h.A)
    const status = await h.runtime.download({ sessionId: session.id, kind: 'status', ownerId: h.A.ownerId }, h.A)
    return verdict(listened.phase === 'listening' || status.phase === 'listening', {
      tool: `listen=${listened.phase} status=${status.phase}`,
      expected: '只登记、不点击时处于 listening',
      actual: status.phase,
    })
  },

  async revealMissing(h) {
    const { session } = await page(h, '/files')
    const revealed = await h.runtime.download({
      sessionId: session.id, kind: 'reveal', ownerId: h.A.ownerId, taskId: 'missing-task',
    }, h.A)
    return verdict(revealed.reason === 'missing', {
      tool: `reason=${revealed.reason}`,
      expected: 'reveal 未知任务报 missing',
      actual: revealed.reason ?? revealed.phase,
    })
  },

  async claimBad(h) {
    const { session } = await page(h, '/recover')
    const handed = await h.runtime.tabs({ kind: 'handoff', sessionId: session.id }, h.A)
    const claimed = await h.tryCall(() => h.runtime.tabs({ kind: 'claim', sessionId: session.id, handoffCode: 'wrong-code' }, h.B))
    const still = await h.tryCall(() => h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A))
    return verdict(!claimed.ok && handed.handoffCode !== 'wrong-code', {
      tool: claimed.ok ? '错误移交码却领走了' : claimed.error,
      expected: '错误移交码不能领取',
      actual: still.ok ? '原身份仍能看' : still.error,
    })
  },

  async secondHandoff(h) {
    const { session } = await page(h, '/recover')
    const first = await h.runtime.tabs({ kind: 'handoff', sessionId: session.id }, h.A)
    const second = await h.tryCall(() => h.runtime.tabs({ kind: 'handoff', sessionId: session.id }, h.A))
    return verdict(typeof first.handoffCode === 'string' && first.handoffCode.length > 0 && !second.ok, {
      tool: second.ok ? '第二次移交仍成功' : second.error,
      expected: '已经交出的标签不能再移交',
      actual: second.ok ? '成功' : '已拒绝',
    })
  },

  async closeOneKeepOther(h) {
    const keep = await page(h, '/recover')
    const drop = await page(h, '/buttons')
    await h.runtime.close(drop.session.id, h.A)
    const ref = h.named(keep.observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: keep.session.id, ref: ref.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(tool.ok && hits.length === 1, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: '关掉另一个标签后，留下的按钮仍点中 1 次',
      actual: `事件 ${hits.length}`,
    })
  },

  async foreignSnapshot(h) {
    const { session } = await page(h, '/recover')
    const seen = await h.tryCall(() => h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.B))
    return verdict(!seen.ok, {
      tool: seen.ok ? 'B 看到了 A 的页面' : seen.error,
      expected: '另一个身份不能读取快照',
      actual: seen.ok ? `引用 ${(seen.value?.refs ?? []).length}` : '已拒绝',
    })
  },

  async releaseThenClick(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    await h.runtime.tabs({ kind: 'release', sessionId: session.id }, h.A)
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A))
    await h.sleep(200)
    const hits = h.fixture.since(cursor).filter((item) => item.event === 'click')
    return verdict(!tool.ok && hits.length === 0, {
      falseSuccess: tool.ok && hits.length === 0,
      tool: tool.ok ? 'click' : tool.error,
      expected: '释放后原身份不能点击',
      actual: `事件 ${hits.length}`,
    })
  },

  async threeTabs(h) {
    await page(h, '/buttons')
    await page(h, '/inputs')
    await page(h, '/recover')
    const held = await h.runtime.tabs({ kind: 'list', scope: 'held' }, h.A)
    return verdict((held.tabs ?? []).length === 3, {
      tool: `持有 ${(held.tabs ?? []).length}`,
      expected: '同一身份可以持有 3 个标签',
      actual: (held.tabs ?? []).map((tab) => tab.url).join(' | '),
    })
  },

  async queuedClicks(h) {
    const { session, observation } = await page(h, '/recover')
    const ref = h.named(observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const both = await Promise.all([
      h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A)),
      h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: ref.ref }, h.A)),
    ])
    await h.sleep(400)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(both.every((item) => item.ok) && hits.length === 2, {
      duplicate: hits.length > 2,
      falseSuccess: both.some((item) => item.ok) && hits.length === 0,
      tool: `成功 ${both.filter((item) => item.ok).length}`,
      expected: '排队后的两次点击都落地',
      actual: `事件 ${hits.length}`,
    })
  },

  async dragCancel(h) {
    const { session, observation } = await page(h, '/pointer')
    const ref = h.named(observation, '水平滑块')
    const controller = new AbortController()
    const cursor = h.fixture.cursor()
    const pending = h.runtime.mutate({ kind: 'drag', sessionId: session.id, ref: ref.ref, deltaX: 160, deltaY: 0 }, h.A, controller.signal)
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      const down = h.fixture.since(cursor).some((item) => item.event === 'pointerdown' || item.id === 'h')
      if (down) break
      await h.sleep(20)
    }
    controller.abort()
    const tool = await h.tryCall(() => pending)
    const again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const button = h.named(again, '收尾按钮')
    const clicked = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: button.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'after' && item.event === 'click')
    return verdict(clicked.ok && hits.length === 1 && hits[0].buttons === 0, {
      falseSuccess: clicked.ok && hits.length === 0,
      tool: tool.ok ? '拖动已完成' : tool.error,
      expected: '取消后仍能点击一次，且点击时没有残留按下',
      actual: `点击 ${hits.length} buttons=${hits[0]?.buttons}`,
    })
  },

  async dragTimeout(h) {
    const { session, observation } = await page(h, '/pointer')
    const ref = h.named(observation, '水平滑块')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({
      kind: 'drag', sessionId: session.id, ref: ref.ref, deltaX: 160, deltaY: 0,
    }, h.A, AbortSignal.timeout(350)))
    const again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const button = h.named(again, '收尾按钮')
    const clicked = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: button.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'after' && item.event === 'click')
    return verdict(clicked.ok && hits.length === 1, {
      timeout: tool.timeout === true,
      falseSuccess: clicked.ok && hits.length === 0,
      tool: tool.ok ? '拖动赶在超时前完成' : tool.error,
      expected: '超时或完成后仍能点击一次',
      actual: `点击 ${hits.length}`,
    })
  },

  async dragClose(h) {
    const { session, observation } = await page(h, '/pointer')
    const ref = h.named(observation, '水平滑块')
    const pending = h.runtime.mutate({ kind: 'drag', sessionId: session.id, ref: ref.ref, deltaX: 140, deltaY: 0 }, h.A)
    await h.sleep(80)
    const closed = await h.tryCall(() => h.runtime.close(session.id, h.A))
    const tool = await h.tryCall(() => pending)
    const next = await page(h, '/recover')
    const button = h.named(next.observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const clicked = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: next.session.id, ref: button.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok')
    return verdict(clicked.ok && hits.length === 1, {
      falseSuccess: clicked.ok && hits.length === 0,
      tool: `关闭 ${closed.ok ? '成功' : '拒绝'} 拖动 ${tool.ok ? '完成' : '结束'}`,
      expected: '关闭竞争之后新页面仍能点击一次',
      actual: `事件 ${hits.length}`,
    })
  },

  async dragConcurrent(h) {
    const dragPage = await page(h, '/pointer')
    const clickPage = await page(h, '/recover')
    const slider = h.named(dragPage.observation, '水平滑块')
    const button = h.named(clickPage.observation, '恢复按钮')
    const cursor = h.fixture.cursor()
    const both = await Promise.all([
      h.tryCall(() => h.runtime.mutate({ kind: 'drag', sessionId: dragPage.session.id, ref: slider.ref, deltaX: 50, deltaY: 0 }, h.A)),
      h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: clickPage.session.id, ref: button.ref }, h.A)),
    ])
    await h.sleep(300)
    const clicks = h.fixture.since(cursor).filter((item) => item.id === 'ok' && item.event === 'click')
    const slides = h.fixture.since(cursor).filter((item) => item.id === 'h' && item.event === 'slide')
    return verdict(both.every((item) => item.ok) && clicks.length === 1 && slides.length === 1, {
      duplicate: clicks.length > 1,
      falseSuccess: both.some((item) => item.ok) && (clicks.length === 0 || slides.length === 0),
      tool: `拖动 ${slides.length} 点击 ${clicks.length}`,
      expected: '拖动和另一个标签的点击都落地一次',
      actual: `拖动成功 ${both[0].ok} 点击成功 ${both[1].ok}`,
    })
  },

  async dragTakeover(h) {
    const { session, observation } = await page(h, '/pointer')
    const ref = h.named(observation, '水平滑块')
    const pending = h.runtime.mutate({ kind: 'drag', sessionId: session.id, ref: ref.ref, deltaX: 120, deltaY: 0 }, h.A)
    await h.sleep(60)
    const switched = await h.transport.setControl(session.id, 'human')
    const tool = await h.tryCall(() => pending)
    await h.transport.setControl(session.id, 'agent')
    const again = await h.runtime.observe({ kind: 'snapshot', sessionId: session.id, full: true }, h.A)
    const button = h.named(again, '收尾按钮')
    const cursor = h.fixture.cursor()
    const clicked = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: session.id, ref: button.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'after' && item.event === 'click')
    return verdict(switched.holder === 'human' && clicked.ok && hits.length === 1, {
      falseSuccess: clicked.ok && hits.length === 0,
      tool: `接管 ${switched.holder} 拖动 ${tool.ok ? '完成' : '停下'}`,
      expected: '交还后仍能点击一次',
      actual: `事件 ${hits.length}`,
    })
  },

  async dragNavigate(h) {
    const { session, observation } = await page(h, '/pointer')
    const ref = h.named(observation, '途中跳转')
    const cursor = h.fixture.cursor()
    const tool = await h.tryCall(() => h.runtime.mutate({ kind: 'drag', sessionId: session.id, ref: ref.ref, deltaX: 80, deltaY: 0 }, h.A))
    await h.sleep(300)
    const next = await page(h, '/recover')
    const button = h.named(next.observation, '恢复按钮')
    const clicked = await h.tryCall(() => h.runtime.mutate({ kind: 'click', sessionId: next.session.id, ref: button.ref }, h.A))
    await h.sleep(250)
    const hits = h.fixture.since(cursor).filter((item) => item.id === 'ok' && item.event === 'click')
    return verdict(clicked.ok && hits.length === 1, {
      falseSuccess: clicked.ok && hits.length === 0,
      tool: tool.ok ? '拖动在跳转前完成' : tool.error,
      expected: '页面跳走后新页面仍能点击一次',
      actual: `事件 ${hits.length}`,
    })
  },

  async activateFront(h) {
    const back = await page(h, '/recover')
    const front = await page(h, '/buttons')
    await h.runtime.tabs({ kind: 'activate', sessionId: front.session.id }, h.A)
    const seen = await h.runtime.observe({ kind: 'snapshot', sessionId: front.session.id, full: true }, h.A)
    const backSeen = await h.runtime.observe({ kind: 'snapshot', sessionId: back.session.id, full: true }, h.A)
    const pass = (seen.outline ?? '').includes('普通按钮') && (backSeen.outline ?? '').includes('恢复按钮')
    return verdict(pass, {
      tool: '前台按钮页，后台恢复页',
      expected: '激活前台不改变后台快照内容',
      actual: pass ? '两页都对' : '快照内容不对',
    })
  },
}
