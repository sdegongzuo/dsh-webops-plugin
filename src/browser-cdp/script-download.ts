import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserError, type ScriptDownload } from '../browser/types.ts'
import type { CdpConnection, CdpTransport } from './protocol.ts'

const limit = 10_000_000
/** 清理类命令的最长等待，避免超时/接管回执被半开连接拖到默认 30 秒。 */
const cleanupTimeoutMs = 500
const oversized = () => new BrowserError('Download exceeds 10 MB','BROWSER_EXECUTE_RESULT_TOO_LARGE')
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const cleanup = (path: string) =>
  rm(path,{recursive:true,force:true,maxRetries:4,retryDelay:20}).catch(() => {})

function directory() {
  try { return mkdtempSync(join(tmpdir(),'webops-download-')) }
  catch (error) { throw new BrowserError('Cannot create download directory: ' + message(error),'BROWSER_PROTOCOL_ERROR') }
}

// 实际落盘文件名必须同时满足 execute-artifacts 的写入校验；不合规时回退为随机名。
function safeName(name: string, fallback: string) {
  const ok = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name) && !name.includes('..') && !name.endsWith('.')
    && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
  return ok ? name : fallback
}

function read(dir: string, id: string, name: string, mime?: string) {
  try {
    const path = join(dir,id)
    const stat = lstatSync(path)
    if (lstatSync(dir).isSymbolicLink() || !stat.isFile() || stat.nlink !== 1)
      throw new BrowserError('Invalid download file','BROWSER_PROTOCOL_ERROR')
    if (stat.size > limit) throw oversized()
    const bytes = readFileSync(path)
    if (bytes.length > limit) throw oversized()
    return {bytes,name:safeName(name,'download-'+randomUUID()+'.bin'),mime:mime || 'application/octet-stream'}
  } catch (error) {
    if (error instanceof BrowserError) throw error
    throw new BrowserError('Download file unavailable: ' + message(error),'BROWSER_PROTOCOL_ERROR')
  }
}

async function removeFiles(dir: string, guid: string) {
  await Promise.all([guid, guid + '.crdownload'].map(file =>
    rm(join(dir,file),{force:true}).catch(() => {})))
}

async function discard(connection: CdpConnection, dir: string, guid: string) {
  try { await connection.send('Browser.cancelDownload',{guid},{timeoutMs:cleanupTimeoutMs}) } catch { /* 连接可能已断开 */ }
  await removeFiles(dir,guid)
}

// Browser 域的下载行为设置由整个浏览器共享：串行化首个注册和最后一次恢复。
// 等待窗口内所有下载都会被定向到临时目录；只认领匹配 frame 的下载，
// 未认领的下载立即取消并删除，避免污染临时目录或在退出时静默删掉。
interface Claim {
  accepts(frameId: string): boolean
  /** 认领下载；该捕获已有在途或已完成下载时返回 false，交给其他捕获或丢弃。 */
  begin(guid: string, name: string): boolean
  progress(guid: string, state: string, totalBytes: number, receivedBytes: number): void
}
type Hub = {
  connection: CdpConnection
  dir: string
  users: number
  claims: Set<Claim>
  owners: Map<string, Claim>
  stop(): void
  release(): Promise<void>
}
const hubs = new Map<string, Hub>()
let queue = Promise.resolve()
function serial<T>(fn:()=>Promise<T>) {
  const task = queue.then(fn)
  queue = task.then(()=>{},()=>{})
  return task
}

async function acquire(transport: CdpTransport, signal: AbortSignal) {
  const {webSocketDebuggerUrl:url} = await transport.version(signal)
  return serial(async () => {
    signal.throwIfAborted()
    let hub = hubs.get(url)
    if (!hub || hub.connection.isClosed) {
      const dir = directory()
      let connection: CdpConnection
      try { connection = await transport.connect(url, signal) }
      catch (error) { await cleanup(dir); throw error }
      const claims = new Set<Claim>()
      const owners = new Map<string, Claim>()
      let created: Hub | undefined
      // 先挂事件再开启浏览器级行为，避免漏掉开启瞬间的下载。
      const stopWill = connection.on('Browser.downloadWillBegin',raw => {
        const event = raw as {frameId?: string; guid?: string; suggestedFilename?: string}
        const guid = event.guid
        if (typeof guid !== 'string' || !/^[a-f0-9-]{36}$/i.test(guid) || owners.has(guid)) return
        for (const claim of [...claims]) {
          if (!claim.accepts(event.frameId ?? '') || !claim.begin(guid,event.suggestedFilename ?? '')) continue
          owners.set(guid,claim)
          return
        }
        void discard(connection,dir,guid)
      })
      const stopProgress = connection.on('Browser.downloadProgress',raw => {
        const event = raw as {guid?: string; state?: string; totalBytes?: number; receivedBytes?: number}
        const guid = event.guid
        if (typeof guid !== 'string') return
        const claim = owners.get(guid)
        if (claim) { claim.progress(guid,event.state ?? '',event.totalBytes ?? 0,event.receivedBytes ?? 0); return }
        if (event.state !== undefined && event.state !== 'inProgress') void removeFiles(dir,guid)
      })
      const stopClose = connection.onClose(() => {
        if (created && hubs.get(url) === created) hubs.delete(url)
      })
      const stop = () => { stopWill(); stopProgress(); stopClose() }
      try {
        await connection.send('Browser.setDownloadBehavior',
          {behavior:'allowAndName',downloadPath:dir,eventsEnabled:true},{timeoutMs:cleanupTimeoutMs * 5})
      } catch (error) {
        stop(); connection.close(); await cleanup(dir); throw error
      }
      created = {
        connection, dir, users: 0, claims, owners, stop,
        release: () => serial(async () => {
          if (--created!.users) return
          if (hubs.get(url) === created) hubs.delete(url)
          stop()
          const requests = [...owners.keys()].map(guid =>
            connection.send('Browser.cancelDownload',{guid},{timeoutMs:cleanupTimeoutMs}).catch(() => {}))
          owners.clear()
          requests.push(connection.send('Browser.setDownloadBehavior',
            {behavior:'default',eventsEnabled:false},{timeoutMs:cleanupTimeoutMs}).catch(() => {}))
          try { await Promise.allSettled(requests) } finally {
            connection.close()
            await cleanup(dir)
          }
        }),
      }
      hubs.set(url,created)
      hub = created
    }
    hub.users++
    return hub
  })
}

interface Frame {frame:{id:string}; childFrames?:Frame[]}
function collect(tree:Frame, ids:Set<string>) {
  ids.add(tree.frame.id)
  for (const child of tree.childFrames ?? []) collect(child,ids)
}

export async function captureDownload(transport:CdpTransport, tab:CdpConnection, electron:boolean,
  signal:AbortSignal):Promise<ScriptDownload> {
  let resolve!: (file:ReturnType<typeof read>)=>void
  let reject!: (error:unknown)=>void
  const result = new Promise<ReturnType<typeof read>>((ok,fail)=>{resolve=ok; reject=fail})
  // 文件可能在 click 的回执之前失败，直到 download.await 才消费。
  void result.catch(()=>{})
  const off: Array<()=>void> = []
  let dispose:()=>Promise<void>
  let closing: Promise<void> | undefined
  const close = () => {
    if (!closing) {
      signal.removeEventListener('abort',abort)
      for (const stop of off) stop()
      reject(new BrowserError('Download cancelled','BROWSER_EXECUTE_TIMEOUT'))
      closing = dispose().catch(error=>console.warn('下载回收失败',error))
    }
    return closing
  }
  const abort = () => { void close() }
  const finish = (state:string,dir:string,id:string,name:string,mime?:string) => {
    try {
      if (state === 'oversized') throw oversized()
      if (state !== 'completed') throw new BrowserError('Download '+state,'BROWSER_PROTOCOL_ERROR')
      resolve(read(dir,id,name,mime))
    } catch (error) { reject(error) }
  }
  if (electron) {
    const dir = directory()
    const token = randomUUID()
    dispose = async () => {
      try {
        try { await tab.send('Dsh.captureEnd',{token},{timeoutMs:cleanupTimeoutMs}) }
        catch { /* 标签可能已关闭 */ }
      } finally { await cleanup(dir) }
    }
    off.push(tab.on('Dsh.captureDone',raw=>{
      const event = raw as {token?:string;state?:string;name?:string;mime?:string}
      if (event.token === token) finish(event.state ?? '',dir,'payload',event.name ?? '',event.mime)
    }))
    try { await tab.send('Dsh.captureBegin',{token,file:join(dir,'payload')},{signal}) }
    catch (error) { await close(); throw error }
  } else {
    const frames = new Set<string>()
    const tree = await tab.send<{frameTree:Frame}>('Page.getFrameTree',{},{signal})
    collect(tree.frameTree,frames)
    const hub = await acquire(transport,signal)
    const {connection,dir} = hub
    let guid = ''
    let name = ''
    let done = false
    let cancelling:Promise<unknown> | undefined
    const cancel = () => cancelling ??= connection.send('Browser.cancelDownload',{guid},{timeoutMs:cleanupTimeoutMs}).catch(()=>{})
    const claim: Claim = {
      accepts: frameId => frames.has(frameId),
      begin: (id,suggestedName) => {
        if (guid || done) return false
        guid = id
        name = suggestedName
        return true
      },
      progress: (id,state,totalBytes,receivedBytes) => {
        if (!guid || done || id !== guid || hub.owners.get(id) !== claim) return
        if (totalBytes > limit || receivedBytes > limit) {
          done = true
          void cancel()
          reject(oversized())
        } else if (state !== 'inProgress') {
          done = true
          finish(state,dir,guid,name)
        }
      },
    }
    hub.claims.add(claim)
    dispose = async () => {
      hub.claims.delete(claim)
      const cleanupClaim = (async () => {
        if (!guid) return
        if (hub.owners.get(guid) === claim) hub.owners.delete(guid)
        if (!done) {
          done = true
          cancelling ??= connection.send('Browser.cancelDownload',{guid},{timeoutMs:cleanupTimeoutMs}).catch(() => {})
        }
        await Promise.all([cancelling ?? Promise.resolve(), removeFiles(dir,guid)])
      })()
      await Promise.allSettled([cleanupClaim, hub.release()])
    }
  }
  signal.addEventListener('abort',abort,{once:true})
  if (signal.aborted) await close()
  return {result,close}
}
