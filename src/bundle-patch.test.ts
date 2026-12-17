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
import { describe, expect, it } from 'vitest'

/** 会改变用户真实对话行为的插件名（不是「调试工具」，是「出厂即劫持」）。 */
const HIJACKERS = ['fake-llm', 'llm-replay', 'mock-llm']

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

describe('发布链的身份契约：签出哪个 ref、版本对不对得上、门禁在不在', () => {
  const files = ['.github/workflows/release.yml'] as const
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

  it('本作业上传插件 zip 与 tarball，不在这里创建 GitHub Release', () => {
    expect(workflow).toContain('dsh-webops-plugin-v$version.zip')
    expect(workflow).toContain('node scripts/package-portable.mjs')
    expect(workflow).not.toContain('node scripts/package-plugin-update.mjs')
    expect(workflow).toContain('node scripts/package-plugin-tarball.mjs')
    expect(workflow).toContain('upload-artifact@v4')
    expect(workflow).toContain('name: plugin-packages')
    const desktop = workflow.match(/uses: sdegongzuo\/dsh-portable\/\.github\/workflows\/release\.yml@([a-f0-9]{40})/)
    expect(desktop).not.toBeNull()
    expect(workflow).toContain("desktop_ref: '" + desktop![1] + "'")
    expect(workflow).toContain('needs: portable-win-x64')
    expect(workflow).not.toContain('gh release create')
    expect(workflow).not.toContain('--clobber')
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
