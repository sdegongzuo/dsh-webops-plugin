import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { BrowserCaller, BrowserExecuteResult, BrowserMutationResult, BrowserObserveRequest, BrowserSnapshot } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteResultStore } from '../tools/execute-result-store.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions, type ScriptResultResolver } from './ops.ts'

const CALLER: BrowserCaller = { ownerId: 'ops-contracts-test' }
const PAGE_URL = 'https://example.com/page'

async function runScript(code: string, maxOps = 100) {
  const browser = {
    assertHeld: () => 7,
    observe: async (_request: BrowserObserveRequest): Promise<BrowserSnapshot> => ({
      kind: 'snapshot', sessionId: 's1', epoch: 1, url: PAGE_URL, title: '普通页面',
      outline: '普通正文', refs: [], truncated: false, outlineLines: 1,
    } as BrowserSnapshot),
    execute: async (): Promise<BrowserExecuteResult> => ({
      kind: 'execute', sessionId: 's1', method: 'Runtime.evaluate',
      epoch: 1, url: PAGE_URL, navigated: false, value: { __dsh_webpage_execute_result_v1__: 1, has_value: true, value: 'ok' },
    } as BrowserExecuteResult),
    mutate: async (): Promise<BrowserMutationResult> => ({
      kind: 'mutation', sessionId: 's1', action: 'click',
      epoch: 1, url: PAGE_URL, title: '普通页面', navigated: false,
    } as BrowserMutationResult),
  }
  const files = new ExecuteArtifacts()
  const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {})
  try {
    return await sessions.run('s1', CALLER, code, 10000, maxOps, new ExecuteAudit())
  } finally {
    files.release('s1')
  }
}

describe('脚本状态配额与存档契约', () => {
  it('state 超过 64 个 key 时报告用量并提供可操作替代', async () => {
    const error = await runScript("for (let i = 0; i < 65; i++) await ops.state.set('k' + i, i)").catch(e => e)
    expect(error).toMatchObject({ code: 'BROWSER_EXECUTE_BUDGET_EXCEEDED' })
    const message = String(error.message)
    expect(message).toContain('keys=65/64')
    expect(message).toContain('bytes=')
    expect(message).toContain('ops.state.delete(key)')
    expect(message).toContain('ops.saveArtifact')
    expect(message).toContain('checkpoint(data)')
  })

  it('ops.fetch 一次超过 50 个 URL 时提示分块并说明 1 op', async () => {
    const urls = JSON.stringify(Array.from({ length: 51 }, (_, i) => 'https://example.com/' + i))
    const error = await runScript('return await ops.fetch(' + urls + ')').catch(e => e)
    expect(error.message).toContain('at most 50 URLs per call')
    expect(error.message).toContain('batches of 50')
    expect(error.message).toContain('1 op')
  })

  it('saveArtifact 同名同内容幂等，不同内容可显式覆盖', async () => {
    const same = await runScript("const a=await ops.saveArtifact('same.json',{v:1}); const b=await ops.saveArtifact('same.json',{v:1}); return {same:a.path===b.path&&a.sha256===b.sha256}")
    expect(JSON.parse(same.text ?? 'null')).toEqual({ same: true })
    const different = await runScript("await ops.saveArtifact('again.json',{v:1}); await ops.saveArtifact('again.json',{v:2})").catch(e => e)
    expect(String(different.message)).toContain('已存在')
    expect(String(different.message)).toContain('overwrite:true')
    const overwritten = await runScript("const a=await ops.saveArtifact('ov.json',{v:1}); const b=await ops.saveArtifact('ov.json',{v:2},{overwrite:true}); return {changed:a.sha256!==b.sha256}")
    expect(JSON.parse(overwritten.text ?? 'null')).toEqual({ changed: true })
  })
})

describe('ops.state.get({ result_id }) 只读引用契约', () => {
  function mountWithResults(options: {
    now?: () => number
    assertHeld?: () => string
    resolveResult?: ScriptResultResolver
  } = {}) {
    const results = new ExecuteResultStore<{ ok: boolean }>(options.now)
    const files = new ExecuteArtifacts()
    const browser = { assertHeld: options.assertHeld ?? (() => '7') }
    const resolve: ScriptResultResolver = options.resolveResult ?? (({ sessionId, ownerId, leaseGeneration, resultId }) => {
      const entry = results.lookup({ sessionId, ownerId, leaseGeneration }, resultId)
      return { text: entry.text }
    })
    const sessions = new ScriptSessions({ browser } as unknown as Context, new Map(), files, {}, resolve)
    return { results, files, sessions }
  }

  it('返回独立 JSON 副本、区分合法 null 与过期/越权引用，且不写入 state', async () => {
    let clock = 0
    const { results, files, sessions } = mountWithResults({ now: () => clock })
    try {
      const scope = { sessionId: 's1', ownerId: CALLER.ownerId, leaseGeneration: '7' }
      const savedList = results.put(scope, JSON.stringify([{ href: 'https://example.com/1', text: 'A' }]), { ok: true })
      const savedNull = results.put(scope, 'null', { ok: true })
      const otherOwner = results.put({ ...scope, ownerId: 'other-owner' }, JSON.stringify({ secret: 1 }), { ok: true })
      const otherSession = results.put({ ...scope, sessionId: 's2' }, JSON.stringify({ secret: 2 }), { ok: true })
      const otherLease = results.put({ ...scope, leaseGeneration: '8' }, JSON.stringify({ secret: 3 }), { ok: true })

      const res = await sessions.run('s1', CALLER, `
        const a = await ops.state.get({ result_id: ${JSON.stringify(savedList.result_id)} })
        a[0].text = 'MUTATED'
        const b = await ops.state.get({ result_id: ${JSON.stringify(savedList.result_id)} })
        const n = await ops.state.get({ result_id: ${JSON.stringify(savedNull.result_id)} })
        const inState = await ops.state.get(${JSON.stringify(savedList.result_id)})
        return { first: b[0].text, isNull: n === null, inStateUndefined: inState === undefined }
      `, 10000, 100, new ExecuteAudit())
      expect(JSON.parse(res.text ?? 'null')).toEqual({ first: 'A', isNull: true, inStateUndefined: true })

      for (const badId of ['missing-id', otherOwner.result_id, otherSession.result_id, otherLease.result_id]) {
        const err = await sessions.run('s1', CALLER, `return await ops.state.get({ result_id: ${JSON.stringify(badId)} })`, 10000, 100, new ExecuteAudit()).catch(e => e)
        expect(err).toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' })
      }

      // 不会延长 TTL：推进到超过 5 分钟后必须报过期。
      clock = 5 * 60_000 + 1
      const expired = await sessions.run('s1', CALLER, `return await ops.state.get({ result_id: ${JSON.stringify(savedList.result_id)} })`, 10000, 100, new ExecuteAudit()).catch(e => e)
      expect(expired).toMatchObject({ code: 'BROWSER_EXECUTE_RESULT_EXPIRED' })
    } finally {
      sessions.release('s1')
      files.release('s1')
    }
  })

  it('拒绝非法参数并保持字符串键语义不变', async () => {
    const { files, sessions } = mountWithResults()
    try {
      const strRes = await sessions.run('s1', CALLER, `
        await ops.state.set('k', { v: 1 })
        return { hit: await ops.state.get('k'), miss: (await ops.state.get('nope')) === undefined }
      `, 10000, 100, new ExecuteAudit())
      expect(JSON.parse(strRes.text ?? 'null')).toEqual({ hit: { v: 1 }, miss: true })

      for (const expr of ['{}', '{ result_id: "" }', '{ result_id: " x " }', '{ result_id: "a", extra: 1 }', '123', 'null', '[]']) {
        const err = await sessions.run('s1', CALLER, `return await ops.state.get(${expr})`, 10000, 100, new ExecuteAudit()).catch(e => e)
        expect(err).toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
        expect(String(err.message)).toContain('string key or { result_id: string }')
      }
    } finally {
      sessions.release('s1')
      files.release('s1')
    }
  })

  it('超单次或累计读取字节上限时拒绝并指引 result_id + code', async () => {
    // 构造一个 250K 字符但 3 字节 UTF-8 字符（750 KB）与一个 260K 字符的超限条目。
    const hugeCharsText = JSON.stringify('a'.repeat(260_000))
    const chunkText = JSON.stringify('中'.repeat(240_000)) // ~720 KB UTF-8, < 256K chars
    const { files, sessions } = mountWithResults({
      resolveResult: ({ resultId }) => ({ text: resultId === 'huge' ? hugeCharsText : chunkText }),
    })
    try {
      const hugeErr = await sessions.run('s1', CALLER, `return await ops.state.get({ result_id: 'huge' })`, 10000, 100, new ExecuteAudit()).catch(e => e)
      expect(hugeErr).toMatchObject({ code: 'BROWSER_EXECUTE_BUDGET_EXCEEDED' })
      expect(String(hugeErr.message)).toContain('result_id: "huge"')
      expect(String(hugeErr.message)).toContain('code:')

      // 前两次 720 KB = 1.44 MB 允许，第三次将达 2.16 MB > 2 MB 必须拒绝。
      const cumErr = await sessions.run('s1', CALLER, `
        await ops.state.get({ result_id: 'c1' })
        await ops.state.get({ result_id: 'c2' })
        return await ops.state.get({ result_id: 'c3' })
      `, 10000, 100, new ExecuteAudit()).catch(e => e)
      expect(cumErr).toMatchObject({ code: 'BROWSER_EXECUTE_BUDGET_EXCEEDED' })
      expect(String(cumErr.message)).toContain('max_total=')
    } finally {
      sessions.release('s1')
      files.release('s1')
    }
  })

  it('读取后若租约代次变化则在返回前中止', async () => {
    let gen = '7'
    const { files, sessions } = mountWithResults({
      assertHeld: () => gen,
      resolveResult: () => {
        gen = '8'
        return { text: JSON.stringify({ secret: 'stale' }) }
      },
    })
    try {
      const err = await sessions.run('s1', CALLER, `return await ops.state.get({ result_id: 'r1' })`, 10000, 100, new ExecuteAudit()).catch(e => e)
      expect(err).toMatchObject({ code: 'BROWSER_HUMAN_HOLDING' })
    } finally {
      sessions.release('s1')
      files.release('s1')
    }
  })
})
