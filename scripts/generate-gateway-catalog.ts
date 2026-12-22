import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/tool-browser/index.ts'
import { buildCatalogView } from '../src/gateway/catalog.ts'

const tools = new Map<string, ToolDefinition>()
const ctx = {
  tools: {
    register: (definition: ToolDefinition) => {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
    get: (name: string) => tools.get(name),
  },
  systemPrompt: {
    section: () => () => undefined,
  },
  effect: () => () => undefined,
  on: () => () => undefined,
  get: () => undefined,
  logger: { warn: () => undefined },
  attachments: {
    saveImage: () => Promise.resolve({ attachmentId: 'static', mediaType: 'image/png', bytes: 0 }),
  },
  browser: {
    onLeaseRelease: () => () => undefined,
    releaseCaller: () => 0,
    reobserveRequired: () => [],
  },
}
apply(ctx as never, {})
const view = buildCatalogView(tools, new Set(['all']))
const business = view.tools.filter(tool => tool.name !== 'webpage_tools')
const content = [
  '// 由 scripts/generate-gateway-catalog.ts 从同一工具定义生成；不要手改。',
  'import type { GatewayCatalogView } from "./types.ts"',
  '',
  'export const STATIC_CATALOG: GatewayCatalogView = ' + JSON.stringify({ ...view, tools: business }, null, 2),
  '',
].join('\n')
writeFileSync(resolve('src/gateway/static-catalog.ts'), content)
console.log('generated tools:', business.map(tool => tool.name).join(', '))
console.log('schemaHash:', view.schemaHash)
