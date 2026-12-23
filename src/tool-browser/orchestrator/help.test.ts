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
  for (const name of ['navigate(', 'hover(', 'drag(', 'hold(', 'tap(', 'longPress(', 'swipe(', 'compose(', 'geometry']) {
    expect(help.script).toContain(name)
  }
})

it('help.script 首行要求多页与弹窗循环在单次脚本调用内完成',()=>{
  const lines = help.script.split('\n')
  expect(lines[0]).toContain('Put the full multi-page/popup loop in ONE script call; do not split 1 query per script')
  expect(lines[0]).toContain(`SDK ${SDK_VERSION}`)
  expect(lines.filter(line=>line.includes('ONE script call'))).toHaveLength(1)
})

it('帮助示例依次采集、保存和关闭子标签',async()=>{
  const [,network,popup,multiUrl]=help.script.split(/\n\n|\n(?=\/\/ Next)/)
  const refs=['Next',...Array(5).fill('Detail')].map((name,ref)=>({name,ref}))
  const clicks:number[]=[], saved:unknown[]=[], closed:number[]=[]
  const ops={
    navigate:async(url:string)=>clicks.push(url.length),
    fetch:async(urls:string[])=>({pages:urls.map(url=>({url,finalUrl:url,ok:true,status:200,title:'T',text:'body'}))}),
    query:async()=>({url:'https://example.com',title:'T'}),
    snapshot:()=>({refs}),click:(ref:number)=>clicks.push(ref),
    network:{waitForResponse:()=>({requestId:clicks.length}),getBody:(id:number)=>({json:[id]})},
    saveArtifact:(path:string,rows:unknown)=>{saved.push(rows);return {path}},
    waitForPopup:(trigger:()=>void)=>{trigger();return {sessionId:clicks.at(-1)}},
    withTab:async(id:number,read:(tab:unknown)=>unknown,opts:{closeAfter:boolean})=>{
      const result=await read({query:()=>id})
      if(opts.closeAfter) closed.push(id)
      return result
    },
  }
  const run=(code:string)=>runInNewContext('(async()=>{'+code+'})()', {ops,checkpoint:()=>{}})
  expect(await run(network!)).toEqual({file:{path:'rows.json'},count:3})
  expect(saved).toEqual([[0,1,2]])
  expect(await run(popup!)).toEqual([1,2,3,4,5])
  expect(closed).toEqual([1,2,3,4,5])
  expect(await run(multiUrl!)).toEqual({succeeded:2,failed:[],rows:[
    {url:'https://example.com/a',title:'T',excerpt:'body'},
    {url:'https://example.com/b',title:'T',excerpt:'body'},
  ]})
})

it('help.script 批量示例直接演示 fetch+map+filter 精简返回',()=>{
  expect(help.script).toContain('batch fetch + map + filter')
  expect(help.script).toContain('await ops.fetch(')
  expect(help.script).toContain('pages.filter(')
  expect(help.script).toContain('status_unknown')
  expect(help.script).toContain('not_started')
  expect(help.script).toContain('Do NOT return full page text')
})
