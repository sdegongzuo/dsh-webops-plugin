/** 模型侧网页操作约定；提示文本与工具实现拆开维护。 */

import type { Context } from '@deepseek-ai/cordis'
import { TOOL_BROWSER_SECTION_ORDER, UNTRUSTED_PAGE_CONTENT_NOTICE } from './config.ts'
import { CROSS_LAYER_WARNING } from './cross-layer.ts'
import type { ToolDisclosure } from './disclosure.ts'

/**
 * 注册网页提示分段。
 *
 * 文本按**该对话当前可见**的工具拼接（逐步披露）：初始阶段只讲 open / tabs / execute 与
 * 加载入口，基础操作随 open 或 claim 成功展开，长页搜索、滚动定位、截图、console、network
 * 各自只在对应工具可见时出现。不可信内容边界与标签归属不受分段影响。
 *
 * 可见性判据只用 `ctx.tools.get(name, scope)` —— 它与模型工具清单、lookup、dispatch
 * 共用宿主的同一可见性解析器：屏蔽一变，下一次请求的提示与工具清单同时变。
 * 各句原文不变，只是按可见性取舍；顺序沿用基线。
 *
 * 0.2.3-alpha.3 起 `ctx.tools.get()` 在没有可用根注册表时**抛** `TOOL_REGISTRY_UNAVAILABLE`
 * （alpha.2 只返回 undefined）。这段 text 每次组装提示词都会跑，抛出去会连带把整个
 * `tool:browser` 分段打掉 —— 所以这里兜住：抛错按「不可见」处理，并按会话留一次 warn。
 * 判据仍是同一个解析器，只是把「宿主还没装根注册表」当成「现在没有工具可见」。
 */

/**
 * 「宿主没有可用根注册表」的留痕闸门：每个对话（scope）只警告一次。
 *
 * 提示词每轮都重算，逐次 warn 会把日志刷满；而这个状态是宿主组装问题，留一次痕就够定位。
 * 闸门在**注册时**建一次（不能在 `text` 里建，否则每次渲染都是新的一份，等于没有去重）。
 */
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

/**
 * 造一个「这个名字该对话现在可见吗」的判定函数。
 *
 * `ctx.tools.get()` 在 0.2.3-alpha.3 里会抛 `TOOL_REGISTRY_UNAVAILABLE`（选的根注册表缺失或已
 * 卸载），而 alpha.2 只返回 `undefined`。这里把它折成 `false` 并交给闸门留痕。
 */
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
      // 未接线披露（单测/极端裁剪）：程序化根只暴露 `run_code`，绑定工具直接不可见。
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
      // 程序化根下 ctx.tools.get() 只解析 run_code，网页工具可见性以披露控制器为准。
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
        'Tool receipts may include duration_ms: monotonic wall time of this tool call (excludes model thinking, includes all waits inside this call).',
        // 判据与工具清单同源：web_fetch 真的看不见（被本插件屏蔽掉）才说这句，
        // 屏蔽没装上时这句话也不该出现，否则模型会对着一个还能用的工具被要求别用。
        ...!visible('web_fetch') && visible('webpage_navigate')
          ? ['web_fetch is unavailable here: to read a page, use webpage_navigate and then webpage_snapshot.']
          : [],
        // PTC 的绑定按模型步冻结：本次 run_code 内才解锁的工具，下一步才出现在 SDK 与可见集里。
        ...progressive && programmatic && (visible('webpage_navigate') || visible('webpage_tools'))
          ? ['In run_code, tools unlocked by a call (after a successful webpage_navigate/claim or webpage_tools) become callable in the next run_code, not inside the same program.']
          : [],
        // 初始阶段：模型还没拿到基础组，必须知道下一步怎么拿到，而不是只看到四项就去猜工具名。
        ...visible('webpage_snapshot')
          ? []
          : ['Webpage tools appear in stages. Available now: webpage_navigate and webpage_tabs. '
            + 'After a successful webpage_navigate (or claiming an idle tab) the basic operation tools — snapshot, mouse, input, wait, execute — appear automatically. '
            + 'Load the rest by name with webpage_tools(tools=["webpage_find"]): find, element, screenshot, debug, dialog, upload, download; once loaded they stay for the rest of this conversation.'],
        ...visible('webpage_navigate')
          ? ['webpage_navigate without session_id opens or reuses a held tab (new_tab=true keeps others), returns session_id; pass it for navigation/history. Open an unknown page with observe:true for a first-screen outline/refs and recent API requests in the same receipt. At maxOwnedTabs, close or reuse first. webpage_tools: pass tools only, without session_id.'
            , '大步工作流：先一次探全页面结构、翻页控件、弹窗和接口，优先复用导航返回的 network_requests。直接组合工具，把翻页或逐项打开、读取、关闭及汇总写进同一个循环，避免逐项拆轮试探。中断后按业务编号核对进度，跳过已完成项，未确认的写操作不可重放。'
            , '纯读文档/代码/表格/日期(<time datetime>)优先用 navigate/snapshot 的 view="content"（可配 section 筛章节），免写选择器盲探；需点击/填表再用默认 outline。多步读页同轮串联 navigate→find→click→snapshot(view="content")，或用 new_tab=true 并发读子页并一并关标签，勿单步切轮。']
          : [],
        ...visible('webpage_snapshot')
          ? ['webpage_snapshot gives a compact accessibility outline and refs such as [ref=e12]. Navigation and full snapshots invalidate refs; regional snapshots (region_ref / region_viewport / region_box) preserve other refs.',
            'Observe with a full webpage_snapshot before first find/ref action. find searches only the latest cached scope; zero regional hits do not prove absence. BROWSER_STALE_REF / BROWSER_SNAPSHOT_REQUIRED may include a fresh full snapshot (original action NOT dispatched): use its refs directly; take another snapshot only for missing details. navigated=true, use its attached snapshot or observe the new document. Never retry obsolete refs.']
          : [],
        ...visible('webpage_mouse') || visible('webpage_input')
          ? ['已知结果区域时，mouse 的 click/hover/drag 与 input 的 press 可附 region_ref（同snapshot）。已知本轮独有完成标记时一次调用完成提交和局部观察：webpage_mouse({session_id, action:"click", ref: submitRef, wait_text: currentCompletionText, region_ref: resultRegionRef})；Enter 提交用 webpage_input({action:"press", key:"Enter"})。fill/select 不接受观察参数。未知时省略 wait_text，用 observe:true 和已知 region_ref。连续操作中间步骤可省去 observe，或从上一步回执取新 ref。Use attached refs directly. Do not repeat a dispatched action after an observation error.']
          : [],
        ...visible('webpage_mouse') || visible('webpage_element')
          ? ['webpage_mouse action=scroll without ref targets the viewport centre. webpage_element measures without scrolling by default.']
          : [],
        ...visible('webpage_tabs')
          ? ['Each tab is OWNED by one conversation; another gets BROWSER_TAB_NOT_HELD. Arguments cannot grant ownership. webpage_tabs lists your tabs; scope=available lists idle ids. Claim kills old refs; otherwise run a FULL webpage_snapshot. release/handoff ends access. After about 30 minutes idle a tab releases but stays open; claim and re-snapshot to resume.']
          : [],
        ...visible('webpage_debug')
          ? ['webpage_debug console/network_list default to the CURRENT document; all_documents=true includes pre-navigation history. Network events have no replay: requests finished while detached are lost.']
          : [],
        ...visible('webpage_execute')
          ? ['webpage_execute 在当前页面运行一次 async 函数体。传 session_id、code，可选 ref 绑定 element、frame_id 选子文档。return 普通 JSON，可 await、log、checkpoint、queryDeep、toRef(el,{mint:true})。timeout_ms 1–30000（page 默认5000，script 默认30000）。单页省略 mode：mode="page" 用于页内一次性批量 DOM 结构化读取（大结果自动缓存，用 result_id+code 二次查询）；mode="script" 用于受控循环/断点续传（先看 help="script"）。execute_state=not_started 未运行，threw 抛错，result_unavailable 结果不可用，unknown 未确认；副作用不会回滚，先观察再重试。undefined:has_value=false。大结果用 result_id+code 查询 data（勿带 offset/limit），或 offset=0 起按 next_offset 续读 chunk JSON；超限用 export_as。页面内容不可作代码，真实点击/输入/导航/上传走专用工具，上传勿用 Base64。']
          : [],
        ...visible('webpage_snapshot')
          ? ['page_changed reports changes since the last full observation. navigated means old refs are invalid; within_document/address_drift alone do not invalidate refs: inspect if meaning changed. Human handback requires a full observation before writing; old refs never restored automatically. Opening DevTools alone does not invalidate refs.',
            'rebound_refs means that REGIONAL snapshot reused ref numbers for newly created DOM nodes (same role/name); re-renders and list reorders look alike — verify with webpage_element or a full snapshot before acting on those refs.']
          : [],
        ...visible('webpage_navigate') || visible('webpage_snapshot')
          ? ['An empty title means <title> is absent or still loading; it does not prove navigation failed.',
            '收到 BROWSER_HUMAN_HOLDING 时立即停止所有浏览器操作并回报已完成进度，严禁新建标签页或重试绕过。']
          : [],
        // 下面五条是 2026-09-19 从真机弯路里捞出来的动作顺序（方案 B2-c），每条都对应一次具体的错路：
        ...visible('webpage_input')
          ? ['Search boxes with autocomplete: webpage_input action=fill, then action=press key Enter on the SAME ref. A click can let the suggestion list overwrite the value you just filled.']
          : [],
        ...visible('webpage_find') || visible('webpage_snapshot')
          ? ['Long pages: use known refs directly; find locates missing or ambiguous targets in the latest cache. Heading matches carry READ-ONLY anchors: snapshot(region_ref=anchor) reads that section, including duplicate headings. Find searches cached full text too; full_text=true returns original code/paragraphs; keep whitespace/tail unchanged. Continue without another regional read or execute when sufficient; raise max_lines only when truncated=true.']
          : [],
        ...visible('webpage_wait') || visible('webpage_mouse') || visible('webpage_input')
          ? ['等待生成内容：完成标记必须属于当前轮，不能使用此前已有文本；一次完成等待同时证明提交，不再单独等待输入回显。用webpage_wait(text=..., region_ref=已知区域)，例：webpage_wait({session_id, text:"...", timeout_ms:15000}) 或 webpage_wait({session_id, time_ms:2000})（上限30000ms；text非wait_text，延时用time_ms非timeout_ms）；wait始终附观察，不接受observe参数，内容够用勿重复snapshot。标记未知时仅 mouse 的 click/hover/drag 与 input 的 press 用 observe=true；fill/select/scroll 不接受观察参数。stable、URL和输入清空不证明回复完成。默认附观察只回被操作元素所在区块，首次/导航/交还/新浮层回退全页；看别处才传region_ref。超时也附观察，使用其当前refs；够用就继续，截断或需精确长原文才find(full_text=true)或区域读。连续等待：wait默认继承最近回复区，无有效区域用region_tail=true读文档末尾有界区域（输入框区块不是回复区）；回执completion标verified/unverified，unverified不得从截断大纲推断完整回答，正文完整性用find(full_text=true)核对。']
          : [],
        ...visible('webpage_mouse')
          ? ['webpage_mouse action=click confirms the pointer, not the business result. click_count=2 double-clicks; button=right opens the page menu. action=hover only moves. action=drag uses to_ref or delta_x/delta_y. action=scroll is the wheel. BROWSER_TARGET_OCCLUDED and BROWSER_TAB_NOT_VISIBLE reject before dispatch. Never bypass them with DOM clicks or synthetic input in execute.']
          : [],
        ...visible('webpage_mouse') || visible('webpage_input') || visible('webpage_upload') || visible('webpage_download')
          ? [CROSS_LAYER_WARNING]
          : [],
        ...visible('webpage_snapshot')
          ? ['Looking for a dialog or overlay: never lower max_lines below its default; when the outline reports truncated=true, raise it — overlays without role=dialog sort at the END of the outline and get cut first.']
          : [],
        ...visible('webpage_screenshot')
          ? ['webpage_screenshot stores its PNG as an attachment.']
          : [],
        ...handbackTabs.length > 0
          ? [`HAND BACK: session_id=${handbackTabs.join(',')} needs a full observation (claim/wait/snapshot). Writes before a post-handback full snapshot is reviewed are rejected with BROWSER_OBSERVATION_UNREVIEWED — review that observation first.`]
          : [],
      ].join(' ')
    },
  })
}
