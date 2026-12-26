import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { constants, zstdDecompressSync } from 'node:zlib'
import { observedPage, parseBrowserUrl, type BrowserCall } from '../../src/client/observation.ts'

const ZSTD_MAGIC = 0xfd2fb528

const TOOL_PREFIX = 'webpage_'

const UNKNOWN = '—'

export interface ZstdFrame {
  readonly start: number
  readonly end: number
}

export interface ZstdScan {
  readonly frames: readonly ZstdFrame[]
  readonly tornStart?: number
}

export function scanZstdFrames(buffer: Buffer): ZstdScan {
  const frames: ZstdFrame[] = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${String(offset)}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved frame-header bit at byte ${String(offset - 1)}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const headerRest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < headerRest) return { frames, tornStart: start }
    offset += headerRest

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`reserved block type at byte ${String(offset - 3)}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

export interface DecodedLog {
  readonly lines: readonly string[]
  readonly frames: number
  readonly torn: boolean
}

export function decodeSessionLog(buffer: Buffer): DecodedLog {
  const scan = scanZstdFrames(buffer)
  const parts: Buffer[] = []
  for (const frame of scan.frames) {
    try {
      parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
    } catch {
      continue
    }
  }
  if (scan.tornStart !== undefined) {
    try {
      const prefix = zstdDecompressSync(buffer.subarray(scan.tornStart), { finishFlush: constants.ZSTD_e_flush })
      const text = prefix.toString('utf8')
      const end = text.lastIndexOf('\n')
      if (end !== -1) parts.push(Buffer.from(text.slice(0, end + 1), 'utf8'))
    } catch {
    }
  }
  const text = Buffer.concat(parts).toString('utf8')
  return {
    lines: text.split('\n').filter(line => line.trim() !== ''),
    frames: scan.frames.length,
    torn: scan.tornStart !== undefined,
  }
}

interface SessionEvent {
  readonly type?: unknown
  readonly time?: unknown
  readonly data?: unknown
}

export interface AuditCall {
  readonly index: number
  readonly time: number | undefined
  readonly tool: string
  readonly settled: boolean
  readonly ok: boolean
  readonly url: string | undefined
  readonly title: string | undefined
  readonly targetUrl: string | undefined
  readonly error: string | undefined
}

export interface SessionAudit {
  readonly sessionId: string
  readonly file: string
  readonly cwd: string | undefined
  readonly calls: readonly AuditCall[]
  readonly frames: number
  readonly torn: boolean
  readonly error?: string
}

export interface AuditReport {
  readonly generatedAt: string
  readonly sessions: readonly SessionAudit[]
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    const block = asRecord(part)
    if (block === undefined || block['type'] !== 'text') continue
    const text = asString(block['text'])
    if (text !== undefined) parts.push(text)
  }
  return parts.join('\n')
}

function errorSummary(text: string): string | undefined {
  const first = (text.split('\n')[0] ?? '').replace(/^Error:\s*/u, '').trim()
  if (first === '') return undefined
  return first.length > 200 ? `${first.slice(0, 200)}…` : first
}

export function auditEvents(lines: readonly string[]): readonly AuditCall[] {
  const events: SessionEvent[] = []
  for (const line of lines) {
    try {
      const parsed = asRecord(JSON.parse(line))
      if (parsed !== undefined) events.push(parsed as SessionEvent)
    } catch {
      continue
    }
  }

  const results = new Map<string, Record<string, unknown>>()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const data = asRecord(event.data)
    const message = asRecord(data?.['message'])
    const id = asString(message?.['toolCallId'])
    if (id !== undefined && message !== undefined) results.set(id, message)
  }

  const calls: AuditCall[] = []
  for (const event of events) {
    if (event.type !== 'tool/call') continue
    const data = asRecord(event.data)
    const tool = asString(data?.['name'])
    if (tool === undefined || !tool.startsWith(TOOL_PREFIX)) continue
    const callId = asString(data?.['callId'])
    const argsRaw = asString(data?.['arguments']) ?? ''
    const message = callId === undefined ? undefined : results.get(callId)
    const resultText = message === undefined ? '' : textOf(message['content'])
    const isError = message?.['isError'] === true
    const settled = message !== undefined
    const call: BrowserCall = {
      callId: callId ?? '',
      toolName: tool,
      settled,
      isError,
      argsRaw,
      resultText,
      image: undefined,
    }
    const observed = settled && !isError ? observedPage(call) : undefined
    calls.push({
      index: calls.length,
      time: typeof event.time === 'number' ? event.time : undefined,
      tool,
      settled,
      ok: settled && !isError,
      url: observed?.url,
      title: observed?.title === '' ? undefined : observed?.title,
      targetUrl: parseBrowserUrl(argsRaw),
      error: !settled ? undefined : (isError ? errorSummary(resultText) ?? 'failed (no message text)' : undefined),
    })
  }
  return calls
}

export function auditSessionFile(file: string, sessionId: string, cwd?: string): SessionAudit {
  let buffer: Buffer
  try {
    buffer = readFileSync(file)
  } catch (error) {
    return {
      sessionId,
      file,
      cwd,
      calls: [],
      frames: 0,
      torn: false,
      error: `read failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  try {
    const decoded = decodeSessionLog(buffer)
    return {
      sessionId,
      file,
      cwd,
      calls: auditEvents(decoded.lines),
      frames: decoded.frames,
      torn: decoded.torn,
    }
  } catch (error) {
    return {
      sessionId,
      file,
      cwd,
      calls: [],
      frames: 0,
      torn: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function collectSessionFiles(root: string, only?: ReadonlySet<string>): { sessionId: string; file: string; group: string }[] {
  const found: { sessionId: string; file: string; group: string }[] = []
  if (!existsSync(root)) return found
  for (const group of readdirSync(root)) {
    const groupDir = join(root, group)
    if (!isDirectory(groupDir)) continue
    for (const sessionId of readdirSync(groupDir)) {
      if (only !== undefined && !matchesSessionId(sessionId, only)) continue
      const sessionDir = join(groupDir, sessionId)
      if (!isDirectory(sessionDir)) continue
      const file = newestLogIn(sessionDir)
      if (file === undefined) continue
      found.push({ sessionId, file, group })
    }
  }
  return found
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function newestLogIn(dir: string): string | undefined {
  let best: { name: string; version: number } | undefined
  for (const name of readdirSync(dir)) {
    const match = /^session\.v(\d+)\.jsonl\.zstd$/u.exec(name)
    if (match === null) continue
    const version = Number(match[1])
    if (best === undefined || version > best.version) best = { name, version }
  }
  return best === undefined ? undefined : join(dir, best.name)
}

function matchesSessionId(dirName: string, only: ReadonlySet<string>): boolean {
  const bare = dirName.replace(/^session-/u, '')
  for (const wanted of only) {
    if (wanted === dirName) return true
    if (wanted === bare) return true
    if (bare.startsWith(wanted)) return true
  }
  return false
}

export function readSessionCwd(file: string): string | undefined {
  try {
    const buffer = readFileSync(file)
    const [first] = scanZstdFrames(buffer).frames
    if (first === undefined) return undefined
    const head = zstdDecompressSync(buffer.subarray(first.start, first.end)).toString('utf8')
    const line = head.split('\n')[0]
    if (line === undefined || line.trim() === '') return undefined
    return asString(asRecord(JSON.parse(line))?.['cwd'])
  } catch {
    return undefined
  }
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatTime(time: number | undefined): string {
  if (time === undefined) return UNKNOWN
  const date = new Date(time)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export interface ConfirmedVisit {
  readonly url: string
  readonly title: string | undefined
  readonly sessionId: string
  readonly firstTime: number | undefined
}

export function confirmedVisits(sessions: readonly SessionAudit[]): readonly ConfirmedVisit[] {
  const byUrl = new Map<string, ConfirmedVisit>()
  for (const session of sessions) {
    for (const call of session.calls) {
      if (call.url === undefined) continue
      const existing = byUrl.get(call.url)
      if (existing === undefined) {
        byUrl.set(call.url, {
          url: call.url,
          title: call.title,
          sessionId: session.sessionId,
          firstTime: call.time,
        })
        continue
      }
      const title = existing.title === undefined ? call.title : existing.title
      const earlier = call.time !== undefined
        && (existing.firstTime === undefined || call.time < existing.firstTime)
      const firstTime = earlier ? call.time : existing.firstTime
      const sessionId = earlier ? session.sessionId : existing.sessionId
      if (title !== existing.title || firstTime !== existing.firstTime || sessionId !== existing.sessionId) {
        byUrl.set(call.url, { url: call.url, title, sessionId, firstTime })
      }
    }
  }
  return [...byUrl.values()].sort((a, b) => {
    if (a.firstTime === undefined) return b.firstTime === undefined ? 0 : 1
    if (b.firstTime === undefined) return -1
    return a.firstTime - b.firstTime
  })
}

export function renderAuditHtml(report: AuditReport): string {
  const visits = confirmedVisits(report.sessions)
  const totalCalls = report.sessions.reduce((sum, session) => sum + session.calls.length, 0)
  const failures = report.sessions.reduce(
    (sum, session) => sum + session.calls.filter(call => call.settled && !call.ok).length, 0)
  const unsettled = report.sessions.reduce(
    (sum, session) => sum + session.calls.filter(call => !call.settled).length, 0)
  const badFiles = report.sessions.filter(session => session.error !== undefined)

  const rows: string[] = []
  let serial = 0
  for (const session of report.sessions) {
    const short = session.sessionId.replace(/^session-/u, '')
    for (const call of session.calls) {
      serial += 1
      const status = call.ok ? 'ok' : (call.settled ? 'failed' : 'unsettled')
      const statusLabel = status === 'ok' ? '成功' : (status === 'failed' ? '失败' : '未完成')
      const url = call.url ?? call.targetUrl
      const urlKind = call.url === undefined ? (call.targetUrl === undefined ? 'none' : 'target') : 'confirmed'
      rows.push([
        `<tr data-status="${status}" data-url-kind="${urlKind}">`,
        `<td class="seq">${String(serial)}</td>`,
        `<td class="time">${escapeHtml(formatTime(call.time))}</td>`,
        `<td class="session" title="${escapeHtml(session.sessionId)}">${escapeHtml(short.slice(0, 8))}</td>`,
        `<td class="tool">${escapeHtml(call.tool)}</td>`,
        `<td class="status status-${status}">${statusLabel}</td>`,
        `<td class="url">${url === undefined
          ? '—'
          : `${urlKind === 'target' ? '<span class="hint" title="参数里的目标地址，未确认到达">目标</span>' : ''}${escapeHtml(url)}`}</td>`,
        `<td class="title">${call.title === undefined ? '' : escapeHtml(call.title)}</td>`,
        `<td class="error">${call.error === undefined ? '' : escapeHtml(call.error)}</td>`,
        '</tr>',
      ].join(''))
    }
  }

  const visitRows = visits.map(visit => [
    '<tr>',
    `<td class="url">${escapeHtml(visit.url)}</td>`,
    `<td class="title">${visit.title === undefined ? '' : escapeHtml(visit.title)}</td>`,
    `<td class="session">${escapeHtml(visit.sessionId.replace(/^session-/u, '').slice(0, 8))}</td>`,
    `<td class="time">${escapeHtml(formatTime(visit.firstTime))}</td>`,
    '</tr>',
  ].join(''))

  const badList = badFiles.length === 0
    ? ''
    : `<section class="bad"><h2>读取失败的文件（${String(badFiles.length)}）</h2><ul>${badFiles
      .map(session => `<li><code>${escapeHtml(session.file)}</code> — ${escapeHtml(session.error ?? '')}</li>`)
      .join('')}</ul></section>`

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>网页访问审计 · ${escapeHtml(report.generatedAt)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;padding:24px;font:13px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;background:Canvas;color:CanvasText}
h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:28px 0 8px}
.meta{opacity:.7;margin-bottom:16px}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}
.card{border:1px solid rgba(127,127,127,.35);border-radius:8px;padding:10px 14px;min-width:120px}
.card b{display:block;font-size:20px}
.card span{opacity:.7;font-size:12px}
table{border-collapse:collapse;width:100%;font-size:12px}
th,td{border-bottom:1px solid rgba(127,127,127,.2);padding:5px 8px;text-align:left;vertical-align:top}
th{position:sticky;top:0;background:Canvas;z-index:1}
td.url{word-break:break-all;max-width:520px}
td.title{max-width:320px}
td.error{color:#d04444;max-width:360px;word-break:break-word}
td.seq{opacity:.5;text-align:right}
td.time{white-space:nowrap;opacity:.75}
.status-ok{color:#12805c}.status-failed{color:#d04444}.status-unsettled{color:#b26b00}
.hint{display:inline-block;margin-right:6px;padding:0 5px;border-radius:4px;background:rgba(208,68,68,.15);color:#d04444;font-size:11px}
.tools{display:flex;gap:12px;align-items:center;margin:8px 0}
input[type=search]{padding:5px 8px;border:1px solid rgba(127,127,127,.4);border-radius:6px;background:Canvas;color:CanvasText;min-width:260px}
.bad code{font-size:11px;word-break:break-all}
</style></head><body>
<h1>网页访问审计</h1>
<div class="meta">生成于 ${escapeHtml(report.generatedAt)} · 数据来自会话日志（标签关掉不影响它）</div>
<div class="cards">
<div class="card"><b>${String(report.sessions.length)}</b><span>会话</span></div>
<div class="card"><b>${String(totalCalls)}</b><span>webpage_* 调用</span></div>
<div class="card"><b>${String(visits.length)}</b><span>确认访问过的地址</span></div>
<div class="card"><b>${String(failures)}</b><span>失败调用</span></div>
<div class="card"><b>${String(unsettled)}</b><span>未完成调用</span></div>
</div>
<h2>访问过哪些页面（按 URL 去重，跨会话聚合）</h2>
<table><thead><tr><th>URL</th><th>标题</th><th>会话</th><th>首次访问</th></tr></thead>
<tbody>${visitRows.join('') || '<tr><td colspan="4">没有确认访问记录</td></tr>'}</tbody></table>
<h2>全部调用时间线</h2>
<div class="tools">
<input id="q" type="search" placeholder="过滤 URL / 标题 / 工具 / 错误">
<label><input id="onlyFailed" type="checkbox"> 只看失败</label>
<span id="count" class="meta"></span>
</div>
<table id="rows"><thead><tr><th>#</th><th>时间</th><th>会话</th><th>工具</th><th>状态</th><th>URL</th><th>标题</th><th>错误</th></tr></thead>
<tbody>${rows.join('') || '<tr><td colspan="8">没有 webpage_* 调用</td></tr>'}</tbody></table>
${badList}
<script>
(function(){
  var q = document.getElementById('q');
  var only = document.getElementById('onlyFailed');
  var rows = Array.prototype.slice.call(document.querySelectorAll('#rows tbody tr'));
  var count = document.getElementById('count');
  function apply(){
    var need = (q.value || '').toLowerCase();
    var show = 0;
    rows.forEach(function(row){
      var text = row.textContent.toLowerCase();
      var hit = (need === '' || text.indexOf(need) !== -1) && (!only.checked || row.dataset.status === 'failed');
      row.hidden = !hit;
      if (hit) show++;
    });
    count.textContent = '显示 ' + show + ' / ' + rows.length + ' 条';
  }
  q.addEventListener('input', apply); only.addEventListener('change', apply); apply();
}());
</script>
</body></html>
`
}

function usage(message?: string): never {
  if (message !== undefined) console.error(`audit: ${message}`)
  console.error([
    '用法：pnpm audit:webpage [-- 选项]',
    '  --sessions <dir>   sessions 目录（优先）',
    '  --home <dir>       DSH home；取其下的 sessions',
    '  --session <id>     只审指定会话（可重复或用逗号分隔）',
    '  --out <file>       输出 HTML 路径（默认 ./webpage-audit.html）',
    '目录都没给时依次尝试 $DSH_HOME、$DSH_PORTABLE_TEST_DIR/home。',
  ].join('\n'))
  process.exit(1)
}

function argOf(argv: readonly string[], key: string): string | undefined {
  const at = argv.indexOf(`--${key}`)
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) return undefined
  return value
}

function listOf(argv: readonly string[], key: string): string[] | undefined {
  const values: string[] = []
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] !== `--${key}`) continue
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) continue
    values.push(...value.split(',').map(entry => entry.trim()).filter(entry => entry !== ''))
  }
  return values.length === 0 ? undefined : values
}

export function toJsonReport(report: AuditReport): string {
  return JSON.stringify({
    generatedAt: report.generatedAt,
    sessions: report.sessions.map(session => ({
      sessionId: session.sessionId,
      cwd: session.cwd,
      file: session.file,
      frames: session.frames,
      torn: session.torn,
      ...session.error === undefined ? {} : { error: session.error },
      calls: session.calls,
    })),
    visits: confirmedVisits(report.sessions),
  }, null, 2)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  for (const flag of ['sessions', 'home', 'out', 'session'] as const) {
    if (argv.includes(`--${flag}`) && (flag === 'session' ? listOf(argv, flag) : argOf(argv, flag)) === undefined) {
      usage(`--${flag} 缺少取值`)
    }
  }
  const explicitSessions = argOf(argv, 'sessions')
  const home = argOf(argv, 'home')
  let root: string | undefined
  if (explicitSessions !== undefined) root = resolve(explicitSessions)
  else if (home !== undefined) root = resolve(home, 'sessions')
  else if ((process.env['DSH_HOME'] ?? '') !== '') root = resolve(process.env['DSH_HOME']!, 'sessions')
  else if ((process.env['DSH_PORTABLE_TEST_DIR'] ?? '') !== '') root = resolve(process.env['DSH_PORTABLE_TEST_DIR']!, 'home', 'sessions')
  if (root === undefined) usage('没有会话目录：给 --sessions 或 --home')
  if (!existsSync(root)) usage(`会话目录不存在：${root}`)

  const onlyIds = listOf(argv, 'session')
  const only = onlyIds === undefined ? undefined : new Set(onlyIds)
  const targets = collectSessionFiles(root, only)
  if (targets.length === 0) usage(`没有找到会话文件：${root}`)

  const sessions = targets.map(target => auditSessionFile(target.file, target.sessionId, readSessionCwd(target.file)))
  const report: AuditReport = { generatedAt: formatTime(Date.now()), sessions }

  const out = resolve(argOf(argv, 'out') ?? 'webpage-audit.html')
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, renderAuditHtml(report), 'utf8')
  const jsonPath = out.replace(/\.html?$/u, '') + '.json'
  writeFileSync(jsonPath, toJsonReport(report), 'utf8')

  const visits = confirmedVisits(sessions)
  const totalCalls = sessions.reduce((sum, session) => sum + session.calls.length, 0)
  const failures = sessions.reduce(
    (sum, session) => sum + session.calls.filter(call => call.settled && !call.ok).length, 0)
  const unsettled = sessions.reduce(
    (sum, session) => sum + session.calls.filter(call => !call.settled).length, 0)
  console.log(`读取 ${String(sessions.length)} 个会话 / ${String(totalCalls)} 次 webpage_* 调用`)
  console.log(`确认访问 ${String(visits.length)} 个地址；失败 ${String(failures)} 次；未完成 ${String(unsettled)} 次`)
  for (const session of sessions.filter(entry => entry.error !== undefined)) {
    console.error(`跳过（读不了）：${session.file} — ${session.error ?? ''}`)
  }
  for (const session of sessions.filter(entry => entry.torn)) {
    console.error(`注意：${session.file} 末帧被写断，已按完整帧 + 可恢复前缀审计`)
  }
  console.log(`HTML: ${out}`)
  console.log(`JSON: ${jsonPath}`)
}

if (process.argv[1] !== undefined && /webpage-audit\.(ts|js|mjs)$/u.test(process.argv[1])) {
  await main()
}
