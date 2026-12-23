import type { GatewayToolDescriptor } from '../gateway/types.ts'

export function toJsonSchema(spec: unknown): Record<string, unknown> {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) return {}
  const input = spec as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (typeof input['type'] === 'string') out['type'] = input['type']
  if (typeof input['description'] === 'string') out['description'] = input['description']
  if (Array.isArray(input['enum'])) out['enum'] = input['enum']
  if (typeof input['minimum'] === 'number') out['minimum'] = input['minimum']
  if (typeof input['maximum'] === 'number') out['maximum'] = input['maximum']
  if (typeof input['minLength'] === 'number') out['minLength'] = input['minLength']
  if (typeof input['maxLength'] === 'number') out['maxLength'] = input['maxLength']
  if (input['default'] !== undefined) out['default'] = input['default']
  if (input['additionalProperties'] === false) out['additionalProperties'] = false
  if (input['items'] !== undefined) out['items'] = toJsonSchema(input['items'])
  if (Array.isArray(input['oneOf'])) out['oneOf'] = input['oneOf'].map(toJsonSchema)
  if (Array.isArray(input['anyOf'])) out['anyOf'] = input['anyOf'].map(toJsonSchema)
  const required = new Set<string>()
  if (Array.isArray(input['required'])) {
    for (const key of input['required']) {
      if (typeof key === 'string') required.add(key)
    }
  }
  if (input['properties'] !== null && typeof input['properties'] === 'object' && !Array.isArray(input['properties'])) {
    const properties: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(input['properties'] as Record<string, unknown>)) {
      properties[key] = toJsonSchema(value)
      if (value !== null && typeof value === 'object' && (value as { required?: unknown }).required === true) required.add(key)
    }
    out['properties'] = properties
  }
  if (required.size > 0) out['required'] = [...required]
  return out
}

export function toolInputSchema(tool: GatewayToolDescriptor): Record<string, unknown> {
  const schema = toJsonSchema(tool.parameters)
  if (schema['type'] === undefined) schema['type'] = 'object'
  if (schema['properties'] === undefined) schema['properties'] = {}
  return schema
}

export function toolMcpDescription(tool: GatewayToolDescriptor): string {
  // untrustedNotice 已在 initialize.instructions 中全局下发，避免在 15 个工具描述中重复占用上下文。
  return `${tool.description}${tool.safety ? `\n\n安全说明：${tool.safety}` : ''}`
}
