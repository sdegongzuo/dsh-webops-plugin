const HEADER_CHARSET_RE = /;\s*charset\s*=\s*["']?([^"'\s;]+)/iu
const META_CHARSET_RE = /<meta\b[^>]*?\bcharset\s*=\s*["']?([^"'\s/>;]+)/iu
const META_HTTP_EQUIV_RE = /<meta\b[^>]*?\bhttp-equiv\s*=\s*["']?content-type["']?[^>]*?\bcontent\s*=\s*["'][^"']*?charset\s*=\s*([^"'\s;]+)/iu
const META_CONTENT_FIRST_RE = /<meta\b[^>]*?\bcontent\s*=\s*["'][^"']*?charset\s*=\s*([^"'\s;]+)[^>]*?\bhttp-equiv\s*=\s*["']?content-type["']?/iu
const HTML_LIKE_RE = /^(?:text\/html|application\/xhtml\+xml)\b/iu
const SNIFF_BYTES = 4096

const CHARSET_ALIASES = new Map([
  ['gb2312', 'gb18030'],
  ['gbk', 'gb18030'],
  ['x-gbk', 'gb18030'],
  ['gb_2312', 'gb18030'],
  ['gb_2312-80', 'gb18030'],
  ['csgb2312', 'gb18030'],
  ['utf8', 'utf-8'],
  ['unicode-1-1-utf-8', 'utf-8'],
])

function normalizeCharsetLabel(raw) {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().toLowerCase()
  if (cleaned === '') return undefined
  return CHARSET_ALIASES.get(cleaned) ?? cleaned
}

function detectCharset(contentType, buffer) {
  const fromHeader = typeof contentType === 'string' ? HEADER_CHARSET_RE.exec(contentType)?.[1] : undefined
  if (fromHeader !== undefined) return normalizeCharsetLabel(fromHeader)
  if (typeof contentType === 'string' && HTML_LIKE_RE.test(contentType.trim())) {
    const head = Buffer.isBuffer(buffer)
      ? buffer.subarray(0, SNIFF_BYTES).toString('latin1')
      : Buffer.from(buffer).subarray(0, SNIFF_BYTES).toString('latin1')
    const sniffed = META_CHARSET_RE.exec(head)?.[1]
      ?? META_HTTP_EQUIV_RE.exec(head)?.[1]
      ?? META_CONTENT_FIRST_RE.exec(head)?.[1]
    if (sniffed !== undefined) return normalizeCharsetLabel(sniffed)
  }
  return undefined
}

/** 按 Content-Type 或 HTML meta charset 解码文本；gb2312/gbk 统一走超集 gb18030，未知标签回退 utf-8。 */
function decodeFetchText(buffer, contentType) {
  const label = detectCharset(contentType, buffer) ?? 'utf-8'
  try {
    return new TextDecoder(label, { fatal: false }).decode(buffer)
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  }
}

module.exports = {
  decodeFetchText,
  detectCharset,
  normalizeCharsetLabel,
}
