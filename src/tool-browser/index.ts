/** webpage 工具插件入口：配置启用、实例级缓存、租约监听与注册顺序。内部实现按职责拆分。 */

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

export {
  TOOL_BROWSER_SECTION_ORDER,
  BROWSER_NAVIGATION_TIMEOUT_MS,
  BROWSER_OBSERVE_TIMEOUT_MS,
  UNTRUSTED_PAGE_CONTENT_NOTICE,
  Config,
  BROWSER_TOOL_CAPABILITIES,
} from './config.ts'

export const name = 'webpage-tools'

/** 本工具集依赖的服务。 */
export const inject = ['tools', 'browser', 'systemPrompt', 'attachments']

/**
 * 按配置注册网页工具与系统提示分段，并绑定实例级缓存的租约释放监听。
 *
 * `config` 容忍 `undefined`：本插件的 patch 行不带 `config:` 键，此时加载器传进来的是空值。
 *
 * （另注：**不要**给本模块加 `export default`。加载器会执行 `exports = exports.default ?? exports`，
 * 一旦有默认导出，`name` / `inject` / `Config` 这三个命名导出就整批消失，症状是
 * `cannot get property "systemPrompt" without inject` 这类莫名其妙的报错。）
 *
 * @param ctx - 上下文；`tools` / `systemPrompt` / `attachments` 与 `browser` 都必须已就绪。
 * @param config - 可选地关掉某几个工具。
 */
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
    fill: config.fill ?? true,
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

  // find 的「最近一次 snapshot」缓存：本插件的 tool 层持有，provider 不掺和（零状态检索）。
  const snapshotCache: SnapshotCache = new Map()
  const noticeTracker = createNoticeTracker()
  const taught = new Set<string>()
  const teach = (owner?: string, error = false) => {
    if (!enabled.execute || !owner) return undefined
    if (config.quickRefPolicy === 'on_error') return error ? quickRef : undefined
    if (config.quickRefPolicy !== 'always' && taught.has(owner)) return undefined
    taught.add(owner)
    return quickRef
  }

  // 占用被**自动**回收（空闲超时 / 移交码过期）时，这份本地大纲缓存也要一起作废：
  // ref 纪元由能力缝隙通知 provider 作废，但缓存是纯本地的，provider 一个字都看不见它。
  // 显式的 release / handoff / close 在各自的分支里直接删，不必走这条通道。
  const stopLeaseWatch = ctx.browser.onLeaseRelease((_providerId, sessionId) => {
    snapshotCache.delete(sessionId)
  })
  ctx.effect(function* () {
    yield stopLeaseWatch
  }, 'webpage-tools.lease-watch()')

  // 对话销毁时自动释放该对话持有的全部标签租约，允许后续新会话复用或由 maxIdleTabs 回收，
  // 避免长时间多会话运行后累积大量无人持有的孤儿标签与 renderer。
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

  // 逐步披露：状态属于对话。先建控制器（装屏蔽要用「已注册的网页工具名」），
  // 注册完工具后再给已存在的对话补装。
  const registeredTools = (Object.keys(enabled) as (keyof typeof enabled)[])
    .filter(key => enabled[key] && !['open', 'navigate', 'click', 'hover', 'drag', 'scroll', 'fill', 'press', 'console', 'network'].includes(key))
    .map(webpageToolName)
  if (enabled.open || enabled.navigate) registeredTools.push('webpage_navigate')
  if (enabled.click || enabled.hover || enabled.drag || enabled.scroll) registeredTools.push('webpage_mouse')
  if (enabled.fill || enabled.press) registeredTools.push('webpage_input')
  if (enabled.console || enabled.network) registeredTools.push('webpage_debug')
  // 宿主内置抓取工具与网页工具重复：本插件真提供了网页能力时才屏蔽（全关时不夺走唯一抓手）。
  const hideHostTools = registeredTools.length > 0 && config.hideHostWebFetch !== false
    ? HOST_WEB_FETCH_TOOLS
    : []
  const disclosure = mountToolDisclosure(ctx, registeredTools, {
    hideHostTools,
    progressive: config.progressiveDisclosure !== false,
  })

  registerSystemPrompt(ctx, disclosure, { webFetchHidden: hideHostTools.includes('web_fetch') })

  // navigate 也要拿到同一份缓存与披露控制器：省略 session_id 打开/复用标签或带 session_id 导航都会作废旧 ref 纪元并展开基础组。
  if (enabled.open || enabled.navigate) {
    registerNavigate(ctx, snapshotCache, disclosure, { open: enabled.open, navigate: enabled.navigate, networkSummary: enabled.network, consoleSummary: enabled.console }, teach, noticeTracker)
  }
  if (enabled.snapshot) registerSnapshot(ctx, snapshotCache, noticeTracker)
  if (enabled.screenshot) registerScreenshot(ctx, snapshotCache)
  if (enabled.tabs) registerTabs(ctx, snapshotCache, disclosure, noticeTracker)
  if (enabled.click || enabled.hover || enabled.drag || enabled.fill || enabled.press || enabled.scroll || enabled.wait) {
    registerMutations(ctx, snapshotCache, {
      click: enabled.click, hover: enabled.hover, drag: enabled.drag,
      fill: enabled.fill, press: enabled.press, scroll: enabled.scroll, wait: enabled.wait,
      networkSummary: enabled.network,
      consoleSummary: enabled.console,
    }, noticeTracker)
  }
  // 仅在 network 与 execute 同时启用时共享缓存，避免暴露指向已禁用工具的 result_id。
  const sharedResults = enabled.network && enabled.execute
    ? new ExecuteResultStore<ExecuteOutput>()
    : undefined
  if (enabled.console || enabled.network) {
    registerDebug(ctx, { console: enabled.console, network: enabled.network }, sharedResults, noticeTracker)
  }
  if (enabled.execute) registerExecute(ctx, snapshotCache, config, teach, sharedResults, noticeTracker)
  if (enabled.find) registerFind(ctx, snapshotCache, noticeTracker)
  if (enabled.element) registerElement(ctx, snapshotCache, noticeTracker)
  if (enabled.dialog) registerDialog(ctx, noticeTracker)
  if (enabled.upload || enabled.download) registerFiles(ctx, { upload: enabled.upload, download: enabled.download })
  // 加载入口始终注册：初始阶段就可见，是展开按需工具的唯一通道。
  registerToolLoader(ctx, disclosure)
  // 网页工具全部注册完之后，才能给插件加载前就存在的对话装屏蔽。
  disclosure.attachExisting()

  // 全部注册完再报，这样这一行同时证明 browser 能力与 systemPrompt / attachments
  // 都已就绪 —— 任一个 inject 没解析成功，本函数根本不会被执行。
  const registered = (Object.keys(enabled) as (keyof typeof enabled)[])
    .filter(key => enabled[key])
  noteLoaded('webpage-tools', `registered ${registered.join(', ')}`)
}
