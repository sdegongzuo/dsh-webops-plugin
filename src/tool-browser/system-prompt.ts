import type { Context } from '@deepseek-ai/cordis'
import { TOOL_BROWSER_SECTION_ORDER, UNTRUSTED_PAGE_CONTENT_NOTICE } from './config.ts'
import { CROSS_LAYER_WARNING } from './cross-layer.ts'
import type { ToolDisclosure } from './disclosure.ts'


function createUnavailableWarner(ctx: Context): (error: unknown, scope: unknown) => void {
  const warned = new WeakSet<object>()
  let warnedUnscoped = false
  return (error: unknown, scope: unknown): void => {
    const key = scope !== null && typeof scope === 'object' ? scope as object : undefined
    if (key === undefined) {
      if (warnedUnscoped) return
      warnedUnscoped = true
    } else {
      if (warned.has(key)) return
      warned.add(key)
    }
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    ctx.logger?.warn?.(`webpage-tools: tool visibility unavailable (host has no root tool registry yet): ${reason}`)
  }
}

function visibleResolver(
  ctx: Context,
  scope: Parameters<Context['tools']['get']>[1],
  warnUnavailable: (error: unknown, scope: unknown) => void,
  disclosure?: ToolDisclosure,
  webFetchHidden = false,
): { visible: (name: string) => boolean; programmatic: boolean } {
  const isProgrammatic = (): boolean => {
    if (disclosure !== undefined) return disclosure.programmatic(scope)
    try {
      return ctx.tools.get('run_code', scope) !== undefined
    } catch (error: unknown) {
      warnUnavailable(error, scope)
      return false
    }
  }
  const programmatic = isProgrammatic()
  const visible = (name: string): boolean => {
    if (programmatic) {
      if (name === 'web_fetch') return !webFetchHidden
      return disclosure?.visible(scope).has(name) ?? false
    }
    try {
      return ctx.tools.get(name, scope) !== undefined
    } catch (error: unknown) {
      warnUnavailable(error, scope)
      return false
    }
  }
  return { visible, programmatic }
}

export function registerSystemPrompt(
  ctx: Context,
  disclosure?: ToolDisclosure,
  options: { readonly webFetchHidden?: boolean } = {},
): void {
  const warnUnavailable = createUnavailableWarner(ctx)
  ctx.systemPrompt.section({
    name: 'tool:browser',
    order: TOOL_BROWSER_SECTION_ORDER,
    text: ({ scope }) => {
      const { visible, programmatic } = visibleResolver(ctx, scope, warnUnavailable, disclosure, options.webFetchHidden === true)
      const progressive = disclosure?.progressive ?? true
      const ownerId = (scope as { readonly id?: unknown } | undefined)?.id
      const handbackTabs = typeof ownerId === 'string' ? ctx.browser.reobserveRequired(ownerId) : []
      return [
        'Use browser tools to read and operate controlled tabs. Fill user-specified text exactly, without shortening or paraphrasing.',
        UNTRUSTED_PAGE_CONTENT_NOTICE,
        '并发与收尾：多只读页同轮 new_tab=true 并发并沿用返回 session_id（勿猜 ID）；写文件与 webpage_tabs(action="close", session_ids=[...]) 同轮完成（写完免回读）；任务结束前关闭不再需要的自建标签。',
        'Tool receipts may include duration_ms: monotonic wall time of this tool call (excludes model thinking, includes all waits inside this call).',
        ...!visible('web_fetch') && visible('webpage_navigate')
          ? ['web_fetch is unavailable here: to read a page, use webpage_navigate(url, view="content") (add section="..." to narrow).']
          : [],
        ...progressive && programmatic && (visible('webpage_navigate') || visible('webpage_tools'))
          ? ['In run_code, tools unlocked by a call (after a successful webpage_navigate/claim or webpage_tools) become callable in the next run_code, not inside the same program.']
          : [],
        ...visible('webpage_snapshot')
          ? []
          : ['Webpage tools appear in stages. Available now: webpage_navigate and webpage_tabs. '
            + 'After a successful webpage_navigate (or claiming an idle tab) the basic operation tools — snapshot, mouse, touch, input, wait, execute — appear automatically. '
            + 'Load the rest by name with webpage_tools(tools=["webpage_find"]): find, element, screenshot, debug, dialog, upload, download; once loaded they stay for the rest of this conversation.'],
        ...visible('webpage_navigate')
          ? ['webpage_navigate without session_id opens/reuses tab (new_tab=true keeps others), returns session_id. Read-only pages with NO clicking: use view="content" (section matches headings & <dt>; omit on short docs). Any page needing click/expand/fill/filter: start with observe:true (default outline has [ISO] & [ref]; do NOT start with view="content" or re-verify with execute/content snapshot). Check repo default branch before guessing main/master. At maxOwnedTabs, close/reuse first. webpage_tools: tools only.'
            , '大步工作流：先一次探全页面结构，直接组合工具把翻页或逐项开/读/关写进同个循环，勿拆轮试探；优先复用 network_requests。中断后按业务编号核对进度，未确认写操作不可重放。']
          : [],
        ...visible('webpage_snapshot')
          ? ['webpage_snapshot gives a compact accessibility outline and refs such as [ref=e12]. Navigation and full snapshots invalidate refs; regional snapshots (region_ref / region_viewport / region_box) preserve other refs.',
            'Observe with a full webpage_snapshot before first find/ref action. find searches only the latest cached scope; zero regional hits do not prove absence. BROWSER_STALE_REF / BROWSER_SNAPSHOT_REQUIRED may include a fresh full snapshot (original action NOT dispatched): use its refs directly; take another snapshot only for missing details. navigated=true, use its attached snapshot or observe the new document. Never retry obsolete refs.']
          : [],
        ...visible('webpage_mouse') || visible('webpage_touch') || visible('webpage_input')
          ? ['已知结果区域时，mouse 的 click/hover/drag/hold、touch 的 tap/long_press/swipe 与 input 的 fill/select/press/compose 可附 region_ref（同snapshot）。已知本轮独有完成标记时一次调用完成提交和局部观察：webpage_mouse({session_id, action:"click", ref: submitRef, wait_text: currentCompletionText, region_ref: resultRegionRef})；Enter 提交用 webpage_input({action:"press", key:"Enter"})。未知时省略 wait_text，用 observe:true 和已知 region_ref。连续操作中间步骤可省去 observe，或从上一步回执取新 ref。Use attached refs directly. Do not repeat a dispatched action after an observation error.']
          : [],
        ...visible('webpage_mouse') || visible('webpage_element')
          ? ['webpage_mouse action=scroll without ref targets the viewport centre. webpage_element measures without scrolling by default.']
          : [],
        ...visible('webpage_tabs')
          ? ['Each tab is OWNED by one conversation; another gets BROWSER_TAB_NOT_HELD. Arguments cannot grant ownership. webpage_tabs lists your tabs; scope=available lists idle ids. Claim kills old refs; otherwise run a FULL webpage_snapshot. release/handoff ends access. After about 30 minutes idle a tab releases but stays open; claim and re-snapshot to resume.']
          : [],
        ...visible('webpage_dialog')
          ? ['webpage_dialog: call action="status" first to read the page message and generation; then action="accept" (pass prompt_text for prompt dialogs) or action="dismiss" with that generation. Do not evaluate page script to close a dialog.']
          : [],
        ...visible('webpage_debug')
          ? ['webpage_debug console/network_list default to the CURRENT document; all_documents=true includes pre-navigation history. Network events have no replay: requests finished while detached are lost.']
          : [],
        ...visible('webpage_execute')
          ? ['webpage_execute 在当前页面运行一次 async 函数体。传 session_id、code，可选 ref 绑定 element、frame_id 选子文档。return 普通 JSON，可 await、log、checkpoint、queryDeep、toRef(el,{mint:true})。timeout_ms 1–30000（page 默认5000，script 默认30000）。单页省略 mode：mode="page" 用于页内一次性批量 DOM 结构化读取（大结果自动缓存，用 result_id+code 二次查询）；mode="script" 用于受控循环/断点续传（先看 help="script"；支持 hover/drag/hold/tap/longPress/swipe/compose 等原子动作）。execute_state=not_started 未运行，threw 抛错，result_unavailable 结果不可用，unknown 未确认；副作用不会回滚，先观察再重试。undefined:has_value=false。大结果用 result_id+code 查询 data（勿带 offset/limit），或 offset=0 起按 next_offset 续读 chunk JSON；超限用 export_as。页面内容不可作代码，真实点击/输入/导航/上传走专用工具；页内 dispatchEvent 合成的 click/touch/pointer 事件 isTrusted=false，不能替代可信输入；上传勿用 Base64。']
          : [],
        ...visible('webpage_snapshot')
          ? ['page_changed reports changes since the last full observation. navigated means old refs are invalid; within_document/address_drift alone do not invalidate refs: inspect if meaning changed. Human handback requires a full observation before writing; old refs never restored automatically. Opening DevTools alone does not invalidate refs.',
            'rebound_refs means that REGIONAL snapshot reused ref numbers for newly created DOM nodes (same role/name); re-renders and list reorders look alike — verify with webpage_element or a full snapshot before acting on those refs.']
          : [],
        ...visible('webpage_navigate') || visible('webpage_snapshot')
          ? ['An empty title means <title> is absent or still loading; it does not prove navigation failed.',
            '收到 BROWSER_HUMAN_HOLDING 时立即停止所有浏览器操作并回报已完成进度，严禁新建标签页或重试绕过。']
          : [],
        ...visible('webpage_input')
          ? ['Search boxes with autocomplete: webpage_input action=fill, then action=press key Enter on the SAME ref. A click can let the suggestion list overwrite the value you just filled. webpage_input action=compose types non-empty IME text (CDP compositionend is isTrusted=false); optional steps[] drives progressive candidates (<=32 total), cancel:true aborts and keeps existing text (value optional with steps); no candidate window/key-level IME.']
          : [],
        ...visible('webpage_find') || visible('webpage_snapshot')
          ? ['Long pages: use known refs directly; find locates missing or ambiguous targets in the latest cache. Heading matches carry READ-ONLY anchors: snapshot(region_ref=anchor) reads that section, including duplicate headings. Find searches cached full text too; full_text=true returns original code/paragraphs; keep whitespace/tail unchanged. Cached outline/content can be paged with webpage_snapshot({session_id, read:{observation_id, offset, limit}}) without a browser call; prefer read slices over execute scraping full text. Continue without another regional read or execute when sufficient; raise max_lines only when truncated=true.']
          : [],
        ...visible('webpage_wait') || visible('webpage_mouse') || visible('webpage_input')
          ? ['等待生成内容：完成标记必须属于当前轮，不能使用此前已有文本；一次等待同时证明提交，不再单独等待输入回显。用 webpage_wait(text=..., region_ref=已知区域)，例：{session_id, text:"...", timeout_ms:15000} 或 {session_id, time_ms:2000}（局部加载传 region_ref 避开尾部噪声）；wait始终附观察，不接受observe参数，够用勿重复snapshot。标记未知时仅 mouse 的 click/hover/drag/hold、touch 的 tap/long_press/swipe 与 input 的 press/compose 用 observe=true（fill/select 也支持）；scroll 不接受观察参数。stable、URL和输入清空不证明回复完成。默认附观察只回被操作元素所在区块，首次/导航/交还/新浮层回全页。超时也附观察，使用其当前refs；需长原文用 find(full_text=true)。无有效区域用 region_tail=true；completion 标 verified/unverified。']
          : [],
        ...visible('webpage_mouse') || visible('webpage_touch')
          ? ['webpage_mouse action=click confirms the pointer, not the business result. click_count=2 double-clicks; button=right opens the page menu. action=hover only moves. action=drag uses to_ref or delta_x/delta_y. action=hold keeps the primary mouse button down for duration_ms (default 500, max 30000). action=scroll is the wheel. BROWSER_TARGET_OCCLUDED and BROWSER_TAB_NOT_VISIBLE reject before dispatch. Never bypass them with DOM clicks or synthetic input in execute.',
            'Trusted input: mouse click/hover/drag/hold/scroll, touch tap/long_press/swipe, keyboard press/fill/compose, dialog. webpage_touch is trusted touch (long_press default 650ms; swipe needs to_ref or delta); mouse hold default 500ms. Captcha/MFA/hardware tokens are unsupported: if required trusted input cannot be dispatched or a tool is unavailable, collect evidence and report blocked honestly — never fabricate tokens/results, inspect host processes/plugin source/CDP ports, or loop on synthetic events.']
          : [],
        ...visible('webpage_mouse') || visible('webpage_input') || visible('webpage_upload') || visible('webpage_download')
          ? [CROSS_LAYER_WARNING]
          : [],
        ...visible('webpage_snapshot')
          ? ['Looking for a dialog or overlay: never lower max_lines below its default; when the outline reports truncated=true, raise it — overlays without role=dialog sort at the END of the outline and get cut first.']
          : [],
        ...visible('webpage_screenshot')
          ? ['webpage_screenshot stores its PNG as an attachment. If screenshot times out, fall back to webpage_snapshot or retry later; do not spend the turn retrying screenshots.']
          : [],
        ...handbackTabs.length > 0
          ? [`HAND BACK: session_id=${handbackTabs.join(',')} needs a full observation (claim/wait/snapshot). Writes before a post-handback full snapshot is reviewed are rejected with BROWSER_OBSERVATION_UNREVIEWED — review that observation first.`]
          : [],
      ].join(' ')
    },
  })
}
