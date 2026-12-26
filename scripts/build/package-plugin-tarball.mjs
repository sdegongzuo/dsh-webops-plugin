import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST = join(ROOT, 'dist')

let stage
const fail = (msg) => {
  console.error(`package-plugin-tarball: ${msg}`)
  if (stage !== undefined && !keepStage) rmSync(stage, { recursive: true, force: true })
  process.exit(1)
}

const args = process.argv.slice(2)
const readArg = (name) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const FLAGS = ['--keep-stage']
const keepStage = args.includes('--keep-stage')
for (let i = 0; i < args.length; i += 1) {
  if (FLAGS.includes(args[i])) continue
  if (!['--lib-dir', '--version', '--out', '--stage-root'].includes(args[i])) fail(`未知参数：${args[i]}`)
  if (args[i + 1] === undefined || args[i + 1].startsWith('--')) fail(`${args[i]} 缺少路径值`)
  i += 1
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = readArg('version') ?? pkg.version
if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) fail(`版本号不合法：${version}`)

const libArg = readArg('lib-dir')
if (!libArg) fail('--lib-dir 必须显式指定本轮构建目录；拒绝回退到仓库旧 lib')
const libDir = resolve(libArg)
const tarballName = `${pkg.name}-${version}.tgz`
const out = resolve(readArg('out') ?? join(DIST, tarballName))
if (basename(out) !== tarballName) fail(`输出文件名必须是 ${tarballName}（npm pack 的标准命名，登记与自检按它对齐）：${out}`)
if (existsSync(out)) fail(`目标已存在：${out} —— 保留安全模式不覆盖既有产物，换一个未存在的 --out 路径`)
const stageRoot = resolve(readArg('stage-root') ?? join(ROOT, '.portable-stage'))

if (process.platform === 'win32') {
  for (const [flag, value] of [['--lib-dir', libDir], ['--out', out], ['--stage-root', stageRoot]]) {
    if (/[&|^%!<>"]/.test(value)) {
      fail(`${flag} 含 Windows shell 元字符（& | ^ % ! < > "），npm pack 会经 cmd.exe 解释而失败：${value}`)
    }
  }
}

for (const from of ['cordis.patch.yml', 'README.md', 'LICENSE']) {
  if (!existsSync(join(ROOT, from))) fail(`缺少 ${join(ROOT, from)}（仓库文件缺失）`)
}
for (const file of ['index.js', 'client.js',
  ...['host.cjs', 'child-environment.cjs', 'action-overlay.cjs', 'action-overlay.html', 'tabbar.html', 'tabbar-preload.cjs',
    'browser-history.cjs', 'history-controller.cjs', 'history-panel.html', 'url-suggest.html',
    'video-download-config.cjs', 'video-download-history.cjs', 'video-download-manager.cjs', 'video-download-panel.html', 'video-download-runner.cjs', 'video-download-target.cjs']
    .map(name => join('browser-electron', name))]) {
  if (!existsSync(join(libDir, file))) fail(`缺少 ${join(libDir, file)} —— lib-dir 不是完整运行时，先构建并运行 copy-assets`)
}

mkdirSync(stageRoot, { recursive: true })
stage = mkdtempSync(join(stageRoot, 'dsh-plugin-tarball-'))
const pkgDir = join(stage, 'package')
mkdirSync(pkgDir, { recursive: true })
cpSync(libDir, join(pkgDir, 'lib'), {
  recursive: true,
  filter: source => resolve(source) !== join(libDir, 'fake-llm'),
})
for (const from of ['cordis.patch.yml', 'README.md', 'LICENSE']) {
  cpSync(join(ROOT, from), join(pkgDir, from))
}
const releasePkg = { ...pkg, version }
releasePkg.exports = { ...pkg.exports }
delete releasePkg.exports['./fake-llm']
delete releasePkg.devDependencies
delete releasePkg.scripts
writeFileSync(join(pkgDir, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`)
console.log(`  + 暂存 ${pkgDir}（lib 已滤 fake-llm，package.json 已净化；收尾${keepStage ? '保留' : '清理'}）`)

mkdirSync(dirname(out), { recursive: true })
// Windows 上 npm 是 npm.cmd，Node 禁止无 shell 直接 spawn .cmd（EINVAL），只能走 shell 且路径需双引号。
const packed = process.platform === 'win32'
  ? spawnSync(['npm pack', `"${pkgDir}"`, '--pack-destination', `"${dirname(out)}"`].join(' '), { encoding: 'utf8', shell: true })
  : spawnSync('npm', ['pack', pkgDir, '--pack-destination', dirname(out)], { encoding: 'utf8' })
if (packed.status !== 0 || !existsSync(out)) {
  console.error((packed.stdout ?? '').trim())
  fail((packed.stderr ?? '').trim() || `npm pack 失败（exit=${String(packed.status)}），产物未落盘：${out}`)
}

const bytes = readFileSync(out)
console.log(`\n产物: ${out}`)
console.log(`体积: ${(bytes.length / 1024).toFixed(1)} KB`)
console.log(`sha256: ${createHash('sha256').update(bytes).digest('hex')}`)
console.log(`sha512: sha512-${createHash('sha512').update(bytes).digest('base64')}`)
if (keepStage) console.log(`暂存目录已保留（不删除）：${stage}`)
else rmSync(stage, { recursive: true, force: true })
