/**
 * 给 dsh-connect-workbuddy 的「DSH 上下文预算」下拉加一档 300K，并让所有模型默认落在这一档。
 *
 * ## 为什么要打这个补丁
 *
 * 插件模型行右侧那个 `<select>`（`lib/client.js` 的 `.dsm-workbuddy-context-budget`）只给三档：
 * 原生窗口 > 200K 才出现的 `200K`、原生窗口 > 500K 才出现的 `500K`、以及原生窗口本身。
 * 对 960K / 1M 的模型来说 200K 与 500K 之间没有中间档，而 500K 对上游节流来说已经偏大。
 * 需要的是「比 200K 宽、比 500K 省」的 300K，并且**所有模型一开始就落在这一档**。
 *
 * ## 改了什么（四处，全部在插件 bundle 上就地改写）
 *
 * 1. `lib/client.js` 选项列表：在 200K 与 500K 之间插入 `300K`（判据 `nativeContextWindow > 3e5`，
 *    与既有两档「只有比这档更大才给这档」的口径一致）。
 * 2. `lib/client.js` 的 `effectiveContextBudget`：没有显式预算时返回 `min(原生窗口, 300K)`，
 *    不再返回原生窗口。这是「默认选中 300K」生效的地方。
 * 3. `lib/client.js` 的 `onChange`：选了哪档就存哪档，不再把「等于原生窗口」折叠成「不存条目」。
 *    上游这么折叠是为了让「不设预算」继续跟随上游窗口（issue #215），但 300K 成为缺省之后，
 *    折叠会让下拉里的 960K / 1M 选项**点了也存不进去**（存 undefined 又被解析回 300K）。
 *    本补丁因此把「原生窗口」也做成显式值，代价是它从此固定在当时那个数字上，
 *    不再跟随上游后续上调 —— 这个取舍由「默认 300K」这个需求本身决定。
 * 4. `lib/host-heartbeat-<hash>.js` 的 `applyContextBudgets`：缺省值由原生窗口改成
 *    `min(原生窗口, 300K)`。**这一处不能省**：只改卡片的话，界面显示 300K、DSH 实际仍按 1M 下发，
 *    正是上游 issue #215 那类「控件写的和真值不是一回事」。显式值仍按原来的 `Math.min` 处理。
 *
 * ## 边界与升级
 *
 * 每处替换的判据都是「这段精确文本必须出现且仅出现一次」：插件升级换了写法就抛错拒绝，绝不猜。
 * 已打过（哨兵注释在场）直接返回 `unchanged`，可重复执行。原文留备份便于核对与回滚：
 *
 *   lib/client.pre-context-300k.js
 *   lib/host-heartbeat-<hash>.pre-context-300k.js
 *
 * 回执合并写进插件根目录的 `dsh-host-compatibility.json`（与 coding-oauth 的两个补丁共用一份文件）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WORKBUDDY_CONTEXT_300K_PATCH = 'workbuddy-context-300k-v1'

/** 哨兵：client bundle 已打过本补丁（幂等判据，同时让人在 diff 里一眼认出改动）。 */
const CLIENT_SENTINEL = '/* dsh-webops: context-budget-300k-v1 */'
/** 哨兵：host bundle 已打过本补丁。 */
const HOST_SENTINEL = '/* dsh-webops: context-budget-default-300k-v1 */'

/** 新增档位的取值与文案：一处定义，三处替换共用。`3e5` 保持上游 `2e5` / `5e5` 的字面量口径。 */
const NEW_TIER = 3e5
const NEW_TIER_LITERAL = '3e5'
const NEW_TIER_LABEL = '300K'

/** 按 tsdown 的原样格式取一行：`indent` 个 tab + 正文。 */
const line = (indent, body) => '\t'.repeat(indent) + body

/** client bundle 里「200K 档 + 500K 档」那四行原文（缩进 18 / 19）。 */
const CLIENT_OPTIONS_EXPECTED = [
  line(18, 'model.nativeContextWindow > 2e5 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {'),
  line(19, 'value: 2e5,'),
  line(19, 'children: "200K"'),
  line(18, '}) : null,'),
].join('\n')

/** 在 200K 之后插入 300K 档，其余原样保留。 */
const CLIENT_OPTIONS_PATCHED = [
  CLIENT_OPTIONS_EXPECTED,
  line(18, CLIENT_SENTINEL),
  line(18, `model.nativeContextWindow > ${NEW_TIER_LITERAL} ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {`),
  line(19, `value: ${NEW_TIER_LITERAL},`),
  line(19, `children: "${NEW_TIER_LABEL}"`),
  line(18, '}) : null,'),
].join('\n')

/** `effectiveContextBudget`：决定下拉「当前选中哪一档」。 */
const CLIENT_DEFAULT_EXPECTED = [
  line(2, 'function effectiveContextBudget(nativeContextWindow, savedBudget) {'),
  line(3, 'return savedBudget === void 0 ? nativeContextWindow : Math.min(nativeContextWindow, savedBudget);'),
  line(2, '}'),
].join('\n')

/** 缺省改 300K 封顶；显式预算仍按原生窗口钳制（用户主动选更大的档必须生效）。 */
const CLIENT_DEFAULT_PATCHED = [
  line(2, 'function effectiveContextBudget(nativeContextWindow, savedBudget) {'),
  line(3, CLIENT_SENTINEL),
  line(3, `const fallback = Math.min(nativeContextWindow, ${NEW_TIER_LITERAL});`),
  line(3, 'return savedBudget === void 0 ? fallback : Math.min(nativeContextWindow, savedBudget);'),
  line(2, '}'),
].join('\n')

/** `onChange` 里把「等于原生窗口就折叠成 undefined」的那次改写。 */
const CLIENT_SELECT_EXPECTED = line(18, 'setContextBudget(model.id, picked === model.nativeContextWindow ? void 0 : picked);')
/** 改成「选哪档存哪档」：否则 300K 缺省下，原生窗口那档点了等于没点。 */
const CLIENT_SELECT_PATCHED = line(18, 'setContextBudget(model.id, picked);')

/** host bundle 里 `applyContextBudgets` 的原文。 */
const HOST_BUDGET_EXPECTED = [
  'function applyContextBudgets(catalog, budgets = {}) {',
  line(1, 'return catalog.map((model) => ({'),
  line(2, '...model,'),
  line(2, 'contextWindow: budgets[model.id] === void 0 ? model.contextWindow : Math.min(model.contextWindow, budgets[model.id])'),
  line(1, '}));'),
  '}',
].join('\n')

/** 缺省值换成 300K 封顶，其余语义不动（显式值照旧 `Math.min` 到原生窗口）。 */
const HOST_BUDGET_PATCHED = [
  'function applyContextBudgets(catalog, budgets = {}) {',
  line(1, HOST_SENTINEL),
  line(1, `const fallback = (model) => Math.min(model.contextWindow, ${NEW_TIER_LITERAL});`),
  line(1, 'return catalog.map((model) => ({'),
  line(2, '...model,'),
  line(2, 'contextWindow: budgets[model.id] === void 0 ? fallback(model) : Math.min(model.contextWindow, budgets[model.id])'),
  line(1, '}));'),
  '}',
].join('\n')

/**
 * 替换一次并断言命中次数。判据松了会在插件升级后悄悄改坏别的行，紧了会让正常升级整包失败，
 * 所以零命中（上游改了写法）与多次命中（形状不再唯一）都当场抛错。
 */
function replaceOnce(source, expected, patched, label) {
  const occurrences = source.split(expected).length - 1
  if (occurrences !== 1) {
    throw new Error(`WorkBuddy 插件的${label}命中 ${occurrences} 处（期望 1 处），拒绝自动改写；`
      + '请核对上游 bundle 形状并更新 scripts/workbuddy-context-300k.mjs。')
  }
  return source.replace(expected, patched)
}

/**
 * 在 client bundle 上加 300K 档、把缺省预算落到 300K、并让下拉的每次选择都真实落库。
 * @param {string} source - `lib/client.js` 原文。
 * @returns {{ text: string, patched: boolean }} 已打过时 `patched` 为 false。
 */
export function addContext300kTier(source) {
  if (source.includes(CLIENT_SENTINEL)) return { text: source, patched: false }
  let text = replaceOnce(source, CLIENT_OPTIONS_EXPECTED, CLIENT_OPTIONS_PATCHED, '上下文预算选项列表')
  text = replaceOnce(text, CLIENT_DEFAULT_EXPECTED, CLIENT_DEFAULT_PATCHED, 'effectiveContextBudget 函数')
  text = replaceOnce(text, CLIENT_SELECT_EXPECTED, CLIENT_SELECT_PATCHED, '上下文预算 onChange')
  // 插入的档位必须真的在位，否则「选项加了但选不到」这种半成品会被静默放过。
  if (!text.includes(`value: ${NEW_TIER_LITERAL},`) || !text.includes(`children: "${NEW_TIER_LABEL}"`)) {
    throw new Error('插入 300K 档后找不到它的取值/文案，拒绝写入。')
  }
  return { text, patched: true }
}

/**
 * 在 host bundle 上把「没有显式预算」的模型也压到 300K 以内，与卡片显示的档位对齐。
 * 幂等由哨兵先挡：判据是**未改写前**的原文，改写过的文本里已经没有它。
 * @param {string} source - host bundle（`lib/host-heartbeat-*.js`）原文。
 * @returns {{ text: string, patched: boolean }}
 */
export function capContextBudgetAt300k(source) {
  if (source.includes(HOST_SENTINEL)) return { text: source, patched: false }
  const text = replaceOnce(source, HOST_BUDGET_EXPECTED, HOST_BUDGET_PATCHED, 'applyContextBudgets 函数')
  if (!text.includes(`Math.min(model.contextWindow, ${NEW_TIER_LITERAL})`)) throw new Error('改写后找不到 300K 封顶，拒绝写入。')
  return { text, patched: true }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/**
 * 定位 host 半边 bundle。tsdown 给 chunk 带内容哈希（`host-heartbeat-<hash>.js`），不能写死文件名；
 * 判据是「含 `applyContextBudgets` 原文或其哨兵」，命中数不是 1 就拒绝往下走。
 */
function hostBundlePath(pluginDir) {
  const libDir = join(pluginDir, 'lib')
  const candidates = readdirSync(libDir).filter(name => /^host-heartbeat-[\w-]+\.js$/u.test(name))
  // 判据要同时认「原文」与「哨兵」：已打过补丁的 chunk 里原文已被替换掉，只认原文会让重复执行
  // 报「命中 0 个」——那是幂等失效，不是形状变了。
  const hits = candidates.filter((name) => {
    const text = readFileSync(join(libDir, name), 'utf8')
    return text.includes(HOST_BUDGET_EXPECTED) || text.includes(HOST_SENTINEL)
  })
  if (hits.length !== 1) {
    throw new Error(`WorkBuddy 插件的 host bundle 命中 ${hits.length} 个（期望 1 个）：${candidates.join(', ')}；`
      + 'applyContextBudgets 的形状可能已变化，请核对后更新 scripts/workbuddy-context-300k.mjs。')
  }
  return join(libDir, hits[0])
}

/**
 * 物化阶段就地打补丁并写回执。
 * @param {string} pluginDir - 已解包的 `dsh-connect-workbuddy` 目录。
 * @returns 回执摘要；`unchanged: true` 表示本补丁已打过（可重复执行）。
 */
export function applyWorkbuddyContext300k(pluginDir) {
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  if (pkg.name !== 'dsh-connect-workbuddy') {
    throw new Error(`该上下文预算补丁仅适用于 dsh-connect-workbuddy，收到 ${pkg.name}`)
  }

  const clientPath = join(pluginDir, 'lib', 'client.js')
  const hostPath = hostBundlePath(pluginDir)
  const clientBefore = readFileSync(clientPath, 'utf8')
  const hostBefore = readFileSync(hostPath, 'utf8')

  const client = addContext300kTier(clientBefore)
  const host = capContextBudgetAt300k(hostBefore)
  if (!client.patched && !host.patched) return { changed: false, unchanged: true }

  // 备份：与 coding-oauth 的 `.pre-inline-assert.js` 同口径，`wx` 保证不把改过的内容当原文存。
  const backups = [
    [clientPath, clientBefore, join(pluginDir, 'lib', 'client.pre-context-300k.js')],
    [hostPath, hostBefore, `${hostPath.slice(0, -'.js'.length)}.pre-context-300k.js`],
  ]
  for (const [source, before, backup] of backups) {
    if (existsSync(backup)) {
      if (readFileSync(backup, 'utf8') !== before) throw new Error(`已有备份与当前 ${source} 不一致，拒绝覆盖。`)
    } else writeFileSync(backup, before, { flag: 'wx' })
  }
  if (client.patched) writeFileSync(clientPath, client.text)
  if (host.patched) writeFileSync(hostPath, host.text)

  const applied = [
    ...client.patched ? ['client-300k-option', 'client-default-300k', 'client-store-picked'] : [],
    ...host.patched ? ['host-default-300k'] : [],
  ]
  const receiptPath = join(pluginDir, 'dsh-host-compatibility.json')
  const existing = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : {}
  const receipt = {
    ...existing,
    uiPatch: WORKBUDDY_CONTEXT_300K_PATCH,
    uiPatches: applied,
    uiOriginalSha256: sha256(`${clientBefore}\u0000${hostBefore}`),
    uiAdaptedSha256: sha256(`${client.text}\u0000${host.text}`),
    uiNote: '上下文预算下拉增加 300K 档；无显式预算时卡片与 host 下发都按 min(原生窗口, 300K)，所有模型默认落在这一档。',
  }
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  return { changed: true, plugin: `${pkg.name}@${pkg.version}`, ...receipt }
}
