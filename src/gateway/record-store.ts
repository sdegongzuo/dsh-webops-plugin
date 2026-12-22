import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveInvocationStatus, resolveRawInvocationTab } from './event-projector.ts'
import type {
  GatewayArtifactRef,
  GatewayDispatchState,
  GatewayInvokeResponse,
} from './types.ts'
import { RECORD_INTENT_LIMIT, sanitizeEventUrl, sanitizeIntent, sanitizeSummary, sanitizeTabId, shortSessionId } from './events.ts'

export { RECORD_INTENT_LIMIT, sanitizeIntent }

export const RECORD_HEAD_VERSION = 1
export const RECORD_LEDGER_MAX_BYTES = 5 * 1024 * 1024
export const RECORD_LEDGER_MAX_LINES = 2000
export const RECORD_LEDGER_KEEP = 2
// 内存保留量必须覆盖活动账本与全部轮转备份，否则 LOD1 会在轮转/重启后丢掉仍在盘上的历史。
export const RECORD_MEMORY_ENTRIES = RECORD_LEDGER_MAX_LINES * (RECORD_LEDGER_KEEP + 1)
export const RECORD_TAB_LIMIT = 64
export const RECORD_LOD0_DEFAULT_LIMIT = 20

export interface RecordLastAction {
  readonly time: number
  readonly requestId?: string
  readonly tool: string
  readonly summary: string
  readonly status: string
  readonly errorCode?: string
}

export interface RecordTabHead {
  readonly tab: string
  readonly origin?: string
  readonly title?: string
  readonly leaseOwner?: string
  readonly humanTakeover: boolean
  readonly intent?: string
  readonly lastActions: readonly RecordLastAction[]
  readonly updatedAt: number
}

export interface RecordArtifact {
  readonly artifactId: string
  readonly name: string
  readonly mime: string
  readonly bytes: number
  readonly sha256: string
  readonly path?: string
}

export interface RecordLedgerEntry {
  readonly eventId: string
  readonly time: number
  readonly requestId?: string
  readonly tab: string
  readonly sessionShort: string
  readonly source: string
  readonly tool: string
  readonly summary: string
  readonly status: string
  readonly dispatchState?: GatewayDispatchState
  readonly durationMs?: number
  readonly errorCode?: string
  readonly resultId?: string
  readonly intent?: string
  readonly origin?: string
  readonly title?: string
  readonly artifactIds: readonly string[]
}

export interface RecordHeadFile {
  readonly version: 1
  readonly instanceId: string
  readonly updatedAt: number
  readonly tabs: Readonly<Record<string, RecordTabHead>>
}

export interface RecordLod0Action {
  readonly time: number
  readonly tool: string
  readonly summary?: string
  readonly status: string
  readonly errorCode?: string
}

export interface RecordLod0Tab {
  readonly tab: string
  readonly origin?: string
  readonly title?: string
  readonly leaseOwner?: string
  readonly humanTakeover?: true
  readonly intent?: string
  readonly lastActions: readonly RecordLod0Action[]
  readonly updatedAt: number
}

export interface RecordLod0 {
  readonly action: 'records'
  readonly lod: 0
  readonly instanceId: string
  readonly updatedAt: number
  readonly total: number
  readonly tabs: readonly RecordLod0Tab[]
}

export interface RecordLod1 {
  readonly action: 'records'
  readonly lod: 1
  readonly instanceId: string
  readonly updatedAt: number
  readonly total: number
  readonly entries: readonly RecordLedgerEntry[]
  readonly artifacts: readonly Omit<RecordArtifact, 'path'>[]
}

export interface RecordLod2 {
  readonly action: 'records'
  readonly lod: 2
  readonly instanceId: string
  readonly updatedAt: number
  readonly artifact?: RecordArtifact & { readonly exists: boolean }
  readonly result_id?: string
  readonly offset?: number
  readonly total_chars?: number
  readonly chunk?: string
  readonly next_offset?: number
  readonly unavailable?: boolean
  readonly error?: { readonly code: string; readonly message: string }
}

function clipCodePoints(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length <= limit ? text : chars.slice(0, limit).join('')
}

function cleanText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** 去掉 query、fragment 与凭据，只保留 origin + pathname。 */
export function sanitizeRecordUrl(input: unknown): string | undefined {
  return sanitizeEventUrl(input)
}

export function sanitizeRecordTitle(input: unknown): string | undefined {
  return sanitizeIntent(input)
}

export function artifactIdOf(artifact: { name: string; mime: string; sha256: string }): string {
  const seed = artifact.sha256.length > 0
    ? artifact.sha256
    : createHash('sha256').update(`${artifact.name}:${artifact.mime}`).digest('hex')
  return `art_${seed.slice(0, 16)}`
}

export function toRecordArtifact(ref: GatewayArtifactRef): RecordArtifact {
  const name = clipCodePoints(cleanText(ref.name), 120) || 'artifact'
  const mime = /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/u.test(ref.mime) ? ref.mime : 'application/octet-stream'
  const sha256 = /^[a-f0-9]{64}$/iu.test(ref.sha256) ? ref.sha256.toLowerCase() : createHash('sha256').update(ref.sha256).digest('hex')
  return {
    artifactId: artifactIdOf({ name, mime, sha256 }),
    name,
    mime,
    bytes: Number.isFinite(ref.bytes) && ref.bytes >= 0 ? Math.floor(ref.bytes) : 0,
    sha256,
    path: ref.path,
  }
}

export interface GatewayResultReader {
  read(resultId: string, offset: number, limit: number): Record<string, unknown>
}

let activeRecordStore: GatewayRecordStore | undefined
let activeResultReader: GatewayResultReader | undefined

export function setActiveRecordStore(store: GatewayRecordStore | undefined): void {
  activeRecordStore = store
}

export function getActiveRecordStore(): GatewayRecordStore | undefined {
  return activeRecordStore
}

export function setGatewayResultReader(reader: GatewayResultReader | undefined): void {
  activeResultReader = reader
}

export function getGatewayResultReader(): GatewayResultReader | undefined {
  return activeResultReader
}

function isTabHead(value: unknown): value is RecordTabHead {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record['tab'] === 'string' && typeof record['updatedAt'] === 'number'
    && Array.isArray(record['lastActions'])
}

/** LOD0/1/2 持久化 Record System：head.json 原子替换，ledger.jsonl 追加并在超限时轮转保留最近 2 份。 */
export class GatewayRecordStore {
  readonly root: string
  private readonly headPath: string
  private readonly ledgerPath: string
  private head: RecordHeadFile
  private ledger: RecordLedgerEntry[] = []
  private ledgerLines = 0
  private ledgerBytes = 0
  private sequence = 0
  private readonly artifacts = new Map<string, RecordArtifact>()
  private readonly now: () => number
  private readonly resultReader: GatewayResultReader | undefined
  private readonly asyncHead: boolean
  private headDirty = false
  private headGen = 0
  // 只有 rename 成功落盘后才推进；异步写入挂起期间 headDirty 已提前清零，flush 需靠代次判断是否真的写过。
  private headFlushedGen = 0
  private headTimer: ReturnType<typeof setTimeout> | undefined
  private headWriteChain: Promise<void> = Promise.resolve()
  private rotatedCounts: number[] = []
  private readonly entryArtifacts = new Map<string, readonly RecordArtifact[]>()

  constructor(options: {
    readonly dataRoot: string
    readonly instanceId: string
    readonly now?: () => number
    readonly resultReader?: GatewayResultReader
    readonly asyncHead?: boolean
  }) {
    this.now = options.now ?? (() => Date.now())
    this.resultReader = options.resultReader
    this.asyncHead = options.asyncHead === true
    this.root = join(options.dataRoot, 'records', options.instanceId)
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    this.headPath = join(this.root, 'head.json')
    this.ledgerPath = join(this.root, 'ledger.jsonl')
    this.head = this.loadHead(options.instanceId)
    this.loadLedger()
  }

  private loadHead(instanceId: string): RecordHeadFile {
    try {
      const parsed = JSON.parse(readFileSync(this.headPath, 'utf8')) as Record<string, unknown>
      if (parsed['version'] === RECORD_HEAD_VERSION && parsed['tabs'] !== null && typeof parsed['tabs'] === 'object') {
        const tabs: Record<string, RecordTabHead> = {}
        for (const [key, value] of Object.entries(parsed['tabs'] as Record<string, unknown>)) {
          if (!isTabHead(value)) continue
          tabs[key] = {
            tab: value.tab,
            ...(typeof value.origin === 'string' ? { origin: value.origin } : {}),
            ...(typeof value.title === 'string' ? { title: value.title } : {}),
            ...(typeof value.leaseOwner === 'string' ? { leaseOwner: value.leaseOwner } : {}),
            humanTakeover: value.humanTakeover === true,
            ...(typeof value.intent === 'string' ? { intent: value.intent } : {}),
            lastActions: value.lastActions.filter((item): item is RecordLastAction => item !== null && typeof item === 'object'),
            updatedAt: value.updatedAt,
          }
        }
        return {
          version: RECORD_HEAD_VERSION,
          instanceId,
          updatedAt: typeof parsed['updatedAt'] === 'number' ? parsed['updatedAt'] : this.now(),
          tabs,
        }
      }
    } catch { }
    return { version: RECORD_HEAD_VERSION, instanceId, updatedAt: this.now(), tabs: {} }
  }

  private loadLedger(): void {
    this.ledger = []
    this.ledgerLines = 0
    this.ledgerBytes = 0
    this.rotatedCounts = []
    this.entryArtifacts.clear()
    this.artifacts.clear()
    const seen = new Set<string>()
    const files = [
      ...Array.from({ length: RECORD_LEDGER_KEEP }, (_value, index) => `${this.ledgerPath}.${String(RECORD_LEDGER_KEEP - index)}`),
      this.ledgerPath,
    ]
    for (const file of files) {
      let content = ''
      try {
        content = readFileSync(file, 'utf8')
        if (file === this.ledgerPath) this.ledgerBytes = statSync(file).size
      } catch {
        continue
      }
      const active = file === this.ledgerPath
      let fileAccepted = 0
      for (const line of content.split(/\r?\n/u)) {
        if (line.trim() === '') continue
        if (active) this.ledgerLines += 1
        try {
          const parsed = JSON.parse(line) as RecordLedgerEntry
          if (typeof parsed.eventId !== 'string' || typeof parsed.time !== 'number' || typeof parsed.tool !== 'string') continue
          if (seen.has(parsed.eventId)) continue
          seen.add(parsed.eventId)
          this.ledger.push(parsed)
          fileAccepted += 1
          this.indexArtifactsFromEntry(parsed)
        } catch { }
      }
      if (!active) this.rotatedCounts.push(fileAccepted)
    }
    this.trimLedgerMemory()
  }

  private trimLedgerMemory(): void {
    if (this.ledger.length <= RECORD_MEMORY_ENTRIES) return
    const overflow = this.ledger.length - RECORD_MEMORY_ENTRIES
    const evicted = this.ledger.splice(0, overflow)
    for (const entry of evicted) this.entryArtifacts.delete(entry.eventId)
    let remaining = overflow
    while (remaining > 0 && this.rotatedCounts.length > 0) {
      const head = this.rotatedCounts[0]!
      if (head <= remaining) {
        remaining -= head
        this.rotatedCounts.shift()
      } else {
        this.rotatedCounts[0] = head - remaining
        remaining = 0
      }
    }
    this.rebuildArtifactIndex()
  }

  private rebuildArtifactIndex(): void {
    this.artifacts.clear()
    for (const entry of this.ledger) {
      const items = this.entryArtifacts.get(entry.eventId)
      if (items === undefined) continue
      for (const item of items) this.artifacts.set(item.artifactId, item)
    }
  }

  private indexArtifactsFromEntry(entry: RecordLedgerEntry): void {
    const raw = entry as unknown as Record<string, unknown>
    if (!Array.isArray(raw['artifacts'])) return
    const list: RecordArtifact[] = []
    for (const candidate of raw['artifacts']) {
      if (candidate === null || typeof candidate !== 'object') continue
      const item = candidate as RecordArtifact
      if (typeof item.artifactId === 'string') {
        list.push(item)
        this.artifacts.set(item.artifactId, item)
      }
    }
    if (list.length > 0) this.entryArtifacts.set(entry.eventId, list)
  }

  private saveHead(): void {
    this.head = { ...this.head, updatedAt: this.now() }
    this.headGen += 1
    if (this.asyncHead) {
      this.headDirty = true
      if (this.headTimer !== undefined) return
      this.headTimer = setTimeout(() => {
        this.headTimer = undefined
        if (!this.headDirty) return
        this.headDirty = false
        const gen = this.headGen
        const snapshot = JSON.stringify(this.head)
        this.headWriteChain = this.headWriteChain
          .then(() => this.writeHeadAsync(snapshot, gen))
          .catch(() => undefined)
      }, 50)
      this.headTimer.unref?.()
      return
    }
    this.writeHeadSync(JSON.stringify(this.head), this.headGen)
  }

  private writeHeadSync(payload: string, gen: number): void {
    const temp = `${this.headPath}.${randomBytes(5).toString('hex')}.tmp`
    try {
      writeFileSync(temp, payload, { mode: 0o600 })
      try {
        renameSync(temp, this.headPath)
      } catch {
        try { unlinkSync(this.headPath) } catch { }
        renameSync(temp, this.headPath)
      }
      this.headFlushedGen = Math.max(this.headFlushedGen, gen)
    } catch (error) {
      try { unlinkSync(temp) } catch { }
      throw error
    }
  }

  private async writeHeadAsync(payload: string, gen: number): Promise<void> {
    if (gen !== this.headGen) return
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    if (gen !== this.headGen) return
    const temp = `${this.headPath}.${randomBytes(5).toString('hex')}.tmp`
    try {
      await writeFile(temp, payload, { mode: 0o600 })
      // 落盘期间若 flush() 或更新代次已写入，放弃重命名避免旧快照覆盖新 head.json。
      if (gen !== this.headGen) {
        try { await unlink(temp) } catch { }
        return
      }
      try {
        await rename(temp, this.headPath)
      } catch {
        if (gen !== this.headGen) {
          try { await unlink(temp) } catch { }
          return
        }
        try { await unlink(this.headPath) } catch { }
        await rename(temp, this.headPath)
      }
      this.headFlushedGen = Math.max(this.headFlushedGen, gen)
      // await rename 期间 flush/新代次可能已写入更新快照；旧 rename 若晚到完成，需用当前代次修复盘上文件。
      if (gen !== this.headGen) {
        try { this.writeHeadSync(JSON.stringify(this.head), this.headGen) } catch { }
      }
    } catch {
      try { await unlink(temp) } catch { }
    }
  }

  /** 在进程关闭前同步冲刷待落盘的 head.json，避免异步防抖窗口内丢状态或被旧写入覆盖。 */
  flush(): void {
    if (this.headTimer !== undefined) {
      clearTimeout(this.headTimer)
      this.headTimer = undefined
    }
    if (!this.headDirty && this.headFlushedGen >= this.headGen) return
    this.headDirty = false
    this.headGen += 1
    const gen = this.headGen
    try {
      this.writeHeadSync(JSON.stringify(this.head), gen)
    } catch { }
  }

  private appendLedger(entry: RecordLedgerEntry, artifacts: readonly RecordArtifact[]): void {
    const line = JSON.stringify({ ...entry, artifacts }) + '\n'
    appendFileSync(this.ledgerPath, line, { mode: 0o600 })
    this.ledgerLines += 1
    this.ledgerBytes += Buffer.byteLength(line)
    this.ledger.push(entry)
    if (artifacts.length > 0) {
      this.entryArtifacts.set(entry.eventId, artifacts)
      for (const artifact of artifacts) this.artifacts.set(artifact.artifactId, artifact)
    }
    this.trimLedgerMemory()
    if (this.ledgerLines > RECORD_LEDGER_MAX_LINES || this.ledgerBytes > RECORD_LEDGER_MAX_BYTES) this.rotateLedger()
  }

  private rotateLedger(): void {
    for (let index = RECORD_LEDGER_KEEP; index >= 1; index--) {
      const target = `${this.ledgerPath}.${String(index)}`
      const source = index === 1 ? this.ledgerPath : `${this.ledgerPath}.${String(index - 1)}`
      try {
        if (index === RECORD_LEDGER_KEEP) {
          try { unlinkSync(target) } catch { }
        }
        if (existsSync(source)) renameSync(source, target)
      } catch { }
    }
    try { unlinkSync(this.ledgerPath) } catch { }
    const activeCount = Math.max(0, this.ledger.length - this.rotatedCounts.reduce((sum, n) => sum + n, 0))
    this.rotatedCounts.push(activeCount)
    this.ledgerLines = 0
    this.ledgerBytes = 0
    // 轮转直接在内存按备份边界裁掉已淘汰的 .2 条目并重建产物索引，避免同步全量重读盘上 6000 行。
    let evictedAny = false
    while (this.rotatedCounts.length > RECORD_LEDGER_KEEP) {
      const drop = this.rotatedCounts.shift() ?? 0
      if (drop > 0) {
        const removed = this.ledger.splice(0, drop)
        for (const item of removed) this.entryArtifacts.delete(item.eventId)
        evictedAny = true
      }
    }
    if (evictedAny) this.rebuildArtifactIndex()
  }

  private normalizeTab(tabId: unknown): string {
    return sanitizeTabId(tabId)
  }

  private touchTab(tabId: unknown, patch: {
    origin?: string | undefined
    title?: string | undefined
    leaseOwner?: string | undefined
    humanTakeover?: boolean
    intent?: string
    prependAction?: RecordLastAction
  }): RecordTabHead | undefined {
    const tab = this.normalizeTab(tabId)
    if (tab === '-') return undefined
    const existing = this.head.tabs[tab]
    const now = this.now()
    const lastActions = patch.prependAction === undefined
      ? existing?.lastActions ?? []
      : [patch.prependAction, ...(existing?.lastActions ?? [])].slice(0, 3)
    const next: RecordTabHead = {
      tab,
      ...(patch.origin !== undefined ? { origin: patch.origin } : existing?.origin === undefined ? {} : { origin: existing.origin }),
      ...(patch.title !== undefined ? { title: patch.title } : existing?.title === undefined ? {} : { title: existing.title }),
      ...(patch.leaseOwner !== undefined ? { leaseOwner: patch.leaseOwner } : existing?.leaseOwner === undefined ? {} : { leaseOwner: existing.leaseOwner }),
      humanTakeover: patch.humanTakeover ?? existing?.humanTakeover ?? false,
      ...(patch.intent !== undefined ? { intent: patch.intent } : existing?.intent === undefined ? {} : { intent: existing.intent }),
      lastActions,
      updatedAt: now,
    }
    const tabs: Record<string, RecordTabHead> = { ...this.head.tabs, [tab]: next }
    const keys = Object.keys(tabs)
    if (keys.length > RECORD_TAB_LIMIT) {
      const oldest = keys
        .map(key => ({ key, updatedAt: tabs[key]!.updatedAt }))
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, keys.length - RECORD_TAB_LIMIT)
      for (const item of oldest) delete tabs[item.key]
    }
    this.head = { ...this.head, tabs }
    this.saveHead()
    return next
  }

  setIntent(tabId: unknown, intent: unknown, meta?: { leaseOwner?: string }): void {
    const clean = sanitizeIntent(intent)
    if (clean === undefined) return
    this.touchTab(tabId, { intent: clean, ...(meta?.leaseOwner === undefined ? {} : { leaseOwner: meta.leaseOwner }) })
  }

  setTabState(input: {
    tabId: unknown
    humanTakeover?: boolean
    origin?: unknown
    title?: unknown
    leaseOwner?: string
  }): void {
    const origin = input.origin === undefined ? undefined : sanitizeRecordUrl(input.origin)
    const title = input.title === undefined ? undefined : sanitizeRecordTitle(input.title)
    this.touchTab(input.tabId, {
      ...(input.humanTakeover === undefined ? {} : { humanTakeover: input.humanTakeover }),
      ...(origin === undefined ? {} : { origin }),
      ...(title === undefined ? {} : { title }),
      ...(input.leaseOwner === undefined ? {} : { leaseOwner: input.leaseOwner }),
    })
  }

  recordAction(input: {
    readonly tool: string
    readonly args?: Readonly<Record<string, unknown>>
    readonly summary?: string
    readonly tabId?: unknown
    readonly requestId?: string
    readonly sessionShort?: string
    readonly source?: string
    readonly status: string
    readonly dispatchState?: GatewayDispatchState
    readonly time?: number
    readonly durationMs?: number
    readonly errorCode?: string
    readonly resultId?: string
    readonly intent?: string
    readonly origin?: string
    readonly title?: string
    readonly leaseOwner?: string
    readonly artifacts?: readonly RecordArtifact[]
  }): RecordLedgerEntry {
    const time = input.time ?? this.now()
    const tab = this.normalizeTab(input.tabId)
    const tool = input.tool.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 48) || 'unknown'
    const summary = clipCodePoints(cleanText(input.summary ?? (input.args === undefined ? tool : sanitizeSummary(tool, input.args))), 160)
    const cleanIntent = sanitizeIntent(input.intent)
    const origin = input.origin === undefined ? undefined : sanitizeRecordUrl(input.origin)
    const title = input.title === undefined ? undefined : sanitizeRecordTitle(input.title)
    const artifacts = input.artifacts ?? []
    const eventId = `rec_${time.toString(36)}_${(++this.sequence).toString(36)}_${randomBytes(3).toString('hex')}`
    const entry: RecordLedgerEntry = {
      eventId,
      time,
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      tab,
      sessionShort: (input.sessionShort ?? shortSessionId(tool)).slice(0, 8),
      source: clipCodePoints(cleanText(input.source ?? 'DSH'), 32),
      tool,
      summary,
      status: input.status,
      ...(input.dispatchState === undefined ? {} : { dispatchState: input.dispatchState }),
      ...(input.durationMs === undefined ? {} : { durationMs: Math.max(0, Math.round(input.durationMs)) }),
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
      ...(input.resultId === undefined ? {} : { resultId: input.resultId }),
      ...(cleanIntent === undefined ? {} : { intent: cleanIntent }),
      ...(origin === undefined ? {} : { origin }),
      ...(title === undefined ? {} : { title }),
      artifactIds: artifacts.map(artifact => artifact.artifactId),
    }
    this.appendLedger(entry, artifacts)
    if (tab !== '-') {
      const action: RecordLastAction = {
        time,
        ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        tool,
        summary,
        status: input.status,
        ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
      }
      this.touchTab(tab, {
        ...(cleanIntent === undefined ? {} : { intent: cleanIntent }),
        ...(origin === undefined ? {} : { origin }),
        ...(title === undefined ? {} : { title }),
        ...(input.leaseOwner === undefined ? {} : { leaseOwner: input.leaseOwner }),
        prependAction: action,
      })
    }
    return entry
  }

  recordInvocation(input: {
    readonly tool: string
    readonly args: Readonly<Record<string, unknown>>
    readonly response: GatewayInvokeResponse
    readonly requestId: string
    readonly sessionShort: string
    readonly source: string
    readonly tabId?: string
    readonly leaseOwner?: string
    readonly durationMs?: number
    readonly time?: number
  }): RecordLedgerEntry {
    const response = input.response
    const data = response.data !== null && typeof response.data === 'object'
      ? response.data as Record<string, unknown>
      : undefined
    const tabId = input.tabId ?? resolveRawInvocationTab(input.args, data)
    const resultId = data !== undefined && typeof data['result_id'] === 'string' ? data['result_id'] : undefined
    const url = typeof input.args['url'] === 'string' ? input.args['url'] : data !== undefined && typeof data['url'] === 'string' ? data['url'] : undefined
    const title = data !== undefined && typeof data['title'] === 'string' ? data['title'] : undefined
    const intent = sanitizeIntent(input.args['intent'])
    const artifacts = (response.artifacts ?? []).map(toRecordArtifact)
    const status = resolveInvocationStatus(response)
    return this.recordAction({
      tool: input.tool,
      args: input.args,
      tabId,
      requestId: input.requestId,
      sessionShort: input.sessionShort,
      source: input.source,
      status,
      dispatchState: response.dispatchState,
      ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
      ...(input.time === undefined ? {} : { time: input.time }),
      ...(response.error === undefined ? {} : { errorCode: response.error.code }),
      ...(resultId === undefined ? {} : { resultId }),
      ...(intent === undefined ? {} : { intent }),
      ...(url === undefined ? {} : { origin: url }),
      ...(title === undefined ? {} : { title }),
      ...(input.leaseOwner === undefined ? {} : { leaseOwner: input.leaseOwner }),
      artifacts,
    })
  }

  readLod0(options: { readonly tab?: string; readonly query?: string; readonly limit?: number } = {}): RecordLod0 {
    let tabs = Object.values(this.head.tabs).slice()
    if (options.tab !== undefined) {
      const key = this.normalizeTab(options.tab)
      tabs = tabs.filter(tab => tab.tab === key)
    }
    const query = options.query?.trim().toLowerCase()
    if (query !== undefined && query.length > 0) {
      tabs = tabs.filter(tab => {
        const last = tab.lastActions[0]
        const hay = [tab.tab, tab.origin, tab.title, tab.intent, tab.leaseOwner, last?.tool, last?.summary, last?.errorCode]
          .filter((item): item is string => typeof item === 'string' && item.length > 0)
          .join(' ')
          .toLowerCase()
        return hay.includes(query)
      })
    }
    tabs.sort((a, b) => b.updatedAt - a.updatedAt)
    const total = tabs.length
    const limitRaw = options.limit ?? RECORD_LOD0_DEFAULT_LIMIT
    const limit = Number.isFinite(limitRaw) ? Math.max(0, Math.min(RECORD_TAB_LIMIT, Math.floor(limitRaw))) : RECORD_LOD0_DEFAULT_LIMIT
    const slimTabs: RecordLod0Tab[] = tabs.slice(0, limit).map(tab => {
      const lastActions: RecordLod0Action[] = tab.lastActions.slice(0, 1).map(action => ({
        time: action.time,
        tool: action.tool,
        ...(action.summary && action.summary !== action.tool ? { summary: action.summary } : {}),
        status: action.status,
        ...(action.errorCode === undefined ? {} : { errorCode: action.errorCode }),
      }))
      return {
        tab: tab.tab,
        ...(tab.origin === undefined ? {} : { origin: tab.origin }),
        ...(tab.title === undefined ? {} : { title: tab.title }),
        ...(tab.leaseOwner === undefined ? {} : { leaseOwner: tab.leaseOwner }),
        ...(tab.humanTakeover ? { humanTakeover: true } : {}),
        ...(tab.intent === undefined ? {} : { intent: tab.intent }),
        lastActions,
        updatedAt: tab.updatedAt,
      }
    })
    return {
      action: 'records',
      lod: 0,
      instanceId: this.head.instanceId,
      updatedAt: this.head.updatedAt,
      total,
      tabs: slimTabs,
    }
  }

  readLod1(options: {
    readonly tab?: string
    readonly sessionShort?: string
    readonly status?: string
    readonly tool?: string
    readonly query?: string
    readonly since?: number
    readonly limit?: number
  } = {}): RecordLod1 {
    const tab = options.tab === undefined ? undefined : this.normalizeTab(options.tab)
    const query = options.query?.trim().toLowerCase()
    const hasQuery = query !== undefined && query.length > 0
    const isFiltered = tab !== undefined
      || options.sessionShort !== undefined
      || options.status !== undefined
      || options.tool !== undefined
      || options.since !== undefined
      || hasQuery
    const filtered = this.ledger.filter(entry => {
      if (tab !== undefined && entry.tab !== tab) return false
      if (options.sessionShort !== undefined && entry.sessionShort !== options.sessionShort) return false
      if (options.status !== undefined && entry.status !== options.status) return false
      if (options.tool !== undefined && entry.tool !== options.tool) return false
      if (options.since !== undefined && entry.time < options.since) return false
      if (hasQuery) {
        const hay = [entry.tab, entry.tool, entry.summary, entry.origin, entry.title, entry.intent, entry.errorCode, entry.source, entry.sessionShort]
          .filter((item): item is string => typeof item === 'string' && item.length > 0)
          .join(' ')
          .toLowerCase()
        if (!hay.includes(query!)) return false
      }
      return true
    })
    const limitRaw = options.limit ?? 50
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50
    const entries = filtered.slice(-limit).reverse()
    const artifactList = isFiltered
      ? [...new Set(entries.flatMap(entry => entry.artifactIds))]
        .map(id => this.artifacts.get(id))
        .filter((item): item is RecordArtifact => item !== undefined)
      : [...this.artifacts.values()]
    const artifacts = artifactList.map(({ path: _path, ...index }) => index)
    return {
      action: 'records',
      lod: 1,
      instanceId: this.head.instanceId,
      updatedAt: this.head.updatedAt,
      total: filtered.length,
      entries,
      artifacts,
    }
  }

  readLod2(options: {
    readonly artifactId?: string
    readonly result_id?: string
    readonly offset?: number
    readonly limit?: number
  }): RecordLod2 {
    const base = { action: 'records' as const, lod: 2 as const, instanceId: this.head.instanceId, updatedAt: this.now() }
    if (options.artifactId !== undefined) {
      const artifact = this.artifacts.get(options.artifactId)
      if (artifact === undefined) {
        return { ...base, error: { code: 'GATEWAY_RECORD_ARTIFACT_NOT_FOUND', message: '未找到该产物索引，可能已过期或被轮转清理。' } }
      }
      return { ...base, artifact: { ...artifact, exists: artifact.path === undefined ? false : existsSync(artifact.path) } }
    }
    if (options.result_id !== undefined) {
      const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset ?? 0)) : 0
      const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(32768, Math.floor(options.limit ?? 12000))) : 12000
      const reader = this.resultReader ?? activeResultReader
      if (reader === undefined) {
        return { ...base, result_id: options.result_id, unavailable: true, error: { code: 'GATEWAY_RECORD_RESULT_UNAVAILABLE', message: '当前进程没有可用的 execute 结果缓存。' } }
      }
      try {
        const page = reader.read(options.result_id, offset, limit)
        return { ...base, ...page } as RecordLod2
      } catch (error) {
        return {
          ...base,
          result_id: options.result_id,
          error: {
            code: 'GATEWAY_RECORD_RESULT_UNAVAILABLE',
            message: error instanceof Error ? error.message : String(error),
          },
        }
      }
    }
    return { ...base, error: { code: 'GATEWAY_RECORD_INVALID_QUERY', message: 'LOD 2 需要 result_id 加 offset，或提供 artifactId。' } }
  }

  artifact(artifactId: string): RecordArtifact | undefined {
    return this.artifacts.get(artifactId)
  }

  headSnapshot(): RecordHeadFile {
    return this.head
  }
}
