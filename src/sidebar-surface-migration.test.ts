/**
 * sidebar-surface-migration 的单测：正向改写 + 必须拒绝/放过的反向场景。
 *
 * 与 coding-oauth / workbuddy 补丁单测同口径：断言「改对了」，也断言「形状变了就抛错」
 * 「上游已自行适配时良性 unchanged」「抛错时不留半改状态」「改完的代码可被真实解析」。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const {
  applySidebarSurfaceMigration,
  migrateSurfaceImport,
  SIDEBAR_SURFACE_MIGRATION,
} = await import(new URL('../scripts/sidebar-surface-migration.mjs', import.meta.url).href)

/** 按构建产物形状复刻 alpha.3 时代的导入行（判据的精确目标）。 */
const OLD_IMPORT = 'import { foldSurface, isSurfaceEligibleType } from "@deepseek-ai/dsh-session/surface";'

/** 一段带两个调用点的最小 bundle 形状。 */
const FIXTURE = [
  'import { once } from "node:events";',
  OLD_IMPORT,
  'export function run(events) {',
  '\tconst fold = foldSurface(events);',
  '\treturn events.filter((event) => isSurfaceEligibleType(event.type));',
  '}',
].join('\n')

describe('migrateSurfaceImport（纯函数）', () => {
  it('把 ./surface 子路径导入拆成两条根导入，标识符与调用点不动', () => {
    const { text, patched } = migrateSurfaceImport(FIXTURE)
    expect(patched).toBe(true)
    expect(text).not.toContain('@deepseek-ai/dsh-session/surface')
    expect(text).toContain('import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";')
    expect(text).toContain('import { foldSurface } from "@deepseek-ai/dsh-session-store";')
    expect(text).toContain('const fold = foldSurface(events);')
    expect(text).toContain('isSurfaceEligibleType(event.type)')
    expect(text).toContain('/* dsh-webops: surface-migration-alpha4-v1 */')
  })

  it('已打过（哨兵在场）→ unchanged；哨兵在场却仍有子路径引用 → 拒绝', () => {
    const once = migrateSurfaceImport(FIXTURE).text
    const second = migrateSurfaceImport(once)
    expect(second.patched).toBe(false)
    // 旧文件误拷回来：哨兵 + 子路径并存 → fail-closed
    expect(() => migrateSurfaceImport(once.replace(
      'import { foldSurface } from "@deepseek-ai/dsh-session-store";',
      OLD_IMPORT,
    ))).toThrow(/哨兵在场但仍引用/)
  })

  it('形状变化（上游改写法）→ 抛错，不静默跳过', () => {
    const drifted = FIXTURE.replace(OLD_IMPORT, 'import { foldSurface } from "@deepseek-ai/dsh-session/surface";')
    expect(() => migrateSurfaceImport(drifted)).toThrow(/形状已变化/)
  })

  it('精确行出现两次 → 拒绝', () => {
    expect(() => migrateSurfaceImport(FIXTURE + '\n' + FIXTURE)).toThrow(/出现 2 次/)
  })

  it('上游已自行适配（无子路径引用）→ 良性 unchanged', () => {
    const adapted = FIXTURE.replace(OLD_IMPORT, '/* upstream: SurfaceKit injection */')
    const { patched } = migrateSurfaceImport(adapted)
    expect(patched).toBe(false)
  })

  // 这一条针对的是**曾经恒真**的守卫：早先的实现只查 `text.includes('foldSurface')`，
  // 而这两个标识符就在补丁刚写进去的 import 行里 —— 调用点被删光也照样「通过」。
  // 现在判据落在「import 之外的正文」上，所以这两种改坏都必须被拦下来。
  it('改写后正文里不再引用某个标识符 → 拒绝（调用点被删光）', () => {
    // 夹具里每个标识符各只有一处调用；删掉它，正文就没有引用了。
    // 旧守卫（`text.includes`）在这里会**照样通过** —— 因为标识符还在补丁写的 import 行里。
    expect(() => migrateSurfaceImport(
      FIXTURE.replace('\tconst fold = foldSurface(events);', '\tconst fold = events;'),
    )).toThrow(/正文里不再引用 foldSurface/u)
    expect(() => migrateSurfaceImport(
      FIXTURE.replace('isSurfaceEligibleType(event.type)', 'true'),
    )).toThrow(/正文里不再引用 isSurfaceEligibleType/u)
  })

  it('源文本自带的正文改动随补丁原样保留（判据只拦补丁造成的差异）', () => {
    // 这条用来说清 bodyWithoutImports 的**边界**：它比的是「打补丁前后」，两面共享源文本里
    // 已有的改动，所以不会误判。真正拦「调用点被删」的是上面那条标识符守卫。
    const tampered = FIXTURE.replace('\treturn events.filter', '\treturn events.slice(0).filter')
    const patched = migrateSurfaceImport(tampered)
    expect(patched.patched).toBe(true)
    expect(patched.text).toContain('events.slice(0).filter')
  })

  it('哨兵在场但根导入缺一条 → 半改状态，拒绝放行', () => {
    const patched = migrateSurfaceImport(FIXTURE).text
    // 两种残缺形态：只剩 session 那条 / 只剩 store 那条。
    for (const keep of ['isSurfaceEligibleType', 'foldSurface']) {
      const drop = keep === 'foldSurface'
        ? 'import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";'
        : 'import { foldSurface } from "@deepseek-ai/dsh-session-store";'
      const half = String(patched).split('\n').filter((line: string) => line !== drop).join('\n')
      expect(() => migrateSurfaceImport(half)).toThrow(/半改状态/u)
    }
  })

  it('导入行未独占一行（压缩产物）→ 明确拒绝，不误报成「调用点被改动」', () => {
    const oneLine = FIXTURE.replace(/\n/gu, ' ')
    expect(() => migrateSurfaceImport(oneLine)).toThrow(/未独占一行/u)
  })
  it('改写后的代码语法合法（剥掉 ESM 壳后可整体解析）', () => {
    const patched = migrateSurfaceImport(FIXTURE).text
    const body = patched.replace(/^import .*$/gm, '').replace(/^export /gm, '')
    expect(() => new Function(body)).not.toThrow()
    // 哨兵与两条根导入必须原样保留（壳的合法性由真实 import 探针覆盖）
    expect(patched).toContain('from "@deepseek-ai/dsh-session-store"')
    expect(patched).toContain('from "@deepseek-ai/dsh-session";')
  })
})

describe('applySidebarSurfaceMigration（目录级）', () => {
  function makePluginDir(fixture: string) {
    const dir = mkdtempSync(join(tmpdir(), 'sidebar-surface-'))
    const pluginDir = join(dir, 'dsh-better-sidebar')
    mkdirSync(join(pluginDir, 'lib'), { recursive: true })
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-better-sidebar', version: '0.33.0' }))
    writeFileSync(join(pluginDir, 'lib', 'index.js'), fixture)
    return { dir, pluginDir }
  }

  it('正向：改写 + 留备份 + 写回执，幂等重放返回 unchanged', () => {
    const { dir, pluginDir } = makePluginDir(FIXTURE)
    const r1 = applySidebarSurfaceMigration(pluginDir)
    expect(r1.changed).toBe(true)
    expect(r1.surfacePatch).toBe(SIDEBAR_SURFACE_MIGRATION)
    const patched = readFileSync(join(pluginDir, 'lib', 'index.js'), 'utf8')
    expect(patched).not.toContain('@deepseek-ai/dsh-session/surface')
    expect(readFileSync(join(pluginDir, 'lib', 'index.pre-surface-migration.js'), 'utf8')).toBe(FIXTURE)
    const receipt = JSON.parse(readFileSync(join(pluginDir, 'dsh-host-compatibility.json'), 'utf8'))
    expect(receipt.surfacePatch).toBe(SIDEBAR_SURFACE_MIGRATION)
    const r2 = applySidebarSurfaceMigration(pluginDir)
    expect(r2.unchanged).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('非目标插件直接拒绝', () => {
    const { dir, pluginDir } = makePluginDir(FIXTURE)
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'other-plugin', version: '1.0.0' }))
    expect(() => applySidebarSurfaceMigration(pluginDir)).toThrow(/仅适用于 dsh-better-sidebar/)
    rmSync(dir, { recursive: true, force: true })
  })

  it('形状漂移 → 抛错且不写任何文件', () => {
    const drifted = FIXTURE.replace(OLD_IMPORT, 'import { foldSurface } from "@deepseek-ai/dsh-session/surface";')
    const { dir, pluginDir } = makePluginDir(drifted)
    expect(() => applySidebarSurfaceMigration(pluginDir)).toThrow(/形状已变化/)
    expect(readFileSync(join(pluginDir, 'lib', 'index.js'), 'utf8')).toBe(drifted)
    // 抛错时**一个文件都不许落**：bundle 保持原样之外，备份与回执也不该出现。
    // （原写法是 `readFileSync(cond ? X : X)` 的三元同义反复，等于只把 index.js 读了一遍，
    //   备份/回执有没有写进去完全没验到。）
    expect(existsSync(join(pluginDir, 'lib', 'index.pre-surface-migration.js'))).toBe(false)
    expect(existsSync(join(pluginDir, 'dsh-host-compatibility.json'))).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })
})
