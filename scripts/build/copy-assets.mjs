import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const at = process.argv.indexOf('--out-dir')
if (at !== -1 && !process.argv[at + 1]) throw new Error('copy-assets: --out-dir 需要目标目录')
const outDir = resolve(at === -1 ? join(ROOT, 'lib') : process.argv[at + 1])

// host.cjs 是被 spawn 的 Electron 入口，必须与 index.js 同目录输出；运行时资产漏登记会由 index.test.ts 守住。
const ASSETS = [
  ['src/browser/annotations-core.cjs', 'lib/browser/annotations-core.cjs'],
  ['src/browser-electron/action-overlay.cjs', 'lib/browser-electron/action-overlay.cjs'],
  ['src/browser-electron/action-overlay.html', 'lib/browser-electron/action-overlay.html'],
  ['src/browser-electron/child-environment.cjs', 'lib/browser-electron/child-environment.cjs'],
  ['src/browser-electron/host.cjs', 'lib/browser-electron/host.cjs'],
  ['src/browser-electron/host-egress.cjs', 'lib/browser-electron/host-egress.cjs'],
  ['src/browser-electron/host-commands.cjs', 'lib/browser-electron/host-commands.cjs'],
  ['src/browser-electron/l0-fetch.cjs', 'lib/browser-electron/l0-fetch.cjs'],
  ['src/browser-electron/egress-proxy.cjs', 'lib/browser-electron/egress-proxy.cjs'],
  ['src/browser-electron/fetch-decode.cjs', 'lib/browser-electron/fetch-decode.cjs'],
  ['src/browser-electron/user-agent.cjs', 'lib/browser-electron/user-agent.cjs'],
  ['src/browser-electron/host-idle.cjs', 'lib/browser-electron/host-idle.cjs'],
  ['src/browser-electron/memory-pressure.cjs', 'lib/browser-electron/memory-pressure.cjs'],
  ['src/browser-electron/tab-sleeper.cjs', 'lib/browser-electron/tab-sleeper.cjs'],
  ['src/browser-electron/tabbar.html', 'lib/browser-electron/tabbar.html'],
  ['src/browser-electron/tabbar-preload.cjs', 'lib/browser-electron/tabbar-preload.cjs'],
  ['src/browser-electron/video-download-config.cjs', 'lib/browser-electron/video-download-config.cjs'],
  ['src/browser-electron/video-download-history.cjs', 'lib/browser-electron/video-download-history.cjs'],
  ['src/browser-electron/video-download-manager.cjs', 'lib/browser-electron/video-download-manager.cjs'],
  ['src/browser-electron/video-download-panel-controller.cjs', 'lib/browser-electron/video-download-panel-controller.cjs'],
  ['src/browser-electron/video-download-panel.html', 'lib/browser-electron/video-download-panel.html'],
  ['src/browser-electron/video-download-runner.cjs', 'lib/browser-electron/video-download-runner.cjs'],
  ['src/browser-electron/video-download-target.cjs', 'lib/browser-electron/video-download-target.cjs'],
  ['src/browser-electron/window-input-queue.cjs', 'lib/browser-electron/window-input-queue.cjs'],
  ['src/browser-electron/command-guard.cjs', 'lib/browser-electron/command-guard.cjs'],
  ['src/browser-electron/browser-download.cjs', 'lib/browser-electron/browser-download.cjs'],
  ['src/browser-electron/browser-history.cjs', 'lib/browser-electron/browser-history.cjs'],
  ['src/browser-electron/history-controller.cjs', 'lib/browser-electron/history-controller.cjs'],
  ['src/browser-electron/history-panel.html', 'lib/browser-electron/history-panel.html'],
  ['src/browser-electron/url-suggest.html', 'lib/browser-electron/url-suggest.html'],
  ['src/browser-electron/prompt-bridge.cjs', 'lib/browser-electron/prompt-bridge.cjs'],
  ['src/browser-electron/diagnose-probe.cjs', 'lib/browser-electron/diagnose-probe.cjs'],
  ['src/browser-electron/annotate-probe.cjs', 'lib/browser-electron/annotate-probe.cjs'],
  ['src/browser-electron/annotate-controller.cjs', 'lib/browser-electron/annotate-controller.cjs'],
  ['src/browser-electron/annotate-evidence.cjs', 'lib/browser-electron/annotate-evidence.cjs'],
  ['src/browser-electron/gateway-host.cjs', 'lib/browser-electron/gateway-host.cjs'],
  ['src/browser-electron/gateway-panel.html', 'lib/browser-electron/gateway-panel.html'],
]

for (const [from, to] of ASSETS) {
  const target = join(outDir, to.slice('lib/'.length))
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(join(ROOT, from), target)
  console.log(`copy-assets: ${from} → ${target}`)
}
