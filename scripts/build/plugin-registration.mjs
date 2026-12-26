import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const SPEC_PREFIX = 'file:../../../vendor/'

export function pluginTarballName(pluginName, version) {
  return `${pluginName}-${version}.tgz`
}

export function pluginFileSpec(pluginName, version) {
  return `${SPEC_PREFIX}${pluginTarballName(pluginName, version)}`
}

export function isPluginFileSpec(spec, pluginName, version) {
  return spec === pluginFileSpec(pluginName, version)
}

export function inspectPluginTarball(tarballPath) {
  const result = spawnSync('python', ['-c',
    'import hashlib,json,sys,tarfile\n'
    + 't = tarfile.open(sys.argv[1]); names = set(t.getnames())\n'
    + 'print(json.dumps({\n'
    + '  "version": json.loads(t.extractfile("package/package.json").read())["version"],\n'
    + '  "hasIndex": "package/lib/index.js" in names,\n'
    + '  "hasPatch": "package/cordis.patch.yml" in names,\n'
    + '  "hasFakeLlm": any(n.startswith("package/lib/fake-llm") for n in names),\n'
    + '  "indexSha": hashlib.sha256(t.extractfile("package/lib/index.js").read()).hexdigest(),\n'
    + '}))', tarballPath], { encoding: 'utf8' })
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim() || (result.error instanceof Error ? result.error.message : '未知错误')
    throw Error(`插件 tarball 读不出来（${tarballPath}）：${detail}`)
  }
  return JSON.parse(result.stdout)
}

export function checkPluginRegistration({ root, pluginName, version, profileManifest, profileDir: explicitProfileDir }) {
  const problems = []
  const tarballName = pluginTarballName(pluginName, version)
  const tarballPath = join(root, 'vendor', tarballName)
  const expected = pluginFileSpec(pluginName, version)
  const registered = profileManifest?.dependencies?.[pluginName]
  const profileDir = explicitProfileDir ?? join(root, 'home', 'profiles', 'desktop')

  if (!existsSync(tarballPath)) {
    problems.push(`出厂包缺少插件 tarball：vendor/${tarballName}`)
    return { tarballName, tarballPath, expected, info: undefined, problems }
  }
  if (registered !== expected) {
    problems.push(`本插件登记必须是 ${expected}（实际：${String(registered)}）`)
    return { tarballName, tarballPath, expected, info: undefined, problems }
  }
  const resolved = resolve(profileDir, registered.slice('file:'.length))
  if (resolved !== resolve(tarballPath)) {
    problems.push(`登记的相对路径没指到包内 tarball：解析为 ${resolved}，实际应为 ${resolve(tarballPath)}`)
  }

  let info
  try {
    info = inspectPluginTarball(tarballPath)
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error))
    return { tarballName, tarballPath, expected, info: undefined, problems }
  }
  if (info.version !== version) problems.push(`tarball 内版本是 ${String(info.version)}，与发布版本 ${version} 不一致`)
  if (!info.hasIndex || !info.hasPatch) {
    problems.push('tarball 缺 lib/index.js 或 cordis.patch.yml（残包：装上去会缺 ptc patch）')
  }
  if (info.hasFakeLlm) problems.push('tarball 含 fake-llm 测试模块')

  const shippedIndex = join(profileDir, 'node_modules', pluginName, 'lib', 'index.js')
  if (existsSync(shippedIndex)) {
    const sha = createHash('sha256').update(readFileSync(shippedIndex)).digest('hex')
    if (sha !== info.indexSha) {
      problems.push('tarball 与出厂 node_modules 的 lib/index.js 不一致（两条生成路径已分叉，重装会换掉插件代码）')
    }
  }

  return { tarballName, tarballPath, expected, info, problems }
}
