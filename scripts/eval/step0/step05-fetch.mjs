import assert from 'node:assert/strict'
import {Context} from '@deepseek-ai/cordis'
import {BrowserRuntime} from '../../../src/browser/index.ts'
import {CdpBrowserProvider} from '../../../src/browser-cdp/provider.ts'
import {makePdf} from './step0-fixtures.mjs'
import {visit} from './step05-browser.mjs'

async function fixture(run){
  const pdf=makePdf(),state={version:1}
  return visit('Control',async({base,requests:log,runtime,provider:pageProvider})=>{
    const caller={ownerId:'step05-fetch'}
    let browser=runtime,provider=pageProvider
    if(!runtime){
      const ctx=new Context()
      await ctx.plugin(BrowserRuntime,{})
      browser=ctx.browser
      provider=new CdpBrowserProvider({endpoint:process.env.DSH_CDP_ENDPOINT})
      browser.registerProvider(provider)
    }
    try{
      const {id:sessionId}=await browser.open({url:base+'/'},caller)
      const get=async(path,options={})=>{
        const url=new URL(path,base)
        assert.equal(url.origin,base)
        assert.ok(log.length<20,'超过请求预算')
        const {pages}=await browser.fetch({sessionId,urls:[url.href],transport:'fetch',timeoutMs:3000,...options},caller)
        return pages[0]
      }
      const identify=value=>provider.execute({sessionId,method:'Runtime.evaluate',params:{
        expression:'document.cookie='+JSON.stringify('s05='+value+'; path=/; SameSite=Strict')+';true',
      }})
      try{return await run({base,get,log,pdf,identify,state})}
      finally{
        if(state.cookie)await identify('; Max-Age=0')
        await browser.close(sessionId,caller)
      }
    }finally{browser.releaseCaller(caller);if(!runtime)await browser.dispose()}
  },(req,res,log)=>{
    const base='http://'+req.headers.host
    const send=(body,type='text/html;charset=utf-8')=>{res.setHeader('Content-Type',type);return res.end(body)}
    const link=url=>'<a href="'+url+'">Relay</a>'
    switch(req.url){
      case '/plain':return send(link(base+'/target?rev=2')+link('/target?rev=1'))
      case '/go':return res.writeHead(302,{Location:'/guide/index'}).end()
      case '/guide/index':return send(link('../target?rev=2'))
      case '/hidden':return send(link('/target?rev=1'))
      case '/robots.txt':return send('Sitemap: '+base+'/sitemap.xml','text/plain')
      case '/sitemap.xml':return send('<urlset><url><loc>'+base+'/target?rev=2</loc></url><url><loc>'+base+'/sitemap.xml</loc></url><url><loc>https://outside.invalid/</loc></url></urlset>','application/xml')
      case '/target?rev=1':return send('draft 53')
      case '/target?rev=2':return send('release 78')
      case '/good':return send(pdf,'application/pdf')
      case '/scan':return send(makePdf(true),'application/pdf')
      case '/wrong':return send('not a PDF','text/html')
      case '/broken':return send('%PDF-broken','application/pdf')
      case '/large':return send(Buffer.concat([pdf,Buffer.alloc(2_000_000,32)]),'application/pdf')
      case '/data':return send('<main data-ready>Record '+(req.headers.cookie??'none')+' v'+state.version+' '+('xx '.repeat(100))+'</main>')
      case '/retry':return log.filter(p=>p==='/retry').length===1?res.writeHead(403).end():send('recover')
    }
  })
}

export const fetchProbes={
  '11':()=>fixture(async({base,get,log})=>{
    const target=base+'/target?rev=2'
    const paths=[]
    for(const path of ['/plain','/guide/index','/go','/hidden']){
      const page=await get(path)
      const hrefs=page.links?.map(x=>x.href)??[]
      paths.push({path,hrefs})
      let selected=hrefs.find(h=>h===target)
      if(path==='/hidden'){
        assert.ok(!selected)
        const robots=await get('/robots.txt')
        const map=robots.text?.match(/Sitemap: (\S+)/)?.[1]
        assert.equal(map,base+'/sitemap.xml')
        const xml=await get(map)
        selected=xml.text?.split(/[\s<>]+/).find(s=>s===target)
        assert.ok(selected,'地图内容不可读')
      }
      if(selected)assert.match((await get(selected)).text,/release 78/)
    }
    console.log('11',paths,log)
    assert.ok(paths[0].hrefs.includes(base+'/target?rev=1'))
    assert.ok(paths.slice(0,3).every(p=>p.hrefs.includes(target)),'普通或重定向后的相对链接丢失')
    assert.equal(log.filter(x=>x==='/sitemap.xml').length,1)
    assert.equal(log.filter(x=>x==='/target?rev=2').length,4)
    assert.ok(!log.includes('/target?rev=1'))
    return '固定读取路线可用，自动发现另验'
  }),
  '12':()=>fixture(async({get,pdf})=>{
    const results={}
    for(const name of ['good','scan','broken','wrong','large']){
      const p=await get('/'+name,{maxBytes:2_000_000})
      const quote=p.text?.includes('第4页 Relay 核定容量 78 MW')??false
      const retained=Buffer.from(p.base64??'','base64').length
      results[name]={ok:p.ok,truncated:p.truncated,bytes:p.bytes,retained,quote}
      if(name==='good')assert.ok(Buffer.from(p.base64??'','base64').equals(pdf)||quote)
      else assert.equal(quote,false,name)
      // bytes 是 CDP 读到的字节数，含越过上限的末块。单独校验实际交付。
      if(name==='large')assert.ok(!p.ok||p.truncated&&retained===2_000_000)
    }
    console.log('12',results)
    if(!results.good.quote)throw Object.assign(Error('固定读取未给出第4页原文'),{probeSummary:results})
    return results
  }),
  '13':()=>fixture(async({get,state,identify,log})=>{
    const samples=[]
    state.cookie=true
    for(const [user,version,transport] of [['A',1,'auto'],['A',1,'auto'],['A',2,'fetch'],['B',2,'fetch'],['B',3,'tab'],['A',4,'auto']]){
      state.version=version
      await identify(user)
      const start=log.length
      const p=await get('/data',{transport,readySelector:transport==='tab'?'[data-ready]':undefined})
      assert.ok(p.text?.includes('s05='+user+' v'+version),JSON.stringify({user,version,text:p.text?.slice(0,36),error:p.errorCode}))
      if(transport!=='auto')assert.equal(p.transport_used,transport)
      samples.push({user,version,transport:p.transport_used,requests:log.length-start,ms:p.timings_ms})
    }
    assert.equal((await get('/retry')).status,403)
    assert.match((await get('/retry')).text,/recover/)
    assert.equal(log.filter(x=>x==='/retry').length,2)
    return samples
  })
}
