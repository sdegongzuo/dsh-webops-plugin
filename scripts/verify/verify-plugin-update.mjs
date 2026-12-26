import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fetchHostPath, startPackagedDesktopHost } from '../../../dsh-portable/scripts/run-packaged-host.mjs'
import { pluginTarballName } from '../build/plugin-registration.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PLUGIN_NAME = 'dsh-webops-plugin'

const args = process.argv.slice(2)
const readArg = (name) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const keep = args.includes('--keep')
const libDir = resolve(readArg('lib-dir') ?? join(ROOT, 'lib'))
const scratchRoot = resolve(readArg('scratch-root') ?? tmpdir())
if (keep && args.includes('--in-place')) {
  console.error('verify-plugin-update: --keep 不支持含删除还原逻辑的 --in-place；使用独立 profile 三轮验证。')
  process.exit(1)
}
const dir = readArg('dir')
if (dir === undefined) {
  console.error('用法: node scripts/verify/verify-plugin-update.mjs --dir <已解压的便携版目录> [--version x.y.z]')
  process.exit(1)
}
const packageRoot = resolve(dir)
const appDir = join(packageRoot, 'app')
const runtimeDir = join(appDir, 'resources', 'dsh')
const srcProfile = join(packageRoot, 'home', 'profiles', 'desktop')
for (const [label, path] of [['app', appDir], ['runtime', runtimeDir], ['profile', srcProfile]]) {
  if (!existsSync(path)) {
    console.error(`verify-plugin-update: ${packageRoot} 缺 ${label}（${path}）`)
    process.exit(1)
  }
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = readArg('version') ?? pkg.version
const probeToken = `OVERLAY_PROBE_${Date.now().toString(36).toUpperCase()}`

let failures = 0
const check = (ok, message) => {
  console.log(`  ${ok ? '✓' : '✗'} ${message}`)
  if (!ok) failures += 1
}

mkdirSync(scratchRoot, { recursive: true })
const scratch = mkdtempSync(join(scratchRoot, 'dsh-plugin-update-verify-'))
const zipPath = join(scratch, 'update.zip')
const unzipped = join(scratch, 'unzipped')
const profile = join(scratch, 'desktop')
const home = join(scratch, 'home')


console.log('\n[1/4] 生成带自检探针的增量包')
const packed = spawnSync(
  process.execPath,
  [join(ROOT, 'scripts', 'package-plugin-update.mjs'), '--version', version, '--out', zipPath, '--probe-token', probeToken,
    '--lib-dir', libDir, '--stage-root', scratch, ...(keep ? ['--keep-stage'] : [])],
  { encoding: 'utf8', cwd: ROOT },
)
console.log((packed.stdout ?? '').trim())
if (packed.status !== 0 || !existsSync(zipPath)) {
  console.error((packed.stderr ?? '').trim() || '(无 stderr)')
  console.error('verify-plugin-update: 增量包没打出来')
  process.exit(1)
}
check(statSync(zipPath).size < 2 * 1024 * 1024,
  `增量包体积 ${String(Math.round(statSync(zipPath).size / 1024))} KB（应当远小于整包 472MB）`)


console.log('\n[2/4] 解开增量包并与工作区 lib 逐文件比对')
const unzip = spawnSync('python', [join(ROOT, '../dsh-portable/scripts/unzip-portable.py'), '--zip', zipPath, '--dir', unzipped], { encoding: 'utf8' })
console.log((unzip.stdout ?? '').trim())
if (unzip.status !== 0) {
  console.error((unzip.stderr ?? '').trim() || '(无 stderr)')
  console.error('verify-plugin-update: 增量包解不开')
  process.exit(1)
}

const pluginInZip = join(unzipped, 'home', 'profiles', 'desktop', 'node_modules', PLUGIN_NAME)
check(existsSync(pluginInZip), 'zip 内的路径是 home/profiles/desktop/node_modules/<插件>（可直接盖到便携包根目录）')
check(existsSync(join(pluginInZip, 'cordis.patch.yml')), 'zip 内含 cordis.patch.yml（ptc-runtime 覆盖靠它）')

function inventory(root) {
  const out = new Map()
  const walk = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childAbs = join(abs, entry.name)
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(childAbs, childRel)
      else out.set(childRel, createHash('sha256').update(readFileSync(childAbs)).digest('hex'))
    }
  }
  walk(root, '')
  return out
}

const shippedLib = inventory(libDir)
for (const rel of shippedLib.keys()) if (rel.startsWith('fake-llm/')) shippedLib.delete(rel)
const zippedLib = inventory(join(pluginInZip, 'lib'))
check(![...zippedLib.keys()].some(rel => rel.startsWith('fake-llm/')), '生产增量包不含 fake-llm 测试模块')
check(!Object.hasOwn(JSON.parse(readFileSync(join(pluginInZip, 'package.json'), 'utf8')).exports, './fake-llm'), '生产 manifest 不导出 fake-llm')
const missing = [...shippedLib.keys()].filter(rel => !zippedLib.has(rel))
const differing = [...shippedLib.entries()]
  .filter(([rel, hash]) => rel !== 'client.js' && zippedLib.get(rel) !== hash)
  .map(([rel]) => rel)
check(missing.length === 0, `工作区 lib 的 ${String(shippedLib.size)} 个文件都在增量包里${missing.length === 0 ? '' : `（缺：${missing.slice(0, 5).join(', ')}）`}`)
check(differing.length === 0,
  `除 client.js 外逐字节一致（client.js 被注入了探针，单独验）${differing.length === 0 ? '' : `（不一致：${differing.slice(0, 5).join(', ')}）`}`)
check((zippedLib.get('client.js') ?? '').length > 0 && readFileSync(join(pluginInZip, 'lib', 'client.js'), 'utf8').includes(probeToken),
  'client.js 含本次注入的探针（后面靠它判断加载的是不是这一份）')

const allEntries = inventory(unzipped)
const allowedPrefix = `home/profiles/desktop/node_modules/${PLUGIN_NAME}/`
const allowedFiles = new Set([
  '更新说明.txt',
  `vendor/${pluginTarballName(PLUGIN_NAME, version)}`,
])
const stray = [...allEntries.keys()].filter(rel => !rel.startsWith(allowedPrefix) && !allowedFiles.has(rel))
check(stray.length === 0,
  `增量包里只有插件目录、包根 vendor 里的插件 tarball 与更新说明，没有越界文件${stray.length === 0 ? '' : `（越界：${stray.slice(0, 8).join(', ')}）`}`)


cpSync(srcProfile, profile, { recursive: true })
mkdirSync(home, { recursive: true })
check(existsSync(join(profile, 'cordis.patch.yml')), '出厂 profile patch 随 profile 拷贝进了工作目录')
process.env.DSH_HOME = home

const shippedPluginDir = join(srcProfile, 'node_modules', PLUGIN_NAME)

async function boot(label, profileDir = profile) {
  let host
  try {
    host = startPackagedDesktopHost({ runtimeDir, profileDir, env: process.env, timeoutMs: 180_000, gracefulOnly: keep })
  } catch (error) {
    check(false, `${label}：${error instanceof Error ? error.message : String(error)}`)
    return ''
  }
  let ready
  try {
    ready = await host.ready
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    check(false, `${label}：宿主没起来 —— ${message}`)
    console.error(`    stderr: ${host.stderr().trim().slice(0, 600)}`)
    await host.stop()
    return ''
  }
  let bundle = ''
  const index = await fetchHostPath(ready.url, '/index.html', ready.authenticationCookie)
  if (index.status !== 200) {
    check(false, `${label}：/index.html 返回 ${String(index.status)}`)
  } else {
    const html = index.body.toString('utf8')
    const marker = html.indexOf('__DSH_BOOT__')
    if (marker < 0) {
      check(false, `${label}：首页没有 __DSH_BOOT__`)
    } else {
      const braceAt = html.indexOf('{', marker)
      let depth = 0
      let end = -1
      for (let i = braceAt; i < html.length; i += 1) {
        if (html[i] === '{') depth += 1
        else if (html[i] === '}') { depth -= 1; if (depth === 0) { end = i + 1; break } }
      }
      const graph = JSON.parse(html.slice(braceAt, end))
      const entry = graph.entries.find(item => item.id === PLUGIN_NAME)
      if (entry === undefined) {
        check(false, `${label}：boot graph 里没有 ${PLUGIN_NAME}`)
      } else {
        const fetched = await fetchHostPath(ready.url, entry.url, ready.authenticationCookie)
        bundle = fetched.body.toString('utf8')
      }
    }
  }
  await host.stop()
  return bundle
}

const stable = text => text.replace(/&rev=[^\s"'&]+/g, '&rev=X')

console.log('\n[3/4] 三轮启动（出厂 → 覆盖增量包 → 还原出厂）')

const round1 = await boot('第 1 轮 / 出厂')
check(round1 !== '' && !round1.includes(probeToken),
  '第 1 轮：出厂 lib 的 bundle 里没有探针（反向验证 —— 排除「这串本来就在」）')

cpSync(join(unzipped, 'home', 'profiles', 'desktop'), profile, { recursive: true, force: true })
const coveredVersion = JSON.parse(readFileSync(join(profile, 'node_modules', PLUGIN_NAME, 'package.json'), 'utf8')).version
check(coveredVersion === version, `覆盖后 profile 里的插件版本是 ${version}（实际 ${String(coveredVersion)}）`)

const round2 = await boot('第 2 轮 / 覆盖后')
check(round2 !== '' && round2.includes(probeToken),
  '第 2 轮：覆盖后 bundle 里出现探针（覆盖生效，dsh 读的就是这份 lib）')
check(stable(round1) !== stable(round2),
  '第 2 轮 bundle（剥掉 rev 后）与第 1 轮不同（bundle 跟着 lib 重新打包，没有落盘缓存）')

cpSync(shippedPluginDir, join(profile, 'node_modules', PLUGIN_NAME), { recursive: true, force: true })
const round3 = await boot('第 3 轮 / 还原出厂')
check(round3 !== '' && !round3.includes(probeToken),
  '第 3 轮：还原成出厂 lib 后探针消失（反向验证 —— 探针来自覆盖，不是残留）')
check(stable(round3) === stable(round1),
  '第 3 轮 bundle（剥掉 rev 后）与第 1 轮一致（打包是确定性的，「不同」不是随机噪声）')

console.log('  · 提示：chunk 文件名带内容哈希，覆盖后旧 chunk 会留在 lib/ 里（不参与加载，属正常）')


if (args.includes('--in-place')) {
  console.log('\n[3.5] 原地覆盖（真实用户操作：把增量包解压到便携包根目录）')
  console.log(`  ⚠ 这一步会真的改动 ${packageRoot}（覆盖后还原），该目录此后不再「刚解压没启动过」`)

  const factoryBackup = join(scratch, 'factory-plugin')
  cpSync(shippedPluginDir, factoryBackup, { recursive: true })

  process.env.DSH_HOME = join(packageRoot, 'home')
  const beforeBoot = await boot('原地 / 覆盖前（用包内 home 启动）', srcProfile)
  check(beforeBoot !== '' && !beforeBoot.includes(probeToken), '原地覆盖前：出厂 lib 的 bundle 没有探针')
  check(existsSync(join(packageRoot, 'home', 'storages', 'workspace.json')),
    `home\\storages\\workspace.json 已生成（这确实是个「用过」的包，保全断言才有意义）`)

  const snapshotHome = () => {
    const out = new Map()
    for (const [rel, hash] of inventory(join(packageRoot, 'home'))) {
      if (!rel.startsWith(`profiles/desktop/node_modules/${PLUGIN_NAME}/`)) out.set(rel, hash)
    }
    return out
  }
  const homeBefore = snapshotHome()
  const manifestBefore = createHash('sha256').update(readFileSync(join(srcProfile, 'package.json'))).digest('hex')

  const expanded = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${packageRoot}' -Force`],
    { encoding: 'utf8' },
  )
  const coveredByPwsh = existsSync(join(srcProfile, 'node_modules', PLUGIN_NAME, 'package.json'))
    && JSON.parse(readFileSync(join(srcProfile, 'node_modules', PLUGIN_NAME, 'package.json'), 'utf8')).version === version
  if (!coveredByPwsh) {
    console.log(`  · Expand-Archive 未达成（exit=${String(expanded.status)}），退化到桌面仓解压脚本`)
    const fallback = spawnSync('python', [join(ROOT, '../dsh-portable/scripts/unzip-portable.py'), '--zip', zipPath, '--dir', packageRoot], { encoding: 'utf8' })
    console.log((fallback.stdout ?? '').trim())
  } else {
    console.log(`  · Expand-Archive 覆盖成功（exit=${String(expanded.status)}）`)
  }

  const homeAfter = snapshotHome()
  const changed = [...homeBefore.entries()].filter(([rel, hash]) => homeAfter.get(rel) !== hash).map(([rel]) => rel)
  const lost = [...homeBefore.keys()].filter(rel => !homeAfter.has(rel))
  check(lost.length === 0, `覆盖后 home 里原有 ${String(homeBefore.size)} 个文件一个没少${lost.length === 0 ? '' : `（少了：${lost.slice(0, 8).join(', ')}）`}`)
  check(changed.length === 0, `覆盖后这些文件 byte-for-byte 未变（会话 / 设置 / 凭据安全）${changed.length === 0 ? '' : `（变了：${changed.slice(0, 8).join(', ')}）`}`)
  check(createHash('sha256').update(readFileSync(join(srcProfile, 'package.json'))).digest('hex') === manifestBefore,
    'profile 的 package.json 没被动（用户自己装的插件登记不会被抹）')

  const afterBoot = await boot('原地 / 覆盖后（用包内 home 启动）', srcProfile)
  check(afterBoot !== '' && afterBoot.includes(probeToken),
    '原地覆盖后：bundle 出现探针（走真实解压动作也一样生效）')

  rmSync(join(srcProfile, 'node_modules', PLUGIN_NAME), { recursive: true, force: true })
  cpSync(factoryBackup, join(srcProfile, 'node_modules', PLUGIN_NAME), { recursive: true })
  console.log('  · 已把插件目录还原成出厂态（从覆盖前的备份拷回，chunk 残骸一并清掉）')
}


console.log('\n[4/4] 结论')
if (failures === 0) {
  console.log('✅ 增量更新包可独立分发：只换 home\\profiles\\desktop\\node_modules\\<插件> 即生效，'
    + 'dsh 启动时不重装、不联网、无 bundle 缓存。')
} else {
  console.log(`❌ ${String(failures)} 项失败 —— 增量包不能发（最常见原因：上游引入了 bundle 缓存，或插件入口路径变了）。`)
}

if (keep) console.log(`临时目录保留：${scratch}`)
else rmSync(scratch, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
