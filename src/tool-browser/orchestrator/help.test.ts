import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { SDK_VERSION, help, quickRef } from './help.ts'

it('首次导航速查直接提供弹窗闭环和采集导出路径',()=>{
  expect(quickRef).toContain('mode:"script"')
  expect(quickRef).toContain('ops.waitForPopup(()=>ops.click(ref))')
  expect(quickRef).toContain('closeAfter:true')
  expect(quickRef).toContain('ops.saveArtifact')
})

it('help.script 首行要求多页与弹窗循环在单次脚本调用内完成',()=>{
  const lines = help.script.split('\n')
  expect(lines[0]).toContain('Put the full multi-page/popup loop in ONE script call; do not split 1 query per script')
  expect(lines[0]).toContain(`SDK ${SDK_VERSION}`)
  expect(lines.filter(line=>line.includes('ONE script call'))).toHaveLength(1)
})

it('帮助示例依次采集、保存和关闭子标签',async()=>{
  const [,network,popup]=help.script.split(/\n\n|\n(?=\/\/ Next)/)
  const refs=['Next',...Array(5).fill('Detail')].map((name,ref)=>({name,ref}))
  const clicks:number[]=[], saved:unknown[]=[], closed:number[]=[]
  const ops={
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
})
