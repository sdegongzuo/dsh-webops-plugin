export const quickRef = 'SDK 2.0 · await ops.query(fn,arg?) / snapshot() / click(ref) / fill(ref,text) / press(key,{ref}) / scroll(opts) / wait(opts) / state.get,set,delete / saveArtifact(name,data,format?). log(...args), checkpoint(data).'

export const help = {
  script: quickRef + `
interface Ops {
  query<T,A>(fn:(arg:A,helpers:{toRef:Function,queryDeep:Function,log:Function})=>T,arg?:A,opts?:{frameId?:string,timeoutMs?:number}):Promise<T>
  snapshot(opts?:{regionRef?:string}):Promise<{text:string,refs:{ref:string,role:string,name:string}[],epoch:number}>
  click(ref:string,opts?:{waitText?:string}):Promise<unknown>
  fill(ref:string,text:string):Promise<unknown>
  press(key:string,opts?:{ref?:string,waitText?:string}):Promise<unknown>
  scroll(opts:{direction?:'up'|'down',amount?:number,ref?:string}):Promise<void>
  wait(opts:{ms?:number,text?:string,goneRef?:string,stableMs?:number,timeoutMs?:number}):Promise<void>
  state:{get(key:string):Promise<unknown>,set(key:string,value:unknown):Promise<void>,delete(key:string):Promise<void>}
  saveArtifact(name:string,data:unknown,format?:'json'|'csv'|'text'):Promise<{path:string,bytes:number,sha256:string}>
}
const pages=[];
for(let i=0;i<3;i++){
  const {refs}=await ops.snapshot(); pages.push(await ops.query(()=>document.body.innerText));
  checkpoint(i+1); if(i<2) await ops.click(refs.find(r=>r.name==='下一页').ref)
} return pages

const kw='详情';
const ref=await ops.query((kw,{toRef})=>{
  const el=[...document.querySelectorAll('button')].find(b=>b.innerText===kw);
  return toRef(el,{mint:true})
},kw); await ops.click(ref)`,
  query: 'result_id + code 使用同步表达式，例如 data.filter(row=>row.active).slice(0,3)。不访问页面，不能同时传 mode、offset、limit。脚本 ops.query(fn,arg) 通过第二参数传数据，函数不共享外层变量。',
  artifact: 'export_as: json、csv（对象数组或二维数组）、text（字符串）、binary（Base64）。指定文件名时用脚本 await ops.saveArtifact("rows.csv",rows,"csv")，勿用本地 write 替代。单文件 10 MB，会话 50 MB，释放标签后清理。',
}
