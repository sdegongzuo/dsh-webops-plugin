import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST = join(ROOT, 'dist')

const fail = (msg) => {
  console.error(`package-portable: ${msg}`)
  process.exit(1)
}

const argv = process.argv.slice(2)
if (argv.includes('--help') || argv.includes('-h')) {
  console.log([
    '用法：',
    '  保留安全模式（推荐，零删除零覆盖）：',
    '    node scripts/build/package-portable.mjs [版本] --lib-dir <目录> --stage-root <目录> --out <未存在的zip> [--keep-stage]',
    '      --lib-dir     必须显式指定本轮构建目录（须含 index.js 等，不回退到仓库 lib）',
    '      --stage-root  唯一暂存目录的父目录（会在其下新建 dsh-portable-XXXX）',
    '      --out         输出 zip 路径；必须尚不存在，存在即报错，绝不覆盖',
    '      --keep-stage  保留暂存目录（安全模式下本就永远保留，参数仅为参数面对齐）',
    '  裸调用会因缺少必填 --lib-dir 被拒绝；不会默用仓库旧 lib。',
  ].join('\n'))
  process.exit(0)
}

const readArg = (name) => {
  const at = argv.indexOf(`--${name}`)
  return at === -1 ? undefined : argv[at + 1]
}
const hasFlag = (name) => argv.includes(`--${name}`)

// 保留安全模式：暂存用唯一新 mkdtemp 目录、输出必须尚不存在、全程不删除；发布产物删除前须确认。
const safeMode =
  hasFlag('lib-dir') || hasFlag('stage-root') || hasFlag('out') || hasFlag('keep-stage')

const positional = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) {
    if (!['--lib-dir', '--stage-root', '--out', '--keep-stage'].includes(argv[i])) {
      fail(`未知参数: ${argv[i]}（--help 看用法）`)
    }
    if (argv[i] !== '--keep-stage') {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) {
        fail(`${argv[i]} 缺少路径值（--help 看用法）`)
      }
      i++
    }
    continue
  }
  positional.push(argv[i])
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
if (positional.length > 1) fail('只允许一个位置参数：版本号')
const version = positional[0] ?? pkg.version

if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) {
  fail(`版本号不合法: ${version}`)
}

const libArg = readArg('lib-dir')
if (!libArg) fail('--lib-dir 必须显式指定本轮构建目录；拒绝回退到仓库旧 lib')
const libDir = resolve(libArg)
const stageRoot = resolve(readArg('stage-root') ?? join(ROOT, '.portable-stage'))
const zipName = `dsh-webops-plugin-v${version}.zip`
const zipPath = resolve(readArg('out') ?? join(DIST, zipName))

const PAYLOAD = [
  ['lib', 'lib'],
  ['cordis.patch.yml', 'cordis.patch.yml'],
  ['package.json', 'package.json'],
  ['README.md', 'README.md'],
  ['LICENSE', 'LICENSE'],
  ['docs/portable-install.md', 'INSTALL.md'],
]

for (const [from] of PAYLOAD) {
  const src = from === 'lib' ? libDir : join(ROOT, from)
  if (!existsSync(src)) fail(`缺少 ${src}（${from === 'lib' ? '先构建，或用 --lib-dir 指到本轮构建目录' : '仓库文件缺失'}）`)
}
for (const file of ['index.js', 'client.js',
  ...['host.cjs', 'child-environment.cjs', 'action-overlay.cjs', 'action-overlay.html', 'tabbar.html', 'tabbar-preload.cjs',
    'browser-history.cjs', 'history-controller.cjs', 'history-panel.html', 'url-suggest.html',
    'video-download-config.cjs', 'video-download-history.cjs', 'video-download-manager.cjs', 'video-download-panel.html', 'video-download-runner.cjs', 'video-download-target.cjs']
    .map(name => join('browser-electron', name))]) {
  if (!existsSync(join(libDir, file))) {
    fail(`缺少 ${join(libDir, file)} —— lib-dir 不是完整运行时，先构建并运行 copy-assets`)
  }
}

if (safeMode) {
  if (existsSync(zipPath)) {
    fail([
      `目标已存在: ${zipPath}`,
      '保留安全模式不覆盖既有产物（AGENTS.md 文件删除规则：已发布附件须先确认）；换一个未存在的 --out 路径。',
    ].join('\npackage-portable: '))
  }
  if (existsSync(stageRoot) === false) mkdirSync(stageRoot, { recursive: true })
  var STAGE = mkdtempSync(join(stageRoot, 'dsh-portable-'))
  console.log(`保留安全模式：暂存 ${STAGE}（保留，不删除）`)
} else {
  console.warn('package-portable: ⚠️ 兼容模式含删除分支（删旧 stage / 删同名 ZIP / 收尾删 stage），会冲掉可能已验证的产物，本仓发版流程不实际运行')
  var STAGE = join(ROOT, '.portable-stage')
  rmSync(STAGE, { recursive: true, force: true })
  mkdirSync(DIST, { recursive: true })
  mkdirSync(STAGE, { recursive: true })
  if (existsSync(zipPath)) rmSync(zipPath)
}

for (const [from, to] of PAYLOAD) {
  const src = from === 'lib' ? libDir : join(ROOT, from)
  const dst = join(STAGE, to)
  cpSync(src, dst, {
    recursive: true,
    filter: source => from !== 'lib' || resolve(source) !== join(libDir, 'fake-llm'),
  })
  console.log(`  + ${to}`)
}

const releasePkg = { ...pkg, version }
releasePkg.exports = { ...pkg.exports }
delete releasePkg.exports['./fake-llm']
delete releasePkg.devDependencies
delete releasePkg.scripts
writeFileSync(join(STAGE, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`)
console.log('  + package.json (已剔除 devDependencies / scripts)')

const compressArgs = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  `Compress-Archive -Path '${join(STAGE, '*')}' -DestinationPath '${zipPath}' -CompressionLevel Optimal${safeMode ? '' : ' -Force'}`,
]
if (safeMode && existsSync(zipPath)) {
  fail(`压缩前目标突然出现: ${zipPath} —— 拒绝覆盖，中止`)
}
if (safeMode) {
  mkdirSync(dirname(zipPath), { recursive: true })
  const zipped = spawnSync('python', [join(ROOT, 'scripts', 'build', 'zip-stage.py'),
    '--stage', STAGE, '--out', zipPath, '--level', '6', '--no-overwrite'], { encoding: 'utf8' })
  console.log((zipped.stdout ?? '').trim())
  if (zipped.status !== 0 || !existsSync(zipPath)) {
    fail((zipped.stderr ?? '').trim() || `压缩失败（exit=${String(zipped.status)}）`)
  }
} else {
  execFileSync('powershell', compressArgs, { stdio: 'pipe' })
}

// 非安全模式保留历史清理行为；发版流程不应走该分支。
if (!safeMode) rmSync(STAGE, { recursive: true, force: true })

const sha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex')
const sizeMb = (readFileSync(zipPath).length / 1024 / 1024).toFixed(2)
console.log(`\n${zipName}  (${sizeMb} MB)`)
console.log(`sha256: ${sha256}`)
console.log(zipPath)
if (safeMode) console.log(`暂存目录已保留（不删除）：${STAGE}`)
