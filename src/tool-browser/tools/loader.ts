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

interface LoaderOutput {
  loaded: string[]
  already_visible: string[]
  visible: string[]
  help?: string[]
}

const LOADER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    loaded: { type: 'array', required: true, items: { type: 'string' } },
    already_visible: { type: 'array', required: true, items: { type: 'string' } },
    visible: { type: 'array', required: true, items: { type: 'string' } },
    help: { type: 'array', items: { type: 'string' } },
  },
} as const

const LOADABLE_PURPOSE: Readonly<Record<string, string>> = Object.freeze({
  webpage_find: '({session_id, query, regex?, full_text?, limit?, read?:{observation_id,line,offset}, scope?}) — search cached outline (scope:"current"|"full", optional full text) — no page command',
  webpage_element: '({session_id, ref, scroll?, highlight?}) — inspect one ref live: measure viewport box, visibility, scroll-to-centre, or highlight',
  webpage_screenshot: '({session_id, ref?, full_page?, marks?}) — capture the viewport, full page, or one element as a PNG attachment',
  webpage_debug: '({session_id, action:"console"|"network_list"|"network_body"|"network_mark"|"network_wait", level?, text?, request_id?, url?, method?, limit?, all_documents?, timeout_ms?, action_ref?}) — read console entries and network requests/bodies of the current document',
  webpage_dialog: '({session_id, action:"status"|"accept"|"dismiss", generation?, prompt_text?}) — read (status) or close (accept/dismiss with generation from status) current JS dialog',
  webpage_upload: '({session_id, files, trigger_text? (optional region_ref?) OR ref?}) — absolute local paths; prefer exact visible file picker text (add region_ref to disambiguate duplicate labels), ref only for known file inputs. Never submit',
  webpage_download: '({session_id, action:"listen"|"status"|"cancel"|"reveal"|"save_link", task_id?, url?}) — arm or save a browser download; not the video downloader',
})

const TOOL_HELP: Readonly<Record<string, string>> = Object.freeze({
  ...LOADABLE_PURPOSE,
  webpage_navigate: '({session_id?, url?, history?:"back"|"forward"|"reload", new_tab?, observe?, view?:"outline"|"content", section?, intent?}) — open/reuse/navigate; observe=true adds first-screen preview; view="content" is read-only text; no wait_ms (use webpage_wait).',
  webpage_snapshot: '({session_id, max_lines?, region_ref?, region_viewport?, region_tail?, region_box?, incremental?, full?, geometry?, view?:"outline"|"content", section?, read?:{observation_id?,offset?,limit?}}) — outline/refs or content; read pages cached text without a browser call; view="content" conflicts with region/geometry fields.',
  webpage_mouse: '({session_id, action:"click"|"hover"|"drag"|"hold"|"scroll", ref?, to_ref?, delta_x?, delta_y?, button?, click_count?, duration_ms?, observe?, wait_text?, timeout_ms?, region_ref?}) — trusted pointer input; observe/wait_text only for click/hover/drag/hold; scroll has no observe.',
  webpage_touch: '({session_id, action:"tap"|"long_press"|"swipe", ref?, to_ref?, delta_x?, delta_y?, duration_ms?, observe?, wait_text?, timeout_ms?, region_ref?}) — trusted touch input.',
  webpage_input: '({session_id, action:"fill"|"select"|"press"|"compose", ref, value?, key?, steps?, cancel?, observe?, wait_text?, timeout_ms?, region_ref?}) — type/select/key; compose uses IME steps.',
  webpage_wait: '({session_id, time_ms|text|ref|url|until, timeout_ms?, ref_state?, frame_id?, region_ref?, region_tail?}) — wait and observe; no observe field; fixed delay uses time_ms.',
  webpage_execute: '({session_id, code?, mode?:"page"|"script", max_ops? (script only), result_id?, offset?, limit?, export_as?, ref?, frame_id?, timeout_ms?, help?}) — page DOM reads or script loops; result_id+offset/limit pages cached JSON; return plain JSON.',
  webpage_tabs: '({action:"list"|"claim"|"release"|"handoff"|"activate"|"close"|"records", session_id?, session_ids?, scope?, handoff_code?, lod?, query?, intent?, limit?, offset?, result_id?, artifact_id?, artifactId?}) — manage owned tabs; close session_ids at task end.',
  webpage_tools: '({tools:[...], help?:true}) — load extra tools by name, or pass help:true to print compact parameter hints without loading.',
})

function formatLoaderOutput(value: LoaderOutput): string {
  const lines: string[] = []
  if (value.help !== undefined) {
    lines.push('Compact parameter help (nothing was loaded):')
    for (const entry of value.help) lines.push(`- ${entry}`)
    lines.push(`Visible webpage tools now: ${value.visible.join(', ')}.`)
    return lines.join('\n')
  }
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

export function registerToolLoader(ctx: Context, disclosure: ToolDisclosure): void {
  ctx.tools.register(defineTool({
    name: WEBPAGE_LOADER_TOOL,
    description:
      'Load extra webpage tools by name: webpage_find, webpage_element, webpage_screenshot, webpage_debug, webpage_dialog, webpage_upload, webpage_download. help=true prints compact parameter hints for any webpage_* tool without loading.',
    parameters: {
      tools: {
        type: 'array',
        required: true,
        description: `Names (${WEBPAGE_LOADABLE_TOOLS.join(', ')}).`,
        items: { type: 'string' },
      },
      help: {
        type: 'boolean',
        description: '只看提示，不加载。',
      },
      session_id: {
        type: 'string',
      },
    },
    output: {
      schema: LOADER_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: formatLoaderOutput(value as LoaderOutput) }],
    },
    timeoutMs: BROWSER_OBSERVE_TIMEOUT_MS,
    async execute(args, exec) {
      const requested = Array.isArray(args.tools) ? args.tools.map(entry => String(entry)) : []
      if (args.help === true) {
        const unknown = requested.filter(name => TOOL_HELP[name] === undefined)
        if (unknown.length > 0) {
          throw new BrowserError(
            `webpage_tools help 只认识 webpage_* 工具名；不认识 ${unknown.map(n => `"${n}"`).join(', ')}。本次未加载任何工具。`,
            'BROWSER_INVALID_PARAMS',
            { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
          )
        }
        return {
          loaded: [],
          already_visible: [],
          visible: [...disclosure.visible(exec.agent)],
          help: requested.map(name => `${name}: ${TOOL_HELP[name]}`),
        }
      }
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
      `${args.help === true ? 'Show webpage tool help' : 'Load webpage tools'}: ${Array.isArray(args.tools) ? args.tools.join(', ') : ''}`,
      'read',
      args.tools,
    ),
  }))
}
