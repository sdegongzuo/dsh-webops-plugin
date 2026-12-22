import type { GatewayToolDescriptor } from '../gateway/types.ts'

export function toJsonSchema(spec: unknown): Record<string, unknown> {
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) return {}
  const input = spec as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (typeof input['type'] === 'string') out['type'] = input['type']
  if (typeof input['description'] === 'string') out['description'] = input['description']
  if (Array.isArray(input['enum'])) out['enum'] = input['enum']
  if (input['additionalProperties'] === false) out['additionalProperties'] = false
  if (input['items'] !== undefined) out['items'] = toJsonSchema(input['items'])
  if (input['properties'] !== null && typeof input['properties'] === 'object' && !Array.isArray(input['properties'])) {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, value] of Object.entries(input['properties'] as Record<string, unknown>)) {
      properties[key] = toJsonSchema(value)
      if (value !== null && typeof value === 'object' && (value as { required?: unknown }).required === true) required.push(key)
    }
    out['properties'] = properties
    if (required.length > 0) out['required'] = required
  }
  return out
}

export function toolInputSchema(tool: GatewayToolDescriptor): Record<string, unknown> {
  const schema = toJsonSchema(tool.parameters)
  if (schema['type'] === undefined) schema['type'] = 'object'
  if (schema['properties'] === undefined) schema['properties'] = {}
  return schema
}

export function toolMcpDescription(tool: GatewayToolDescriptor, untrustedNotice: string): string {
  return `${tool.description}\n\n${tool.safety ? `安全说明：${tool.safety}\n\n` : ''}${untrustedNotice}`
}
