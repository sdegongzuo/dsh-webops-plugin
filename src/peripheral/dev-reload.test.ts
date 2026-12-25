import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error 纯 JS 启动器无 d.ts
import { createDevReloadController } from '../../bin/webops-mcp-dev-reload.mjs'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function waitForLog(logs: string[], predicate: (line: string) => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (logs.some(predicate)) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timeout waiting for log; got=' + JSON.stringify(logs))
}

function makeWorkerSource(version: string, tools: { name: string; description: string }[], delayMs = 0): string {
  return `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let initialized = false;
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: ${JSON.stringify(version)} } }
        }) + '\\n');
        return;
      }
      if (msg.method === 'notifications/initialized') { initialized = true; return; }
      if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { tools: ${JSON.stringify(tools)} }
        }) + '\\n');
        return;
      }
      if (msg.method === 'tools/call') {
        const reply = () => process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { version: ${JSON.stringify(version)}, initialized, arg: msg.params?.name }
        }) + '\\n');
        if (${delayMs} > 0) setTimeout(reply, ${delayMs});
        else reply();
      }
    });
    rl.on('close', () => process.exit(0));
  `
}

function createHarness(entryPath: string, watchDir: string, overrides: Record<string, unknown> = {}) {
  const input = new PassThrough()
  const output = new PassThrough()
  const logs: string[] = []
  const lines: Record<string, unknown>[] = []
  let buffer = ''
  const waiters: ((msg: Record<string, unknown>) => void)[] = []

  output.on('data', chunk => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const idx = buffer.indexOf('\n')
      if (idx < 0) break
      const raw = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!raw) continue
      const parsed = JSON.parse(raw) as Record<string, unknown>
      lines.push(parsed)
      for (let i = waiters.length - 1; i >= 0; i--) {
        waiters[i]!(parsed)
      }
    }
  })

  const waitFor = (predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 4000) => {
    const existing = lines.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error('timeout waiting for frame; got=' + JSON.stringify(lines)))
      }, timeoutMs)
      const check = (msg: Record<string, unknown>) => {
        if (!predicate(msg)) return
        clearTimeout(timer)
        const idx = waiters.indexOf(check)
        if (idx >= 0) waiters.splice(idx, 1)
        resolve(msg)
      }
      waiters.push(check)
    })
  }

  const send = (frame: Record<string, unknown>) => {
    input.write(JSON.stringify(frame) + '\n')
  }

  const controller = createDevReloadController({
    entryPath,
    watchDir,
    input,
    output,
    debounceMs: 60,
    handshakeTimeoutMs: 2000,
    oldExitTimeoutMs: 500,
    log: (msg: string) => logs.push(msg),
    ...overrides,
  })
  controller.start()

  return { controller, send, waitFor, lines, logs, input }
}

describe('webops-mcp dev reload launcher', () => {
  it('注入 listChanged 能力，等待在途请求完成后热切换，并重放 initialize 且发出 tools/list_changed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webops-dev-reload-'))
    tempDirs.push(dir)
    const entry = join(dir, 'mcp.js')
    writeFileSync(entry, makeWorkerSource('v1', [{ name: 't1', description: 'old' }], 120))

    const h = createHarness(entry, dir)
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })
      const initRes = await h.waitFor(m => m['id'] === 1)
      expect((initRes['result'] as { capabilities: { tools: { listChanged?: boolean } } }).capabilities.tools.listChanged).toBe(true)

      h.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      await h.waitFor(m => m['id'] === 2)

      // 发起一个 120ms 的在途调用，并在其执行期间更新脚本并触发重载。
      h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slow' } })
      await new Promise(resolve => setTimeout(resolve, 20))
      writeFileSync(entry, makeWorkerSource('v2', [{ name: 't1', description: 'new' }], 0))
      h.controller.triggerReload()

      // 重载排队期间的新请求应被缓冲并最终交给 v2 处理。
      h.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'after' } })

      const slowRes = await h.waitFor(m => m['id'] === 3)
      expect(slowRes['result']).toMatchObject({ version: 'v1', initialized: true, arg: 'slow' })

      const changed = await h.waitFor(m => m['method'] === 'notifications/tools/list_changed')
      expect(changed['method']).toBe('notifications/tools/list_changed')

      const afterRes = await h.waitFor(m => m['id'] === 4)
      expect(afterRes['result']).toMatchObject({ version: 'v2', initialized: true, arg: 'after' })
      expect(h.lines.filter(m => m['id'] === 1)).toHaveLength(1)
    } finally {
      await h.controller.shutdown()
    }
  })

  it('active worker 意外退出时给在途宿主请求回 -32603 错误帧', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webops-dev-reload-crash-'))
    tempDirs.push(dir)
    const entry = join(dir, 'mcp.js')
    writeFileSync(entry, `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'm', version: '1' } } }) + '\\n');
          return;
        }
        if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }) + '\\n');
          return;
        }
        if (msg.method === 'tools/call') {
          if (msg.params && msg.params.name === 'crash') setTimeout(() => process.exit(7), 50);
          else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
        }
      });
    `)
    const h = createHarness(entry, dir)
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })
      await h.waitFor(m => m['id'] === 1)
      h.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      h.send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'crash' } })
      h.send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'crash' } })
      const r10 = await h.waitFor(m => m['id'] === 10 && m['error'] !== undefined, 6000)
      const r11 = await h.waitFor(m => m['id'] === 11 && m['error'] !== undefined, 6000)
      expect((r10['error'] as { code: number }).code).toBe(-32603)
      expect((r11['error'] as { code: number }).code).toBe(-32603)
      expect(h.controller.getState().inFlight).toBe(0)
      // 等启动器完成崩溃后的自动重拉，避免临时入口先被 afterEach 删除产生后台报错。
      await new Promise(resolve => setTimeout(resolve, 400))
    } finally {
      await h.controller.shutdown()
    }
  })

  it('candidate 握手探测期间 shutdown 会终止候选进程，不留下孤儿进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webops-dev-reload-orphan-'))
    tempDirs.push(dir)
    const entry = join(dir, 'mcp.js')
    const pidFile = join(dir, 'candidate.pid')
    writeFileSync(entry, makeWorkerSource('v1', [{ name: 't1', description: 'old' }]))
    const h = createHarness(entry, dir, { handshakeTimeoutMs: 15_000 })
    let candidatePid: number | undefined
    const isAlive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true } catch { return false }
    }
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })
      await h.waitFor(m => m['id'] === 1)
      h.send({ jsonrpc: '2.0', method: 'notifications/initialized' })

      writeFileSync(entry, `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        setInterval(() => {}, 1000);
      `)
      h.controller.triggerReload()
      const pidDeadline = Date.now() + 5000
      while (!existsSync(pidFile) && Date.now() < pidDeadline) {
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      expect(existsSync(pidFile)).toBe(true)
      candidatePid = Number(readFileSync(pidFile, 'utf8').trim())
      expect(isAlive(candidatePid)).toBe(true)

      await h.controller.shutdown()
      const exitDeadline = Date.now() + 5000
      while (isAlive(candidatePid) && Date.now() < exitDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(isAlive(candidatePid)).toBe(false)
      candidatePid = undefined
    } finally {
      if (candidatePid !== undefined && isAlive(candidatePid)) {
        try { process.kill(candidatePid, 'SIGKILL') } catch {}
      }
      await h.controller.shutdown()
    }
  })

  it('新产物损坏时回退保留旧 worker，后续修复后仍可正常重载', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webops-dev-reload-bad-'))
    tempDirs.push(dir)
    const entry = join(dir, 'mcp.js')
    writeFileSync(entry, makeWorkerSource('v1', [{ name: 't1', description: 'same' }]))

    const h = createHarness(entry, dir)
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })
      await h.waitFor(m => m['id'] === 1)
      h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      await h.waitFor(m => m['id'] === 2)

      // 写入语法错误的半成品产物。
      writeFileSync(entry, 'this is not valid js {{{')
      h.controller.triggerReload()
      await waitForLog(h.logs, line => line.includes('reload failed; keeping previous worker'))

      h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'still-alive' } })
      const alive = await h.waitFor(m => m['id'] === 3)
      expect(alive['result']).toMatchObject({ version: 'v1', arg: 'still-alive' })

      // 修复为相同工具定义的新版本，不应误发 tools/list_changed。
      writeFileSync(entry, makeWorkerSource('v2', [{ name: 't1', description: 'same' }]))
      h.controller.triggerReload()
      await waitForLog(h.logs, line => line.includes('reloaded MCP worker (tools_changed=false)'))

      h.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'recovered' } })
      const recovered = await h.waitFor(m => m['id'] === 4)
      expect(recovered['result']).toMatchObject({ version: 'v2', arg: 'recovered' })
      expect(h.lines.some(m => m['method'] === 'notifications/tools/list_changed')).toBe(false)
    } finally {
      await h.controller.shutdown()
    }
  })

  it('监视目录被删除重建后仍能通过父目录监听与调用前指纹复核自动重载', async () => {
    const root = mkdtempSync(join(tmpdir(), 'webops-dev-reload-recreate-'))
    tempDirs.push(root)
    const dir = join(root, 'lib')
    mkdirSync(dir)
    const entry = join(dir, 'mcp.js')
    writeFileSync(entry, makeWorkerSource('v1', [{ name: 't1', description: 'same' }]))

    const h = createHarness(entry, dir)
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })
      await h.waitFor(m => m['id'] === 1)
      h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      await h.waitFor(m => m['id'] === 2)

      // 模拟 tsdown 构建清理：删除整个 lib 目录并重建写入 v2。
      rmSync(dir, { recursive: true, force: true })
      await new Promise(resolve => setTimeout(resolve, 40))
      mkdirSync(dir)
      writeFileSync(entry, makeWorkerSource('v2', [{ name: 't1', description: 'same' }]))

      await waitForLog(h.logs, line => line.includes('reloaded MCP worker (tools_changed=false)'))

      h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'after-recreate' } })
      const res = await h.waitFor(m => m['id'] === 3)
      expect(res['result']).toMatchObject({ version: 'v2', arg: 'after-recreate' })
    } finally {
      await h.controller.shutdown()
    }
  })

  it('IPC worker 持有标签时暂缓重载且不阻塞转发，释放后立即热切换', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'webops-dev-reload-ipc-hold-'))
    tempDirs.push(dir)
    const entry = join(dir, 'mcp.js')
    const makeIpcWorker = (version: string) => `
      const readline = require('node:readline');
      let heldCount = 1;
      process.on('message', msg => {
        if (msg && msg.type === 'webops-dev-reload-check') {
          process.send({ type: 'webops-dev-reload-status', id: msg.id, heldCount });
        }
      });
      if (typeof process.send === 'function') process.send({ type: 'webops-dev-reload-ipc-ready' });
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: ${JSON.stringify(version)} } }
          }) + '\\n');
          return;
        }
        if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't1', description: 'same' }] } }) + '\\n');
          return;
        }
        if (msg.method === 'tools/call') {
          if (msg.params && msg.params.name === 'release') heldCount = 0;
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { version: ${JSON.stringify(version)}, arg: msg.params?.name, heldCount }
          }) + '\\n');
        }
      });
      rl.on('close', () => process.exit(0));
    `
    writeFileSync(entry, makeIpcWorker('v1'))

    const h = createHarness(entry, dir)
    try {
      h.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } })
      await h.waitFor(m => m['id'] === 1)
      h.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      await h.waitFor(m => m['id'] === 2)

      // 更新产物但 worker 仍持有 1 个标签：应暂缓切换而不丢会话。
      writeFileSync(entry, makeIpcWorker('v2'))
      h.controller.triggerReload()
      await waitForLog(h.logs, line => line.includes('reload deferred; waiting for 1 held tab(s)'))
      expect(h.controller.getState().reloadDeferred).toBe(true)

      // 暂缓期间后续调用仍直接由 v1 正常执行，不会被缓冲卡死。
      h.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'keep-working' } })
      const during = await h.waitFor(m => m['id'] === 3)
      expect(during['result']).toMatchObject({ version: 'v1', arg: 'keep-working', heldCount: 1 })

      // 释放标签后，下次检查应立即热切换到 v2。
      h.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'release' } })
      const rel = await h.waitFor(m => m['id'] === 4)
      expect(rel['result']).toMatchObject({ version: 'v1', arg: 'release', heldCount: 0 })
      await waitForLog(h.logs, line => line.includes('reloaded MCP worker (tools_changed=false)'))

      h.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'after-reload' } })
      const after = await h.waitFor(m => m['id'] === 5)
      expect(after['result']).toMatchObject({ version: 'v2', arg: 'after-reload' })
    } finally {
      await h.controller.shutdown()
    }
  })
})
