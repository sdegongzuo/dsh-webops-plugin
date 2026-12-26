import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const HIJACKERS = ['fake-llm', 'llm-replay', 'mock-llm']

function readRepoFile(name: string): string {
  return readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
}

function yamlBody(text: string): string {
  return text.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')
}

function hasRow(body: string, id: string): boolean {
  return body.split('\n').some(line => line.trim().replace(/^-\s+/u, '') === `id: ${id}`)
}

function rowBlock(body: string, id: string): string {
  const lines = body.split('\n')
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

    expect(block, '少了 enabled: true，provider 不会参与选择')
      .toContain('enabled: true')
    expect(block, '少了 appMode: true，窗口宿主起不来')
      .toContain('appMode: true')
  })

  it('browser-cdp 必须默认停用（2026-09-19 主上定：桌面端用 electron provider 就够）', () => {
    expect(hasRow(body, 'browser-cdp'), '出货 patch 少了 browser-cdp 的默认停用条目').toBe(true)
    const block = rowBlock(body, 'browser-cdp')
    expect(block, 'browser-cdp 没带 disabled: true，会白白在每个用户机器上跑一个外部 Chrome provider')
      .toContain('disabled: true')
  })

  it('ptc-runtime 那行必须把 launch.executable 指到 DSH_PTC_NODE，并保留 process.execPath 兜底', () => {
    expect(hasRow(body, 'ptc-runtime'), '出货 patch 少了 ptc-runtime 的 config 覆盖').toBe(true)
    const block = rowBlock(body, 'ptc-runtime')
    expect(block, '覆盖丢了，桌面端 run_code 会起不来').toContain('launch:')
    expect(block, 'launch.kind 丢了 node-script：bootstrap 映射进执行世界的路径会变')
      .toContain('kind: node-script')
    expect(block, 'launch.executable 丢了，PTC 子进程会用 Electron 主 exe 起').toContain('executable:')
    expect(block, '又写回了上游已不读取的顶层 nodeExecutable（死键，静默失效）')
      .not.toContain('nodeExecutable:')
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
    const assertAt = workflow.indexOf('if ($pkg -ne $version) { throw')
    expect(workflow.indexOf(HARNESS_CLONE), '找不到 harness 克隆那一步，锚点失效了').toBeGreaterThan(-1)
    expect(assertAt, '版本断言排在了 harness 克隆之后 —— 那读到的可能是 harness 的 package.json')
      .toBeLessThan(workflow.indexOf(HARNESS_CLONE))
  })

  it.each(files)('%s：发布链里不许出现 `pnpm typecheck` / `pnpm test`（加过、跑不起来）', (file) => {
    const workflow = yamlBody(readRepoFile(file))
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
        expect(Number(match[1]), `${action}@v${match[1]} 声明的是 node20 运行时（>= v5 才是 node24）`)
          .toBeGreaterThanOrEqual(5)
      }
    }
  })
})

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
    expect(workflow).toContain('node scripts/build/package-portable.mjs')
    expect(workflow).not.toContain('node scripts/build/package-plugin-update.mjs')
    expect(workflow).toContain('node scripts/build/package-plugin-tarball.mjs')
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
  const script = readRepoFile('scripts/build/package-portable.mjs')

  it('提供 --lib-dir / --stage-root / --out / --keep-stage，任一传入即进安全模式', () => {
    for (const flag of ["'--lib-dir'", "'--stage-root'", "'--out'", "'--keep-stage'"]) {
      expect(script, `脚本不认识 ${flag}`).toContain(flag)
    }
    expect(script, '安全模式判定丢了 —— 传了保留参数还会走删除分支').toContain('safeMode')
  })

  it('安全模式暂存目录用 mkdtemp 建唯一新目录，全程不清理', () => {
    expect(script, '安全模式没用 mkdtemp —— 会和旧暂存目录复用/冲突').toContain('mkdtempSync')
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
