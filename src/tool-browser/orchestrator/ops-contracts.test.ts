import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { BrowserCaller, BrowserExecuteResult, BrowserMutationResult, BrowserObserveRequest, BrowserSnapshot } from '../../browser/types.ts'
import { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import { ExecuteAudit } from './audit.ts'
import { ScriptSessions } from './ops.ts'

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
