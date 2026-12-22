import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '../browser/index.ts'
import { quickRef } from './orchestrator/help.ts'
import type { Config } from './config.ts'
import type { SnapshotCache } from './snapshot-cache.ts'
import { registerNavigate, registerSnapshot, registerScreenshot } from './tools/observation.ts'
import { registerTabs } from './tools/tabs.ts'
import { clearStallCountsForOwner, registerMutations } from './tools/mutations.ts'
import { registerDebug, registerExecute, type ExecuteOutput } from './tools/diagnostics.ts'
import { ExecuteResultStore } from './tools/execute-result-store.ts'
import { registerDialog } from './tools/dialog.ts'
import { registerFiles } from './tools/files.ts'
import { registerFind, registerElement } from './tools/discovery.ts'
import { registerToolLoader } from './tools/loader.ts'
import { registerSystemPrompt } from './system-prompt.ts'
import { HOST_WEB_FETCH_TOOLS, mountToolDisclosure, webpageToolName } from './disclosure.ts'
import { callerOf } from './tool-runtime.ts'
import { createNoticeTracker } from './common-output.ts'
import { noteLoaded } from '../debug.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { startGatewayFromPlugin } from '../gateway/runtime.ts'
import { wrapToolExecuteForRecords } from '../gateway/record-hooks.ts'
import { setGatewayResultReader } from '../gateway/record-store.ts'

export {
  TOOL_BROWSER_SECTION_ORDER,
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_OBSERVE_TIMEOUT_MS,
  UNTRUSTED_PAGE_CONTENT_NOTICE,
  Config,
  BROWSER_TOOL_CAPABILITIES,
} from './config.ts'

export const name = 'webpage-tools'

export const inject = ['tools', 'browser', 'systemPrompt', 'attachments']

export function apply(ctx: Context, config: Config = {}): void {
  const enabled = {
    open: config.open ?? true,
    navigate: config.navigate ?? true,
    snapshot: config.snapshot ?? true,
    screenshot: config.screenshot ?? true,
    tabs: config.tabs ?? true,
    click: config.click ?? true,
    hover: config.hover ?? true,
    drag: config.drag ?? true,
    hold: config.hold ?? true,
    touch: config.touch ?? true,
    fill: config.fill ?? true,
    compose: config.compose ?? true,
    press: config.press ?? true,
    scroll: config.scroll ?? true,
    wait: config.wait ?? true,
    console: config.console ?? true,
    network: config.network ?? true,
    execute: config.execute ?? true,
    find: config.find ?? true,
    element: config.element ?? config.locate ?? true,
    dialog: config.dialog ?? true,
    upload: config.upload ?? true,
    download: config.download ?? true,
  }

  const sharedDefinitions = new Map<string, ToolDefinition>()
  const registerProxy = new Proxy(ctx.tools as object, {
    get(target, property, receiver) {
      if (property === 'register') {
        return (definition: ToolDefinition) => {
          const wrapped = wrapToolExecuteForRecords(definition)
          sharedDefinitions.set(wrapped.name, wrapped)
          return (target as { register: (def: ToolDefinition) => unknown }).register(wrapped)
        }
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const toolCtx = new Proxy(ctx as object, {
    get(target, property, receiver) {
      if (property === 'tools') return registerProxy
      return Reflect.get(target, property, receiver)
    },
  }) as Context

  const snapshotCache: SnapshotCache = new Map()
  const noticeTracker = createNoticeTracker()
  const MAX_TAUGHT_OWNERS = 512
  const taught = new Set<string>()
  const teach = (owner?: string, error = false, source: 'navigate' | 'execute' = 'execute') => {
    if (!enabled.execute || !owner) return undefined
    if (config.quickRefPolicy === 'on_error') return error ? quickRef : undefined
    if (config.quickRefPolicy === 'on_execute' && source !== 'execute' && !error) return undefined
    if (config.quickRefPolicy !== 'always' && taught.has(owner)) return undefined
    if (!taught.has(owner) && taught.size >= MAX_TAUGHT_OWNERS) {
      const oldest = taught.values().next().value
      if (oldest !== undefined) taught.delete(oldest)
    }
    taught.add(owner)
    return quickRef
  }

  const stopLeaseWatch = ctx.browser.onLeaseRelease((_providerId, sessionId) => {
    snapshotCache.delete(sessionId)
  })
  ctx.effect(function* () {
    yield stopLeaseWatch
  }, 'webpage-tools.lease-watch()')

  ctx.on('agent/disposed', payload => {
    const owner = callerOf({ agent: payload.agent })?.ownerId
    if (owner) {
      taught.delete(owner)
      noticeTracker.delete(owner)
      clearStallCountsForOwner(owner)
    }
    ctx.browser.releaseCaller?.(callerOf({ agent: payload.agent }))
    return undefined
  })

  const registeredTools = (Object.keys(enabled) as (keyof typeof enabled)[])
    .filter(key => enabled[key] && !['open', 'navigate', 'click', 'hover', 'drag', 'hold', 'touch', 'scroll', 'fill', 'compose', 'press', 'console', 'network'].includes(key))
    .map(webpageToolName)
  if (enabled.open || enabled.navigate) registeredTools.push('webpage_navigate')
  if (enabled.click || enabled.hover || enabled.drag || enabled.hold || enabled.scroll) registeredTools.push('webpage_mouse')
  if (enabled.touch) registeredTools.push('webpage_touch')
  if (enabled.fill || enabled.compose || enabled.press) registeredTools.push('webpage_input')
  if (enabled.console || enabled.network) registeredTools.push('webpage_debug')
  const hideHostTools = registeredTools.length > 0 && config.hideHostWebFetch !== false
    ? HOST_WEB_FETCH_TOOLS
    : []
  const disclosure = mountToolDisclosure(ctx, registeredTools, {
    hideHostTools,
    progressive: config.progressiveDisclosure !== false,
  })

  registerSystemPrompt(ctx, disclosure, { webFetchHidden: hideHostTools.includes('web_fetch') })

  if (enabled.open || enabled.navigate) {
    registerNavigate(toolCtx, snapshotCache, disclosure, { open: enabled.open, navigate: enabled.navigate, networkSummary: enabled.network, consoleSummary: enabled.console }, teach, noticeTracker)
  }
  if (enabled.snapshot) registerSnapshot(toolCtx, snapshotCache, noticeTracker)
  if (enabled.screenshot) registerScreenshot(toolCtx, snapshotCache)
  if (enabled.tabs) registerTabs(toolCtx, snapshotCache, disclosure, noticeTracker)
  if (enabled.click || enabled.hover || enabled.drag || enabled.hold || enabled.touch || enabled.fill || enabled.compose || enabled.press || enabled.scroll || enabled.wait) {
    registerMutations(toolCtx, snapshotCache, {
      click: enabled.click, hover: enabled.hover, drag: enabled.drag, hold: enabled.hold, touch: enabled.touch,
      fill: enabled.fill, compose: enabled.compose, press: enabled.press, scroll: enabled.scroll, wait: enabled.wait,
      networkSummary: enabled.network,
      consoleSummary: enabled.console,
    }, noticeTracker)
  }
  const sharedResults = enabled.network && enabled.execute
    ? new ExecuteResultStore<ExecuteOutput>()
    : undefined
  const resultReader = sharedResults === undefined
    ? undefined
    : {
      read: (resultId: string, offset: number, limit: number) =>
        sharedResults.readUnscoped(resultId, offset, limit) as unknown as Record<string, unknown>,
    }
  if (resultReader !== undefined) setGatewayResultReader(resultReader)
  if (enabled.console || enabled.network) {
    registerDebug(toolCtx, { console: enabled.console, network: enabled.network }, sharedResults, noticeTracker)
  }
  if (enabled.execute) registerExecute(toolCtx, snapshotCache, config, teach, sharedResults, noticeTracker)
  if (enabled.find) registerFind(toolCtx, snapshotCache, noticeTracker)
  if (enabled.element) registerElement(toolCtx, snapshotCache, noticeTracker)
  if (enabled.dialog) registerDialog(toolCtx, noticeTracker)
  if (enabled.upload || enabled.download) registerFiles(toolCtx, { upload: enabled.upload, download: enabled.download })
  registerToolLoader(toolCtx, disclosure)
  disclosure.attachExisting()

  const registered = (Object.keys(enabled) as (keyof typeof enabled)[])
    .filter(key => enabled[key])
  noteLoaded('webpage-tools', `registered ${registered.join(', ')}`)

  const stopGateway = startGatewayFromPlugin(ctx, sharedDefinitions, resultReader, {
    gatewayEnabled: config.gatewayEnabled,
  })
  ctx.effect(function* () {
    yield stopGateway
  }, 'webpage-tools.gateway()')
}
