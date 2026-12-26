import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { BrowserError } from '../browser/index.ts'
import { MAX_COMPOSE_STEPS, planComposition } from '../browser/compose.ts'
import { MAX_P2_LIMIT, MAX_WAIT_TIME_MS } from '../browser-cdp/provider-config.ts'
import { MAX_SNAPSHOT_LINES, MAX_TAIL_LINES } from '../browser-cdp/snapshot.ts'
import { MAX_FIND_LIMIT, MAX_SNAPSHOT_READ_CHARS } from './snapshot-cache.ts'
import { EXECUTE_RESULT_PAGE_MAX_CHARS, EXECUTE_RESULT_PAGE_MIN_CHARS, EXECUTE_RESULT_MAX_CHARS } from '../browser/execute-limits.ts'
import { SNAPSHOT_WAIT_FIELDS } from './wait-fields.ts'
import { isCssSelectorLikeWaitRef, WAIT_REF_SELECTOR_ERROR_MESSAGE } from '../browser/wait-ref.ts'

const BOOLEAN_TEXT: ReadonlyMap<string, boolean> = new Map([['true', true], ['false', false]])

export function normalizeToolArguments(schema: Record<string, unknown>, args: unknown): unknown {
  const properties = schema['properties']
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args
  if (properties === null || typeof properties !== 'object') return args
  const record = args as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  for (const [key, property] of Object.entries(properties as Record<string, unknown>)) {
    const value = record[key]
    if (typeof value !== 'string') continue
    if ((property as Record<string, unknown> | null)?.['type'] !== 'boolean') continue
    const coerced = BOOLEAN_TEXT.get(value.trim().toLowerCase())
    if (coerced === undefined) continue
    copy ??= { ...record }
    copy[key] = coerced
  }
  return copy ?? args
}

export function validateToolArguments(toolName: string, schema: Record<string, unknown>, args: unknown): void {
  const properties = schema['properties']
  if (args !== null && typeof args === 'object' && !Array.isArray(args)
    && properties !== null && typeof properties === 'object') {
    const allowed = Object.keys(properties)
    const unknown = Object.keys(args).filter(key => !Object.hasOwn(properties, key))
    if (unknown.length > 0) {
      throwInvalidParams(toolName, `未知字段 ${unknown.map(key => `"${key}"`).join(', ')}；允许字段：${allowed.join(', ') || '(无)'}。${unknownFieldHint(toolName, unknown)}`)
    }
  }
  const violations = validateJsonSchemaValue(schema as never, args, '')
  if (violations.length > 0) {
    let detail = violations.join('; ')
    if (toolName === 'webpage_snapshot' && args !== null && typeof args === 'object' && !Array.isArray(args)) {
      const record = args as Record<string, unknown>
      const wait = record['wait']
      if (wait !== null && typeof wait === 'object' && !Array.isArray(wait)) {
        const w = wait as Record<string, unknown>
        if ('observe' in w) detail += ' webpage_snapshot.wait 始终自动附观察且没有 observe 字段；直接删除 observe 重试即可（等动作后页面安静用 click/press/select 的 observe=true）。'
        if ('wait_ms' in w || 'duration_ms' in w) detail += ' 固定延时字段是 time_ms（不是 wait_ms）；文本等待用 text。示例：{"session_id":"t1","text":"完成","time_ms":2000}。'
        if ('wait_text' in w) detail += ' 等待文本字段是 text（不是 wait_text）。示例：{"session_id":"t1","text":"完成","time_ms":2000}。'
        const waitUnknown = Object.keys(w).filter(key => !(SNAPSHOT_WAIT_FIELDS as readonly string[]).includes(key))
        if (waitUnknown.length > 0) detail += ` 允许字段：${SNAPSHOT_WAIT_FIELDS.join(', ')}。`
      }
      if (wait === undefined) {
        if (['text', 'pattern', 'keyword', 'search'].some(key => key in record)) detail += ' 字段名是 query（不是 text）；例：{"session_id":"t1","query":"Load more"}。'
        if (['observation_id', 'line', 'offset'].some(key => key in record)) detail += ' 续读字段放在 read:{observation_id,offset,limit} 或 read:{observation_id,start_line,end_line} 中。'
      }
    }
    throwInvalidParams(toolName, detail)
  }
  const errors = semanticParameterErrors(toolName, args as Record<string, unknown>)
  if (errors.length > 0) throwInvalidParams(toolName, errors.join('; '))
}

function throwInvalidParams(toolName: string, detail: string): never {
  const message = detail.replace(/。+$/u, '')
  throw new BrowserError(
    `${toolName === 'webpage_execute' ? 'execute_state=not_started. ' : ''}${toolName} 参数无效：${message}。请按工具参数 schema 修正输入；未派发任何浏览器操作。`,
    'BROWSER_INVALID_PARAMS',
    { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
  )
}

function unknownFieldHint(toolName: string, unknown: readonly string[]): string {
  const has = (...names: string[]): boolean => names.some(name => unknown.includes(name))
  const hints: string[] = []
  switch (toolName) {
    case 'webpage_navigate':
      if (has('wait_ms', 'timeout_ms', 'wait_text', 'text')) {
        hints.push('webpage_navigate 不接受等待字段；页面加载会自动等待，需等动态内容请用 webpage_snapshot({session_id, wait:{time_ms|text}})；首屏观察用 observe:true。')
      }
      hints.push('示例：{"session_id":"t1","url":"https://example.com/","observe":true} 或 {"url":"https://example.com/"}。')
      break
    case 'webpage_find':
      if (has('text', 'pattern', 'keyword', 'search')) {
        hints.push('字段名是 query（不是 text）；例：{"session_id":"t1","query":"Load more"}。')
      }
      if (has('observation_id', 'line', 'offset')) {
        hints.push('续读字段放在 read:{observation_id,offset,limit} 或 read:{observation_id,start_line,end_line} 中。')
      }
      hints.push('示例：{"session_id":"t1","query":"Load more"}。')
      break
    case 'webpage_snapshot':
      if (has('content')) hints.push('正文用 view:"content" 或 section:"<标题>"，不是 content 字段。')
      if (has('offset', 'limit')) hints.push('分片续读用 read:{observation_id,offset,limit}，不直接传 offset/limit。')
      if (has('text', 'pattern', 'keyword', 'search')) hints.push('字段名是 query（不是 text）；例：{"session_id":"t1","query":"Load more"}。')
      if (has('observation_id', 'line')) hints.push('续读字段放在 read:{observation_id,offset,limit} 或 read:{observation_id,start_line,end_line} 中。')
      hints.push('示例：{"session_id":"t1"} 或 {"session_id":"t1","view":"content","section":"Comments"}。')
      break
    case 'webpage_wait':
      if (has('observe')) {
        hints.push('webpage_snapshot.wait 始终自动附观察且没有 observe 字段；直接删除 observe 重试即可（等动作后页面安静用 click/press/select 的 observe=true）。')
      } else if (has('wait_ms')) {
        hints.push('固定延时字段是 time_ms（不是 wait_ms）；文本等待用 text。')
      }
      hints.push('示例：{"session_id":"t1","text":"完成","timeout_ms":15000} 或 {"session_id":"t1","time_ms":2000}。')
      break
    case 'webpage_execute':
      if (has('observe', 'wait_text')) {
        hints.push('webpage_execute 不接受 observe/wait_text；执行后按回执观察，或再调用 webpage_snapshot。')
      }
      hints.push('示例：{"session_id":"t1","code":"return { title: document.title };","timeout_ms":5000}；传 ref 时函数体可用 element 形参。')
      break
  }
  return hints.join(' ')
}

function semanticParameterErrors(toolName: string, args: Record<string, unknown>): string[] {
  const errors: string[] = []
  const nonEmpty = (...fields: string[]): void => {
    for (const field of fields) {
      const value = args[field]
      if (typeof value === 'string' && value.trim().length === 0) errors.push(`${field} 必须是非空字符串`)
    }
  }
  const range = (field: string, min: number, max: number): void => {
    const value = args[field]
    if (typeof value === 'number' && (!Number.isInteger(value) || value < min || value > max)) {
      errors.push(`${field} 必须是 ${min} 到 ${max} 之间的整数`)
    }
  }
  const httpUrl = (field: string): void => {
    const value = args[field]
    if (typeof value !== 'string' || value.length === 0) return
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme')
    } catch {
      errors.push(`${field} 必须是绝对 http(s) URL`)
    }
  }
  const onlyOne = (fields: string[]): void => {
    const present = fields.filter(field => args[field] !== undefined)
    if (present.length > 1) errors.push(`字段 ${present.join(', ')} 互斥；只能提供其中一个`)
  }
  const onlyWith = (field: string, parent: string, expected: unknown): void => {
    if (args[field] !== undefined && args[parent] !== expected) {
      errors.push(`${field} 仅在 ${parent}=${String(expected)} 时允许`)
    }
  }

  switch (toolName) {
    case 'webpage_navigate':
      nonEmpty('session_id', 'url', 'section')
      httpUrl('url')
      onlyOne(['url', 'history'])
      if (args.view === 'outline' && args.section !== undefined) {
        errors.push('section 仅用于 view="content"，不能与 view="outline" 同用')
      }
      if (args.observe === false && (args.view === 'content' || args.section !== undefined)) {
        errors.push('view="content" 或 section 需要首屏观察，不能与 observe=false 同用')
      }
      if (args.session_id === undefined) {
        if (args.history !== undefined) errors.push('history 必须提供 session_id')
      } else {
        if (args.new_tab !== undefined) errors.push('new_tab 仅在省略 session_id 时允许')
        if (args.url === undefined && args.history === undefined) {
          errors.push('提供 session_id 时必须提供 url 或 history 之一')
        }
      }
      break
    case 'webpage_snapshot': {
      nonEmpty('session_id', 'section', 'region')
      if (args.full === true && (args.view === 'content' || args.read !== undefined || args.query !== undefined || args.region !== undefined || args.section !== undefined)) {
        errors.push('full=true 仅用于全量大纲快照，不能与 view=content、read、query、region 或 section 同用；读正文用 view="content"（不加 full，截断后用 read 续读），读全量大纲用 full:true（不加 view/read/query）')
      }
      if (args.read !== undefined && args.read !== null && typeof args.read === 'object') {
        const conflicts = ['region', 'section']
          .filter(field => args[field] !== undefined)
        if (conflicts.length > 0) {
          errors.push(`read 续读不能与 ${conflicts.join(', ')} 同用；只需 session_id 和 read:{observation_id,offset,limit}`)
        }
        const read = args.read as Record<string, unknown>
        if (read['observation_id'] !== undefined
          && (typeof read['observation_id'] !== 'number' || !Number.isSafeInteger(read['observation_id']) || read['observation_id'] < 1)) {
          errors.push('read.observation_id 必须是大于 0 的整数')
        }
        if (read['offset'] !== undefined
          && (typeof read['offset'] !== 'number' || !Number.isSafeInteger(read['offset']) || read['offset'] < 0)) {
          errors.push('read.offset 必须是非负整数')
        }
        if (read['limit'] !== undefined
          && (typeof read['limit'] !== 'number' || !Number.isSafeInteger(read['limit']) || read['limit'] < 1)) {
          errors.push(`read.limit 必须是大于等于 1 的整数（单次最多返回 ${MAX_SNAPSHOT_READ_CHARS} 字符，超出部分自动忽略）`)
        }
        for (const field of ['start_line', 'end_line']) {
          if (read[field] !== undefined
            && (typeof read[field] !== 'number' || !Number.isSafeInteger(read[field]) || read[field] < 1)) {
            errors.push(`read.${field} 必须是大于 0 的整数`)
          }
        }
        if (read['line'] !== undefined
          && (typeof read['line'] !== 'number' || !Number.isSafeInteger(read['line']) || read['line'] < 0)) {
          errors.push('read.line 必须是非负整数')
        }
        if (read['start_line'] !== undefined && read['end_line'] !== undefined
          && typeof read['start_line'] === 'number' && typeof read['end_line'] === 'number'
          && read['start_line'] > read['end_line']) {
          errors.push('read.start_line 不能大于 read.end_line')
        }
        if ((read['start_line'] !== undefined || read['end_line'] !== undefined)
          && (read['offset'] !== undefined || read['limit'] !== undefined)) {
          errors.push('read 按行跳读（start_line/end_line）不能与 offset/limit 同用')
        }
      }
      if (args.view === 'outline' && args.section !== undefined) {
        errors.push('section 仅用于 view="content"，不能与 view="outline" 同用')
      }
      if (args.wait !== null && typeof args.wait === 'object' && !Array.isArray(args.wait)) {
        const waitRef = (args.wait as Record<string, unknown>)['ref']
        if (typeof waitRef === 'string' && isCssSelectorLikeWaitRef(waitRef)) {
          errors.push(WAIT_REF_SELECTOR_ERROR_MESSAGE)
        }
      }
      if ((args.view === 'content' || args.section !== undefined) && args.region !== undefined) {
        errors.push('view="content" / section 不能与 region 同用；请用 section="<标题>" 分节读取，或 read:{observation_id,offset,limit} 续读缓存')
      }
      if (args.region !== undefined && args.region !== null && typeof args.region === 'object') {
        const box = args.region as Record<string, unknown>
        for (const field of ['x', 'y', 'width', 'height']) {
          const value = box[field]
          if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`region.${field} 必须是有限数值`)
        }
        for (const field of ['width', 'height']) {
          const value = box[field]
          if (typeof value === 'number' && value <= 0) errors.push(`region.${field} 必须大于 0`)
        }
      }
      break
    }
    case 'webpage_screenshot':
      nonEmpty('session_id', 'ref')
      if (args.ref !== undefined && args.full_page === true) errors.push('ref 与 full_page=true 互斥')
      if (args.marks === true && (args.ref !== undefined || args.full_page === true)) errors.push('marks 与 ref、full_page 互斥')
      break
    case 'webpage_element':
      nonEmpty('session_id', 'ref')
      break
    case 'webpage_mouse':
      errors.push(...mouseParameterErrors(args, nonEmpty, range))
      break
    case 'webpage_touch':
      errors.push(...touchParameterErrors(args, nonEmpty, range))
      break
    case 'webpage_input':
      errors.push(...inputParameterErrors(args, nonEmpty, range))
      break
    case 'webpage_wait': {
      nonEmpty('session_id', 'text', 'ref', 'url', 'region_ref', 'frame_id')
      if (args.frame_id !== undefined && args.text === undefined) {
        errors.push('frame_id 仅能与 text 同用')
      }
      if (args.region_tail === true && args.region_ref !== undefined) {
        errors.push('region_tail 与 region_ref 互斥；只能提供一种区域')
      }
      const conditions = ['time_ms', 'text', 'ref', 'url', 'until'].filter(field => args[field] !== undefined)
      if (conditions.length !== 1) {
        errors.push(
          conditions.length === 0 && args.timeout_ms !== undefined
            ? 'time_ms、text、ref、url、until 必须且只能提供一个（固定延时请用 time_ms，不要单独传 timeout_ms）'
            : 'time_ms、text、ref、url、until 必须且只能提供一个',
        )
      }
      range('time_ms', 1, MAX_WAIT_TIME_MS)
      range('timeout_ms', 1, MAX_WAIT_TIME_MS)
      if (args.ref_state !== undefined && args.ref === undefined) errors.push('ref_state 必须与 ref 一起提供')
      if (typeof args.ref === 'string' && isCssSelectorLikeWaitRef(args.ref)) {
        errors.push(WAIT_REF_SELECTOR_ERROR_MESSAGE)
      }
      break
    }
    case 'webpage_tabs':
      nonEmpty('session_id', 'handoff_code')
      if (args.session_ids !== undefined) {
        if (args.action !== 'close') errors.push('session_ids 仅用于 action=close')
        if (args.session_id !== undefined) errors.push('session_id 与 session_ids 不能同时提供')
        if (!Array.isArray(args.session_ids) || args.session_ids.length === 0 || args.session_ids.some(id => typeof id !== 'string' || id.trim().length === 0)) {
          errors.push('session_ids 必须是非空字符串数组')
        }
      }
      if (args.action === 'list' && args.session_id !== undefined) errors.push('action=list 时省略 session_id')
      if (args.action !== 'list' && args.action !== 'records' && args.session_id === undefined && !(args.action === 'close' && args.session_ids !== undefined)) {
        errors.push(`action=${String(args.action)} 必须提供 session_id`)
      }
      onlyWith('scope', 'action', 'list')
      onlyWith('handoff_code', 'action', 'claim')
      break
    case 'webpage_debug': {
      nonEmpty('session_id', 'request_id')
      range('limit', 1, MAX_P2_LIMIT)
      const action = args.action
      if (action === 'console') {
        for (const field of ['request_id', 'url', 'method', 'timeout_ms', 'action_ref']) {
          if (args[field] !== undefined) errors.push(`${field} 不能与 action=console 同用`)
        }
      } else {
        for (const field of ['level', 'text']) {
          if (args[field] !== undefined) errors.push(`${field} 仅在 action=console 时允许`)
        }
      }
      if (action === 'network_body' && args.request_id === undefined) errors.push('action=network_body 必须提供非空 request_id')
      if (action === 'network_body' && (args.limit !== undefined || args.url !== undefined || args.all_documents !== undefined || args.method !== undefined || args.timeout_ms !== undefined || args.action_ref !== undefined)) {
        errors.push('action=network_body 仅接受 request_id，不接受 limit、url 或 all_documents')
      }
      if (action === 'network_list' && (args.method !== undefined || args.timeout_ms !== undefined || args.action_ref !== undefined)) {
        errors.push('method、timeout_ms、action_ref 仅用于 action=network_wait')
      }
      if (action === 'network_mark' && (args.request_id !== undefined || args.limit !== undefined || args.url !== undefined || args.all_documents !== undefined || args.method !== undefined || args.timeout_ms !== undefined || args.action_ref !== undefined)) {
        errors.push('action=network_mark 只接受 session_id')
      }
      if (action === 'network_wait' && (args.request_id !== undefined || args.limit !== undefined || args.all_documents !== undefined)) {
        errors.push('action=network_wait 不接受 request_id、limit 或 all_documents')
      }
      if (action === 'network_wait') range('timeout_ms', 1, MAX_WAIT_TIME_MS)
      break
    }
    case 'webpage_execute':
      if (args.help !== undefined) break
      // AC-10：纯 mode="script"（非 result_id 续查）可省略 session_id，由脚本内 fetch/saveArtifact/state 自行运行。
      if (args.session_id === undefined && !(args.mode === 'script' && args.result_id === undefined)) errors.push('需要 session_id')
      if (args.mode !== undefined && args.result_id !== undefined) errors.push('mode 与 result_id 互斥')
      if (args.mode === 'script' && args.ref !== undefined) errors.push('script 不接受 ref')
      if (args.mode !== 'script' && args.max_ops !== undefined) {
        errors.push('仅 script 可指定 max_ops；page 模式请去掉 max_ops，或改用 mode="script"（先看 help="script"）')
      }
      range('max_ops', 1, 100)
      if (args.export_as !== undefined && args.code === undefined) errors.push('export_as 需要 code')
      if (args.frame_id !== undefined && (args.result_id !== undefined || args.mode === 'script')) errors.push('frame_id 仅用于页面模式')
      nonEmpty('session_id', 'ref', 'result_id', 'code', 'frame_id')
      if (args.code === undefined && args.result_id === undefined) errors.push('需要 code 或 result_id')
      if (args.result_id !== undefined) {
        if (args.code !== undefined && (args.offset !== undefined || args.limit !== undefined)) errors.push('缓存查询不能指定 offset 或 limit')
        if (args.ref !== undefined || args.timeout_ms !== undefined) errors.push('result_id 续读不接受 ref 或 timeout_ms')
        range('offset', 0, EXECUTE_RESULT_MAX_CHARS)
        range('limit', EXECUTE_RESULT_PAGE_MIN_CHARS, EXECUTE_RESULT_PAGE_MAX_CHARS)
      } else {
        if (args.offset !== undefined || args.limit !== undefined) errors.push('offset、limit 仅配合 result_id 使用')
        range('timeout_ms', 1, args.mode === 'script' ? 120000 : MAX_WAIT_TIME_MS)
      }
      break
    case 'webpage_tools':
      if (!Array.isArray(args['tools']) || (args['tools'] as unknown[]).length === 0) {
        errors.push('tools 必须是至少一个工具名的数组，例如 ["webpage_snapshot"]')
      }
      break
    case 'webpage_upload':
      nonEmpty('session_id', 'ref', 'trigger_text', 'region_ref')
      if ((args['ref'] === undefined) === (args['trigger_text'] === undefined)) errors.push('ref 和 trigger_text 必须且只能指定一个')
      if (args['region_ref'] !== undefined && args['trigger_text'] === undefined) errors.push('region_ref 仅配合 trigger_text 使用')
      if (!Array.isArray(args['files']) || args['files'].length === 0 || args['files'].length > 20
        || (args['files'] as unknown[]).some(file => typeof file !== 'string' || file.trim().length === 0)) {
        errors.push('files 必须是 1 到 20 个非空路径')
      }
      break
    case 'webpage_download':
      nonEmpty('session_id', 'action')
      if ((args['action'] === 'cancel' || args['action'] === 'reveal') && (typeof args['task_id'] !== 'string' || args['task_id'].length === 0)) {
        errors.push('cancel、reveal 需要 task_id')
      }
      if (args['action'] === 'save_link' && (typeof args['url'] !== 'string' || args['url'].length === 0)) {
        errors.push('save_link 需要 url')
      }
      break
    case 'webpage_find':
      nonEmpty('session_id', 'query')
      range('limit', 1, MAX_FIND_LIMIT)
      if (args.read !== undefined && args.read !== null && typeof args.read === 'object') {
        if (args.full_text !== true) errors.push('read 续读仅在 full_text=true 时允许；请保留原 query 并传 full_text:true')
        const read = args.read as Record<string, unknown>
        for (const field of ['observation_id', 'line', 'offset']) {
          if (typeof read[field] !== 'number' || !Number.isSafeInteger(read[field]) || (read[field] as number) < (field === 'observation_id' ? 1 : 0)) {
            errors.push(`read.${field} 必须是合法非负整数，observation_id必须大于0`)
          }
        }
      }
      if (args.regex === true && typeof args.query === 'string') {
        try { new RegExp(args.query, 'i') } catch (error) { errors.push(`query 不是有效正则：${(error as Error).message}`) }
      }
      break

  }
  return errors
}

const NAMED_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space', ' ']
const VALID_MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift']
const OBSERVE_FIELDS = ['observe', 'wait_text', 'timeout_ms', 'region_ref'] as const

function observeParameterErrors(
  args: Record<string, unknown>,
  nonEmpty: (...fields: string[]) => void,
  range: (field: string, min: number, max: number) => void,
): string[] {
  const errors: string[] = []
  nonEmpty('wait_text', 'region_ref')
  if (args.region_ref !== undefined && args.observe !== true && args.wait_text === undefined) errors.push('region_ref 必须与 observe=true 或 wait_text 同用')
  range('timeout_ms', 1, MAX_WAIT_TIME_MS)
  if (args.timeout_ms !== undefined && args.wait_text === undefined && args.observe !== true) {
    errors.push('timeout_ms 仅在 wait_text（完成等待）或 observe=true（动作后等待页面安静）时允许')
  }
  return errors
}

function mouseParameterErrors(
  args: Record<string, unknown>,
  nonEmpty: (...fields: string[]) => void,
  range: (field: string, min: number, max: number) => void,
): string[] {
  const errors: string[] = []
  nonEmpty('session_id')
  const action = args.action
  if (action !== 'click' && action !== 'hover' && action !== 'drag' && action !== 'hold' && action !== 'scroll') {
    errors.push('action 必须是 click、hover、drag、hold 或 scroll')
    return errors
  }
  if (action !== 'scroll') {
    if (args.ref === undefined) errors.push(`action=${action} 必须提供 ref`)
    else nonEmpty('ref')
  }
  if (action === 'scroll' && args.ref !== undefined) nonEmpty('ref')
  if (action === 'scroll') {
    if (OBSERVE_FIELDS.some(field => args[field] !== undefined)) {
      errors.push('action=scroll 不接受观察或等待参数。滚动后请用 webpage_snapshot(inspect_ref=...) 或 webpage_snapshot 确认页面位置。本次未派发任何浏览器操作。')
    }
    if (args.delta_x === undefined && args.delta_y === undefined) errors.push('必须提供 delta_x 或 delta_y')
  } else {
    errors.push(...observeParameterErrors(args, nonEmpty, range))
  }
  if (action === 'click' && args['click_count'] === 2 && args['button'] === 'right') {
    errors.push('click_count=2 不能与 button=right 同用')
  }
  if (action !== 'click') {
    for (const field of ['button', 'click_count']) {
      if (args[field] !== undefined) errors.push(`${field} 仅在 action=click 时允许`)
    }
  }
  if (action === 'hold') {
    range('duration_ms', 0, 30_000)
  } else if (args.duration_ms !== undefined) {
    errors.push('duration_ms 仅在 action=hold 时允许')
  }
  if (action !== 'drag') {
    for (const field of ['to_ref', 'from_x', 'from_y', 'to_x', 'to_y']) {
      if (args[field] !== undefined) errors.push(`${field} 仅在 action=drag 时允许`)
    }
    if (action !== 'scroll' && (args.delta_x !== undefined || args.delta_y !== undefined)) {
      errors.push('delta_x/delta_y 仅在 action=drag 或 action=scroll 时允许')
    }
  }
  if (action === 'drag') {
    nonEmpty('to_ref')
    const hasTo = typeof args['to_ref'] === 'string' && args['to_ref'].trim().length > 0
    const hasDelta = args['delta_x'] !== undefined || args['delta_y'] !== undefined
    if (hasTo === hasDelta) errors.push('to_ref 与 delta_x/delta_y 必须二选一（示例：{"action":"drag","ref":"e1","to_ref":"e2"}）')
    for (const field of ['delta_x', 'delta_y', 'from_x', 'from_y', 'to_x', 'to_y']) {
      const value = args[field]
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) errors.push(`${field} 必须是有限数值`)
    }
    for (const field of ['from_x', 'from_y', 'to_x', 'to_y']) {
      const value = args[field]
      if (typeof value === 'number' && (value < 0 || value > 1)) errors.push(`${field} 必须在 0 到 1 之间`)
    }
    if (!hasTo && (args['delta_x'] ?? 0) === 0 && (args['delta_y'] ?? 0) === 0) errors.push('delta_x 或 delta_y 不能为 0（示例：{"action":"drag","ref":"e1","to_ref":"e2"}）')
  }
  if (action === 'scroll') {
    for (const field of ['delta_x', 'delta_y']) {
      const value = args[field]
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) errors.push(`${field} 必须是有限数值`)
    }
  }
  return errors
}

function keyErrors(key: unknown): string[] {
  const errors: string[] = []
  if (typeof key === 'string' && key.length === 0) errors.push('key 不能为空；请使用命名键或单个可打印 ASCII 字符')
  if (typeof key === 'string' && !NAMED_KEYS.includes(key) && key.length !== 1) {
    errors.push('key 必须是支持的命名键（如 Enter、Tab、ArrowDown）或单个 ASCII 字符')
  }
  if (typeof key === 'string' && key.length === 1 && (key.charCodeAt(0) < 32 || key.charCodeAt(0) > 0x7e)) {
    errors.push('key 的单字符形式必须是可打印 ASCII 字符；空格请传 " " 或 "Space"')
  }
  if (typeof key !== 'string') errors.push('press 必须提供 key')
  return errors
}

function touchParameterErrors(
  args: Record<string, unknown>,
  nonEmpty: (...fields: string[]) => void,
  range: (field: string, min: number, max: number) => void,
): string[] {
  const errors: string[] = []
  nonEmpty('session_id', 'ref')
  const action = args.action
  if (action !== 'tap' && action !== 'long_press' && action !== 'swipe') {
    errors.push('action 必须是 tap、long_press 或 swipe')
    return errors
  }
  range('duration_ms', 0, 30_000)
  errors.push(...observeParameterErrors(args, nonEmpty, range))
  const motionFields = ['to_ref', 'delta_x', 'delta_y', 'from_x', 'from_y', 'to_x', 'to_y']
  if (action !== 'swipe') {
    for (const field of motionFields) {
      if (args[field] !== undefined) errors.push(`${field} 仅在 action=swipe 时允许`)
    }
    return errors
  }
  nonEmpty('to_ref')
  const hasTo = typeof args['to_ref'] === 'string' && args['to_ref'].trim().length > 0
  const hasDelta = args['delta_x'] !== undefined || args['delta_y'] !== undefined
  if (hasTo === hasDelta) errors.push('to_ref 与 delta_x/delta_y 必须二选一（示例：{"action":"swipe","ref":"e1","to_ref":"e2"}）')
  for (const field of ['delta_x', 'delta_y', 'from_x', 'from_y', 'to_x', 'to_y']) {
    const value = args[field]
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) errors.push(`${field} 必须是有限数值`)
  }
  for (const field of ['from_x', 'from_y', 'to_x', 'to_y']) {
    const value = args[field]
    if (typeof value === 'number' && (value < 0 || value > 1)) errors.push(`${field} 必须在 0 到 1 之间`)
  }
  if (!hasTo && (args['delta_x'] ?? 0) === 0 && (args['delta_y'] ?? 0) === 0) errors.push('delta_x 或 delta_y 不能为 0（示例：{"action":"swipe","ref":"e1","delta_x":120}）')
  return errors
}

function inputParameterErrors(
  args: Record<string, unknown>,
  nonEmpty: (...fields: string[]) => void,
  range: (field: string, min: number, max: number) => void,
): string[] {
  const errors: string[] = []
  nonEmpty('session_id', 'ref')
  const action = args.action
  if (action !== 'fill' && action !== 'press' && action !== 'select' && action !== 'compose') {
    errors.push('action 必须是 fill、compose、press 或 select')
    return errors
  }
  const observeOn = OBSERVE_FIELDS.some(field => args[field] !== undefined)
  if (action === 'fill' || action === 'press' || action === 'select' || action === 'compose') errors.push(...observeParameterErrors(args, nonEmpty, range))
  else if (observeOn) {
    errors.push('action 不接受观察或等待参数。本次未派发任何浏览器操作。')
  }
  if (action !== 'compose') {
    if (args.steps !== undefined) errors.push('steps 仅在 action=compose 时允许')
    if (args.cancel !== undefined) errors.push('cancel 仅在 action=compose 时允许')
  }
  if (action === 'press') {
    if (args.value !== undefined) errors.push('press 不能提供 value')
    errors.push(...keyErrors(args.key))
    if (args.modifiers !== undefined) {
      if (!Array.isArray(args.modifiers)) {
        errors.push('modifiers 必须是字符串数组')
      } else {
        const seen = new Set<string>()
        for (const item of args.modifiers) {
          if (typeof item !== 'string' || !VALID_MODIFIERS.includes(item)) {
            errors.push(`modifiers 包含不支持的值 "${String(item)}"；允许：${VALID_MODIFIERS.join(', ')}`)
            break
          }
          if (seen.has(item)) {
            errors.push(`modifiers 不允许重复项 "${item}"`)
            break
          }
          seen.add(item)
        }
      }
    }
  } else {
    if (args.key !== undefined) errors.push(`${String(action)} 不能提供 key`)
    if (args.modifiers !== undefined) errors.push(`modifiers 仅在 action=press 时允许`)
    if (action === 'compose') {
      const steps = args.steps
      const cancel = args.cancel === true
      if (args.cancel !== undefined && typeof args.cancel !== 'boolean') errors.push('compose cancel 必须是布尔值')
      if (steps !== undefined) {
        if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_COMPOSE_STEPS) {
          errors.push(`compose steps 必须是 1 到 ${String(MAX_COMPOSE_STEPS)} 个非空字符串的数组`)
        } else if (steps.some(step => typeof step !== 'string' || step.length === 0)) {
          errors.push('compose steps 每项必须是非空字符串')
        }
      }
      const validSteps = Array.isArray(steps) && steps.length > 0 && steps.length <= MAX_COMPOSE_STEPS
        && steps.every(step => typeof step === 'string' && step.length > 0)
      const optionalValue = cancel && validSteps
      const valueOk = typeof args.value === 'string' && args.value.length > 0
      if (!optionalValue && !valueOk) {
        errors.push('compose 必须提供非空字符串 value')
      } else if (optionalValue && args.value !== undefined && typeof args.value !== 'string') {
        errors.push('compose 必须提供非空字符串 value')
      }
      const stepsShapeOk = steps === undefined || validSteps
      if (stepsShapeOk && (valueOk || optionalValue)) {
        const effectiveValue = valueOk ? args.value as string : String((steps as unknown[])[(steps as unknown[]).length - 1])
        const plan = planComposition(effectiveValue, {
          ...(steps !== undefined ? { steps: steps as readonly string[] } : {}),
          ...(cancel ? { cancel: true } : {}),
        })
        if (!plan.ok) {
          errors.push(plan.error === 'invalid-steps'
            ? `compose steps 必须是 1 到 ${String(MAX_COMPOSE_STEPS)} 个非空字符串的数组`
            : `compose steps 与最终 value 合计最多 ${String(MAX_COMPOSE_STEPS)} 个候选`)
        }
      }
    } else if (typeof args.value !== 'string') {
      errors.push(`${String(action)} 必须提供 value；清空请传 value:""`)
    }
  }
  return errors
}
