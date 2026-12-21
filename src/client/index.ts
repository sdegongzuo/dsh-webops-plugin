import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import { BrowserDock } from './BrowserDock.tsx'
import { BrowserToolRow } from './BrowserToolRow.tsx'
import { BROWSER_NS, en, zh } from './locales.ts'
import { BROWSER_WINDOW_CHANNEL, SHOW_BROWSER_WINDOW } from '../window-rpc.ts'

export const inject = ['slots', 'locale', 'connection']

export const BROWSER_TOOLS = [
  'webpage_navigate',
  'webpage_snapshot',
  'webpage_screenshot',
  'webpage_tabs',
  'webpage_mouse',
  'webpage_touch',
  'webpage_input',
  'webpage_wait',
  'webpage_debug',
  'webpage_dialog',
  'webpage_upload',
  'webpage_download',
  'webpage_execute',
  'webpage_find',
  'webpage_element',
  'webpage_tools',
] as const

function markLoaded(): void {
  const root = globalThis.document?.documentElement
  if (root === undefined) return
  root.dataset['dshBrowserPlugin'] = '1'
}

function markRegistered(face: string, count: number): void {
  const root = globalThis.document?.documentElement
  if (root === undefined) return
  root.dataset[`dshBrowserPlugin${face}`] = String(count)
}

export function apply(ctx: ClientContext): void {
  markLoaded()
  ctx.effect(() => ctx.locale.register(BROWSER_NS, { zh, en }), 'webops-plugin: dictionaries')
  const connection = ctx.get('connection') as unknown as ConnectionHandle
  const desktop = globalThis.location?.protocol === 'dsh-app:'
  const showWindow = desktop
    ? async () => {
      const result = await connection.rpc.call(BROWSER_WINDOW_CHANNEL, SHOW_BROWSER_WINDOW, null)
      if (!result.ok) throw new Error(result.error.message)
    }
    : undefined
  ctx.slots.inject('conversation.input.dock', () => {
    const dispose = ctx.slots.register(
      {
        name: 'conversation.input.dock', id: 'browser', order: 10, locale: BROWSER_NS,
        inject: () => ({ showWindow, runCheck: undefined, recoverTab: undefined, pickElement: undefined }),
      },
      BrowserDock,
    )
    markRegistered('Dock', 1)
    return dispose
  })

  let toolViews = 0
  for (const key of BROWSER_TOOLS) {
    ctx.slots.inject('tool.call.toolview', () => {
      const dispose = ctx.slots.register(
        { name: 'tool.call.toolview', key, locale: BROWSER_NS },
        BrowserToolRow,
      )
      toolViews += 1
      markRegistered('ToolViews', toolViews)
      return dispose
    })
  }
}
