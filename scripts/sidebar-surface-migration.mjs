/**
 * 适配 DSH 0.2.3-alpha.4 对 `@deepseek-ai/dsh-session` 的拆包：`./surface` 子路径被移除。
 *
 * ## 为什么需要这个补丁
 *
 * dsh-better-sidebar 的 `lib/index.js` 顶部静态导入：
 *
 *   import { foldSurface, isSurfaceEligibleType } from "@deepseek-ai/dsh-session/surface";
 *
 * DSH 0.2.3-alpha.4（2026-12-05 发布）把 `dsh-session` 的 exports 里 `./surface` 与 `./fork`
 * 两个子路径移除了（Session 实现拆分到 `dsh-session-store` / `dsh-session-data`）。ESM 在
 * **实例化阶段**就校验导出路径，于是整层导入失败、fiber 静默不激活：
 *
 *   better-sidebar (dsh-better-sidebar): failed to import: Error [ERR_PACKAGE_PATH_NOT_EXPORTED]:
 *   Package subpath './surface' is not defined by "exports" in .../@deepseek-ai/dsh-session/package.json
 *
 * 上游修复在 PR omdsh-dev/DSH-better-sidebar#1331（open，2026-12-06 尚未合并）；issue #1328
 * 给出了最小修法。两者合并/发版前，本补丁让随包插件先在 alpha.4 上活下来。
 *
 * ## 做法与边界
 *
 * 把那一条 import 拆成两条根入口导入（**标识符与调用点一个不改**）：
 *
 *   import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";
 *   import { foldSurface } from "@deepseek-ai/dsh-session-store";
 *
 * 实测（2026-12-07，宿主 0.2.3-alpha.4 桌面打包版）：
 * - `dsh-session` 根导出仍含 `isSurfaceEligibleType`；
 * - `dsh-session-store@0.2.3-alpha.4`（随运行时提供）根导出含 `foldSurface`，签名未变
 *   （projections 参数为新增默认参数，旧调用兼容）。
 * 客户端 bundle（lib/client.js）不引用这两个标识符，无需改动。
 *
 * 2026-12-12 在宿主 **0.3.0-alpha.1** 上复核，结论不变、补丁继续必需：`dsh-session` 的 exports
 * 仍是 `.` / `./types` / `./src/*` / `./package.json`（没有 `./surface`），`foldSurface` 仍在
 * `dsh-session-store` 根导出、`isSurfaceEligibleType` 仍在 `dsh-session` 根导出。
 * ⚠️ 补丁 id 与哨兵里带的是 `alpha4`，那只是**首次引入时的版本号**，不代表「升到 0.3 就可删」。
 * 改名会同时影响已打过目录里的哨兵（幂等判据）与 manifest 的 `surfaceCompatibility`，故保留。
 *
 * 判据是那条 import 的**精确文本必须出现且仅出现一次**：上游换了写法就抛错拒绝，绝不猜。
 * 已打过（哨兵注释在场）直接返回 `unchanged`，可重复执行。原文留备份
 * `lib/index.pre-surface-migration.js` 便于核对与回滚。回执合并写进插件根目录的
 * `dsh-host-compatibility.json`（与 coding-oauth / workbuddy 补丁共用一份文件）。
 *
 * ## 上游合并后的退路
 *
 * 上游发布含 #1331 的新版后，import 行将不再是这条精确文本 → 本补丁返回 `unchanged`
 * 前仍会先做排除式断言：`lib/index.js` 若仍引用 `dsh-session/surface` 但形状变了，
 * 抛错让升级必须有人看一眼；若两个标识符改由别处导入（#1331 的 SurfaceKit 注入），
 * 精确行不存在且 `dsh-session/surface` 零出现，属良性 unchanged。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** alpha.3 及更早的精确导入行（构建产物里的字面量）。 */
const SURFACE_IMPORT_EXPECTED = 'import { foldSurface, isSurfaceEligibleType } from "@deepseek-ai/dsh-session/surface";'
/** 拆包后的两条根导入（顺序无关紧要；isSurfaceEligibleType 保持原来源，foldSurface 迁到 store）。 */
const ROOT_IMPORT_IS_SURFACE_ELIGIBLE = 'import { isSurfaceEligibleType } from "@deepseek-ai/dsh-session";'
const ROOT_IMPORT_FOLD_SURFACE = 'import { foldSurface } from "@deepseek-ai/dsh-session-store";'
/** 哨兵：已打过本补丁（幂等判据）。 */
const SURFACE_MIGRATION_SENTINEL = '/* dsh-webops: surface-migration-alpha4-v1 */'
const SURFACE_IMPORT_PATCHED = [
  SURFACE_MIGRATION_SENTINEL,
  ROOT_IMPORT_IS_SURFACE_ELIGIBLE,
  ROOT_IMPORT_FOLD_SURFACE,
].join('\n')
/** 哨兵在场时，这两条根导入必须同时在场 —— 否则是「半改」状态。 */
const REQUIRED_ROOT_IMPORTS = [ROOT_IMPORT_IS_SURFACE_ELIGIBLE, ROOT_IMPORT_FOLD_SURFACE]
/** 调用点守卫：这两个标识符必须仍在**正文**（import 之外）被引用。 */
const REQUIRED_IDENTIFIERS = ['foldSurface', 'isSurfaceEligibleType']

/**
 * 抹掉「本补丁自己会插入的两行」后的正文：单行 ESM import 与哨兵注释。
 *
 * 为什么要单独剥 import：早先的守卫是 `text.includes(identifier)` —— 而那两个标识符
 * 恰恰就在**本补丁刚刚写进去的 import 行里**，于是判据恒真，调用点被删光也照样通过。
 * 「只改 import 不改用法」这条保证必须落在正文上才成立。
 *
 * 只认单行 import 是安全的：本补丁的入口判据是 `SURFACE_IMPORT_EXPECTED` 逐字命中一次，
 * 多行/改写形状的 import 根本进不到这里（fail-closed 抛错）。
 * @param {string} text
 * @returns {string}
 */
function bodyWithoutImports(text) {
  return text.split('\n')
    .filter(line => !/^import\s/u.test(line) && line.trim() !== SURFACE_MIGRATION_SENTINEL)
    .join('\n')
}

export const SIDEBAR_SURFACE_MIGRATION = 'sidebar-surface-migration-alpha4-v1'

/**
 * 在插件 bundle 源码上做替换（纯函数，便于单测）。
 * @param {string} source - `lib/index.js` 原文。
 * @returns {{ text: string, patched: boolean }}
 */
export function migrateSurfaceImport(source) {
  if (source.includes(SURFACE_MIGRATION_SENTINEL)) {
    // 已打过：不允许再出现旧的子路径导入（比如备份误拷回来）。
    if (source.includes('@deepseek-ai/dsh-session/surface')) {
      throw new Error('哨兵在场但仍引用 dsh-session/surface —— 疑似旧文件覆盖了补丁结果，拒绝放行。')
    }
    // 哨兵只可能由本补丁写入（上游自行适配的文件不含哨兵，走下面 occurrences === 0 分支），
    // 所以「哨兵在场」严格等价于「我们改过」。此时若两条根导入缺任何一条，就是半改状态：
    // 插件照样会在实例化阶段挂掉，而物化日志还会打印「上游已自行适配，无需改动」——
    // 正好把最该看见的一句盖掉。必须拒绝放行，不能当成 unchanged。
    const missing = REQUIRED_ROOT_IMPORTS.filter(line => !source.includes(line))
    if (missing.length > 0) {
      throw new Error(`哨兵在场但缺少 ${String(missing.length)} 条根导入（半改状态），拒绝放行：`
        + `${missing.join(' / ')}；请核对 lib/index.js 与备份。`)
    }
    return { text: source, patched: false }
  }
  const occurrences = source.split(SURFACE_IMPORT_EXPECTED).length - 1
  if (occurrences === 0) {
    // fail-closed：精确行不在，但仍有子路径引用 → 上游换了写法，拒绝静默跳过。
    if (source.includes('@deepseek-ai/dsh-session/surface')) {
      throw new Error(
        'better-sidebar 的 surface 导入形状已变化（精确行未命中，但仍引用 dsh-session/surface）：'
        + '拒绝静默跳过，否则插件在 DSH 0.2.3-alpha.4 上导入即挂。请核对上游 bundle 并更新 '
        + 'SURFACE_IMPORT_EXPECTED。',
      )
    }
    // 精确行不在且无子路径引用：上游已自行适配（#1331 路线）——良性 unchanged。
    return { text: source, patched: false }
  }
  if (occurrences > 1) {
    throw new Error(`better-sidebar 的 surface 导入行出现 ${occurrences} 次（期望 1 次），拒绝自动改写；请核对上游 bundle 形状。`)
  }
  // 按行改写的前提是那条 import **独占一行**。压缩成一行的产物里它也可能是子串命中，
  // 那样替换后行结构不变、下面的一致性守卫会恒真，出错时报的还会是「调用点被改动」这种
  // 与真实原因无关的话。把前提写成判据，让它在源头就报准。
  if (!source.split('\n').includes(SURFACE_IMPORT_EXPECTED)) {
    throw new Error('better-sidebar 的 surface 导入行未独占一行（压缩产物？），拒绝按行改写；请核对上游 bundle 形状。')
  }
  const text = source.replace(SURFACE_IMPORT_EXPECTED, SURFACE_IMPORT_PATCHED)
  // ① 正文必须逐字未动 —— 这是「只改 import、调用点一个不改」的直接证据。
  if (bodyWithoutImports(text) !== bodyWithoutImports(source)) {
    throw new Error('改写后 import 之外的正文发生了变化（调用点被改动），拒绝写入；请核对上游 bundle 形状。')
  }
  // ② 两个标识符必须在正文里真被用到，而不只是出现在刚写进去的 import 行上。
  const body = bodyWithoutImports(text)
  for (const identifier of REQUIRED_IDENTIFIERS) {
    if (!new RegExp(String.raw`\b${identifier}\b`, 'u').test(body)) {
      throw new Error(`改写后正文里不再引用 ${identifier}，拒绝写入；请核对上游 bundle 形状。`)
    }
  }
  if (text.includes('@deepseek-ai/dsh-session/surface')) {
    throw new Error('改写后仍残留 dsh-session/surface 引用，拒绝写入；请核对上游 bundle 形状。')
  }
  return { text, patched: true }
}

/**
 * 物化/更新阶段就地适配插件 bundle，并写回执文件。
 * @param {string} pluginDir - 已解包插件目录。
 * @returns {{ changed: boolean, unchanged?: boolean, patch?: string, plugin?: string, originalSha256?: string, adaptedSha256?: string }}
 */
export function applySidebarSurfaceMigration(pluginDir) {
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  if (pkg.name !== 'dsh-better-sidebar') {
    throw new Error(`surface 迁移补丁仅适用于 dsh-better-sidebar，收到 ${pkg.name}`)
  }
  const entry = join(pluginDir, 'lib', 'index.js')
  const before = readFileSync(entry, 'utf8')
  const { text: after, patched } = migrateSurfaceImport(before)
  if (!patched) return { changed: false, unchanged: true }

  const backup = join(pluginDir, 'lib', 'index.pre-surface-migration.js')
  if (existsSync(backup)) {
    if (readFileSync(backup, 'utf8') !== before) throw new Error('已有备份与当前 bundle 不一致，拒绝覆盖。')
  } else writeFileSync(backup, before, { flag: 'wx' })
  writeFileSync(entry, after)

  const sha256 = (value) => createHash('sha256').update(value).digest('hex')
  const receiptPath = join(pluginDir, 'dsh-host-compatibility.json')
  const existing = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : {}
  const receipt = {
    ...existing,
    surfacePatch: SIDEBAR_SURFACE_MIGRATION,
    surfaceOriginalSha256: sha256(before),
    surfaceAdaptedSha256: sha256(after),
    surfaceNote: 'dsh-session ./surface 子路径在 DSH 0.2.3-alpha.4 被移除；foldSurface 改自 dsh-session-store 根导出、isSurfaceEligibleType 保持 dsh-session 根导出。上游 PR #1331 合并发版后本补丁自动变为 unchanged。',
  }
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  return { changed: true, plugin: `${pkg.name}@${pkg.version}`, ...receipt }
}
