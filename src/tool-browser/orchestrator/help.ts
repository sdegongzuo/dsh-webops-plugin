export const SDK_VERSION = '2.2'
export const quickRef = `SDK ${SDK_VERSION} · 单页即使很多行也省略 mode，直接 return DOM 数据，result_id+code 过滤，{session_id,result_id,code:"data",export_as:"json"} 导出。
先用导航 observe:true 的快照和 network_requests，纯读文档/代码/表格优先用 navigate/snapshot 的 view="content"（可配 section），已有请求用 webpage_debug 的 network_body 读取。多个独立只读页面用 new_tab:true 并行打开并沿用返回的 session_id（勿猜 ID），收尾写文件与关闭多余标签同轮完成；需要翻页或逐项开/读/关详情时直接在一个循环内完成。文件交付遵循宿主要求。
中断后核对当前状态与已完成项，跳过已处理编号；不确定是否已派发的写操作不可直接重放。需要断点续跑时查 help="script"。`

export const help = {
  script: `SDK ${SDK_VERSION} · Put the full multi-page/popup loop in ONE script call; do not split 1 query per script. max_ops 60 (max 100). Resume from verified progress only. await ops methods. log(...args), checkpoint(data), signal.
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
