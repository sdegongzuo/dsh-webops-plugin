import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLocalEnv as parse } from '../src/browser-electron/video-download-config.cjs'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ENV_FILE = join(ROOT, '.env.local')
export const ENV_EXAMPLE = join(ROOT, '.env.local.example')

export const KNOWN_KEYS = [
  'DSH_HARNESS',
  'DSH_DESKTOP_BUILD_ROOT',
  'DSH_PORTABLE_TEST_DIR',
  'DSH_ELECTRON_BIN',
  'DSH_YTDLP_BIN',
  'DSH_FFMPEG_BIN',
  'DSH_FFPROBE_BIN',
  'DSH_VIDEO_DOWNLOAD_TEMP_DIR',
  'DSH_YTDLP_JS_RUNTIME',
  'DSH_NPM_REGISTRY',
  'DSH_ELECTRON_MIRROR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ELECTRON_GET_USE_PROXY',
]

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmmirror.com/'

export const DEFAULT_ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'

const HOW_TO_FIX = `在 ${ENV_FILE} 里加上它（模板见 .env.local.example）`

let applied

export function loadLocalEnv() {
  if (applied !== undefined) return applied
  const done = []
  applied = done
  if (!existsSync(ENV_FILE)) return done
  let text
  try {
    text = readFileSync(ENV_FILE, 'utf8')
  } catch (error) {
    console.error(`local-env: 读不了 ${ENV_FILE}（${error.code ?? '未知'}），按「没配」继续`)
    return done
  }
  for (const [key, value] of parse(text)) {
    if ((process.env[key] ?? '') !== '') continue
    process.env[key] = value
    done.push(key)
  }
  return done
}

export function envOrDie(name, hint = {}) {
  loadLocalEnv()
  const value = (process.env[name] ?? '').trim()
  if (value !== '') return value
  const lines = [`local-env: 缺 ${name}`]
  if (hint.why !== undefined) lines.push(`  它是：${hint.why}`)
  lines.push(`  怎么修：${HOW_TO_FIX}`)
  if (hint.example !== undefined) lines.push(`  示例：${name}=${hint.example}`)
  for (const line of lines) console.error(line)
  process.exit(1)
}

export function envOrUndefined(name) {
  loadLocalEnv()
  const value = (process.env[name] ?? '').trim()
  return value === '' ? undefined : value
}

export function harnessRoot() {
  return resolve(envOrDie('DSH_HARNESS', {
    why: 'deepseek-harness 源码根（桌面端打包链在同级 dsh-portable 里跑）',
    example: 'D:/dev/cli/deepseek-harness',
  }))
}

export function buildRoot() {
  return resolve(envOrUndefined('DSH_DESKTOP_BUILD_ROOT') ?? ROOT)
}

export function portableTestDir() {
  return resolve(envOrDie('DSH_PORTABLE_TEST_DIR', {
    why: '真机测试用的固定便携版目录（桌面仓便携目录命令在它上面 refresh / set-app）',
    example: 'D:/dsh-build/portable-test',
  }))
}

export function harnessElectronBin() {
  const explicit = envOrUndefined('DSH_ELECTRON_BIN')
  if (explicit !== undefined) return resolve(explicit)
  return join(harnessRoot(), 'apps', 'desktop', 'node_modules', 'electron', 'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron')
}

export function harnessDevProject() {
  return join(harnessRoot(), 'apps', 'desktop', '.desktop-build', 'development', 'project')
}

const withSlash = (url) => (url.endsWith('/') ? url : `${url}/`)

export function npmRegistry() {
  return withSlash(envOrUndefined('DSH_NPM_REGISTRY') ?? DEFAULT_NPM_REGISTRY)
}

export function electronMirror() {
  return withSlash(envOrUndefined('DSH_ELECTRON_MIRROR') ?? DEFAULT_ELECTRON_MIRROR)
}

export function describeLocalEnv() {
  const appliedKeys = loadLocalEnv()
  const rows = [
    ['DSH_HARNESS', process.env.DSH_HARNESS],
    ['DSH_DESKTOP_BUILD_ROOT', process.env.DSH_DESKTOP_BUILD_ROOT],
    ['DSH_YTDLP_BIN', process.env.DSH_YTDLP_BIN],
    ['DSH_FFMPEG_BIN', process.env.DSH_FFMPEG_BIN],
    ['DSH_FFPROBE_BIN', process.env.DSH_FFPROBE_BIN],
    ['DSH_VIDEO_DOWNLOAD_TEMP_DIR', process.env.DSH_VIDEO_DOWNLOAD_TEMP_DIR],
    ['DSH_YTDLP_JS_RUNTIME', process.env.DSH_YTDLP_JS_RUNTIME],
    ['DSH_PORTABLE_TEST_DIR', process.env.DSH_PORTABLE_TEST_DIR],
    ['DSH_ELECTRON_BIN', process.env.DSH_ELECTRON_BIN],
    ['DSH_NPM_REGISTRY', process.env.DSH_NPM_REGISTRY],
    ['DSH_ELECTRON_MIRROR', process.env.DSH_ELECTRON_MIRROR],
  ]
  console.log(`本机路径来源  ${existsSync(ENV_FILE) ? ENV_FILE : `${ENV_FILE}（不存在）`}`)
  if (appliedKeys.length === 0) console.log('  文件没有贡献任何键（不存在，或全都已被环境覆盖）')
  else console.log(`  文件生效的键：${appliedKeys.join('、')}`)
  for (const [key, value] of rows) {
    const from = appliedKeys.includes(key) ? '文件' : ((value ?? '') === '' ? '未设' : '环境')
    console.log(`  ${key.padEnd(24)} ${(value ?? '(未设)').padEnd(46)} [${from}]`)
  }
}
