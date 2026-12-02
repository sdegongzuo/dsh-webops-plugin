/** 便携实例身份校验与独立启动。 */
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

const DESKTOP_EXE = 'DeepSeek Harness.exe'
const pathKey = (path) => process.platform === 'win32' ? path.toLowerCase() : path

export function portableRootForExecutable(exePath) {
  const appDir = dirname(exePath)
  if (!isAbsolute(exePath) || pathKey(basename(exePath)) !== pathKey(DESKTOP_EXE) || pathKey(basename(appDir)) !== 'app') {
    throw Error(`目标 exe 必须位于便携目录的 app 下：${exePath}`)
  }
  const root = realpathSync.native(dirname(appDir))
  const exe = realpathSync.native(exePath)
  if (pathKey(exe) !== pathKey(join(root, 'app', DESKTOP_EXE)) || !statSync(exe).isFile()) {
    throw Error(`目标 exe 不属于便携实例：${exe}，目标包根：${root}`)
  }
  return root
}

export function assertPortableCallerHome(portableRoot, callerHome = process.env.DSH_HOME) {
  if (callerHome === undefined || callerHome === '') return
  const targetHome = join(portableRoot, 'home')
  const identities = `调用者 DSH_HOME=${callerHome}，目标 home=${targetHome}`
  if (isAbsolute(callerHome)) {
    let sameHome
    try {
      const expectedHome = pathKey(targetHome)
      sameHome = pathKey(realpathSync.native(callerHome)) === expectedHome
        && pathKey(realpathSync.native(targetHome)) === expectedHome
    } catch (error) {
      throw Error(`无法核验便携实例身份：${identities}（${error.message}）`)
    }
    if (sameHome) return
  }
  throw Error(`拒绝跨实例停启：${identities}。请在独立终端操作目标实例。`)
}

const psLiteral = (value) => `'${value.replaceAll("'", "''")}'`
// 按 Windows argv 规则引用双引号及其前面的反斜杠，也处理末尾的反斜杠。
function winArgument(value) {
  if (value !== '' && !/[\s"]/u.test(value)) return value
  return `"${value.replace(/(\\*)("|$)/gu, (_, slashes, quote) =>
    slashes.repeat(2) + (quote === '"' ? '\\"' : ''))}"`
}

export function launchPortableProcess(exePath, args = []) {
  if (process.platform !== 'win32') throw Error('便携实例独立启动仅支持 Windows')
  const root = portableRootForExecutable(exePath)
  assertPortableCallerHome(root)
  const launcher = join(root, DESKTOP_EXE)
  const entry = existsSync(launcher) ? launcher : join(root, 'app', DESKTOP_EXE)
  if (pathKey(realpathSync.native(entry)) !== pathKey(entry) || !statSync(entry).isFile()) {
    throw Error(`启动入口不属于目标便携实例：${entry}`)
  }
  const commandLine = [entry, ...args].map(winArgument).join(' ')
  // WMI 创建桌面进程，使它脱离本次工具调用的 Job。
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$launch = ([wmiclass]'Win32_Process').Create(${psLiteral(commandLine)}, ${psLiteral(dirname(entry))})`,
    'if ($launch.ReturnValue -ne 0) { throw "WMI ReturnValue=$($launch.ReturnValue)" }',
    '[Console]::WriteLine($launch.ProcessId)',
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(`WMI 创建进程失败：${result.stderr.trim() || `exit=${result.status}`}`)
  const pid = Number(result.stdout.trim())
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('WMI 未返回有效的启动入口 PID')
  return pid
}
