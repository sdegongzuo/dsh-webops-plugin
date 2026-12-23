export const SDK_VERSION = '2.4'
export const quickRef = `SDK ${SDK_VERSION} · 单页提取优先默认/page 模式（大结果用 result_id+code，导出 export_as:"json"）。
长文用 webpage_snapshot(read={observation_id,offset,limit}) 读缓存；network_requests 用 network_body 读。
多步/跨 URL 查 help="script"（勿返回全文，按 result_id+code 查缓存）；不确定的写操作不可直接重放。`

export const help = {
  script: `SDK ${SDK_VERSION} · Put the full multi-page/popup loop in ONE script call; do not split 1 query per script. Get index first, then ONE script runs batch fetch + map + filter/dedup and returns compact JSON. Do NOT return full page text; query folded receipts via result_id+code. max_ops 100 (1-100); each ops call counts 1. Parallel ops.fetch calls via Promise.all run concurrently (capped); stateful ops stay serialized. await ops methods. log(...args), checkpoint(data), signal. Avoid long ops.wait({stableMs}) in loops.
navigate(url | {url?,history?:"back"|"forward"|"reload",timeoutMs?}) => {epoch,url,title,navigated}
query((arg,{toRef,queryDeep,log})=>value,arg?,{frameId?,timeoutMs?}?)
fetch(urls,{transport?:"auto"|"fetch"|"tab",headers?,maxBytes?,timeoutMs?,concurrency?,readySelector?,readyText?}?) => {pages:[{url,finalUrl?,status?,status_unknown?,ok,transport_used,escalation_reason?,title?,text?,headings?,sections?,links?,json?,content_len,diagnostic?,timings_ms,error?,errorCode?,retryable?}],transport_used,completed,remaining,succeeded,failed,not_started,batchId}  // 1-50 URLs/次；默认 L0 继承登录态，挑战/空正文自动升级 L1；单页失败不影响其余项
snapshot({regionRef?,geometry?}?) => {refs,text,epoch,geometry?}
click(ref,{waitText?}?), hover(ref,{observe?,waitText?,timeoutMs?,regionRef?}?), drag(ref,{toRef?,deltaX?,deltaY?,fromX?,fromY?,toX?,toY?,observe?,regionRef?}?), hold(ref,{durationMs?,observe?}?), fill(ref,text), compose(ref,text,{steps?,cancel?,observe?,regionRef?}?), press(key,{ref?,waitText?}?)
tap(ref,{observe?}?), longPress(ref,{durationMs?,observe?}?), swipe(ref,{toRef?,deltaX?,deltaY?,durationMs?,observe?}?), scroll({direction?,amount?,ref?}), wait({ms?,text?,goneRef?,stableMs?,timeoutMs?})
state.get/set/delete(key[,value])  // 最多 64 key / 4 MB；大数据用 checkpoint 或 saveArtifact
saveArtifact(name,data,formatOrOptions?,{overwrite?}?)  // 同名同内容复用；不同默认报错，第 3/4 参 {overwrite:true} 覆盖
network.recent(filter?,{limit?}?), network.waitForResponse(filter,{timeoutMs?}?), network.getBody(requestId,{parseJson?,saveAs?}?)  // filter:{urlIncludes,method,status,resourceType,sinceTs}
console.recent({level?,sinceTs?,limit?}?), screenshot({ref?,saveAs?}?), waitForDownload(trigger,{saveAs?,timeoutMs?}?)
waitForPopup(trigger,{timeoutMs?}?) => {sessionId,url}, withTab(sessionId,fn,{closeAfter?}?)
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
return out

// Multi-URL: batch fetch + map + filter (do not return full page text)
const {pages}=await ops.fetch(['https://example.com/a','https://example.com/b'],{transport:'auto',timeoutMs:15000})
const rows=pages.filter(p=>p.ok).map(p=>({url:p.finalUrl??p.url,title:p.title,excerpt:(p.text??'').slice(0,160)}))
return {succeeded:pages.filter(p=>p.ok).length,failed:pages.filter(p=>!p.ok).map(p=>({url:p.url,status:p.status,errorCode:p.errorCode,error:p.error})),rows:rows.filter(r=>r.excerpt.length>0).slice(0,20)}`,
  query: 'result_id + code 为同步表达式，如 data.filter(r=>r.active).slice(0,3)。不访问页面，不可与 mode/offset/limit 同传。ops.query(fn,arg) 经第二参数传值。',
  artifact: 'export_as: json、csv（对象/二维数组）、text、binary（Base64）。指定文件名用 ops.saveArtifact("rows.csv",rows,"csv")，勿本地 write。同名同内容复用，不同报错（第 3/4 参 {overwrite:true} 覆盖）。单文件 10 MB，会话 50 MB。',
}
