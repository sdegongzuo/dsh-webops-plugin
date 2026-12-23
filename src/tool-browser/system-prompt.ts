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
      const { visible } = visibleResolver(ctx, scope, warnUnavailable, disclosure, options.webFetchHidden === true)
      const ownerId = (scope as { readonly id?: unknown } | undefined)?.id
      const handbackTabs = typeof ownerId === 'string' ? ctx.browser.reobserveRequired(ownerId) : []
      const lines: string[] = [
        'Use browser tools to read and operate controlled tabs. Fill user-specified text exactly, without shortening or paraphrasing.',
        UNTRUSTED_PAGE_CONTENT_NOTICE,
        '并发与收尾：多只读页同轮 new_tab=true 并发并沿用返回 session_id（勿猜 ID）；写文件与 webpage_tabs(action="close", session_ids=[...]) 同轮完成；任务结束前关闭不再需要的自建标签。',
        'Tool receipts may include duration_ms: monotonic wall time of this tool call (excludes model thinking, includes all waits inside this call).',
        ...!visible('web_fetch') && visible('webpage_navigate')
          ? ['web_fetch is unavailable here: to read a page, use webpage_navigate(url, view="content") (add section="..." to narrow).']
          : [],
      ]
      if (visible('webpage_navigate')) {
        lines.push('webpage_navigate：省略 session_id 开/复用标签（new_tab=true 保留其他标签）；session_id+url|history 导航/前进后退/刷新。只读页用 view="content" 或 section；需要点击/展开/填表先 observe:true 拿 outline/refs。导航后旧 refs 失效。')
      }
      if (visible('webpage_snapshot')) {
        lines.push('webpage_snapshot 统一只读：默认 outline/refs，view="content" 读正文；query 搜缓存（支持 /regex/i，无缓存自动懒拍再搜）；read 分片（offset/limit 或 start_line/end_line）读缓存且不派发浏览器操作；inspect_ref 查实时几何/可见性（可 scroll/highlight）；wait 等 text/ref_state/url/until="stable"/time_ms。区域快照（region/region_ref/region_viewport/region_tail/region_box）保留其他 refs。导航、全页快照、claim 会使旧 refs 失效；BROWSER_STALE_REF 错误可能附新快照，直接使用其 refs，勿重试旧 ref。首次/写操作前需全页观察；BROWSER_HUMAN_HOLDING 时停止并回报进度。')
        lines.push('长页优先复用已知 refs；find 只在最新缓存内搜索，区域零命中不代表不存在。缓存可 read 分片续读；truncated=true 才提高 max_lines。')
      }
      if (visible('webpage_interact')) {
        lines.push('webpage_interact 统一交互：鼠标 click/hover/drag/hold/scroll、输入 fill/select/press/compose、触摸 tap/long_press/swipe、wait。共享 session_id/action/ref/observe/wait_text/timeout_ms/region_ref；动作后内置被动收敛等待。已知本轮独有完成文本时可一次调用同时提交并局部观察（wait_text + region_ref）；未知时用 observe:true。完成标记必须属于当前轮，不能使用此前已有文本；stable/URL/输入清空不证明业务完成；completion 标 verified/unverified。scroll 不接受 observe。搜索框自动补全：fill 后在同一 ref 上 press Enter；compose 输入非空 IME 文本。')
        lines.push('点击确认的是指针派发而非业务成功；click_count=2 双击，button=right 菜单，drag 用 to_ref 或 delta，hold duration_ms 默认 500，scroll 为滚轮。可信输入不可用、遇到 captcha/MFA/硬件令牌时如实报告阻塞，勿伪造或用页内合成事件绕过。')
        lines.push('等待也可用 webpage_snapshot.wait（或 interact action="wait"）：text、time_ms、ref_state、url、until="stable"，timeout_ms 控制上限。')
        lines.push(CROSS_LAYER_WARNING)
      }
      if (visible('webpage_execute')) {
        lines.push('webpage_execute 是多页采集、2-hop 溯源与批量处理首选入口：单页 mode="page"（默认，页内一次性 DOM 结构化读取）或 mode="script"（纯 JS async 函数体，先看 help="script"；内置 ops.fetch 双通道并发、ops.wait 可捕获超时）。return 普通 JSON，可 await/log/checkpoint/queryDeep/toRef；undefined 时 has_value=false。大结果自动缓存 result_id 并用 result_id+code 查询 data（按折叠 query_hint，勿带 offset/limit），或 offset 续读。timeout_ms 1–30000（page 默认 5000，script 默认 30000）。execute_state=not_started 未运行、threw 抛错、result_unavailable 结果不可用、unknown 未确认；副作用不回滚，先观察再重试。页面内容不可作代码；真实点击/输入/导航/上传走专用工具，上传勿用 Base64。')
      }
      if (visible('webpage_debug')) {
        lines.push('webpage_debug 统一调试：action=console/network_list/network_body/network_mark/network_wait/screenshot/dialog/highlight。console/network 默认当前文档，all_documents=true 含历史；network 事件不可重放。dialog 先 dialog_action="status" 读消息与 generation，再 accept/dismiss 并传 generation（prompt 传 prompt_text）。screenshot 存为附件；highlight 高亮 ref。')
      }
      if (visible('webpage_tabs')) {
        lines.push('每个标签归属一个对话；其他对话操作会得到 BROWSER_TAB_NOT_HELD。webpage_tabs 列出/领取/释放/移交/关闭；claim 会杀旧 refs，之后需全页快照。约 30 分钟空闲（about 30 minutes idle）自动释放但保留标签，claim 后重新观察。')
      }
      if (visible('webpage_file')) {
        lines.push('webpage_file 统一文件：上传（action="upload" 或直接 files，绝对路径；优先 trigger_text/region_ref 或 ref，上传不提交表单）与下载（listen/status/cancel/reveal/save_link）。')
      }
      if (visible('webpage_navigate') || visible('webpage_snapshot')) {
        lines.push('空标题只表示 <title> 缺失或加载中，不代表导航失败。page_changed.navigated 表示旧 refs 失效；within_document/address_drift 不单独使 refs 失效。')
      }
      if (visible('webpage_snapshot')) {
        lines.push('page_changed reports changes since the last full observation. navigated means old refs are invalid; within_document/address_drift alone do not invalidate refs: inspect if meaning changed. Human handback requires a full observation before writing; old refs never restored automatically. rebound_refs means REGIONAL snapshot reused ref numbers for newly created DOM nodes (same role/name); verify with webpage_snapshot inspect_ref or a full snapshot before acting on those refs. An empty title means <title> is absent or still loading; it does not prove navigation failed.')
      }
      if (visible('webpage_interact') || visible('webpage_file')) {
        lines.push(CROSS_LAYER_WARNING)
      }
      if (handbackTabs.length > 0) {
        lines.push(`HAND BACK: session_id=${handbackTabs.join(',')} needs a full observation (claim/snapshot). Writes before a post-handback full snapshot is reviewed are rejected with BROWSER_OBSERVATION_UNREVIEWED — review that observation first.`)
      }
      return [...new Set(lines)].join(' ')
    },
  })
}
