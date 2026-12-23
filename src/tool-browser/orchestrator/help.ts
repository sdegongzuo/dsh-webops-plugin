export const SDK_VERSION = '2.4'
export const quickRef = `SDK ${SDK_VERSION} · 单页很多行也省略 mode，直接 return DOM 数据，result_id+code 过滤，export_as:"json" 导出。
纯读无交互页直接 navigate(..., view="content")（section 匹配标题及 <dt>）；长正文/大纲用 webpage_snapshot(read={observation_id,offset,limit}) 分片读缓存（不派发浏览器操作）；需点击/展开/填表首跳 observe:true 勿先 content（outline 已含 [ISO] 与 [ref]，勿再 execute 复核）；network_requests 用 network_body 读取。批量关标签用 webpage_tabs(action="close", session_ids=[...])。
多步交互、翻页或跨多个 URL 采集时优先查 help="script"：一次脚本内批量 fetch 后马上 map/filter 提取、筛选、去重并仅返回精简 JSON，勿把全部页面原文直接返回；结果被折叠时按 result_id+code 查缓存，不要重复访问页面。单页提取优先默认/page 模式，脚本内避免循环长时间 stableMs 等待。中断后核对已完成项，不确定是否派发的写操作不可直接重放。`

export const help = {
  script: `SDK ${SDK_VERSION} · Put the full multi-page/popup loop in ONE script call; do not split 1 query per script. Path: get the index, then ONE script does batch fetch + map + filter/dedup and returns only compact extracted fields; prefer ops.fetch([...urls]) (1-50 URLs per call, still 1 op) over per-URL navigate/query loops. Do NOT return full page text; keep only needed fields. If the receipt is folded, query the cached result with result_id+code instead of visiting pages again. max_ops 100 (default 100, valid 1-100); each ops call counts 1. await ops methods. log(...args), checkpoint(data), signal. Resume from verified progress only.
Avoid long ops.wait({stableMs}) inside loops: split the script, use mode="page" for a single-page DOM read, or use webpage_snapshot.wait outside; return compact JSON only.
navigate(url | {url?, history?:"back"|"forward"|"reload", timeoutMs?}) => {epoch,url,title,navigated}
query((arg,{toRef,queryDeep,log})=>value,arg?,{frameId?,timeoutMs?}?)
fetch(urls,{transport?:"auto"|"fetch"|"tab",headers?,maxBytes?,timeoutMs?,concurrency?,readySelector?,readyText?}?) => {pages:[{url,finalUrl?,status?,status_unknown?,ok,transport_used:"fetch"|"tab"|"tab_escalated",escalation_reason?,title?,text?,headings?,sections?,links?,json?,content_len,diagnostic?,timings_ms:{queue,fetch_or_nav,wait,parse},error?,errorCode?,retryable?}],transport_used,completed,remaining,succeeded,failed,not_started,batchId}  // 只读批量：默认 L0 浏览器态内 Fetch（继承登录态），挑战/空正文单页自动升级 L1 池化标签；1-50 个 URL/次，单 URL 失败/超时只影响该项，其余项继续返回；每页保留 status/errorCode/失败诊断
snapshot({regionRef?, geometry?}?) => {refs,text,epoch,geometry?}
click(ref,{waitText?}?), hover(ref,{observe?,waitText?,timeoutMs?,regionRef?}?), drag(ref,{toRef?,deltaX?,deltaY?,fromX?,fromY?,toX?,toY?,observe?,regionRef?}?), hold(ref,{durationMs?,observe?}?), fill(ref,text), compose(ref,text,{steps?,cancel?,observe?,regionRef?}?), press(key,{ref?,waitText?}?)
tap(ref,{observe?}?), longPress(ref,{durationMs?,observe?}?), swipe(ref,{toRef?,deltaX?,deltaY?,durationMs?,observe?}?), scroll({direction?,amount?,ref?}), wait({ms?,text?,goneRef?,stableMs?,timeoutMs?})
state.get(key), state.set(key,value), state.delete(key)  // 合计最多 64 个 key / 4 MB；大数组写 checkpoint 或 saveArtifact
saveArtifact(name,data,formatOrOptions?,{overwrite?}?)  // 同名同内容幂等复用；内容不同默认报错，可传第 3 参 {overwrite:true} 覆盖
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
return out

// Multi-URL: batch fetch + map + filter (do not return full page text)
const {pages}=await ops.fetch(['https://example.com/a','https://example.com/b'],{transport:'auto',timeoutMs:15000})
const rows=pages.filter(p=>p.ok).map(p=>({url:p.finalUrl??p.url,title:p.title,excerpt:(p.text??'').slice(0,160)}))
return {succeeded:pages.filter(p=>p.ok).length,failed:pages.filter(p=>!p.ok).map(p=>({url:p.url,status:p.status,errorCode:p.errorCode,error:p.error})),rows:rows.filter(r=>r.excerpt.length>0).slice(0,20)}`,
  query: 'result_id + code 使用同步表达式，例如 data.filter(row=>row.active).slice(0,3)。不访问页面，不能同时传 mode、offset、limit。脚本 ops.query(fn,arg) 通过第二参数传数据，函数不共享外层变量。',
  artifact: 'export_as: json、csv（对象数组或二维数组）、text（字符串）、binary（Base64）。指定文件名时用脚本 await ops.saveArtifact("rows.csv",rows,"csv")，勿用本地 write 替代。同名同内容幂等复用，内容不同会明确报错（可传第 4 参 {overwrite:true}）。单文件 10 MB，会话 50 MB，释放标签后清理。',
}
