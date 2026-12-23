import { createHash } from 'node:crypto'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  GATEWAY_GUIDANCE,
  GATEWAY_UNTRUSTED_NOTICE,
  SENSITIVE_EXTERNAL_TOOLS,
  type GatewayCatalogView,
  type GatewayToolDescriptor,
} from './types.ts'

export interface SharedToolCatalog {
  readonly definitions: ReadonlyMap<string, ToolDefinition>
  readonly disabled: ReadonlySet<string>
  readonly schemaHash: string
}

const BUILTIN_EXTERNAL = new Set([
  'webpage_navigate',
  'webpage_snapshot',
  'webpage_interact',
  'webpage_execute',
  'webpage_tabs',
  'webpage_debug',
  'webpage_file',
])

const SENSITIVE = new Set<string>(SENSITIVE_EXTERNAL_TOOLS)

export function allowedExternalAuthorization(env: NodeJS.ProcessEnv = process.env): Set<string> {
  // 默认全部开放；需要收紧时显式设置 DSH_WEBOPS_EXTERNAL_ALLOW（空字符串表示全部关闭）。
  const raw = env['DSH_WEBOPS_EXTERNAL_ALLOW'] ?? 'all'
  const set = new Set<string>()
  for (const part of raw.split(',')) {
    const name = part.trim()
    if (name.length > 0) set.add(name)
  }
  return set
}

export function isExternallyAllowed(
  name: string,
  definitions: ReadonlyMap<string, ToolDefinition>,
  allow: ReadonlySet<string> = allowedExternalAuthorization(),
): boolean {
  if (!definitions.has(name)) return false
  if (name === 'webpage_tools') return false
  if (SENSITIVE.has(name)) {
    const capability = name.startsWith('webpage_') ? name.slice('webpage_'.length) : name
    return allow.has(name) || allow.has(capability) || allow.has('all')
  }
  if (BUILTIN_EXTERNAL.has(name)) return true
  // 未列入内置集合的工具也随默认 all 授权开放；显式收紧时按白名单过滤。
  return allow.has(name) || allow.has('all')
}

export function toolDescriptor(name: string, definition: ToolDefinition): GatewayToolDescriptor {
  return {
    name,
    description: definition.description,
    parameters: definition.parameters,
    ...(SENSITIVE.has(name) ? { safety: '高敏能力（文件/下载/脚本），可用 DSH_WEBOPS_EXTERNAL_ALLOW 收紧。' } : {}),
  }
}

export function buildCatalogView(
  definitions: ReadonlyMap<string, ToolDefinition>,
  allow: ReadonlySet<string> = allowedExternalAuthorization(),
): GatewayCatalogView {
  const tools: GatewayToolDescriptor[] = []
  const warnings: string[] = []
  const priority = (name: string): number => name === 'webpage_execute' ? 0 : name === 'webpage_navigate' ? 1 : 2
  for (const [name, definition] of [...definitions.entries()].sort(([a], [b]) => priority(a) - priority(b) || a.localeCompare(b))) {
    if (name === 'webpage_tools') continue
    // 外部 MCP 静态暴露完整 webpage_* 业务工具族；敏感工具不再从目录隐藏，调用时再走静态白名单或原位审批。
    if (name.startsWith('webpage_') || isExternallyAllowed(name, definitions, allow)) {
      tools.push(toolDescriptor(name, definition))
    }
    if (SENSITIVE.has(name) && !isExternallyAllowed(name, definitions, allow)) {
      warnings.push(`${name} 未获得外部静态授权，调用时需要宿主审批或会被拒绝。`)
    }
  }
  return {
    schemaHash: schemaHashOf(tools, GATEWAY_GUIDANCE, GATEWAY_UNTRUSTED_NOTICE),
    warnings,
    tools,
    guidance: GATEWAY_GUIDANCE,
    untrustedNotice: GATEWAY_UNTRUSTED_NOTICE,
  }
}

export function schemaHashOf(
  tools: readonly GatewayToolDescriptor[],
  guidance = GATEWAY_GUIDANCE,
  untrustedNotice = GATEWAY_UNTRUSTED_NOTICE,
): string {
  const stable = JSON.stringify({ tools, guidance, untrustedNotice })
  return createHash('sha256').update(stable, 'utf8').digest('hex')
}

export function catalogDigestOf(view: GatewayCatalogView): string {
  return createHash('sha256')
    .update(JSON.stringify({ schemaHash: view.schemaHash, names: view.tools.map(tool => tool.name) }), 'utf8')
    .digest('hex')
}

export interface CatalogCache {
  get(): GatewayCatalogView
  digest(): string
}

/** 仅在授权白名单或工具定义快照变化时重建目录与 SHA-256，消除热路径重复序列化。 */
export function createCatalogCache(definitions: ReadonlyMap<string, ToolDefinition>): CatalogCache {
  let cachedAllow: string | undefined
  let cachedEntries: [string, string, unknown, unknown][] | undefined
  let cachedView: GatewayCatalogView | undefined
  let cachedDigest: string | undefined

  const matches = (allowRaw: string): boolean => {
    if (cachedView === undefined || cachedAllow !== allowRaw || cachedEntries === undefined) return false
    if (definitions.size !== cachedEntries.length) return false
    let i = 0
    for (const [name, def] of definitions) {
      const prev = cachedEntries[i++]
      if (prev === undefined || prev[0] !== name || prev[1] !== def.description || prev[2] !== def.parameters || prev[3] !== def.execute) {
        return false
      }
    }
    return true
  }

  const get = (): GatewayCatalogView => {
    const allowRaw = process.env['DSH_WEBOPS_EXTERNAL_ALLOW'] ?? 'all'
    if (matches(allowRaw)) return cachedView!
    const view = buildCatalogView(definitions, allowedExternalAuthorization())
    cachedAllow = allowRaw
    cachedEntries = [...definitions.entries()].map(([name, def]) => [name, def.description, def.parameters, def.execute])
    cachedView = view
    cachedDigest = catalogDigestOf(view)
    return view
  }

  return {
    get,
    digest: () => {
      get()
      return cachedDigest!
    },
  }
}
