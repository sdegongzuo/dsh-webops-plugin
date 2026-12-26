// 常驻 MCP 会话桥（AC-16 与 DSH 子代理实测桥梁）：为每个子代理独占一个 webops-mcp.mjs 进程与持久 MCP 会话。
// 启动时校验 MCP initialize 返回的 buildSha 与 --manifest-dir 编译产物 computeBuildSha 一致（AC-04），不一致拒绝启动。
// 仅使用 Node 内置模块；跨平台 Windows 上通过结束子进程与关闭 http 服务退出。
import { spawn } from 'node:child_process'
import http from 'node:http'
import os from 'node:os'
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { computeBuildSha } from '../build/write-build-manifest.mjs'

function existsSyncDefault(p) { return existsSync(p) }
function sepWin() { return process.platform === 'win32' ? '\\' : '/' }

export async function startSessionBridge(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'))
  const manifestDir = resolve(options.manifestDir ?? repoRoot)
  const mcpEntry = options.mcpEntry ?? (existsSyncDefault(join(repoRoot, 'bin', 'webops-mcp.mjs')) ? join(repoRoot, 'bin', 'webops-mcp.mjs') : null)
  const instanceId = options.instanceId ?? process.env.WEBOPS_INSTANCE ?? 'portable-test'
  const logPath = resolve(options.logPath ?? join(os.tmpdir(), 'webops-bridge-' + String(process.pid) + '-' + Date.now() + '.jsonl'))
  // 正式实测固定使用打包态 mcp.js 与静态目录，避免 dev-reload 额外包裹进程与动态 schema 漂移。
  const devReload = options.devReload ?? process.env.WEBOPS_MCP_DEV_RELOAD ?? '0'
  const expectedBuildSha = computeBuildSha(manifestDir).buildSha
  mkdirSync(dirname(logPath), { recursive: true })
  const logStream = createWriteStream(logPath, { flags: 'a' })
  const errStream = createWriteStream(logPath + '.stderr.log', { flags: 'a' })
  let logSeq = 0
  const logs = []

  // 便携实例插件目录可能没有 bin/ 入口脚本，直接用 node -e 调用该插件包 peripheral/lib/mcp.js 的 runMcp。
  const childArgs = mcpEntry !== null
    ? [mcpEntry]
    : ['--input-type=module', '-e', 'import { runMcp } from ' + JSON.stringify(pathToFileURL(join(manifestDir, 'peripheral', 'lib', 'mcp.js')).href) + '; await runMcp();']
  const child = spawn(process.execPath, childArgs, {
    cwd: manifestDir,
    env: { ...process.env, WEBOPS_INSTANCE: instanceId, WEBOPS_MCP_DEV_RELOAD: devReload },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 1
  let childExited = false
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => errStream.write(chunk))
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error('MCP RPC error: ' + JSON.stringify(msg.error)))
      else p.resolve(msg.result)
    }
  })
  child.on('exit', (code, signal) => {
    childExited = true
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('webops-mcp 子进程退出 code=' + code + ' signal=' + signal)) }
    pending.clear()
  })

  function rpc(method, params, timeoutMs = 150_000) {
    if (childExited) return Promise.reject(new Error('webops-mcp 子进程已退出'))
    const id = nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n'
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); rejectRpc(new Error('MCP ' + method + ' 超时 ' + timeoutMs + 'ms')) } }, timeoutMs)
      pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer })
      child.stdin.write(payload, err => { if (err) { clearTimeout(timer); pending.delete(id); rejectRpc(err) } })
    })
  }
  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n')
  }

  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'webops-eval-bridge', version: '1.0.0' },
  })
  const buildSha = init?.buildSha ?? init?.serverInfo?.buildSha
  const buildShaMatched = typeof buildSha === 'string' && buildSha === expectedBuildSha
  if (!buildShaMatched && !options.skipBuildCheck) {
    try { child.kill() } catch {}
    logStream.end(); errStream.end()
    throw new Error('AC-04 buildSha 不一致：MCP 运行态 buildSha=' + String(buildSha) + ' 期望编译产物 buildSha=' + expectedBuildSha + '（manifestDir=' + manifestDir + '，禁止用旧包实测）')
  }
  notify('notifications/initialized', {})
  const listRes = await rpc('tools/list', {})
  const tools = Array.isArray(listRes?.tools) ? listRes.tools : []
  if (tools.length !== 7) {
    try { child.kill() } catch {}
    throw new Error('C-1 工具集合数量异常：期望 7 个网页工具，实际 ' + tools.length)
  }
  const schemaCanonical = JSON.stringify(tools.slice().sort((a, b) => String(a.name).localeCompare(String(b.name))).map(t => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema })))
  const schemaHash = createHash('sha256').update(schemaCanonical).digest('hex')
  const toolNameSet = new Set(tools.map(t => t.name))

  let closed = false
  function closeMcpChild() {
    if (closed) return
    closed = true
    try { child.kill() } catch {}
    try { logStream.end(); errStream.end() } catch {}
  }

  function writeLog(entry) {
    logStream.write(JSON.stringify(entry) + '\n')
    logs.push(entry)
    if (logs.length > 20_000) logs.splice(0, 1000)
  }

  async function doToolCall(tool, args, internal = false) {
    if (!toolNameSet.has(tool)) throw new Error('未知或非公开工具: ' + String(tool))
    const tsStart = Date.now()
    let res
    let rpcError = null
    try { res = await rpc('tools/call', { name: tool, arguments: args ?? {} }, options.callTimeoutMs ?? 150_000) }
    catch (err) { rpcError = String(err?.message ?? err) }
    const tsEnd = Date.now()
    if (rpcError) {
      writeLog({ seq: ++logSeq, internal, method: 'tools/call', tool, arguments: args ?? {}, tsStart, tsEnd, durationMs: tsEnd - tsStart, isError: true, rpcError, receiptChars: 0, structuredChars: 0 })
      return { ok: false, isError: true, content: [{ type: 'text', text: 'bridge RPC error: ' + rpcError }] }
    }
    const blocks = Array.isArray(res?.content) ? res.content : []
    const receiptText = blocks.filter(b => b && b.type === 'text').map(b => String(b.text ?? '')).join('\n')
    const sc = res?.structuredContent
    const scStr = sc !== undefined ? JSON.stringify(sc) : ''
    const mFold = receiptText.match(/result_id=([0-9a-f-]+), total_chars=(\d+)/u)
    const sd = sc && typeof sc === 'object' ? (sc.data && typeof sc.data === 'object' ? sc.data : sc) : {}
    const folded = sd?.folded === true || sc?.folded === true || mFold !== null || receiptText.includes('Folded: oversized fields')
    let logSc = sc
    try {
      const s = JSON.stringify(sc)
      if (s.length > 60_000) logSc = { __omitted_oversize_json_chars__: s.length, keys: sc && typeof sc === 'object' ? Object.keys(sc) : [] }
    } catch { logSc = undefined }
    // 取证快照：ExecuteArtifacts.release 会在会话/标签释放时删除 saveArtifact 文件；
    // 必须在回执到达当下复制并核对 sha256（不改产品生命周期语义），供事后评分读取。
    const artifactSnapshots = []
    const descList = []
    if (Array.isArray(sd?.artifacts)) for (const a of sd.artifacts) descList.push(a)
    if (typeof receiptText === 'string') {
      for (const m of receiptText.matchAll(/^- (.+?) \(name=([^,]+), mime=([^,]+), bytes=(\d+), sha256=([0-9a-f]{64})\)/gmu)) {
        descList.push({ path: m[1].trim(), name: m[2], bytes: Number(m[4]), sha256: m[5] })
      }
    }
    const snapDir = options.artifactSnapshotDir ?? (logPath + '.snapshots')
    const safeTmpRoot = resolve(os.tmpdir(), 'webops-artifacts')
    const seenPaths = new Set()
    for (const a of descList) {
      if (!a || typeof a.path !== 'string' || seenPaths.has(a.path)) continue
      const resolvedPath = resolve(a.path)
      if (!resolvedPath.startsWith(safeTmpRoot + sepWin())) continue
      seenPaths.add(a.path)
      try {
        const buf = readFileSync(resolvedPath)
        const actualSha = createHash('sha256').update(buf).digest('hex')
        mkdirSync(snapDir, { recursive: true })
        const safeName = String(a.name || 'artifact').replace(/[^A-Za-z0-9._-]/g, '_')
        const snapshotPath = join(snapDir, String(logSeq + 1) + '-' + safeName + '-' + actualSha.slice(0, 10))
        writeFileSync(snapshotPath, buf)
        artifactSnapshots.push({ name: a.name, originalPath: a.path, snapshotPath, sha256: actualSha, sha256Verified: a.sha256 === undefined || a.sha256 === actualSha, bytes: buf.length })
      } catch {}
    }
    writeLog({
      seq: ++logSeq, internal, method: 'tools/call', tool, arguments: args ?? {}, tsStart, tsEnd, durationMs: tsEnd - tsStart,
      isError: res?.isError === true, folded, resultId: sd?.result_id ?? (mFold ? mFold[1] : undefined),
      totalChars: sd?.total_chars ?? (mFold ? Number(mFold[2]) : undefined),
      receiptChars: receiptText.length, structuredChars: scStr.length,
      artifacts: Array.isArray(sd?.artifacts) ? sd.artifacts : undefined,
      artifactSnapshots: artifactSnapshots.length > 0 ? artifactSnapshots : undefined,
      receiptText, structuredContent: logSc,
    })
    return { ok: res?.isError !== true, isError: res?.isError === true, content: blocks, structuredContent: sc }
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }
    try {
      if (req.method === 'GET' && u.pathname === '/info') {
        send(200, { ok: true, instanceId, pid: process.pid, mcpPid: child.pid, buildSha, expectedBuildSha, buildShaMatched, schemaHash, toolsCount: tools.length, toolNames: tools.map(t => t.name), logPath, callCount: logSeq })
        return
      }
      if (req.method === 'GET' && u.pathname === '/tools') {
        writeLog({ seq: ++logSeq, internal: true, method: 'tools/list-cache', tsStart: Date.now(), tsEnd: Date.now() })
        send(200, { ok: true, tools })
        return
      }
      if (req.method === 'GET' && u.pathname === '/logs') {
        send(200, { ok: true, logs })
        return
      }
      let raw = ''
      for await (const chunk of req) raw += chunk.toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      if (req.method === 'POST' && u.pathname === '/call') {
        const tool = body.tool ?? body.name
        // 外部 HTTP /call 一律计为模型调用，禁止请求体传 internal 隐藏指标；internal 仅限桥内部端点直接调 doToolCall。
        const result = await doToolCall(tool, body.arguments ?? body.args ?? {}, false)
        send(200, result)
        return
      }
      if (req.method === 'POST' && u.pathname === '/inspect') {
        // 评测器专用只读检查（internal=true 不计入模型决策轮与 MCP 业务调用指标）
        const tabsRes = await doToolCall('webpage_tabs', { action: 'list' }, true)
        if (body.inventory === true) {
          // 仅取结构化 ID，标题、URL 和回执文本都可能包含伪造的 session_id。
          const ids = result => {
            const tabs = result.structuredContent?.data?.tabs
            if (!result.ok || !Array.isArray(tabs) || tabs.some(t => typeof t?.session_id !== 'string' || !t.session_id)) return null
            return tabs.map(t => t.session_id).sort()
          }
          const held = ids(tabsRes)
          const available = ids(await doToolCall('webpage_tabs', { action: 'list', scope: 'available' }, true))
          if (!held || !available) send(200, { ok: false, inventory: null })
          else send(200, { ok: true, inventory: { held, available } })
          return
        }
        const text = (tabsRes.content || []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
        send(200, { ok: tabsRes.ok, text, isError: tabsRes.isError })
        return
      }
      if (req.method === 'POST' && u.pathname === '/cleanup') {
        // 评测器收尾兜底清理本桥会话持有标签（internal=true，不污染模型指标）
        const closedIds = []
        for (let round = 0; round < 3; round++) {
          const tabsRes = await doToolCall('webpage_tabs', { action: 'list' }, true)
          const text = (tabsRes.content || []).filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
          const ids = [...text.matchAll(/session_id=([A-Za-z0-9_-]+)/g)].map(m => m[1])
          const uniq = [...new Set(ids)]
          if (uniq.length === 0) break
          await doToolCall('webpage_tabs', { action: 'close', session_ids: uniq }, true)
          closedIds.push(...uniq)
        }
        send(200, { ok: true, closedIds })
        return
      }
      if (req.method === 'POST' && u.pathname === '/close') {
        send(200, { ok: true })
        setTimeout(async () => { await stopBridge(); if (options.exitOnClose) process.exit(0) }, 80)
        return
      }
      send(404, { ok: false, error: 'not found' })
    } catch (err) {
      send(500, { ok: false, error: String(err?.message ?? err) })
    }
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port ?? 0, '127.0.0.1', resolveListen)
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const url = 'http://127.0.0.1:' + port
  let stopPromise = null
  async function stopBridge() {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      closeMcpChild()
      // 先等 MCP 子进程实际退出，再 flush 写流，避免 Windows 下目录句柄未释放与孤儿进程残留。
      if (!childExited) await new Promise(r => { child.once('exit', r); setTimeout(r, 3000) })
      // 等待写入流 'finish'，确保 /close 返回后评测器立即读 logPath 不会丢尾部缓冲（如 saveArtifact 调用行）。
      const flushStream = s => s.writableFinished ? Promise.resolve() : new Promise(r => { s.once('finish', r); setTimeout(r, 3000) })
      await Promise.all([flushStream(logStream), flushStream(errStream)])
      await new Promise(r => server.close(() => r())).catch(() => {})
    })()
    return stopPromise
  }
  return { url, port, buildSha, expectedBuildSha, buildShaMatched, schemaHash, logPath, instanceId, mcpPid: child.pid, doToolCall, close: stopBridge }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const get = (flag, def) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def }
  const bridge = await startSessionBridge({
    instanceId: get('--instance', process.env.WEBOPS_INSTANCE || 'portable-test'),
    repoRoot: get('--repo', undefined),
    mcpEntry: get('--mcp-entry', undefined),
    manifestDir: get('--manifest-dir', undefined),
    port: Number(get('--port', '0')) || 0,
    logPath: get('--log', undefined),
    devReload: get('--dev-reload', undefined),
    skipBuildCheck: argv.includes('--skip-build-check'),
    exitOnClose: true,
  }).catch(err => { process.stderr.write(String(err?.message ?? err) + '\n'); process.exit(3) })
  const readyFile = get('--ready-file', undefined)
  const info = { event: 'ready', url: bridge.url, port: bridge.port, buildSha: bridge.buildSha, expectedBuildSha: bridge.expectedBuildSha, buildShaMatched: bridge.buildShaMatched, schemaHash: bridge.schemaHash, logPath: bridge.logPath, instanceId: bridge.instanceId, mcpPid: bridge.mcpPid }
  if (readyFile !== undefined) writeFileSync(readyFile, JSON.stringify(info))
  process.stdout.write(JSON.stringify(info) + '\n')
  const stop = async () => { await bridge.close(); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
