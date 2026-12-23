export interface FetchHeading { readonly level: number; readonly text: string }
export interface FetchLink { readonly href: string; readonly text: string }

export interface ParsedFetchBody {
  readonly title?: string
  readonly text: string
  readonly headings: readonly FetchHeading[]
  readonly sections: Record<string, string>
  readonly links: readonly FetchLink[]
  readonly json?: unknown
  readonly content_len: number
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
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
  const links: FetchLink[] = []
  const seenLinks = new Set<string>()
  for (const match of text.matchAll(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
    const linkText = decodeEntities(match[1] ?? '').trim()
    const rawHref = (match[2] ?? '').trim()
    if (!linkText || !rawHref || rawHref.startsWith('#') || rawHref.toLowerCase().startsWith('javascript:')) continue
    let href = rawHref
    if (baseUrl !== undefined) {
      try { href = new URL(rawHref, baseUrl).href } catch {  }
    }
    const key = href + '\n' + linkText
    if (seenLinks.has(key)) continue
    seenLinks.add(key)
    links.push({ href, text: linkText })
    if (links.length >= 200) break
  }
  return { text, headings, sections, links, content_len: text.length }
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
  const links: FetchLink[] = []
  const linkPattern = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu
  for (const match of raw.matchAll(linkPattern)) {
    const href = (match[1] ?? '').trim()
    if (!href || href.startsWith('#') || href.toLowerCase().startsWith('javascript:')) continue
    let resolved = href
    try { resolved = new URL(href, baseUrl).href } catch {  }
    const text = stripTags(match[2] ?? '')
    if (text.length > 0 && links.length < 200) links.push({ href: resolved, text })
  }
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
  return {
    ...(title !== undefined && title.length > 0 ? { title } : {}),
    text, headings, sections, links,
    content_len: text.length,
  }
}
