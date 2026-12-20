export const SDK_VERSION = '2.2'
export const quickRef = 'SDK '+SDK_VERSION+' · await ops.query(fn,arg?) / snapshot() / click(ref) / fill(ref,text) / press(key,{ref}) / scroll(opts) / wait(opts) / state.get,set,delete / saveArtifact(name,data,format?) / network / console / screenshot / waitForDownload / waitForPopup / withTab. log(...args), checkpoint(data).'

export const help = {
  script: `SDK ${SDK_VERSION} · Put the full multi-page/popup loop in ONE script call; do not split 1 query per script. await ops methods. log(...args), checkpoint(data), signal.
query((arg,{toRef,queryDeep,log})=>value,arg?,{frameId?,timeoutMs?}?) // no closure
snapshot({regionRef?}?) => {refs,text,epoch}
click(ref,{waitText?}?), fill(ref,text), press(key,{ref?,waitText?}?)
scroll({direction?,amount?,ref?}), wait({ms?,text?,goneRef?,stableMs?,timeoutMs?})
state.get(key), state.set(key,value), state.delete(key), saveArtifact(name,data,format?)
type Filter={urlIncludes?:string,method?:string,status?:number,resourceType?:string,sinceTs?:number}
network.recent(filter?:Filter,{limit?}?), network.waitForResponse(filter:Filter,{timeoutMs?}?)
network.getBody(requestId,{parseJson?,saveAs?}?) // text up to 64000 chars or artifact
console.recent({level?,sinceTs?,limit?}?)
screenshot({ref?,saveAs?}?), waitForDownload(trigger,{saveAs?,timeoutMs?}?) // artifacts
waitForPopup(trigger,{timeoutMs?}?) => {sessionId,url} // trigger must send input on this tab
withTab(sessionId,fn,{closeAfter?}?) // close only new popups
const {refs}=await ops.snapshot()
const sinceTs=Date.now()
await ops.click(refs[0].ref)
const r=await ops.network.waitForResponse({urlIncludes:'/api',sinceTs})
return (await ops.network.getBody(r.requestId,{parseJson:true})).json

const {refs}=await ops.snapshot()
const trigger=()=>ops.click(refs[0].ref)
const child=await ops.waitForPopup(trigger)
const read=t=>t.query(()=>document.title)
return ops.withTab(child.sessionId,read,{closeAfter:true})

const {refs}=await ops.snapshot()
const link=refs.find(r=>r.name==='Export')
const download=()=>ops.click(link.ref)
return ops.waitForDownload(download,{saveAs:'rows.csv'})`,
  query: 'result_id + code 使用同步表达式，例如 data.filter(row=>row.active).slice(0,3)。不访问页面，不能同时传 mode、offset、limit。脚本 ops.query(fn,arg) 通过第二参数传数据，函数不共享外层变量。',
  artifact: 'export_as: json、csv（对象数组或二维数组）、text（字符串）、binary（Base64）。指定文件名时用脚本 await ops.saveArtifact("rows.csv",rows,"csv")，勿用本地 write 替代。单文件 10 MB，会话 50 MB，释放标签后清理。',
}
