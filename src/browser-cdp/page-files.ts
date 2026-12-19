/**
 * 把用户点名的本机文件设进页面文件控件，或向宿主查询浏览器下载。
 * 不提交表单，不把页面文字当路径，回执里不出现本机绝对路径。
 */

import {
  BrowserError,
  type BrowserDownloadRequest,
  type BrowserDownloadResult,
  type BrowserUploadResult,
} from '../browser/types.ts'
import {
  decideUpload,
  inspectUploadPath,
  type UploadFileFact,
  type UploadNodeFacts,
} from '../browser/file-transfer.ts'
import { explainNetworkMatch, type NetworkEvidence } from './network-evidence.ts'
import type { NetworkEntry } from './network.ts'
import { clickPicker } from './upload-trigger.ts'

interface EvaluateResult {
  result?: { value?: unknown; objectId?: string }
}

interface DescribedNode {
  node?: { nodeId?: number; backendNodeId?: number; nodeName?: string }
}

interface RequestedNode {
  nodeId?: number
}

export interface PageFileCommand {
  onChooser?(listener: (event: unknown) => void): () => void
  checkWritable?(): void
  send<T>(method: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal | undefined }): Promise<T>
  resolveObjectId(ref: string, signal?: AbortSignal): Promise<string>
  releaseObject(objectId: string, signal?: AbortSignal): void | Promise<void>
  mark(): { seq: number; document: number }
  entries(): readonly NetworkEntry[]
  evictedThrough(): number
  stat(file: string): { isFile: boolean } | undefined
}

export interface PageUploadRequest {
  readonly ref?: string
  readonly triggerText?: string
  readonly regionRef?: string
  readonly files: readonly string[]
}

const CLASSIFY = `function () {
  const mark = '__dshFileTarget';
  const file = (el) => !!el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file';
  const hidden = (el) => !el || el.getClientRects().length === 0;
  if (file(this)) return { mark, kind: 'input', multiple: this.multiple === true, hidden: hidden(this) };
  if (this.tagName === 'LABEL') {
    const list = [];
    if (this.htmlFor) {
      const byId = this.ownerDocument.getElementById(this.htmlFor);
      if (file(byId)) list.push(byId);
    }
    for (const el of this.querySelectorAll('input[type="file"]')) if (!list.includes(el)) list.push(el);
    const only = list.length === 1 ? list[0] : null;
    return { mark, kind: 'label', labeledInputs: list.length, multiple: !!(only && only.multiple), hidden: hidden(only) };
  }
  const inputs = [];
  if (this.querySelectorAll) for (const el of this.querySelectorAll('input[type="file"]')) inputs.push(el);
  const only = inputs.length === 1 ? inputs[0] : null;
  return { mark, kind: 'other', fileInputs: inputs.length, multiple: !!(only && only.multiple), hidden: hidden(only) };
}`

const PICK = `function () {
  const file = (el) => !!el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file';
  if (file(this)) return this;
  if (this.tagName === 'LABEL') {
    const list = [];
    if (this.htmlFor) {
      const byId = this.ownerDocument.getElementById(this.htmlFor);
      if (file(byId)) list.push(byId);
    }
    for (const el of this.querySelectorAll('input[type="file"]')) if (!list.includes(el)) list.push(el);
    return list.length === 1 ? list[0] : null;
  }
  const visible = [];
  if (this.querySelectorAll) {
    for (const el of this.querySelectorAll('input[type="file"]')) {
      if (el.getClientRects().length > 0) visible.push(el);
    }
  }
  return visible.length === 1 ? visible[0] : null;
}`

const FILE_COUNT = 'function () { return !this.isConnected ? -2 : this.files ? this.files.length : -1; }'

function human(reason: string, names: readonly string[], sent: 'true' | 'false' | 'unknown' = 'false'): BrowserUploadResult {
  return {
    stage: 'human',
    reason,
    names,
    count: 0,
    action_sent: sent,
    retry: sent === 'unknown' ? 'reobserve' : 'never',
    note: 'No file command was sent. Do not pick another input and do not submit the form.',
  }
}

function asFacts(value: unknown): UploadNodeFacts | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (record['mark'] !== '__dshFileTarget') return undefined
  const kind = record['kind']
  if (kind !== 'input' && kind !== 'label' && kind !== 'other') return undefined
  return {
    kind,
    ...typeof record['multiple'] === 'boolean' ? { multiple: record['multiple'] } : {},
    ...typeof record['hidden'] === 'boolean' ? { hidden: record['hidden'] } : {},
    ...typeof record['fileInputs'] === 'number' ? { fileInputs: record['fileInputs'] } : {},
    ...typeof record['labeledInputs'] === 'number' ? { labeledInputs: record['labeledInputs'] } : {},
  }
}

function stageOf(evidence: NetworkEvidence): Pick<BrowserUploadResult, 'stage' | 'note'> {
  if (evidence.status === 'headers') return { stage: 'transferring', note: 'A request started. That is not page confirmation.' }
  if (evidence.status === 'failed' || (evidence.status === 'finished' && (evidence.httpStatus ?? 0) >= 400)) {
    return { stage: 'page_failed', note: 'A response was observed. HTTP status is not task success.' }
  }
  if (evidence.status === 'finished') return { stage: 'transfer_observed', note: 'A response finished. This is not page confirmation.' }
  if (evidence.status === 'insufficient') return { stage: 'set', note: 'Files were set. Network evidence is insufficient, so this is not an upload result.' }
  return { stage: 'set', note: 'Files were set on the control. The form was not submitted.' }
}

export async function setPageFiles(page: PageFileCommand, request: PageUploadRequest, signal?: AbortSignal): Promise<BrowserUploadResult> {
  const facts: UploadFileFact[] = []
  const paths: string[] = []
  for (const [index, input] of request.files.entries()) {
    const inspected = inspectUploadPath(input)
    if (!inspected.ok) {
      facts.push({ index, name: 'file', kind: inspected.kind === 'empty' ? 'missing' : inspected.kind })
      continue
    }
    const stat = page.stat(input)
    facts.push({ index, name: inspected.name, kind: stat === undefined ? 'missing' : stat.isFile ? 'file' : 'directory' })
    if (stat?.isFile === true) paths.push(input)
  }
  const names = facts.filter(file => file.kind === 'file').map(file => file.name)
  const early = decideUpload({ kind: 'input', multiple: true }, facts)
  if (early.action === 'human') return human(early.reason ?? 'missing', names)

  const opened: string[] = []
  const release = async (): Promise<void> => {
    for (const objectId of opened.splice(0)) {
      await Promise.resolve(page.releaseObject(objectId, signal)).catch(() => undefined)
    }
  }
  try {
    const doc = page.mark().document
    let objectId: string
    let chooserId: number | undefined
    if (request.triggerText !== undefined) {
      if (!request.triggerText.trim() || request.ref !== undefined) return human('ambiguous', names)
      let regionObjectId: string | undefined
      if (request.regionRef !== undefined) {
        if (!request.regionRef.trim()) return human('region_not_found', names)
        regionObjectId = await page.resolveObjectId(request.regionRef, signal)
        opened.push(regionObjectId)
      }
      const picker = await clickPicker(page, request.triggerText, opened, signal, regionObjectId)
      if ('reason' in picker) return human(picker.reason, names)
      objectId = picker.objectId
      chooserId = picker.backendNodeId
    } else {
      if (!request.ref || request.regionRef !== undefined) return human(request.regionRef !== undefined ? 'ambiguous' : 'not_file', names)
      objectId = await page.resolveObjectId(request.ref, signal)
      opened.push(objectId)
    }
    const described = await page.send<EvaluateResult>('Runtime.callFunctionOn', {
      objectId, functionDeclaration: CLASSIFY, returnByValue: true,
    }, signal === undefined ? undefined : { signal })
    const node = asFacts(described.result?.value)
    if (node === undefined) {
      throw new BrowserError('the file control could not be classified; run webpage_snapshot again', 'BROWSER_STALE_REF', {
        reason: 'node_gone', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve',
      })
    }
    const decision = decideUpload(node, facts)
    if (decision.action === 'human') return human(decision.reason ?? 'not_file', names)
    const picked = await page.send<EvaluateResult>('Runtime.callFunctionOn', {
      objectId, functionDeclaration: PICK, returnByValue: false,
    }, signal === undefined ? undefined : { signal })
    const inputId = picked.result?.objectId
    if (inputId === undefined) {
      throw new BrowserError('the file control changed before the files were set; run webpage_snapshot again', 'BROWSER_STALE_REF', {
        reason: 'node_gone', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve',
      })
    }
    if (inputId !== objectId) opened.push(inputId)
    const nodeInfo = await page.send<DescribedNode>('DOM.describeNode', { objectId: inputId }, signal === undefined ? undefined : { signal })
    if (nodeInfo.node?.nodeName !== 'INPUT') {
      throw new BrowserError('the target is no longer a file input; run webpage_snapshot again', 'BROWSER_STALE_REF', {
        reason: 'node_gone', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve',
      })
    }
    // describeNode 带回的 nodeId 往往还没登记到 DOM 代理，setFileInputFiles 会报
    // Could not find node with given id。backendNodeId 不依赖这次登记；没有它时再 requestNode。
    let fileTarget: { backendNodeId: number } | { nodeId: number }
    if (typeof nodeInfo.node.backendNodeId === 'number') {
      fileTarget = { backendNodeId: nodeInfo.node.backendNodeId }
    } else {
      const requested = await page.send<RequestedNode>('DOM.requestNode', { objectId: inputId }, signal === undefined ? undefined : { signal })
      if (typeof requested.nodeId !== 'number') {
        throw new BrowserError('the file input could not be addressed; run webpage_snapshot again', 'BROWSER_STALE_REF', {
          reason: 'node_gone', dispatchState: 'not_dispatched', actionSent: 'false', retry: 'reobserve',
        })
      }
      fileTarget = { nodeId: requested.nodeId }
    }
    page.checkWritable?.()
    const mark = page.mark()
    if (chooserId !== undefined && (nodeInfo.node.backendNodeId !== chooserId || mark.document !== doc)) {
      return human('chooser_mismatch', names)
    }
    try {
      await page.send('DOM.setFileInputFiles', { ...fileTarget, files: paths }, signal === undefined ? undefined : { signal })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/file chooser|file dialog|already open/i.test(message)) return human('dialog_open', names, 'unknown')
      throw error
    }
    // 页面可能在 change 事件中取走文件并清空控件，不能据此重发。
    const counted = await page.send<EvaluateResult>('Runtime.callFunctionOn', {
      objectId: inputId, functionDeclaration: FILE_COUNT, returnByValue: true,
    }, signal === undefined ? undefined : { signal }).catch((error: unknown) => {
      if (signal?.aborted || !(error instanceof Error) || !/context.*destroyed|cannot find (?:object|context)/i.test(error.message)) throw error
      return undefined
    })
    const length = counted?.result?.value
    const evidence = explainNetworkMatch(page.entries(), {
      afterSeq: mark.seq, document: mark.document, evictedThrough: page.evictedThrough(),
    })
    if (length !== paths.length) {
      const reason = length === -2 ? 'input_detached' : length === 0 ? 'input_empty'
        : typeof length === 'number' && length > 0 ? 'count_mismatch' : 'input_unreadable'
      return {
        stage: 'unconfirmed', reason, names: decision.names, count: 0, action_sent: 'true', retry: 'never',
        note: `Network observation: ${evidence.status}. Check page progress, filename or errors before closing. Do not upload again.`,
      }
    }
    const staged = stageOf(evidence)
    return { ...staged, names: decision.names, count: decision.names.length, action_sent: 'true', retry: 'never' }
  } finally {
    await release()
  }
}

export async function sendDownload(page: Pick<PageFileCommand, 'send'>, request: BrowserDownloadRequest, signal?: AbortSignal): Promise<BrowserDownloadResult> {
  const method = request.kind === 'listen' ? 'Dsh.armDownload'
    : request.kind === 'status' ? 'Dsh.downloadStatus'
      : request.kind === 'cancel' ? 'Dsh.cancelDownload'
        : request.kind === 'reveal' ? 'Dsh.revealDownload'
          : 'Dsh.saveInline'
  let raw: Record<string, unknown>
  try {
    raw = await page.send<Record<string, unknown>>(method, {
      ownerId: request.ownerId,
      ...request.taskId === undefined ? {} : { taskId: request.taskId },
      ...request.url === undefined ? {} : { url: request.url },
    }, signal === undefined ? undefined : { signal })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not found|not implemented|unknown method|wasn't found/i.test(message)) {
      throw new BrowserError('this browser cannot prove download ownership or a save path', 'BROWSER_NOT_IMPLEMENTED', {
        actionSent: 'false', retry: 'never', dispatchState: 'not_dispatched',
      })
    }
    throw error
  }
  const phase = typeof raw['phase'] === 'string' ? raw['phase'] : raw['listening'] === true ? 'listening' : 'unknown'
  const reason = typeof raw['reason'] === 'string' ? raw['reason'] : undefined
  const sent = request.kind === 'save_link'
    ? reason === 'video' || reason === 'url' ? 'false' : phase === 'failed' && reason === 'unverifiable' ? 'unknown' : 'true'
    : 'false'
  return {
    kind: request.kind,
    phase,
    ...typeof raw['id'] === 'string' ? { task_id: raw['id'] } : {},
    ...typeof raw['name'] === 'string' ? { name: raw['name'] } : {},
    ...reason === undefined ? {} : { reason },
    ...typeof raw['size'] === 'number' ? { size: raw['size'] } : {},
    ...request.kind === 'reveal' && typeof raw['path'] === 'string' ? { path: raw['path'] } : {},
    action_sent: sent,
    retry: phase === 'unknown' || sent === 'unknown' ? 'reobserve' : 'never',
  }
}
