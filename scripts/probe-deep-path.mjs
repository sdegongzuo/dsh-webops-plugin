import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const UNPACKED = 'D:/dev/cli/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked'
const SHORT_PARENT = `${UNPACKED}/resources/dsh/node_modules/@deepseek-ai`
const SHORT_NODE_MODULES = join(SHORT_PARENT, '..')
const SHORT_PAYLOAD_LENGTH = join(SHORT_PARENT, 'libreoffice-kit-win32-x64').length
const PYTHON = `${UNPACKED}/resources/runtime/primary-runtime/dependencies/python/python.exe`
const FIXTURE_SCRIPT = 'D:/dev/cli/deepseek-harness/apps/desktop/tests/fixtures/office-conversion-inputs.py'
const WORK = 'D:/dsh-build/_lo-deep'

const PAYLOAD_PACKAGE = 'libreoffice-kit-win32-x64'
const WRAPPER_PACKAGE = 'libreoffice-kit'
const STRUCTURAL_TAIL = '\\resources\\dsh\\node_modules'
const SCOPE_TAIL = `\\@deepseek-ai\\${PAYLOAD_PACKAGE}`

const CHAIN_PAYLOAD_LENGTH = 182 - 1
const DEEPEST_REL = 'program\\share\\config\\soffice.cfg\\modules\\simpress\\popupmenu\\pagepanecanvasmaster.xml'

function paddedPath(prefix, target) {
  let path = prefix
  while (path.length + 6 <= target) path = `${path}\\lod`
  return `${path}\\${'p'.repeat(target - path.length - 1)}`
}

function layout(payloadLength) {
  const base = paddedPath(`${WORK.replaceAll('/', '\\')}\\lo-deep`, payloadLength - STRUCTURAL_TAIL.length - SCOPE_TAIL.length)
  const nodeModules = `${base}${STRUCTURAL_TAIL}`
  const scope = `${nodeModules}\\@deepseek-ai`
  return {
    scope,
    nodeModules,
    payload: `${scope}\\${PAYLOAD_PACKAGE}`,
    wrapper: `${scope}\\${WRAPPER_PACKAGE}`,
    deepest: `${scope}\\${PAYLOAD_PACKAGE}\\${DEEPEST_REL}`,
  }
}

function countFiles(dir) {
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) total += countFiles(join(dir, entry.name))
    else total += 1
  }
  return total
}

function dependencyClosure(root, nodeModulesDir) {
  const read = dir => {
    const file = join(dir, 'package.json')
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  }
  const found = new Set()
  const missing = new Set()
  const visit = name => {
    if (found.has(name) || missing.has(name)) return
    const dir = join(nodeModulesDir, name)
    if (!existsSync(dir)) { missing.add(name); return }
    found.add(name)
    for (const dep of Object.keys(read(dir).dependencies ?? {})) visit(dep)
  }
  for (const dep of Object.keys(read(join(root, 'package.json')).dependencies ?? {})) visit(dep)
  if (missing.size > 0) console.log(`  （这些依赖在 ${nodeModulesDir} 里找不到，跳过：${[...missing].join(' ')}）`)
  return [...found]
}

function materialize(payloadLength, deps) {
  const target = layout(payloadLength)
  rmSync(target.nodeModules.slice(0, target.nodeModules.length - STRUCTURAL_TAIL.length), { recursive: true, force: true })
  mkdirSync(target.scope, { recursive: true })
  for (const name of deps) {
    cpSync(join(SHORT_NODE_MODULES, name), join(target.nodeModules, name), { recursive: true, dereference: true })
  }
  for (const name of [WRAPPER_PACKAGE, PAYLOAD_PACKAGE]) {
    cpSync(join(SHORT_PARENT, name), `${target.scope}\\${name}`, { recursive: true })
  }
  return target
}

function convert(cli, extension, { emptyPath = false } = {}) {
  const output = join(WORK, `out.${extension}.pdf`)
  const logFile = join(WORK, `convert.${extension}.log`)
  const env = emptyPath ? { ...process.env, PATH: '' } : { ...process.env }
  const started = Date.now()
  const fd = openSync(logFile, 'w')
  const result = spawnSync(process.execPath,
    [cli, 'convert', '--input', join(WORK, 'work', `input.${extension}`), '--output', output],
    { env, windowsHide: true, timeout: Number(process.env.PROBE_TIMEOUT_MS ?? 120_000), killSignal: 'SIGKILL', stdio: ['ignore', fd, fd] })
  closeSync(fd)
  const detail = readFileSync(logFile, 'utf8').trim().split('\n').slice(0, 3).join(' / ').slice(0, 220)
  const size = existsSync(output) ? statSync(output).size : undefined
  rmSync(output, { force: true })
  return { status: result.status, size, seconds: (Date.now() - started) / 1000, detail }
}

const deps = dependencyClosure(join(SHORT_PARENT, WRAPPER_PACKAGE), SHORT_NODE_MODULES)
const deep181 = layout(CHAIN_PAYLOAD_LENGTH)
console.log(`短路径（本机打包产物）  载荷根 ${SHORT_PAYLOAD_LENGTH} 字符`)
console.log(`  ${join(SHORT_PARENT, PAYLOAD_PACKAGE)}`)
console.log(`深路径（复刻 CI）        载荷根 ${deep181.payload.length} 字符   最长文件 ${deep181.deepest.length} 字符`)
console.log(`  ${deep181.payload}`)
console.log(`包装包运行时依赖 ${deps.length} 个：${deps.join(' ')}`)

const mode = process.argv.includes('--sweep') ? 'sweep'
  : process.argv.includes('--guard') ? 'guard'
    : process.argv.includes('--run') ? 'run' : 'plan'
if (mode === 'plan') {
  console.log('\n只打印计划，没动盘。加 --run / --sweep / --guard 才真的复制并跑。')
  process.exit(0)
}

if (mode === 'guard') {
  const fakeHarness = `${WORK.replaceAll('/', '\\')}\\fh-${'x'.repeat(12)}`
  console.log(`假 harness 根 ${fakeHarness.length} 字符（旧 CI 布局是 37）`)
  const slot = `${fakeHarness}\\node_modules\\.pnpm\\@deepseek-ai+libreoffice-kit-win32-x64@0.1.0\\node_modules\\@deepseek-ai\\libreoffice-kit-win32-x64`
  rmSync(fakeHarness, { recursive: true, force: true })
  mkdirSync(slot, { recursive: true })
  cpSync(join(SHORT_PARENT, PAYLOAD_PACKAGE), slot, { recursive: true })
  const guard = fileURLToPath(new URL('../../dsh-portable/scripts/check-office-payload-path.mjs', import.meta.url))
  for (const [label, harness] of [['短根（本机 harness）', 'D:/dev/cli/deepseek-harness'], ['长根（复刻 CI）', fakeHarness]]) {
    console.log(`\n======== 守卫 / ${label} ========`)
    const result = spawnSync(process.execPath, [guard, '--harness', harness], { encoding: 'utf8', windowsHide: true })
    console.log((result.stdout || '').trim())
    if (result.status !== 0) console.log((result.stderr || '').trim())
    console.log(`  ⇒ exit=${result.status}（期望：短根 0 / 长根 1）`)
  }
  process.exit(0)
}

rmSync(WORK, { recursive: true, force: true })
const fixtureDir = join(WORK, 'work')
mkdirSync(fixtureDir, { recursive: true })
const fixture = spawnSync(PYTHON, ['-I', '-B', FIXTURE_SCRIPT, fixtureDir], { encoding: 'utf8', windowsHide: true })
console.log(`\n生成夹具 exit=${fixture.status}${fixture.stderr ? `\n${fixture.stderr}` : ''}`)
for (const ext of ['docx', 'xlsx', 'pptx']) {
  const file = join(fixtureDir, `input.${ext}`)
  console.log(`  input.${ext}  ${existsSync(file) ? statSync(file).size : '缺失'} 字节`)
}

if (mode === 'run') {
  const deep = materialize(CHAIN_PAYLOAD_LENGTH, deps)
  const shortFiles = countFiles(join(SHORT_PARENT, PAYLOAD_PACKAGE))
  const deepFiles = countFiles(deep.payload)
  console.log(`\n文件数 短=${shortFiles} 深=${deepFiles} ${shortFiles === deepFiles ? '✓ 一致' : '✗ 不一致（复制被 MAX_PATH 截了）'}`)
  console.log(`最深那条 ${deep.deepest.length} 字符 在深路径下：${existsSync(deep.deepest) ? '✓ 存在' : '✗ 缺失'}`)
  console.log(`入口 bin\\libreoffice-kit.exe：${existsSync(`${deep.payload}\\bin\\libreoffice-kit.exe`) ? '✓ 在' : '✗ 不在'}；装载的载荷 ${existsSync(`${deep.payload}\\prebuilds.json`) ? '✓ 有 prebuilds.json' : '✗ 缺 prebuilds.json'}`)

  const arms = [
    { name: 'A 短路径 + 原样 PATH', parent: SHORT_PARENT, emptyPath: false },
    { name: 'B 短路径 + PATH 清空', parent: SHORT_PARENT, emptyPath: true },
    { name: 'C 深路径 + 原样 PATH', parent: deep.scope.replaceAll('\\', '/'), emptyPath: false },
    { name: 'D 深路径 + PATH 清空', parent: deep.scope.replaceAll('\\', '/'), emptyPath: true },
  ]
  console.log('')
  for (const arm of arms) {
    const cli = join(arm.parent, `${WRAPPER_PACKAGE}/lib/cli.js`)
    console.log(`======== ${arm.name} ========`)
    if (!existsSync(cli)) { console.log('  ✗ 找不到 cli.js'); continue }
    for (const ext of ['docx', 'xlsx', 'pptx']) {
      const r = convert(cli, ext, { emptyPath: arm.emptyPath })
      console.log(`  convert ${ext}  exit=${r.status}  ${r.seconds.toFixed(1)}s  ${r.size ? `产物 ${r.size} 字节` : '没产出'}${r.status === 0 ? '' : `\n     ${r.detail}`}`)
    }
  }
  process.exit(0)
}

const sweepExtensions = (process.env.SWEEP_EXTS ?? 'docx,xlsx,pptx').split(',')
console.log(`\n载荷根 / 最长文件 / ${sweepExtensions.join(' / ')}`)
console.log(`（本机打包产物那条 ${SHORT_PAYLOAD_LENGTH} / 253 作为对照）`)
console.log('（SWEEP_ROOTS 可覆盖扫描点，SWEEP_EXTS 可只留 xlsx —— pptx 失败路径要等超时，慢）')
const sweepRoots = (process.env.SWEEP_ROOTS ?? `${SHORT_PAYLOAD_LENGTH},174,175,176,177,179,${CHAIN_PAYLOAD_LENGTH}`)
  .split(',').map(Number)
for (const payloadLength of sweepRoots) {
  const target = payloadLength === SHORT_PAYLOAD_LENGTH
    ? { scope: SHORT_PARENT, payload: join(SHORT_PARENT, PAYLOAD_PACKAGE), deepest: join(SHORT_PARENT, PAYLOAD_PACKAGE, DEEPEST_REL) }
    : materialize(payloadLength, deps)
  const cli = join(target.scope.replaceAll('\\', '/'), `${WRAPPER_PACKAGE}/lib/cli.js`)
  const cells = []
  for (const ext of sweepExtensions) {
    const r = convert(cli, ext)
    cells.push(`${ext}=${r.status === 0 ? 'ok' : '✗'}(${r.seconds.toFixed(0)}s)`.padEnd(12))
  }
  console.log(`  ${String(payloadLength).padStart(3)}    ${String(target.deepest.length).padStart(3)}   ${cells.join(' ')}`)
}
