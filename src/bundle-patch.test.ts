/**
 * 出货 patch 的守卫测试。
 *
 * 2026-09-14 事故：`cordis.patch.yml` 里带着 keyless 验证用的 `fake-llm` 行一起发版，
 * 而这个插件的 `llm/stream` 监听器在 waterfall 里不调 `next()` —— 装上它的每个用户的
 * 真实对话都会被替换成脚本回放。类型检查、单测、CI 构建**全都不会**发现这种事：
 * 那一行是「合法配置」，插件也是「合法加载」。
 *
 * 2026-09-15 又添一例同类事故：`browser-electron` 那一行**在**，但它该有的 `config`
 * 没了 —— provider 于是从不参与选择，`webpage_open` 落到桌面端的死路上，症状就是
 * 「没法打开新的窗口」。同样是「合法配置、合法加载、测试全绿」。
 *
 * 所以这里直接对**文件内容**断言三件事：
 *   1. 出货 patch 里绝不能出现会接管 llm/stream 的行；
 *   2. 开发专用 overlay 里必须还留着那一行 —— 否则 keyless 验证链路会静默失效；
 *   3. 关键行必须带齐它该有的 config（`rowBlock`，专治「行在、config 没了」）。
 *
 * 断言的是文本而不是「行为」，因为「行为」要跑起整个桌面端才能观察，而「文本」在
 * 每次 `pnpm test` 里就能拦住。
 */
import { readFileSync } from 'node:fs'
import * as nodePath from 'node:path'
import { runInNewContext } from 'node:vm'
import { ModuleKind, transpileModule } from 'typescript'
import { describe, expect, it } from 'vitest'

/** 会改变用户真实对话行为的插件名（不是「调试工具」，是「出厂即劫持」）。 */
const HIJACKERS = ['fake-llm', 'llm-replay', 'mock-llm']

/** 取 `spawn(node, [...], {…})` 的实参数组原文（截到 `], {` 为止，不含选项对象）。 */
function spawnArgvBlock(source: string, near: string): string {
  const at = source.indexOf(near)
  if (at === -1) return ''
  const open = source.indexOf('[', at)
  if (open === -1) return ''
  const close = source.indexOf('], {', open)
  if (close === -1) return ''
  return source.slice(open, close)
}

function readRepoFile(name: string): string {
  return readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
}

/**
 * 去掉 YAML 注释行后的「有效内容」。
 *
 * 必须剥注释：出货 patch 的注释里**明确写着**「fake-llm 故意不在这里」，直接对全文断言
 * 会被这段解释误伤 —— 守卫测试自己先炸，是最容易被顺手删掉的那种测试。
 */
function yamlBody(text: string): string {
  return text.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')
}

/**
 * 取出 `near` 附近那个 `join(...)` 里的字符串字面量参数。
 *
 * 只认引号段、不认注释：注释里写 `primary-runtime` 不能让这条变绿。
 * 优先取锚点**之后**的 join（赋值即 join 的写法）；没有再回看锚点之前
 * （join 赋给临时变量、再写 `DSH_PTC_NODE = existsSync(...)` 的写法）。
 */
function joinStringArgs(source: string, near: string): string[] {
  const at = source.indexOf(near)
  if (at === -1) return []
  const forward = source.slice(at, at + 800)
  const backward = source.slice(Math.max(0, at - 800), at)
  // 补丁文件每行带 `+` 前缀，剥掉再找 join，否则 `,` 和引号被 `+` 隔开。
  const window = (/join\s*\(/.test(forward) ? forward : backward).replace(/^\+/gm, '')
  const joinAt = window.search(/join\s*\(/)
  if (joinAt === -1) return []
  let depth = 0
  let end = joinAt
  for (let i = joinAt; i < window.length; i++) {
    if (window[i] === '(') depth += 1
    else if (window[i] === ')') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  const body = window.slice(joinAt, end + 1)
  // 只收 join 的参数位（前面是 `,` 或 `(`），丢掉 ternary 里的 `'win32'` / `'node.exe'`。
  return [...body.matchAll(/[,(]\s*'([^']+)'/g)].flatMap(match => match[1] === undefined ? [] : [match[1]])
}

function joinCallBody(source: string, near: string): string {
  const at = source.indexOf(near)
  if (at === -1) return ''
  const forward = source.slice(at, at + 800)
  const backward = source.slice(Math.max(0, at - 800), at)
  const window = (/join\s*\(/.test(forward) ? forward : backward).replace(/^\+/gm, '')
  const joinAt = window.search(/join\s*\(/)
  if (joinAt === -1) return ''
  let depth = 0
  for (let i = joinAt; i < window.length; i++) {
    if (window[i] === '(') depth += 1
    else if (window[i] === ')') {
      depth -= 1
      if (depth === 0) return window.slice(joinAt, i + 1)
    }
  }
  return ''
}

function sliceAround(source: string, near: string, radius = 700): string {
  const at = source.indexOf(near)
  if (at === -1) return ''
  return source.slice(Math.max(0, at - radius), at + radius)
}

/** 某一行是否存在于 YAML 有效内容里（整行匹配，避免 `id: browser` 命中 `id: browser-cdp`）。 */
function hasRow(body: string, id: string): boolean {
  return body.split('\n').some(line => line.trim().replace(/^-\s+/u, '') === `id: ${id}`)
}

/**
 * 取某个 `id:` 行的**完整块**（含它下面的 `config:` 子树），到下一个列表项为止。
 *
 * 用来断言「这一行不只存在，还带着该有的 config」—— 2026-09-15 的事故正是
 * 「行在、config 没了」：`hasRow` 是绿的，而窗口就是开不出来。
 */
function rowBlock(body: string, id: string): string {
  const lines = body.split('\n')
  // 同一 id 可能出现两次（insert 里的行 + 后面的顶层覆盖条目），config 断言要的是
  // **最后**那个 —— 顶层覆盖永远写在文件更靠后的位置（本文件自己的惯例，上游也是）。
  const start = lines.findLastIndex(line => line.trim().replace(/^-\s+/u, '') === `id: ${id}`)
  if (start === -1) return ''
  const rest = lines.slice(start + 1)
  const end = rest.findIndex(line => line.trimStart().startsWith('- '))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

describe('出货 patch（cordis.patch.yml）', () => {
  const body = yamlBody(readRepoFile('cordis.patch.yml'))

  it('install 的每一行都不是 llm/stream 劫持器', () => {
    for (const name of HIJACKERS) {
      expect(body, `出货 patch 里出现了 ${name}：它会接管 llm/stream，真实对话会被换成假回放`)
        .not.toContain(name)
    }
  })

  it('仍然挂着浏览器那一组行（防止上面那条断言被「整文件清空」蒙混过关）', () => {
    for (const id of ['browser', 'browser-cdp', 'browser-electron', 'webpage-tools', 'webops-plugin']) {
      expect(hasRow(body, id), `出货 patch 少了 id: ${id}`).toBe(true)
    }
  })

  it('browser-electron 那行必须显式启用（2026-09-15 事故：行在、config 没了，窗口开不出来）', () => {
    const block = rowBlock(body, 'browser-electron')

    // 不写 enabled 的话 available() 恒为 false，webpage_open 会落到 browser-cdp ——
    // 而它在桌面端里是死路（内置 Chromium 不实现 PUT /json/new）。
    expect(block, '少了 enabled: true，provider 不会参与选择')
      .toContain('enabled: true')
    // 便携版包里没有独立的 electron.exe，宿主只能用桌面端主 exe 起第二个实例。
    expect(block, '少了 appMode: true，窗口宿主起不来')
      .toContain('appMode: true')
  })

  it('browser-cdp 必须默认停用（2026-09-19 主上定：桌面端用 electron provider 就够）', () => {
    // 必须是**顶层**条目 + disabled: true（与上游 dsh-acp-app 关 session-title-llm/hmr 同款，
    // 也是插件页手动关开关时 writePluginEnabled 写回的同构形态）——用户想连外部 Chrome
    // 时在插件页把那行开关打开，profile 层会覆盖这里的默认值。
    expect(hasRow(body, 'browser-cdp'), '出货 patch 少了 browser-cdp 的默认停用条目').toBe(true)
    const block = rowBlock(body, 'browser-cdp')
    expect(block, 'browser-cdp 没带 disabled: true，会白白在每个用户机器上跑一个外部 Chrome provider')
      .toContain('disabled: true')
  })

  it('ptc-runtime 那行必须把 launch.executable 指到 DSH_PTC_NODE，并保留 process.execPath 兜底', () => {
    // 键名史：0.1.6 时代上游读顶层 `nodeExecutable`；2026-09-12（`7c9bb5914c`，随 0.2.1
    // 发货）改成 `launch.executable`，顶层键变成**不被读取**的死键 —— schemastery 的
    // object 非 strict，多写的键被原样带进 config 然后忽略，**不报错**。0.2.1-alpha.1
    // 升级（2026-10-04）之后这条覆盖静默失效了一整个大版本：run_code 在打包态挂到超时，
    // 而当时的自检只验「补丁文本能 compose」，验不出「服务读不读这个键」。
    // 这条断言就是「下次它再退化成死键」时的唯一警报。
    // 它必须留在**顶层**（不是 insert 里）：这是对 base bundle 已有那一行的 config 覆盖。
    expect(hasRow(body, 'ptc-runtime'), '出货 patch 少了 ptc-runtime 的 config 覆盖').toBe(true)
    const block = rowBlock(body, 'ptc-runtime')
    expect(block, '覆盖丢了，桌面端 run_code 会起不来').toContain('launch:')
    expect(block, 'launch.kind 丢了 node-script：bootstrap 映射进执行世界的路径会变')
      .toContain('kind: node-script')
    expect(block, 'launch.executable 丢了，PTC 子进程会用 Electron 主 exe 起').toContain('executable:')
    // 死键守卫：0.2.1 起顶层 nodeExecutable 已不被 ptc-runtime-node 读取，
    // 写它等于自欺（补丁能 compose、服务不读）。
    expect(block, '又写回了上游已不读取的顶层 nodeExecutable（死键，静默失效）')
      .not.toContain('nodeExecutable:')
    // 兜底也必须留着：非桌面端没有这个变量，必须回落到 process.execPath（那本来就是 node）。
    expect(block, '少了 process.execPath 兜底，非桌面端会被写进一个不存在的路径')
      .toContain('process.env.DSH_PTC_NODE ?? process.execPath')
  })
})

describe('harness 补丁与插件之间的变量名约定', () => {
  const patch = readRepoFile('docs/harness-desktop-build.patch')

  it('补丁注入的主 exe 路径，插件用同一个名字去读', () => {
    // 两处不一致 = 静默失效：插件拿不到 electronPath，窗口开不出来，且没有任何报错。
    expect(patch, '补丁没注入主 exe 路径').toContain('process.env.DSH_APP_EXECUTABLE = process.execPath')
    expect(readRepoFile('src/browser-electron/index.ts'), '插件读的变量名和补丁对不上')
      .toContain("'DSH_APP_EXECUTABLE'")
  })

  it('补丁读的宿主脚本变量，插件用同一个名字去写', () => {
    expect(patch, '补丁没读宿主脚本变量').toContain('process.env.DSH_BROWSER_ELECTRON_HOST')
    expect(readRepoFile('src/browser-electron/bridge.ts'), '插件写的变量名和补丁对不上')
      .toContain("'DSH_BROWSER_ELECTRON_HOST'")
  })

  it('补丁注入的 PTC node 路径，出货 patch 用同一个名字去读', () => {
    // 这一对横跨两个文件（harness 侧 main.ts 写、我们的 cordis.patch.yml 读），
    // 任何一半掉了都是静默失效：run_code 起不来，但没有任何报错指向这里。
    expect(patch, '补丁没注入 DSH_PTC_NODE').toContain('process.env.DSH_PTC_NODE =')
    // 断言的是 join 的**参数段**，不是注释里的路径词：alpha.2 把实体从
    // resources/runtime/node 搬到 primary-runtime/dependencies/node/bin。
    // 旧 join（runtime + node）会让这条转红；改指 runtime/bin/node.cmd 那个
    // shim 也会（shim 依赖被 PTC 子进程清掉的两个环境变量）。
    expect(
      joinStringArgs(patch, 'process.env.DSH_PTC_NODE'),
      'DSH_PTC_NODE 的 join 没指向 primary-runtime 下的真 node',
    ).toEqual(['runtime', 'primary-runtime', 'dependencies', 'node', 'bin'])
    const ptcRegion = sliceAround(patch, 'process.env.DSH_PTC_NODE')
    expect(ptcRegion, '打包态缺文件时必须回落 process.execPath').toContain('existsSync')
    expect(joinCallBody(patch, 'process.env.DSH_PTC_NODE'), '不能改指 runtime/bin/node.cmd 那个 shim')
      .not.toContain('node.cmd')
    expect(yamlBody(readRepoFile('cordis.patch.yml')), '出货 patch 没读 DSH_PTC_NODE')
      .toContain('process.env.DSH_PTC_NODE ?? process.execPath')
  })

  it('沙箱 runnerExecutable 与 PTC 注入走同一份包内真 node', () => {
    expect(
      joinStringArgs(patch, 'function runnerExecutable'),
      'runnerExecutable 的 join 没指向 primary-runtime 下的真 node',
    ).toEqual(['runtime', 'primary-runtime', 'dependencies', 'node', 'bin'])
    const region = sliceAround(patch, 'function runnerExecutable')
    expect(region, '打包态缺文件时必须回落 process.execPath').toContain('existsSync')
    expect(region, '回落丢了，开发态会指到一个不存在的路径').toContain('process.execPath')
    expect(joinCallBody(patch, 'function runnerExecutable'), '不能改指 runtime/bin/node.cmd 那个 shim')
      .not.toContain('node.cmd')
  })

  it('两个变量名都不能带 DSH_DESKTOP_ 前缀', () => {
    // 名字本身要继续守（插件读的就是这两个名字），但**理由已经变了**：
    // 0.1.5 / 0.1.6-alpha.1 的 `host-process.ts` 会把 `DSH_DESKTOP_` 前缀整批过滤掉，
    // 当年是被迫绕开；0.1.6-alpha.2 起子进程环境改成 `{...environment}` 全量继承
    // （`apps/desktop/src/node-environment.ts`），这条限制没有了。保持不改名只是
    // 「插件侧读的也是这个名字」——重新命名没有任何收益。
    expect(patch).not.toContain('DSH_DESKTOP_APP_EXECUTABLE =')
    expect(readRepoFile('src/browser-electron/index.ts')).not.toContain("'DSH_DESKTOP_APP_EXECUTABLE'")
    // 标题说的是「两个变量名」，那第二个也得真断言 —— 否则标题比断言宽，读者会以为守住了一对。
    expect(patch).not.toContain('DSH_DESKTOP_BROWSER_ELECTRON_HOST =')
    expect(readRepoFile('src/browser-electron/bridge.ts')).not.toContain("'DSH_DESKTOP_BROWSER_ELECTRON_HOST'")
  })
})

describe('便携数据归属（双击 exe 与启动脚本使用同一包目录）', () => {
  const patch = readRepoFile('docs/harness-desktop-build.patch')
  const portableDiff = patch.split('diff --git a/apps/desktop/src/portable-data.ts b/apps/desktop/src/portable-data.ts')[1]?.split('\ndiff --git ')[0] ?? ''
  const portableSource = portableDiff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++'))
    .map(line => line.slice(1)).join('\n')

  /** 执行出货补丁中的真实模块；只替换文件系统与 Electron 边界，不创建或删除文件。 */
  function initialize(detected: string | undefined, environment: NodeJS.ProcessEnv, source = portableSource) {
    const paths: Record<string, string> = {}
    const directories: string[] = []
    const exports: Record<string, unknown> = {}
    const application = {
      setPath: (name: string, value: string) => { paths[name] = value },
      setAppLogsPath: (value: string) => { paths['logs'] = value },
      commandLine: { appendSwitch: (name: string, value: string) => { paths[name] = value } },
    }
    const script = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS } }).outputText
    runInNewContext(script, { exports, process: { platform: process.platform }, require: (name: string) => {
      if (name === './paths.ts') return { resolvePortableDshHome: () => detected }
      if (name === 'node:path') return nodePath
      if (name === 'node:fs') return {
        realpathSync: (value: string) => value,
        mkdirSync: (value: string) => { directories.push(value) },
      }
      throw new Error(`不允许的测试依赖：${name}`)
    } })
    const configure = exports['configurePortableData'] as (app: typeof application, executable: string, env: NodeJS.ProcessEnv) => string | undefined
    const home = configure(application, nodePath.resolve('测试包', 'app', 'desktop.exe'), environment)
    return { home, paths, directories }
  }

  it('main.ts 在单实例锁和 ready 前初始化包内数据路径', () => {
    const main = patch.split('diff --git a/apps/desktop/src/main.ts b/apps/desktop/src/main.ts')[1]?.split('\ndiff --git ')[0] ?? ''
    const start = main.indexOf('+const portableHome = configurePortableData(app, process.execPath, process.env)')
    expect(main).toContain("+import { configurePortableData } from './portable-data.ts'")
    expect(start, '启动入口没初始化便携路径').toBeGreaterThanOrEqual(0)
    expect(main.indexOf('claimDesktopSingleInstance(', start), '单实例锁必须晚于路径初始化').toBeGreaterThan(start)
    expect(main.indexOf('app.whenReady()', start), 'ready 必须晚于路径初始化').toBeGreaterThan(start)
  })

  it('便携包只接管 DSH 自有的目录，系统工具环境与显式工作区保持原值', () => {
    const home = nodePath.resolve('测试包甲', 'home'), data = nodePath.join(nodePath.dirname(home), 'data')
    const environment: NodeJS.ProcessEnv = { DSH_HOME: '全局home', USERPROFILE: '全局用户', TEMP: '全局临时', DSH_WORKSPACE_DIR: '用户工作区' }
    const result = initialize(home, environment)
    expect(result.home).toBe(home)
    expect(environment).toMatchObject({ DSH_HOME: home, DSH_AGENTS_HOME: nodePath.join(home, '.agents'),
      DSH_PORTABLE_DOCUMENTS_DIR: nodePath.join(data, 'documents'), DSH_TEMP_DIR: nodePath.join(data, 'temp'),
      DSH_BROWSER_USER_DATA_DIR: nodePath.join(data, 'browser'),
      DSH_DESKTOP_UPDATE_JOURNAL_DIR: nodePath.join(data, 'update-journals') })
    // 外部工具继承系统用户目录、配置和临时目录：不改写系统或第三方变量。
    expect(environment).toMatchObject({ USERPROFILE: '全局用户', TEMP: '全局临时', DSH_WORKSPACE_DIR: '用户工作区' })
    expect(result.paths).toMatchObject({ appData: nodePath.join(data, 'app-data'),
      userData: nodePath.join(data, 'electron'), sessionData: nodePath.join(data, 'electron'),
      temp: nodePath.join(data, 'temp'), crashDumps: nodePath.join(data, 'crash-dumps'),
      logs: nodePath.join(data, 'logs', 'desktop'), 'log-file': nodePath.join(data, 'logs', 'desktop', 'chromium.log') })
    const otherEnvironment: NodeJS.ProcessEnv = {}
    const other = initialize(nodePath.resolve('测试包乙', 'home'), otherEnvironment)
    expect(other.paths['userData']).not.toBe(result.paths['userData'])
    expect(otherEnvironment['DSH_BROWSER_USER_DATA_DIR']).not.toBe(environment['DSH_BROWSER_USER_DATA_DIR'])
  })


  it('普通安装保留现有环境且不设置 Electron 路径', () => {
    const environment = { DSH_HOME: '用户home', TEMP: '用户临时', USERPROFILE: '用户目录' }
    const before = { ...environment }, result = initialize(undefined, environment)
    expect(result.home).toBeUndefined()
    expect(environment).toEqual(before)
    expect(result.paths).toEqual({})
    expect(result.directories).toEqual([])
  })

  it('浏览器宿主保留自身 userData/sessionData 隔离并使用包内日志和临时目录', () => {
    const home = nodePath.resolve('测试包甲', 'home'), data = nodePath.join(nodePath.dirname(home), 'data')
    const result = initialize(home, { DSH_BROWSER_ELECTRON_HOST: 'host.cjs' })
    expect(result.paths).not.toHaveProperty('userData')
    expect(result.paths).not.toHaveProperty('sessionData')
    expect(result.paths).toMatchObject({ temp: nodePath.join(data, 'temp'), logs: nodePath.join(data, 'logs', 'browser') })
  })

  it('便携判定保留在 paths.ts，共享模块解析真实路径', () => {
    expect(patch, 'paths.ts 里没有 resolvePortableDshHome 导出')
      .toContain('export function resolvePortableDshHome(executablePath: string)')
    expect(patch, '便携判定不再是「exe 上一级的 home」')
      .toContain("resolve(dirname(executablePath), '..', 'home')")
    expect(patch, 'main.ts 绕开了导出函数，自己拼路径')
      .not.toContain("const portableHome = resolve(dirname(process.execPath), '..', 'home')")
    expect(portableSource).toContain("import { resolvePortableDshHome } from './paths.ts'")
    expect(portableSource).toContain('const home = realpathSync(detected)')
  })

  it('反向验证：丢失环境归属和普通安装保护都会被行为断言发现', () => {
    const home = nodePath.resolve('测试包甲', 'home'), environment = { DSH_HOME: '全局home' }
    initialize(home, environment, portableSource.replace('Object.assign(environment, overrides)', ''))
    expect(environment.DSH_HOME).not.toBe(home)
    expect(() => initialize(undefined, {}, portableSource.replace('if (detected === undefined) return undefined', ''))).toThrow()
  })
})

describe('便携版使用说明（scripts/package-desktop-portable.mjs）', () => {
  const script = readRepoFile('scripts/package-desktop-portable.mjs')

  it('说明里不再要求「先起外接 Chrome」（v0.2.1 起 webpage_open 用 dsh 自己的窗口）', () => {
    // 旧文案让用户以为必须手起 Chrome，照着做反而误判功能坏了。
    expect(script).not.toContain('这个 Chrome 先起来')
    expect(script, '说明没告诉用户可以不外接 Chrome').toContain('不需要外接 Chrome')
  })

  it('说明明确使用包根启动器，并说明如何覆盖其代理', () => {
    expect(script).toContain('双击包根目录的 DeepSeek Harness.exe')
    expect(script).toContain('在包根新建/修改 proxy.txt')
    expect(script).not.toContain('直接双击 app 目录里的')
  })

  it('不把本机 .credentials.yaml 拷进便携包', () => {
    expect(script, '打包脚本不能 cpSync 凭据文件').not.toMatch(/cpSync\([^)]*credentials/u)
    expect(script).not.toMatch(/writeFileSync\([^)]*\.credentials\.yaml/u)
  })
})

describe('出厂配置：落点与凭据卫生', () => {
  const patch = readRepoFile('scripts/portable-profile-patch.yaml')

  it('不预置任何模型 provider，模型接入交给用户在设置页自行配置', () => {
    // 2026-11-19 起（评审 P2-10）表头注释会提到 DSH_FACTORY_DEFAULT_MODEL 追加
    // agent-default-model 的行为，所以这几条只断言去掉注释行的正文。
    const body = patch.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')
    expect(body, '出厂 patch 还留着 llm-pi-ai provider').not.toContain('llm-pi-ai')
    expect(body, '出厂 patch 还留着 unisound 路由').not.toMatch(/^\s*providers:/mu)
    expect(body, '出厂 patch 还留着默认模型指向').not.toContain('agent-default-model')
    expect(body, '出厂 patch 还留着 apiKeyEnv').not.toContain('apiKeyEnv')
  })

  it('正文里没有 sk- 形态的 secret', () => {
    expect(patch, '出厂 YAML 混进了 sk- 开头的 key').not.toMatch(/sk-[A-Za-z0-9]{8,}/u)
  })

  it('落点是 profile patch，不是被 0.1.7 退役的 home/settings.yaml', () => {
    // 0.1.7 起 settings.yaml 只被一次性导入本 profile 再改名（importLegacyDocument），
    // 源码注释称其为 the **removed** settings.yaml。出厂配置写在终点
    // home/profiles/desktop/cordis.patch.yml，才不必依赖一个上游明确标为已移除的垫片。
    expect(
      () => readRepoFile('scripts/portable-home-settings.yaml'),
      '旧模板还在：它只会让下一个人以为出厂配置仍写 settings.yaml',
    ).toThrow()
    const packager = readRepoFile('scripts/package-desktop-portable.mjs')
    expect(packager, '打包脚本没读新的出厂模板').toContain("'scripts', 'portable-profile-patch.yaml'")
    expect(packager, '新模板没落到 home/profiles/desktop').toContain("join(profileDir, 'cordis.patch.yml')")
    expect(packager, '打包脚本还在写出厂 settings.yaml').not.toMatch(/cpSync\([^)]*'settings\.yaml'/u)
  })

  it('模板带 dsh 自己的 PROFILE_PATCH_TEMPLATE 表头', () => {
    // 用户看到的就是同一份文件该有的样子：表头逐字取自上游 profile.ts。
    expect(patch).toContain('# Your patch layer for this dsh profile, applied after every bundle layer:')
  })

  it('出厂权限默认 auto 时完整重述 presets（patch 整块替换，不深合并）', () => {
    // 判据在 vendor/include/src/index.ts 的 applyEntryPatches：命中一行时
    // `target[key] = value` 整块替换 config。只写 defaultPreset 会把 base 层的
    // presets 冲成 schema 默认的两项，设置页的「仅可查看」静默消失。
    expect(patch, '出厂默认不再指向自动审查').toContain('defaultPreset: auto')
    expect(patch, 'presets 表没跟着重述，会丢 read-only').toMatch(/presets:\s*\n\s*read-only:/u)
    expect(patch).toMatch(/workspace-write:\s*\n\s*sandbox: workspace-write/u)
    expect(patch).toMatch(/danger-full-access:\s*\n\s*sandbox: danger-full-access/u)
  })
})

describe('alpha.2 宿主入口（desktop-host 不再导出 runDesktopHost）', () => {
  const scripts = [
    'scripts/verify-portable.mjs',
    'scripts/verify-ptc.mjs',
    'scripts/verify-settings.mjs',
  ]

  it('自检走 packaged desktop-host 的 IPC 启动，不再 import 已删除的 runDesktopHost', () => {
    const helper = readRepoFile('scripts/run-packaged-host.mjs')
    expect(helper, 'helper 没 spawn packaged desktop-host').toContain('dsh-desktop-host')
    expect(helper, 'helper 没走 IPC').toContain("'ipc'")
    expect(helper).not.toContain('await runDesktopHost(')
    for (const file of scripts) {
      const body = readRepoFile(file)
      expect(body, `${file} 还在调用已删除的 runDesktopHost`).not.toContain('await runDesktopHost(')
      expect(body, `${file} 还在 destructure 已删除的 runDesktopHost`).not.toContain('{ runDesktopHost }')
      expect(body, `${file} 没改走 startPackagedDesktopHost`).toContain('startPackagedDesktopHost')
    }
  })

  it('argv 按 0.1.7 契约排：runtimeDir / projectDir / primaryRuntime / [pnpm, nodeBin]', () => {
    const argv = spawnArgvBlock(readRepoFile('scripts/run-packaged-host.mjs'), 'const child = spawn(node,')
    expect(argv, 'helper 里找不到 spawn 的 argv 数组').not.toBe('')
    // 0.1.7 之前这里的第 5 位是 profileResolution 的 'runtime'。概念已退役（上游
    // grep profileResolution 零命中），而字面量原地留着会被宿主当成 **pnpm 路径**，
    // 把 `packageManager` 设成假值、盖掉 plugin-manager 自己的 pnpm 兜底 ——
    // 传个错的值比不传更糟，所以这一条必须是「有断言」而不是「有注释」。
    expect(argv, 'argv 里还留着已退役的 profileResolution 字面量').not.toContain("'runtime'")
    expect(argv, 'argv 没成对带上 pnpm/nodeBin').toContain('...packageManager')
    const order = ['runtimeDir', 'profileDir', 'primaryRuntime', '...packageManager']
      .map(token => argv.indexOf(token))
    expect(order.every(index => index >= 0), `argv 缺项：${argv}`).toBe(true)
    expect([...order].sort((left, right) => left - right), `argv 顺序不对：${argv}`).toEqual(order)
  })

  it('pnpm / nodeBin 按打包布局探测，且成对（缺一不传）', () => {
    const helper = readRepoFile('scripts/run-packaged-host.mjs')
    expect(helper, 'resources 根不是从 runtimeDir 推的')
      .toContain("const resources = join(runtimeDir, '..')")
    expect(helper, 'pnpm 探测路径与 resources 布局不符')
      // alpha.2 起上游把 pnpm 实体挪到 primary-runtime/dependencies 下（main.ts 与其 spec 同步改了）。
      .toContain("join(resources, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')")
    expect(helper, 'nodeBin 探测路径与 resources 布局不符')
      .toContain("join(resources, 'runtime', 'bin')")
    expect(helper, 'packageManager 不是「存在才成对给」（宿主只看 argv[5] 是否为 undefined）')
      .toContain('const packageManager = existsSync(pnpm) ? [pnpm, nodeBin] : []')
  })
})

describe('verify-ptc 的包内真 node 探针', () => {
  const script = readRepoFile('scripts/verify-ptc.mjs')

  it('[1/4] 按 primary-runtime 布局找 node，而不是已搬家的 runtime/node', () => {
    expect(
      joinStringArgs(script, 'const nodePath'),
      'verify-ptc [1/4] 还在旧路径 resources/runtime/node 上找',
    ).toEqual(['resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin'])
    expect(joinCallBody(script, 'const nodePath'), '不能改指 runtime/bin/node.cmd 那个 shim')
      .not.toContain('node.cmd')
  })
})

describe('bundle 准入门禁：豁免即放行（与宿主同判据）', () => {
  // 宿主自己的两处判定都是 `issue === undefined || issue.exempted` 才放行
  // （app-boot 的 bundle 层加载与行层 denial）。2026-12-13 升 0.3.0-rc.1 时，本仓
  // verify-portable 写成「只要 issue 存在就报红」，于是一份**宿主自己接受**的 profile
  // 被自检判失败，报出「已豁免却仍被判不满足」—— 判据分叉会让自检失去可信度。
  const scripts = {
    'scripts/verify-portable.mjs': readRepoFile('scripts/verify-portable.mjs'),
    'scripts/verify-release-portable.mjs': readRepoFile('scripts/verify-release-portable.mjs'),
  }

  it('两条链都接受 issue.exempted 作为放行条件，且是**代码分支**而不是注释里的字样', () => {
    // 这里必须锚到控制流形态：`toContain('exempted')` 会被自己上面那段注释喂绿 ——
    // 把 verify-portable 的 `if (issue.exempted) { check(true, …) }` 整块删掉，
    // 注释里的 `issue === undefined || issue.exempted` 仍在，弱断言照样通过。
    // 那样就等于「门禁被删了、回归测试还是绿的」，正是本题要防的假绿。
    // 两条链形态不同，各自锚各自的真代码：
    //   verify-portable 走 `if (issue.exempted) { check(true, …) }` 分支；
    //   verify-release-portable 走 `assert(issue === undefined || issue.exempted, …)`。
    // 两处都不能用「文件里出现过 exempted」这种档位的断言（注释就能满足）。
    expect(scripts['scripts/verify-portable.mjs'], 'verify-portable 没了 exempted 的放行分支')
      .toMatch(/if \(issue\.exempted\) \{\s*\n\s*check\(true,/u)
    expect(scripts['scripts/verify-release-portable.mjs'], 'verify-release-portable 的 assert 丢了 exempted')
      .toMatch(/assert\(issue === undefined \|\| issue\.exempted,/u)
  })

  it('不再保留「已豁免却仍被判不满足」这种自相矛盾的失败文案', () => {
    const body = scripts['scripts/verify-portable.mjs']
    expect(body, 'verify-portable 又回到「issue 存在就报红」的老判据').not.toContain('已豁免却仍被判不满足')
    // 反向：真不满足（无豁免）时的失败文案必须还在，否则等于把门禁删了。
    expect(body, 'verify-portable 丢了真失败时的提示').toContain('会被宿主静默跳过')
  })
})

describe('开发专用 overlay（cordis.fake-llm.patch.yml）', () => {
  const overlay = readRepoFile('cordis.fake-llm.patch.yml')

  it('保留 fake-llm 行，keyless 验证链路才有夹具', () => {
    expect(overlay).toContain('dsh-webops-plugin/fake-llm')
  })

  it('且它只在开发 overlay 里，不在出货白名单里', () => {
    const manifest = JSON.parse(readRepoFile('package.json')) as { files?: string[] }
    expect(manifest.files ?? []).not.toContain('cordis.fake-llm.patch.yml')
  })
})

describe('打包前置：node-addon-system 的 lib 必须先于 package-target.ts 的 import 存在', () => {
  // v0.2.8 第一次 CI 就死在这里（run 35952690821）：`构建桌面端应用目录` **3 秒**即挂，
  // 报 `ERR_MODULE_NOT_FOUND … node-addon-system/lib/flock.js` —— 症状像「HARNESS_REF 取错了」，
  // 实际是 dsh 0.1.7 新增的 `apps/desktop/scripts/macos-notarization-proxy.ts` 在 **import 期**
  // 就 import 了 `@deepseek-ai/node-addon-system/flock`，而 `package-target.ts:26` 顶层导入那个模块，
  // 于是链**一步都没进**（build:official 等都还没跑）。
  //
  // 为什么只有 CI 缺：那个 `lib/` 是 `tsc -b` 产物、被 `native/system/.gitignore` 排除，
  // 只在**全新 checkout** 上不存在；本机因为留着上一次的旧产物而永远看不出来。
  const workflow = readRepoFile('.github/workflows/release-desktop.yml')
  const buildLibArgv = '--filter @deepseek-ai/node-addon-system run build:js'

  it('CI 里这一步存在，且排在 `package:win:x64:dir` 之前', () => {
    const buildLib = workflow.indexOf(buildLibArgv)
    const pkgStep = workflow.indexOf('pnpm run package:win:x64:dir --unsigned')
    expect(buildLib, 'CI 不再编译 @deepseek-ai/node-addon-system 的 lib').toBeGreaterThan(-1)
    expect(pkgStep, '找不到打包那一步，锚点失效了').toBeGreaterThan(-1)
    // 排到后面就等于没做：失败点发生在打包命令的**模块加载期**，构建步骤根本走不到。
    expect(buildLib, 'lib 编译排在了打包之后 —— 等于没做').toBeLessThan(pkgStep)
    // 只 `pnpm … run build:js` 失败时 GitHub 不保证非 0 退出，必须显式转嫁。
    const step = workflow.slice(workflow.lastIndexOf('- name:', buildLib), pkgStep)
    expect(step, 'CI 这步没把失败转成非 0 退出').toContain('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }')
  })

  it('本机 `pnpm harness:build` 走同一条前置（否则只有全新 clone 才踩得到）', () => {
    const local = readRepoFile('scripts/harness-build.mjs')
    expect(local, '本地打包没补这一步').toContain("'--filter', nativeAddonPackage(), 'run', 'build:js'")
    // 无条件跑（而不是 `existsSync(lib)` 才跑）：tsc -b 是增量的，而「存在就跳过」会把
    // 「上游改了 src、产物还是旧的」静默留下来 —— 那正是本机看不出来的同一类盲区。
    expect(local, '本地前置退化成了「存在才跳过」').not.toMatch(/existsSync\([^)]*node-addon-system[^)]*\)/u)
  })
})

describe('harness 必须放在短路径下：LibreOffice 载荷会撞 MAX_PATH', () => {
  // v0.2.8 第二次 CI 失败（run 35954434113 / 35957268005）：上游 0.1.7 新增的 Office→PDF 冒烟里
  // docx 能过、xlsx 报 `loadComponentFromURL returned an empty reference`、pptx helper 原生崩溃。
  // 报错全指向 Calc/Impress 的过滤器，实测与字体/内存/载荷损坏都无关 —— 载荷 sha256 与上游
  // `prebuilds.json` 全量 2051/2051 一致，**同一份载荷在本机三个全过**。
  //
  // 真因是路径长度：载荷被放到
  //   <harness>\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked\
  //            resources\dsh\node_modules\@deepseek-ai\libreoffice-kit-win32-x64\
  // 之下，内部相对最长的一条是 84 字符；harness 放插件仓旁边（37 字符）时长到 266 > MAX_PATH(260)。
  // 本机只改长度就复现同样三连：`node scripts/probe-deep-path.mjs --run`（169 全过 / 181 挂两个）。
  //
  // 这三条断言锁的是「别再退回长路径」+「守卫没被顺手删掉」，不是锁某个具体字符数。
  const workflow = readRepoFile('.github/workflows/release-desktop.yml')

  it('harness 不再放在插件仓旁边，且 harness 根由 GITHUB_ENV 传给后面各步', () => {
    // 旧写法两个形态都锁死：它们会重新把载荷推过 MAX_PATH，而症状离原因极远。
    expect(workflow, 'harness 又回到了 `Split-Path $PWD` 旁边（载荷会重新越过 MAX_PATH）')
      .not.toContain("(Split-Path $PWD) 'deepseek-harness'")
    expect(workflow, 'harness 又用 GitHub 表达式拼成了 `github.workspace/../deepseek-harness`')
      .not.toContain('${{ github.workspace }}/../deepseek-harness')
    expect(workflow, '没有把 harness 根写进 GITHUB_ENV，后面各步会拿到空路径').toContain('HARNESS_ROOT=$dest')
  })

  it('补的目录联接必须与 package.json 的 `link:../deepseek-harness` 同名', () => {
    // 本仓 13 个 devDependency 是 `link:../deepseek-harness/...`，本机开发就靠它 ——
    // 所以 CI 侧只能用联接把老名字接回短路径，不能改 link 目标。
    expect(workflow, 'CI 不再补目录联接 —— link:../deepseek-harness 会解析不到，装依赖就挂')
      .toContain('New-Item -ItemType Junction')
    const linked = Object.values(
      (JSON.parse(readRepoFile('package.json')) as { devDependencies: Record<string, string> }).devDependencies,
    ).some(spec => spec.startsWith('link:../deepseek-harness/'))
    expect(linked, 'link 目标已经不是 ../deepseek-harness，那上面的联接名字也得跟着改').toBe(true)
  })

  it('守卫排在打包之前，且量的是真实载荷 + 259 上限', () => {
    const guardCall = workflow.indexOf('check-office-payload-path.mjs')
    const pkgStep = workflow.indexOf('pnpm run package:win:x64:dir --unsigned')
    expect(guardCall, 'CI 里没有载荷路径长度守卫').toBeGreaterThan(-1)
    expect(pkgStep, '找不到打包那一步，锚点失效了').toBeGreaterThan(-1)
    // 排到打包之后就没用了：越界本身不会让打包失败，只会让 20 分钟后的冒烟报一句指不到原因的话。
    expect(guardCall, '守卫排在了打包之后 —— 等于没做').toBeLessThan(pkgStep)
    const step = workflow.slice(workflow.lastIndexOf('- name:', guardCall), pkgStep)
    expect(step, '守卫没有把失败转成非 0 退出').toContain('if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }')

    const guard = readRepoFile('scripts/check-office-payload-path.mjs')
    // 259 而不是 260：MAX_PATH 的 260 含结尾 NUL。
    expect(guard, '上限写错了（应是 MAX_PATH 减 1）').toMatch(/export const LIMIT = 259/u)
    expect(guard, '守卫没有量真实载荷，等于把长度写死').toContain('longestRelativePath')
    expect(guard, '守卫找不到载荷时应该放行 —— 否则上游一改布局就把发版堵死')
      .toContain('跳过路径长度检查')
  })
})

/**
 * 发布链的「身份契约」。
 *
 * 2026-09-27 补的三道，都属于**同一族**：不报错、不报红，只是**静默产出身份错的包**
 * （或静默放行回归的代码）。这类东西没有断言就一定会回来，所以照本文件既有口径锁在文本上。
 *
 *   1. `actions/checkout` 不写 `ref:` ⇒ 默认行为**只在 `push: tags` 下**等于该 tag；
 *      `workflow_dispatch` 下它签出的是 UI 里选的那个 ref（默认 main）⇒
 *      「用来补发某个已存在的 tag」实际是「拿 main 的代码、盖上旧 tag 的版本号」。
 *   2. `release.yml` 曾缺「tag 版本 == package.json version」断言 —— 而 AGENTS.md 与
 *      `docs/打包与发版.md` 都要求版本与 tag 一致。漏了不会报错：
 *      `--version` 是显式传下去的，打包脚本会拿它**覆盖**产物内 package.json 的 version，
 *      于是「仓里声明的版本」与「发出去的包」从此对不上。
 *   3. 两个 workflow 都**一步测试都不跑** ⇒ 单测全红也能发版。
 *
 * ⚠️ 断言一律跑在 `yamlBody()`（剥掉整行注释）之上：这一带的说明文字里必然引用
 * 「错误的写法」，直接对全文断言会被自己的注释喂绿 —— 那就是装饰性断言。
 */
describe('发布链的身份契约：签出哪个 ref、版本对不对得上、门禁在不在', () => {
  const files = ['.github/workflows/release-desktop.yml', '.github/workflows/release.yml'] as const
  const HARNESS_CLONE = 'git remote add origin https://github.com/deepseek-ai/deepseek-harness.git'

  it.each(files)('%s：checkout 显式签出 $env:TAG（否则 dispatch 打的是 main 的代码）', (file) => {
    const workflow = yamlBody(readRepoFile(file))
    expect(workflow, 'checkout 没写 `with: ref:` —— workflow_dispatch 会签出 UI 选的分支，而不是输入里的 tag')
      .toContain('ref: ${{ env.TAG }}')
  })

  it.each(['.github/workflows/release.yml'])('%s：校验插件 tag 版本 == package.json version，且排在任何 harness 克隆之前', (file) => {
    const workflow = yamlBody(readRepoFile(file))
    expect(workflow, '缺「tag 版本 == package.json version」断言 —— 版本不一致会静默发出「名实不符」的包')
      .toContain('if ($pkg -ne $version) { throw')
    // 排到 harness 克隆之后就分辨不出读的是谁家的 package.json 了
    // （`Get-Content package.json` 在 `Set-Location $dest` 之后读的是 **harness 仓的**）。
    const assertAt = workflow.indexOf('if ($pkg -ne $version) { throw')
    expect(workflow.indexOf(HARNESS_CLONE), '找不到 harness 克隆那一步，锚点失效了').toBeGreaterThan(-1)
    expect(assertAt, '版本断言排在了 harness 克隆之后 —— 那读到的可能是 harness 的 package.json')
      .toBeLessThan(workflow.indexOf(HARNESS_CLONE))
  })

  it('桌面 tag 校验实际 DSH 本体，插件版本独立保留', () => {
    const workflow = yamlBody(readRepoFile('.github/workflows/release-desktop.yml'))
    expect(workflow).toContain('node scripts/desktop-release-version.mjs --app "$env:WIN_UNPACKED" --expected $version')
    expect(workflow).not.toContain('if ($pkg -ne $version) { throw')
    const pack = readRepoFile('scripts/package-desktop-portable.mjs')
    expect(pack).toContain('desktopReleaseVersion(appDir, readArg(\'version\'))')
    // 0.2.29 起本插件必须是 file: 相对路径登记（走 plugin-registration 这个唯一真相源），
    // 写回精确版本号会让 install_bundle 对未发布的本地包 404。
    expect(pack, '桌面端独发链的插件登记必须走 pluginFileSpec')
      .toContain('[pluginName]: pluginFileSpec(pluginName, pluginVersion)')
    expect(pack, '桌面端独发链退回精确版本登记 —— install_bundle 会 404')
      .not.toContain('[pluginName]: pluginVersion')
    expect(pack).toContain('version: pluginVersion')
  })

  it.each(files)('%s：发布链里不许出现 `pnpm typecheck` / `pnpm test`（加过、跑不起来）', (file) => {
    const workflow = yamlBody(readRepoFile(file))
    // 2026-09-27：给两个 workflow 都加过「发布前门禁」，被真实 run（36311263830）打回后回退。
    // 原因**不是**门禁多余，而是这个环境里根本跑不起来：CI 的全新 checkout 里没有 harness 的
    // 构建产物 —— 插件 devDependencies 那批 `@deepseek-ai/*` 是 `link:../deepseek-harness/…`，
    // 而它们的 `package.json` 写的是 `main` → `lib/index.js`、`types` → `lib/types/index.d.ts`，
    // 两个都是 `tsc -b` / tsdown 的产物、被根 `.gitignore` 的 `lib/` 排除。
    // 本机因为反复构建一直留着 ⇒ **本机 `typecheck`/`test` 永远绿，CI 上直接炸**
    // （实测 35×TS2307「Cannot find module '@deepseek-ai/…'」+ 64×TS7006 + 12×TS7031；
    // `pnpm test` 同理，import 期就挂）。这是「本机通过 ≠ CI 会通过」的又一例。
    //
    // 要让它真能跑，得先在发布链里把 harness 的 workspace 产物建出来（clone + 它自己的
    // `pnpm install` + `build:lib:host`）—— 等于给发布链加一条新的硬依赖，而这条链已经被
    // 「新增构建期依赖」这一类改动坑过四次。正确做法是**另起一个不阻塞发布的 workflow**。
    // ⇒ 这两条断言就是钉住这个结论：谁想再塞回来，先让本文件转红、先把上面这段读完。
    expect(workflow, '发布链里出现了 `pnpm typecheck` —— CI 没有 harness 的构建产物，这一步必然红（详见本文件注释与 workflow 里的说明块）')
      .not.toContain('pnpm typecheck')
    expect(workflow, '发布链里出现了 `pnpm test` —— 同上，会在 import 期就挂')
      .not.toContain('pnpm test')
  })

  it.each(files)('%s：并发组按「这次要发哪个 tag」分组，不能只按 github.ref', (file) => {
    const workflow = yamlBody(readRepoFile(file))
    expect(workflow, '没有 concurrency 块 —— 两个 run 会同时 `gh release upload --clobber` 抢同一份附件')
      .toContain('cancel-in-progress: false')
    const m = workflow.match(/^ {2}group: (\$\{\{ github\.workflow \}\}.+)$/m)
    expect(m, 'concurrency 的 group 行没了（或不再以 `${{ github.workflow }}-` 开头）').not.toBeNull()
    const group = m![1]
    // 2026-09-27 实测：`group: …-${{ github.ref }}` 看着像分组，其实**拦不住**要防的那次冲突 ——
    // tag push 的 ref 是 `refs/tags/desktop-v0.2.9`，在 main 上 dispatch 补发**同一个**版本时是
    // `refs/heads/main`，两个键不同 ⇒ 两条链并跑、同时 `--clobber` 同一份 release 的附件。
    expect(group, '分组键只用了 github.ref —— dispatch 与 tag push 会落到不同组，等于没分组')
      .not.toContain('github.ref }}')
    expect(group, '分组键没引用 inputs —— 手动补发与 tag push 落不到同一组，照样会并跑')
      .toContain('inputs.')
  })

  it.each(files)('%s：四个 action 都不在 node20 时代的大版本上', (file) => {
    const workflow = yamlBody(readRepoFile(file))
    expect(workflow, '连 actions/checkout 都没有？锚点可能失效了').toContain('uses: actions/checkout@v')
    for (const action of ['actions/checkout', 'actions/setup-node', 'actions/cache', 'pnpm/action-setup']) {
      const re = new RegExp(`uses: ${action.replace('/', '\\/')}@v(\\d+)`, 'g')
      for (const match of workflow.matchAll(re)) {
        // v4 及更早的 `action.yml` 声明 `runs.using: node20`，runner 会强制升到 node24 并报
        // 「Node.js 20 is deprecated」；**最小**已声明 node24 的大版本是 v5。
        // ⚠️ 这条告警与插件无关（是 action 自己的运行时），但硬失败迟早会来。
        expect(Number(match[1]), `${action}@v${match[1]} 声明的是 node20 运行时（>= v5 才是 node24）`)
          .toBeGreaterThanOrEqual(5)
      }
    }
  })
})

/**
 * 发版链的「保留式打包」契约（2026-10-08）。
 *
 * 发版链不得删除或覆盖已发布产物（AGENTS.md 文件删除规则：已发布附件须先确认），而旧写法有两处违反：
 *   1. `pnpm build` 展开 = tsdown（第一个 bundle `clean: true`）—— 先整目录删除 lib/；
 *   2. 「发布 Release」一步在同名 Release 已存在时走 `gh release upload --clobber`
 *      —— 先删旧附件再传新附件。
 * `package-portable.mjs` 旧写法还有三处：起手删 `.portable-stage`、删同名 ZIP、收尾删 stage。
 *
 * 这里的断言一律跑在 `yamlBody()`（剥整行注释）之上：注释里引用「错误的写法」不能喂绿，
 * 也不能因为注释里提到 `--clobber` 就误伤。
 */
describe('发版工作流的保留式打包（不删除、不覆盖）', () => {
  const workflow = yamlBody(readRepoFile('.github/workflows/release.yml'))

  it('在 setup-node 缓存探测之前固定 pnpm store 的位置', () => {
    const setupNode = workflow.indexOf('uses: actions/setup-node@')
    const storePathAssignment = '-Value "PNPM_HOME='
    const storePath = workflow.indexOf(storePathAssignment)
    expect(setupNode).toBeGreaterThanOrEqual(0)
    expect(storePath).toBeGreaterThanOrEqual(0)
    expect(storePath).toBeLessThan(setupNode)
    expect(workflow.lastIndexOf(storePathAssignment)).toBe(storePath)
  })

  it('构建显式 tsdown --no-clean，不走默认 clean 的 pnpm build', () => {
    expect(workflow, '发布链没写 --no-clean —— tsdown 第一个 bundle clean: true 会整目录删除 lib/')
      .toContain('tsdown --no-clean')
    expect(workflow, '发布链还在跑 `pnpm build`（展开即 clean 构建）').not.toContain('run: pnpm build')
  })

  it('独立插件包显式走保留安全模式：lib-dir / stage-root / keep-stage / out', () => {
    for (const flag of ['--lib-dir', '--stage-root', '--keep-stage', '--out']) {
      expect(workflow, `发布链没给打包脚本传 ${flag} —— 保留模式不完整`).toContain(flag)
    }
  })

  it('每次插件 Release 同时发布插件 tarball、独立插件包与完整便携包', () => {
    expect(workflow).toContain('dsh-webops-plugin-v$version.zip')
    expect(workflow).toContain('node scripts/package-portable.mjs')
    expect(workflow).not.toContain('node scripts/package-plugin-update.mjs')
    expect(workflow).not.toContain('UPDATE_ZIP_NAME')
    // 三附件：tgz 是 profile 里 file: 登记的事实来源，漏发它等于发出去的包装不上插件。
    expect(workflow).toContain('--notes-file dist/notes.md $pluginZip $pluginTgz $portableZip')
    expect(workflow, '发布前没校验 tgz 的 digest —— 传错/漏传都不报')
      .toContain('$env:PLUGIN_TGZ_NAME; digest = "sha256:$env:PLUGIN_TGZ_SHA256"')
    expect(workflow).toContain('dsh-webops-desktop-v$version-win-x64-portable.zip')
    expect(workflow).toContain('node scripts/package-release-portable.mjs')
    expect(workflow).toContain('完整便携包未通过验证，禁止发布')
    expect(workflow).toContain('--draft --title')
    expect(workflow).toContain('保留草稿，不公开发布')
    expect(workflow.indexOf('--json assets')).toBeLessThan(workflow.indexOf('--draft=false'))
    expect(workflow).toContain('node scripts/verify-release-portable.mjs')
    expect(workflow.indexOf('node scripts/verify-release-portable.mjs')).toBeLessThan(workflow.indexOf('gh release create'))
    expect(workflow).toContain('--desktop-build-receipt')
    // 发版说明 0.2.24 起从仓库文件读（原来写死在 workflow 的 here-string 里，结果连续四版
    // 发的都是 0.2.20 的文案）。所以「用户看得见那段解压指引」要同时断言两件事：
    // workflow 真的去读那个文件，且那个文件里还留着这段话。
    expect(workflow).toContain("docs/release-notes.md")
    expect(readRepoFile('docs/release-notes.md')).toContain('不能直接解压到便携版根目录')
  })

  it('完整包使用本 tag 当前补丁重编出的 DSH，并把实际构建回执传给打包器', () => {
    const patch = workflow.indexOf('apply --ignore-whitespace')
    const build = workflow.indexOf('node scripts/harness-build.mjs')
    const identity = workflow.indexOf('node scripts/desktop-build-identity.mjs')
    const pack = workflow.indexOf('node scripts/package-release-portable.mjs')
    expect(patch).toBeGreaterThan(-1)
    expect(build).toBeGreaterThan(patch)
    expect(identity).toBeGreaterThan(build)
    expect(pack).toBeGreaterThan(identity)
    expect(workflow).toContain('$env:DSH_HARNESS')
    expect(workflow).toContain('ELECTRON_BUILDER_CACHE=')
    expect(workflow).toContain('GNU tar')
    expect(workflow).toContain('--desktop-build-receipt')
    expect(workflow).not.toContain('gh release download $env:BASE_DESKTOP_TAG')
  })

  it('发布步没有 --clobber：Release 已存在时明确失败，不覆盖附件', () => {
    expect(workflow, '发布链还在用 --clobber 覆盖附件 —— 那是「先删旧资产再上传」的删除分支')
      .not.toContain('--clobber')
    expect(workflow, '没有先 gh release view 探测同名 Release').toContain('gh release view')
    expect(workflow, '同名 Release 已存在时没有明确失败（应提示换新版本号）').toContain('换一个新版本号')
  })
})

describe('package-portable 的保留安全模式', () => {
  const script = readRepoFile('scripts/package-portable.mjs')

  it('提供 --lib-dir / --stage-root / --out / --keep-stage，任一传入即进安全模式', () => {
    for (const flag of ["'--lib-dir'", "'--stage-root'", "'--out'", "'--keep-stage'"]) {
      expect(script, `脚本不认识 ${flag}`).toContain(flag)
    }
    expect(script, '安全模式判定丢了 —— 传了保留参数还会走删除分支').toContain('safeMode')
  })

  it('安全模式暂存目录用 mkdtemp 建唯一新目录，全程不清理', () => {
    expect(script, '安全模式没用 mkdtemp —— 会和旧暂存目录复用/冲突').toContain('mkdtempSync')
    // 兼容模式的删除必须被安全模式隔离：安全模式分支里不允许出现 rmSync。
    const safeBranch = script.slice(script.indexOf('if (safeMode) {'), script.indexOf("} else {"))
    expect(safeBranch, '安全模式分支里出现了 rmSync').not.toContain('rmSync')
  })

  it('安全模式拒绝已存在的输出（不覆盖旧 ZIP）', () => {
    expect(script, '安全模式没有「目标已存在」检查 —— 会悄悄覆盖旧产物').toContain('目标已存在')
  })

  it('--help 打印用法而不是把 --help 当版本号', () => {
    expect(script).toContain("'--help'")
  })
})

describe('生产运行时锁：构建只消费仓库锁，不许自行解析版本', () => {
  // 2026-10-19 收尾发现：0.2.20 的本机包与公开包**各自清单都通过完整性校验**，
  // 但传递依赖 `execa` 分别是 10.1.1 / 10.2.0（16 项文件内容不同）——
  // 上游 `prepare-dsh.ts` 每轮在一次性目录里重新解析，安装那步又因为本机必须去掉
  // `--frozen-lockfile` 而失去了 pnpm 自己的 lockfile 闸门。只看「清单对得上」永远发现不了。
  //
  // 现在锁是**输入**：拷进构建目录 → 解析 → 断言哈希没变 → 安装 → 再断言没变。
  // 这组断言锁的是「这道闸门还在」，以及「锁变了就必须重编，不能命中旧本体缓存」。
  const patch = readRepoFile('docs/harness-desktop-build.patch')
  const workflow = readRepoFile('.github/workflows/release-desktop.yml')
  const local = readRepoFile('scripts/harness-build.mjs')

  it('补丁里的 prepare-dsh 必须要求外部锁，并在解析与安装后各校验一次', () => {
    expect(patch, '补丁不再认 DSH_DESKTOP_RUNTIME_LOCK —— 构建会回落到自行解析').toContain('DSH_DESKTOP_RUNTIME_LOCK')
    expect(patch, '补丁没有显式重新生成入口').toContain('DSH_DESKTOP_RUNTIME_LOCK_WRITE')
    expect(patch, '解析后没有锁定校验').toContain("'runtime:pin-lock'")
    expect(patch, '安装后没有复核 —— 无法证明 install 没触发重新解析').toContain("'runtime:verify-lock'")
    // 只有「拒绝」没有「说明差异」时，升级依赖的人看不出改了什么版本，会倾向于删闸门。
    expect(patch, '锁漂移时不给差异摘要').toContain('lockfileDrift')
  })

  it('CI 直接打包那一步必须喂锁，且缓存 key 包含锁文件', () => {
    expect(workflow, 'CI 没给 DSH_DESKTOP_RUNTIME_LOCK，构建会 fail-loud 或静默解析').toContain('DSH_DESKTOP_RUNTIME_LOCK:')
    const key = workflow.slice(workflow.indexOf('key: dsh-win-unpacked-'), workflow.indexOf('steps.', workflow.indexOf('key: dsh-win-unpacked-')))
    expect(key, '本体缓存 key 没带锁文件 —— 换锁后仍命中旧产物，等于锁没生效').toContain('runtime-lock/pnpm-lock.yaml')
  })

  it('本机入口默认只读消费，重新生成必须显式开开关', () => {
    expect(local, 'harness:build 没把仓库锁传给上游').toContain('DSH_DESKTOP_RUNTIME_LOCK: lock')
    expect(local, '重新生成入口丢了').toContain('--refresh-runtime-lock')
    expect(local, '锁缺失时没有 fail-loud').toContain('缺少生产运行时锁')
  })

  it('锁文件本身存在且真的钉住了传递依赖', () => {
    const lock = readRepoFile('runtime-lock/pnpm-lock.yaml')
    expect(lock, '锁文件不是 v9 形态，生成方式可能换了').toContain("lockfileVersion: '9.0'")
    // 用 execa 当探针：它正是 2026-10-19 漂移的那个包，且是传递依赖，只钉直接依赖发现不了。
    expect(lock, '锁里没有 execa —— 可能是一份空壳锁').toMatch(/execa@\d+\.\d+\.\d+:/u)
    expect(lock.length, '锁文件过小，像被截断').toBeGreaterThan(100_000)
  })
})
