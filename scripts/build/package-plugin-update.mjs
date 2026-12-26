import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginFileSpec, pluginTarballName } from './plugin-registration.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIST = join(ROOT, 'dist')
const PLUGIN_NAME = 'dsh-webops-plugin'

const args = process.argv.slice(2)
const readArg = (name) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const probeToken = readArg('probe-token')
const keepStage = args.includes('--keep-stage')
const libArg = readArg('lib-dir')
if (!libArg || libArg.startsWith('--')) {
  console.error('package-plugin-update: --lib-dir 必须显式指定本轮构建目录；缺少路径值，拒绝回退到仓库旧 lib')
  process.exit(1)
}
const libDir = resolve(libArg)
const stageRoot = resolve(readArg('stage-root') ?? tmpdir())

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = readArg('version') ?? pkg.version
const out = resolve(readArg('out') ?? join(DIST, `${PLUGIN_NAME}-update-v${version}.zip`))

for (const path of [join(libDir, 'index.js'), join(libDir, 'client.js'), join(ROOT, 'cordis.patch.yml'),
  ...['host.cjs', 'action-overlay.cjs', 'action-overlay.html', 'tabbar.html', 'tabbar-preload.cjs'].map(name => join(libDir, 'browser-electron', name))]) {
  if (!existsSync(path)) {
    console.error(`package-plugin-update: 缺少 ${path} —— 先构建插件`)
    process.exit(1)
  }
}
if (existsSync(out) && !args.includes('--force')) {
  console.error(`package-plugin-update: 目标已存在 ${out}`)
  console.error('package-plugin-update: 保留模式默认拒绝覆盖（已发布附件按 AGENTS.md 文件删除规则须先确认；防把一份验证过的更新包悄悄冲掉）。换一个未存在的 --out 路径；--force 会删除旧文件重写，本仓发版流程不实际运行。')
  process.exit(1)
}
if (existsSync(out) && args.includes('--force')) {
  rmSync(out)
  console.warn(`package-plugin-update: --force，已移除旧的 ${out}`)
}

mkdirSync(stageRoot, { recursive: true })
const stage = mkdtempSync(join(stageRoot, 'dsh-plugin-update-'))
const profileInZip = join(stage, 'home', 'profiles', 'desktop')
const pluginDir = join(profileInZip, 'node_modules', PLUGIN_NAME)
mkdirSync(pluginDir, { recursive: true })

cpSync(libDir, join(pluginDir, 'lib'), { recursive: true, filter: source => resolve(source) !== join(libDir, 'fake-llm') })
cpSync(join(ROOT, 'cordis.patch.yml'), join(pluginDir, 'cordis.patch.yml'))
const releasePkg = { ...pkg, version }
releasePkg.exports = { ...pkg.exports }
delete releasePkg.exports['./fake-llm']
delete releasePkg.devDependencies
delete releasePkg.scripts
writeFileSync(join(pluginDir, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`)
console.log(`  + home/profiles/desktop/node_modules/${PLUGIN_NAME}/`)

console.log('  · 不动 home/profiles/desktop/package.json（保护用户自己装的插件登记）')

if (probeToken !== undefined) {
  const clientPath = join(pluginDir, 'lib', 'client.js')
  const body = readFileSync(clientPath, 'utf8')
  writeFileSync(clientPath, `console.log("${probeToken}")\n${body}`)
  console.log(`  · 注入自检探针 ${probeToken}`)
}

const tarballName = pluginTarballName(PLUGIN_NAME, version)
const tarballOut = join(stage, 'vendor', tarballName)
const tarballRun = spawnSync(process.execPath, [
  join(ROOT, 'scripts', 'package-plugin-tarball.mjs'),
  '--lib-dir', libDir, '--version', version, '--stage-root', stageRoot, '--out', tarballOut,
], { encoding: 'utf8' })
if (tarballRun.status !== 0 || !existsSync(tarballOut)) {
  console.error('package-plugin-update: 插件 tarball 生成失败，中止打包')
  console.error((tarballRun.stderr ?? '').trim() || (tarballRun.stdout ?? '').trim())
  process.exit(1)
}
console.log(`  + vendor/${tarballName}（file: 登记的事实来源）`)

const vendorMigration = [
  '【随包 WorkBuddy 插件已更换（仅完整便携包）】',
  '  完整便携包新装自带 dsh-connect-workbuddy，范围 peer，无需 compatibility.json 豁免。',
  '  本增量包只更新 dsh-webops-plugin 自身，不含、也不改动任何随包插件与你的 profile。',
  '  已在用的旧 home 若仍登记 dsh-workbuddy-connect，需要自己迁移一次：把新插件目录放到',
  '  home\\profiles\\desktop\\node_modules\\，并在该 profile 的 package.json 里把',
  '  dsh.profile.bundles / dependencies 中的旧名换成 dsh-connect-workbuddy；',
  '  compatibility.json 里旧包的豁免记录可以删掉（新包不需要）。',
  '  最省事的路是用完整便携包重新铺底（注意会换掉 home，先备份自己的数据）。',
  '',
]

writeFileSync(
  join(stage, '更新说明.txt'),
  [
    `${PLUGIN_NAME} 增量更新包 v${version}`,
    '',
    '【适用】',
    '  已经装过 dsh 桌面端便携版、只想把插件升到新版。',
    '  home\\ 目录还在（没删过数据）、便携包能正常启动时用这个；',
    '  整包重下没必要 —— dsh 本体一个字节都没变。',
    '',
    '【用法】',
    '  1) 完全退出 dsh 桌面端（任务栏右下角退出；正在跑着会占住文件，覆盖会失败）',
    '  2) 把这个 zip **解压到便携包的根目录**（与 home\\、app\\ 同层那一层），选「覆盖」',
    '     PowerShell 等价写法（把路径换成你的）：',
    '',
    '       Expand-Archive -Path 更新包.zip -DestinationPath D:\\dsh-webops -Force',
    '',
    '     解压后应看到文件落在 home\\profiles\\desktop\\node_modules\\dsh-webops-plugin\\ 下；',
    '     落成了 profiles\\... 开头说明你选错了解压目标，退回去重来。',
    '  3) 按下面【登记同步】一节改好 profile 登记（只改一个键），**再**重新启动；',
    '     启动后插件即新版，会话 / 设置 / 凭据都不受影响（都在 home\\ 里，本包不碰）',
    '',
    '【关于 lib\\ 里的旧文件】',
    '  构建产物的 chunk 名带内容哈希（如 provider-XXXX.js），内容变化时名称也会变化，',
    '  而覆盖式更新只加新的、**不删旧的** —— 所以 lib\\ 里会留下上一版的 chunk。',
    '  它们不参与加载（入口引用的是新名字），不影响功能，只是占几十 KB。',
    '  旧 chunk 不参与加载，无需清理；本包保留现有文件。',
    '',
    '【本包改了什么】',
    `  更新 home\\profiles\\desktop\\node_modules\\${PLUGIN_NAME}\\ 目录内的插件文件。`,
    '  profile 的 package.json 不动 —— 那是你的文件，可能登记了你自己装过的其它插件，',
    '  整份覆盖会把它们抹掉。插件管理页读取插件自身 package.json 的 version，更新后以本包版本为准。',
    '',
    ...vendorMigration,
    '【登记同步（重要）】',
    `  本包已把新版不可变 tarball 放在便携包根的 vendor\\${tarballName}。`,
    '  若你的 profile 用 file: 形式登记本插件（新版出厂包如此），覆盖后请把',
    '  home\\profiles\\desktop\\package.json 里 dependencies 的 dsh-webops-plugin 一项改为：',
    `    "${pluginFileSpec(PLUGIN_NAME, version)}"`,
    '  只改这一个键，其它内容都不要动。不同步的话，下次在桌面端安装其它插件时，',
    '  本插件会被旧 tarball 回滚。旧 tgz 文件可以保留，不影响使用。',
    '  若登记仍是精确版本号（如 "0.2.28"），建议借这次升级一并改成上面的 file: 写法 ——',
    '  否则桌面端每次 install_bundle 都会因本插件不在 npm registry 而 404。',
    '',
    '【没生效怎么查】',
    '  · 确认 dsh 已经完全退出后重新覆盖一次（最常见的失败就是进程还占着文件）',
    '  · 确认解压目标层面对（见上面第 2 步）',
    '  · 覆盖完看一眼 home\\profiles\\desktop\\node_modules\\dsh-webops-plugin\\package.json 的 version',
    `    是不是 ${version}；不是就说明没盖上去`,
    '',
  ].join('\r\n'),
  { encoding: 'utf8' },
)

mkdirSync(dirname(out), { recursive: true })
const zipped = spawnSync('python', [join(ROOT, 'scripts', 'build', 'zip-stage.py'), '--stage', stage, '--out', out, '--no-overwrite'], { encoding: 'utf8' })
console.log((zipped.stdout ?? '').trim())
if (zipped.status !== 0 || !existsSync(out)) {
  console.error(`package-plugin-update: 压缩失败（exit=${String(zipped.status)}）`)
  console.error((zipped.stderr ?? '').trim() || '(无 stderr)')
  process.exit(1)
}

const bytes = readFileSync(out)
const sha256 = createHash('sha256').update(bytes).digest('hex')
console.log(`\n产物: ${out}`)
console.log(`体积: ${String(Math.round(statSync(out).size / 1024))} KB（整包 zip 是 472MB）`)
console.log(`sha256: ${sha256}`)

if (keepStage) console.log(`暂存目录保留：${stage}`)
else rmSync(stage, { recursive: true, force: true })
