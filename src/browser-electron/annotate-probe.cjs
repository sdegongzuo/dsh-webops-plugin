const MAX_NAME_LEN = 80
const MAX_EXCERPT_LEN = 180

/** 生成在页面内只读解析目标元素的表达式；不改 DOM、不读取 input/textarea 的 value。 */
function buildAnnotateProbeExpression(x, y) {
  return `(() => {
    const px = ${JSON.stringify(x)};
    const py = ${JSON.stringify(y)};
    let el = document.elementFromPoint(px, py);
    if (!el) return { ok: false, reason: 'miss' };
    // 穿透 open Shadow DOM，确保 shadow 内部元素能被准确命中并标出 kind='shadow'。
    let shadowDepth = 0;
    while (el && el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function' && shadowDepth < 8) {
      const inner = el.shadowRoot.elementFromPoint(px, py);
      if (!inner || inner === el) break;
      el = inner;
      shadowDepth += 1;
    }
    const clean = (s, max) => {
      if (typeof s !== 'string') return '';
      const t = s.replace(/\\s+/g, ' ').trim();
      return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + '…';
    };
    const isUniqueIn = (root, sel) => {
      if (!sel) return false;
      try {
        const queryRoot = root && typeof root.querySelectorAll === 'function' ? root : document;
        return queryRoot.querySelectorAll(sel).length === 1;
      } catch { return false; }
    };
    const esc = (v) => {
      try { return CSS.escape(v); } catch { return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&'); }
    };
    const buildLocalSelector = (node) => {
      if (!(node instanceof Element)) return { selector: '', unique: false };
      const scope = node.getRootNode && node.getRootNode();
      const unique = (sel) => isUniqueIn(scope, sel);
      if (node.id) {
        const byId = '#' + esc(node.id);
        if (unique(byId)) return { selector: byId, unique: true };
      }
      const testAttr = node.hasAttribute('data-testid')
        ? 'data-testid'
        : (node.hasAttribute('data-test-id') ? 'data-test-id' : '');
      const testId = testAttr ? node.getAttribute(testAttr) : '';
      if (testId) {
        const safeTestId = String(testId).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"').replace(/[\\r\\n]+/g, ' ');
        const byTest = node.tagName.toLowerCase() + '[' + testAttr + '="' + safeTestId + '"]';
        if (unique(byTest)) return { selector: byTest, unique: true };
      }
      const parts = [];
      let cur = node;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 6) {
        const tag = cur.tagName.toLowerCase();
        if (cur.id) {
          const idSeg = '#' + esc(cur.id);
          parts.unshift(idSeg);
          const candidate = parts.join(' > ');
          if (unique(candidate)) return { selector: candidate, unique: true };
          break;
        }
        const clsList = typeof cur.className === 'string'
          ? cur.className.trim().split(/\\s+/).filter(c => c && c.length <= 36 && !/[:/\\[\\]]/.test(c)).slice(0, 2)
          : [];
        let seg = tag + clsList.map(c => '.' + esc(c)).join('');
        if (!unique(parts.length ? seg + ' > ' + parts.join(' > ') : seg) && cur.parentElement) {
          const sibs = Array.from(cur.parentElement.children).filter(s => s.tagName === cur.tagName);
          if (sibs.length > 1) {
            const idx = sibs.indexOf(cur) + 1;
            seg += ':nth-of-type(' + idx + ')';
          }
        }
        parts.unshift(seg);
        const candidate = parts.join(' > ');
        if (unique(candidate)) return { selector: candidate, unique: true };
        cur = cur.parentElement;
        depth += 1;
      }
      const fallback = parts.join(' > ') || node.tagName.toLowerCase();
      return { selector: fallback, unique: unique(fallback) };
    };
    const buildSelector = (node, shadowDepth = 0) => {
      if (!(node instanceof Element)) return { selector: '', unique: false };
      const local = buildLocalSelector(node);
      const scope = node.getRootNode && node.getRootNode();
      if (scope && scope.host && shadowDepth < 8) {
        const host = buildSelector(scope.host, shadowDepth + 1);
        return {
          selector: host.selector ? host.selector + ' >> ' + local.selector : local.selector,
          unique: local.unique && host.unique,
        };
      }
      return local;
    };
    const tag = (el.tagName || '').toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : '';
    const inputRoleMap = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', search: 'searchbox' };
    const roleMap = { a: 'link', button: 'button', img: 'img', textarea: 'textbox', select: 'combobox', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading' };
    const explicitRole = el.getAttribute && el.getAttribute('role');
    const inferredRole = tag === 'input' ? (inputRoleMap[inputType] || 'textbox') : (roleMap[tag] || '');
    const role = clean(explicitRole || inferredRole, 32);
    const autoComplete = String((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase();
    const isSecretAutoComplete = /one-time-code|current-password|new-password|\\bcc-/i.test(autoComplete);
    const isSecretField = inputType === 'password' || inputType === 'hidden' || isSecretAutoComplete;
    const editableSelector = '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
    const isEditableHost = Boolean(
      el.isContentEditable
      || (el.closest && el.closest(editableSelector))
    );
    // 父容器包含可编辑子区时，innerText 会带出子编辑区草稿，整段正文都不采集。
    const containsEditable = Boolean(el.querySelector && el.querySelector(editableSelector));
    const isFormField = tag === 'input' || tag === 'textarea' || tag === 'select' || isEditableHost;
    const root = el.getRootNode && el.getRootNode();
    let kind = 'element';
    if (tag === 'iframe' || tag === 'frame') kind = 'iframe';
    else if (tag === 'canvas') kind = 'canvas';
    else if (root && root.host) kind = 'shadow';
    const rect = el.getBoundingClientRect();
    const ariaLabel = el.getAttribute && el.getAttribute('aria-label');
    const titleAttr = el.getAttribute && el.getAttribute('title');
    const altAttr = el.getAttribute && el.getAttribute('alt');
    const placeholder = el.getAttribute && el.getAttribute('placeholder');
    const rawText = (isFormField || isSecretField || containsEditable) ? '' : (el.innerText || el.textContent || '');
    const name = clean(ariaLabel || altAttr || placeholder || titleAttr || rawText, ${MAX_NAME_LEN});
    const excerpt = (isFormField || isSecretField || containsEditable) ? '' : clean(rawText, ${MAX_EXCERPT_LEN});
    const sel = buildSelector(el);
    return {
      ok: true,
      url: location.href,
      title: document.title || '',
      target: {
        kind,
        tag,
        selector: sel.selector,
        selectorUnique: sel.unique,
        ...(role ? { role } : {}),
        ...(name ? { name } : {}),
        ...(excerpt ? { excerpt } : {}),
        box: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        x: Math.round(px),
        y: Math.round(py),
      },
    };
  })()`
}

function buildAnnotateBoxesExpression(selectors) {
  return `(() => {
    const list = ${JSON.stringify(selectors)};
    return list.map(sel => {
      if (typeof sel !== 'string' || !sel) return null;
      try {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
      } catch {
        return null;
      }
    });
  })()`
}

async function describeAnnotateTarget(send, x, y) {
  if (typeof send !== 'function' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, reason: 'miss' }
  }
  const result = await send('Runtime.evaluate', {
    expression: buildAnnotateProbeExpression(x, y),
    returnByValue: true,
  })
  const value = result?.result?.value
  if (!value || value.ok !== true || !value.target) {
    return { ok: false, reason: typeof value?.reason === 'string' ? value.reason : 'miss' }
  }
  return value
}

async function refreshAnnotateBoxes(send, selectors) {
  if (typeof send !== 'function' || !Array.isArray(selectors) || selectors.length === 0) return []
  const result = await send('Runtime.evaluate', {
    expression: buildAnnotateBoxesExpression(selectors.slice(0, 50)),
    returnByValue: true,
  })
  return Array.isArray(result?.result?.value) ? result.result.value : []
}

module.exports = {
  buildAnnotateProbeExpression,
  buildAnnotateBoxesExpression,
  describeAnnotateTarget,
  refreshAnnotateBoxes,
}
