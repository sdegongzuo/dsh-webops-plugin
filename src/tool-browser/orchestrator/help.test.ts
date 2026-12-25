import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { SDK_VERSION, help, quickRef } from './help.ts'

it('首次速查优先复用导航回执并避免重放，脚本示例按需提供',()=>{
  expect(quickRef).toContain('network_requests')
  expect(quickRef).toContain('不可直接重放')
  expect(quickRef).toContain('help="script"')
  expect(quickRef).toContain('webpage_snapshot(read={observation_id,offset,limit})')
  expect(quickRef).toContain('单页提取优先默认/page 模式')
  expect(quickRef).not.toContain('ops.')
})

it('help.script 列出新增原子交互与快照几何能力',()=>{
  expect(SDK_VERSION).toBe('2.4')
  for (const name of ['navigate(', 'hover', 'drag', 'hold', 'tap', 'longPress', 'swipe', 'compose', 'geometry']) {
    expect(help.script).toContain(name)
  }
  expect(help.script).toContain('wait({ms|time_ms|timeMs|text|goneRef|stableMs,timeoutMs?})')
})

it('help.script 首行要求单次批处理并明示独立 Worker、类型契约与跨轮状态复用', () => {
  const lines = help.script.split('\n')
  expect(lines[0]).toContain(`SDK ${SDK_VERSION}`)
  expect(lines[0]).toContain('ONE script call')
  expect(lines[0]).toContain('Fresh Worker per call')
  expect(lines[0]).toContain('ops.state')
  expect(lines[0]).toContain('跨调用须显式传同一 session_id 并保持租约')
  expect(lines.filter(line => line.includes('ONE script call'))).toHaveLength(1)
  expect(help.script).toContain('headings?:{level,text}[]')
  expect(help.script).toContain('links?:{href,text}[]')
  expect(help.script).toContain('state.get(key|{result_id})')
  expect(help.script).toContain('BROWSER_EXECUTE_RESULT_EXPIRED')
  expect(help.script).toContain('links 最多 500')
})

it('help.script 明示 fetch 后台不切页、Worker 顶层无 DOM 且总长度不增长', () => {
  expect(help.script).toContain('fetch 独立后台标签抓取不切当前页 DOM；查 live DOM 用 ops.navigate+ops.query')
  expect(help.script).toContain('Worker 顶层无 DOM（document/window/location/navigator 仅在 ops.query 回调内可用）')
  expect(help.script.length).toBeLessThanOrEqual(4_744)
})

it('help.script 跨轮复用与批量示例可编译且直接演示 ops.state 与 fetch+map+filter', async () => {
  expect(help.script).toContain('await ops.fetch(')
  expect(help.script).toContain('pages.filter(')
  expect(help.script).toContain('p.main_text??p.text')
  expect(help.script).toContain('await ops.state.set("source"')
  expect(help.script).toContain('await ops.state.get("source")')
  expect(help.query).toContain('ops.state.get({result_id})')

  const store = new Map<string, unknown>()
  const ops = {
    fetch: async (urls: string[]) => ({
      pages: urls.map(url => ({
        url, finalUrl: url, ok: true, status: 200, title: 'T', text: 'full', main_text: 'clean',
        links: [{ href: url + '/1', text: 'L1' }, { href: url + '/1', text: 'L1dup' }],
      })),
    }),
    state: {
      set: async (k: string, v: unknown) => { store.set(k, v) },
      get: async (k: string) => store.get(k),
    },
  }
  const multiIdx = help.script.indexOf('const {pages}=await ops.fetch(')
  const reuseIdx = help.script.indexOf('// Reuse across calls')
  const multiCode = help.script.slice(multiIdx, reuseIdx).trim()
  const out = await runInNewContext('(async()=>{' + multiCode + '})()', {
    ops,
    urls: ['https://example.com/a', 'https://example.com/b'],
  })
  expect(out).toEqual({
    ok: 2,
    failed: [],
    rows: [
      { url: 'https://example.com/a', title: 'T', excerpt: 'clean' },
      { url: 'https://example.com/b', title: 'T', excerpt: 'clean' },
    ],
  })

  const call1 = 'await ops.state.set("source",pages.map(({url,ok,status,links=[]})=>({url,ok,status,links}))); return {count:pages.length,sample:pages[0]?.links.slice(0,3)}'
  const call2 = 'const src=await ops.state.get("source"); if(!src) return {missing:"source"}; return src.map(p=>({url:p.url,uniqueLinks:new Set(p.links.map(l=>l.href)).size}))'
  const pages = (await ops.fetch(['https://example.com/a'])).pages
  expect(await runInNewContext('(async()=>{' + call1 + '})()', { ops, pages })).toEqual({
    count: 1,
    sample: pages[0]!.links,
  })
  expect(await runInNewContext('(async()=>{' + call2 + '})()', { ops })).toEqual([
    { url: 'https://example.com/a', uniqueLinks: 1 },
  ])
})
