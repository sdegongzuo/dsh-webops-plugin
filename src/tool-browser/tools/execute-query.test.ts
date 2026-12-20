import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ExecuteArtifacts } from './execute-artifacts.ts'
import { queryResult } from './execute-query.ts'
import { unwrapExecuteEnvelope, wrapExecuteFunctionBody } from './execute-script.ts'

it('缓存查询没有宿主对象，拒绝动态编译和空转', async () => {
  for (const code of ['eval("1")', 'data.constructor.constructor("return 1")()', '(()=>{while(true){}})()']) {
    await expect(queryResult('{}', code)).rejects.toMatchObject({ code: 'BROWSER_EXECUTE_SCRIPT_ERROR' })
  }
  expect(await queryResult('[1,2]', 'data.map(n=>n*2)')).toBe('[2,4]')
  const abort = new AbortController()
  const task = queryResult('[]', '(()=>{while(true){}})()', abort.signal)
  abort.abort()
  await expect(task).rejects.toThrow()
})

it('未响应取消的异步脚本在预算内交回进度与日志', async () => {
  const source = wrapExecuteFunctionBody('log("start"); checkpoint(2); await new Promise(()=>{})', { timeoutMs: 100 })
  expect(unwrapExecuteEnvelope(await (0, eval)(source))).toMatchObject({ timed_out: true, checkpoint: 2, logs: ['start'] })
})

it('页面协作取消可返回部分进度', async () => {
  const expression = wrapExecuteFunctionBody(`
    checkpoint({done:1})
    await new Promise(resolve=>signal.addEventListener('abort',resolve))
    return signal.aborted
  `, { timeoutMs: 100 })
  expect(unwrapExecuteEnvelope(await (0, eval)(expression))).toMatchObject({ value: true, checkpoint: { done: 1 } })
})

it('大结果直接导出并按会话清理', async () => {
  const store = new ExecuteArtifacts()
  const expression = wrapExecuteFunctionBody('return "x".repeat(1200000)', { exporting: true })
  const data = unwrapExecuteEnvelope(await (0, eval)(expression)).value
  const json = store.save('test', 'json', data)
  try {
    expect(json.bytes).toBe(1_200_002)
    expect(createHash('sha256').update(readFileSync(json.path)).digest('hex')).toBe(json.sha256)
    const csv = store.save('test', 'csv', [{ text: 'a,"b"' }])
    expect(readFileSync(csv.path, 'utf8')).toBe('"text"\r\n"a,""b"""')
    expect(store.save('test', 'binary', 'YWJj').bytes).toBe(3)
    expect(() => store.save('test', 'text', '中'.repeat(4_000_000))).toThrow(/quota/)
  } finally {
    store.release('test')
  }
  expect(existsSync(json.path)).toBe(false)
})
