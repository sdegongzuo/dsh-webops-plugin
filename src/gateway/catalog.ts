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
  const raw = env['DSH_WEBOPS_EXTERNAL_ALLOW'] ?? ''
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
  // 任何新工具默认不向外部开放，必须显式加入白名单或授权表。
  return allow.has(name) || allow.has('all')
}

export function toolDescriptor(name: string, definition: ToolDefinition): GatewayToolDescriptor {
  return {
    name,
    description: definition.description,
    parameters: definition.parameters,
    ...(SENSITIVE.has(name) ? { safety: '该能力会读取本机文件、下载或执行页面脚本，须宿主显式授权后才对外提供。' } : {}),
  }
}

export function buildCatalogView(
  definitions: ReadonlyMap<string, ToolDefinition>,
  allow: ReadonlySet<string> = allowedExternalAuthorization(),
): GatewayCatalogView {
  const tools: GatewayToolDescriptor[] = []
  const warnings: string[] = []
  for (const [name, definition] of [...definitions.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (isExternallyAllowed(name, definitions, allow)) {
      tools.push(toolDescriptor(name, definition))
    } else if (SENSITIVE.has(name)) {
      warnings.push(`${name} 未获得外部授权，未包含在目录中。`)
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
