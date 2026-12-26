const { createHash } = require('node:crypto')
const {
  MAX_ANNOTATION_AX_CHARS,
  MAX_ANNOTATION_IMAGE_CHARS,
  redactText,
  redactUrl,
} = require('../browser/annotations-core.cjs')

const MASK_BGRA = [0x30, 0x30, 0x30, 0xff]
const DEFAULT_CDP_TIMEOUT_MS = 2500
const MAX_SENSITIVE_RECTS = 200
const MAX_AX_NODES = 40

/** 将视口坐标 clip 结合页面滚动与 DPR 换算为文档像素裁剪矩形。 */
function computeClipCropRect(clip, scrollX, scrollY, ratio, imageSize) {
  if (
    !clip || typeof clip !== 'object'
    || !Number.isFinite(clip.x) || !Number.isFinite(clip.y)
    || !Number.isFinite(clip.width) || !Number.isFinite(clip.height)
    || !(clip.width > 0 && clip.height > 0)
  ) {
    return { ok: false, reason: '元素截图范围无效' }
  }
  if (!(typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0)) {
    return { ok: false, reason: '元素截图无法确认设备缩放' }
  }
  if (
    !imageSize || typeof imageSize !== 'object'
    || !Number.isFinite(imageSize.width) || !Number.isFinite(imageSize.height)
    || !(imageSize.width > 0 && imageSize.height > 0)
  ) {
    return { ok: false, reason: '元素截图图像尺寸无效' }
  }
  const sx = Number.isFinite(scrollX) ? scrollX : 0
  const sy = Number.isFinite(scrollY) ? scrollY : 0
  const x = Math.max(0, Math.floor((clip.x + sx) * ratio))
  const y = Math.max(0, Math.floor((clip.y + sy) * ratio))
  const right = Math.min(imageSize.width, Math.ceil((clip.x + sx + clip.width) * ratio))
  const bottom = Math.min(imageSize.height, Math.ceil((clip.y + sy + clip.height) * ratio))
  if (!(right > x && bottom > y)) {
    return { ok: false, reason: '元素截图范围在页面图像之外' }
  }
  return { ok: true, rect: { x, y, width: right - x, height: bottom - y } }
}

/** 纯函数：在 Electron nativeImage.toBitmap() 的 BGRA Buffer 中遮挡敏感矩形。 */
function maskSensitiveRectsInBitmap(bitmap, width, height, rects, clip, ratio) {
  const src = Buffer.isBuffer(bitmap) ? bitmap : Buffer.from(bitmap)
  const out = Buffer.from(src)
  if (
    !(width > 0 && height > 0)
    || out.length < width * height * 4
    || !Array.isArray(rects) || rects.length === 0
    || !clip || !Number.isFinite(clip.x) || !Number.isFinite(clip.y)
  ) {
    return { bitmap: out, maskedCount: 0 }
  }
  const scale = typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : 1
  const [mb, mg, mr, ma] = MASK_BGRA
  let maskedCount = 0
  for (const r of rects) {
    if (
      !r || typeof r !== 'object'
      || !Number.isFinite(r.x) || !Number.isFinite(r.y)
      || !Number.isFinite(r.width) || !Number.isFinite(r.height)
      || !(r.width > 0 && r.height > 0)
    ) {
      continue
    }
    const rx0 = Math.max(0, Math.floor((r.x - clip.x) * scale))
    const ry0 = Math.max(0, Math.floor((r.y - clip.y) * scale))
    const rx1 = Math.min(width, Math.ceil((r.x + r.width - clip.x) * scale))
    const ry1 = Math.min(height, Math.ceil((r.y + r.height - clip.y) * scale))
    if (!(rx1 > rx0 && ry1 > ry0)) continue
    maskedCount += 1
    for (let py = ry0; py < ry1; py += 1) {
      let offset = (py * width + rx0) * 4
      for (let px = rx0; px < rx1; px += 1) {
        out[offset] = mb
        out[offset + 1] = mg
        out[offset + 2] = mr
        out[offset + 3] = ma
        offset += 4
      }
    }
  }
  return { bitmap: out, maskedCount }
}

function callCdp(dbg, method, params, timeoutMs = DEFAULT_CDP_TIMEOUT_MS) {
  const send = typeof dbg === 'function' ? dbg : dbg?.sendCommand?.bind(dbg)
  if (typeof send !== 'function') return Promise.reject(new Error('CDP unavailable'))
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([Promise.resolve().then(() => send(method, params)), timeout]).finally(() => {
    clearTimeout(timer)
  })
}

function makeDocumentId(val, rawUrl, navigationSeq) {
  const navPrefix = typeof navigationSeq === 'number' && Number.isFinite(navigationSeq) ? `n${navigationSeq}:` : ''
  if (typeof val.documentId === 'string' && val.documentId.trim() !== '') {
    const clean = redactUrl(val.documentId.trim())
    return `${navPrefix}${clean}`.slice(0, 128)
  }
  const timeOrigin = Number.isFinite(val.timeOrigin) ? Math.round(val.timeOrigin) : 0
  const urlHash = createHash('sha256').update(rawUrl).digest('hex').slice(0, 12)
  return `${navPrefix}${timeOrigin}:${urlHash}`.slice(0, 128)
}

async function readPageFrameState(dbg, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS
  const result = await callCdp(dbg, 'Runtime.evaluate', {
    expression: '(() => ({ url: location.href, scrollX: window.scrollX || 0, scrollY: window.scrollY || 0, dpr: window.devicePixelRatio || 1, timeOrigin: typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin) ? performance.timeOrigin : 0 }))()',
    returnByValue: true,
  }, timeoutMs)
  const val = result?.result?.value
  if (!val || typeof val !== 'object') return null
  const rawUrl = typeof val.url === 'string' ? val.url : ''
  const frame = {
    documentId: makeDocumentId(val, rawUrl, opts.navigationSeq),
    url: redactUrl(rawUrl),
    scrollX: Number.isFinite(val.scrollX) ? val.scrollX : 0,
    scrollY: Number.isFinite(val.scrollY) ? val.scrollY : 0,
    dpr: Number.isFinite(val.dpr) && val.dpr > 0 ? val.dpr : 1,
  }
  if (typeof opts.tabId === 'string' && opts.tabId.trim() !== '') frame.tabId = opts.tabId.trim().slice(0, 128)
  return frame
}

function buildEvidenceProbeExpression(target) {
  const spec = {
    kind: target?.kind || 'element',
    selector: target?.selectorUnique === false ? '' : (target?.selector || ''),
    x: Number.isFinite(target?.x) ? target.x : 0,
    y: Number.isFinite(target?.y) ? target.y : 0,
    box: target?.box && Number.isFinite(target.box.width) && Number.isFinite(target.box.height) ? target.box : null,
  }
  return `(() => {
    const spec = ${JSON.stringify(spec)};
    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
    const sensitiveSel = 'input[type="password" i], input[type="hidden" i], textarea, [contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i], input[autocomplete]';
    const secretAuto = /one-time-code|current-password|new-password|\\bcc-/i;
    const sensitiveRects = [];
    const collectSensitive = (root, depth) => {
      if (!root || typeof root.querySelectorAll !== 'function' || depth > 8 || sensitiveRects.length >= ${MAX_SENSITIVE_RECTS}) return;
      let nodes = [];
      try { nodes = root.querySelectorAll(sensitiveSel); } catch {}
      for (const el of nodes) {
        if (sensitiveRects.length >= ${MAX_SENSITIVE_RECTS}) break;
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'input') {
          const type = String(el.getAttribute('type') || 'text').toLowerCase();
          const ac = String(el.getAttribute('autocomplete') || '');
          if (type !== 'password' && type !== 'hidden' && !secretAuto.test(ac)) continue;
        }
        const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (st && (st.display === 'none' || st.visibility === 'hidden')) continue;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) continue;
        if (r.right <= 0 || r.bottom <= 0 || (vw > 0 && r.left >= vw) || (vh > 0 && r.top >= vh)) continue;
        sensitiveRects.push({ x: r.x, y: r.y, width: r.width, height: r.height });
      }
      if (depth < 8 && sensitiveRects.length < ${MAX_SENSITIVE_RECTS}) {
        let all = [];
        try { all = root.querySelectorAll('*'); } catch {}
        for (const el of all) {
          if (el.shadowRoot) collectSensitive(el.shadowRoot, depth + 1);
          if (sensitiveRects.length >= ${MAX_SENSITIVE_RECTS}) break;
        }
      }
    };
    collectSensitive(document, 0);
    const deepPoint = (px, py) => {
      let el = document.elementFromPoint(px, py);
      let d = 0;
      while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function' && d < 8) {
        const inner = el.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === el) break;
        el = inner;
        d += 1;
      }
      return el;
    };
    let el = null;
    if (spec.selector && !spec.selector.includes('>>')) {
      try { el = document.querySelector(spec.selector); } catch {}
    }
    if (!el) el = deepPoint(spec.x, spec.y);
    const tag = el && el.tagName ? el.tagName.toLowerCase() : '';
    const isCanvas = spec.kind === 'canvas' || tag === 'canvas';
    let isCrossOriginIframe = false;
    if (spec.kind === 'iframe' || tag === 'iframe' || tag === 'frame') {
      if (el && (tag === 'iframe' || tag === 'frame')) {
        try { isCrossOriginIframe = !el.contentDocument || !el.contentWindow; } catch { isCrossOriginIframe = true; }
      } else {
        isCrossOriginIframe = true;
      }
    }
    let box = (spec.box && spec.box.width > 0 && spec.box.height > 0) ? spec.box : null;
    if (!box && el && el.getBoundingClientRect) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) box = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
    }
    let occluded = false;
    if (el && box && box.width > 0 && box.height > 0) {
      const cx = Math.max(0, Math.min(vw > 0 ? vw - 1 : box.x + box.width / 2, box.x + box.width / 2));
      const cy = Math.max(0, Math.min(vh > 0 ? vh - 1 : box.y + box.height / 2, box.y + box.height / 2));
      const hit = deepPoint(cx, cy);
      if (hit && hit !== el && !(el.contains && el.contains(hit))) occluded = true;
    }
    return { box, viewport: { width: vw, height: vh }, sensitiveRects, isCanvas, isCrossOriginIframe, occluded };
  })()`
}

function compareFrames(before, after) {
  if (!before || !after) return null
  if (before.documentId !== undefined && after.documentId !== undefined && before.documentId !== after.documentId) {
    return 'stale-navigation'
  }
  if (before.url !== undefined && after.url !== undefined && before.url !== after.url) {
    return 'stale-navigation'
  }
  if (before.scrollX !== undefined && after.scrollX !== undefined && before.scrollX !== after.scrollX) {
    return 'stale-scroll'
  }
  if (before.scrollY !== undefined && after.scrollY !== undefined && before.scrollY !== after.scrollY) {
    return 'stale-scroll'
  }
  if (before.dpr !== undefined && after.dpr !== undefined && before.dpr !== after.dpr) {
    return 'stale-zoom'
  }
  return null
}

function formatLocalAx(nodes, targetBackendNodeId) {
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof targetBackendNodeId !== 'number') return ''
  const byId = new Map()
  let root = null
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    if (typeof node.nodeId === 'string' || typeof node.nodeId === 'number') {
      byId.set(String(node.nodeId), node)
    }
    if (root === null && node.backendDOMNodeId === targetBackendNodeId) root = node
  }
  if (!root) return ''
  const lines = []
  const queue = [{ node: root, depth: 0 }]
  const visited = new Set()
  while (queue.length > 0 && lines.length < MAX_AX_NODES) {
    const { node, depth } = queue.shift()
    const nid = String(node.nodeId ?? '')
    if (nid && visited.has(nid)) continue
    if (nid) visited.add(nid)
    if (node.ignored !== true) {
      const role = typeof node.role?.value === 'string' ? node.role.value : ''
      const name = typeof node.name?.value === 'string' ? node.name.value : ''
      if (role || name) {
        const indent = '  '.repeat(Math.min(depth, 4))
        const label = name ? `${role || 'node'} "${name}"` : role
        lines.push(`${indent}- ${label}`)
      }
    }
    if (Array.isArray(node.childIds)) {
      for (const cid of node.childIds) {
        const child = byId.get(String(cid))
        if (child) queue.push({ node: child, depth: depth + 1 })
      }
    }
  }
  return redactText(lines.join('\n'), MAX_ANNOTATION_AX_CHARS)
}

async function fetchLocalAx(dbg, clip, timeoutMs) {
  try {
    const cx = Math.max(0, Math.round(clip.x + clip.width / 2))
    const cy = Math.max(0, Math.round(clip.y + clip.height / 2))
    const loc = await callCdp(dbg, 'DOM.getNodeForLocation', { x: cx, y: cy, includeUserAgentShadowDOM: false }, timeoutMs)
    const backendNodeId = loc?.backendNodeId
    if (typeof backendNodeId !== 'number') return ''
    const tree = await callCdp(dbg, 'Accessibility.getFullAXTree', {}, timeoutMs)
    return formatLocalAx(tree?.nodes, backendNodeId)
  } catch {
    return ''
  }
}

function resolveCaptureClip(target, probe) {
  const candidate = probe?.box || target?.box
  if (candidate && Number.isFinite(candidate.x) && Number.isFinite(candidate.y) && candidate.width > 0 && candidate.height > 0) {
    return {
      x: Math.round(candidate.x),
      y: Math.round(candidate.y),
      width: Math.round(candidate.width),
      height: Math.round(candidate.height),
    }
  }
  if (Number.isFinite(target?.x) && Number.isFinite(target?.y)) {
    const vw = probe?.viewport?.width > 0 ? probe.viewport.width : target.x + 60
    const vh = probe?.viewport?.height > 0 ? probe.viewport.height : target.y + 40
    const x = Math.max(0, Math.round(target.x - 60))
    const y = Math.max(0, Math.round(target.y - 40))
    const right = Math.min(vw, Math.round(target.x + 60))
    const bottom = Math.min(vh, Math.round(target.y + 40))
    if (right > x && bottom > y) return { x, y, width: right - x, height: bottom - y }
  }
  return null
}

/** 主进程只读采集批注同帧证据（裁剪截图 + 敏感像素遮挡 + 局部 AX + 采后过期校验）。 */
async function captureAnnotationEvidence({
  tabId,
  item,
  index,
  captureScreenshot,
  debugger: dbg,
  nativeImage,
  navigationSeq,
  timeoutMs = DEFAULT_CDP_TIMEOUT_MS,
}) {
  if (!item || !dbg || typeof captureScreenshot !== 'function' || !nativeImage) {
    return { evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }
  }
  let beforeFrame
  try {
    beforeFrame = await readPageFrameState(dbg, { tabId, navigationSeq, timeoutMs })
  } catch {
    return { evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }
  }
  if (!beforeFrame) return { evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }

  let probe = null
  try {
    const probeRes = await callCdp(dbg, 'Runtime.evaluate', {
      expression: buildEvidenceProbeExpression(item.target),
      returnByValue: true,
    }, timeoutMs)
    probe = probeRes?.result?.value ?? null
  } catch {
    probe = null
  }

  const isCanvas = Boolean(probe?.isCanvas || item.target?.kind === 'canvas')
  if (isCanvas) {
    return { frame: beforeFrame, evidenceStatus: { status: 'unavailable', reason: 'canvas' } }
  }
  const isCrossOriginIframe = Boolean(probe?.isCrossOriginIframe)
  if (isCrossOriginIframe) {
    return { frame: beforeFrame, evidenceStatus: { status: 'unavailable', reason: 'cross-origin-iframe' } }
  }

  const clip = resolveCaptureClip(item.target, probe)
  if (!clip) {
    return { frame: beforeFrame, evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }
  }

  let captured
  try {
    captured = await captureScreenshot({ format: 'png', clip })
  } catch {
    return { frame: { ...beforeFrame, box: clip }, evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }
  }
  if (!captured || typeof captured.data !== 'string' || captured.data.length === 0) {
    return { frame: { ...beforeFrame, box: clip }, evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }
  }

  let pngBase64 = captured.data
  let width = Number.isFinite(captured.width) ? captured.width : 0
  let height = Number.isFinite(captured.height) ? captured.height : 0
  const decoded = nativeImage.createFromBuffer(Buffer.from(pngBase64, 'base64'), { scaleFactor: 1 })
  const size = decoded.getSize()
  if (size?.width > 0 && size?.height > 0) {
    width = size.width
    height = size.height
    const rects = Array.isArray(probe?.sensitiveRects) ? probe.sensitiveRects : []
    if (rects.length > 0 && typeof decoded.toBitmap === 'function' && typeof nativeImage.createFromBitmap === 'function') {
      const ratio = clip.width > 0 ? size.width / clip.width : beforeFrame.dpr
      const masked = maskSensitiveRectsInBitmap(decoded.toBitmap(), size.width, size.height, rects, clip, ratio)
      if (masked.maskedCount > 0) {
        pngBase64 = nativeImage.createFromBitmap(masked.bitmap, {
          width: size.width,
          height: size.height,
          scaleFactor: 1,
        }).toPNG().toString('base64')
      }
    }
  }

  const frame = { ...beforeFrame, box: clip }
  if (pngBase64.length > MAX_ANNOTATION_IMAGE_CHARS) {
    return { frame, evidenceStatus: { status: 'rejected', reason: 'oversize' } }
  }

  const ax = await fetchLocalAx(dbg, clip, timeoutMs)

  let afterFrame
  try {
    afterFrame = await readPageFrameState(dbg, { tabId, navigationSeq, timeoutMs })
  } catch {
    return { frame, evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }
  }
  if (!afterFrame) return { frame, evidenceStatus: { status: 'unavailable', reason: 'capture-failed' } }

  const staleReason = compareFrames(beforeFrame, afterFrame)
  if (staleReason) {
    return { frame, evidenceStatus: { status: 'rejected', reason: staleReason } }
  }

  const mark = { id: item.id, index: Number.isFinite(index) ? index : 1, box: clip }
  return {
    frame,
    image: {
      data: pngBase64,
      mediaType: 'image/png',
      width,
      height,
      marks: [mark],
      frame,
    },
    ...(ax ? { ax } : {}),
    evidenceStatus: { status: 'ok' },
    ...(probe?.occluded ? { occluded: true } : {}),
  }
}

/** 提交前逐条核对帧指纹；导航/滚动/缩放变化时移除旧图与旧 AX 并标 rejected。 */
function reconcileBatchEvidence(items, currentFrame) {
  if (!Array.isArray(items) || !currentFrame) {
    return { items: Array.isArray(items) ? items : [], rejectedCount: 0, reasons: [] }
  }
  let rejectedCount = 0
  const reasons = []
  const next = items.map((item) => {
    if (!item || typeof item !== 'object' || !item.frame) return item
    const reason = compareFrames(item.frame, currentFrame)
    if (!reason) return item
    if (item.image === undefined && !item.ax && item.evidenceStatus?.status === 'unavailable') {
      return item
    }
    rejectedCount += 1
    reasons.push(reason)
    const { image: _img, ax: _ax, ...rest } = item
    return {
      ...rest,
      evidenceStatus: { status: 'rejected', reason },
    }
  })
  return { items: next, rejectedCount, reasons }
}

module.exports = {
  computeClipCropRect,
  maskSensitiveRectsInBitmap,
  readPageFrameState,
  compareFrames,
  captureAnnotationEvidence,
  reconcileBatchEvidence,
}
