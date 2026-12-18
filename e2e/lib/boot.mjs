/**
 * 用当前仓库的 lib 拉起固定测试实例里的 Electron，单独一份用户数据。
 * 不读、不写该实例的 data 目录，也不连接正在跑的桌面会话。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { portableTestDir, ROOT } from '../../scripts/local-env.mjs'

export function e2ePaths() {
  const portable = portableTestDir()
  const work = resolve(dirname(portable), 'webops-e2e')
  const protectedData = resolve(portable, 'data')
  if (work === resolve(portable) || work.startsWith(`${protectedData}\\`) || work.startsWith(`${protectedData}/`) || work === protectedData) {
    throw new Error(`回归目录落在固定测试实例数据里：${work}`)
  }
  const exe = join(portable, 'app', 'DeepSeek Harness.exe')
  const libEntry = join(ROOT, 'lib', 'browser-electron', 'index.js')
  const hostScript = join(ROOT, 'lib', 'browser-electron', 'host.cjs')
  return { portable, work, exe, libEntry, hostScript, userData: join(work, 'browser-data'), uploads: join(work, 'uploads') }
}

function assertReady(paths) {
  if (!existsSync(paths.exe)) throw new Error(`找不到桌面程序：${paths.exe}。先核对 DSH_PORTABLE_TEST_DIR。`)
  if (!existsSync(paths.libEntry) || !existsSync(paths.hostScript)) {
    throw new Error('找不到 lib/browser-electron。先在仓库根执行 pnpm build。')
  }
}

export async function bootBrowser(paths) {
  assertReady(paths)
  mkdirSync(paths.userData, { recursive: true })
  mkdirSync(paths.uploads, { recursive: true })
  writeFileSync(join(paths.uploads, 'upload-a.txt'), 'upload-a\n')
  writeFileSync(join(paths.uploads, 'upload-b.txt'), 'upload-b\n')
  process.env.DSH_BROWSER_USER_DATA_DIR = paths.userData
  process.env.DSH_BROWSER_PROVIDER = 'electron'
  process.env.DSH_BROWSER_ELECTRON_PATH = paths.exe
  process.env.DSH_BROWSER_ELECTRON_APP_MODE = '1'
  delete process.env.ELECTRON_RUN_AS_NODE

  const electronLib = await import(pathToFileURL(paths.libEntry).href)
  const browserLib = await import(pathToFileURL(join(ROOT, 'lib', 'browser', 'index.js')).href)
  const cordis = await import('@deepseek-ai/cordis')
  const transport = new electronLib.ElectronWindowTransport({
    electronPath: paths.exe,
    hostScript: paths.hostScript,
    appMode: true,
    keepAlive: false,
  })
  const provider = new electronLib.ElectronBrowserProvider({}, transport, true)
  const ctx = new cordis.Context()
  await ctx.plugin(browserLib.default, {
    provider: 'electron',
    reuseOwnTabOnOpen: false,
    tabHandoffTtlMs: 1200,
    tabLeaseIdleMs: 600000,
    maxOwnedTabs: 8,
  })
  ctx.browser.registerProvider(provider)
  return { runtime: ctx.browser, provider, transport, ctx }
}
