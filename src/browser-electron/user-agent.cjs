const PLATFORM_TOKENS = {
  win32: 'Windows NT 10.0; Win64; x64',
  darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  linux: 'X11; Linux x86_64',
}

// Cloudflare Turnstile 等对含 Electron/ 与宿主应用 token 的 UA 评分极低，算力验证跑完仍回 403 循环。
// 版本号必须与 process.versions.chrome 一致；Electron 默认 UA-CH 不含 Electron 品牌，session 级改 UA 即可同步请求头与页面。
function buildChromeUserAgent(chromeVersion, platform = process.platform) {
  const version = typeof chromeVersion === 'string' ? chromeVersion.trim() : ''
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`无法生成标准 Chrome User-Agent：Chromium 版本号无效（${String(chromeVersion)}）`)
  }
  const token = PLATFORM_TOKENS[platform] ?? PLATFORM_TOKENS.win32
  return `Mozilla/5.0 (${token}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
}

module.exports = { buildChromeUserAgent }
