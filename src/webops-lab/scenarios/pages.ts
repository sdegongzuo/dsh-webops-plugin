import { LAB_SCENARIO_LIST } from './types.ts'

function shell(title: string, style: string, body: string, script = ''): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>
  * { box-sizing: border-box; }
  body { font: 14px/1.5 system-ui, Segoe UI, sans-serif; margin: 16px 24px; color: #162133; background: #f6f8fb; }
  main { max-width: 960px; margin: 0 auto; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  .hint { color: #52617a; margin: 0 0 12px; font-size: 13px; }
  .card { background: #fff; border: 1px solid #d5dfee; border-radius: 8px; padding: 12px 16px; margin: 12px 0; }
  .row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  button { padding: 6px 12px; border: 1px solid #8ea6ce; background: #edf3ff; color: #163a74; border-radius: 6px; cursor: pointer; font: inherit; }
  output { display: inline-block; min-width: 120px; padding: 4px 8px; background: #eef2f7; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 12px; }
  a { color: #1558c0; }
  ${style}
</style></head><body><main>
${body}
</main>${script ? `<script>\n${script}\n</script>` : ''}</body></html>`
}

const REPORT_HELPER = `
function report(scenario, action, data) {
  return fetch('/api/scenarios/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(Object.assign({ scenario, action }, data || {})),
    keepalive: true,
  }).catch(() => {});
}`

export function renderScenariosIndexPage(crossOrigin: string): string {
  const rows = LAB_SCENARIO_LIST.map(item => `
    <tr>
      <td><a href="${item.path}">${item.title}</a></td>
      <td><code>${item.path}</code></td>
      <td>${item.summary}</td>
      <td>${item.source}</td>
    </tr>`).join('')
  return shell(
    'webops-lab 疑难靶场',
    `table { width: 100%; border-collapse: collapse; background: #fff; }
     th, td { border: 1px solid #d5dfee; padding: 8px 10px; text-align: left; vertical-align: top; }
     th { background: #eef3fb; }`,
    `<h1>webops-lab 标准化疑难靶场</h1>
     <p class="hint">基础回归页 <a href="/lab">/lab</a> 保持冻结；跨源副服：<code>${crossOrigin}</code>；状态接口：<code>GET /api/scenarios/state</code>；重置：<code>POST /api/scenarios/reset?case=all</code>。</p>
     <table><thead><tr><th>场景</th><th>路径</th><th>验证点</th><th>来源</th></tr></thead><tbody>${rows}</tbody></table>
     <div class="card row"><button id="reset-all" type="button">重置全部场景状态</button><output id="out">ready</output></div>`,
    `document.getElementById('reset-all').onclick = async () => {
       await fetch('/api/scenarios/reset?case=all', { method: 'POST' });
       document.getElementById('out').textContent = 'reset-ok';
     };`,
  )
}

export function renderVirtualListPage(): string {
  return shell(
    'webops-lab · 虚拟列表复用',
    `#viewport { position: relative; height: 360px; overflow-y: auto; border: 1px solid #9db4dd; background: #fff; border-radius: 6px; }
     #spacer { position: relative; width: 100%; }
     .vrow { position: absolute; left: 0; right: 0; height: 48px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; border-bottom: 1px solid #e7edf5; }
     .vrow .meta { display: flex; gap: 12px; align-items: center; }`,
    `<h1>虚拟列表复用</h1>
     <p class="hint">500 条数据仅复用 12 个固定 DOM 槽位，滚动或替换数据时原地改写文本与 dataset.itemId。</p>
     <div class="card row">
       <button id="jump-120" type="button">跳到第 120 项</button>
       <button id="replace-data" type="button">原地替换批次</button>
       <button id="jump-top" type="button">回到顶部</button>
       <span>批次：<output id="batch">A</output></span>
       <span>回执：<output id="out">idle</output></span>
     </div>
     <div id="viewport" role="list" aria-label="虚拟订单列表"><div id="spacer"></div></div>`,
    `${REPORT_HELPER}
     const TOTAL = 500, ROW_H = 48, SLOTS = 12;
     let batch = 'A';
     const viewport = document.getElementById('viewport');
     const spacer = document.getElementById('spacer');
     spacer.style.height = (TOTAL * ROW_H) + 'px';
     const pool = [];
     for (let s = 0; s < SLOTS; s++) {
       const row = document.createElement('div');
       row.className = 'vrow';
       row.setAttribute('role', 'listitem');
       row.dataset.slot = String(s);
       const meta = document.createElement('div');
       meta.className = 'meta';
       const idEl = document.createElement('strong');
       const titleEl = document.createElement('span');
       meta.append(idEl, titleEl);
       const btn = document.createElement('button');
       btn.type = 'button';
       btn.textContent = '确认';
       btn.onclick = (e) => {
         const itemId = row.dataset.itemId || '';
         document.getElementById('out').textContent = 'confirmed:' + itemId + ':slot-' + s;
         report('virtual-list', 'confirm', { itemId, rowSlot: s, isTrusted: e.isTrusted });
       };
       row.append(meta, btn);
       spacer.appendChild(row);
       pool.push({ row, idEl, titleEl, btn });
     }
     function render() {
       const first = Math.max(0, Math.min(TOTAL - SLOTS, Math.floor(viewport.scrollTop / ROW_H)));
       for (let s = 0; s < SLOTS; s++) {
         const idx = first + s;
         const itemId = batch + '-item-' + String(idx + 1).padStart(4, '0');
         const slot = pool[s];
         slot.row.style.transform = 'translateY(' + (idx * ROW_H) + 'px)';
         slot.row.dataset.itemId = itemId;
         slot.idEl.textContent = itemId;
         slot.titleEl.textContent = '订单行 #' + (idx + 1) + '（槽位 ' + s + '）';
         slot.btn.setAttribute('aria-label', '确认 ' + itemId);
       }
     }
     viewport.addEventListener('scroll', render);
     document.getElementById('jump-120').onclick = () => { viewport.scrollTop = 119 * ROW_H; render(); };
     document.getElementById('jump-top').onclick = () => { viewport.scrollTop = 0; render(); };
     document.getElementById('replace-data').onclick = () => {
       batch = batch === 'A' ? 'B' : 'A';
       document.getElementById('batch').textContent = batch;
       render();
       report('virtual-list', 'replace', { batch });
     };
     render();`,
  )
}

export function renderDetachedPortalPage(): string {
  return shell(
    'webops-lab · Detached Portal',
    `#portal-root-node { position: fixed; right: 24px; top: 96px; width: 280px; background: #fff; border: 1px solid #8ea6ce; border-radius: 10px; box-shadow: 0 12px 30px rgba(0,0,0,.2); padding: 12px; z-index: 2147483647; }
     #portal-root-node .head { display: flex; justify-content: space-between; margin-bottom: 8px; font-weight: 600; }
     #portal-root-node [role=menuitem] { display: block; width: 100%; margin: 6px 0; text-align: left; }`,
    `<h1>Detached Portal 瞬态浮层</h1>
     <p class="hint">浮层挂载到 document.body 末尾（不在触发器子树内），支持 ?ttl=毫秒 自动卸载、同名替换与 isTrusted 校验。</p>
     <div class="card row">
       <button id="portal-open" type="button">打开浮层</button>
       <button id="portal-replace" type="button">替换浮层</button>
       <button id="portal-close" type="button">关闭浮层</button>
       <output id="out">idle</output>
     </div>
     <div id="portal-log" class="card">等待交互…</div>`,
    `${REPORT_HELPER}
     const params = new URLSearchParams(location.search);
     const ttl = Math.max(0, Number(params.get('ttl') || '4000'));
     let portalEl = null, mountId = 0, expireTimer = null, countdownTimer = null;
     function clearTimers() {
       if (expireTimer !== null) { clearTimeout(expireTimer); expireTimer = null; }
       if (countdownTimer !== null) { clearInterval(countdownTimer); countdownTimer = null; }
     }
     function detach(reason) {
       clearTimers();
       if (portalEl && portalEl.isConnected) portalEl.remove();
       portalEl = null;
       if (reason === 'expire') {
         document.getElementById('out').textContent = 'expired:' + mountId;
         document.getElementById('portal-log').textContent = '浮层已到期卸载，请重新打开。';
         report('detached-portal', 'expire', { mountId });
       }
     }
     function mountPortal(isReplace) {
       if (portalEl) detach('replace');
       mountId += 1;
       const currentMount = mountId;
       const el = document.createElement('div');
       el.id = 'portal-root-node';
       el.setAttribute('role', 'menu');
       el.setAttribute('aria-label', '发布通道菜单');
       el.dataset.mountId = String(currentMount);
       const head = document.createElement('div');
       head.className = 'head';
       const title = document.createElement('span');
       title.textContent = '选择发布通道 #' + currentMount;
       const badge = document.createElement('span');
       badge.id = 'portal-ttl';
       badge.textContent = ttl > 0 ? Math.ceil(ttl / 1000) + 's' : '∞';
       head.append(title, badge);
       el.appendChild(head);
       for (const ch of ['alpha', 'stable']) {
         const item = document.createElement('button');
         item.type = 'button';
         item.setAttribute('role', 'menuitem');
         item.textContent = '确认 ' + ch;
         item.onclick = (e) => {
           if (!e.isTrusted) {
             document.getElementById('out').textContent = 'rejected:untrusted';
             report('detached-portal', 'reject', { channel: ch, mountId: currentMount, reason: 'untrusted' });
             return;
           }
           document.getElementById('out').textContent = 'confirmed:' + ch + ':' + currentMount;
           document.getElementById('portal-log').textContent = '已确认 ' + ch + '（挂载 #' + currentMount + '）';
           report('detached-portal', 'confirm', { channel: ch, mountId: currentMount, isTrusted: true });
           detach('confirm');
         };
         el.appendChild(item);
       }
       document.body.appendChild(el);
       portalEl = el;
       document.getElementById('out').textContent = (isReplace ? 'replaced:' : 'opened:') + currentMount;
       report('detached-portal', isReplace ? 'replace' : 'open', { mountId: currentMount });
       if (ttl > 0) {
         const deadline = performance.now() + ttl;
         countdownTimer = setInterval(() => {
           const node = document.getElementById('portal-ttl');
           if (node) node.textContent = Math.max(0, Math.ceil((deadline - performance.now()) / 1000)) + 's';
         }, 100);
         expireTimer = setTimeout(() => detach('expire'), ttl);
       }
     }
     document.getElementById('portal-open').onclick = () => mountPortal(false);
     document.getElementById('portal-replace').onclick = () => mountPortal(true);
     document.getElementById('portal-close').onclick = () => { detach('manual'); document.getElementById('out').textContent = 'closed'; };
     document.addEventListener('pointerdown', (e) => {
       if (!portalEl) return;
       if (portalEl.contains(e.target)) return;
       if (e.target.closest && e.target.closest('#portal-open,#portal-replace,#portal-close')) return;
       detach('outside');
       document.getElementById('out').textContent = 'dismissed-outside';
     }, true);`,
  )
}

export function renderCrossOriginHostPage(crossOrigin: string): string {
  return shell(
    'webops-lab · 跨源 iframe',
    `iframe { width: 480px; height: 180px; border: 2px solid #5c7bb8; border-radius: 6px; background: #fff; }`,
    `<h1>跨源 iframe（OOIF）</h1>
     <p class="hint">父页面与子框不同端口（<code>${crossOrigin}</code>）。支持 <code>?delay=毫秒</code> 延迟挂载与框内滚动/导航。</p>
     <div class="card row">
       <button id="parent-confirm" type="button">确认</button>
       <span>父页回执：<output id="out">idle</output></span>
     </div>
     <div class="card" id="frame-slot"></div>`,
    `${REPORT_HELPER}
     document.getElementById('parent-confirm').onclick = (e) => {
       document.getElementById('out').textContent = 'parent-confirmed';
       report('cross-origin-iframe', 'parent-click', { isTrusted: e.isTrusted });
     };
     const params = new URLSearchParams(location.search);
     const delay = Math.max(0, Number(params.get('delay') || '0'));
     const scroll = params.get('scroll') === '1' ? '?scroll=1' : '';
     function mountFrame() {
       const iframe = document.createElement('iframe');
       iframe.id = 'ooif-frame';
       iframe.title = '跨源确认框';
       iframe.src = ${JSON.stringify(crossOrigin)} + '/frame' + scroll;
       document.getElementById('frame-slot').appendChild(iframe);
     }
     if (delay > 0) setTimeout(mountFrame, delay);
     else mountFrame();`,
  )
}

export function renderCrossOriginFramePage(pageName: 'frame' | 'next', withScroll: boolean): string {
  if (pageName === 'next') {
    return shell(
      '跨源子框 · 第二页',
      `body { margin: 12px; background: #eef7f2; }`,
      `<h2>跨源子框已导航</h2>
       <div class="row">
         <button id="frame-next-confirm" type="button">确认新页</button>
         <output id="frame-out">next-ready</output>
       </div>`,
      `document.getElementById('frame-next-confirm').onclick = async (e) => {
         await fetch('/api/frame-click', {
           method: 'POST',
           headers: { 'content-type': 'application/json' },
           body: JSON.stringify({ label: '确认新页', page: 'next', isTrusted: e.isTrusted }),
         });
         document.getElementById('frame-out').textContent = 'next-confirmed';
       };`,
    )
  }
  const spacer = withScroll ? '<div style="height:420px"></div>' : ''
  return shell(
    '跨源子框',
    `body { margin: 12px; background: #fff9ef; }`,
    `<h2>跨源子框内容</h2>${spacer}
     <div class="row">
       <button id="frame-confirm" type="button">确认</button>
       <a id="frame-nav" href="/frame/next">跳转子框下一页</a>
       <output id="frame-out">frame-ready</output>
     </div>`,
    `document.getElementById('frame-confirm').onclick = async (e) => {
       await fetch('/api/frame-click', {
         method: 'POST',
         headers: { 'content-type': 'application/json' },
         body: JSON.stringify({ label: '确认', page: 'frame', isTrusted: e.isTrusted }),
       });
       document.getElementById('frame-out').textContent = e.isTrusted ? 'frame-confirmed' : 'frame-untrusted';
     };`,
  )
}

export function renderShadowDomPage(): string {
  return shell(
    'webops-lab · Shadow DOM',
    `.host-box { border: 1px dashed #8ea6ce; border-radius: 6px; padding: 10px; margin: 8px 0; background: #fbfdff; }`,
    `<h1>Shadow DOM 综合靶场</h1>
     <p class="hint">覆盖 Light DOM 同名按钮碰撞、open、nested-open、closed 三层影子根与宿主原地重建。</p>
     <div class="card row">
       <button id="light-submit" type="button">提交</button>
       <button id="rebuild-shadow" type="button">重建影子宿主</button>
       <output id="out">idle</output>
     </div>
     <div id="open-host" class="host-box"></div>
     <div id="nested-host" class="host-box"></div>
     <div id="closed-host" class="host-box"></div>`,
    `${REPORT_HELPER}
     function setOut(text) { document.getElementById('out').textContent = text; }
     document.getElementById('light-submit').onclick = (e) => {
       setOut('clicked:light');
       report('shadow-dom', 'click', { source: 'light', label: '提交', isTrusted: e.isTrusted });
     };
     function mountOpen() {
       const old = document.getElementById('open-host');
       const host = old.cloneNode(false);
       old.replaceWith(host);
       const root = host.attachShadow({ mode: 'open' });
       const input = document.createElement('input');
       input.type = 'text';
       input.setAttribute('aria-label', '影子输入');
       input.oninput = () => {
         setOut('input:' + input.value);
         report('shadow-dom', 'input', { source: 'open-shadow', value: input.value });
       };
       const btn = document.createElement('button');
       btn.type = 'button';
       btn.textContent = '提交';
       btn.onclick = (e) => {
         setOut('clicked:open-shadow');
         report('shadow-dom', 'click', { source: 'open-shadow', label: '提交', isTrusted: e.isTrusted });
       };
       const label = document.createElement('span');
       label.textContent = 'Open Shadow：';
       root.append(label, input, document.createTextNode(' '), btn);
     }
     function mountNested() {
       const host = document.getElementById('nested-host');
       const outer = host.attachShadow({ mode: 'open' });
       const innerHost = document.createElement('div');
       const inner = innerHost.attachShadow({ mode: 'open' });
       const btn = document.createElement('button');
       btn.type = 'button';
       btn.textContent = '深层影子按钮';
       btn.onclick = (e) => {
         setOut('clicked:nested-open');
         report('shadow-dom', 'click', { source: 'nested-open', label: '深层影子按钮', isTrusted: e.isTrusted });
       };
       inner.append(document.createTextNode('Nested Shadow：'), btn);
       outer.append(innerHost);
     }
     function mountClosed() {
       const host = document.getElementById('closed-host');
       const closed = host.attachShadow({ mode: 'closed' });
       const btn = document.createElement('button');
       btn.type = 'button';
       btn.textContent = '封闭影子按钮';
       btn.onclick = (e) => {
         setOut('clicked:closed-shadow');
         report('shadow-dom', 'click', { source: 'closed-shadow', label: '封闭影子按钮', isTrusted: e.isTrusted });
       };
       closed.append(document.createTextNode('Closed Shadow：'), btn);
     }
     document.getElementById('rebuild-shadow').onclick = () => {
       mountOpen();
       setOut('rebuilt');
       report('shadow-dom', 'rebuild', {});
     };
     mountOpen();
     mountNested();
     mountClosed();`,
  )
}

export function renderNetworkFaultsPage(): string {
  return shell(
    'webops-lab · 慢网与断连',
    `button { min-width: 140px; }`,
    `<h1>慢网 / 断连 / 抖动重试</h1>
     <p class="hint">直接触发各类真实网络异常（TCP 半截断流、零字节 RST、503 抖动恢复、分块流、大响应与幂等去重）。</p>
     <div class="card row">
       <button id="btn-slow" type="button">慢响应 1200ms</button>
       <button id="btn-drop" type="button">半截断流</button>
       <button id="btn-reset" type="button">RST 断连</button>
       <button id="btn-flaky" type="button">抖动接口 (前2次503)</button>
       <button id="btn-chunked" type="button">分块流式</button>
       <button id="btn-large" type="button">大响应体 256KB</button>
       <button id="btn-idem" type="button">幂等提交</button>
     </div>
     <div class="card"><output id="out">idle</output></div>`,
    `const out = document.getElementById('out');
     async function run(label, fn) {
       out.textContent = label + ':pending';
       try { out.textContent = label + ':' + await fn(); }
       catch (e) { out.textContent = label + ':error:' + (e && e.message || String(e)); }
     }
     document.getElementById('btn-slow').onclick = () => run('slow', async () => {
       const r = await fetch('/api/net/slow?ms=1200'); return (await r.json()).ms + 'ms';
     });
     document.getElementById('btn-drop').onclick = () => run('drop', async () => {
       const r = await fetch('/api/net/drop'); return await r.text();
     });
     document.getElementById('btn-reset').onclick = () => run('reset', async () => {
       const r = await fetch('/api/net/reset'); return await r.text();
     });
     document.getElementById('btn-flaky').onclick = () => run('flaky', async () => {
       const r = await fetch('/api/net/flaky?key=ui&fail=2'); return r.status + ':' + (await r.text());
     });
     document.getElementById('btn-chunked').onclick = () => run('chunked', async () => {
       const r = await fetch('/api/net/chunked?chunks=4&interval=80'); return await r.text();
     });
     document.getElementById('btn-large').onclick = () => run('large', async () => {
       const r = await fetch('/api/net/large?bytes=262144'); return 'len=' + (await r.text()).length;
     });
     document.getElementById('btn-idem').onclick = () => run('idem', async () => {
       const r = await fetch('/api/net/idempotent', { method: 'POST', headers: { 'idempotency-key': 'ui-order-1' } });
       const j = await r.json(); return 'hits=' + j.hits + ',dup=' + j.duplicate;
     });`,
  )
}
