/**
 * 把 `src/` 下的非 TS 运行时资产复制到 `lib/`。
 *
 * 资产以 ASSETS 清单为准，其中 `src/browser-electron/host.cjs` 是**被 spawn 的 Electron 应用入口**，
 * 必须与 `lib/browser-electron/index.js` 同目录 —— `index.ts` 用
 * `new URL('./host.cjs', import.meta.url)` 找它，而发布产物里只有 `lib/`。
 *
 * 不放进 tsdown 的 entry：它不是模块，不该被打包/转译。
 */

import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const at = process.argv.indexOf('--out-dir')
if (at !== -1 && !process.argv[at + 1]) throw new Error('copy-assets: --out-dir 需要目标目录')
const outDir = resolve(at === -1 ? join(ROOT, 'lib') : process.argv[at + 1])

/** 需要原样搬运的资产：源路径 → 产物路径（都相对仓库根）。 */
const ASSETS = [
  ['src/browser-electron/action-overlay.cjs', 'lib/browser-electron/action-overlay.cjs'],
  ['src/browser-electron/action-overlay.html', 'lib/browser-electron/action-overlay.html'],
  // 外部工具子进程的 Windows 系统变量补全：bridge.ts 与 video-download-runner.cjs 都 require 它，
  // 漏搬 = 打包态宿主启动即 require 失败。
  ['src/browser-electron/child-environment.cjs', 'lib/browser-electron/child-environment.cjs'],
  ['src/browser-electron/host.cjs', 'lib/browser-electron/host.cjs'],
  ['src/browser-electron/host-idle.cjs', 'lib/browser-electron/host-idle.cjs'],
  ['src/browser-electron/memory-pressure.cjs', 'lib/browser-electron/memory-pressure.cjs'],
  ['src/browser-electron/tab-sleeper.cjs', 'lib/browser-electron/tab-sleeper.cjs'],
  ['src/browser-electron/tabbar.html', 'lib/browser-electron/tabbar.html'],
  ['src/browser-electron/tabbar-preload.cjs', 'lib/browser-electron/tabbar-preload.cjs'],
  ['src/browser-electron/video-download-config.cjs', 'lib/browser-electron/video-download-config.cjs'],
  ['src/browser-electron/video-download-history.cjs', 'lib/browser-electron/video-download-history.cjs'],
  ['src/browser-electron/video-download-manager.cjs', 'lib/browser-electron/video-download-manager.cjs'],
  ['src/browser-electron/video-download-panel.html', 'lib/browser-electron/video-download-panel.html'],
  ['src/browser-electron/video-download-runner.cjs', 'lib/browser-electron/video-download-runner.cjs'],
  ['src/browser-electron/video-download-target.cjs', 'lib/browser-electron/video-download-target.cjs'],
  // 窗口输入权调度器（方案 §4）：host.cjs 的兄弟模块，漏搬 = 打包态 require 失败、
  // 插件整个不加载（全部 webpage_* 消失）。覆盖由 index.test.ts 的清单断言守着。
  ['src/browser-electron/window-input-queue.cjs', 'lib/browser-electron/window-input-queue.cjs'],
  ['src/browser-electron/command-guard.cjs', 'lib/browser-electron/command-guard.cjs'],
  ['src/browser-electron/browser-download.cjs', 'lib/browser-electron/browser-download.cjs'],
  ['src/browser-electron/browser-history.cjs', 'lib/browser-electron/browser-history.cjs'],
  ['src/browser-electron/history-controller.cjs', 'lib/browser-electron/history-controller.cjs'],
  ['src/browser-electron/history-panel.html', 'lib/browser-electron/history-panel.html'],
  ['src/browser-electron/url-suggest.html', 'lib/browser-electron/url-suggest.html'],
  ['src/browser-electron/prompt-bridge.cjs', 'lib/browser-electron/prompt-bridge.cjs'],
  ['src/browser-electron/diagnose-probe.cjs', 'lib/browser-electron/diagnose-probe.cjs'],
]

for (const [from, to] of ASSETS) {
  const target = join(outDir, to.slice('lib/'.length))
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(join(ROOT, from), target)
  console.log(`copy-assets: ${from} → ${target}`)
}
