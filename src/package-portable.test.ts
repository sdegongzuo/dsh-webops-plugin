/** 保留式打包实跑：只创建唯一测试目录，保留全部文件，不调用删除分支。 */
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('../scripts/package-portable.mjs', import.meta.url))
const tarballScript = fileURLToPath(new URL('../scripts/package-plugin-tarball.mjs', import.meta.url))
const updateScript = fileURLToPath(new URL('../scripts/package-plugin-update.mjs', import.meta.url))
const zipper = fileURLToPath(new URL('../scripts/zip-stage.py', import.meta.url))
const desktopVersionScript = fileURLToPath(new URL('../scripts/desktop-release-version.mjs', import.meta.url))
const releasePortableScript = fileURLToPath(new URL('../scripts/package-release-portable.mjs', import.meta.url))
const verifyReleaseScript = fileURLToPath(new URL('../scripts/verify-release-portable.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

describe('便携实例的构建接线', () => {
  it('两个出货入口共用桌面启动器，构建补丁包含全局目录隔离', () => {
    for (const file of ['package-desktop-portable.mjs', 'package-release-portable.mjs']) {
      const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8')
      expect(source).toMatch(/writePortableLauncher\((?:stage|STAGE), exe\)/u)
    }
    const patch = readFileSync(new URL('../docs/harness-desktop-build.patch', import.meta.url), 'utf8')
    expect(patch).toContain('configurePortableData(app, process.execPath, process.env)')
    for (const key of ['DSH_AGENTS_HOME', 'DSH_TEMP_DIR', 'DSH_BROWSER_USER_DATA_DIR', 'sessionData', 'crashDumps']) {
      expect(patch).toContain(`${key}:`)
    }
  })
})
const localPaths = await import(new URL('../scripts/local-env.mjs', import.meta.url).href) as {
  buildRoot(): string
}
const registration = await import(new URL('../scripts/plugin-registration.mjs', import.meta.url).href) as {
  pluginFileSpec(pluginName: string, version: string): string
  pluginTarballName(pluginName: string, version: string): string
}
const testRoot = join(localPaths.buildRoot(), 'package-test-evidence')
if (process.platform === 'win32' && !/^D:[\\/]/i.test(testRoot)) {
  throw new Error('保留式打包测试需要将 DSH_DESKTOP_BUILD_ROOT 配置到 D 盘，拒绝向其他盘写入测试文件')
}

function fixture(skipAsset?: string) {
  mkdirSync(testRoot, { recursive: true })
  const root = mkdtempSync(join(testRoot, 'webops-package-keep-'))
  const lib = join(root, 'lib')
  mkdirSync(join(lib, 'browser-electron'), { recursive: true })
  mkdirSync(join(lib, 'fake-llm'), { recursive: true })
  for (const name of ['index.js', 'client.js']) writeFileSync(join(lib, name), `// ${name}\n`)
  for (const name of ['host.cjs', 'child-environment.cjs', 'action-overlay.cjs', 'action-overlay.html', 'tabbar.html', 'tabbar-preload.cjs',
    'video-download-config.cjs', 'video-download-history.cjs', 'video-download-manager.cjs', 'video-download-panel.html', 'video-download-runner.cjs', 'video-download-target.cjs']) {
    if (name === skipAsset) continue
    writeFileSync(join(lib, 'browser-electron', name), `测试资产 ${name}`)
  }
  writeFileSync(join(lib, 'fake-llm', 'index.js'), '测试模型不应出货')
  return { root, lib, stage: join(root, 'stage') }
}

function pack(lib: string, stage: string, out: string) {
  return spawnSync(process.execPath, [script, '0.2.13', '--lib-dir', lib,
    '--stage-root', stage, '--keep-stage', '--out', out], { encoding: 'utf8' })
}

describe('每次发布的完整便携包', () => {
  it('发布门禁实际拒绝错版本、损坏运行时和出厂用户凭据', () => {
    const data = fixture()
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const runtime = join(data.root, 'app', 'resources', 'dsh')
    mkdirSync(runtime, { recursive: true })
    mkdirSync(join(data.root, 'home'), { recursive: true })
    const manifest = join(data.root, 'release-manifest.json')
    writeFileSync(manifest, JSON.stringify({ pluginVersion: '错误版本', dshVersion: '0.2.1-rc.2' }))
    const bytes = Buffer.from('原始内容')
    writeFileSync(join(runtime, 'entry.js'), '损坏内容')
    writeFileSync(join(runtime, 'desktop-runtime.json'), JSON.stringify({
      platform: 'win32', arch: 'x64', release: { version: '0.2.1-rc.2' },
      files: [{ path: 'entry.js', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }],
    }))
    const run = () => spawnSync(process.execPath, [verifyReleaseScript, '--dir', data.root], { encoding: 'utf8' })
    const version = run()
    expect(version.status).toBe(1)
    expect(version.stderr).toContain('插件版本与发布源码不一致')
    writeFileSync(manifest, JSON.stringify({ pluginVersion: pkg.version, dshVersion: '0.2.1-rc.2' }))
    const corrupt = run()
    expect(corrupt.status).toBe(1)
    expect(corrupt.stderr).toContain('运行时完整性失败')
    writeFileSync(join(runtime, 'entry.js'), bytes)
    writeFileSync(join(data.root, 'home', '.credentials.yaml'), '测试凭据不能进入出厂包')
    const credentials = run()
    expect(credentials.status).toBe(1)
    expect(credentials.stderr).toContain('出厂包含用户数据')
  })

  it('发布门禁拒绝缺少启动器或启动器损坏的解压目录', () => {
    const data = fixture()
    const run = () => spawnSync(process.execPath, [verifyReleaseScript, '--dir', data.root, '--require-launcher'], { encoding: 'utf8' })
    const missing = run()
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain('便携包缺少启动器')
    writeFileSync(join(data.root, 'DeepSeek Harness.exe'), '损坏的启动器')
    const corrupt = run()
    expect(corrupt.status).toBe(1)
    expect(corrupt.stderr).toContain('便携启动器不是 Windows 图形程序')
  })
  it('真实组装生产插件和出厂 home，拒绝覆盖与宿主版本不匹配', async () => {
    const data = fixture()
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const pluginZip = join(data.root, 'current-plugin.zip')
    const packed = spawnSync(process.execPath, [script, pkg.version, '--lib-dir', data.lib,
      '--stage-root', data.stage, '--keep-stage', '--out', pluginZip], { encoding: 'utf8' })
    expect(packed.status, packed.stderr).toBe(0)
    const app = join(data.root, 'app')
    const runtime = join(app, 'resources', 'dsh')
    mkdirSync(runtime, { recursive: true })
    const descriptor = join(runtime, 'desktop-runtime.json')
    const startup = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-web-app', 'lib')
    mkdirSync(startup, { recursive: true })
    writeFileSync(join(startup, 'startup.js'), 'const WEB_STARTUP_SERVICE = "webStartup";\n')
    // 组装脚本会调 vendor-compatibility 求精确版本豁免，而真实现是**动态 import 随包运行的
    // app-boot**（判定与宿主同一份字节）。夹具里的运行时是假的，所以这里放一个「全都满足」的
    // 桩：豁免的判定语义与写入格式由 vendor-compatibility.test.ts 管，是否需要豁免由
    // verify-release-portable 用真 app-boot 在真包上验。这里只保证组装流程跑得通。
    const appBoot = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib')
    mkdirSync(appBoot, { recursive: true })
    writeFileSync(join(appBoot, 'index.js'),
      'export function evaluatePluginCompatibility() { return undefined }\nexport function validatePluginVersionExemption() {}\n')
    // 打包脚本会拿这个版本去比对插件声明的 peerDependencies（package-release-portable.mjs），
    // 所以夹具必须跟 package.json 的 DSH peer 同源；升上游时这两处一起改。
    writeFileSync(descriptor, JSON.stringify({ release: { version: '0.3.0-alpha.1' } }))
    copyFileSync(process.execPath, join(app, 'DeepSeek Harness.exe'))
    writeFileSync(join(app, 'debug.log'), '运行时日志不出货')
    const preservedInputs = ['locales/en-US.pak', 'locales/zh-CN.pak', 'locales/ja.pak',
      'resources/runtime/pnpm/index.js', 'resources/runtime/primary-runtime/dependencies/pnpm/index.js']
    for (const path of preservedInputs) {
      mkdirSync(join(app, path, '..'), { recursive: true })
      writeFileSync(join(app, path), '只读输入')
    }
    const out = join(data.root, 'full.zip')
    // 2026-11-19 起组装脚本要求携带插件不可变 tarball（出厂 profile 用它做 file: 登记，
    // 避免 install_bundle 全量解析本地包时对 registry 404）。用同一份 fixture lib 真打一份。
    const sourceTgz = join(data.root, `dsh-webops-plugin-${pkg.version}.tgz`)
    const tarball = spawnSync(process.execPath, [tarballScript, '--lib-dir', data.lib,
      '--version', pkg.version, '--stage-root', data.stage, '--out', sourceTgz], { encoding: 'utf8' })
    expect(tarball.status, tarball.stderr).toBe(0)
    // 完整装配可能超过一分钟，等待子进程时保留测试 worker 的消息循环。
    const run = (target: string) => execFileAsync(process.execPath, [releasePortableScript,
      '--app', app, '--plugin-zip', pluginZip, '--plugin-tgz', sourceTgz, '--version', pkg.version,
      '--stage-root', data.stage, '--out', target], { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' }, timeout: 165_000 })
    await run(out)
    const inspected = spawnSync('python', ['-c',
      'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({"bad":z.testzip(),"names":z.namelist(),"manifest":json.loads(z.read("release-manifest.json")),"profile":json.loads(z.read("home/profiles/desktop/package.json"))}))', out], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    expect(inspected.status, inspected.stderr).toBe(0)
    const zip = JSON.parse(inspected.stdout)
    expect(zip.bad).toBeNull()
    expect(zip.names).toContain('DeepSeek Harness.exe')
    expect(zip.names).not.toContain('启动.cmd')
    expect(zip.names).toContain('.env.local.example')
    expect(zip.names).not.toContain('.env.local')
    const extractLauncher = spawnSync('python', ['-c',
      'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extract("DeepSeek Harness.exe",sys.argv[2])', out, data.root], { encoding: 'utf8' })
    expect(extractLauncher.status, extractLauncher.stderr).toBe(0)
    const report = join(data.root, 'launcher-report.json')
    const probe = join(app, 'launch probe.cjs')
    writeFileSync(join(data.root, 'proxy.txt'), 'http://127.0.0.1:7890\n忽略第二行\n')
    writeFileSync(probe, `const fs = require('node:fs')
      const keys = ['DSH_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'GROK_BUILD_CLIENT_VERSION', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']
      fs.writeFileSync(${JSON.stringify(`${report}.pending`)}, JSON.stringify({
        args: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(keys.map(key => [key, process.env[key]])),
      }))
      fs.renameSync(${JSON.stringify(`${report}.pending`)}, ${JSON.stringify(report)})`)
    const forwardedArgs = ['', '带空格的路径\\', '含有"引号', '反斜杠\\\n']
    const launch = spawnSync(join(data.root, 'DeepSeek Harness.exe'), [probe, ...forwardedArgs], {
      cwd: data.stage, timeout: 15_000, encoding: 'utf8',
      env: { ...process.env, DSH_HOME: data.stage, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--invalid-launch-test-option' },
    })
    expect(launch.status, launch.error?.message ?? launch.stderr).toBe(0)
    await expect.poll(() => existsSync(report), { timeout: 10_000 }).toBe(true)
    expect(JSON.parse(readFileSync(report, 'utf8'))).toEqual({
      args: forwardedArgs,
      cwd: app,
      env: {
        DSH_HOME: join(data.root, 'home'), HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1,::1,deepseek.com,copilot.tencent.com,tencentbuddy.com,workbuddy.cn,codebuddy.cn',
        GROK_BUILD_CLIENT_VERSION: '1.0.13',
      },
    })
    for (const path of preservedInputs) expect(readFileSync(join(app, path), 'utf8')).toBe('只读输入')
    expect(zip.names).toContain('app/locales/en-US.pak')
    expect(zip.names).toContain('app/locales/zh-CN.pak')
    expect(zip.names).toContain('app/resources/runtime/primary-runtime/dependencies/pnpm/index.js')
    expect(zip.names).not.toContain('app/locales/ja.pak')
    expect(zip.names).not.toContain('app/resources/runtime/pnpm/index.js')
    expect(zip.manifest).toEqual({ pluginVersion: pkg.version, dshVersion: '0.3.0-alpha.1' })
    // 2026-10-18 起出厂默认追加 5 个实验性 bundle（FACTORY_EXPERIMENTAL_BUNDLES，
    // 见 scripts/package-release-portable.mjs）；2026-11-19 起 Grok 订阅接入从
    // dsh-llm-xai-oauth 换成 dsh-coding-subscription-oauth（前者与原生 xai 抢路由，
    // 后者注册独立的 grok-build 路由），这里故意硬编码，钉住意外变动。
    expect(zip.profile.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app',
      'dsh-webops-plugin', 'dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy',
      'dsh-coding-subscription-oauth',
      '@deepseek-ai/dsh-experimental-auto-review',
      '@deepseek-ai/dsh-experimental-tool-worktree',
      '@deepseek-ai/dsh-experimental-terminal-bundle',
      '@deepseek-ai/dsh-experimental-session-search'])
    const vendorManifest = JSON.parse(readFileSync(new URL('../vendor/plugins/manifest.json', import.meta.url), 'utf8'))
    const vendorVersion = (name: string) => vendorManifest.plugins
      .find((plugin: { name: string }) => plugin.name === name).version
    expect(zip.profile.dependencies['dsh-better-sidebar']).toBe(vendorVersion('dsh-better-sidebar'))
    // 本插件必须登记为 file: 相对路径并随包携带不可变 tarball —— 精确版本登记会让
    // install_bundle（profile 里的 pnpm add 全量解析）对未发布的本地包 404（2026-11-19 实测）。
    const tarballName = registration.pluginTarballName('dsh-webops-plugin', pkg.version)
    const spec = registration.pluginFileSpec('dsh-webops-plugin', pkg.version)
    expect(zip.profile.dependencies['dsh-webops-plugin']).toBe(spec)
    expect(zip.names).toContain(`vendor/${tarballName}`)
    // 光比字符串不够（期望值与写入方是同一份字面量，一起写错会一起通过）：按 POSIX 语义
    // 从 profile 目录解析这条相对登记，解析结果必须正好命中 zip 里的那份 tgz —— 层级写错
    //（多一层或少写一个 ..）在这里就会红。
    const resolvedInZip = posix.normalize(posix.join('home/profiles/desktop', spec.slice('file:'.length)))
    expect(resolvedInZip).toBe(`vendor/${tarballName}`)
    expect(zip.names).toContain(resolvedInZip)
    const shipped = spawnSync('python', ['-c',
      'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.read("home/profiles/desktop/node_modules/dsh-better-sidebar/lib/index.js").decode())', out], { encoding: 'utf8' })
    expect(shipped.status, shipped.stderr).toBe(0)
    // 0.33.0 起上游自己兼容 DSH 0.2.3：栅栏依次尝试 requestRejection →
    // connection.authentication 的 admit → connection.admit，物化阶段不再改源码、不落回执。
    expect(shipped.stdout).toContain('"connection",')
    expect(shipped.stdout).toContain('requestRejection.call(connection, req)')
    expect(shipped.stdout).toContain('if (typeof admit === "function") return admitted(admit.call(connection, req));')
    expect(shipped.stdout).not.toContain('const fence = (req) => ctx.connection.requestRejection(req) === void 0;')
    expect(shipped.stdout).not.toContain('ctx.get("webRuntime")?.trustedHosts ?? []')
    // DSH 0.2.3-alpha.4 起 dsh-session 的 ./surface 子路径被移除，0.33.0 顶部那条子路径导入
    // 会让整层 import 直接抛 ERR_PACKAGE_PATH_NOT_EXPORTED（fiber 静默不激活）。物化阶段套
    // sidebar-surface-migration-alpha4-v1 把它拆成两条根导入，所以要断言**改动真的进了包**，
    // 而不是断言「没动过」——上游 PR #1331 发版后该补丁会自动变 unchanged。
    expect(shipped.stdout).not.toContain('@deepseek-ai/dsh-session/surface')
    expect(shipped.stdout).toContain('import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";')
    expect(shipped.stdout).toContain('import { foldSurface } from "@deepseek-ai/dsh-session-store";')
    // 回执随包出货（与 coding-oauth 的两个补丁同口径）：它是「这处改动为什么存在」的唯一
    // 机上记录，删掉只会让人下次升级时无从判断该不该重打。
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-better-sidebar/dsh-host-compatibility.json')
    // 夹具里所有插件都判满足，所以出厂 profile 不该出现豁免文件 —— 别让「有 exemptions」变成常态。
    expect(zip.names).not.toContain('home/profiles/desktop/compatibility.json')
    for (const name of ['dsh-webops-plugin', 'dsh-context', 'dsh-better-sidebar', 'dsh-connect-workbuddy']) {
      expect(zip.names).toContain(`home/profiles/desktop/node_modules/${name}/package.json`)
    }
    expect(zip.profile.dependencies['dsh-connect-workbuddy']).toBe(vendorVersion('dsh-connect-workbuddy'))
    // 新插件沿用 workbuddy-runtime.lock.json 的隔离运行时（pi-ai 及其传递依赖）。
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-connect-workbuddy/node_modules/@earendil-works/pi-ai/package.json')
    expect(zip.names).toContain('home/profiles/desktop/node_modules/dsh-connect-workbuddy/node_modules/openai/package.json')
    // UI 补丁（workbuddy-context-300k-v1）必须真的进包：光有 manifest 登记不算数，
    // 判据是包内 client bundle 里那段 300K 档，以及物化阶段留下的回执。
    // 只验「登记了」会让登记与实际脱节的包一路绿到用户机器上。
    const shippedClient = spawnSync('python', ['-c',
      'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); '
        + 'print(z.read("home/profiles/desktop/node_modules/dsh-connect-workbuddy/lib/client.js").decode())', out], { encoding: 'utf8' })
    expect(shippedClient.status, shippedClient.stderr).toBe(0)
    expect(shippedClient.stdout).toContain('children: "300K"')
    expect(shippedClient.stdout).toContain('model.nativeContextWindow > 3e5 ?')
    // 缺省预算必须已经改成 300K 封顶，而不是仍返回原生窗口。
    expect(shippedClient.stdout).toContain('const fallback = Math.min(nativeContextWindow, 3e5);')
    const shippedReceipt = spawnSync('python', ['-c',
      'import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); '
        + 'print(z.read("home/profiles/desktop/node_modules/dsh-connect-workbuddy/dsh-host-compatibility.json").decode())', out], { encoding: 'utf8' })
    expect(shippedReceipt.status, shippedReceipt.stderr).toBe(0)
    expect(JSON.parse(shippedReceipt.stdout).uiPatch).toBe('workbuddy-context-300k-v1')
    // SDK 含 credential-provider 和 conversations API；用户数据按 home 根目录识别。
    expect(zip.names.some((name: string) => /(?:^|\/)(?:fake-llm|debug\.log)(?:\/|$)/.test(name)
      || /^home\/(?:\.credentials\.yaml|credentials|sessions|storages|conversations)(?:\/|$)/.test(name))).toBe(false)
    const digest = () => createHash('sha256').update(readFileSync(out)).digest('hex')
    const before = digest()
    await expect(run(out)).rejects.toMatchObject({ code: 1 })
    expect(digest()).toBe(before)
    writeFileSync(descriptor, JSON.stringify({ release: { version: '0.2.1-alpha.1' } }))
    await expect(run(join(data.root, 'incompatible.zip'))).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining('peerDependencies'),
    })
    expect(readdirSync(data.root)).not.toContain('incompatible.zip')
    // 2026-11-19：随包 Grok 插件换成 dsh-coding-subscription-oauth（0.8.8）后本用例从
    // 约 40s 涨到约 74s，越过原 60_000ms。这是真实体量差而非逻辑变慢：旧插件
    // dsh-llm-xai-oauth 是 60KB 级纯后端包，新插件解包后 187 文件 / 10.12 MB（含 136 个
    // lib 与 source map），组装每轮都要解出它、写进 profile 再压缩。故显式放宽，
    // 不靠机器变快碰运气；若将来继续显著变慢，先查是不是又多了一个大插件，
    // 而不是继续加这个数字。
  }, 180_000)
})

describe('纯插件包保留模式的真实 ZIP', () => {
  it('桌面包版本读取实际 DSH 清单，错误预期与缺失版本均拒绝', () => {
    const data = fixture()
    const runtime = join(data.root, 'app', 'resources', 'dsh')
    mkdirSync(runtime, { recursive: true })
    const descriptor = join(runtime, 'desktop-runtime.json')
    writeFileSync(descriptor, JSON.stringify({ release: { version: '0.2.1-alpha.1' } }))
    const run = (expected: string) => spawnSync(process.execPath, [desktopVersionScript,
      '--app', join(data.root, 'app'), '--expected', expected], { encoding: 'utf8' })
    expect(run('0.2.15').status).toBe(1)
    const result = run('0.2.1-alpha.1')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('0.2.1-alpha.1')
    writeFileSync(descriptor, JSON.stringify({ release: {} }))
    expect(run('0.2.1-alpha.1').status).toBe(1)
    expect(run('0.2.1-alpha.1').stderr).toContain('拒绝回退到插件版本')
  })
  it.each([script, updateScript, tarballScript])('遗漏 --lib-dir 时写入前拒绝：%s', (target) => {
    const data = fixture()
    const before = readdirSync(data.root)
    const result = spawnSync(process.execPath, [target, '--stage-root', data.stage,
      '--keep-stage', '--out', join(data.root, '未执行.zip')], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--lib-dir 必须显式指定')
    expect(readdirSync(data.root)).toEqual(before)
  })
  it('插件 tarball 拒绝覆盖既有产物，且失败后原文件字节不变', () => {
    const data = fixture()
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const out = join(data.root, `dsh-webops-plugin-${pkg.version}.tgz`)
    writeFileSync(out, '既有产物不能被动')
    const result = spawnSync(process.execPath, [tarballScript, '--lib-dir', data.lib,
      '--version', pkg.version, '--stage-root', data.stage, '--out', out], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('目标已存在')
    expect(readFileSync(out, 'utf8')).toBe('既有产物不能被动')
  })

  it.each(['host.cjs', 'child-environment.cjs', 'action-overlay.cjs', 'action-overlay.html', 'tabbar.html', 'tabbar-preload.cjs',
    'video-download-config.cjs', 'video-download-history.cjs', 'video-download-manager.cjs', 'video-download-panel.html', 'video-download-runner.cjs', 'video-download-target.cjs'])
  ('缺少 %s 时在打包前拒绝', (asset) => {
    const data = fixture(asset)
    const result = pack(data.lib, data.stage, join(data.root, 'incomplete.zip'))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(asset)
    expect(readdirSync(data.root)).toEqual(['lib'])
  })
  it('创建缺失父目录，保留含单引号路径的完整生产载荷，并拒绝覆盖', () => {
    const data = fixture()
    const out = join(data.root, "新目录'带引号", 'plugin.zip')
    const result = pack(data.lib, data.stage, out)
    expect(result.status, result.stderr).toBe(0)
    const inspected = spawnSync('python', ['-c',
      'import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({"bad":z.testzip(),"names":z.namelist(),"pkg":json.loads(z.read("package.json")),"asset":z.read("lib/browser-electron/tabbar.html").decode("utf-8")},ensure_ascii=True))',
      out], { encoding: 'utf8' })
    expect(inspected.status, inspected.stderr).toBe(0)
    const zip = JSON.parse(inspected.stdout) as {
      bad: string | null
      names: string[]
      pkg: { exports: Record<string, unknown>; devDependencies?: unknown; scripts?: unknown }
      asset: string
    }
    expect(zip.bad).toBeNull()
    expect(zip.names).toContain('INSTALL.md')
    expect(zip.names).toContain('package.json')
    expect(zip.names.some(name => name.startsWith('home/') || name.startsWith('app/'))).toBe(false)
    expect(zip.asset).toBe('测试资产 tabbar.html')
    expect(zip.names.some(name => name.startsWith('lib/fake-llm/'))).toBe(false)
    expect(zip.pkg.exports).not.toHaveProperty('./fake-llm')
    expect(zip.pkg.devDependencies).toBeUndefined()
    expect(zip.pkg.scripts).toBeUndefined()
    const installed = join(data.root, 'desktop', 'home', 'profiles', 'desktop', 'node_modules', 'dsh-webops-plugin')
    mkdirSync(join(installed, 'lib'), { recursive: true })
    const profile = join(data.root, 'desktop', 'home', 'profiles', 'desktop', 'package.json')
    writeFileSync(profile, '用户插件登记哨兵')
    writeFileSync(join(installed, 'lib', 'old-chunk.js'), '旧 chunk 保留哨兵')
    const extracted = spawnSync('python', ['-c',
      'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', out, installed], { encoding: 'utf8' })
    expect(extracted.status, extracted.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version).toBe('0.2.13')
    expect(readFileSync(profile, 'utf8')).toBe('用户插件登记哨兵')
    expect(readFileSync(join(installed, 'lib', 'old-chunk.js'), 'utf8')).toBe('旧 chunk 保留哨兵')
    const before = createHash('sha256').update(readFileSync(out)).digest('hex')
    const stages = readdirSync(data.stage)
    const refused = pack(data.lib, data.stage, out)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('目标已存在')
    expect(createHash('sha256').update(readFileSync(out)).digest('hex')).toBe(before)
    expect(readdirSync(data.stage)).toEqual(stages)
    expect(stages).toHaveLength(1)
  })

  it('缺少参数值时明确拒绝，不回退到旧 lib', () => {
    const result = spawnSync(process.execPath, [script, '--lib-dir', '--keep-stage'], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--lib-dir 缺少路径值')
  })

  it('压缩器自身也保护既有 ZIP，不依赖上游预检查', () => {
    const data = fixture()
    const out = join(data.root, 'existing.zip')
    writeFileSync(out, '既有产物哨兵')
    const result = spawnSync('python', [zipper, '--stage', data.lib, '--out', out, '--no-overwrite'], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('目标已存在')
    expect(readFileSync(out, 'utf8')).toBe('既有产物哨兵')
  })
})
