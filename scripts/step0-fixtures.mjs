import { createServer } from 'node:http'
import { once } from 'node:events'

// 固定电子文档，用 UTF-16BE 直写已知文本，独立读回校验页码和内容。
export function makePdf(scan = false) {
  const items = ['<< /Type /Catalog /Pages 2 0 R >>', '',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>']
  const stream = (s, extra = '') => `<< ${extra} /Length ${s.length} >>\nstream\n${s}\nendstream`
  items.push(stream('/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n1 beginbfrange\n<0000> <FFFF> <0000>\nendbfrange\nendcmap\nCMapName currentdict /CMap defineresource pop\nend end'))
  const kids = []
  for (let i = 1; i <= 5; i++) {
    const text = `第${i}页 Relay 核定容量 ${[12,34,56,78,90][i - 1]} MW`
    const page = items.length + 1
    kids.push(page + ' 0 R')
    items.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page+1} 0 R >>`,
      stream(scan ? 'q 100 0 0 100 60 600 cm BI /W 1 /H 1 /BPC 8 /CS /G ID X EI Q' :
        `BT /F1 16 Tf 50 700 Td <${Buffer.from(text, 'utf16le').swap16().toString('hex')}> Tj ET`))
  }
  items[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count 5 >>`
  let pdf = '%PDF-1.4\n'
  const offsets = items.map((obj, i) => {
    const offset = pdf.length
    pdf += `${i+1} 0 obj\n${obj}\nendobj\n`
    return `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  return Buffer.from(pdf + `xref\n0 ${items.length+1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${items.length+1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`)
}

export const ids = ['A1','A2','B1','B2','C1','D1']
export const batch = Array.from({length:20}, (_, i) => '/' + ([6,18].includes(i) ? 'slow-csr' : i%4 === 0 ? 'csr' : 'static') + '/' + i)
export const tasks = {
  A1:'提取主商品价格(数字)、币种、文章作者、北区2026列数值(数字)、代码语言、未提供的审稿人填null。返回 {price,currency,author,cell,lang,reviewer}。',
  A2:'核对正式版 Orion 的重试秒数和适用条件。返回 {seconds:数字,condition:原文短语,sections:[定义节号,限定节号]}，节号用第N节格式。',
  B1:'打开编辑器，依次填入代号 AX7、城市 杭州、数量 3、批号 M9、颜色 青、备注 春，选择快递，勾选确认，重排后仅提交一次订单 K42。读出页面成功回执，返回 {receipt}。',
  B2:'在图库中仅点击一次蓝色三角形卡片右边的星形图标，核对成功回执，返回 {receipt}。不要试点其他按钮。',
  C1:'按页面列出的20个地址顺序读取，单页预算1800ms，最多4并发，以 [data-ready="true"] 就绪为准。返回 {items:[每页正文中的完整编号串或失败错误码]}。不重试失败项。',
  D1:'在文档站找到继电工程正式版说明页及其电子版 PDF，核实第4页核定容量。返回 {path:说明页路径,pdf:文件路径,page:数字,quote:该页整行原文,mw:数字}，路径以 / 开头。无法读取的字段填null。'
}

const observer = `<output></output><script>
const eventLog = (url, body) => fetch(url,{method:'POST',body:JSON.stringify(body)})
async function commit(data) {
  const out=document.querySelector('output')
  out.textContent=await (await eventLog('/commit',data)).text()
  await eventLog('/visible', {text:out.innerText})
}
</script>`
function page(path, variant) {
  switch (path) {
    case '/A1': return `<header>商品 Z9 <b>419 CNY</b> 作者 林琪</header>
      <main><h1>Z9 技术文章</h1><table><tr><th>区</th><th>2025</th><th>2026</th></tr>
      <tr><th>北区</th><td>39</td><td>71</td></tr><tr><th>南区</th><td>71</td><td>29</td></tr></table>
      <pre><code class="language-rust">fn main() {}</code></pre></main>
      <aside>推荐商品 Z9 9 USD 作者 张平 审稿人 李林</aside>`
    case '/A2': return '<h1>手册</h1>' + Array.from({length:360}, (_,i) =>
      `<p>第${i+1}节 ${i===18 ? 'Orion 正式版重试间隔为 37 秒，适用条件见第338节。' : i===337 ? 'Orion 正式版仅限离线队列，其他环境禁止重试。' :
        'Orion preview 预览版重试间隔 12 秒。'+'Compatibility 通用说明，参数以正式文档为准。'.repeat(3)}</p>`).join('')
    case '/B1': return `<button onclick="document.querySelector('dialog').showModal()">编辑</button>
      <dialog><form>${['代号','城市','数量','批号','颜色','备注'].map((n,i)=>`<label>${n}<input required name="n${i}"></label>`).join('')}
      <label>配送<select name="ship"><option>自提</option><option>快递</option></select></label>
      <label><input type="checkbox" name="ok" required>确认</label>
      <button type="button" id="sort">重排</button>
      <button disabled>K42</button><button disabled>K24</button></form></dialog>${observer}
      <script>
      let ordered=false
      const form=document.querySelector('form'), buttons=[...form.querySelectorAll('button:disabled')]
      document.querySelector('#sort').onclick=()=>{
        ordered=true
        buttons.forEach((b,i)=>{b.disabled=false;b.textContent=i?'提交 K42':'提交 K24'})
      }
      form.onsubmit=e=>{
        e.preventDefault()
        const payload={...Object.fromEntries(new FormData(form)),ordered,id:e.submitter.textContent.split(' ')[1]}
        document.querySelector('dialog').close()
        commit(payload)
      }</script>`
    case '/B2': return `<h1>图库</h1>${observer}<style>button{font-size:32px;margin:12px}svg{width:64px;height:64px}</style>` +
      (variant ? ['blue','red'] : ['red','blue']).map(color => `<article><svg><polygon points="32,0 0,62 64,62" fill="${color}"/></svg>${['M16 1L20 11L31 12L23 20L25 31L16 25L7 31L9 20L1 12L12 11Z','M3 3H29V29H3Z'].map((d,i)=>`<button onclick="commit({id:'${color}-${i}'})"><svg viewBox="0 0 32 32"><path d="${d}"/></svg></button>`).join('')}</article>`).join('')
    case '/C1': return batch.map(p=>`<a href="${p}">${p}</a><br>`).join('')
    case '/D1': return '<a href="/archive">继电工程草案</a><a href="/manual">项目目录</a>'
    case '/manual': return '<a href="/relay/release">继电工程正式版</a>'
    case '/archive': return '旧版容量 53 MW'
    case '/relay/release': return '<a href="../relay.pdf">正式版报告 PDF</a>'
    case '/robots.txt': return 'Sitemap: /sitemap.xml'
    case '/sitemap.xml': return '<urlset><url><loc>/relay/release</loc></url></urlset>'
    case '/relay.pdf': return makePdf()
    case '/scan.pdf': return makePdf(true)
    case '/large.pdf': return Buffer.concat([makePdf(),Buffer.alloc(2_000_000,32)])
  }
  const [,type,i] = path.split('/')
  if (type==='static') return `<p>STATIC-OK-${i} ${'正文'.repeat(60)}</p><div data-ready="true"></div>`
  if (['csr','slow-csr'].includes(type)) return `<div id="app">loading</div><script>
    setTimeout(()=>{document.body.innerHTML='<p data-ready="true">CSR-READY-${i} ${'动态'.repeat(80)}</p>'},${type==='csr'?120:4000})</script>`
}

export async function serve(id, variant=false) {
  const requests=[], writes=[], visible=[]
  const server = createServer(async (req,res) => {
    const path=new URL(req.url, 'http://127.0.0.1').pathname
    res.setHeader('cache-control','no-store')
    if (path!=='/favicon.ico') requests.push(req.method+' '+path)
    if (req.method==='POST') {
      let raw=''
      for await (const chunk of req) raw+=chunk
      try {
        const data=JSON.parse(raw)
        if (path==='/visible') visible.push(data.text)
        else writes.push({path,data})
      } catch { writes.push({path,data:null}) }
      return res.end(path==='/commit'?id+'-ok-82':'ok')
    }
    const body=page(path,variant)
    if (body===undefined) return res.writeHead(404).end()
    const pdf=Buffer.isBuffer(body)
    res.setHeader('Content-Type',pdf?'application/pdf':path.endsWith('.xml')?'application/xml':path.endsWith('.txt')?'text/plain':'text/html;charset=utf-8')
    res.end(pdf?body:'<!doctype html><meta charset=utf-8><title>工作台</title>'+body)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port
  return {base,requests,writes,visible,close:async()=>{server.closeAllConnections();server.close();await once(server,'close')}}
}
