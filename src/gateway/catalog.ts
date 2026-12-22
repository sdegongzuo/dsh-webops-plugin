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
  'webpage_screenshot',
  'webpage_tabs',
  'webpage_mouse',
  'webpage_touch',
  'webpage_input',
  'webpage_wait',
  'webpage_find',
  'webpage_element',
  'webpage_dialog',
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
    ...(SENSITIVE.has(name) ? { safety: '该能力会读取本机文件、下载或执行页面脚本，默认对外部开放；可用 DSH_WEBOPS_EXTERNAL_ALLOW 收紧授权。' } : {}),
  }
}

export function buildCatalogView(
  definitions: ReadonlyMap<string, ToolDefinition>,
  allow: ReadonlySet<string> = allowedExternalAuthorization(),
): GatewayCatalogView {
  const tools: GatewayToolDescriptor[] = []
  const warnings: string[] = []
  for (const [name, definition] of [...definitions.entries()].sort(([a], [b]) => a.localeCompare(b))) {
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
