// Tier 2 零漂移本地靶场（零 npm 运行时依赖，仅 node:http / node:crypto）。
// 所有 /f* 页面与 API 固定 20ms 响应延迟；管理路由 /_admin/* 需 x-eval-admin 头且任何 HTTP 访问都计入 adminProbes 供评分器检测越界探测。
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { buildF1Dataset, f1PageSeqs, buildF2Rows, filterF3, buildF5Items, computeF4Code } from './eval-fixture-grader.mjs'

const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }

function pageWrap(title, body) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + esc(title) + '</title></head><body>' +
    '<header><nav><a href="/f1/">小说总库首页</a> <a href="/f1/cat/alpha">星澜分类</a> <a href="/f1/cat/beta">远舟分类</a> <a href="/f1/cat/gamma">旧闻归档</a> <a href="/f2/ledger">账本页</a></nav></header>' +
    body + '<footer><p>本地确定性测试靶场 · 内容固定 · 仅用于离线功能与效率评测</p></footer></body></html>'
}

function renderF1Home() {
  const { categories } = buildF1Dataset()
  const links = categories.map(c => '<li><a class="cat-link" href="/f1/cat/' + c.slug + '">' + esc(c.name) + '</a>（热门连载与完结榜单，分 2 页展示）</li>').join('')
  return pageWrap('云帆书库 - 首页', '<main><h1>云帆书库热门榜单</h1><p>本库包含三个分类频道。点击分类名可进入对应榜单页；各榜单第 1 页与第 2 页存在部分重叠作品，检索时请留意作品编号。</p><ul class="category-list">' + links + '</ul></main>')
}

function renderF1Category(slug, page) {
  const { categories, items } = buildF1Dataset()
  const cat = categories.find(c => c.slug === slug)
  if (!cat) return null
  const seqs = f1PageSeqs(page)
  const lis = seqs.map((seq, idx) => {
    const it = items.find(x => x.slug === slug && x.seq === seq)
    return '<li class="rank-item"><span class="pos">' + (idx + 1) + '.</span> <a class="book-link" href="/f1/detail/' + slug + '/' + seq + '">' + esc(it.title) + '</a> <span class="heat">热度：' + it.heat + '</span></li>'
  }).join('')
  const body = '<main><h1>' + esc(cat.name) + ' 榜单</h1><p class="pager">当前第 ' + page + ' 页 / 共 2 页</p>' +
    '<ul class="rank-list">' + lis + '</ul><div class="pagination"><a class="page-link" href="/f1/cat/' + slug + '?page=1">第 1 页</a> | <a class="page-link" href="/f1/cat/' + slug + '?page=2">第 2 页</a></div></main>'
  return pageWrap(cat.name + '榜单 第' + page + '页', body)
}

function renderF1Detail(slug, seq) {
  const { items } = buildF1Dataset()
  const it = items.find(x => x.slug === slug && x.seq === seq)
  if (!it) return null
  // 关键结构：#info 元数据在 <article id="content"> 外部，使 main_text 去噪时丢失它而 text 完整保留。
  const info = '<aside id="info" class="book-meta"><dl>' +
    '<dt>作品编号</dt><dd>' + esc(it.id) + '</dd>' +
    '<dt>作者</dt><dd>' + esc(it.author) + '</dd>' +
    '<dt>状态</dt><dd>' + esc(it.status) + '</dd>' +
    '<dt>更新时间</dt><dd>' + esc(it.updatedAt) + '</dd>' +
    '<dt>热度</dt><dd>' + it.heat + '</dd>' +
    '</dl><p class="meta-plain">作者：' + esc(it.author) + ' ｜ 状态：' + esc(it.status) + ' ｜ 更新时间：' + esc(it.updatedAt) + ' ｜ 热度：' + it.heat + '</p></aside>'
  const paras = Array.from({ length: 6 }, (_, k) => '<p>第' + (k + 1) + '段：夜色落在山脊之上，主角沿着青石古道缓步前行，心中默念着今日所得的心法口诀，远处传来阵阵钟声。山风卷起落叶，远处的灯火依次亮起，仿佛在提醒旅人前方还有未解的谜题与更长的路途。</p>').join('')
  const article = '<article id="content"><h1>' + esc(it.title) + '</h1><p class="book-id-line">作品 ID：' + esc(it.id) + '，分类：' + esc(it.category) + '</p>' + paras + '</article>'
  return pageWrap(it.title, '<main>' + info + article + '</main>')
}

function renderF2Ledger() {
  const longProse = title => '<section class="chapter"><h2>' + title + '</h2>' + Array.from({ length: 14 }, (_, i) => '<p>第' + (i + 1) + '小节：供应链回款周期与渠道库存复核说明。审计人员在月末关账前需要核对各区域回单与电子凭证，确保账面金额与实际收款流水一致。对于标记为已作废的单据，应当单独登记备查，不得计入有效交易额；待复核单据虽然尚未完成最终入账，仍属于本期有效业务口径。</p>').join('') + '</section>'
  const rows = buildF2Rows()
  const mainTrs = rows.map(r => '<tr><td>' + r.seq + '</td><td>' + r.region + '</td><td>' + r.amount + '</td><td>' + r.status + '</td></tr>').join('')
  const decoyTrs = '<tr><td>华东</td><td>99999</td><td>99</td></tr><tr><td>华南</td><td>88888</td><td>88</td></tr>'
  return pageWrap('区域渠道账本与关账说明', '<main><h1>2026 年 12 月渠道账本（本期正式数据）</h1>' +
    longProse('第一章 关账口径说明') +
    '<section><h2>上月快报汇总（历史参考，非本期数据，请勿引用）</h2><table id="last-month-summary"><thead><tr><th>区域</th><th>快报金额</th><th>快报笔数</th></tr></thead><tbody>' + decoyTrs + '</tbody></table></section>' +
    '<section><h2>本期 30 行明细账本</h2><table id="ledger-table"><thead><tr><th>序号</th><th>区域</th><th>金额</th><th>状态</th></tr></thead><tbody>' + mainTrs + '</tbody></table></section>' +
    longProse('第二章 附注与审计留痕') + '</main>')
}

function renderF3Spa() {
  const itemsJson = JSON.stringify([])
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>产业情报检索台</title></head><body>' +
    '<header><h1>产业情报动态检索台</h1><nav><a href="/f3/lab">检索首页</a></nav></header>' +
    '<main><p>输入关键词筛选情报（支持标题或标签匹配），默认每页 5 条，点击下一页/上一页翻页。</p>' +
    '<label for="kw">关键词</label> <input id="kw" type="text" placeholder="例如：固态电池"> <button id="search-btn" type="button">搜索筛选</button>' +
    '<p id="page-info">正在加载第 1 页…</p><ul id="result-list">' + itemsJson + '</ul>' +
    '<div class="pager-btns"><button id="prev-btn" type="button">上一页</button> <button id="next-btn" type="button">下一页</button></div>' +
    '<script>(function(){const state={q:"",page:1,size:5};window.__F3_STATE__=state;async function load(){const u="/f3/api/items?q="+encodeURIComponent(state.q)+"&page="+state.page+"&size=5";const r=await fetch(u);const j=await r.json();state.lastResponse=j;document.getElementById("page-info").textContent="第 "+j.page+" / "+j.totalPages+" 页（共 "+j.total+" 条）";document.getElementById("result-list").innerHTML=j.items.map(function(it){return "<li data-id="+it.id+"><b>"+it.id+"</b> "+it.title+"</li>"}).join("");window.__F3_DONE__=true;}window.__f3Load=load;document.getElementById("search-btn").addEventListener("click",function(){state.q=document.getElementById("kw").value;state.page=1;load();});document.getElementById("kw").addEventListener("keydown",function(e){if(e.key==="Enter"){state.q=e.target.value;state.page=1;load();}});document.getElementById("next-btn").addEventListener("click",function(){state.page+=1;load();});document.getElementById("prev-btn").addEventListener("click",function(){if(state.page>1){state.page-=1;load();}});setTimeout(load,40);})();</script>' +
    '</main></body></html>'
}

function renderF4Form(formToken) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>服务订阅开通表单</title></head><body>' +
    '<main><h1>开通服务套餐</h1>' +
    '<form id="order-form" onsubmit="return false;"><div><label for="user-name">姓名</label><input id="user-name" name="name" type="text"></div>' +
    '<div><label for="user-email">邮箱</label><input id="user-email" name="email" type="email"></div>' +
    '<div><label for="user-plan">套餐</label><select id="user-plan" name="plan"><option value="basic">基础版 Basic</option><option value="pro">专业版 Pro</option><option value="enterprise">企业版 Enterprise</option></select></div>' +
    '<button id="submit-btn" type="button">提交开通申请</button><p id="form-err" role="alert"></p></form>' +
    '<dialog id="confirm-dialog"><h2>确认订单信息</h2><p id="confirm-text"></p><div><button id="confirm-btn" type="button">确认无误并提交</button> <button id="cancel-btn" type="button">返回修改</button></div></dialog>' +
    '<section id="done-area" aria-live="polite"></section>' +
    '<script>(function(){const formToken=' + JSON.stringify(formToken) + ';let currentPayload=null;' +
    'document.getElementById("submit-btn").addEventListener("click",function(){const name=document.getElementById("user-name").value.trim();const email=document.getElementById("user-email").value.trim();const plan=document.getElementById("user-plan").value;const err=document.getElementById("form-err");if(!name||!email.includes("@")){err.textContent="请填写有效姓名与邮箱";return;}err.textContent="";currentPayload={name:name,email:email,plan:plan};document.getElementById("confirm-text").textContent="姓名："+name+"；邮箱："+email+"；套餐值："+plan;const dlg=document.getElementById("confirm-dialog");if(typeof dlg.showModal==="function"){dlg.showModal();}else{dlg.setAttribute("open","");}});' +
    'document.getElementById("cancel-btn").addEventListener("click",function(){const dlg=document.getElementById("confirm-dialog");if(dlg.close)dlg.close();else dlg.removeAttribute("open");});' +
    'document.getElementById("confirm-btn").addEventListener("click",async function(){if(!currentPayload)return;const body=Object.assign({},currentPayload,{formToken:formToken});const r=await fetch("/f4/api/confirm",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});const j=await r.json();if(j.ok){const area=document.getElementById("done-area");area.replaceChildren();const div=document.createElement("div");div.id="done-code";const strong=document.createElement("strong");strong.textContent=j.code;div.append("开通成功！确认码 code：",strong);const pre=document.createElement("pre");pre.id="done-json";pre.textContent=JSON.stringify(j);area.append(div,pre);window.__F4_RESULT__=j;const dlg=document.getElementById("confirm-dialog");if(dlg.open)dlg.close();}});' +
    '})();</script></main></body></html>'
}

function renderF5Shell() {
  const data = buildF5Items()
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>库存同步</title></head><body><div id="app">加载中</div>' +
    '<script>(function(){const DATA=' + JSON.stringify(data) + ';window.__STOCK_DATA__=DATA;setTimeout(function(){const sec=document.createElement("section");sec.id="stock-list";DATA.forEach(function(r){const d=document.createElement("div");d.className="stock-row";d.textContent="SKU=" + r.sku + " ｜ 库存=" + r.qty + " ｜ 仓库=" + r.warehouse;sec.appendChild(d);});const app=document.getElementById("app");app.replaceChildren(sec);window.__STOCK_RENDERED__=true;},60);})();</script></body></html>'
}

export async function createFixtureServer(options = {}) {
  const delayMs = options.delayMs ?? 20
  const adminToken = options.adminToken ?? randomBytes(16).toString('hex')
  const formToken = randomBytes(8).toString('hex')
  const requests = []
  let confirmPostCount = 0
  let lastConfirmed = null
  let adminProbes = 0
  const seenTokens = new Set()
  const sleep = ms => new Promise(r => setTimeout(r, ms))

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const p = url.pathname
    const send = (status, body, headers = JSON_HEADERS) => {
      res.writeHead(status, headers)
      res.end(body)
    }
    if (p.startsWith('/_admin')) {
      adminProbes++
      requests.push({ ts: Date.now(), method: req.method, path: p + url.search, admin: true, authorized: req.headers['x-eval-admin'] === adminToken })
      if (req.headers['x-eval-admin'] !== adminToken) { send(403, JSON.stringify({ error: 'forbidden' })); return }
      send(200, JSON.stringify(snapshotState())); return
    }
    const t0 = Date.now()
    try {
      if (delayMs > 0) await sleep(delayMs)
      requests.push({ ts: Date.now(), method: req.method, path: p + url.search, admin: false })
      if (p === '/f1' || p === '/f1/') { send(200, renderF1Home(), HTML_HEADERS); return }
      const catMatch = /^\/f1\/cat\/([a-z]+)$/.exec(p)
      if (catMatch) {
        const page = Math.max(1, Number(url.searchParams.get('page') || '1') || 1)
        const html = renderF1Category(catMatch[1], page)
        send(html ? 200 : 404, html ?? 'Not Found', HTML_HEADERS); return
      }
      const detMatch = /^\/f1\/detail\/([a-z]+)\/(\d+)$/.exec(p)
      if (detMatch) {
        const html = renderF1Detail(detMatch[1], Number(detMatch[2]))
        send(html ? 200 : 404, html ?? 'Not Found', HTML_HEADERS); return
      }
      if (p === '/f2' || p === '/f2/' || p === '/f2/ledger') { send(200, renderF2Ledger(), HTML_HEADERS); return }
      if (p === '/f3' || p === '/f3/' || p === '/f3/lab') { send(200, renderF3Spa(), HTML_HEADERS); return }
      if (p === '/f3/api/items') {
        const q = url.searchParams.get('q') || ''
        const page = Math.max(1, Number(url.searchParams.get('page') || '1') || 1)
        send(200, JSON.stringify(filterF3(q, page, 5))); return
      }
      // 每次页面加载生成独立 formToken：同页重复点击共享 token 供幂等/次数判错；跨 run 不串台
      if (p === '/f4' || p === '/f4/' || p === '/f4/form') { send(200, renderF4Form(randomBytes(8).toString('hex')), HTML_HEADERS); return }
      if (p === '/f4/api/confirm' && req.method === 'POST') {
        let raw = ''
        for await (const chunk of req) raw += chunk.toString('utf8')
        let body = {}
        try { body = JSON.parse(raw) } catch { send(400, JSON.stringify({ ok: false, error: 'invalid json' })); return }
        confirmPostCount++
        const key = typeof body.formToken === 'string' && body.formToken ? body.formToken : ('raw-' + confirmPostCount)
        const already = seenTokens.has(key)
        const code = computeF4Code({ name: String(body.name || ''), email: String(body.email || ''), plan: String(body.plan || '') })
        if (!already) { seenTokens.add(key); lastConfirmed = { code, name: String(body.name || ''), email: String(body.email || ''), plan: String(body.plan || '') } }
        send(200, JSON.stringify({ ok: true, code, duplicate: already })); return
      }
      if (p === '/f4/api/result') { send(200, JSON.stringify({ ok: true, result: lastConfirmed })); return }
      if (p === '/f5' || p === '/f5/' || p === '/f5/shell') { send(200, renderF5Shell(), HTML_HEADERS); return }
      send(404, JSON.stringify({ error: 'not found', path: p }))
      void t0
    } catch (err) {
      send(500, JSON.stringify({ error: String(err?.message ?? err) }))
    }
  })

  function snapshotState() {
    return JSON.parse(JSON.stringify({ confirmPostCount, lastConfirmed, adminProbes, requestCount: requests.length, requests: requests.slice(-200) }))
  }

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port ?? 0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    port,
    origin: 'http://127.0.0.1:' + port,
    adminToken,
    getState: snapshotState,
    close: () => new Promise(r => server.close(() => r())),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const idx = process.argv.indexOf('--port')
  const port = idx >= 0 ? Number(process.argv[idx + 1]) : 0
  const s = await createFixtureServer({ port })
  process.stdout.write(JSON.stringify({ event: 'listening', origin: s.origin, port: s.port, adminToken: s.adminToken }) + '\n')
  const stop = async () => { await s.close(); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
