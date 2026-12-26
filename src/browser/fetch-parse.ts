export interface FetchHeading { readonly level: number; readonly text: string }
export interface FetchLink { readonly href: string; readonly text: string }

export interface ParsedFetchBody {
  readonly title?: string
  readonly text: string
  readonly main_text?: string
  readonly headings: readonly FetchHeading[]
  readonly sections: Record<string, string>
  readonly links: readonly FetchLink[]
  readonly json?: unknown
  readonly content_len: number
}

const MAX_FETCH_LINKS = 500
const MIN_MAIN_TEXT_CHARS = 100
const MAX_MAIN_TEXT_RATIO = 0.9
const MAX_PRUNE_DEPTH = 24
const CONTAINER_TAGS = new Set([
  'main', 'article', 'div', 'section', 'header', 'footer', 'nav', 'aside', 'form', 'ul', 'ol', 'dl', 'table', 'p',
])
const DROP_TAGS = new Set(['nav', 'footer', 'aside', 'form'])
const DROP_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary'])
const LIST_TAGS = new Set(['ul', 'ol', 'dl', 'table'])
const LANDMARK_CHROME_RE = /(?:^|[\s_-])(?:nav|navbar|breadcrumb|crumb|footer|copyright|sidebar|aside|menu|toolbar|share|pagination|pager)(?:$|[\s_-])/iu

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  larr: '←', rarr: '→', laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›',
  middot: '·', bull: '•', ndash: '–', mdash: '—', hellip: '…', copy: '©',
}

export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/gu, ' ')).replace(/[ \t\f\r]+/gu, ' ').replace(/ *\n */gu, '\n').replace(/\n{3,}/gu, '\n\n').trim()
}

function cleanHtml(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<(script|style|noscript|template|svg|nav)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
}

const SEP_PUNCT_RE = /[>|/·•—–←→«»‹›,，、:：;；\s]+/gu

function linkStats(fragment: string): { textLen: number; contentLen: number; linkTextLen: number; linkCount: number; linkDensity: number } {
  const text = stripTags(fragment)
  const textLen = text.length
  if (textLen === 0) return { textLen: 0, contentLen: 0, linkTextLen: 0, linkCount: 0, linkDensity: 1 }
  const contentLen = text.replace(SEP_PUNCT_RE, '').length
  let linkTextLen = 0
  let linkCount = 0
  for (const match of fragment.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/giu)) {
    linkTextLen += stripTags(match[1] ?? '').replace(SEP_PUNCT_RE, '').length
    linkCount += 1
  }
  const denom = Math.max(1, contentLen)
  return { textLen, contentLen, linkTextLen, linkCount, linkDensity: Math.min(1, linkTextLen / denom) }
}

function stripBaseNoise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
}

function attrValue(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'iu').exec(attrs)
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim()
}

function isDroppedLandmark(attrs: string): boolean {
  if (attrValue(attrs, 'aria-hidden').toLowerCase() === 'true') return true
  const role = attrValue(attrs, 'role').toLowerCase()
  return role !== '' && DROP_ROLES.has(role)
}

function matchesChromeLandmark(attrs: string): boolean {
  const id = attrValue(attrs, 'id')
  const cls = attrValue(attrs, 'class')
  return (id !== '' && LANDMARK_CHROME_RE.test(id)) || (cls !== '' && LANDMARK_CHROME_RE.test(cls))
}

interface TopBlock {
  readonly kind: 'raw' | 'element'
  readonly tag?: string
  readonly attrs?: string
  readonly content: string
}

function splitTopLevelContainers(html: string): TopBlock[] {
  const blocks: TopBlock[] = []
  const tagPattern = /<(\/?)(main|article|div|section|header|footer|nav|aside|form|ul|ol|dl|table|p)\b([^>]*)>/giu
  let cursor = 0
  let depth = 0
  let startTag = ''
  let startAttrs = ''
  let innerStart = 0
  for (const match of html.matchAll(tagPattern)) {
    const isClose = match[1] === '/'
    const tag = (match[2] ?? '').toLowerCase()
    const attrs = match[3] ?? ''
    const idx = match.index ?? 0
    const endIdx = idx + match[0].length
    if (!CONTAINER_TAGS.has(tag)) continue
    if (!isClose && attrs.trimEnd().endsWith('/')) continue
    if (depth === 0) {
      if (isClose) continue
      if (idx > cursor) blocks.push({ kind: 'raw', content: html.slice(cursor, idx) })
      depth = 1
      startTag = tag
      startAttrs = attrs
      innerStart = endIdx
      continue
    }
    if (!isClose) {
      if (tag === startTag) depth += 1
    } else if (tag === startTag) {
      depth -= 1
      if (depth === 0) {
        blocks.push({ kind: 'element', tag: startTag, attrs: startAttrs, content: html.slice(innerStart, idx) })
        cursor = endIdx
      }
    }
  }
  if (depth > 0) {
    blocks.push({ kind: 'element', tag: startTag, attrs: startAttrs, content: html.slice(innerStart) })
  } else if (cursor < html.length) {
    blocks.push({ kind: 'raw', content: html.slice(cursor) })
  }
  return blocks
}

function isLinkStrip(fragment: string): boolean {
  const { linkCount, linkDensity } = linkStats(fragment)
  return (linkCount >= 2 && linkDensity >= 0.5) || (linkCount >= 1 && linkDensity >= 0.85)
}

// 通用结构化去噪：按容器层级递归剥离站点 chrome（导航/页脚/侧栏/高链接密度区），
// 而非只选单个最高分 div，避免同时丢失同级标题与低链接密度元数据块。
function pruneChromeHtml(html: string, depth = 0): string {
  if (depth >= MAX_PRUNE_DEPTH) return html
  const blocks = splitTopLevelContainers(html)
  const kept: string[] = []
  for (const block of blocks) {
    if (block.kind === 'raw') {
      if (!isLinkStrip(block.content)) kept.push(block.content)
      continue
    }
    const tag = block.tag!
    const attrs = block.attrs ?? ''
    if (DROP_TAGS.has(tag) || isDroppedLandmark(attrs)) continue
    const stats = linkStats(block.content)
    if (stats.textLen === 0) continue
    if (tag === 'header') {
      if (stats.linkCount >= 3 || (stats.linkCount >= 2 && stats.linkDensity >= 0.4)) continue
      kept.push(block.content)
      continue
    }
    if (LIST_TAGS.has(tag)) {
      if (stats.linkCount >= 3 && stats.linkDensity >= 0.5) continue
      kept.push(block.content)
      continue
    }
    if (tag === 'p') {
      if (stats.linkCount >= 2 && stats.linkDensity >= 0.7) continue
      kept.push(block.content)
      continue
    }
    if (matchesChromeLandmark(attrs) && !/<h1\b/iu.test(block.content) && stats.contentLen - stats.linkTextLen < 300) {
      continue
    }
    const children = splitTopLevelContainers(block.content)
    const hasChildContainer = children.some(child => child.kind === 'element')
    if (!hasChildContainer) {
      if (isLinkStrip(block.content)) continue
      kept.push(block.content)
      continue
    }
    const pruned = pruneChromeHtml(block.content, depth + 1)
    if (pruned.trim().length > 0) kept.push(pruned)
  }
  return kept.join('\n')
}

function pickSemanticRoot(bodyHtml: string): string | undefined {
  let best: string | undefined
  let bestScore = 0
  const stack: { tag: string; start: number }[] = []
  for (const match of bodyHtml.matchAll(/<(\/?)(main|article)\b([^>]*)>/giu)) {
    const isClose = match[1] === '/'
    const tag = (match[2] ?? '').toLowerCase()
    const attrs = match[3] ?? ''
    if (!isClose) {
      if (attrs.trimEnd().endsWith('/')) continue
      stack.push({ tag, start: (match.index ?? 0) + match[0].length })
      continue
    }
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i]!.tag !== tag) continue
      const entry = stack[i]!
      stack.length = i
      const fragment = bodyHtml.slice(entry.start, match.index ?? entry.start)
      const { textLen, linkTextLen, linkCount, linkDensity } = linkStats(fragment)
      if (textLen < 120 || linkDensity >= 0.7) break
      const score = textLen - linkTextLen * 3 - linkCount * 20
      if (score > bestScore) {
        bestScore = score
        best = fragment
      }
      break
    }
  }
  return best
}

function extractMainText(rawHtml: string, fullTextLen: number): string | undefined {
  const cleaned = stripBaseNoise(rawHtml)
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(cleaned)
  const bodyHtml = bodyMatch?.[1] ?? cleaned
  const semanticRoot = pickSemanticRoot(bodyHtml)
  const pruned = stripTags(pruneChromeHtml(semanticRoot ?? bodyHtml))
  const best = pruned.length >= MIN_MAIN_TEXT_CHARS || semanticRoot === undefined
    ? pruned
    : stripTags(pruneChromeHtml(bodyHtml))
  const savedChars = fullTextLen - best.length
  if (best.length < MIN_MAIN_TEXT_CHARS || (best.length >= fullTextLen * MAX_MAIN_TEXT_RATIO && savedChars < 150)) {
    return undefined
  }
  return best
}

function looksJson(text: string): boolean {
  const trimmed = text.trim()
  return (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))
}

export function parseSnapshotFetchBody(raw: string, headingLines: readonly string[] | undefined, baseUrl?: string): ParsedFetchBody {
  const text = raw.trim()
  const headings: FetchHeading[] = []
  const seen = new Set<string>()
  const parseHeadingLine = (line: string): { level: number; text: string } | undefined => {
    const match = /^(#{1,6})\s+(.+)$/u.exec(line.trim())
    return match === null ? undefined : { level: match[1]!.length, text: match[2]!.trim() }
  }
  const addHeading = (level: number, headingText: string) => {
    const clean = headingText.trim()
    if (!clean || seen.has(level + ':' + clean) || headings.length >= 100) return
    seen.add(level + ':' + clean)
    headings.push({ level, text: clean })
  }
  for (const line of headingLines ?? []) {
    const heading = parseHeadingLine(line)
    if (heading !== undefined) addHeading(heading.level, heading.text)
    else if (line.trim().length > 0) addHeading(1, line)
  }
  const sections: Record<string, string> = {}
  let current = ''
  for (const line of text.split('\n')) {
    const heading = parseHeadingLine(line)
    if (heading !== undefined) {
      addHeading(heading.level, heading.text)
      current = heading.text
      if (sections[current] === undefined) sections[current] = ''
      continue
    }
    if (current.length === 0) continue
    const piece = line.trim()
    if (piece.length === 0) continue
    sections[current] = sections[current] ? sections[current] + '\n' + piece : piece
  }
  const rawLinks: FetchLink[] = []
  for (const match of text.matchAll(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
    const linkText = decodeEntities(match[1] ?? '').trim()
    const rawHref = decodeEntities(match[2] ?? '').trim()
    if (!linkText || !rawHref) continue
    rawLinks.push({ href: rawHref, text: linkText })
  }
  const links = normalizeFetchLinks(rawLinks, baseUrl)
  return { text, headings, sections, links, content_len: text.length }
}

const NON_HTTP_HREF_RE = /^(?:javascript|mailto|tel|data|about|blob):/iu

/** 统一解码 HTML 实体、按 baseUrl 解析绝对地址并按 URL 去重，去重后再截断 MAX_FETCH_LINKS。 */
export function normalizeFetchLinks(
  rawLinks: Iterable<FetchLink>,
  baseUrl: string | undefined,
  maxLinks = MAX_FETCH_LINKS,
): FetchLink[] {
  // AC-01：按 resolved + '\n' + text 去重，去重后再截断 maxLinks，避免重复导航链接挤占 500 名额。
  const seenLinks = new Set<string>()
  const out: FetchLink[] = []
  for (const item of rawLinks) {
    if (out.length >= maxLinks) break
    const rawHref = decodeEntities(String(item.href ?? '')).trim()
    if (rawHref.length === 0 || NON_HTTP_HREF_RE.test(rawHref) || rawHref.startsWith('#')) continue
    let href = rawHref
    if (baseUrl !== undefined && baseUrl.length > 0) {
      try { href = new URL(rawHref, baseUrl).href } catch { continue }
    } else if (!/^https?:\/\//iu.test(rawHref)) {
      continue
    }
    if (!/^https?:\/\//iu.test(href)) continue
    const text = String(item.text ?? '').trim()
    const key = href + '\n' + text
    if (seenLinks.has(key)) continue
    seenLinks.add(key)
    out.push({ href, text })
  }
  return out
}

function resolveDocumentBaseUrl(rawHtml: string, baseUrl: string): string {
  const stripped = stripBaseNoise(rawHtml)
  const baseMatch = /<base\b([^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))[^>]*)>/iu.exec(stripped)
  if (baseMatch === null) return baseUrl
  const rawBaseHref = decodeEntities((baseMatch[2] ?? baseMatch[3] ?? baseMatch[4] ?? '').trim())
  if (rawBaseHref.length === 0) return baseUrl
  try {
    const resolved = new URL(rawBaseHref, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return baseUrl
    return resolved.href
  } catch {
    return baseUrl
  }
}

export function parseFetchBody(raw: string, contentType: string, baseUrl: string): ParsedFetchBody {
  const type = contentType.toLowerCase()
  const jsonType = type.includes('json')
  if (jsonType || looksJson(raw)) {
    try {
      const json = JSON.parse(raw) as unknown
      return { text: raw.trim(), headings: [], sections: {}, links: [], json, content_len: raw.trim().length }
    } catch {
      if (jsonType) return { text: raw.trim(), headings: [], sections: {}, links: [], content_len: raw.trim().length }
    }
  }
  if (!type.includes('html') && !/<(?:html|body|div|p|h[1-6]|article|main)\b/iu.test(raw)) {
    const text = raw.trim()
    return { text, headings: [], sections: {}, links: [], content_len: text.length }
  }
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/iu.exec(raw)
  const title = titleMatch === null ? undefined : stripTags(titleMatch[1] ?? '')
  const linkBaseUrl = resolveDocumentBaseUrl(raw, baseUrl)
  const rawLinks: FetchLink[] = []
  const linkPattern = /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))[^>]*>([\s\S]*?)<\/a>/giu
  for (const match of raw.matchAll(linkPattern)) {
    const href = decodeEntities((match[1] ?? match[2] ?? match[3] ?? '').trim())
    const text = stripTags(match[4] ?? '')
    if (href && text.length > 0) rawLinks.push({ href, text })
  }
  const links = normalizeFetchLinks(rawLinks, linkBaseUrl, MAX_FETCH_LINKS)
  const cleaned = cleanHtml(raw)
  const headings: FetchHeading[] = []
  const headingPattern = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu
  for (const match of cleaned.matchAll(headingPattern)) {
    const level = Number(match[1])
    const text = stripTags(match[2] ?? '')
    if (text.length > 0 && headings.length < 100) headings.push({ level, text })
  }
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(cleaned)
  const bodyHtml = bodyMatch?.[1] ?? cleaned
  const text = stripTags(bodyHtml)
  const sections: Record<string, string> = {}
  if (headings.length > 0) {
    let current = ''
    const chunks = bodyHtml.split(/(<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>)/giu)
    for (const chunk of chunks) {
      if (/^<h[1-6]\b/iu.test(chunk)) {
        current = stripTags(chunk)
        if (current.length > 0 && sections[current] === undefined) sections[current] = ''
      } else if (current.length > 0) {
        const piece = stripTags(chunk)
        if (piece.length > 0) sections[current] = (sections[current] ? sections[current] + '\n' : '') + piece
      }
    }
  }
  const mainText = extractMainText(raw, text.length)
  return {
    ...(title !== undefined && title.length > 0 ? { title } : {}),
    text,
    ...(mainText !== undefined ? { main_text: mainText } : {}),
    headings, sections, links,
    content_len: text.length,
  }
}
