import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { configureVideoDownloadTools, getVideoDownloadConfig, readToolSetup } = require('./video-download-config.cjs')
const { validateVideoDownloadTools } = require('./video-download-runner.cjs')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-video-tools-'))
  const profile = join(root, 'profile')
  const downloads = join(root, 'downloads')
  mkdirSync(profile)
  const app = { getPath: (name: string) => name === 'downloads' ? downloads : profile }
  const options = {
    env: { DSH_BROWSER_ELECTRON_HOST: '1' },
    execPath: join(root, 'app', 'DeepSeek Harness.exe'),
  }
  const exe = process.platform === 'win32' ? '.exe' : ''
  const tools = {
    ytDlpBin: join(root, 'yt-dlp' + exe),
    ffmpegBin: join(root, 'ffmpeg' + exe),
    ffprobeBin: join(root, 'ffprobe' + exe),
    tempDir: join(root, 'staging'),
    jsRuntime: '',
  }
  for (const binary of [tools.ytDlpBin, tools.ffmpegBin, tools.ffprobeBin]) writeFileSync(binary, '')
  return { app, options, tools, profile, downloads, localEnv: join(root, '.env.local') }
}

describe('首次下载工具配置', () => {
  it('空白配置能够通过已验证的工具路径初始化，之后不需要 .env.local', async () => {
    const { app, options, tools, downloads, localEnv } = fixture()
    expect(readToolSetup(app, options).values).toEqual({
      ytDlpBin: '', ffmpegBin: '', ffprobeBin: '', tempDir: '', jsRuntime: '',
    })
    expect(() => getVideoDownloadConfig(app, options)).toThrow('DSH_YTDLP_BIN')
    await configureVideoDownloadTools(app, tools, validateVideoDownloadTools, options)
    expect(existsSync(localEnv)).toBe(false)
    expect(getVideoDownloadConfig(app, options)).toEqual({ ...tools, jsRuntime: undefined, downloadsDir: downloads })
  })

  it('保留手工配置，锁定环境变量，并允许单独更新下载设置', async () => {
    const { app, options, tools, localEnv } = fixture()
    const legacy = `# 本地手工配置\r\nDSH_YTDLP_BIN="${tools.ytDlpBin}"\r\nDSH_YTDLP_JS_RUNTIME=deno\r\nOTHER_TOOL_PATH=keep\r\n`
    writeFileSync(localEnv, legacy)
    const envOptions = { ...options, env: { ...options.env, DSH_FFMPEG_BIN: tools.ffmpegBin } }
    expect(readToolSetup(app, envOptions)).toMatchObject({ values: { ytDlpBin: tools.ytDlpBin }, locked: ['ffmpegBin'] })
    await configureVideoDownloadTools(app, { ...tools, ffmpegBin: '不应写入' }, validateVideoDownloadTools, envOptions)
    await configureVideoDownloadTools(app, { jsRuntime: 'node' }, validateVideoDownloadTools, envOptions)
    expect(readFileSync(localEnv, 'utf8')).toBe(legacy)
    expect(getVideoDownloadConfig(app, envOptions)).toMatchObject({ ytDlpBin: tools.ytDlpBin, ffmpegBin: tools.ffmpegBin, jsRuntime: 'node' })
    expect(readToolSetup(app, options).values.ffmpegBin).toBe('')
  })

  it('工具路径无效时保留原配置，修正后能够重新保存', async () => {
    const { app, options, tools, profile } = fixture()
    const stored = join(profile, 'video-download-tools.json')
    await configureVideoDownloadTools(app, tools, validateVideoDownloadTools, options)
    const before = readFileSync(stored, 'utf8')
    await expect(configureVideoDownloadTools(app, { ffprobeBin: 'relative.exe' }, validateVideoDownloadTools, options))
      .rejects.toThrow('请配置 FFprobe 的绝对路径。')
    expect(readFileSync(stored, 'utf8')).toBe(before)
    await configureVideoDownloadTools(app, { jsRuntime: 'node' }, validateVideoDownloadTools, options)
    expect(getVideoDownloadConfig(app, options).jsRuntime).toBe('node')
  })
})
