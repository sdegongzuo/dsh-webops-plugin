import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import * as localEnv from './local-env.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
const buildRoot = localEnv.buildRoot()
const require = createRequire(import.meta.url)

function findPackagedScope() {
  const candidates = readdirSync(join(buildRoot, '.desktop-base'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .reverse()
  for (const slot of candidates) {
    const scope = join(buildRoot, '.desktop-base', slot, 'app', 'resources', 'dsh', 'node_modules', '@deepseek-ai')
    if (existsSync(join(scope, 'dsh-tools', 'lib', 'index.js'))) return { scope, slot }
  }
  console.error(`找不到打包宿主运行时：${join(buildRoot, '.desktop-base')} 下没有含 resources/dsh/node_modules/@deepseek-ai 的版本槽。`)
  console.error('  先在同级 dsh-portable 跑一次 pnpm package:desktop，')
  console.error('  或加 --app 指一份 win-unpacked 后从它里面取。')
  process.exit(1)
}

const { scope: PACKAGED, slot: PACKAGED_SLOT } = findPackagedScope()
console.log(`打包宿主运行时来源（按版本槽解析）：.desktop-base/${PACKAGED_SLOT}/app/resources/dsh`)

const SELFTEST = process.argv.includes('--selftest=leaky')


const { tsImport } = await import('tsx/esm/api')
const toolBrowser = await tsImport(
  pathToFileURL(join(repoRoot, 'src/tool-browser/index.ts')).href,
  import.meta.url,
)

const registered = new Map()
const noop = () => noop
const ctx = {
  tools: {
    register: (definition) => {
      registered.set(definition.name, definition)
      return () => undefined
    },
    get: (name) => registered.get(name),
  },
  systemPrompt: { section: noop, tools: noop, getSectionOrder: () => 0 },
  attachments: {},
  browser: {},
}
toolBrowser.apply(ctx, {})

const browserTools = [...registered.values()].filter((t) => t.name.startsWith('webpage_'))
console.log(`\n[1/3] 插件注册了 ${browserTools.length} 个 webpage_* 工具`)
if (browserTools.length < 16) {
  console.error(`      只抓到 ${browserTools.length} 个（应为 16）—— 探针本身失效了，别把结论当真`)
  process.exit(1)
}


const cordis = require(join(PACKAGED, 'cordis/lib/index.js'))
const packagedTools = require(join(PACKAGED, 'dsh-tools/lib/index.js'))

const base = new cordis.Context()
base.systemPrompt = { tools: (fn) => fn, section: noop, getSectionOrder: () => 0 }
const runtime = new packagedTools.ToolRuntime(base, {})
for (const definition of browserTools) {
  if (SELFTEST && definition.name === 'webpage_click') {
    runtime.register({ ...definition, isConcurrencySafe: () => true })
    continue
  }
  runtime.register(definition)
}
if (SELFTEST) console.log('      [selftest=leaky] 已把 webpage_click 换成声明 isConcurrencySafe 的版本')

const SAMPLE_ARGS = {
  webpage_open: { url: 'https://example.com' },
  webpage_navigate: { session_id: 'T1', url: 'https://example.com' },
  webpage_snapshot: { session_id: 'T1' },
  webpage_screenshot: { session_id: 'T1' },
  webpage_tabs: { action: 'list' },
  webpage_console: { session_id: 'T1' },
  webpage_network: { session_id: 'T1' },
  webpage_execute: { session_id: 'T1', method: 'Page.getLayoutMetrics' },
  webpage_find: { session_id: 'T1', query: '下一页' },
  webpage_locate: { session_id: 'T1', ref: 'e12' },
  webpage_revalidate: { session_id: 'T1', refs: ['e12'] },
  webpage_click: { session_id: 'T1', ref: 'e12' },
  webpage_fill: { session_id: 'T1', ref: 'e12', value: 'hi' },
  webpage_press: { session_id: 'T1', ref: 'e12', key: 'Enter' },
  webpage_scroll: { session_id: 'T1', deltaY: 600 },
  webpage_wait: { session_id: 'T1', until: 'stable' },
}

const modes = []
for (const definition of browserTools) {
  const exec = {
    callId: 'call-1',
    name: definition.name,
    arguments: SAMPLE_ARGS[definition.name] ?? { session_id: 'T1' },
    agent: undefined,
    signal: new AbortController().signal,
  }
  let mode
  try {
    mode = runtime.executionMode(exec).kind
  } catch (error) {
    mode = `抛错(${String(error instanceof Error ? error.message : error)})`
  }
  modes.push({ name: definition.name, mode, declared: definition.isConcurrencySafe !== undefined })
}

console.log('\n[2/3] 打包宿主 ToolRuntime.executionMode 判定（exclusive = 宿主逐个 await，永不并发）')
for (const item of modes) {
  console.log(`      ${String(item.mode).padEnd(9)} ${item.name}${item.declared ? ' [已声明 isConcurrencySafe]' : ''}`)
}


const parallel = modes.filter((m) => m.mode === 'parallel')
console.log('\n[3/3] 结论')
console.log('      调度器：dsh-agent-loop/lib/index.js:529-530 —— 组内第一个调用是 exclusive 时 group = [first]')

if (SELFTEST) {
  const ok = parallel.length > 0
  console.log(ok
    ? '      反向验证：判据跟着 isConcurrencySafe 翻成 parallel ⇒ 确实在跑宿主真闸门'
    : '      反向验证失败：加了 isConcurrencySafe 仍判 exclusive ⇒ 判据是假的，上面的结论不可信')
  process.exit(ok ? 0 : 1)
}

console.log(parallel.length === 0
  ? '      ⇒ 全部 webpage_* 判 exclusive：经宿主 agent loop 派发，同一 session 的工具调用不会并发交错'
  : `      ⇒ ${parallel.map((p) => p.name).join(', ')} 判 parallel：会并发交错`)
process.exit(parallel.length === 0 ? 0 : 1)
