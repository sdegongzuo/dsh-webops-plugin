import type { PageFileCommand } from './page-files.ts'

const CLICK_ELEMENT_BODY = `
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
  const isFileOverlay = hit instanceof HTMLInputElement && hit.type === 'file';
  // 微信等上传按钮常把透明 input[type="file"] 作为直接兄弟覆盖在文字链接上方，命中的是该输入本身而非遮挡层。
  const overlayMatches = isFileOverlay && (el.contains(hit) || hit.contains(el) || (el.parentElement !== null && hit.parentElement === el.parentElement));
  if (!hit || !(overlayMatches || el.contains(hit) || (hit.contains(el) && getComputedStyle(el).pointerEvents === 'none'))) return 'trigger_occluded';
  const anchor = hit.closest('a[href]');
  const isRealLink = anchor !== null && !/^(?:\\s*javascript:|\\s*#|\\s*$)/i.test(anchor.getAttribute('href') || '');
  if (isRealLink || hit.closest('button[type=submit],input[type=submit],input[type=image],[disabled],[aria-disabled=true]') ||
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
  return inputs.length === 1 && inputs[0].isConnected ? inputs[0] : 'no_unique_file_input';`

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
  const [el] = matches;${CLICK_ELEMENT_BODY}
})`

const CLICK_PICKER_ELEMENT = `function () {
  if (!(this instanceof Element) || !this.isConnected) return 'trigger_not_visible';
  if (this instanceof HTMLElement && typeof this.checkVisibility === 'function' && !this.checkVisibility({opacityProperty:true,visibilityProperty:true})) {
    return 'trigger_not_visible';
  }
  const el = this;${CLICK_ELEMENT_BODY}
}`

type Pickup = { objectId: string; backendNodeId: number } | { reason: string }

const PICKER_REASONS = ['region_not_found', 'ambiguous_trigger', 'trigger_not_visible', 'trigger_occluded', 'unsafe_trigger', 'no_unique_file_input']

async function interceptAndPick(
  page: PageFileCommand,
  opened: string[],
  run: (options: { signal: AbortSignal } | undefined) => Promise<{ result?: { objectId?: string; value?: unknown }; exceptionDetails?: unknown }>,
  signal?: AbortSignal,
): Promise<Pickup> {
  if (!page.onChooser) return { reason: 'chooser_unsupported' }
  const events: unknown[] = []
  const options = signal === undefined ? undefined : { signal }
  const doc = page.mark().document
  const off = page.onChooser(event => events.push(event))
  let intercepting = false
  try {
    await page.send('Page.setInterceptFileChooserDialog', { enabled: true }, options)
    intercepting = true
    page.checkWritable?.()
    signal?.throwIfAborted()
    if (page.mark().document !== doc || events.length) return { reason: 'chooser_context_changed' }
    const { result } = await run(options)
    if (result?.objectId) opened.push(result.objectId)
    const id = (events[0] as { backendNodeId?: unknown } | undefined)?.backendNodeId
    if (!result?.objectId || events.length !== 1 || typeof id !== 'number' || page.mark().document !== doc) {
      return { reason: typeof result?.value === 'string' && PICKER_REASONS.includes(result.value) ? result.value : 'chooser_unverified' }
    }
    return { objectId: result.objectId, backendNodeId: id }
  } finally {
    off()
    if (intercepting) {
      await page.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined)
    }
  }
}

export async function clickPicker(
  page: PageFileCommand,
  label: string,
  opened: string[],
  signal?: AbortSignal,
  regionObjectId?: string,
): Promise<Pickup> {
  const normalized = label.trim().replace(/\s+/g, ' ')
  return interceptAndPick(page, opened, options => regionObjectId === undefined
    ? page.send('Runtime.evaluate', {
      expression: `${CLICK_PICKER}(${JSON.stringify(normalized)})`,
      userGesture: true, returnByValue: false,
    }, options)
    : page.send('Runtime.callFunctionOn', {
      objectId: regionObjectId,
      functionDeclaration: `function(label) { return (${CLICK_PICKER})(label, this); }`,
      arguments: [{ value: normalized }],
      userGesture: true, returnByValue: false,
    }, options), signal)
}

export async function clickPickerByObjectId(
  page: PageFileCommand,
  objectId: string,
  opened: string[],
  signal?: AbortSignal,
): Promise<Pickup> {
  return interceptAndPick(page, opened, options => page.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: CLICK_PICKER_ELEMENT,
    userGesture: true, returnByValue: false,
  }, options), signal)
}
