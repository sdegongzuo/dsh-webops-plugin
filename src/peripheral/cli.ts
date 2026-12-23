import { randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { GatewayClient, GatewayClientError, listInstances, resolveInstanceId } from '../gateway/client.ts'
import { formatGatewayHintBlock } from '../gateway/hint-engine.ts'
import {
  ensureCliSession,
  loadStoredSession,
  releaseCliSession,
  removeStoredSession,
  updateStoredLastTabAsync,
  validateAlias,
} from '../gateway/session-store.ts'
import { STATIC_CATALOG } from '../gateway/static-catalog.ts'
import { GATEWAY_GUIDANCE, GATEWAY_UNTRUSTED_NOTICE, type GatewayInvokeResponse } from '../gateway/types.ts'
import type { GatewayTaskHandle } from '../gateway/types.ts'

const VALUE_FLAGS = new Set([
  'instance', 'session', 'source', 'screenshot', 'view', 'section', 'max-lines', 'ref',
  'region-ref', 'action', 'scope', 'handoff-code', 'tab', 'args', 'code', 'file', 'result-id', 'offset',
  'mode', 'export-as', 'max-ops', 'timeout-ms', 'lod', 'query', 'limit', 'intent',
  'artifact-id', 'status', 'tool', 'session-short',
  'since', 'wait', 'timeout',
])
const BOOLEAN_FLAGS = new Set([
  'json', 'help', 'version', 'new-tab', 'observe', 'full-page', 'full', 'incremental',
  'geometry', 'region-viewport', 'region-tail',
])

interface Parsed {
  readonly flags: Map<string, string | true>
  readonly positionals: string[]
}

function parseArgs(argv: readonly string[]): Parsed {
  const flags = new Map<string, string | true>()
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token === '-h') {
      flags.set('help', true)
      continue
    }
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const body = token.slice(2)
      const eq = body.indexOf('=')
      const name = eq === -1 ? body : body.slice(0, eq)
      if (BOOLEAN_FLAGS.has(name)) {
        flags.set(name, true)
        continue
      }
      if (VALUE_FLAGS.has(name)) {
        if (eq !== -1) {
          flags.set(name, body.slice(eq + 1))
        } else {
          const value = argv[i + 1]
          if (value === undefined) throw new Error(`参数 --${name} 缺少值`)
          flags.set(name, value)
          i += 1
        }
        continue
      }
      throw new Error(`未知参数：--${name}`)
    }
    positionals.push(token)
  }
  return { flags, positionals }
}

function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

function flagString(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name)
  return typeof value === 'string' ? value : undefined
}

function flagBool(parsed: Parsed, name: string): boolean {
  return parsed.flags.get(name) === true
}

function parseIntFlag(parsed: Parsed, name: string, min: number): { ok: true; value?: number } | { ok: false; error: string } {
  const raw = flagString(parsed, name)
  if (raw === undefined) return { ok: true }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min) {
    return { ok: false, error: `--${name} 必须是 >= ${String(min)} 的整数` }
  }
  return { ok: true, value }
}

function printHelp(out: (line: string) => void): void {
  out('webops — 操作选定 DSH 桌面实例中的 Electron 网页（经本机回环网关）')
  out('')
  out('用法：webops --instance <实例> [--session <别名>] [选项] <命令> [参数]')
  out('')
  out('全局：')
  out('  --instance <id>    目标实例（也可用 WEBOPS_INSTANCE；不会自动选择或跨实例回退）')
  out('  --session <别名>   CLI 本地会话别名（也可用 WEBOPS_SESSION_ID；会话类命令必填）')
  out('  --source <名称>    新建会话时展示的来源名（默认 CLI）')
  out('  --screenshot <path|image|both> 截图输出策略（默认 path，仅返回文件路径）')
  out('  --json             输出完整 JSON 回执')
  out('')
  out('命令：')
  out('  health             查看实例、代次、协议与插件版本')
  out('  tools              查看宿主启用且允许外部调用的工具目录')
  out('  open <url> [--new-tab] [--observe] [--view outline|content] [--intent 意图]')
  out('  snapshot [--view content] [--section 标题] [--max-lines N] [--full] [--incremental] [--geometry]')
  out('  screenshot [--ref <ref>] [--full-page]')
  out('  execute [<code>|-] [--file 路径] [--mode page|script] [--timeout-ms N] [--max-ops N] [--result-id id] [--offset N] [--export-as fmt] [--intent 意图]')
  out('  tabs [--action list|claim|release|handoff|activate|close|records] [--scope held|available] [--tab id] [--lod 0|1|2] [--query 词] [--limit N] [--result-id id] [--offset N] [--artifact-id id]')
  out('  events [--since <cursor>] [--wait <name>] [--timeout <ms>]')
  out('  call <工具名> [JSON|-] [--args JSON|--file 路径] [--tab id]')
  out(`                     省略 session_id 时默认沿用本会话最近标签（${SELF_SCOPED_SESSION_TOOLS.join('/')} 除外）`)
  out('  release            释放当前 CLI 会话持有的标签')
  out('')
  out('编排范式（优先文件/结构化输出，避免 here-string 与二次回读）：')
  out('  脚本文件：   webops --instance <id> --session <s> execute --file task.js --mode script --timeout-ms 60000')
  out('  结构化过滤：webops --instance <id> --session <s> call <工具> --file args.json --json | ConvertFrom-Json')
  out('  本地过滤：   webops ... open <url> --view content --json | Select-String "关键词"')
  out('  短脚本 stdin 仅作备选：用单引号 here-string 或文件重定向传给 execute - --mode script')
  out('')
  out(GATEWAY_GUIDANCE)
  out(GATEWAY_UNTRUSTED_NOTICE)
  out('')
  out('可用业务工具（宿主可能按配置/授权过滤）：')
  for (const tool of STATIC_CATALOG.tools) {
    out(`  ${tool.name}${tool.safety ? '（高敏，按策略授权）' : ''} — ${tool.description.split('\n')[0]}`)
  }
}

function formatArtifact(artifact: GatewayInvokeResponse['artifacts'] extends readonly (infer T)[] | undefined ? T : never, policy: string, out: (line: string) => void): void {
  if (artifact === undefined) return
  out(`artifact: ${artifact.path} (${artifact.mime}, ${String(artifact.bytes)} bytes)`)
  if (policy !== 'path') {
    try {
      const data = readFileSync(artifact.path)
      out(`image_base64: ${data.toString('base64')}`)
    } catch (error) {
      out(`artifact 读取失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function printInvokeResponse(response: GatewayInvokeResponse, policy: string, json: boolean, out: (line: string) => void, err: (line: string) => void): number {
  if (json) {
    out(JSON.stringify(response, null, 2))
    return response.ok ? 0 : 1
  }
  const texts = (response.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text!)
  if (response.ok) {
    for (const text of texts) out(text)
    const saved = (response.artifacts ?? []).find(artifact => artifact.mime.startsWith('image/'))
    if (saved !== undefined) formatArtifact(saved, policy, out)
    const hintBlock = formatGatewayHintBlock(response.hints ?? [])
    if (hintBlock !== undefined) out(hintBlock)
    return 0
  }
  if (texts.length > 0) {
    for (const text of texts) err(text)
  } else {
    err(`错误 [${response.error?.code ?? 'UNKNOWN'}]: ${response.error?.message ?? '调用失败'}`)
  }
  const recovery = response.error?.recovery
  const recoveryAlreadyShown = recovery !== undefined && texts.some(text => text.trimEnd().endsWith(`Recovery: ${recovery.trim()}`))
  if (recovery !== undefined && !recoveryAlreadyShown) err(`恢复建议：${recovery}`)
  if (response.dispatchState === 'unknown') err('派发状态：unknown — 结果未知，请先查看页面，不要自动重放。')
  else err(`派发状态：${response.dispatchState}`)
  const hintBlock = formatGatewayHintBlock(response.hints ?? [])
  if (hintBlock !== undefined) err(hintBlock)
  return 1
}
function isTaskHandle(value: GatewayInvokeResponse | GatewayTaskHandle): value is GatewayTaskHandle {
  return 'taskId' in value && !('ok' in value)
}

const MUTATING_OR_ANY_TOOL_HELP = '未知工具：使用 webops tools 查看当前实例允许的目录。'

// 这两个工具的 session_id 省略时有独立语义：navigate 表示新开标签，tabs 表示操作本会话持有的全部标签。
const SELF_SCOPED_SESSION_TOOLS = ['webpage_navigate', 'webpage_tabs'] as const
const SELF_SCOPED_SESSION_TOOL_NAMES = new Set<string>(SELF_SCOPED_SESSION_TOOLS)

function catalogParameters(tool: string): { readonly properties?: Record<string, unknown>; readonly required?: readonly unknown[] } | undefined {
  return STATIC_CATALOG.tools.find(item => item.name === tool)?.parameters as
    | { readonly properties?: Record<string, unknown>; readonly required?: readonly unknown[] }
    | undefined
}

function toolParameterNames(tool: string): readonly string[] {
  const parameters = catalogParameters(tool)
  return parameters?.properties === undefined ? [] : Object.keys(parameters.properties)
}

function toolRequiresSessionId(tool: string): boolean {
  const parameters = catalogParameters(tool)
  return Array.isArray(parameters?.required) && parameters.required.includes('session_id')
}

function toolDefaultsSessionId(tool: string): boolean {
  return !SELF_SCOPED_SESSION_TOOL_NAMES.has(tool) && toolParameterNames(tool).includes('session_id')
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed: Parsed
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  if (flagBool(parsed, 'help') || parsed.positionals.length === 0) {
    printHelp(line => process.stdout.write(`${line}\n`))
    return parsed.positionals.length === 0 && !flagBool(parsed, 'help') ? 1 : 0
  }
  const command = parsed.positionals[0]!
  const args = parsed.positionals.slice(1)
  const json = flagBool(parsed, 'json')
  const env = process.env
  const out = (line: string): void => { process.stdout.write(`${line}\n`) }
  const err = (line: string): void => { process.stderr.write(`${line}\n`) }
  const screenshotPolicy = flagString(parsed, 'screenshot') ?? 'path'
  if (screenshotPolicy !== 'path' && screenshotPolicy !== 'image' && screenshotPolicy !== 'both') {
    err('--screenshot 只接受 path、image 或 both')
    return 1
  }
  const controller = new AbortController()
  let interrupted = false
  const onSignal = (): void => {
    interrupted = true
    controller.abort()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    const instanceId = resolveInstanceId(flagString(parsed, 'instance'), env)
    const client = await GatewayClient.connect({ instance: instanceId, env, signal: controller.signal })
    if (command === 'health') {
      const health = await client.health(controller.signal)
      if (json) out(JSON.stringify(health, null, 2))
      else out(`实例 ${health.instanceId} 运行中 · 代次 ${health.bootId.slice(0, 8)} · 协议 v${String(health.protocolVersion)} · 插件 ${health.pluginVersion} · 提供方 ${health.provider}`)
      return 0
    }
    if (command === 'tools') {
      const catalog = await client.tools(controller.signal)
      if (json) out(JSON.stringify(catalog, null, 2))
      else {
        out(`工具目录（${String(catalog.tools.length)} 项，摘要 ${catalog.schemaHash.slice(0, 12)}）：`)
        const warned = new Set(catalog.warnings.map(line => line.split(/\s+/u)[0]))
        for (const tool of catalog.tools) {
          const label = tool.safety ? (warned.has(tool.name) ? '（未静态授权）' : '（高敏·已放行）') : ''
          out(`  ${tool.name}${label} — ${tool.description.split('\n')[0]}`)
        }
        for (const warning of catalog.warnings) out(`提示：${warning}`)
        out(catalog.guidance)
        out(catalog.untrustedNotice)
      }
      return 0
    }
    if (command === 'release') {
      const alias = flagString(parsed, 'session') ?? env['WEBOPS_SESSION_ID']
      if (alias === undefined || alias.trim() === '') {
        err('缺少会话别名：请用 --session <别名> 或设置 WEBOPS_SESSION_ID。')
        return 1
      }
      validateAlias(alias)
      const result = await releaseCliSession(client, alias, env, controller.signal)
      if (json) out(JSON.stringify(result.body, null, 2))
      else {
        const state = String(result.body['state'] ?? 'released')
        out(`会话 ${alias}：${state === 'released' ? '已释放' : state === 'pending' ? '待释放' : '处理中'}`)
        for (const key of ['released', 'pending', 'failed'] as const) {
          const items = result.body[key]
          if (Array.isArray(items) && items.length > 0) out(`${key}: ${JSON.stringify(items)}`)
        }
      }
      return 0
    }
    if (command === 'call' && args[0] === undefined) {
      err('用法：webops --instance <id> --session <别名> call <工具名> [JSON 参数]')
      return 1
    }
    // 会话类命令
    const alias = flagString(parsed, 'session') ?? env['WEBOPS_SESSION_ID']
    if (alias === undefined || alias.trim() === '') {
      err('缺少会话别名：请用 --session <别名> 或设置 WEBOPS_SESSION_ID（不建议多个终端共用隐式身份）。')
      return 1
    }
    validateAlias(alias)
    const source = flagString(parsed, 'source') ?? 'CLI'
    const stored = await ensureCliSession(client, alias, source, env, controller.signal)
    const instance = client.discovered.instanceId
    const lastTab = loadStoredSession(instance, alias, env)?.lastTab

    const callTool = async (tool: string, toolArgs: Record<string, unknown>, updateTab = false): Promise<number> => {
      // 长任务执行期间也要续期，避免会话在调用尚未返回时被宿主按空闲回收。
      const heartbeatInterval = Math.max(250, Math.min(15000, stored.heartbeatIntervalMs ?? 5000))
      const heartbeatTimer = setInterval(() => {
        void client.heartbeat(stored.token).catch(() => undefined)
      }, heartbeatInterval)
      heartbeatTimer.unref?.()
      try {
        const response = await client.invoke({
          token: stored.token,
          requestId: randomBytes(12).toString('hex'),
          tool,
          args: toolArgs,
          screenshotPolicy,
          signal: controller.signal,
        })
        if (isTaskHandle(response)) {
          if (json) out(JSON.stringify(response, null, 2))
          else out(`后台任务 ${response.taskId}：${response.tool}（${response.status}）`)
          return 0
        }
        if (updateTab && response.ok && response.data !== null && typeof response.data === 'object') {
          const sessionId = (response.data as Record<string, unknown>)['session_id']
          if (typeof sessionId === 'string' && sessionId.length > 0) await updateStoredLastTabAsync(instance, alias, sessionId, env)
        }
        return printInvokeResponse(response, screenshotPolicy, json, out, err)
      } finally {
        clearInterval(heartbeatTimer)
      }
    }

    if (command === 'events') {
        const sinceRaw = flagString(parsed, 'since')
        let sinceValue: number | undefined
        if (sinceRaw !== undefined) {
          const parsedSince = Number(sinceRaw)
          if (!Number.isInteger(parsedSince) || parsedSince < 0) {
            err('--since 必须是非负整数游标')
            return 1
          }
          sinceValue = parsedSince
        }
        const waitName = flagString(parsed, 'wait')
        const timeoutRaw = flagString(parsed, 'timeout')
        let timeoutMs = 30000
        if (timeoutRaw !== undefined) {
          const parsedTimeout = Number(timeoutRaw)
          if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
            err('--timeout 必须是正数毫秒')
            return 1
          }
          timeoutMs = Math.floor(parsedTimeout)
        }
        const eventAbort = new AbortController()
        const onMainAbort = (): void => { eventAbort.abort() }
        controller.signal.addEventListener('abort', onMainAbort, { once: true })
        let timedOut = false
        let matched = false
        let streamEnded = false
        const timer = setTimeout(() => {
          timedOut = true
          eventAbort.abort()
        }, timeoutMs)
        timer.unref?.()
        const heartbeatInterval = Math.max(250, Math.min(15000, stored.heartbeatIntervalMs ?? 5000))
        const heartbeatTimer = setInterval(() => {
          void client.heartbeat(stored.token).catch(() => undefined)
        }, heartbeatInterval)
        heartbeatTimer.unref?.()
        try {
          await client.streamEvents({
            token: stored.token,
            ...(sinceValue === undefined ? {} : { since: sinceValue }),
            ...(waitName === undefined ? {} : { names: [waitName] }),
            signal: eventAbort.signal,
            onEvent: (event) => {
              out(JSON.stringify(event))
              if (waitName !== undefined) {
                matched = true
                eventAbort.abort()
              }
            },
          })
          streamEnded = true
        } finally {
          controller.signal.removeEventListener('abort', onMainAbort)
          clearTimeout(timer)
          clearInterval(heartbeatTimer)
        }
        if (waitName !== undefined && !matched) {
          err(timedOut
            ? `等待事件 ${waitName} 超时（${String(timeoutMs)}ms）`
            : `事件流已结束，未收到事件 ${waitName}`)
          return 1
        }
        if (waitName === undefined && !timedOut && streamEnded && !interrupted) return 0
        return interrupted ? 130 : 0
    }
    if (command === 'open') {
      const url = args[0]
      if (url === undefined) {
        err('用法：webops --instance <id> --session <别名> open <url> [--new-tab]')
        return 1
      }
      const toolArgs: Record<string, unknown> = { url }
      if (flagBool(parsed, 'new-tab')) toolArgs['new_tab'] = true
      if (flagBool(parsed, 'observe')) toolArgs['observe'] = true
      const view = flagString(parsed, 'view')
      if (view !== undefined) toolArgs['view'] = view
      const intent = flagString(parsed, 'intent')
      if (intent !== undefined) toolArgs['intent'] = intent
      return await callTool('webpage_navigate', toolArgs, true)
    }
    if (command === 'snapshot') {
      const sessionId = flagString(parsed, 'tab') ?? lastTab
      if (sessionId === undefined) {
        err('当前会话还没有标签；请先 open 或通过 --tab 指定标签 session_id。')
        return 1
      }
      const toolArgs: Record<string, unknown> = { session_id: sessionId }
      const view = flagString(parsed, 'view')
      if (view !== undefined) toolArgs['view'] = view
      const section = flagString(parsed, 'section')
      if (section !== undefined) toolArgs['section'] = section
      const maxLines = parseIntFlag(parsed, 'max-lines', 1)
      if (!maxLines.ok) { err(maxLines.error); return 1 }
      if (maxLines.value !== undefined) toolArgs['max_lines'] = maxLines.value
      for (const name of ['full', 'incremental', 'geometry', 'region-viewport', 'region-tail'] as const) {
        if (flagBool(parsed, name)) toolArgs[name.replace(/-/g, '_')] = true
      }
      const regionRef = flagString(parsed, 'region-ref')
      if (regionRef !== undefined) toolArgs['region_ref'] = regionRef
      const intent = flagString(parsed, 'intent')
      if (intent !== undefined) toolArgs['intent'] = intent
      return await callTool('webpage_snapshot', toolArgs)
    }
    if (command === 'screenshot') {
      const sessionId = flagString(parsed, 'tab') ?? lastTab
      if (sessionId === undefined) {
        err('当前会话还没有标签；请先 open 或通过 --tab 指定标签 session_id。')
        return 1
      }
      const toolArgs: Record<string, unknown> = { session_id: sessionId }
      const ref = flagString(parsed, 'ref')
      if (ref !== undefined) toolArgs['ref'] = ref
      if (flagBool(parsed, 'full-page')) toolArgs['full_page'] = true
      const intent = flagString(parsed, 'intent')
      if (intent !== undefined) toolArgs['intent'] = intent
      return await callTool('webpage_screenshot', toolArgs)
    }
    if (command === 'execute') {
      const sessionId = flagString(parsed, 'tab') ?? lastTab
      const file = flagString(parsed, 'file')
      const inlineCode = flagString(parsed, 'code') ?? args[0]
      if (file !== undefined && inlineCode !== undefined) {
        err('--file 与 --code/位置参数互斥，请只传其一。')
        return 1
      }
      let code: string | undefined
      if (file !== undefined) code = stripBom(readFileSync(file, 'utf8'))
      else if (inlineCode === '-') code = stripBom(readFileSync(0, 'utf8'))
      else code = inlineCode
      const resultId = flagString(parsed, 'result-id')
      if (sessionId === undefined) {
        err('当前会话还没有标签；请先 open 或通过 --tab 指定标签 session_id。')
        return 1
      }
      if (code === undefined && resultId === undefined) {
        err('用法：webops ... execute [<code>|-] [--file 路径] [--mode page|script]（或配合 --result-id --offset 续读）')
        return 1
      }
      const toolArgs: Record<string, unknown> = {
        session_id: sessionId,
        ...(code === undefined ? {} : { code }),
      }
      for (const name of ['mode', 'result-id', 'export-as', 'intent'] as const) {
        const value = flagString(parsed, name)
        if (value !== undefined) toolArgs[name.replace(/-/g, '_')] = value
      }
      const offset = parseIntFlag(parsed, 'offset', 0)
      if (!offset.ok) { err(offset.error); return 1 }
      if (offset.value !== undefined) toolArgs['offset'] = offset.value
      const maxOps = parseIntFlag(parsed, 'max-ops', 1)
      if (!maxOps.ok) { err(maxOps.error); return 1 }
      if (maxOps.value !== undefined) toolArgs['max_ops'] = maxOps.value
      const timeoutMs = parseIntFlag(parsed, 'timeout-ms', 1)
      if (!timeoutMs.ok) { err(timeoutMs.error); return 1 }
      if (timeoutMs.value !== undefined) toolArgs['timeout_ms'] = timeoutMs.value
      return await callTool('webpage_execute', toolArgs)
    }
    if (command === 'tabs') {
      const action = flagString(parsed, 'action') ?? 'list'
      const toolArgs: Record<string, unknown> = { action }
      const scope = flagString(parsed, 'scope')
      if (scope !== undefined) toolArgs['scope'] = scope
      const tab = flagString(parsed, 'tab')
      if (tab !== undefined) {
        if (action === 'records') toolArgs['tab'] = tab
        else toolArgs['session_id'] = tab
      }
      const handoffCode = flagString(parsed, 'handoff-code')
      if (handoffCode !== undefined) toolArgs['handoff_code'] = handoffCode
      const query = flagString(parsed, 'query')
      if (query !== undefined) toolArgs['query'] = query
      const intent = flagString(parsed, 'intent')
      if (intent !== undefined) toolArgs['intent'] = intent
      const lod = parseIntFlag(parsed, 'lod', 0)
      if (!lod.ok) { err(lod.error); return 1 }
      if (lod.value !== undefined) toolArgs['lod'] = lod.value
      const limit = parseIntFlag(parsed, 'limit', 1)
      if (!limit.ok) { err(limit.error); return 1 }
      if (limit.value !== undefined) toolArgs['limit'] = limit.value
      if (action === 'records') {
        for (const [flag, key] of [
          ['result-id', 'result_id'],
          ['artifact-id', 'artifact_id'],
          ['status', 'status'],
          ['tool', 'tool'],
          ['session-short', 'session_short'],
        ] as const) {
          const value = flagString(parsed, flag)
          if (value !== undefined) toolArgs[key] = value
        }
        const offset = parseIntFlag(parsed, 'offset', 0)
        if (!offset.ok) { err(offset.error); return 1 }
        if (offset.value !== undefined) toolArgs['offset'] = offset.value
        const since = parseIntFlag(parsed, 'since', 0)
        if (!since.ok) { err(since.error); return 1 }
        if (since.value !== undefined) toolArgs['since'] = since.value
      }
      return await callTool('webpage_tabs', toolArgs)
    }
    if (command === 'call') {
      const tool = args[0]
      if (tool === undefined) {
        err('用法：webops ... call <工具名> [JSON|-] [--args JSON|--file 路径]')
        return 1
      }
      const file = flagString(parsed, 'file')
      const inlineArgs = flagString(parsed, 'args') ?? args[1]
      if (file !== undefined && inlineArgs !== undefined) {
        err('--file 与 --args/位置参数互斥，请只传其一。')
        return 1
      }
      let rawArgs: string | undefined
      if (file !== undefined) rawArgs = stripBom(readFileSync(file, 'utf8'))
      else if (inlineArgs === '-') rawArgs = stripBom(readFileSync(0, 'utf8'))
      else rawArgs = inlineArgs
      let toolArgs: Record<string, unknown> = {}
      if (rawArgs !== undefined) {
        try {
          const parsedArgs: unknown = JSON.parse(rawArgs)
          if (parsedArgs === null || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
            err('工具参数必须是 JSON 对象')
            return 1
          }
          toolArgs = parsedArgs as Record<string, unknown>
        } catch {
          err('工具参数不是合法 JSON')
          return 1
        }
      }
      if (toolArgs['session_id'] === undefined
        && toolDefaultsSessionId(tool)) {
        const sessionId = flagString(parsed, 'tab') ?? lastTab
        if (sessionId !== undefined) toolArgs = { ...toolArgs, session_id: sessionId }
      }
      if (toolRequiresSessionId(tool) && typeof toolArgs['session_id'] !== 'string') {
        err(`工具 ${tool} 需要 session_id：请先在当前会话 open 打开标签，或在参数 / --tab 中显式传入。`)
        return 1
      }
      return await callTool(tool, toolArgs, tool === 'webpage_navigate')
    }
    err(`未知命令：${command}\n${MUTATING_OR_ANY_TOOL_HELP}`)
    return 1
  } catch (error) {
    if (interrupted) {
      err('已中断：请求已取消，结果可能未知，请先查看页面和调用记录，不要自动重放。')
      return 130
    }
    if (error instanceof GatewayClientError) {
      err(`错误 [${error.code}]: ${error.message}`)
      if (error.recovery !== undefined && !error.message.trimEnd().endsWith(`Recovery: ${error.recovery.trim()}`)) err(`恢复建议：${error.recovery}`)
      return 1
    }
    err(`错误：${error instanceof Error ? error.message : String(error)}`)
    return 1
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

// 供独立运行入口判断。
export { listInstances, loadStoredSession, removeStoredSession, STATIC_CATALOG }
