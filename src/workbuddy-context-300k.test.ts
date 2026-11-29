/**
 * workbuddy-context-300k 的单测：正向改写 + 必须拒绝/放过的反向场景。
 *
 * 反向验证是重点：这份补丁直接改写第三方包的两个 bundle，判据写松了会在插件升级后
 * 悄悄改坏别的行，写紧了又会让正常升级整包打包失败。所以这里既断言「改对了」，
 * 也断言「形状变了就抛错」「改完的代码还能跑」「抛错时不留半改状态」。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

// 与其他独立脚本单测一致：用 URL 动态导入，免掉 `.mjs` 的类型声明需求。
const {
  addContext300kTier,
  applyWorkbuddyContext300k,
  capContextBudgetAt300k,
  WORKBUDDY_CONTEXT_300K_PATCH,
} = await import(new URL('../scripts/workbuddy-context-300k.mjs', import.meta.url).href)

/** 造一行带 tab 缩进的源码，形状与 tsdown 产出一致。 */
const T = (n: number): string => '\t'.repeat(n)

/** 按 tsdown 的形状复刻那段选项列表 + 缺省预算函数（只保留被判据命中的行）。 */
const CLIENT_FIXTURE = [
  'function render() {',
  T(17) + 'onChange: (event) => {',
  T(18) + 'const picked = Number(event.target.value);',
  T(18) + 'setContextBudget(model.id, picked === model.nativeContextWindow ? void 0 : picked);',
  T(17) + '},',
  T(17) + 'children: [',
  T(18) + 'model.nativeContextWindow > 2e5 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {',
  T(19) + 'value: 2e5,',
  T(19) + 'children: "200K"',
  T(18) + '}) : null,',
  T(18) + 'model.nativeContextWindow > 5e5 ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {',
  T(19) + 'value: 5e5,',
  T(19) + 'children: "500K"',
  T(18) + '}) : null,',
  T(18) + 'children: "NATIVE"',
  T(17) + ']',
  '}',
  T(2) + 'function effectiveContextBudget(nativeContextWindow, savedBudget) {',
  T(3) + 'return savedBudget === void 0 ? nativeContextWindow : Math.min(nativeContextWindow, savedBudget);',
  T(2) + '}',
].join('\n')

/** 按 tsdown 的形状复刻 `applyContextBudgets`（前后各留一行，确认没改到别处）。 */
const HOST_FIXTURE = [
  'const OTHER = 1;',
  'function applyContextBudgets(catalog, budgets = {}) {',
  T(1) + 'return catalog.map((model) => ({',
  T(2) + '...model,',
  T(2) + 'contextWindow: budgets[model.id] === void 0 ? model.contextWindow : Math.min(model.contextWindow, budgets[model.id])',
  T(1) + '}));',
  '}',
  'const AFTER = 2;',
].join('\n')

/** 执行改写后的 `applyContextBudgets`，验证真实行为而不是文本相似。 */
function budgetAfter(source: string) {
  const start = source.indexOf('function applyContextBudgets')
  expect(start, '改写后找不到 applyContextBudgets').toBeGreaterThan(-1)
  const fn = source.slice(start, source.indexOf('\n}', start) + 2)
  const context: { applyContextBudgets?: (catalog: Array<Record<string, unknown>>, budgets: Record<string, number>) => Array<{ contextWindow: number; name?: string }> } = {}
  runInNewContext(`${fn}\nglobalThis.__fn = applyContextBudgets;`, context)
  const apply = context.applyContextBudgets
  if (apply === undefined) throw new Error('改写后的 applyContextBudgets 没能执行')
  return (catalog: Array<Record<string, unknown>>, budgets: Record<string, number>) =>
    apply(catalog, budgets)[0] as { contextWindow: number; name?: string }
}

describe('addContext300kTier', () => {
  it('插入 300K 档、缺省预算改 300K、选择不再折叠成 undefined', () => {
    const { text, patched } = addContext300kTier(CLIENT_FIXTURE)
    expect(patched).toBe(true)
    // 新档在 200K 之后、500K 之前 —— 顺序即用户看到的下拉顺序。
    const at200 = text.indexOf('children: "200K"')
    const at300 = text.indexOf('children: "300K"')
    const at500 = text.indexOf('children: "500K"')
    expect(at300).toBeGreaterThan(at200)
    expect(at300).toBeLessThan(at500)
    expect(text).toContain('model.nativeContextWindow > 3e5 ?');
    expect(text).toContain('value: 3e5,');
    // 缺省不再是原生窗口。
    expect(text).toContain('const fallback = Math.min(nativeContextWindow, 3e5);');
    expect(text).not.toContain('savedBudget === void 0 ? nativeContextWindow');
    // 下拉里每一档（含原生窗口）都必须能真的存进去。
    expect(text).toContain('setContextBudget(model.id, picked);');
    expect(text).not.toContain('picked === model.nativeContextWindow');
  });

  it('已打过（哨兵在场）时原样返回，可重复执行', () => {
    const once = addContext300kTier(CLIENT_FIXTURE)
    const twice = addContext300kTier(once.text)
    expect(twice.patched).toBe(false)
    expect(twice.text).toBe(once.text)
  });

  it('选项列表形状变了就拒绝（零命中）', () => {
    const reshaped = CLIENT_FIXTURE.replace('value: 2e5,', 'value: 200000,')
    expect(() => addContext300kTier(reshaped)).toThrowError(/选项列表命中 0 处/);
  });

  it('同一段出现两次就拒绝（形状不再唯一）', () => {
    const doubled = CLIENT_FIXTURE + '\n' + CLIENT_FIXTURE.split('\n').slice(6, 10).join('\n')
    expect(() => addContext300kTier(doubled)).toThrowError(/命中 2 处/);
  });

  it('缺省函数在、但那行 return 被改过时拒绝', () => {
    const drifted = CLIENT_FIXTURE.replace(
      'return savedBudget === void 0 ? nativeContextWindow : Math.min(nativeContextWindow, savedBudget);',
      'return Math.min(nativeContextWindow, savedBudget ?? nativeContextWindow);',
    )
    expect(() => addContext300kTier(drifted)).toThrowError(/effectiveContextBudget 函数命中 0 处/);
  });
});

describe('capContextBudgetAt300k', () => {
  it('缺省预算从原生窗口改成 300K 封顶，显式值仍按原生窗口钳制', () => {
    const { text, patched } = capContextBudgetAt300k(HOST_FIXTURE)
    expect(patched).toBe(true)
    const fn = budgetAfter(text)
    const windowOf = (contextWindow: number, budgets: Record<string, number> = {}) =>
      fn([{ id: 'm', contextWindow }], budgets).contextWindow
    // 960K 的模型没有显式预算 → 下发 300K（「默认选中 300K」在 host 侧的效果）。
    expect(windowOf(960000)).toBe(300000)
    // 200K 的模型不会被「抬」到 300K。
    expect(windowOf(200000)).toBe(200000)
    // 显式选原生窗口仍然生效，不被 300K 误伤。
    expect(windowOf(960000, { m: 960000 })).toBe(960000)
    // 显式 300K 就是 300K；显式值超过原生窗口时仍被原生窗口钳住。
    expect(windowOf(960000, { m: 300000 })).toBe(300000)
    expect(windowOf(200000, { m: 500000 })).toBe(200000)
    // 其余字段原样透传。
    expect(fn([{ id: 'm', contextWindow: 960000, name: 'Hy4' }], {}).name).toBe('Hy4')
  });

  it('已打过时原样返回', () => {
    const once = capContextBudgetAt300k(HOST_FIXTURE)
    const twice = capContextBudgetAt300k(once.text)
    expect(twice.patched).toBe(false)
    expect(twice.text).toBe(once.text)
  });

  it('applyContextBudgets 形状变了就拒绝', () => {
    const drifted = HOST_FIXTURE.replace('budgets = {}', 'budgets = Object.create(null)')
    expect(() => capContextBudgetAt300k(drifted)).toThrowError(/applyContextBudgets 函数命中 0 处/);
  });
});

/** 铺一个最小可用的插件目录：两个 bundle + package.json，外加一个不相关的 chunk 作噪音。 */
function pluginFixture(name = 'dsh-connect-workbuddy') {
  const dir = mkdtempSync(join(tmpdir(), 'wb-context-300k-'))
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '5.32.2' }))
  writeFileSync(join(dir, 'lib', 'client.js'), CLIENT_FIXTURE)
  writeFileSync(join(dir, 'lib', 'host-heartbeat-BzLG5nC2.js'), HOST_FIXTURE)
  writeFileSync(join(dir, 'lib', 'index.js'), 'export const unrelated = 1;')
  return dir
}

describe('applyWorkbuddyContext300k', () => {
  it('两个 bundle 都改到，并写备份与合并回执', () => {
    const dir = pluginFixture()
    // 先放一份既有回执（模拟 coding-oauth 已经写过），确认是合并不是覆盖。
    writeFileSync(join(dir, 'dsh-host-compatibility.json'), JSON.stringify({ patch: 'strip-preset-default-model-v1' }))

    const receipt = applyWorkbuddyContext300k(dir)
    expect(receipt.changed).toBe(true)
    expect(receipt.uiPatch).toBe(WORKBUDDY_CONTEXT_300K_PATCH)
    expect(receipt.uiPatches).toEqual(['client-300k-option', 'client-default-300k', 'client-store-picked', 'host-default-300k'])
    expect(receipt.patch, '既有回执字段被覆盖了').toBe('strip-preset-default-model-v1')

    const client = readFileSync(join(dir, 'lib', 'client.js'), 'utf8')
    expect(client).toContain('children: "300K"')
    expect(readFileSync(join(dir, 'lib', 'client.pre-context-300k.js'), 'utf8')).toBe(CLIENT_FIXTURE)
    expect(readFileSync(join(dir, 'lib', 'host-heartbeat-BzLG5nC2.js'), 'utf8')).toContain('Math.min(model.contextWindow, 3e5)')
    expect(readFileSync(join(dir, 'lib', 'host-heartbeat-BzLG5nC2.pre-context-300k.js'), 'utf8')).toBe(HOST_FIXTURE)
    expect(readFileSync(join(dir, 'lib', 'index.js'), 'utf8'), '无关文件被改了').toBe('export const unrelated = 1;')

    const onDisk = JSON.parse(readFileSync(join(dir, 'dsh-host-compatibility.json'), 'utf8'))
    expect(onDisk.uiPatch).toBe(WORKBUDDY_CONTEXT_300K_PATCH)
    expect(onDisk.uiOriginalSha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(onDisk.uiAdaptedSha256).not.toBe(onDisk.uiOriginalSha256)
  });

  it('重复执行返回 unchanged，且不再改文件', () => {
    const dir = pluginFixture()
    applyWorkbuddyContext300k(dir)
    const afterFirst = readFileSync(join(dir, 'lib', 'client.js'), 'utf8')
    const second = applyWorkbuddyContext300k(dir)
    expect(second.unchanged).toBe(true)
    expect(readFileSync(join(dir, 'lib', 'client.js'), 'utf8')).toBe(afterFirst)
  });

  it('host chunk 的哈希名变了也能找到；命中两个时拒绝', () => {
    const dir = pluginFixture()
    writeFileSync(join(dir, 'lib', 'host-heartbeat-NEWhash123.js'), HOST_FIXTURE)
    // 两个 chunk 都命中 → 判据不再唯一，必须拒绝而不是随便挑一个。
    expect(() => applyWorkbuddyContext300k(dir)).toThrowError(/host bundle 命中 2 个/);
  });

  it('插件名不是 dsh-connect-workbuddy 时拒绝', () => {
    const dir = pluginFixture('dsh-better-sidebar')
    expect(() => applyWorkbuddyContext300k(dir)).toThrowError(/仅适用于 dsh-connect-workbuddy/);
  });

  it('上游改了选项列表形状时整次物化失败，不留半改状态', () => {
    const dir = pluginFixture()
    writeFileSync(join(dir, 'lib', 'client.js'), CLIENT_FIXTURE.replace('children: "200K"', 'children: "200 k"'))
    const before = readFileSync(join(dir, 'lib', 'host-heartbeat-BzLG5nC2.js'), 'utf8')
    expect(() => applyWorkbuddyContext300k(dir)).toThrowError(/选项列表命中 0 处/);
    // 抛错发生在写盘之前：host bundle 必须原样，不能出现「改了一半」的插件目录。
    expect(readFileSync(join(dir, 'lib', 'host-heartbeat-BzLG5nC2.js'), 'utf8')).toBe(before)
    expect(readdirSync(join(dir, 'lib')).filter(n => n.includes('pre-context-300k'))).toEqual([])
  });
});
