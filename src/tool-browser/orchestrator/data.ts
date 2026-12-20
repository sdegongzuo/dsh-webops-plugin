import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { BrowserError, type BrowserCaller } from '../../browser/types.ts'
import type { ExecuteArtifacts } from '../tools/execute-artifacts.ts'
import type { ExecuteAudit } from './audit.ts'

function invalid(message: string): never {
  throw new BrowserError(message, 'BROWSER_INVALID_PARAMS')
}

function options(value: unknown): Record<string, unknown> {
  if (value == null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) invalid('Expected options')
  return value as Record<string, unknown>
}

function limit(value: unknown) {
  if (value == null) return 30
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) invalid('Invalid limit')
  return Math.min(value, 100)
}

export async function readData(browser: Context['browser'], caller: BrowserCaller, sessionId: string,
  op: string, [a,b]: unknown[], signal: AbortSignal, check: () => void,
  files: ExecuteArtifacts, owner: string, audit: ExecuteAudit) {
  const opts = options(b)
  if (op === 'network.getBody') {
    if (typeof a !== 'string' || !a) invalid('Expected requestId')
    const result = await browser.network({kind:'body', sessionId, requestId:a, scriptBody:true}, caller, signal)
    signal.throwIfAborted()
    check()
    if (result.body === undefined) invalid('Response body unavailable')
    const name = opts['saveAs']
    if (name !== undefined) {
      if (typeof name !== 'string' || result.truncated) invalid('Invalid filename or incomplete response body')
      const file = files.save(owner, result.base64Encoded ? 'binary' : 'text', result.body, name)
      audit.bytes += file.bytes
      // 保留原有 path/bytes/sha256，并补回 name/mime，供脚本 artifacts 清单回显。
      return {truncated:false, artifact:{path:file.path,name:file.name,mime:file.mime,bytes:file.bytes,sha256:file.sha256}}
    }
    if (result.base64Encoded)
      return {truncated:true,hint:'Binary response; use saveAs to save as artifact'}
    const raw = result.body
    const text = raw.slice(0,64000)
    if (result.truncated || raw.length > text.length) return {truncated:true,text,hint:'Use saveAs for the full body'}
    if (opts['parseJson']) {
      try { return {truncated:false,text,json:JSON.parse(text)} }
      catch { invalid('Response body is not JSON') }
    }
    return {truncated:false,text}
  }
  const f = options(a)
  const since = f['sinceTs'] ?? 0
  if (typeof since !== 'number' || !Number.isFinite(since)) invalid('Invalid sinceTs')
  if (op === 'console.recent') {
    const level = f['level']
    if (level !== undefined && (typeof level !== 'string' || !['error','warning','info','log'].includes(level)))
      invalid('Invalid console level')
    const count = limit(f['limit'])
    const {entries} = await browser.console({sessionId,limit:100,...(level ? {level} : {})},caller,signal)
    return entries.filter(e=>e.timestamp >= since && (!level || e.level === level)).slice(0,count)
      .map(({level,text,timestamp})=>({level,text,ts:timestamp}))
  }
  const url = f['urlIncludes'], method = f['method'], status = f['status'], type = f['resourceType']
  if (typeof url !== 'undefined' && typeof url !== 'string' ||
      typeof method !== 'undefined' && typeof method !== 'string' ||
      typeof type !== 'undefined' && typeof type !== 'string' ||
      status !== undefined && !Number.isInteger(status)) invalid('Invalid network filter')
  const wait = op === 'network.waitForResponse'
  const count = wait ? 1 : limit(opts['limit'])
  for (;;) {
    signal.throwIfAborted()
    check()
    const {requests} = await browser.network({kind:'list',sessionId,scriptWindow:true},caller,signal)
    const rows = requests.filter(e=>(e.ts ?? 0) >= since && (!url || e.url.includes(url))
      && (!method || e.method?.toUpperCase() === method.toUpperCase())
      && (status === undefined || e.status === status) && (!type || e.resourceType === type)
      && (!wait || (e.status !== undefined && (!e.phase || e.phase === 'finished'))))
      .slice(0,count).map(({requestId,url,method,status,mimeType,resourceType,ts})=>
        ({requestId,url,method:method ?? '',status,mimeType,resourceType,ts}))
    if (!wait) return rows
    if (rows.length) return rows[0]
    await delay(250,undefined,{signal})
  }
}
