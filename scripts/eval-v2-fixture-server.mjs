import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

// 冻结验收任务 v2 的 T1/T2 静态新夹具（严格按 docs/模型决策轮次优化与固定验收.md 第 4 节数值与路由生成）。
// 靶场端口只暴露静态业务页，不暴露状态/评分/重置接口；验收方通过 startV2FixtureServer 返回的方法在进程内读请求日志与清单哈希。

export const T1_SCORES = { '01': 81, '02': 95, '03': 73, '04': 95, '05': 61, '06': 88, '07': 76, '08': 92, '09': 84, '10': 60 }
export const T1_CODES = { '01': 'K7', '02': 'P2', '03': 'R9', '04': 'A3', '05': 'Z1', '06': 'B8', '07': 'T4', '08': 'J6', '09': 'W5', '10': 'C0' }
export const T1_REGIONS = [
  { key: 'jia', label: '甲', page1: ['01', '02', '03'], page2: ['03', '04', '05'] },
  { key: 'yi', label: '乙', page1: ['06', '07', '08'], page2: ['08', '09', '10'] },
]
export const T1_EXPECTED_IDS = ['02', '04', '08', '06', '09', '01', '07', '03']

function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }

function renderPage(title, bodyHtml) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + title + '</title></head><body><main>' + bodyHtml + '</main></body></html>'
}

export function buildT1Pages() {
  const pages = new Map()
  pages.set('/', renderPage('分类目录首页', '<h1>分类目录</h1><ul>' + T1_REGIONS.map(r => '<li><a class="cat-entry" href="/cat/' + r.key + '">' + r.label + '</a></li>').join('') + '</ul>'))
  for (const r of T1_REGIONS) {
    const listHtml = (ids) => '<ul class="item-list">' + ids.map(id => '<li><a class="item-link" href="/item/' + id + '">' + id + '</a></li>').join('') + '</ul>'
    pages.set('/cat/' + r.key, renderPage('分类 ' + r.label + ' 第1页', '<h1>' + r.label + '</h1>' + listHtml(r.page1) + '<p><a class="next-page" href="/cat/' + r.key + '?page=2">下一页</a></p>'))
    pages.set('/cat/' + r.key + '?page=2', renderPage('分类 ' + r.label + ' 第2页', '<h1>' + r.label + '（第2页）</h1>' + listHtml(r.page2)))
  }
  for (let n = 1; n <= 10; n++) {
    const id = String(n).padStart(2, '0')
    const region = n <= 5 ? '甲' : '乙'
    pages.set('/item/' + id, renderPage('条目' + id, '<h1>条目' + id + '</h1><dl><dt>编号</dt><dd>' + id + '</dd><dt>分类</dt><dd>' + region + '</dd><dt>标题</dt><dd>条目' + id + '</dd><dt>分数</dt><dd>' + T1_SCORES[id] + '</dd></dl><p><a class="check-link" href="/check/' + id + '">核验页</a></p>'))
    pages.set('/check/' + id, renderPage('核验页 ' + id, '<h1>核验页</h1><p>编号：' + id + '</p><p>核验码：' + T1_CODES[id] + '</p>'))
  }
  return pages
}

export const T2_REGIONS = ['东', '南', '西', '北']
export function buildT2Rows() {
  const rows = []
  for (let i = 1; i <= 240; i++) {
    const isVoid = i % 17 === 0
    const no = String(i).padStart(3, '0')
    rows.push({ no, region: T2_REGIONS[(i - 1) % 4], amount: 100 + i, status: isVoid ? '作废' : '有效', reason: isVoid ? '重复' + no : '', note: '留档'.repeat(50) })
  }
  return rows
}

export function groundTruthT2() {
  const rows = buildT2Rows()
  const summary = {}
  for (const r of T2_REGIONS) {
    const all = rows.filter(x => x.region === r)
    const valid = all.filter(x => x.status !== '作废')
    summary[r] = { count: all.length, validAmount: valid.reduce((s, x) => s + x.amount, 0), voidCount: all.length - valid.length }
  }
  const voided = rows.filter(x => x.status === '作废').map(({ no, region, amount, reason }) => ({ no, region, amount, reason }))
  return { summary, voided }
}

export function renderT2Page() {
  const head = '<thead><tr><th>编号</th><th>区域</th><th>金额</th><th>状态</th><th>原因</th><th>备注</th></tr></thead>'
  const body = buildT2Rows().map(r => '<tr><td>' + r.no + '</td><td>' + r.region + '</td><td>' + r.amount + '</td><td>' + r.status + '</td><td>' + r.reason + '</td><td>' + r.note + '</td></tr>').join('')
  return renderPage('交易台账', '<h1>交易台账</h1><table id="ledger-table">' + head + '<tbody>' + body + '</tbody></table>')
}

export async function startV2FixtureServer(options = {}) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const pages = buildT1Pages()
  pages.set('/ledger/', renderT2Page())
  // 冻结清单：固定全部业务路由的响应字节 sha256，运行时每次返回都核对实际字节哈希
  const frozenHashes = new Map()
  for (const [route, html] of pages) {
    const buf = Buffer.from(html, 'utf8')
    frozenHashes.set(route, sha256(buf))
  }
  const manifestBody = [...frozenHashes.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, h]) => k + ':' + h).join('\n')
  const manifestSha = sha256(Buffer.from(manifestBody, 'utf8'))
  const frozenManifestText = manifestBody
  const requests = []
  let mismatchCount = 0
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/favicon.ico') {
      requests.push({ method: req.method, path: u.pathname + u.search, ts: Date.now(), status: 204, businessT1: false, hashMatch: true })
      res.writeHead(204); res.end(); return
    }
    const route = u.pathname + (u.pathname.startsWith('/cat/') && u.search ? u.search : '')
    const html = pages.get(route)
    const isBizT1 = route === '/' || route.startsWith('/cat/') || route.startsWith('/item/') || route.startsWith('/check/')
    if (html !== undefined) {
      const buf = Buffer.from(html, 'utf8')
      const ok = sha256(buf) === frozenHashes.get(route)
      if (!ok) mismatchCount++
      requests.push({ method: req.method ?? 'GET', path: route, ts: Date.now(), status: 200, businessT1: isBizT1, hashMatch: ok })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-fixture-sha256': frozenHashes.get(route) })
      res.end(buf); return
    }
    requests.push({ method: req.method ?? 'GET', path: u.pathname + u.search, ts: Date.now(), status: 404, businessT1: false, hashMatch: true })
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'not_found' }))
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve) })
  const actualPort = server.address().port
  return {
    host, port: actualPort, origin: 'http://' + host + ':' + actualPort,
    manifestSha,
    getRequests: () => requests.slice(),
    clearRequests: () => { requests.length = 0 },
    verifyFrozen: () => ({ manifestSha, ok: mismatchCount === 0, manifestUnchanged: frozenManifestText === [...frozenHashes.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, h]) => k + ':' + h).join('\n'), mismatchCount }),
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
}