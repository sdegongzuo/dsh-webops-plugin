import type { PageFileCommand } from './page-files.ts'

// 只传入口文字与可选容器。页面取不到文件路径，监听器只存活于这次同步点击。
const CLICK_PICKER = `((label, root) => {
  if (root !== undefined && (!(root instanceof Element) || !root.isConnected)) return 'region_not_found';
  const scope = root || document.body;
  const stopAt = root ? root.parentElement : document.body;
  const normal = value => value.replace(/\\s+/g, ' ').trim();
  const matches = new Set();
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let text; (text = walker.nextNode());) {
    if (!text.data.trim()) continue;
    for (let el = text.parentElement; el && el !== stopAt; el = el.parentElement) {
      if (normal(el.textContent || '') !== label) {
        if ((el.textContent || '').length > label.length + 128) break;
        continue;
      }
      if (!(el instanceof HTMLElement) || !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) break;
      if (normal(el.innerText) === label) matches.add(el);
      break;
    }
  }
  if (matches.size !== 1) return matches.size ? 'ambiguous_trigger' : 'trigger_not_visible';
  const [el] = matches;
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
  if (!hit || !(el.contains(hit) || (hit.contains(el) && getComputedStyle(el).pointerEvents === 'none'))) return 'trigger_occluded';
  if (hit.closest('a[href],button[type=submit],input[type=submit],input[type=image],[disabled],[aria-disabled=true]') ||
      hit.closest('button')?.type === 'submit' && hit.closest('button').form) return 'unsafe_trigger';
  const inputs = [];
  const capture = e => {
    if (e.target instanceof HTMLInputElement && e.target.type === 'file') inputs.push(e.target);
  };
  const block = e => e.preventDefault();
  window.addEventListener('click', capture, true);
  window.addEventListener('submit', block, true);
  try { hit.click(); }
  finally {
    window.removeEventListener('click', capture, true);
    window.removeEventListener('submit', block, true);
  }
  return inputs.length === 1 && inputs[0].isConnected ? inputs[0] : 'no_unique_file_input';
})`

type Pickup = { objectId: string; backendNodeId: number } | { reason: string }

export async function clickPicker(
  page: PageFileCommand,
  label: string,
  opened: string[],
  signal?: AbortSignal,
  regionObjectId?: string,
): Promise<Pickup> {
  if (!page.onChooser) return { reason: 'chooser_unsupported' }
  const events: unknown[] = []
  const options = signal === undefined ? undefined : { signal }
  const doc = page.mark().document
  const normalized = label.trim().replace(/\s+/g, ' ')
  const off = page.onChooser(event => events.push(event))
  let intercepting = false
  try {
    await page.send('Page.setInterceptFileChooserDialog', { enabled: true }, options)
    intercepting = true
    page.checkWritable?.()
    signal?.throwIfAborted()
    if (page.mark().document !== doc || events.length) return { reason: 'chooser_context_changed' }
    const { result } = regionObjectId === undefined
      ? await page.send<{ result?: { objectId?: string; value?: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate', {
        expression: `${CLICK_PICKER}(${JSON.stringify(normalized)})`,
        userGesture: true, returnByValue: false,
      }, options)
      : await page.send<{ result?: { objectId?: string; value?: unknown }; exceptionDetails?: unknown }>('Runtime.callFunctionOn', {
        objectId: regionObjectId,
        functionDeclaration: `function(label) { return (${CLICK_PICKER})(label, this); }`,
        arguments: [{ value: normalized }],
        userGesture: true, returnByValue: false,
      }, options)
    if (result?.objectId) opened.push(result.objectId)
    const id = (events[0] as { backendNodeId?: unknown } | undefined)?.backendNodeId
    if (!result?.objectId || events.length !== 1 || typeof id !== 'number' || page.mark().document !== doc) {
      const reasons = ['region_not_found', 'ambiguous_trigger', 'trigger_not_visible', 'trigger_occluded', 'unsafe_trigger', 'no_unique_file_input']
      return { reason: typeof result?.value === 'string' && reasons.includes(result.value) ? result.value : 'chooser_unverified' }
    }
    return { objectId: result.objectId, backendNodeId: id }
  } finally {
    off()
    // 即使调用者已取消，也必须恢复本标签的原生文件框；清理异常不掩盖主流程错误。
    if (intercepting) {
      await page.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined)
    }
  }
}
