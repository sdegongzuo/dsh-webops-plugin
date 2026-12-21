/** `webpage_tools`：按需加载网页工具的唯一入口；不操作页面，不索取脚本代码。 */

import type { Context } from '@deepseek-ai/cordis'
import {
  type ToolDisclosure,
  WEBPAGE_LOADABLE_TOOLS,
  WEBPAGE_LOADER_TOOL,
  rejectedLoadNames,
} from '../disclosure.ts'
import { defineTool, observeCall } from '../tool-runtime.ts'
import { BrowserError } from '../../browser/index.ts'
import { BROWSER_OBSERVE_TIMEOUT_MS } from '../config.ts'

/** 加载回执的输出。 */
interface LoaderOutput {
  /** 本次真正新增、下次请求即可调用的工具名。 */
  loaded: string[]
  /** 此前已可见的工具名（重复加载幂等）。 */
  already_visible: string[]
  /** 本次返回后该对话可见的全部网页工具名。 */
  visible: string[]
}

const LOADER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    loaded: { type: 'array', required: true, items: { type: 'string' } },
    already_visible: { type: 'array', required: true, items: { type: 'string' } },
    visible: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

/** 每个可加载工具的一句话用途与紧凑参数签名；仅在工具按需加载时随回执展示。 */
const LOADABLE_PURPOSE: Readonly<Record<string, string>> = Object.freeze({
  webpage_find: '({session_id, query, regex?, full_text?, limit?, read?:{observation_id,line,offset}, scope?}) — search cached outline (scope:"current"|"full", optional full text) — no page command',
  webpage_element: '({session_id, ref, scroll?, highlight?}) — inspect one ref live: measure viewport box, visibility, scroll-to-centre, or highlight',
  webpage_screenshot: '({session_id, ref?, full_page?, marks?}) — capture the viewport, full page, or one element as a PNG attachment',
  webpage_debug: '({session_id, action:"console"|"network_list"|"network_body"|"network_mark"|"network_wait", level?, text?, request_id?, url?, method?, limit?, all_documents?, timeout_ms?, action_ref?}) — read console entries and network requests/bodies of the current document',
  webpage_dialog: '({session_id, action:"status"|"accept"|"dismiss", generation?, prompt_text?}) — read (status) or close (accept/dismiss with generation from status) current JS dialog',
  webpage_upload: '({session_id, files, trigger_text? (optional region_ref?) OR ref?}) — absolute local paths; prefer exact visible file picker text (add region_ref to disambiguate duplicate labels), ref only for known file inputs. Never submit',
  webpage_download: '({session_id, action:"listen"|"status"|"cancel"|"reveal"|"save_link", task_id?, url?}) — arm or save a browser download; not the video downloader',
})

function formatLoaderOutput(value: LoaderOutput): string {
  const lines: string[] = []
  if (value.loaded.length > 0) {
    lines.push(`Loaded ${value.loaded.join(', ')} — callable from your next request.`)
    for (const name of value.loaded) {
      const purpose = LOADABLE_PURPOSE[name]
      if (purpose !== undefined) lines.push(`- ${name}: ${purpose}`)
    }
  }
  if (value.already_visible.length > 0) {
    lines.push(`Already visible (nothing to load): ${value.already_visible.join(', ')}.`)
  }
  if (value.loaded.length === 0 && value.already_visible.length === 0) {
    lines.push('Nothing was loaded: none of the requested tools is available in this installation.')
  }
  lines.push(`Visible webpage tools now: ${value.visible.join(', ')}.`)
  return lines.join('\n')
}

/**
 * 注册加载入口。
 *
 * 它只提升**请求到的**工具，不按用途暗捆绑（要 console 不会顺带给 network）；
 * 重复加载幂等。配置里被关掉的工具不在此列，也不会被谎报成已加载。
 *
 * @param ctx - 上下文。
 * @param disclosure - 逐步披露控制器；状态属于对话。
 */
export function registerToolLoader(ctx: Context, disclosure: ToolDisclosure): void {
  ctx.tools.register(defineTool({
    name: WEBPAGE_LOADER_TOOL,
    description:
      'Load extra webpage tools by name (stay available in this conversation): '
      + 'webpage_find (search cache/full text); webpage_element (ref box/centre/highlight); '
      + 'webpage_screenshot; webpage_debug (console/network); webpage_dialog; webpage_upload (local files by path, incl. custom pickers); webpage_download. Load only needed.',
    parameters: {
      tools: {
        type: 'array',
        required: true,
        description: `Tool names to load (${WEBPAGE_LOADABLE_TOOLS.join(', ')}).`,
        items: { type: 'string' },
      },
      // 其余网页工具都按标签收 session_id，模型会顺手一起传（打包态重复出现）。
      // 加载作用于整个对话而非单个标签，这里接受并忽略，避免为一个多余字段丢掉整次调用。
      // 描述压到最短：前端 schema 有 14000/9000 字符成本守卫，不为容忍字段加价。
      session_id: {
        type: 'string',
        description: '可选，忽略。',
      },
    },
    output: {
      schema: LOADER_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatLoaderOutput(value as LoaderOutput) }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const requested = Array.isArray(args.tools) ? args.tools.map(entry => String(entry)) : []
      // 允许已对当前对话可见的基础网页工具名幂等归入 already_visible，避免整批调用因顺手带入基础名而失败；
      // 未解锁的基础工具或别的插件工具名仍严格拒绝。
      const rejected = rejectedLoadNames(requested, disclosure.visible(exec.agent))
      if (rejected.length > 0) {
        throw new BrowserError(
          `webpage_tools 只接受这些名字：${WEBPAGE_LOADABLE_TOOLS.join(', ')}；不接受 ${rejected.map(n => `"${n}"`).join(', ')}。本次未加载任何工具。`,
          'BROWSER_INVALID_PARAMS',
        )
      }
      const { added, already } = disclosure.load(exec.agent, requested)
      return {
        loaded: [...added],
        already_visible: [...already],
        visible: [...disclosure.visible(exec.agent)],
      }
    },
    presentCall: args => observeCall(
      `Load webpage tools: ${Array.isArray(args.tools) ? args.tools.join(', ') : ''}`,
      'read',
      args.tools,
    ),
  }))
}
