import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { noteLoaded } from '../debug.ts'
import { pushGatewayHeartbeat, pushGatewayWindowState } from '../browser-electron/gateway-channel.ts'
import { resolveInstanceIdentity } from './discovery.ts'
import type { GatewayResultReader } from './record-store.ts'
import { GatewayServer } from './server.ts'

function pluginVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function parseIdle(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

export function startGatewayFromPlugin(
  ctx: Context,
  definitions: ReadonlyMap<string, ToolDefinition>,
  resultReader?: GatewayResultReader,
): () => void {
  if (process.env['DSH_WEBOPS_GATEWAY'] !== '1') return () => undefined
  if (process.env['DSH_BROWSER_PROVIDER'] !== 'electron') {
    noteLoaded('webops-gateway', '已设置 DSH_WEBOPS_GATEWAY=1，但当前不是 Electron 网页提供方，未监听')
    return () => undefined
  }
  let disposed = false
  let server: GatewayServer | undefined
  try {
    const identity = resolveInstanceIdentity()
    const mcpIdleMs = parseIdle(process.env['DSH_WEBOPS_MCP_IDLE_MS'])
    const cliIdleMs = parseIdle(process.env['DSH_WEBOPS_CLI_IDLE_MS'])
    server = new GatewayServer({
      identity,
      pluginVersion: pluginVersion(),
      provider: 'electron',
      definitions,
      browser: ctx.browser,
      ...(mcpIdleMs === undefined ? {} : { mcpIdleMs }),
      ...(cliIdleMs === undefined ? {} : { cliIdleMs }),
      ...(resultReader === undefined ? {} : { resultReader }),
      onState: view => { pushGatewayWindowState(view) },
      onHeartbeat: () => pushGatewayHeartbeat(),
      log: line => { noteLoaded('webops-gateway', line) },
    })
  } catch (error) {
    // 启动失败只给诊断，内部浏览器继续可用。
    noteLoaded('webops-gateway', `启动失败：${error instanceof Error ? error.message : String(error)}`)
    return () => undefined
  }
  void server.start().catch((error: unknown) => {
    noteLoaded('webops-gateway', `启动失败：${error instanceof Error ? error.message : String(error)}`)
  })
  return () => {
    if (disposed) return
    disposed = true
    void server?.dispose().catch(() => undefined)
  }
}
