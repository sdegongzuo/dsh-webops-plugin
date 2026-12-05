/**
 * 外部工具子进程环境的 Windows 系统变量补全。
 *
 * 为什么需要（2026-12-04 实证）：
 * - `run_code` 的执行体由 @deepseek-ai/dsh-ptc-runtime-node 启动，其 `clearProgramEnvironment` 只保留
 *   PATH/PATHEXT/SYSTEMROOT/WINDIR/TEMP/TMP 六个键（本机实测该进程 `Object.keys(process.env)` 为 0）。
 * - 在该进程里直接 `execFileSync('pwsh', …)`（未传 env/cwd），pwsh 以 `SystemDrive=[]` 启动，
 *   在 cwd 下创建 `%SystemDrive%\ProgramData\Microsoft\Windows\Caches\*.db`（4 个属性系统缓存库）；
 *   对照组补上 SystemDrive/ProgramData 后不再创建。用户工作区里出现同名目录即此机制。
 * - 注册表里多处路径写作 `%SystemDrive%\ProgramData\...`，变量缺失时 `ExpandEnvironmentStrings`
 *   不展开，Win32 把它当相对路径落到 cwd。
 *
 * 本模块是本仓库可控范围内的**防御**：凡本仓库 spawn 的 Win32/Electron/Python 工具，都经此补全；
 * 已有值不覆盖，非 Windows 原样返回。它不是上游白名单的根因修复（见 docs/遗留问题.md）。
 */

// Windows 系统目录默认值：SystemRoot/windir 都缺时按 C:\Windows 假定（本仓库打包脚本同此假定）。
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows'

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * 从 Windows 目录（如 `C:\Windows`）取系统盘符（`C:`）；取不出时退回 `C:`。
 * 只接受 `X:\...` 形态，避免把相对路径当盘符。
 */
function driveOf(windowsDir) {
  const match = /^([A-Za-z]):[\\/]/u.exec(windowsDir ?? '')
  return match ? `${match[1].toUpperCase()}:` : 'C:'
}

/**
 * 补全子进程环境里 Windows 原生工具依赖的系统变量。
 *
 * 补全顺序：SystemRoot ← windir（缺则 DEFAULT_WINDOWS_ROOT）；windir ← SystemRoot；
 * SystemDrive ← 由 SystemRoot 推导；ProgramData ← `SystemDrive\ProgramData`。
 *
 * 「已有值」指非空字符串：已有的非空值一律保留；缺失或空串才补，且**写回原键名**而不是
 * 新增一个大小写变体 —— Windows 环境变量名不区分大小写，`SYSTEMDRIVE=` 与 `SystemDrive=C:`
 * 并存时子进程取哪一个没有保证。键名查找按大小写不敏感（调用方可能传入 `windir` 小写）。
 *
 * @param {NodeJS.ProcessEnv} env - 调用方已组装好的环境（调用方应传副本，本函数就地补全并返回）。
 * @param {{ platform?: NodeJS.Platform }} [options] - 仅供单测注入 platform。
 * @returns {NodeJS.ProcessEnv} 同一个对象。
 */
function completeChildEnvironment(env, { platform = process.platform } = {}) {
  if (platform !== 'win32' || env === undefined || env === null) return env
  // 返回已有键名（不区分大小写）；没有时用默认写法。
  const keyOf = (name, fallback) => Object.keys(env).find(k => k.toUpperCase() === name) ?? fallback
  const valueOf = (name, fallback) => nonEmpty(env[keyOf(name, fallback)])
  const put = (name, fallbackKey, value) => {
    const key = keyOf(name, fallbackKey)
    if (!nonEmpty(env[key])) env[key] = value
  }
  const systemRoot = valueOf('SYSTEMROOT', 'SystemRoot') ?? valueOf('WINDIR', 'windir') ?? DEFAULT_WINDOWS_ROOT
  const systemDrive = valueOf('SYSTEMDRIVE', 'SystemDrive') ?? driveOf(systemRoot)
  put('SYSTEMROOT', 'SystemRoot', systemRoot)
  put('WINDIR', 'windir', systemRoot)
  put('SYSTEMDRIVE', 'SystemDrive', systemDrive)
  put('PROGRAMDATA', 'ProgramData', `${systemDrive}\\ProgramData`)
  return env
}

module.exports = { completeChildEnvironment }
