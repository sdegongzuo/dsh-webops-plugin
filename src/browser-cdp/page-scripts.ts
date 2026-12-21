/** 页面内执行的脚本片段；搬迁时保留字符串、转义及脚本行为。 */

/**
 * 「这个元素该怎么自我介绍」的取名片段（P0-a）。
 *
 * 用法：`${READABLE_NAME_SNIPPET}` 插在某条页面脚本里当立即执行的箭头函数，
 * 入参是要取名的元素，返回 ≤60 字的名字，取不到就返回空串。
 *
 * **为什么是字符串片段而不是函数**：下面两条脚本跑在**不同**的 `Runtime.evaluate`
 * 调用里，彼此没有共享作用域，也就没法共用一个具名函数 —— 只能各内联一份。
 * ⚠️ **改这段等于同时改两处**：两条脚本对同一个物体报出两个不同的名字，
 * 比都报不出来更糟（模型会以为那是两个东西）。
 *
 * **为什么要往上爬祖先链（而不是只读自己）**：真站的浮层常常是「没有 `aria-label`、
 * 也不是 `[role=dialog]`」的定位容器（知乎登录浮层就是 `DIV.Modal-wrapper`，且它命中时
 * `[role=dialog]` 的 `closest` 命中数为 0），而**盖住落点的那一层往往没有自己的文本**
 *（`Modal-backdrop` 就是空的）。只读自己等于把最常见的那种形状丢掉 —— 这正是
 * P0-a 的实测成因（`docs/上下文膨胀-实施方案.md` §5.2）。
 *
 * **为什么有「向上 5 层、且到 `<body>` 为止」的上限**：再往上就在读页面根了，拿回来的是
 * 整页正文的前 60 字 —— 那不是浮层的名字，是一条比空串更误导的噪声。
 */
const READABLE_NAME_SNIPPET = '(el) => {'
  + ' const labeled = el.getAttribute("aria-label") || el.getAttribute("alt") || "";'
  + ' if (labeled.trim().length > 0) return labeled.trim().slice(0, 60);'
  + ' for (let cursor = el, hops = 0;'
  + '      cursor && cursor.nodeType === 1 && cursor !== document.body && hops < 5;'
  + '      cursor = cursor.parentElement, hops++) {'
  + '   const text = String(cursor.textContent || "").replace(/\\s+/g, " ").trim();'
  + '   if (text.length > 0) return text.slice(0, 60);'
  + ' }'
  + ' return "";'
  + ' }'

/**
 * rect 测量脚本（locate / click / smooth 滚动重测共用）：视口坐标盒 + 视口尺寸一次带回。
 * `elementViewportBox` 与 `measureViewportBox` 必须用同一份，否则重测口径漂移。
 */
export const LOCATE_MEASURE_SNIPPET = ' const rect = this.getBoundingClientRect();'
  + ' return { x: rect.x, y: rect.y, width: rect.width, height: rect.height,'
  + ' viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }; }'

/**
 * 落点命中校验：问一句「这个视口坐标上最顶层的元素是谁」。
 *
 * 为什么是 `elementFromPoint` 而不是比 rect：它就是浏览器派发鼠标事件时用的那一套命中测试，
 * 「两个盒子重叠」在 CSS 里根本不等于「挡住」（祖先、`pointer-events: none`、负 z-index
 * 都是重叠但打得中）。用真实命中测试才不会把能点中的目标误报成被遮挡。
 */
export const HIT_TEST_FUNCTION = 'function (point) {'
  + ' const element = this;'
  // P0-a：取名口径与浮层探测同源，改这里要一并改 READABLE_NAME_SNIPPET 的另一处调用点。
  + ' const nameOf = ' + READABLE_NAME_SNIPPET + ';'
  + ' const x = Math.round(point.x);'
  + ' const y = Math.round(point.y);'
  + ' let top = document.elementFromPoint(x, y);'
  // 开放 Shadow：`elementFromPoint` 有时停在宿主上，宿主的 shadowRoot 还能再问一次。
  // 封闭 Shadow 没有 shadowRoot，仍按宿主遮挡拒绝，不把点透进去。
  + ' const root = top && top.shadowRoot;'
  + ' if (root && typeof root.elementFromPoint === "function") {'
  + '   try { const inner = root.elementFromPoint(x, y); if (inner) top = inner; } catch (e) {}'
  + ' }'
  + ' let href = null;'
  + ' try { href = (element.href && String(element.href).length > 0) ? String(element.href) : element.getAttribute("href"); } catch (e) { href = null; }'
  // 命中判定只认「就是它」与「它的子孙」；命中**祖先**算 other —— 那时鼠标事件打不到它身上。
  // 开放影子里的节点不是宿主的 contains 子孙，所以上面先把命中点穿透到影子内部。
  + ' const hit = top === null ? "none" : (top === element || element.contains(top) ? "target" : "other");'
  + ' let node = null;'
  + ' if (hit === "other" && top !== null) {'
  + '   const role = top.getAttribute("role") || String(top.tagName || "").toLowerCase();'
  // 盖住人的那一层常常自己没文本（遮罩就是空的），所以名字要从它或它附近的祖先读。
  + '   const name = nameOf(top);'
  + '   const hint = top.id ? "#" + top.id'
  + '     : (typeof top.className === "string" && top.className.trim().length > 0'
  + '       ? "." + top.className.trim().split(/\\s+/)[0] : "");'
  + '   node = { role: role, name: name, hint: hint };'
  + ' }'
  + ' return { href: typeof href === "string" && href.length > 0 ? href : null, hit: hit, node: node };'
  + ' }'

/**
 * 动作后默认观察（2026-10-18）：把**被操作的元素**换算成它所在的「内容区块」。
 *
 * 为什么需要它：`click{observe:true}` 过去一律重拍全页，而模型要知道的往往只是「我这一下
 * 改变了哪一块」。S15 同壳对照实测：候选条件 4 次全页观察把单请求峰值顶高 9.80%，而两条件
 * 的区域观察次数都是 1 —— 峰值升高完全来自「动作驱动的那几次全页」。所以默认落点是区块，
 * 不是整页；区块不可用时调用方回退全页（判据见 `PageObservation`）。
 *
 * **返回元素而不是 backendNodeId**：页面脚本拿不到 CDP 的节点号，只能把节点本身交回去
 * （`returnByValue: false` → `result.objectId`），再由调用方 `DOM.describeNode` 换号。
 *
 * 选区块的次序（自内向外，命中即停）：
 * 1. 语义地标 / 块级容器：`section`、`article`、`main`、`nav`、`form`、`li`、`tr` …；
 *    单元格不单独成为默认区块：操作与结果常在同一行的不同单元格，应保留整行上下文。
 * 2. 带块级 role 的元素（`listitem`、`row`、`tabpanel`、`dialog` …）—— 大量 SPA 只用 div + role；
 * 3. 都没有就是 `body` / `html`：**返回 null**，绝不把整页当区块（那等于没优化，还会让
 *    调用方误以为「已按区块观察」，从而不再做全页兜底）。
 *
 * 上限 40 层只是防御环状 / 病态 DOM；真实页面到 body 通常不超过 15 层。
 */
export const ENCLOSING_BLOCK_FUNCTION = 'function () {'
  + ' const blockTags = "section,article,main,nav,aside,header,footer,form,fieldset,figure,dialog,li,tr,details";'
  + ' const blockRoles = ["article","region","group","listitem","row","rowgroup","tabpanel","dialog",'
  + '   "main","navigation","complementary","form","search","list","grid","tree","menu"];'
  + ' const asBlock = (el) => {'
  + '   if (!el || el.nodeType !== 1) return null;'
  + '   const tag = String(el.tagName || "").toUpperCase();'
  + '   if (tag === "BODY" || tag === "HTML") return null;'
  + '   const role = String(el.getAttribute("role") || "").toLowerCase();'
  + '   if (blockRoles.indexOf(role) >= 0) return el;'
  + '   try { if (el.matches(blockTags)) return el; } catch (e) { return null; }'
  + '   return null;'
  + ' };'
  + ' let node = this;'
  + ' for (let hops = 0; node && node.nodeType === 1 && hops < 40; node = node.parentElement, hops++) {'
  + '   const enclosingBlock = asBlock(node);'
  + '   if (enclosingBlock !== null) return enclosingBlock;'
  + ' }'
  + ' return null;'
  + ' }'

/**
 * 视口中心浮层探测（B2-d）。
 *
 * 从 `elementFromPoint` 命中的那个元素往上走，找第一个「定位在浮层里」的祖先：
 *
 * - `position: fixed`，或
 * - `position: absolute` **且 `z-index` 不是 auto**
 *
 * 并且它在视口内的可见面积 ≥ 视口的 60%。三条一起才判浮层：单看「定位」会把 SPA 里
 * `position:absolute; inset:0` 的根容器（没有 z-index）算成遮罩，单看面积会把长页面里的
 * 大块正文算成浮层。
 *
 * 命中 `role=dialog` / `aria-modal` / `<dialog>` 时用**它**作为取名对象 —— 那才是模型能认出来的东西。
 * 至于名字本身，两形状共用 {@link READABLE_NAME_SNIPPET}：不再要求「必须是 dialog 才读文本」。
 */
export const OVERLAY_PROBE_EXPRESSION = '(() => {'
  + ' const nameOf = ' + READABLE_NAME_SNIPPET + ';'
  + ' const vw = window.innerWidth, vh = window.innerHeight;'
  + ' if (!vw || !vh) return null;'
  + ' const top = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2));'
  + ' if (!top) return null;'
  + ' const visible = (el) => { const r = el.getBoundingClientRect();'
  + '   const w = Math.min(r.right, vw) - Math.max(r.left, 0);'
  + '   const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);'
  + '   return w > 0 && h > 0 ? w * h : 0; };'
  + ' let node = top;'
  + ' while (node && node.nodeType === 1 && node !== document.body) {'
  + '   const style = getComputedStyle(node);'
  + '   const layered = style.position === "fixed" || (style.position === "absolute" && style.zIndex !== "auto");'
  + '   if (layered && visible(node) >= 0.6 * vw * vh) break;'
  + '   node = node.parentElement;'
  + ' }'
  + ' if (!node || node.nodeType !== 1 || node === document.body || node === document.documentElement) return null;'
  // 项 6（2026-10-07 独立验收）：`/plain` 的正常布局是 `main.fixed{inset:0}` 盖满视口、
  // 页头目录/章节链接在它**下面**（文档序在前、层叠在后）——「fixed + 覆盖 ≥60%」三条件
  // 全中，旧判据把主内容区报成了 OVERLAY。`main` / `[role=main]` 是页面主内容地标，
  // 语义上不是浮层，真遮罩从不长成 main：攀爬落到它就直接豁免。真正的模态对话框若在
  // main 之上，攀爬会先落到对话框那层（elementFromPoint 命中的是它），不走这条豁免。
  + ' const tagName = String(node.tagName || "").toLowerCase();'
  + ' const mainRole = (node.getAttribute("role") || "").toLowerCase();'
  + ' if (tagName === "main" || mainRole === "main") return null;'
  // 项 6（2026-10-07）：「fixed + 覆盖 ≥60%」不等于遮挡 —— Google 的普通 main 就是 fixed
  // 且盖满视口，被误报成 OVERLAY。遮挡的实义是「**别的**可操作控件真的点不到了」：采样
  // 分层元素**之外**的控件，逐个问它中心的命中测试落点 ——
  //   · 没有外部控件（可操作内容全在这层里）→ 正常 fixed main，不报；
  //   · 任一外部控件的中心仍命中自身（或其后代）→ 页面没有被盖死，不报；
  //   · 外部控件存在且全部被盖 → 真遮挡，照旧报（无 role / 无标签 backdrop 照样能报）。
  + ' const outside = [];'
  + ' const all = document.querySelectorAll("button, a, input, select, textarea, [role=\\"button\\"], [role=\\"link\\"]");'
  + ' for (let i = 0; i < all.length && outside.length < 8; i++) {'
  + '   const el = all[i];'
  + '   if (node.contains(el)) continue;'
  + '   const r = el.getBoundingClientRect();'
  + '   if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;'
  + '   outside.push(el);'
  + ' }'
  + ' if (outside.length === 0) return null;'
  + ' for (let i = 0; i < outside.length; i++) {'
  + '   const el = outside[i];'
  + '   const r = el.getBoundingClientRect();'
  + '   const cx = Math.round(Math.min(Math.max((r.left + r.right) / 2, 0), vw - 1));'
  + '   const cy = Math.round(Math.min(Math.max((r.top + r.bottom) / 2, 0), vh - 1));'
  + '   const hit = document.elementFromPoint(cx, cy);'
  + '   if (hit === el || (hit !== null && el.contains(hit))) return null;'
  + ' }'
  + ' const dialog = node.closest(\'[role="dialog"], [aria-modal="true"], dialog\');'
  + ' const target = dialog || node;'
  + ' const role = target.getAttribute("role") || String(target.tagName || "").toLowerCase();'
  + ' const name = nameOf(target);'
  + ' const hint = target.id ? "#" + target.id'
  + '   : (typeof target.className === "string" && target.className.trim().length > 0'
  + '     ? "." + target.className.trim().split(/\\s+/)[0] : "");'
  + ' return { role: role, name: name, hint: hint };'
  + ' })()'

/**
 * 与 {@link OVERLAY_PROBE_EXPRESSION} 同源的浮层容器定位脚本：
 * 命中居中遮罩/模态时返回 DOM 节点本身（`returnByValue: false`），供观察层仅渲染弹窗子树；
 * 若无遮挡或命中的是 `main`/`body`，返回 `null`（不裁剪）。
 */
export const OVERLAY_CONTAINER_EXPRESSION = '(() => {'
  + ' const vw = window.innerWidth, vh = window.innerHeight;'
  + ' if (!vw || !vh) return null;'
  + ' const top = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2));'
  + ' if (!top) return null;'
  + ' const visible = (el) => { const r = el.getBoundingClientRect();'
  + '   const w = Math.min(r.right, vw) - Math.max(r.left, 0);'
  + '   const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);'
  + '   return w > 0 && h > 0 ? w * h : 0; };'
  + ' let node = top;'
  + ' while (node && node.nodeType === 1 && node !== document.body) {'
  + '   const style = getComputedStyle(node);'
  + '   const layered = style.position === "fixed" || (style.position === "absolute" && style.zIndex !== "auto");'
  + '   if (layered && visible(node) >= 0.6 * vw * vh) break;'
  + '   node = node.parentElement;'
  + ' }'
  + ' if (!node || node.nodeType !== 1 || node === document.body || node === document.documentElement) return null;'
  + ' const tagName = String(node.tagName || "").toLowerCase();'
  + ' const mainRole = (node.getAttribute("role") || "").toLowerCase();'
  + ' if (tagName === "main" || mainRole === "main") return null;'
  + ' const dialog = node.closest(\'[role="dialog"], [aria-modal="true"], dialog\');'
  + ' const target = dialog || node;'
  + ' if (!target || target === document.body || target === document.documentElement) return null;'
  + ' const tTag = String(target.tagName || "").toLowerCase();'
  + ' const tRole = (target.getAttribute("role") || "").toLowerCase();'
  + ' if (tTag === "main" || tRole === "main") return null;'
  + ' return target;'
  + ' })()'

/**
 * `webpage_fill` 在页面里执行的填值函数；返回值告诉调用方走了哪条分支。
 *
 * - `'value'`：可写的 `input` / `textarea` —— 原生 setter + `input`/`change`。
 * - `'editable'`：`contenteditable` —— **只聚焦 + 全选**，真正的写入交给调用方随后发的
 *   `Input.insertText`。
 * - `'select'`：`<select>` 按选项的 value 或可见文字选中，不改写 `textContent`（那会拆掉 option）。
 * - `'select-miss'`：没有匹配项，控件保持原样。
 * - `'disabled'` / `'readonly'` / `'maxlength'` / `'noneditable'`：写之前拒绝。
 *   不改值，不派发 `input` / `change`，也不改 `textContent`。
 *   `maxlength` 按 UTF-16 码元（与 Chromium 一致）；超长整段拒绝，不截断。
 *
 * 为什么 `contenteditable` 不能直接写 `textContent`（2026-09-18 修）：Lexical / ProseMirror /
 * Slate 这类富文本框架（AI 问答页输入框的主流实现）监听的是 `beforeinput`，赋值 `textContent`
 * 不会触发它 —— 框架内部状态不更新、发送按钮不亮，模型以为填好了其实没填进去。
 * `Input.insertText` 走浏览器原生输入管线（与真人键入同一条路），会派发 `beforeinput`/`input`，
 * 框架才认。它的语义是「在选区处插入」而不是「设为」，所以必须先把已有内容全选，否则新值会被
 * 拼接到旧内容后面。
 */
export const FILL_FUNCTION = 'function (value, inspect) {'
  + ' const mark = "__dshFill";'
  + ' const element = this;'
  + ' const text = String(value);'
  + ' const tag = String(element.tagName || "").toUpperCase();'
  + ' function ariaDisabled(node) {'
  + '   let current = node;'
  + '   while (current && current.nodeType === 1) {'
  + '     if (current.getAttribute && current.getAttribute("aria-disabled") === "true") return true;'
  + '     current = current.parentElement;'
  + '   }'
  + '   return false;'
  + ' }'
  + ' function barred(node) {'
  + '   if (!node || node.disabled === true || ariaDisabled(node)) return true;'
  + '   try { if (node.matches && node.matches(":disabled")) return true; } catch (error) {}'
  + '   return !!(node.closest && node.closest("fieldset[disabled]"));'
  + ' }'
  + ' const input = (typeof HTMLInputElement === "function" && element instanceof HTMLInputElement) || tag === "INPUT";'
  + ' const area = (typeof HTMLTextAreaElement === "function" && element instanceof HTMLTextAreaElement) || tag === "TEXTAREA";'
  + ' const finish = (status, warning) => inspect === true ? (warning ? { status, targetWarning: warning } : { status }) : status;'
  + ' const inspectTarget = (el) => {'
  + '   if (inspect !== true) return undefined;'
  + '   const notes = [];'
  + '   let rect;'
  + '   try { rect = el.getBoundingClientRect ? el.getBoundingClientRect() : undefined; } catch (error) {}'
  + '   const w = rect && typeof rect.width === "number" ? rect.width : undefined;'
  + '   const h = rect && typeof rect.height === "number" ? rect.height : undefined;'
  + '   const x = rect && typeof rect.left === "number" ? rect.left : undefined;'
  + '   const y = rect && typeof rect.top === "number" ? rect.top : undefined;'
  + '   if (w !== undefined && h !== undefined && (w <= 0 || h <= 0)) notes.push("zero-size (" + Math.round(w) + "x" + Math.round(h) + " px)");'
  + '   const isTiny = w !== undefined && h !== undefined && ((Math.min(w, h) <= 6 && Math.max(w, h) <= 12) || w * h <= 36);'
  + '   if (isTiny) notes.push("tiny box (" + Math.round(w) + "x" + Math.round(h) + " px)");'
  + '   if (typeof getComputedStyle === "function") {'
  + '     let cursor = el;'
  + '     let hops = 0;'
  + '     while (cursor && cursor.nodeType === 1 && hops < 40) {'
  + '       let cs;'
  + '       try { cs = getComputedStyle(cursor); } catch (error) {}'
  + '       if (cs) {'
  + '         if (cs.display === "none") { notes.push(hops === 0 ? "display:none" : "ancestor display:none"); break; }'
  + '         if (cs.visibility === "hidden" || cs.visibility === "collapse") { notes.push(hops === 0 ? "visibility:" + cs.visibility : "ancestor visibility:" + cs.visibility); break; }'
  + '         const op = parseFloat(cs.opacity);'
  + '         if (!isNaN(op) && op <= 0.01) { notes.push(hops === 0 ? "opacity=0" : "ancestor opacity=0"); break; }'
  + '         if (hops === 0 && cs.pointerEvents === "none") notes.push("pointer-events:none");'
  + '         if (cs.clip && /^rect\\(/i.test(cs.clip)) {'
  + '           const m = /^rect\\(\\s*([^,\\s)]+)\\s*,?\\s*([^,\\s)]+)\\s*,?\\s*([^,\\s)]+)\\s*,?\\s*([^,\\s)]+)\\s*\\)$/i.exec(cs.clip);'
  + '           if (m) {'
  + '             const t = parseFloat(m[1]), r = parseFloat(m[2]), b = parseFloat(m[3]), l = parseFloat(m[4]);'
  + '             if (!isNaN(t) && !isNaN(r) && !isNaN(b) && !isNaN(l) && (r - l <= 1 || b - t <= 1)) notes.push("clipped away");'
  + '           }'
  + '         }'
  + '         if (cs.clipPath && /^(inset\\(\\s*(?:[5-9]\\d|100)%|circle\\(\\s*0|ellipse\\(\\s*0)/i.test(cs.clipPath.trim())) notes.push("clip-path collapsed");'
  + '         if ((cs.position === "fixed" || cs.position === "absolute") && x !== undefined && y !== undefined && w !== undefined && h !== undefined && (x + w <= -100 || y + h <= -100)) {'
  + '           notes.push("far offscreen (" + Math.round(x) + "," + Math.round(y) + ")");'
  + '         }'
  + '       }'
  + '       cursor = cursor.parentElement;'
  + '       hops += 1;'
  + '     }'
  + '   }'
  + '   if (isTiny && el.tabIndex !== undefined && el.tabIndex < 0) notes.push("tabindex=" + el.tabIndex);'
  + '   if (isTiny && typeof document !== "undefined") {'
  + '     let container = el.parentElement;'
  + '     let depth = 0;'
  + '     while (container && container !== document.body && container !== document.documentElement && depth < 4) {'
  + '       let others = [];'
  + '       try { others = container.querySelectorAll("[contenteditable]"); } catch (error) {}'
  + '       let found = false;'
  + '       for (let i = 0; i < others.length; i++) {'
  + '         const other = others[i];'
  + '         if (!other || other === el || other.isContentEditable !== true) continue;'
  + '         const or = other.getBoundingClientRect ? other.getBoundingClientRect() : undefined;'
  + '         if (or && or.width * or.height >= 2000 && Math.min(or.width, or.height) >= 24) { found = true; break; }'
  + '       }'
  + '       if (found) { notes.push("adjacent visible contenteditable editor exists in the same container"); break; }'
  + '       container = container.parentElement;'
  + '       depth += 1;'
  + '     }'
  + '   }'
  + '   return notes.length > 0 ? notes.join(", ") : undefined;'
  + ' };'
  + ' if (input || area) {'
  + '   if (barred(element)) return finish("disabled");'
  + '   if (element.readOnly === true) return finish("readonly");'
  + '   if (input) {'
  + '     const type = String(element.type || "text").toLowerCase();'
  + '     const blocked = { button: 1, submit: 1, reset: 1, checkbox: 1, radio: 1, file: 1, image: 1, range: 1, color: 1, hidden: 1 };'
  + '     if (blocked[type] === 1) return finish("noneditable");'
  + '   }'
  + '   const max = element.maxLength;'
  + '   if (typeof max === "number" && max >= 0 && text.length > max) return finish("maxlength");'
  + '   const warning = inspectTarget(element);'
  + '   const prototype = input'
  + '     ? (typeof HTMLInputElement === "function" ? HTMLInputElement.prototype : undefined)'
  + '     : (typeof HTMLTextAreaElement === "function" ? HTMLTextAreaElement.prototype : undefined);'
  + '   const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, "value") : undefined;'
  + '   if (descriptor && descriptor.set) { descriptor.set.call(element, text); } else { element.value = text; }'
  + '   element.dispatchEvent(new Event("input", { bubbles: true }));'
  + '   element.dispatchEvent(new Event("change", { bubbles: true }));'
  + '   return finish("value", warning);'
  + ' }'
  + ' if (tag === "SELECT") {'
  + '   if (barred(element)) return finish("disabled");'
  + '   const wanted = text;'
  + '   const options = element.options || [];'
  + '   let match = null;'
  + '   for (let i = 0; i < options.length; i++) {'
  + '     const option = options[i];'
  + '     const label = String((option && (option.label || option.textContent)) || "").trim();'
  + '     if (option && (option.value === wanted || label === wanted)) { match = option; break; }'
  + '   }'
  + '   if (!match) return finish("select-miss");'
  + '   const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");'
  + '   if (descriptor && descriptor.set) { descriptor.set.call(element, match.value); } else { element.value = match.value; }'
  + '   match.selected = true;'
  + '   element.dispatchEvent(new Event("input", { bubbles: true }));'
  + '   element.dispatchEvent(new Event("change", { bubbles: true }));'
  + '   return finish("select");'
  + ' }'
  + ' if (element.isContentEditable === true) {'
  + '   if (ariaDisabled(element)) return finish("disabled");'
  + '   const warning = inspectTarget(element);'
  + '   element.focus();'
  + '   const selection = window.getSelection();'
  + '   if (selection) {'
  + '     const range = document.createRange();'
  + '     range.selectNodeContents(element);'
  + '     selection.removeAllRanges();'
  + '     selection.addRange(range);'
  + '   }'
  + '   return finish("editable", warning);'
  + ' }'
  + ' return finish("noneditable"); }'

/** 点击前问控件是否被禁用。只认元素自身的 disabled / aria-disabled。 */
export const CONTROL_STATE_FUNCTION = 'function () {'
  + ' const element = this;'
  + ' if (element.disabled === true || element.getAttribute("aria-disabled") === "true") return "disabled";'
  + ' return "ok";'
  + ' }'

/** 只读挑战事实。标记只供宿主认出这份结构，页面不能靠它自称已经阻塞。 */
export const CHALLENGE_PROBE_EXPRESSION = '(() => {'
  + ' const mark = "__dshChallengeProbe";'
  + ' const root = document.documentElement;'
  + ' if (root && window.__dshChallengeWatch !== true) {'
  + '   window.__dshChallengeWatch = true;'
  + '   window.__dshChallengeRecheck = false;'
  + '   try {'
  + '     const watch = new MutationObserver(() => { window.__dshChallengeRecheck = true; });'
  + '     watch.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });'
  + '   } catch (error) {}'
  + ' }'
  + ' function shown(el) {'
  + '   if (!el || !el.isConnected || el.hidden) return false;'
  + '   const style = getComputedStyle(el);'
  + '   if (style.display === "none" || style.visibility === "hidden") return false;'
  + '   const box = el.getBoundingClientRect();'
  + '   return box.width > 0 && box.height > 0;'
  + ' }'
  + ' const iframes = [...document.querySelectorAll("iframe")].slice(0, 20).map(frame => {'
  + '   let opaque = false;'
  + '   try { void frame.contentDocument; } catch (error) { opaque = true; }'
  + '   return { src: String(frame.src || "").slice(0, 200), title: String(frame.title || "").slice(0, 80), visible: shown(frame), opaque };'
  + ' });'
  + ' const nodes = [...document.querySelectorAll("[data-sitekey], .g-recaptcha, .h-captcha, .cf-turnstile, .geetest_holder, [class*=slider-captcha]")].slice(0, 20).map(el => ({'
  + '   id: String(el.id || "").slice(0, 40), className: String(el.className || "").slice(0, 80), visible: shown(el)'
  + ' }));'
  + ' const scripts = [...document.scripts].map(script => String(script.src || "").slice(0, 120)).filter(src => src.length > 0).slice(0, 30);'
  + ' const text = String((document.body && document.body.textContent) || "").replace(/\\s+/g, " ").trim().slice(0, 1500);'
  + ' const inputs = [...document.querySelectorAll("input")].slice(0, 20).map(input => ({'
  + '   name: String(input.name || input.getAttribute("autocomplete") || "").slice(0, 40), visible: shown(input)'
  + ' }));'
  + ' return { mark, iframes, nodes, scripts, text, inputs };'
  + ' })()'
