import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

/** 仅测试迁移用：把旧工具名与参数翻译到统一 7 工具面。 */
export const LEGACY_TOOL_TARGETS: Readonly<Record<string, string>> = {
  webpage_mouse: 'webpage_interact',
  webpage_touch: 'webpage_interact',
  webpage_input: 'webpage_interact',
  webpage_wait: 'webpage_snapshot',
  webpage_find: 'webpage_snapshot',
  webpage_element: 'webpage_snapshot',
  webpage_screenshot: 'webpage_debug',
  webpage_dialog: 'webpage_debug',
  webpage_upload: 'webpage_file',
  webpage_download: 'webpage_file',
}

export function translateLegacyArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (toolName === 'webpage_mouse' || toolName === 'webpage_touch' || toolName === 'webpage_input') return args
  if (toolName === 'webpage_wait') {
    const { session_id, ...wait } = args
    return { session_id, wait }
  }
  if (toolName === 'webpage_find') {
    const { session_id, query, regex, limit, scope, full_text, read } = args
    const known = new Set(['session_id', 'query', 'regex', 'limit', 'scope', 'full_text', 'read'])
    const extra = Object.fromEntries(Object.entries(args).filter(([key]) => !known.has(key)))
    return { ...extra, session_id, query, ...(regex !== undefined ? { regex } : {}), ...(limit !== undefined ? { limit } : {}), ...(scope !== undefined ? { scope } : {}), ...(full_text !== undefined ? { full_text } : {}), ...(read !== undefined ? { read } : {}) }
  }
  if (toolName === 'webpage_element') {
    const { session_id, ref, highlight, scroll } = args
    const known = new Set(['session_id', 'ref', 'highlight', 'scroll'])
    const extra = Object.fromEntries(Object.entries(args).filter(([key]) => !known.has(key)))
    return { ...extra, session_id, inspect_ref: ref, ...(highlight !== undefined ? { highlight } : {}), ...(scroll !== undefined ? { scroll } : {}) }
  }
  if (toolName === 'webpage_screenshot') {
    const known = new Set(['session_id', 'ref', 'full_page', 'marks'])
    const extra = Object.fromEntries(Object.entries(args).filter(([key]) => !known.has(key)))
    return { ...extra, session_id: args['session_id'], action: 'screenshot', ...(args['ref'] !== undefined ? { ref: args['ref'] } : {}), ...(args['full_page'] !== undefined ? { full_page: args['full_page'] } : {}), ...(args['marks'] !== undefined ? { marks: args['marks'] } : {}) }
  }
  if (toolName === 'webpage_dialog') {
    const known = new Set(['session_id', 'action', 'generation', 'prompt_text'])
    const extra = Object.fromEntries(Object.entries(args).filter(([key]) => !known.has(key)))
    return { ...extra, session_id: args['session_id'], action: 'dialog', dialog_action: args['action'], ...(args['generation'] !== undefined ? { generation: args['generation'] } : {}), ...(args['prompt_text'] !== undefined ? { prompt_text: args['prompt_text'] } : {}) }
  }
  if (toolName === 'webpage_upload') return { ...args, action: 'upload' }
  return args
}

export function resolveToolDefinition(tools: ReadonlyMap<string, ToolDefinition>, toolName: string): ToolDefinition | undefined {
  const targetName = LEGACY_TOOL_TARGETS[toolName]
  const definition = tools.get(targetName ?? toolName)
  if (definition === undefined || targetName === undefined) return definition
  const translate = (args: Record<string, unknown>): Record<string, unknown> => translateLegacyArgs(toolName, args)
  return {
    ...definition,
    name: toolName,
    execute: async (args, exec) => {
      try {
        return await definition.execute(translate(args as Record<string, unknown>) as never, exec)
      } catch (error) {
        if (error instanceof Error) {
          const newName = targetName.replace('webpage_', 'webpage_')
          error.message = error.message.split(newName).join(toolName)
        }
        throw error
      }
    },
    output: {
      ...definition.output,
      render: (args, value) => definition.output.render?.(translate(args as Record<string, unknown>) as never, value as never) as never,
    },
  }
}
