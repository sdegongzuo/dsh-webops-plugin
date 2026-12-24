export const SDK_VERSION = '2.4'
export const quickRef = `SDK ${SDK_VERSION} · 单页提取优先默认/page 模式（大结果用 result_id+code，导出 export_as:"json"）。
长文用 webpage_snapshot(read={observation_id,offset,limit}) 读缓存；network_requests 用 network_body 读。
多步/跨 URL 查 help="script"（勿返回全文，按 result_id+code 查缓存）；不确定的写操作不可直接重放。`

export const help = {
  script: `SDK ${SDK_VERSION} · Batch the full multi-page loop in ONE script call. Get index first, then fetch + map + filter/dedup and return compact JSON (never full page text; query folded receipts via result_id+code). Fresh Worker per call: local vars/functions do NOT persist; cache reusable JSON in ops.state (same tab lease); Worker 顶层无 DOM（document/window/location/navigator 仅在 ops.query 回调内可用）。 For unfamiliar HTML, cache trimmed raw snippets in ops.state or inspect 1 sample first so parser tweaks do not re-fetch. max_ops 100 (1-100); Promise.all runs ops.fetch concurrently (capped); stateful ops stay serialized. await ops; log(...args), checkpoint(data), signal. Avoid long ops.wait({stableMs}) in loops.
navigate(url|{url?,history?:"back"|"forward"|"reload",timeoutMs?}) => {epoch,url,title,navigated}
query((arg,{toRef,queryDeep,log})=>value,arg?,{frameId?,timeoutMs?}?)
fetch(urls,{transport?:"auto"|"fetch"|"tab",headers?,maxBytes?,timeoutMs?,concurrency?,readySelector?,readyText?}?) => {pages:[{url,finalUrl?,status?,status_unknown?,ok,transport_used,escalation_reason?,title?,text?,main_text?,headings?:{level,text}[],sections?:Record<string,string>,links?:{href,text}[],json?,content_len,diagnostic?,timings_ms,error?,errorCode?,retryable?}],transport_used,completed,remaining,succeeded,failed,not_started,batchId}  // 1-50 URLs/次；默认 L0，遇挑战/空正文升 L1；p.main_text 通用剥离导航/页脚/侧栏与高链接密度块并保留标题/低链接密度元数据块；links 最多 500；fetch 独立后台标签抓取不切当前页 DOM；查 live DOM 用 ops.navigate+ops.query
snapshot({regionRef?,geometry?}?) => {refs,text,epoch,geometry?}
click/hover/drag/hold/fill/compose/press/tap/longPress/swipe/scroll; wait({ms|time_ms|timeMs|text|goneRef|stableMs,timeoutMs?})
state.get(key|{result_id})/set(key,value)/delete(key)  // 64 keys / 4 MB，跟随当前租约；{result_id} 只读返回缓存 JSON 副本（合法空值返回 null，缺失/过期/越权抛 BROWSER_EXECUTE_RESULT_EXPIRED；不写入 state、不续期；纯查询仍用 result_id+code）
saveArtifact(name,data,formatOrOptions?,{overwrite?}?)  // format: "json"|"csv"|"text"|"binary"(base64)；同名同内容复用，不同报错（{overwrite:true} 覆盖）；10 MB/文件, 50 MB/会话，勿本地 write
network.recent(filter?,{limit?}?), network.waitForResponse(filter,{timeoutMs?}?), network.getBody(requestId,{parseJson?,saveAs?}?)
console.recent({level?,sinceTs?,limit?}?), screenshot({ref?,saveAs?}?), waitForDownload(trigger,{saveAs?,timeoutMs?}?)
waitForPopup(trigger,{timeoutMs?}?) => {sessionId,url}, withTab(sessionId,fn,{closeAfter?}?)
// Pagination: for(i){if(i) click Next; r=await ops.network.waitForResponse({urlIncludes:'/api',sinceTs}); rows.push(...(await ops.network.getBody(r.requestId,{parseJson:true})).json); checkpoint({pages:i+1,count:rows.length})}
// Multi-URL:
const {pages}=await ops.fetch(urls,{transport:'auto',timeoutMs:15000})
const rows=pages.filter(p=>p.ok).map(p=>({url:p.finalUrl??p.url,title:p.title,excerpt:(p.main_text??p.text??'').slice(0,160)}))
return {ok:rows.length,failed:pages.filter(p=>!p.ok).map(p=>({url:p.url,status:p.status,errorCode:p.errorCode})),rows:rows.slice(0,20)}
// Reuse across calls:
// Call 1: await ops.state.set("source",pages.map(({url,ok,status,links=[]})=>({url,ok,status,links}))); return {count:pages.length,sample:pages[0]?.links.slice(0,3)}
// Call 2: const src=await ops.state.get("source"); if(!src) return {missing:"source"}; return src.map(p=>({url:p.url,uniqueLinks:new Set(p.links.map(l=>l.href)).size}))`,
  query: 'result_id + code 为同步表达式，如 data.filter(r=>r.active).slice(0,3)。不访问页面，不可与 mode/offset/limit 同传。需继续调用 ops 时可用 ops.state.get({result_id})。ops.query(fn,arg) 经第二参数传值。',
  artifact: 'export_as: json、csv（对象/二维数组）、text、binary（Base64）。指定文件名用 ops.saveArtifact("rows.csv",rows,"csv")，勿本地 write。同名同内容复用，不同报错（第 3/4 参 {overwrite:true} 覆盖）。单文件 10 MB，会话 50 MB。',
}
