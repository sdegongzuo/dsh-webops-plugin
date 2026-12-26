export const SDK_VERSION = '2.4'
export const quickRef = `SDK ${SDK_VERSION} · 单页提取优先默认/page 模式（大结果用 result_id+code，导出 export_as:"json"）。
长文用 webpage_snapshot(read={observation_id,offset,limit}) 读缓存；network_requests 用 network_body 读。
多步/跨 URL 查 help="script"（勿返回全文，按 result_id+code 查缓存）；不确定的写操作不可直接重放。`

export const help = {
  script: `SDK ${SDK_VERSION} · help="script" 已合并 artifact，只读一次，勿重读 artifact。Batch the full multi-page loop in ONE script call. Get index first, then fetch + map + filter/dedup and return compact JSON (never full page text; query folded receipts via result_id+code). Fresh Worker per call: local vars/functions do NOT persist; ops.state 跨调用须显式传同一 session_id 并保持租约，省略时临时页关闭即失效； Worker 顶层无 DOM（document/window/location/navigator 仅在 ops.query 回调内可用）。 陌生页面先看样本或缓存片段，调解析器时免重抓。 max_ops 100 (1-100); Promise.all runs ops.fetch concurrently (capped); stateful ops stay serialized. await ops; log(...args), checkpoint(data), signal. Avoid long ops.wait({stableMs}) in loops.
navigate(url|{url?,history?:"back"|"forward"|"reload",timeoutMs?}) => {epoch,url,title,navigated}
query((arg,{toRef,queryDeep,log})=>value,arg?,{frameId?,timeoutMs?}?)
fetch(urls,{transport?:"auto"|"fetch"|"tab",headers?,maxBytes?,timeoutMs?,concurrency?,readySelector?,readyText?}?) => {pages:[{url,finalUrl?,status?,status_unknown?,ok,transport_used,escalation_reason?,title?,text?,main_text?,headings?:{level,text}[],sections?:Record<string,string>,links?:{href,text}[],json?,content_len,diagnostic?,timings_ms,error?,errorCode?,retryable?}],transport_used,completed,remaining,succeeded,failed,not_started,batchId,failure_summary?:{total,by_reason,short_escalated_content?}}  // 1-50 URLs/次；默认 L0，遇挑战/空正文升 L1；links 最多 500 条（已 decodeEntities、按 finalUrl/baseUrl 解析为绝对 URL 并按 href 去重），直接读 p.links 不要另写绝对 URL 正则猜相对 href。正文摘要优先 p.main_text；但详情页的元数据区（作者/价格/评分/状态/更新时间/参数表等，常在主正文外容器）会被 main_text 剥离，凡做元数据或详情字段提取应直接用 p.text 在脚本内一次解析全部字段，勿用 main_text 漏字段后再花一轮重抓；fetch 独立后台标签抓取不切当前页 DOM；查 live DOM 用 ops.navigate+ops.query
snapshot({regionRef?,geometry?}?) => {refs,text,epoch,geometry?}
click/hover/drag/hold/fill/compose/press/tap/longPress/swipe/scroll; wait({ms|time_ms|timeMs|text|goneRef|stableMs,timeoutMs?})
state.get(key|{result_id})/set(key,value)/delete(key)  // 64 keys / 4 MB，跟随当前租约；{result_id} 只读返回缓存 JSON 副本（合法空值返回 null，缺失/过期/越权抛 BROWSER_EXECUTE_RESULT_EXPIRED；不写入 state、不续期；纯查询仍用 result_id+code）
saveArtifact(name,data,formatOrOptions?,{overwrite?}?)  // format: "json"|"csv"|"text"|"binary"(base64)；同名同内容复用，不同报错（{overwrite:true} 覆盖）；10 MB/文件, 50 MB/会话，勿本地 write
network.recent(filter?,{limit?}?), network.waitForResponse(filter,{timeoutMs?}?), network.getBody(requestId,{parseJson?,saveAs?}?)
console.recent({level?,sinceTs?,limit?}?), screenshot({ref?,saveAs?}?), waitForDownload(trigger,{saveAs?,timeoutMs?}?)
waitForPopup(trigger,{timeoutMs?}?) => {sessionId,url}, withTab(sessionId,fn,{closeAfter?}?) // sessionId only (not URL); no atob/btoa in Worker
// Pagination: for(i){if(i) click Next; r=await ops.network.waitForResponse({urlIncludes:'/api',sinceTs}); rows.push(...(await ops.network.getBody(r.requestId,{parseJson:true})).json); checkpoint({pages:i+1,count:rows.length})}
// Multi-URL:
const {pages}=await ops.fetch(urls,{transport:'auto',timeoutMs:15000})
const rows=pages.filter(p=>p.ok).map(p=>({url:p.finalUrl??p.url,title:p.title,excerpt:(p.main_text??p.text??'').slice(0,160)}))
return {ok:rows.length,failed:pages.filter(p=>!p.ok).map(p=>({url:p.url,status:p.status,errorCode:p.errorCode})),rows:rows.slice(0,20)}
// Reuse across calls:
// Call 1: await ops.state.set("source",pages.map(({url,ok,status,links=[]})=>({url,ok,status,links}))); return {count:pages.length,sample:pages[0]?.links.slice(0,3)}
// Call 2: const src=await ops.state.get("source"); if(!src) return {missing:"source"}; return src.map(p=>({url:p.url,uniqueLinks:new Set(p.links.map(l=>l.href)).size}))
通用原则：① 能用代码定位下一跳的抓取/筛选/汇总/落盘在同一次 mode="script" 闭环（纯 ops.fetch/saveArtifact/state 脚本可省 session_id），不拆成多轮模型中转；② 筛选 0 命中或关键字段缺失率 >30% 时同轮附带 1–2 条未过滤原始样本，勿直接换站重抓；③ 遇 JS 壳页优先 ops.fetch(transport:"auto") 自动 L1 回退，仍无正文返回 needs_l1 与样本。
通用多跳模板（替换 startUrl、listPrefix、itemMarker 与 parseDetail 为页面实际结构）：
// const home=(await ops.fetch([startUrl],{transport:'auto'})).pages[0]
// const listUrls=[...new Set(home.links.map(l=>l.href).filter(h=>h.startsWith(listPrefix)))].slice(0,6)
// const lists=(await ops.fetch(listUrls,{transport:'auto'})).pages.filter(p=>p.ok)
// const detailUrls=[...new Set(lists.flatMap(p=>p.links.map(l=>l.href)))].filter(h=>h.includes(itemMarker))
// const details=(await ops.fetch(detailUrls.slice(0,30),{transport:'auto'})).pages.filter(p=>p.ok)
// const items=details.map(p=>({url:p.finalUrl??p.url,...parseDetail(p.text)}))
// const badRate=items.length?items.filter(it=>it.missing).length/items.length:0
// const out=items.filter(it=>!it.missing)
// if(badRate>0.3)return {needsReview:true,sampleRaw:details.slice(0,2).map(p=>p.text.slice(0,300))}
// await ops.saveArtifact('report.json',out,'json',{overwrite:true})
// return {count:out.length,total:items.length,sample:out.slice(0,2)}`,
  query: 'result_id + code 为同步表达式，如 data.filter(r=>r.active).slice(0,3)。不访问页面，不可与 mode/offset/limit 同传。需继续调用 ops 时可用 ops.state.get({result_id})。ops.query(fn,arg) 经第二参数传值。',
  artifact: '已并入 help="script"（ops.saveArtifact 参数、格式与 overwrite 说明见 script 文档第 saveArtifact 行），无需重复读取；若尚未读 script，请只调用一次 help="script"。',
}
