import { SENSITIVE_QUERY_KEYS } from '../browser/annotations-core.cjs'
import { BrowserError } from '../browser/types.ts'

export const DEFAULT_CONTENT_MAX_CHARS = 16_000
export const MAX_CONTENT_MAX_CHARS = 60_000
export const MAX_CONTENT_HEADINGS = 80
const MIN_CONTENT_MAX_CHARS = 200
const MIN_READONLY_TEXTAREA_CHARS = 20

export interface ContentDistillOptions {
  readonly section?: string
  readonly maxChars?: number
}

export interface ContentDistillResult {
  readonly text: string
  readonly headings: readonly string[]
  readonly totalChars: number
  readonly truncated: boolean
  readonly section?: string
  readonly sectionMatched?: boolean
  readonly rootTag?: 'main' | 'article' | 'body'
  readonly outsideMainNonNoiseChars?: number
  readonly outsideMainRegions?: readonly string[]
}

export function resolveContentMaxChars(maxChars?: number): number {
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars)) return DEFAULT_CONTENT_MAX_CHARS
  return Math.max(MIN_CONTENT_MAX_CHARS, Math.min(Math.floor(maxChars), MAX_CONTENT_MAX_CHARS))
}

export function buildContentDistillExpression(options?: ContentDistillOptions): string {
  const payload = {
    section: options?.section !== undefined && options.section.trim().length > 0 ? options.section.trim() : null,
    maxChars: resolveContentMaxChars(options?.maxChars),
    maxHeadings: MAX_CONTENT_HEADINGS,
    minTextareaChars: MIN_READONLY_TEXTAREA_CHARS,
    sensitiveQueryKeys: [...SENSITIVE_QUERY_KEYS],
  }
  return `((opts) => {
  const SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, SVG: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1, TITLE: 1 };
  const NOISE_TAGS = { NAV: 1, FOOTER: 1, ASIDE: 1 };
  const BLOCK_TAGS = {
    DIV: 1, SECTION: 1, ARTICLE: 1, MAIN: 1, HEADER: 1, FORM: 1, FIELDSET: 1,
    P: 1, BLOCKQUOTE: 1, UL: 1, OL: 1, LI: 1, DL: 1, DT: 1, DD: 1,
    H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    PRE: 1, TABLE: 1, THEAD: 1, TBODY: 1, TFOOT: 1, TR: 1,
    DETAILS: 1, SUMMARY: 1, FIGURE: 1, FIGCAPTION: 1, HR: 1, ADDRESS: 1,
  };
  const CELL_TAGS = { TD: 1, TH: 1 };
  const CELL_ROLES = { cell: 1, gridcell: 1, columnheader: 1, rowheader: 1 };
  const TABLE_ROLES = { table: 1, grid: 1 };
  const ROW_ROLES = { row: 1 };
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc) {
    return { text: '', headings: [], totalChars: 0, truncated: false, sectionMatched: opts.section ? false : undefined };
  }
  const baseHref = (typeof location !== 'undefined' && typeof location.href === 'string') ? location.href : '';
  let baseOrigin = '';
  try {
    if (baseHref) baseOrigin = new URL(baseHref).origin;
  } catch {}

  const tagOf = (el) => (el && el.tagName ? String(el.tagName).toUpperCase() : '');
  const attrOf = (el, name) => (el && typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
  const hasAttrOf = (el, name) => {
    if (!el) return false;
    if (typeof el.hasAttribute === 'function') return Boolean(el.hasAttribute(name));
    return attrOf(el, name) !== null;
  };
  const roleOf = (el) => {
    const r = attrOf(el, 'role');
    return r ? String(r).trim().toLowerCase() : '';
  };
  const parentElementOf = (el) => {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    const pn = el.parentNode;
    if (!pn) return null;
    if (pn.nodeType === 1) return pn;
    if (pn.nodeType === 11 && pn.host) return pn.host;
    return null;
  };
  const childNodesOf = (el) => {
    if (!el) return [];
    if (el.childNodes && el.childNodes.length !== undefined) return Array.from(el.childNodes);
    if (el.children && el.children.length !== undefined) return Array.from(el.children);
    return [];
  };
  const childrenOf = (el) => {
    if (!el) return [];
    if (el.children && el.children.length !== undefined) return Array.from(el.children);
    return childNodesOf(el).filter((n) => n && n.nodeType === 1);
  };
  const hasTraversableShadow = (el) => Boolean(el && el.shadowRoot && (el.shadowRoot.childNodes || el.shadowRoot.children));
  const effectiveChildNodes = (el) => {
    if (!el) return [];
    if (tagOf(el) === 'SLOT' && typeof el.assignedNodes === 'function') {
      try {
        const assigned = el.assignedNodes({ flatten: true });
        if (assigned && assigned.length > 0) return Array.from(assigned);
      } catch {}
      return childNodesOf(el);
    }
    if (hasTraversableShadow(el)) {
      return childNodesOf(el.shadowRoot);
    }
    return childNodesOf(el);
  };
  const effectiveChildren = (el) => {
    if (!el) return [];
    if (tagOf(el) === 'SLOT' || hasTraversableShadow(el)) {
      return effectiveChildNodes(el).filter((n) => n && n.nodeType === 1);
    }
    return childrenOf(el);
  };
  const normWs = (s) => String(s || '').replace(/\\s+/g, ' ').trim();

  const styleHidden = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (hasAttrOf(el, 'hidden')) return true;
    try {
      if (typeof getComputedStyle === 'function') {
        const st = getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden')) return true;
      }
    } catch {}
    if (el.style) {
      const d = String(el.style.display || '').toLowerCase();
      const v = String(el.style.visibility || '').toLowerCase();
      if (d === 'none' || v === 'hidden') return true;
    }
    return false;
  };

  const isHiddenElement = (el, ignoreAriaHidden) => {
    if (!el || el.nodeType !== 1) return false;
    if (styleHidden(el)) return true;
    if (!ignoreAriaHidden && String(attrOf(el, 'aria-hidden') || '').toLowerCase() === 'true') return true;
    return false;
  };

  const isHiddenByAncestor = (el, ignoreAriaHidden) => {
    let cur = el;
    let guard = 0;
    while (cur && cur.nodeType === 1 && guard < 128) {
      if (isHiddenElement(cur, ignoreAriaHidden)) return true;
      cur = parentElementOf(cur);
      guard += 1;
    }
    return false;
  };

  const isReadonlyTextarea = (el) => {
    if (tagOf(el) !== 'TEXTAREA') return false;
    const ro = Boolean(el.readOnly) || hasAttrOf(el, 'readonly') || String(attrOf(el, 'aria-readonly') || '').toLowerCase() === 'true';
    if (!ro) return false;
    const val = typeof el.value === 'string' ? el.value : '';
    if (val.trim().length < opts.minTextareaChars) return false;
    return !isHiddenByAncestor(el, true);
  };

  const isEmptyOrIconAnchor = (el) => {
    if (tagOf(el) !== 'A') return false;
    const t = normWs(el.textContent || '');
    if (t.length === 0) return true;
    if (/^[#¶§·•\\u200b-\\u200f\\uFEFF]+$/.test(t)) return true;
    const label = String(attrOf(el, 'aria-label') || '').toLowerCase();
    if (/permalink|anchor/.test(label) && t.length <= 2) return true;
    return false;
  };

  const SENSITIVE_QUERY_KEY_SET = new Set(Array.isArray(opts.sensitiveQueryKeys) ? opts.sensitiveQueryKeys : []);

  const redactParamsInPlace = (params) => {
    let changed = false;
    for (const key of Array.from(params.keys())) {
      if (SENSITIVE_QUERY_KEY_SET.has(String(key).toLowerCase())) {
        params.set(key, '[redacted]');
        changed = true;
      }
    }
    return changed;
  };

  const redactQueryStringRaw = (qs) => {
    if (!qs) return { text: qs, changed: false };
    let changed = false;
    const out = qs.split('&').map((part) => {
      if (!part) return part;
      const eq = part.indexOf('=');
      const rawKey = eq >= 0 ? part.slice(0, eq) : part;
      let decodedKey = rawKey;
      try { decodedKey = decodeURIComponent(rawKey.replace(/\\+/g, ' ')); } catch {}
      if (!SENSITIVE_QUERY_KEY_SET.has(decodedKey.toLowerCase())) return part;
      changed = true;
      return rawKey + '=%5Bredacted%5D';
    }).join('&');
    return { text: out, changed };
  };

  const redactParsedUrl = (parsed, isRelative, fallback) => {
    if (!SENSITIVE_QUERY_KEY_SET.size) return fallback;
    let changed = false;
    if (parsed.searchParams && typeof parsed.searchParams.keys === 'function') {
      changed = redactParamsInPlace(parsed.searchParams);
    } else if (parsed.search && parsed.search.length > 1) {
      const rq = redactQueryStringRaw(parsed.search.slice(1));
      if (rq.changed) {
        parsed.search = '?' + rq.text;
        changed = true;
      }
    }
    if (!isRelative && parsed.password) {
      parsed.password = 'redacted';
      changed = true;
    }
    if (parsed.hash && parsed.hash.indexOf('=') >= 0) {
      const hashBody = parsed.hash.slice(1);
      const qIndex = hashBody.indexOf('?');
      if (qIndex >= 0) {
        const hashPath = hashBody.slice(0, qIndex);
        const rawHashQuery = hashBody.slice(qIndex + 1);
        if (typeof URLSearchParams === 'function') {
          const hp = new URLSearchParams(rawHashQuery);
          if (redactParamsInPlace(hp)) {
            parsed.hash = '#' + hashPath + '?' + hp.toString();
            changed = true;
          }
        } else {
          const rq = redactQueryStringRaw(rawHashQuery);
          if (rq.changed) {
            parsed.hash = '#' + hashPath + '?' + rq.text;
            changed = true;
          }
        }
      } else if (typeof URLSearchParams === 'function') {
        const hp = new URLSearchParams(hashBody);
        if (redactParamsInPlace(hp)) {
          parsed.hash = '#' + hp.toString();
          changed = true;
        }
      } else {
        const rq = redactQueryStringRaw(hashBody);
        if (rq.changed) {
          parsed.hash = '#' + rq.text;
          changed = true;
        }
      }
    }
    if (!changed) return fallback;
    return isRelative ? parsed.pathname + parsed.search + parsed.hash : parsed.toString();
  };

  const redactRelativeHref = (relHref) => {
    if (!SENSITIVE_QUERY_KEY_SET.size) return relHref;
    if (relHref.indexOf('?') < 0 && relHref.indexOf('#') < 0) return relHref;
    try {
      const parsed = new URL(relHref, 'http://localhost.invalid');
      return redactParsedUrl(parsed, true, relHref);
    } catch {
      return relHref;
    }
  };

  const resolveHref = (rawHref, ctxHref, ctxOrigin) => {
    if (!rawHref) return null;
    const trimmed = String(rawHref).trim();
    if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return null;
    if (trimmed.startsWith('/')) {
      const origin = ctxOrigin !== undefined ? ctxOrigin : baseOrigin;
      if (origin && baseOrigin && origin !== baseOrigin) {
        try {
          const parsed = new URL(origin + trimmed);
          return redactParsedUrl(parsed, false, origin + trimmed);
        } catch {
          return origin + redactRelativeHref(trimmed);
        }
      }
      return redactRelativeHref(trimmed);
    }
    try {
      const refHref = ctxHref !== undefined ? ctxHref : baseHref;
      const parsed = refHref ? new URL(trimmed, refHref) : new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (baseOrigin && parsed.origin === baseOrigin) {
        return redactParsedUrl(parsed, true, parsed.pathname + parsed.search + parsed.hash);
      }
      return redactParsedUrl(parsed, false, parsed.href);
    } catch {
      return null;
    }
  };

  const headingLevelOf = (el) => {
    const tag = tagOf(el);
    if (tag.length === 2 && tag[0] === 'H' && tag[1] >= '1' && tag[1] <= '6') {
      return Number(tag[1]);
    }
    if (roleOf(el) === 'heading') {
      const lv = Number(attrOf(el, 'aria-level'));
      if (Number.isFinite(lv) && lv >= 1) return Math.min(6, Math.floor(lv));
      return 2;
    }
    return 0;
  };

  const isTimeElement = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (tagOf(el) === 'TIME') return true;
    const dt = attrOf(el, 'datetime');
    return typeof dt === 'string' && dt.trim().length > 0;
  };

  const formatTimeElement = (el) => {
    const dtRaw = attrOf(el, 'datetime');
    const dt = typeof dtRaw === 'string' ? dtRaw.trim() : '';
    let vis = normWs(el.textContent || '');
    if (!vis && el.shadowRoot) {
      vis = normWs(el.shadowRoot.textContent || '');
    }
    if (dt) {
      if (!vis) return '[' + dt + ']';
      if (!vis.includes(dt)) return vis + ' [' + dt + ']';
    }
    return vis;
  };

  const fenceFor = (code) => {
    return code.includes('\`\`\`') ? '\`\`\`\`' : '\`\`\`';
  };

  const formatFencedCode = (raw, lang) => {
    const normalized = String(raw || '').replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n').replace(/\\n+$/, '');
    const fence = fenceFor(normalized);
    const tag = lang ? String(lang).trim() : '';
    return fence + tag + '\\n' + normalized + '\\n' + fence;
  };

  const CODE_LANG_RE = /^(?:js|javascript|ts|typescript|jsx|tsx|mjs|cjs|json|jsonc|html|css|scss|sass|less|http|bash|sh|shell|zsh|powershell|pwsh|ps1|cmd|bat|python|py|go|rust|rs|java|kotlin|kt|swift|c|cpp|cc|cxx|h|hpp|csharp|cs|php|ruby|rb|sql|yaml|yml|toml|xml|svg|md|markdown|graphql|gql|diff|text|plaintext|txt|console|ini|dotenv|env|dockerfile|makefile|vue|svelte|astro|wasm|latex|tex)$/i;
  const COPY_BTN_TEXT_RE = /^(?:copy|copied|copied!|copy code|copy to clipboard|复制|已复制|复制代码)$/i;

  const isCopyButton = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = tagOf(el);
    const r = roleOf(el);
    if (t !== 'BUTTON' && r !== 'button') return false;
    let text = normWs(el.textContent || '');
    if (!text && el.shadowRoot) {
      text = normWs(el.shadowRoot.textContent || '');
    }
    if (text.length > 0 && COPY_BTN_TEXT_RE.test(text)) return true;
    const aria = normWs(attrOf(el, 'aria-label') || '');
    if (text.length <= 16 && /^(?:copy|copied|复制)/i.test(aria)) return true;
    return false;
  };

  const detectPreLang = (el) => {
    const tryEl = (n) => {
      if (!n || n.nodeType !== 1) return '';
      const dl = attrOf(n, 'data-language') || attrOf(n, 'data-lang') || '';
      if (dl && CODE_LANG_RE.test(dl.trim())) return dl.trim().toLowerCase();
      const cls = String(attrOf(n, 'class') || '');
      const m = cls.match(/(?:^|\\s)(?:language|lang)-([a-zA-Z0-9_+#-]+)/);
      if (m && m[1] && CODE_LANG_RE.test(m[1])) return m[1].toLowerCase();
      return '';
    };
    const direct = tryEl(el);
    if (direct) return direct;
    for (const c of effectiveChildren(el)) {
      if (tagOf(c) === 'CODE') {
        const fromCode = tryEl(c);
        if (fromCode) return fromCode;
      }
    }
    return '';
  };

  const extractPreText = (el) => {
    const walkPre = (node) => {
      if (!node) return '';
      if (node.nodeType === 3) return String(node.nodeValue || '');
      if (node.nodeType !== 1) return '';
      const t = tagOf(node);
      if (SKIP_TAGS[t]) return '';
      if (t === 'BR') return '\\n';
      const inner = effectiveChildNodes(node).map(walkPre).join('');
      if (t === 'DIV' || t === 'P' || t === 'LI' || t === 'TR') {
        return inner.endsWith('\\n') ? inner : inner + '\\n';
      }
      return inner;
    };
    return walkPre(el);
  };

  const findAll = (root, pred, out, stopAt, seen) => {
    if (!root || root.nodeType !== 1) return out;
    const visited = seen || new WeakSet();
    if (visited.has(root)) return out;
    visited.add(root);
    if (stopAt && stopAt(root)) return out;
    if (pred(root)) out.push(root);
    for (const child of effectiveChildren(root)) {
      findAll(child, pred, out, stopAt, visited);
    }
    return out;
  };

  const pickRootIn = (targetDoc) => {
    const body = targetDoc.body || targetDoc.documentElement;
    if (!body) return null;
    const isVisibleRoot = (el) => !isHiddenElement(el, false) && (normWs(el.textContent || '').length > 0 || hasTraversableShadow(el) || findAll(el, (n) => tagOf(n) === 'IFRAME' || hasTraversableShadow(n), []).length > 0);
    const mains = findAll(body, (el) => tagOf(el) === 'MAIN' || roleOf(el) === 'main', []);
    for (const m of mains) {
      if (isVisibleRoot(m)) return m;
    }
    const articles = findAll(body, (el) => tagOf(el) === 'ARTICLE', []);
    const topArticles = articles.filter((a) => {
      if (!isVisibleRoot(a)) return false;
      let p = parentElementOf(a);
      while (p) {
        if (tagOf(p) === 'ARTICLE') return false;
        p = parentElementOf(p);
      }
      return true;
    });
    if (topArticles.length === 1) return topArticles[0];
    return body;
  };

  const bodyEl = doc.body || doc.documentElement;
  const root = pickRootIn(doc);
  if (!root) {
    return { text: '', headings: [], totalChars: 0, truncated: false, sectionMatched: opts.section ? false : undefined };
  }
  const rootTag = root === bodyEl
    ? 'body'
    : (tagOf(root) === 'MAIN' || roleOf(root) === 'main')
      ? 'main'
      : (tagOf(root) === 'ARTICLE' || roleOf(root) === 'article')
        ? 'article'
        : 'body';
  const countOutsideRoot = (container, selectedRoot) => {
    const SEMANTIC_REGION_TAGS = { HEADER: 1, SECTION: 1, ARTICLE: 1, MAIN: 1, FORM: 1, DIALOG: 1 };
    const seenOutside = new WeakSet();
    const chunks = [];
    const regions = [];
    const seenRegions = new Set();
    const walkOutside = (node, semanticRegion, fallbackRegion) => {
      if (!node || node === selectedRoot) return;
      if (node.nodeType === 3) {
        const t = normWs(node.nodeValue || '');
        if (!t) return;
        chunks.push(t);
        const label = semanticRegion || fallbackRegion || 'body';
        if (regions.length < 6 && !seenRegions.has(label)) {
          seenRegions.add(label);
          regions.push(label);
        }
        return;
      }
      if (node.nodeType !== 1) return;
      if (seenOutside.has(node)) return;
      seenOutside.add(node);
      const tag = tagOf(node);
      if (SKIP_TAGS[tag] || NOISE_TAGS[tag]) return;
      if (isHiddenElement(node, false)) return;
      let nextSemantic = semanticRegion;
      let nextFallback = fallbackRegion;
      if (node !== container) {
        const role = roleOf(node);
        if (SEMANTIC_REGION_TAGS[tag]) {
          nextSemantic = tag.toLowerCase();
        } else if (role === 'banner') {
          nextSemantic = 'header';
        } else if (role === 'region' && !nextSemantic) {
          nextSemantic = 'section';
        } else if (!nextFallback) {
          nextFallback = tag.toLowerCase();
        }
      }
      for (const child of effectiveChildNodes(node)) {
        walkOutside(child, nextSemantic, nextFallback);
      }
    };
    walkOutside(container, '', '');
    const chars = normWs(chunks.join(' ')).length;
    return { chars, regions: chars > 0 ? regions : [] };
  };
  const outsideInfo = (rootTag !== 'body' && bodyEl) ? countOutsideRoot(bodyEl, root) : null;

  // 分段收集，保留标题层级供 section 筛选。
  const rootSegments = [{ level: 0, headingLine: null, headingText: null, lines: [] }];
  const dtEntries = [];
  let activeSegments = rootSegments;
  const headings = [];
  const seenHeadings = new Set();
  const visitedDocs = new WeakSet();
  visitedDocs.add(doc);
  const currentSeg = () => activeSegments[activeSegments.length - 1];
  const pushLine = (line) => {
    const s = String(line || '');
    if (s.trim().length === 0) return;
    currentSeg().lines.push(s);
  };
  const pushHeading = (level, text) => {
    const clean = normWs(text);
    if (!clean) return;
    const line = '#'.repeat(level) + ' ' + clean;
    if (!seenHeadings.has(line) && headings.length < opts.maxHeadings) {
      seenHeadings.add(line);
      headings.push(line);
    }
    activeSegments.push({ level, headingLine: line, headingText: clean, lines: [line] });
  };

  const createFrameCtx = (docRoot, frameDepth, ctxHref, ctxOrigin) => {
    const readonlyTextareas = [];
    const textareaAncestors = new Set();
    const textareaFingerprints = [];
    const seenCollect = new WeakSet();
    const collectTextareas = (el) => {
      if (!el || el.nodeType !== 1) return;
      if (seenCollect.has(el)) return;
      seenCollect.add(el);
      if (styleHidden(el)) return;
      const t = tagOf(el);
      if (SKIP_TAGS[t] || NOISE_TAGS[t]) return;
      if (isReadonlyTextarea(el)) {
        const val = String(el.value || '').replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');
        const nonWs = val.replace(/\\s+/g, '');
        const first40 = nonWs.slice(0, 40);
        const lineSet = new Set();
        const lines = val.split('\\n');
        for (const ln of lines) {
          const key = ln.replace(/\\s+/g, '');
          if (key.length >= 10) lineSet.add(key);
        }
        readonlyTextareas.push(el);
        textareaFingerprints.push({ el, first40, lineSet, nonWsLen: nonWs.length });
        let cur = parentElementOf(el);
        let g = 0;
        while (cur && g < 128) {
          textareaAncestors.add(cur);
          cur = parentElementOf(cur);
          g += 1;
        }
        return;
      }
      for (const c of effectiveChildren(el)) collectTextareas(c);
    };
    collectTextareas(docRoot);
    return {
      depth: frameDepth,
      href: ctxHref,
      origin: ctxOrigin,
      readonlyTextareas,
      textareaAncestors,
      textareaFingerprints,
      visited: new WeakSet(),
    };
  };

  const isDuplicateCodeContainer = (el, fctx) => {
    if (fctx.textareaFingerprints.length === 0) return false;
    if (!el || el.nodeType !== 1) return false;
    if (fctx.textareaAncestors.has(el) || fctx.readonlyTextareas.includes(el)) return false;
    const t = tagOf(el);
    if (t === 'H1' || t === 'H2' || t === 'H3' || t === 'H4' || t === 'H5' || t === 'H6') return false;
    const raw = String(el.textContent || '');
    if (raw.trim().length < 20) return false;
    const nonWs = raw.replace(/\\s+/g, '');
    if (nonWs.length < 20) return false;
    for (const fp of fctx.textareaFingerprints) {
      if (fp.first40.length >= 20 && nonWs.startsWith(fp.first40)) {
        return true;
      }
      if (fp.first40.length >= 30 && nonWs.length <= fp.nonWsLen * 2.5 + 200 && nonWs.includes(fp.first40)) {
        return true;
      }
      if (fp.lineSet.size >= 2) {
        const elLines = raw.split(/\\r?\\n/).map((ln) => ln.replace(/\\s+/g, '')).filter((k) => k.length >= 10 && !/^\\d+$/.test(k));
        if (elLines.length >= 2) {
          let hits = 0;
          for (const k of elLines) {
            if (fp.lineSet.has(k)) hits += 1;
          }
          if (hits >= 2 && hits / elLines.length >= 0.7) return true;
        } else if (fp.lineSet.size >= 3 && nonWs.length <= fp.nonWsLen * 2.5 + 400) {
          let sampled = 0;
          let hits = 0;
          for (const k of fp.lineSet) {
            sampled += 1;
            if (nonWs.includes(k)) hits += 1;
            if (sampled >= 12) break;
          }
          if (hits >= 3 && hits / sampled >= 0.7) return true;
        }
      }
    }
    return false;
  };

  const renderInline = (node, inHeading, inLink, fctx, inlineSeen) => {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.nodeValue || '');
    if (node.nodeType !== 1) return '';
    const seen = inlineSeen || new WeakSet();
    if (seen.has(node)) return '';
    seen.add(node);
    const t = tagOf(node);
    if (SKIP_TAGS[t] || NOISE_TAGS[t]) return '';
    if (isHiddenElement(node, false)) return '';
    if (isCopyButton(node)) return '';
    if (t === 'BR') return '\\n';
    if (isTimeElement(node)) {
      const ts = formatTimeElement(node);
      return ts ? ' ' + ts + ' ' : '';
    }
    if (t === 'CODE') {
      const c = normWs(node.textContent || '');
      if (!c) return '';
      return c.includes('\`') ? '\`\`' + c + '\`\`' : '\`' + c + '\`';
    }
    if (t === 'IMG') {
      const alt = normWs(attrOf(node, 'alt') || '');
      return alt;
    }
    if (t === 'A') {
      if (inHeading && isEmptyOrIconAnchor(node)) return '';
      const text = normWs(effectiveChildNodes(node).map((c) => renderInline(c, inHeading, true, fctx, seen)).join(''));
      if (!text) {
        const altLabel = normWs(attrOf(node, 'aria-label') || '');
        if (inHeading || !altLabel || /permalink|anchor/i.test(altLabel)) return '';
        const h = resolveHref(attrOf(node, 'href'), fctx.href, fctx.origin);
        return h ? '[' + altLabel + '](' + h + ')' : '';
      }
      if (inHeading) return text;
      if (inLink) return text;
      const href = resolveHref(attrOf(node, 'href'), fctx.href, fctx.origin);
      return href ? '[' + text + '](' + href + ')' : text;
    }
    const inner = effectiveChildNodes(node).map((c) => renderInline(c, inHeading, inLink, fctx, seen)).join('');
    if (BLOCK_TAGS[t] || t === 'BUTTON') {
      return inner ? ' ' + inner + ' ' : '';
    }
    return inner;
  };

  const isDirectChildOfTable = (el, tableEl) => {
    let p = parentElementOf(el);
    let g = 0;
    while (p && p !== tableEl && g < 32) {
      const pt = tagOf(p);
      const pr = roleOf(p);
      if (pt === 'TABLE' || TABLE_ROLES[pr]) return false;
      p = parentElementOf(p);
      g += 1;
    }
    return p === tableEl;
  };

  const renderTable = (tableEl, fctx) => {
    const rows = [];
    const seenRows = new WeakSet();
    const collectRows = (el) => {
      for (const c of effectiveChildren(el)) {
        if (c.nodeType !== 1 || seenRows.has(c)) continue;
        seenRows.add(c);
        const ct = tagOf(c);
        const cr = roleOf(c);
        if (SKIP_TAGS[ct] || NOISE_TAGS[ct] || isHiddenElement(c, false)) continue;
        if (ct === 'TR' || ROW_ROLES[cr]) {
          if (isDirectChildOfTable(c, tableEl)) rows.push(c);
          continue;
        }
        if (ct === 'TABLE' || TABLE_ROLES[cr]) continue;
        collectRows(c);
      }
    };
    collectRows(tableEl);
    for (const row of rows) {
      const cells = [];
      const seenCells = new WeakSet();
      const collectCells = (el) => {
        for (const c of effectiveChildren(el)) {
          if (c.nodeType !== 1 || seenCells.has(c)) continue;
          seenCells.add(c);
          const ct = tagOf(c);
          const cr = roleOf(c);
          if (SKIP_TAGS[ct] || NOISE_TAGS[ct] || isHiddenElement(c, false)) continue;
          if (CELL_TAGS[ct] || CELL_ROLES[cr]) {
            const text = normWs(renderInline(c, false, false, fctx)).replace(/\\|/g, '\\\\|');
            if (text.length > 0 && cells[cells.length - 1] !== text) {
              cells.push(text);
            }
            continue;
          }
          if (ct === 'TABLE' || TABLE_ROLES[cr]) continue;
          collectCells(c);
        }
      };
      collectCells(row);
      if (cells.length > 0) {
        pushLine('| ' + cells.join(' | ') + ' |');
      }
    }
  };

  const BLOCK_DISPLAYS = {
    block: 1, flex: 1, grid: 1, table: 1, 'list-item': 1, 'flow-root': 1, contents: 1,
  };
  const INLINE_ONLY_TAGS = {
    A: 1, SPAN: 1, STRONG: 1, EM: 1, B: 1, I: 1, U: 1, S: 1, SMALL: 1, SUB: 1, SUP: 1,
    CODE: 1, KBD: 1, SAMP: 1, MARK: 1, ABBR: 1, CITE: 1, Q: 1, TIME: 1, IMG: 1, BR: 1,
  };
  const isBlockNode = (node, fctx) => {
    if (!node || node.nodeType !== 1) return false;
    if (fctx.textareaAncestors.has(node)) return true;
    const t = tagOf(node);
    if (BLOCK_TAGS[t] || t === 'TEXTAREA' || t === 'IFRAME' || t === 'SLOT') return true;
    if (hasTraversableShadow(node) && !isTimeElement(node)) return true;
    const r = roleOf(node);
    if (TABLE_ROLES[r] || r === 'heading') return true;
    // 自定义元素容器（如 <react-app>、<turbo-frame>、<include-fragment>、<ytd-app> 等）
    // 除带 datetime 的时间组件外一律按块级容器向下遍历，避免整棵子树掉进 renderInline。
    if (t.includes('-') && !isTimeElement(node)) return true;
    if (!INLINE_ONLY_TAGS[t] && !isTimeElement(node)) {
      try {
        if (typeof getComputedStyle === 'function') {
          const d = String(getComputedStyle(node).display || '').toLowerCase();
          if (BLOCK_DISPLAYS[d]) return true;
        }
      } catch {}
    }
    return false;
  };

  const walkBlock = (el, fctx) => {
    if (!el || el.nodeType !== 1) return;
    if (fctx.visited.has(el)) return;
    fctx.visited.add(el);
    const t = tagOf(el);
    if (SKIP_TAGS[t] || NOISE_TAGS[t]) return;
    if (isCopyButton(el)) return;
    const holdsTextarea = fctx.textareaAncestors.has(el);
    if (isHiddenElement(el, holdsTextarea || isReadonlyTextarea(el))) return;
    if (isDuplicateCodeContainer(el, fctx)) return;

    if (t === 'IFRAME') {
      const rawSrc = String(attrOf(el, 'src') || '').trim();
      const nonBlankSrc = rawSrc.length > 0 && !/^(?:about:blank|javascript:|data:)/i.test(rawSrc) ? rawSrc : '';
      let childDoc = null;
      let accessDenied = false;
      try {
        childDoc = el.contentDocument || null;
      } catch {
        accessDenied = true;
      }
      if (!accessDenied && childDoc && (childDoc.body || childDoc.documentElement)) {
        if (fctx.depth >= 3 || visitedDocs.has(childDoc)) return;
        visitedDocs.add(childDoc);
        let childHref = fctx.href;
        const isUsableFrameHref = (href) => typeof href === 'string' && href.length > 0 && !/^about:(?:blank|srcdoc)$/i.test(href);
        try {
          if (childDoc.location && isUsableFrameHref(childDoc.location.href)) {
            childHref = childDoc.location.href;
          } else if (el.contentWindow && el.contentWindow.location && isUsableFrameHref(el.contentWindow.location.href)) {
            childHref = el.contentWindow.location.href;
          } else if (nonBlankSrc) {
            childHref = fctx.href ? new URL(nonBlankSrc, fctx.href).href : nonBlankSrc;
          }
        } catch {}
        let childOrigin = fctx.origin;
        try {
          if (childHref) {
            const parsedOrigin = new URL(childHref).origin;
            if (parsedOrigin && parsedOrigin !== 'null') childOrigin = parsedOrigin;
          }
        } catch {}
        const childRoot = pickRootIn(childDoc);
        if (!childRoot) return;
        const prevSegments = activeSegments;
        const childSegments = [{ level: 0, headingLine: null, headingText: null, lines: [] }];
        activeSegments = childSegments;
        const childCtx = createFrameCtx(childRoot, fctx.depth + 1, childHref, childOrigin);
        walkBlock(childRoot, childCtx);
        activeSegments = prevSegments;
        const hasContent = childSegments.some((seg) => seg.lines.length > 0);
        if (hasContent) {
          const resolvedSrc = nonBlankSrc ? resolveHref(nonBlankSrc, fctx.href, fctx.origin) || nonBlankSrc : '';
          const label = normWs(attrOf(el, 'title') || childDoc.title || '') || resolvedSrc || 'embedded';
          pushLine('[iframe: ' + label + ']');
          // 扁平并入当前父段落，避免子框架标题劫持 iframe 之后的父文档内容或干扰 section 筛选。
          for (const seg of childSegments) {
            for (const ln of seg.lines) currentSeg().lines.push(ln);
          }
        }
        return;
      }
      if (nonBlankSrc && (/^https?:/i.test(nonBlankSrc) || nonBlankSrc.startsWith('/'))) {
        const safeSrc = resolveHref(nonBlankSrc, fctx.href, fctx.origin) || nonBlankSrc;
        pushLine('[cross-origin iframe: ' + safeSrc + ']');
      }
      return;
    }

    if (isReadonlyTextarea(el)) {
      pushLine(formatFencedCode(el.value));
      return;
    }

    const hLevel = headingLevelOf(el);
    if (hLevel > 0) {
      const hText = renderInline(el, true, false, fctx);
      pushHeading(hLevel, hText);
      return;
    }

    if (t === 'PRE') {
      const preText = extractPreText(el);
      if (preText.trim().length > 0) {
        const seg = currentSeg();
        // 剥离紧邻代码块之前的独立 Copy / 复制 文本行（兼容 Shadow DOM/自定义元素工具栏）。
        while (seg.lines.length > 0) {
          const prev = seg.lines[seg.lines.length - 1];
          if (typeof prev === 'string' && COPY_BTN_TEXT_RE.test(prev.trim())) {
            seg.lines.pop();
            continue;
          }
          break;
        }
        let lang = detectPreLang(el);
        if (!lang && seg.lines.length > 0) {
          const prev = seg.lines[seg.lines.length - 1];
          if (typeof prev === 'string' && CODE_LANG_RE.test(prev.trim())) {
            lang = prev.trim().toLowerCase();
            seg.lines.pop();
          }
        }
        pushLine(formatFencedCode(preText, lang));
      }
      return;
    }

    if (t === 'TABLE' || TABLE_ROLES[roleOf(el)]) {
      renderTable(el, fctx);
      return;
    }

    if (t === 'DETAILS') {
      const kids = effectiveChildren(el);
      const summary = kids.find((k) => tagOf(k) === 'SUMMARY');
      const summaryText = summary ? normWs(renderInline(summary, false, false, fctx)) : '';
      const isOpen = Boolean(el.open) || hasAttrOf(el, 'open');
      pushLine((isOpen ? '▾ [open] ' : '▸ [closed] ') + summaryText);
      if (isOpen) {
        for (const k of kids) {
          if (k === summary) continue;
          walkBlock(k, fctx);
        }
      }
      return;
    }

    if (t === 'HR') {
      return;
    }

    if (t === 'LI') {
      const inlineBuf = [];
      const flushInline = () => {
        const txt = normWs(inlineBuf.join(''));
        inlineBuf.length = 0;
        if (txt) pushLine('- ' + txt);
      };
      for (const child of effectiveChildNodes(el)) {
        if (isBlockNode(child, fctx)) {
          flushInline();
          walkBlock(child, fctx);
        } else {
          inlineBuf.push(renderInline(child, false, false, fctx));
        }
      }
      flushInline();
      return;
    }

    if (t === 'P' || t === 'BLOCKQUOTE' || t === 'FIGCAPTION' || t === 'DT' || t === 'DD' || t === 'SUMMARY') {
      const raw = renderInline(el, false, false, fctx);
      const lines = raw.split('\\n').map(normWs).filter(Boolean);
      for (let li = 0; li < lines.length; li += 1) {
        const ln = lines[li];
        const segIdx = activeSegments.length - 1;
        const lineIdx = activeSegments[segIdx].lines.length;
        pushLine(t === 'BLOCKQUOTE' ? '> ' + ln : ln);
        if (t === 'DT' && li === 0) {
          dtEntries.push({ text: ln, segIdx, lineIdx });
        }
      }
      return;
    }

    if (isTimeElement(el)) {
      const ts = formatTimeElement(el);
      if (ts) pushLine(ts);
      return;
    }

    // 通用容器（div / section / article / main / ul / ol / shadow host / slot 等）：合并连续内联片段，遇块级元素递归。
    const inlineBuf = [];
    const flushInline = () => {
      const joined = inlineBuf.join('');
      inlineBuf.length = 0;
      const lines = joined.split('\\n').map(normWs).filter(Boolean);
      for (const ln of lines) pushLine(ln);
    };
    for (const child of effectiveChildNodes(el)) {
      if (isBlockNode(child, fctx)) {
        flushInline();
        walkBlock(child, fctx);
      } else {
        inlineBuf.push(renderInline(child, false, false, fctx));
      }
    }
    flushInline();
  };

  walkBlock(root, createFrameCtx(root, 0, baseHref, baseOrigin));
  const segments = rootSegments;

  let outputText = '';
  let sectionMatched = undefined;
  if (opts.section) {
    const needle = String(opts.section).toLowerCase();
    const matchedIndices = [];
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.level <= 0) continue;
      if ((seg.headingText && seg.headingText.toLowerCase().includes(needle))
        || (seg.headingLine && seg.headingLine.toLowerCase().includes(needle))) {
        matchedIndices.push(i);
      }
    }
    if (matchedIndices.length === 0) {
      // 标题未命中时，兜底匹配定义列表项 <dt>（如 MDN HTTP/Status 的 422 / 429）。
      const matchedDt = [];
      for (let di = 0; di < dtEntries.length; di += 1) {
        if (dtEntries[di].text.toLowerCase().includes(needle)) matchedDt.push(di);
      }
      if (matchedDt.length > 0) {
        sectionMatched = true;
        const blocks = [];
        for (const di of matchedDt) {
          const entry = dtEntries[di];
          const seg = segments[entry.segIdx];
          const nextEntry = dtEntries[di + 1];
          const endIdx = nextEntry && nextEntry.segIdx === entry.segIdx ? nextEntry.lineIdx : seg.lines.length;
          blocks.push(seg.lines.slice(entry.lineIdx, endIdx).join('\\n'));
        }
        outputText = blocks.join('\\n\\n');
      } else {
        sectionMatched = false;
        const headingList = headings.length > 0
          ? headings.map((h) => '- ' + h).join('\\n')
          : '(no headings found on this page)';
        outputText = 'Section "' + opts.section + '" did not match any heading or <dt> term.\\n\\nTip: omit section to read full content (or use webpage_snapshot(query=...) after an outline snapshot).\\n\\nAvailable headings (' + headings.length + '):\\n' + headingList;
      }
    } else {
      sectionMatched = true;
      const selected = new Set();
      for (const idx of matchedIndices) {
        const baseLevel = segments[idx].level;
        selected.add(idx);
        for (let j = idx + 1; j < segments.length; j += 1) {
          if (segments[j].level > 0 && segments[j].level <= baseLevel) break;
          selected.add(j);
        }
      }
      const blocks = [];
      for (let i = 0; i < segments.length; i += 1) {
        if (!selected.has(i)) continue;
        if (segments[i].lines.length > 0) blocks.push(segments[i].lines.join('\\n'));
      }
      outputText = blocks.join('\\n\\n');
    }
  } else {
    const blocks = [];
    for (const seg of segments) {
      if (seg.lines.length > 0) blocks.push(seg.lines.join('\\n'));
    }
    outputText = blocks.join('\\n\\n');
  }

  outputText = outputText.replace(/\\n{3,}/g, '\\n\\n').trim();
  const totalChars = outputText.length;
  const maxChars = opts.maxChars;
  let truncated = false;
  if (totalChars > maxChars) {
    truncated = true;
    const noticeReserve = maxChars >= 300 ? 120 : 0;
    const budget = Math.max(1, maxChars - noticeReserve);
    let cut = budget;
    const lastNl = outputText.lastIndexOf('\\n', budget);
    if (lastNl > Math.floor(budget * 0.5)) {
      cut = lastNl;
    }
    const slice = outputText.slice(0, cut).trimEnd();
    const notice = '\\n\\n...[truncated: ' + slice.length + '/' + totalChars + ' chars; pass section="..." to filter]';
    outputText = slice.length + notice.length <= maxChars ? slice + notice : outputText.slice(0, maxChars);
  }

  const res = {
    text: outputText,
    headings,
    totalChars,
    truncated,
    rootTag,
  };
  if (outsideInfo !== null) {
    res.outsideMainNonNoiseChars = outsideInfo.chars;
    if (outsideInfo.regions.length > 0) {
      res.outsideMainRegions = outsideInfo.regions;
    }
  }
  if (opts.section) {
    res.sectionMatched = sectionMatched;
  }
  return res;
})(${JSON.stringify(payload)})`
}

export function parseContentDistillResult(value: unknown, section?: string): ContentDistillResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BrowserError('page content extractor returned an invalid payload', 'BROWSER_PROTOCOL_ERROR')
  }
  const record = value as Record<string, unknown>
  const text = typeof record['text'] === 'string' ? record['text'] : undefined
  const totalChars = typeof record['totalChars'] === 'number' && Number.isFinite(record['totalChars'])
    ? Math.max(0, Math.floor(record['totalChars']))
    : undefined
  const truncated = typeof record['truncated'] === 'boolean' ? record['truncated'] : undefined
  const rawHeadings = record['headings']
  const headings = Array.isArray(rawHeadings)
    ? rawHeadings.filter((item): item is string => typeof item === 'string').slice(0, MAX_CONTENT_HEADINGS)
    : []
  if (text === undefined || totalChars === undefined || truncated === undefined) {
    throw new BrowserError('page content extractor payload is missing required fields', 'BROWSER_PROTOCOL_ERROR')
  }
  const rawRootTag = record['rootTag']
  const rootTag = rawRootTag === 'main' || rawRootTag === 'article' || rawRootTag === 'body'
    ? rawRootTag
    : undefined
  const outsideMainNonNoiseChars = typeof record['outsideMainNonNoiseChars'] === 'number' && Number.isFinite(record['outsideMainNonNoiseChars'])
    ? Math.max(0, Math.floor(record['outsideMainNonNoiseChars']))
    : undefined
  const rawOutsideRegions = record['outsideMainRegions']
  const outsideMainRegions = Array.isArray(rawOutsideRegions)
    ? rawOutsideRegions.filter((item): item is string => typeof item === 'string' && item.length > 0).slice(0, 6)
    : undefined
  return {
    text,
    headings,
    totalChars,
    truncated,
    ...(section !== undefined ? { section, sectionMatched: record['sectionMatched'] === true } : {}),
    ...(rootTag !== undefined ? { rootTag } : {}),
    ...(outsideMainNonNoiseChars !== undefined ? { outsideMainNonNoiseChars } : {}),
    ...(outsideMainRegions !== undefined && outsideMainRegions.length > 0 ? { outsideMainRegions } : {}),
  }
}
