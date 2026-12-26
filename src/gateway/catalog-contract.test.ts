import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply } from '../tool-browser/index.ts'
import { buildCatalogView } from './catalog.ts'
import { STATIC_CATALOG } from './static-catalog.ts'

const RETIRED_TOOL_NAMES = [
  'webpage_open',
  'webpage_find',
  'webpage_element',
  'webpage_mouse',
  'webpage_touch',
  'webpage_input',
  'webpage_wait',
  'webpage_screenshot',
  'webpage_dialog',
  'webpage_upload',
  'webpage_download',
  'webpage_click',
  'webpage_hover',
  'webpage_drag',
  'webpage_hold',
  'webpage_fill',
  'webpage_press',
  'webpage_scroll',
  'webpage_compose',
  'webpage_console',
  'webpage_network',
  'webpage_locate',
] as const

function collectRegisteredTools(): Map<string, ToolDefinition> {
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
  return tools
}

function extractReadmeToolNames(markdown: string): string[] {
  const start = markdown.search(/^## 工具与权限\s*$/mu)
  expect(start, 'README.md 应包含「## 工具与权限」章节').toBeGreaterThanOrEqual(0)
  const rest = markdown.slice(start).replace(/^## 工具与权限\s*\r?\n/u, '')
  const nextHeading = rest.search(/^## /mu)
  const section = nextHeading >= 0 ? rest.slice(0, nextHeading) : rest
  const names: string[] = []
  for (const line of section.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const firstCell = trimmed.split('|')[1]?.trim() ?? ''
    if (firstCell === '' || firstCell === '工具' || /^-+$/u.test(firstCell)) continue
    for (const match of firstCell.matchAll(/webpage_[a-z_]+/gu)) {
      names.push(match[0])
    }
  }
  return names
}

function extractCliCommandsFromSource(cliSource: string): Set<string> {
  const commands = new Set<string>()
  for (const match of cliSource.matchAll(/command === '([a-z-]+)'/gu)) {
    commands.add(match[1]!)
  }
  return commands
}

function extractCliCommandsFromSkill(skillMarkdown: string): string[] {
  const commands: string[] = []
  const blockMatches = skillMarkdown.matchAll(/```(?:powershell|pwsh|sh|bash)\r?\n([\s\S]*?)```/gu)
  for (const block of blockMatches) {
    for (const rawLine of block[1]!.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (!line.startsWith('webops ')) continue
      const tokens = line.split(/\s+/u)
      let i = 1
      while (i < tokens.length) {
        const tok = tokens[i]!
        if (tok === '--instance' || tok === '--session' || tok === '--screenshot') {
          i += 2
          continue
        }
        if (tok.startsWith('-')) {
          i += 1
          continue
        }
        commands.push(tok)
        break
      }
    }
  }
  return commands
}

describe('工具目录与文档契约一致性', () => {
  it('STATIC_CATALOG 与当前源码 apply() 动态注册的工具定义与 schemaHash 完全一致', () => {
    const view = buildCatalogView(collectRegisteredTools(), new Set(['all']))
    const business = view.tools.filter(tool => tool.name !== 'webpage_tools')
    expect(business.map(tool => tool.name)).toEqual(STATIC_CATALOG.tools.map(tool => tool.name))
    expect(view.schemaHash).toBe(STATIC_CATALOG.schemaHash)
    expect(business).toEqual(STATIC_CATALOG.tools)
  })

  it('README.md 工具表与 STATIC_CATALOG 严格一致且不再引用旧版工具名', () => {
    const readme = readFileSync(resolve('README.md'), 'utf8')
    const catalogNames = STATIC_CATALOG.tools.map(tool => tool.name).sort()
    const readmeNames = extractReadmeToolNames(readme).sort()
    expect(readmeNames).toEqual(catalogNames)
    for (const retired of RETIRED_TOOL_NAMES) {
      expect(readme, `README.md 不应再包含已收拢的旧工具名 ${retired}`).not.toMatch(new RegExp(`\\b${retired}\\b`, 'u'))
    }
  })

  it('peripheral/SKILL.md 不引用已废弃工具名，且示例 CLI 命令均存在于 cli.ts', () => {
    const skill = readFileSync(resolve('peripheral/SKILL.md'), 'utf8')
    const cliSource = readFileSync(resolve('src/peripheral/cli.ts'), 'utf8')
    for (const retired of RETIRED_TOOL_NAMES) {
      expect(skill, `peripheral/SKILL.md 不应包含已收拢的旧工具名 ${retired}`).not.toMatch(new RegExp(`\\b${retired}\\b`, 'u'))
    }
    const referencedToolNames = [...new Set([...skill.matchAll(/webpage_[a-z_]+/gu)].map(match => match[0]))]
    const catalogNames = new Set(STATIC_CATALOG.tools.map(tool => tool.name))
    for (const name of referencedToolNames) {
      expect(catalogNames.has(name), `peripheral/SKILL.md 引用了未知工具 ${name}`).toBe(true)
    }
    const supportedCommands = extractCliCommandsFromSource(cliSource)
    const skillCommands = extractCliCommandsFromSkill(skill)
    expect(skillCommands.length).toBeGreaterThan(0)
    for (const cmd of skillCommands) {
      expect(supportedCommands.has(cmd), `peripheral/SKILL.md 示例命令 "${cmd}" 未在 src/peripheral/cli.ts 实现`).toBe(true)
    }
  })
})
