/** 在 Windows 打包时生成带桌面应用图标的无控制台启动器。 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderNoProxyValue } from './factory-proxy.mjs'

export const PORTABLE_LAUNCHER_NAME = 'DeepSeek Harness.exe'
const COMPATIBILITY_NAME = '启动.cmd'
const COMPATIBILITY_COMMAND = `@echo off\r\nstart "" "%~dp0${PORTABLE_LAUNCHER_NAME}" %*\r\n`

export function verifyPortableLauncher(root) {
  const target = join(root, PORTABLE_LAUNCHER_NAME)
  if (!existsSync(target)) throw Error(`便携包缺少启动器：${target}`)
  const bytes = readFileSync(target)
  const header = bytes.length >= 64 && bytes.readUInt16LE(0) === 0x5a4d ? bytes.readUInt32LE(60) : 0
  const optionalHeader = header + 24
  // PE 可选头的 Subsystem 字段为 2 时，Windows 按图形程序启动。
  if (header < 64 || optionalHeader + 70 > bytes.length || bytes.readUInt32LE(header) !== 0x4550
    || bytes.readUInt16LE(header + 20) < 70 || bytes.readUInt16LE(optionalHeader + 68) !== 2) {
    throw Error(`便携启动器不是 Windows 图形程序：${target}`)
  }
  const compatibility = join(root, COMPATIBILITY_NAME)
  if (!existsSync(compatibility) || readFileSync(compatibility, 'utf8') !== COMPATIBILITY_COMMAND) {
    throw Error(`便携兼容入口未转发到包根启动器：${compatibility}`)
  }
}

function run(program, args, env) {
  const result = spawnSync(program, args, { env, windowsHide: true, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw Error(`${basename(program)} 执行失败（exit=${result.status}）：${result.stdout}${result.stderr}`)
  }
}

export function writePortableLauncher(stage, desktopExecutable) {
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  if (!existsSync(compiler)) throw Error(`缺少 .NET Framework C# 编译器：${compiler}`)
  const target = join(stage, PORTABLE_LAUNCHER_NAME)
  const compatibility = join(stage, COMPATIBILITY_NAME)
  if (existsSync(target) || existsSync(compatibility)) throw Error(`启动入口已存在：${stage}`)

  const scratch = mkdtempSync(join(dirname(stage), 'launcher-build-'))
  const config = join(scratch, 'launcher-config.cs')
  const icon = join(scratch, 'desktop.ico')
  const env = { ...process.env, TEMP: scratch, TMP: scratch,
    DSH_LAUNCHER_ICON_SOURCE: join(stage, 'app', desktopExecutable), DSH_LAUNCHER_ICON_TARGET: icon }
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Drawing',
    '$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($env:DSH_LAUNCHER_ICON_SOURCE)',
    '$stream = [System.IO.File]::Create($env:DSH_LAUNCHER_ICON_TARGET)',
    'try { $icon.Save($stream) } finally { $stream.Dispose(); $icon.Dispose() }',
  ].join('\n')], env)
  writeFileSync(config, `internal static partial class PortableLauncher {
    private const string DesktopExecutable = ${JSON.stringify(desktopExecutable)};
    private const string DirectHosts = ${JSON.stringify(renderNoProxyValue())};
}\n`, 'utf8')
  const source = fileURLToPath(new URL('./portable-launcher.cs', import.meta.url))
  run(compiler, ['/nologo', '/codepage:65001', '/target:winexe', '/optimize+', '/reference:System.Windows.Forms.dll',
    `/win32icon:${icon}`, `/out:${target}`, source, config], env)
  writeFileSync(compatibility, COMPATIBILITY_COMMAND, { flag: 'wx' })
  writeFileSync(join(stage, '.env.local.example'), [
    '# 网页视频下载：复制为 .env.local，填写本机绝对路径。',
    'DSH_YTDLP_BIN=',
    'DSH_FFMPEG_BIN=',
    'DSH_FFPROBE_BIN=',
    'DSH_VIDEO_DOWNLOAD_TEMP_DIR=',
    '# YouTube 可指定运行时和路径，如 node:D:/tools/node/node.exe。',
    'DSH_YTDLP_JS_RUNTIME=',
    '',
  ].join('\r\n'), { flag: 'wx' })
  verifyPortableLauncher(stage)
}
