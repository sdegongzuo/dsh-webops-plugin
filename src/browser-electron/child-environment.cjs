// 补齐被 run_code 白名单裁剪掉的 Windows 系统变量：缺失时 Win32 会把 %SystemDrive%\ProgramData 当相对路径在当前目录建目录。已有非空值不覆盖。
const DEFAULT_WINDOWS_ROOT = 'C:\\Windows'

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function driveOf(windowsDir) {
  const match = /^([A-Za-z]):[\\/]/u.exec(windowsDir ?? '')
  return match ? `${match[1].toUpperCase()}:` : 'C:'
}

function completeChildEnvironment(env, { platform = process.platform } = {}) {
  if (platform !== 'win32' || env === undefined || env === null) return env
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
