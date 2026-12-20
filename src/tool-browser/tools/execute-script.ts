/** 把模型提供的 async 函数体包装为一次页面求值，并校验跨 CDP 边界的数据。 */

import { Script } from 'node:vm'
import { EXECUTE_EXPORT_MAX_CHARS, EXECUTE_RESULT_MAX_CHARS } from '../../browser/execute-limits.ts'

const ENVELOPE_KEY = '__dsh_webpage_execute_result_v1__'
const ERROR_TEXT_LIMIT = 14_000
const LOG_LIMIT = 4_000

/**
 * 每次调用生成独立的 sourceURL 标记：错误定位只认这个源名下的首帧，
 * 避免把页面外部脚本、包装器帧或伪造堆栈当成模型函数体的位置。
 */
export function createExecuteMarker(): string {
  const random = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)
  return `dsh-webpage-execute-${random.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16)}`
}

interface ExecuteWrapperOptions {
  readonly exporting?: boolean
  readonly timeoutMs?: number
  /** 注入 `//# sourceURL=<marker>` 的源名标记；缺省不注入，保持旧调用兼容。 */
  readonly marker?: string
  /** 生成普通函数声明，以 `this` 作为 async 函数体的 element 形参。 */
  readonly elementParameter?: boolean
}

export function compileFailure(code: string, element: boolean): string | undefined {
  const parameter = element ? 'element' : ''
  try {
    new Script(`(async function(${parameter}){\n${code}\n})`, { filename: 'webpage_execute' })
    // 独立函数体语法检查，拒绝提前闭合包装器的输入。仅编译，不调用。
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    new AsyncFunction(...(element ? ['element'] : []), code)
    return undefined
  } catch (error) {
    const stack = error instanceof Error ? error.stack ?? '' : ''
    const match = /^webpage_execute:(\d+)\n[^\n]*\n( *)\^/.exec(stack)
    const where = match ? ` at code line ${Math.max(1, Number(match[1])-1)}, column ${match[2]!.length+1}` : ''
    return `SyntaxError${where}: ${error instanceof Error ? error.message : String(error)}`
  }
}

function buildExecuteWrapper(code: string, options: ExecuteWrapperOptions): string {
  const RESULT_TEXT_LIMIT = options.exporting ? EXECUTE_EXPORT_MAX_CHARS : EXECUTE_RESULT_MAX_CHARS
  // helper 位于函数体的外层词法作用域。旧脚本可以照常局部声明同名变量，
  // element 则仍然是真正的形参。保留用户代码前两行偏移以兼容异常位置映射。
  const parameter = options.elementParameter === true ? 'element' : ''
  const timeout = options.timeoutMs ?? 5000
  const abortAt = timeout - (timeout <= 500 ? Math.floor(timeout * 0.2) : 300)
  const suffix = options.marker ? '\n//# sourceURL=' + options.marker + '\n' : ''
  const invoke = options.elementParameter === true ? '__dshRun(this)' : '__dshRun()'
  const start = options.elementParameter === true ? 'function(){\n' : '(()=>{\n'
  const end = options.elementParameter === true ? '}' : '})()'
  return start
    + `const factory = ((log,toRef,signal,checkpoint,queryDeep)=>async function(${parameter}){\n${code}\n});\n`
    + `const __dshSet=Set, __dshGetOwn=Object.getOwnPropertyDescriptor, __dshGetProto=Object.getPrototypeOf, __dshOwnKeys=Reflect.ownKeys, __dshIsArray=Array.isArray, __dshFinite=Number.isFinite, __dshStringify=JSON.stringify, __dshDefine=Object.defineProperty, __dshNodeCtor=globalThis.Node;\n`
    + `const __dshErrorCtors=[Error,EvalError,RangeError,ReferenceError,SyntaxError,TypeError,URIError]; const __dshStackGetters=new __dshSet(__dshErrorCtors.map(Ctor=>__dshGetOwn(Ctor.prototype,'stack')?.get).filter(getter=>typeof getter==='function')); const __dshNativeStackGetter=__dshGetOwn(new Error(),'stack')?.get;\n`
    + `const __dshCapture = (error, phase) => { const read = (object, key) => { try { for (let item = object; item != null; item = __dshGetProto(item)) { const descriptor = __dshGetOwn(item, key); if (descriptor) { if ('value' in descriptor) return descriptor.value; if (key === 'stack' && typeof descriptor.get === 'function' && (__dshStackGetters.has(descriptor.get) || descriptor.get === __dshNativeStackGetter)) return descriptor.get.call(object); return undefined; } } } catch {} return undefined; }; const name = typeof error === 'string' ? 'Error' : read(error, 'name'); const message = typeof error === 'string' ? error : (error === null || (typeof error !== 'object' && typeof error !== 'function') ? String(error) : read(error, 'message')); const stack = read(error, 'stack'); let detail = {name:(typeof name === 'string' ? name : 'Error').slice(0, 100), message:(typeof message === 'string' ? message : 'The async function body threw.').slice(0, 2000), phase, ...(typeof stack === 'string' ? {stack:stack.slice(0, 6000)} : {})}; let envelope = {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false, script_error:detail}; while (__dshStringify(envelope).length > ${ERROR_TEXT_LIMIT} && detail.stack && detail.stack.length > 0) { detail = {...detail, stack:detail.stack.slice(0, Math.floor(detail.stack.length / 2))}; envelope = {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false, script_error:detail}; } while (__dshStringify(envelope).length > ${ERROR_TEXT_LIMIT} && detail.message.length > 0) { detail = {...detail, message:detail.message.slice(0, Math.floor(detail.message.length / 2))}; envelope = {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false, script_error:detail}; } return __dshStringify(envelope).length <= ${ERROR_TEXT_LIMIT} ? envelope : {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false, script_error:{name:'Error', message:'The function body failed; diagnostic text was too large.', phase}}; };\n`
    + `const __dshLogs = [], logMs = [], started = Date.now(); let __dshLogTruncated = false, __dshLogFull = false; const __dshRefTokens = new WeakMap();\n`
    + `let progress; const __dshWithLogs = envelope => {
      if(progress !== undefined) envelope.checkpoint=progress;
      if (__dshLogs.length) { envelope.logs = __dshLogs; envelope.log_ms = logMs; }
      if (__dshLogTruncated) envelope.logs_truncated = true;
      return envelope;
    };\n`
    + `const __dshPack = value => {\n`
    + `  const seen = new Set(), refNodes = [], refPaths = [], refMint = [];\n`
    + `  let nodes = 0, objects = 0, chars = 0;\n`
    + `  const charge = count => { chars += count; if (chars > ${RESULT_TEXT_LIMIT}) throw new TypeError('the structured result exceeds ${RESULT_TEXT_LIMIT} serialized characters; return only the fields or slice you need'); };\n`
    + `  const fail = (path, hint) => ({ __dshFail: 1, path, hint });\n`
    + `  const visit = (item, path, depth, segments) => {\n`
    + `    if (++nodes > 100000) throw fail(path, ' exceeds the JSON result limit');\n`
    + `    if (item === null || typeof item === 'boolean') { charge(__dshStringify(item).length); return item; }\n`
    + `    if (typeof item === 'string') { charge(item.length); charge(__dshStringify(item).length - item.length); return item; }\n`
    + `    if (typeof item === 'number') { if (!__dshFinite(item)) throw fail(path, ' is not a finite number: a page often uses "-" or "" for a missing number, so convert it with Number() and return null unless Number.isFinite(number) - note Number("") is 0, not missing'); charge(__dshStringify(item).length); return item; }\n`
    + `    if (typeof item === 'bigint') return visit(String(item), path, depth, segments); if (item === undefined) throw fail(path, ' is undefined: the page object has no such property, or the property is not set. For optional fields use ?? null so the value survives JSON serialization');\n`
    + `    if (typeof item !== 'object') throw fail(path, ' has unsupported type ' + typeof item + '; return plain data instead');\n`
    + `    if (__dshRefTokens.has(item)) { if (refNodes.length >= 32) throw fail(path, ' exceeds the 32 returned toRef targets per call limit'); const {node,mint} = __dshRefTokens.get(item); refMint.push(mint); if (!(node instanceof Element) || !node.isConnected || node.ownerDocument !== document) throw fail(path, ' toRef target is no longer an attached main-document Element; run webpage_snapshot again'); refNodes.push(node); refPaths.push(segments); charge(4); return null; }\n`
    + `    if (typeof __dshNodeCtor === 'function' && item instanceof __dshNodeCtor) throw fail(path, ' is a DOM node; wrap it with toRef(el) or return the fields you need');\n`
    + `    if (depth > 40 || ++objects > 10000) throw fail(path, ' exceeds the JSON result limit');\n`
    + `    if (seen.has(item)) throw fail(path, ' contains a circular reference: the returned value must be a tree, so return a copy that holds only the fields you need');\n`
    + `    const proto = __dshGetProto(item);\n`
    + `    if (proto === Date.prototype) return visit(Number.isFinite(Date.prototype.getTime.call(item)) ? Date.prototype.toISOString.call(item) : null, path, depth, segments);
    if (proto === RegExp.prototype) return visit(RegExp.prototype.toString.call(item), path, depth, segments);
    if (typeof URL !== 'undefined' && proto === URL.prototype) return visit(__dshGetOwn(URL.prototype,'href').get.call(item), path, depth, segments);
    if (proto === Set.prototype || proto === Map.prototype) {
      seen.add(item);
      const map = proto === Map.prototype;
      const values = [];
      for (const entry of (map ? Map.prototype.entries : Set.prototype.values).call(item)) {
        if(values.length >= 100000) throw fail(path, ' exceeds the JSON result limit');
        values.push(entry);
      }
      const keyed = map && values.every(([k]) => typeof k === 'string');
      if (map && !keyed) __dshLog('[pack] Map with non-string keys serialized as entries');
      const result = visit(keyed ? Object.fromEntries(values) : values, path, depth+1, segments);
      seen.delete(item);
      return result;
    }
`
    + `    if (!__dshIsArray(item) && proto !== Object.prototype && proto !== null) throw fail(path, ' is not a plain object or array: class instances, DOM collections and other host objects cannot cross the bridge, so return a plain object or array built from the fields you need');\n`
    + `    seen.add(item); charge(2);\n`
    + `    let out;\n`
    + `    if (__dshIsArray(item)) { out = []; for (let i = 0; i < item.length; i++) { if (i) charge(1); const d = __dshGetOwn(item, String(i)); if (!d || !('value' in d)) throw fail(path + '[' + i + ']', d ? ' is an accessor: this array index is a getter, so read it with Object.getOwnPropertyDescriptor(array, index).get.call(array) and return that plain value' : ' is a sparse slot (the array has no element at this index): fill it with null, or build the array with Array.from(array, item => item ?? null), before returning'); out.push(visit(d.value ?? null, path + '[' + i + ']', depth + 1, [...segments, i])); } }\n`
    + `    else { out = {}; for (const key of __dshOwnKeys(item)) { const d = __dshGetOwn(item, key); if (!d || !d.enumerable || ("value" in d && d.value === undefined)) continue; if (typeof key !== 'string') throw new TypeError(path + ' has an enumerable symbol key'); charge(key.length + 2); charge(__dshStringify(key).length - key.length); if (!('value' in d)) throw fail(path + '.' + key, ' is an accessor: this property is a getter, so return a plain data field instead, or read it explicitly with Object.getOwnPropertyDescriptor(object, key).get.call(object) and return that value'); __dshDefine(out, key, {value: visit(d.value, path + '.' + key, depth + 1, [...segments, key]), enumerable: true, configurable: true, writable: true}); } }\n`
    + `    seen.delete(item); return out;\n`
    + `  };\n`
    + `  try {\n`
    + `    if (typeof value === 'string') {\n`
    + `      let low = 0, high = Math.min(value.length, ${RESULT_TEXT_LIMIT});\n`
    + `      while (low < high) { const mid = Math.ceil((low + high) / 2); if (__dshStringify(value.slice(0, mid)).length <= ${RESULT_TEXT_LIMIT}) low = mid; else high = mid - 1; }\n`
    + `      if (low < value.length && low > 0 && /[\\uD800-\\uDBFF]/.test(value[low-1]) && /[\\uDC00-\\uDFFF]/.test(value[low])) low--;\n`
    + `      return {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:true, value:value.slice(0, low), ...(low < value.length ? {truncated:true, original_chars:value.length, returned_chars:low} : {})};\n`
    + `    }\n`
    + `    const packed = visit(value, '$', 0, []); if (__dshStringify(refPaths).length > 10000) throw new TypeError('toRef result paths exceed the supported size; return shorter fields'); return {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:true, value:packed, ...(refNodes.length > 0 ? {ref_nodes:refNodes, ref_paths:refPaths, ref_mint:refMint} : {})};\n`
    + `  }\n`
    + `  catch (error) { const descriptor = error && (typeof error === 'object' || typeof error === 'function') ? __dshGetOwn(error, 'message') : undefined; const path = error && typeof error === 'object' && typeof error.path === 'string' ? error.path : ''; const hint = error && typeof error === 'object' && typeof error.hint === 'string' ? error.hint : ''; let detail = path + hint; if (!detail) detail = descriptor && 'value' in descriptor && typeof descriptor.value === 'string' ? descriptor.value : 'the result is not supported JSON data'; if (detail.length > 2000) detail = hint ? path.slice(0, Math.max(0, 2000 - hint.length)) + hint : detail.slice(0, 2000); return {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false, serialization_error:detail}; }\n`
    + `};\n`
    + `const __dshLog = (...args) => {\n`
    + `  if (__dshLogs.length >= 20 || __dshLogFull) { __dshLogTruncated = true; return; }\n`
    + `  let text = ''; if (args.length > 20) __dshLogTruncated = true;\n`
    + `  for (const item of args.slice(0, 20)) {\n`
    + `    let part; if (typeof item === 'string') part = item; else { try { const packed = __dshPack(item); part = packed.has_value ? __dshStringify(packed.value) : item === undefined ? 'undefined' : '[unavailable]'; } catch { part = '[unavailable]'; } }\n`
    + `    const available = 1000 - text.length; if (part.length > available) __dshLogTruncated = true; text += part.slice(0, Math.max(available, 0)); if (text.length >= 1000) break; text += ' ';\n`
    + `  }\n`
    + `  text = text.trimEnd(); if (__dshStringify([...__dshLogs, text]).length > ${LOG_LIMIT}) { __dshLogTruncated = true; __dshLogFull = true; return; } __dshLogs.push(text); logMs.push(Math.max(0,Date.now()-started));\n`
    + `};\n`
    + `const __dshToRef = (node,opts) => { if (!(node instanceof Element) || !node.isConnected || node.ownerDocument !== document) throw new TypeError('toRef requires an attached Element from the current main document; use webpage_snapshot and choose an observed element'); const token = Object.freeze({}); __dshRefTokens.set(token, {node,mint:opts?.mint===true}); return token; };\n`
    + `const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ${abortAt});
    const checkpoint = data => {
      const packed = __dshPack(data);
      if (!packed.has_value || packed.ref_nodes || __dshStringify(packed.value).length > 4000)
        throw new TypeError('checkpoint requires JSON data up to 4000 characters');
      progress = packed.value;
    };
    const queryDeep = (selector, root = document) => {
      const matches = [];
      const roots = [root];
      for (const tree of roots) {
        for (const el of tree.querySelectorAll(selector)) {
          matches.push(el);
          if (matches.length === 500) return matches;
        }
        if (tree.shadowRoot) roots.push(tree.shadowRoot);
        for (const el of tree.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
      }
      return matches;
    };
    const __dshRun = factory(__dshLog, __dshToRef, controller.signal, checkpoint, queryDeep);
`
    + `let deadline;
    const pending = Promise.resolve().then(() => ${invoke}).then(
      value => __dshWithLogs(value === undefined ? {${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false} : __dshPack(value)),
      error => __dshWithLogs(__dshCapture(error, 'runtime'))
    );
    const timeout = new Promise(resolve => {
      deadline = setTimeout(() => resolve(__dshWithLogs({
        ${JSON.stringify(ENVELOPE_KEY)}:1, has_value:false, timed_out:true
      })), ${timeout - Math.min(100, Math.floor((timeout - abortAt) / 2))});
    });
    return Promise.race([pending,timeout]).finally(() => {clearTimeout(timer); clearTimeout(deadline)});
    `
    + end + suffix
}

/**
 * 页面内封装只接受无副作用可读取的普通 JSON 数据，不调用 getter 或 toJSON。
 *
 * 序列化失败的文案分两段：`visit` 抛 `{__dshFail, path, hint}`，`catch` 里按
 * 「hint 全长保留 + path 截到剩余预算」拼回 2000 字符上限 —— 长路径（1900 字符的键实测）
 * 只允许吃掉路径，不能把 `?? null` / `Number.isFinite` 这些修法截掉。
 */
/** 旧路径：Runtime.evaluate 执行的表达式，函数体里可以声明 const element。 */
export function wrapExecuteFunctionBody(code: string, options: ExecuteWrapperOptions = {}): string {
  return buildExecuteWrapper(code, options)
}

/** 带 ref 路径：Runtime.callFunctionOn 的函数声明，`this` 作为 element 形参传入。 */
export function wrapExecuteFunctionBodyForElement(code: string, options: ExecuteWrapperOptions = {}): string {
  return buildExecuteWrapper(code, { ...options, elementParameter: true })
}

export interface ExecuteEnvelope {
  readonly timed_out?: boolean
  readonly checkpoint?: unknown
  readonly has_value: boolean
  readonly value?: unknown
  readonly serialization_error?: string
  readonly truncated?: boolean
  readonly original_chars?: number
  readonly returned_chars?: number
  readonly logs?: readonly string[]
  readonly log_ms?: readonly number[]
  readonly logs_truncated?: boolean
  readonly script_error?: { readonly name: string; readonly message: string; readonly phase: 'compile' | 'runtime'; readonly stack?: string }
}


/** 只接受本模块生成的结果信封，避免把协议对象误当页面结果。 */
export function unwrapExecuteEnvelope(value: unknown): ExecuteEnvelope {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The page returned an invalid execute result envelope.')
  }
  const record = value as Record<string, unknown>
  if (record[ENVELOPE_KEY] !== 1 || typeof record['has_value'] !== 'boolean') {
    throw new Error('The page returned an invalid execute result envelope.')
  }
  const logs = record['logs']
  const times = record['log_ms']
  const metadata = {
    ...(Array.isArray(logs) && Array.isArray(times) && times.length === logs.length && times.length <= 20
      && times.every(n=>Number.isSafeInteger(n) && n>=0) ? { log_ms: times as number[] } : {}),
    ...(record['timed_out'] === true ? { timed_out: true } : {}),
    ...(record['checkpoint'] !== undefined && JSON.stringify(record['checkpoint']).length <= 4000
      ? { checkpoint: record['checkpoint'] } : {}),
    ...(Array.isArray(logs) && logs.length <= 20 && logs.every(log => typeof log === 'string')
      && JSON.stringify(logs).length <= LOG_LIMIT ? { logs: logs as string[] } : {}),
    ...(record['logs_truncated'] === true ? { logs_truncated: true } : {}),
  }
  if (typeof record['serialization_error'] === 'string') {
    return { has_value: false, serialization_error: record['serialization_error'], ...metadata }
  }
  const scriptError = record['script_error']
  if (scriptError !== null && typeof scriptError === 'object') {
    const failure = scriptError as Record<string, unknown>
    if (typeof failure['name'] === 'string' && typeof failure['message'] === 'string'
      && (failure['phase'] === 'compile' || failure['phase'] === 'runtime')) {
      return {
        has_value: false,
        ...metadata,
        script_error: {
          name: failure['name'],
          message: failure['message'],
          phase: failure['phase'],
          ...(typeof failure['stack'] === 'string' ? { stack: failure['stack'] } : {}),
        },
      }
    }
  }
  if (record['has_value'] && (!Object.hasOwn(record, 'value') || record['value'] === undefined)) {
    throw new Error('The page returned an invalid execute result envelope.')
  }
  return record['has_value']
    ? {
      has_value: true,
      value: record['value'],
      ...metadata,
      ...(record['truncated'] === true ? { truncated: true } : {}),
      ...(Number.isSafeInteger(record['original_chars']) && Number.isSafeInteger(record['returned_chars'])
        ? { original_chars: record['original_chars'] as number, returned_chars: record['returned_chars'] as number }
        : {}),
    }
    : { has_value: false, ...metadata }
}
