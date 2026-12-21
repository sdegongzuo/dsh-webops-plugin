export const SDK_VERSION = '2.2'
export const quickRef = `SDK ${SDK_VERSION} · 单页即使很多行也省略 mode，直接 return DOM 数据，result_id+code 过滤，{session_id,result_id,code:"data",export_as:"json"} 导出。
大步法：先一次探全页面结构与接口；多步翻页/批量把整段循环写进一次脚本调用（网页内用 webpage_execute mode="script"，宿主支持脚本编排时直接用同一循环），避免逐页/逐项拆成多轮试探或首个元素单独验证；网络探完直接循环，落盘后文本列路径即可，勿再为核验多开一轮。
1. 网页内脚本示例（先看 help="script"）：
webpage_execute({session_id,mode:"script",code:"const {refs}=await ops.snapshot(),[r]=await ops.network.recent({urlIncludes:'/api/'}); return r?{refs,r,sample:(await ops.network.getBody(r.requestId)).text?.slice(0,500)??null}:{refs}"})
一次 webpage_execute({session_id,mode:"script",timeout_ms:30000,code}) 后同轮核验并交付。所有 ops 都要 await。
2. 弹窗逐项用 (await ops.snapshot()).refs 选 ref，const p=await ops.waitForPopup(()=>ops.click(ref)); const text=await ops.withTab(p.sessionId,t=>t.query(()=>document.body.innerText),{closeAfter:true})。用 trace 核验关闭。等待用 ops.wait，max_ops 默认40，最多100。
分页包含首屏，每页 checkpoint，合并后 return {file:await ops.saveArtifact("data.json",rows),count:rows.length}，直接用 file.path。`

export const help = {
  script: `SDK ${SDK_VERSION} · Put the full multi-page/popup loop in ONE script call; do not split 1 query per script. Use for page-local loops or resume when direct tool orchestration is unavailable. await ops methods. log(...args), checkpoint(data), signal.
query((arg,{toRef,queryDeep,log})=>value,arg?,{frameId?,timeoutMs?}?)
snapshot({regionRef?}?) => {refs,text,epoch}
click(ref,{waitText?}?), fill(ref,text), press(key,{ref?,waitText?}?)
scroll({direction?,amount?,ref?}), wait({ms?,text?,goneRef?,stableMs?,timeoutMs?})
state.get(key), state.set(key,value), state.delete(key), saveArtifact(name,data,format?)
type Filter={urlIncludes?:string,method?:string,status?:number,resourceType?:string,sinceTs?:number}
network.recent(filter?:Filter,{limit?}?), network.waitForResponse(filter:Filter,{timeoutMs?}?)
network.getBody(requestId,{parseJson?,saveAs?}?)
console.recent({level?,sinceTs?,limit?}?)
screenshot({ref?,saveAs?}?), waitForDownload(trigger,{saveAs?,timeoutMs?}?)
waitForPopup(trigger,{timeoutMs?}?) => {sessionId,url}
withTab(sessionId,fn,{closeAfter?}?)
// Next
const rows=[],n=ops.network
for(let i=0;i<3;i++){
  let sinceTs=0
  if(i){
    const {refs}=await ops.snapshot()
    sinceTs=Date.now()
    await ops.click(refs.find(r=>r.name==='Next').ref)
  }
  const r=await n.waitForResponse({urlIncludes:'/api',sinceTs})
  const {json}=await n.getBody(r.requestId,{parseJson:true})
  rows.push(...(json.items??json))
  checkpoint({pages:i+1,count:rows.length})
}
return {file:await ops.saveArtifact('rows.json',rows),count:rows.length}

// Detail links
const out=[]
for(let i=0;i<5;i++){
  const {refs}=await ops.snapshot()
  const ref=refs.filter(r=>r.name==='Detail')[i].ref
  const p=await ops.waitForPopup(()=>ops.click(ref))
  out.push(await ops.withTab(p.sessionId,t=>t.query(()=>document.title),{closeAfter:true}))
  checkpoint(out.length)
}
return out`,
  query: 'result_id + code 使用同步表达式，例如 data.filter(row=>row.active).slice(0,3)。不访问页面，不能同时传 mode、offset、limit。脚本 ops.query(fn,arg) 通过第二参数传数据，函数不共享外层变量。',
  artifact: 'export_as: json、csv（对象数组或二维数组）、text（字符串）、binary（Base64）。指定文件名时用脚本 await ops.saveArtifact("rows.csv",rows,"csv")，勿用本地 write 替代。单文件 10 MB，会话 50 MB，释放标签后清理。',
}
