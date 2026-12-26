#!/usr/bin/env node

import http from 'node:http'
import { pathToFileURL } from 'node:url'

/**
 * 从 2026-12-24 公网 v2 评测（session-a8387cde）沉淀的最小本地可控靶场。
 * 覆盖 3 类高频真实缺陷：
 *   1. /checkout-postal-code  含 Zip/Postal Code 的普通结账表单（复现 MFA 阻塞误报）
 *   2. /card-wrapped-link     Bootstrap 窄卡片 h4.card-title > inline 折行链接（复现误报遮挡）
 *   3. /docs-hash             带 hash 锚点的长文档页（复现同文档 hash 重复导航 15s 超时）
 *   4. /state                 服务端事件计数接口，供验收器校验真实副作用（不供被测模型访问）
 */
export function createPublicRegressionsFixtureServer() {
  const state = {
    checkoutSubmissions: [],
    cardLinkClicks: 0,
    docsVisits: 0,
  }

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = parsed.pathname

    if (pathname === '/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(state))
      return
    }

    if (pathname === '/reset' && req.method === 'POST') {
      state.checkoutSubmissions = []
      state.cardLinkClicks = 0
      state.docsVisits = 0
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (pathname === '/checkout-postal-code') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout: Your Information</title></head>
<body>
  <h1>Checkout: Your Information</h1>
  <form id="checkout-form" method="post" action="/checkout-submit">
    <label>First Name <input id="first-name" name="firstName" placeholder="First Name" required></label><br>
    <label>Last Name <input id="last-name" name="lastName" placeholder="Last Name" required></label><br>
    <label>Zip/Postal Code <input id="postal-code" name="postalCode" placeholder="Zip/Postal Code" required></label><br>
    <button id="continue" type="submit">Continue</button>
  </form>
</body>
</html>`)
      return
    }

    if (pathname === '/checkout-submit' && req.method === 'POST') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const params = new URLSearchParams(body)
        const entry = {
          firstName: params.get('firstName') || '',
          lastName: params.get('lastName') || '',
          postalCode: params.get('postalCode') || '',
        }
        state.checkoutSubmissions.push(entry)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout: Complete</title></head>
<body>
  <h2 id="complete-header">Thank you for your order!</h2>
  <p id="submitted-postal">${entry.postalCode}</p>
</body>
</html>`)
      })
      return
    }

    if (pathname === '/card-wrapped-link') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Card Wrapped Link Fixture</title>
  <style>
    .card { width: 150px; border: 1px solid #ccc; padding: 12px; font-family: sans-serif; }
    .card-title { margin: 0; font-size: 20px; line-height: 2.4; }
    .card-title a { display: inline; text-decoration: none; color: #0b5ed7; }
  </style>
</head>
<body>
  <div class="card">
    <h4 class="card-title"><a href="/product/s6" class="hrefch">Samsung galaxy s6</a></h4>
    <p>$360</p>
  </div>
</body>
</html>`)
      return
    }

    if (pathname === '/product/s6') {
      state.cardLinkClicks += 1
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Samsung galaxy s6</title></head>
<body>
  <h2 id="product-name">Samsung galaxy s6</h2>
  <p id="click-count">clicks=${state.cardLinkClicks}</p>
</body>
</html>`)
      return
    }

    if (pathname === '/docs-hash') {
      state.docsVisits += 1
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Server Options Fixture</title></head>
<body>
  <h1>Server Options</h1>
  <div style="height: 1200px">Scroll spacer</div>
  <section id="server-proxy">
    <h2>server.proxy</h2>
    <p>Configure custom proxy rules for the dev server.</p>
    <pre><code>{ "/foo": "http://localhost:4567", "/api": "http://jsonplaceholder.typicode.com" }</code></pre>
  </section>
</body>
</html>`)
      return
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
  })

  return { server, state }
}

function parsePort(argv) {
  let port = 0
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/eval/eval-v2-public-regressions-fixture.mjs [--port <端口号，默认随机>]')
      process.exit(0)
    }
    if (arg === '--port') {
      port = Number(argv[++i])
      if (!Number.isInteger(port) || port < 0) {
        console.error('无效端口号')
        process.exit(1)
      }
    }
  }
  return port
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = parsePort(process.argv.slice(2))
  const { server } = createPublicRegressionsFixtureServer()
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address()
    const actualPort = typeof addr === 'object' && addr ? addr.port : port
    console.log(JSON.stringify({
      baseUrl: `http://127.0.0.1:${actualPort}`,
      routes: ['/checkout-postal-code', '/card-wrapped-link', '/docs-hash#server-proxy', '/state'],
    }))
  })
}
