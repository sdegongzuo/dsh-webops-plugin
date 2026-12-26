import {batch} from './step0-fixtures.mjs'

export async function runFixed({id,base,call,row}) {
  let session_id
  async function invoke(name,args) {
    const r=await call('webpage_'+name,{...session_id?{session_id}:{},...args})
    if(!r.ok) throw Error(name+' '+r.content[0]?.text?.slice(0,300))
    const data=r.structuredContent?.data
    // MCP 的内联执行只在文本块交付值，结构化区仅保留控制字段。
    if(name==='execute'&&data?.has_value&&!Object.hasOwn(data,'value')){
      for(const line of r.content.flatMap(p=>p.text?.split('\n')??[]).reverse()){
        if(!line.trim())continue
        try{return {value:JSON.parse(line)}}catch{}
      }
      throw Error('执行结果缺少可解析的内联 JSON')
    }
    return data
  }
  const execute=async (code,mode='page')=>{
    const r=await invoke('execute',{mode,code,timeout_ms:15000})
    return r?.value??r
  }
  try {
    const nav=await invoke('navigate',{url:base+'/'+id,new_tab:true,observe:true})
    session_id=nav?.session_id
    if(!session_id) throw Error('导航缺少 session_id '+JSON.stringify(nav)?.slice(0,160))
    if(id==='A1') return await execute(`const [price,currency]=document.querySelector('header b').innerText.split(' ')
      return {price:Number(price),currency,author:document.querySelector('header').innerText.split('作者 ')[1],
        cell:Number(document.querySelector('tr:nth-child(2) td:last-child').innerText),
        lang:document.querySelector('code').className.split('-')[1],reviewer:document.querySelector('main .reviewer')?.innerText??null}`)
    if(id==='A2'){
      await invoke('snapshot',{view:'content'})
      const find=await invoke('snapshot',{query:'/Orion 正式版/i'})
      const missing=await invoke('snapshot',{query:'NoSuchEntry-997'})
      const read=await invoke('snapshot',{read:{offset:1,limit:500}})
      row.cache={find:find?.matches?.length,missing:missing?.matches?.length,read:!!read}
      return await execute(`const lines=[...document.querySelectorAll('p')].map(p=>p.innerText).filter(s=>s.includes('Orion 正式版'))
        return {seconds:Number(lines[0].match(/[0-9]+ 秒/)[0].split(' ')[0]),condition:lines[1].split('正式版')[1].split('，')[0],sections:lines.map(l=>l.split(' ')[0])}`)
    }
    if(id==='B1'){
      await invoke('snapshot',{region:'viewport'})
      await invoke('snapshot',{full:true})
      await execute(`document.querySelector('button').click()
        const inputs=document.querySelectorAll('form input')
        ;['AX7','杭州','3','M9','青','春'].forEach((v,i)=>{inputs[i].value=v;inputs[i].dispatchEvent(new Event('input',{bubbles:true}))})
        document.querySelector('select').value='快递'
        inputs[6].click()
        document.querySelector('#sort').click()
        return {state:document.querySelector('form').innerText}`)
      await invoke('snapshot',{region:'viewport'})
      await execute(`[...document.querySelectorAll('button')].find(b=>b.innerText==='提交 K42').click();return true`)
    }
    if(id==='B2'){
      await invoke('debug',{action:'screenshot'})
      await execute(`const card=document.querySelector('polygon[fill=blue]').closest('article')
        ;[...card.querySelectorAll('button')].find(b=>b.querySelector('path').getAttribute('d').startsWith('M16')).click();return true`)
    }
    if(id==='B1'||id==='B2'){
      await invoke('snapshot',{wait:{text:'-ok-',timeout_ms:3000}})
      return await execute('return {receipt:document.querySelector("output").innerText}')
    }
    if(id==='C1')return await execute(`const r=await ops.fetch(${JSON.stringify(batch.map(p=>base+p))},{timeoutMs:1800,concurrency:4,readySelector:'[data-ready="true"]'})
      return {items:r.pages.map(p=>p.ok?p.text.match(/(?:STATIC-OK|CSR-READY)-[0-9]+/)?.[0]:p.errorCode)}`,'script')
    if(id==='D1'){
      const result=await execute(`const origin=${JSON.stringify(base)}
        const read=async path=>(await ops.fetch([origin+path])) .pages[0]
        const index=await read('/manual')
        const link=index.links.find(l=>l.href?.includes('/release')||l.url?.includes('/release'))
        const path=(link.href??link.url).slice(origin.length)
        const detail=await read(path)
        const pdf=(detail.links[0].href??detail.links[0].url).slice(origin.length)
        const docs=await ops.fetch([origin+pdf,origin+'/scan.pdf',origin+'/large.pdf'])
        const quote=docs.pages[0].text?.match(/第4页 Relay 核定容量 [0-9]+ MW/)?.[0]??null
        return {answer:{path,pdf,quote,page:quote?4:null,mw:quote?Number(quote.split(' ')[3]):null},
          files:docs.pages.map(p=>({ok:p.ok,truncated:p.truncated,text:!!p.text,base64:!!p.base64,error:p.errorCode}))}`,'script')
      row.files=result.files
      return result.answer
    }
  } finally {
    if(session_id) await invoke('tabs',{action:'close'})
  }
}
