import { BrowserError, type BrowserKeyModifier } from '../browser/types.ts'
import { type AxNode, DEFAULT_SNAPSHOT_LIMITS, type BoxRect } from './snapshot.ts'
import { DEFAULT_P2_LIMIT, MAX_P2_LIMIT, EXECUTE_MAX_RESULT_CHARS } from './provider-config.ts'
import type { LayoutMetricsResult } from './provider-session.ts'

export function rejectFill(kind: unknown): BrowserError {
  const reason = kind === 'disabled'
    ? 'the control is disabled'
    : kind === 'readonly'
      ? 'the control is read-only'
      : kind === 'maxlength'
        ? 'the text is longer than the control maxlength (UTF-16 code units)'
        : 'the target does not accept text'
  return new BrowserError(
    `webpage_interact action=fill was not dispatched: ${reason}. The current value was left unchanged, and no input or change event was sent.`,
    'BROWSER_FILL_REJECTED',
    { dispatchState: 'not_dispatched', actionSent: 'false', retry: 'never' },
  )
}

const SPACE_KEY = { key: ' ', code: 'Space', virtualKeyCode: 32, text: ' ' }

export function boxIntersectsViewport(box: {
  x: number; y: number; width: number; height: number; viewportWidth?: number; viewportHeight?: number
}): boolean {
  if (box.viewportWidth === undefined || box.viewportHeight === undefined) return true
  return box.x < box.viewportWidth && box.x + box.width > 0
    && box.y < box.viewportHeight && box.y + box.height > 0
}

const CENTER_TOLERANCE_PX = 16

export function boxCenteredInViewport(box: {
  x: number; y: number; width: number; height: number; viewportWidth?: number; viewportHeight?: number
}): boolean | undefined {
  const vw = box.viewportWidth
  const vh = box.viewportHeight
  if (vw === undefined || vh === undefined || vw <= 0 || vh <= 0) return undefined
  const centredX = box.width >= vw
    ? box.x <= 0 && box.x + box.width >= vw
    : Math.abs(box.x + box.width / 2 - vw / 2) <= CENTER_TOLERANCE_PX
  const centredY = box.height >= vh
    ? box.y <= 0 && box.y + box.height >= vh
    : Math.abs(box.y + box.height / 2 - vh / 2) <= CENTER_TOLERANCE_PX
  return centredX && centredY
}

export function sleepForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

const KNOWN_KEYS: ReadonlyMap<string, { key: string; code: string; virtualKeyCode: number; text?: string }> = new Map([
  ['Enter', { key: 'Enter', code: 'Enter', virtualKeyCode: 13, text: '\r' }],
  ['Tab', { key: 'Tab', code: 'Tab', virtualKeyCode: 9 }],
  ['Escape', { key: 'Escape', code: 'Escape', virtualKeyCode: 27 }],
  ['Backspace', { key: 'Backspace', code: 'Backspace', virtualKeyCode: 8 }],
  ['Delete', { key: 'Delete', code: 'Delete', virtualKeyCode: 46 }],
  ['ArrowUp', { key: 'ArrowUp', code: 'ArrowUp', virtualKeyCode: 38 }],
  ['ArrowDown', { key: 'ArrowDown', code: 'ArrowDown', virtualKeyCode: 40 }],
  ['ArrowLeft', { key: 'ArrowLeft', code: 'ArrowLeft', virtualKeyCode: 37 }],
  ['ArrowRight', { key: 'ArrowRight', code: 'ArrowRight', virtualKeyCode: 39 }],
  ['Home', { key: 'Home', code: 'Home', virtualKeyCode: 36 }],
  ['End', { key: 'End', code: 'End', virtualKeyCode: 35 }],
  ['PageUp', { key: 'PageUp', code: 'PageUp', virtualKeyCode: 33 }],
  ['PageDown', { key: 'PageDown', code: 'PageDown', virtualKeyCode: 34 }],
  [' ', SPACE_KEY],
  ['Space', SPACE_KEY],
])

export function describeKey(key: string): { key: string; code: string; virtualKeyCode: number; text?: string } {
  const known = KNOWN_KEYS.get(key)
  if (known !== undefined) return known
  if (key.length === 1 && key.charCodeAt(0) >= 32) {
    return {
      key,
      code: `Key${key.toUpperCase()}`,
      virtualKeyCode: key.toUpperCase().charCodeAt(0),
      text: key,
    }
  }
  throw new BrowserError(
    `unsupported key "${key}"; use a named key (Enter, Tab, Escape, Backspace, Delete, `
    + 'ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, Space) or a single character',
    'BROWSER_PROTOCOL_ERROR',
  )
}

export interface KeyModifierSpec {
  readonly modifier: BrowserKeyModifier
  readonly key: string
  readonly code: string
  readonly virtualKeyCode: number
  readonly bit: number
}

const MODIFIER_SPECS: Readonly<Record<BrowserKeyModifier, KeyModifierSpec>> = {
  Alt: { modifier: 'Alt', key: 'Alt', code: 'AltLeft', virtualKeyCode: 18, bit: 1 },
  Control: { modifier: 'Control', key: 'Control', code: 'ControlLeft', virtualKeyCode: 17, bit: 2 },
  Meta: { modifier: 'Meta', key: 'Meta', code: 'MetaLeft', virtualKeyCode: 91, bit: 4 },
  Shift: { modifier: 'Shift', key: 'Shift', code: 'ShiftLeft', virtualKeyCode: 16, bit: 8 },
}

const EDIT_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  a: ['selectAll'],
  c: ['copy'],
  v: ['paste'],
  x: ['cut'],
  z: ['undo'],
}

export function normalizeModifiers(modifiers?: readonly BrowserKeyModifier[]): { list: KeyModifierSpec[]; mask: number } {
  if (modifiers === undefined || modifiers.length === 0) return { list: [], mask: 0 }
  const seen = new Set<BrowserKeyModifier>()
  const list: KeyModifierSpec[] = []
  let mask = 0
  for (const mod of modifiers) {
    const spec = MODIFIER_SPECS[mod]
    if (spec === undefined || seen.has(mod)) continue
    seen.add(mod)
    list.push(spec)
    mask |= spec.bit
  }
  return { list, mask }
}

export function commandForShortcut(key: string, modifiers?: readonly BrowserKeyModifier[]): readonly string[] | undefined {
  if (modifiers === undefined || modifiers.length === 0 || key.length !== 1) return undefined
  const hasPrimary = modifiers.includes('Control') || modifiers.includes('Meta')
  if (!hasPrimary || modifiers.includes('Alt')) return undefined
  const lower = key.toLowerCase()
  if (modifiers.includes('Shift')) {
    return lower === 'z' ? ['redo'] : undefined
  }
  return EDIT_COMMANDS[lower]
}

export function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_P2_LIMIT
  return Math.min(Math.floor(limit), MAX_P2_LIMIT)
}

export function capResult(value: unknown, maxChars = EXECUTE_MAX_RESULT_CHARS): { payload: unknown; truncated: boolean } {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(value)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined || serialized.length <= maxChars) {
    return { payload: value, truncated: false }
  }
  const overflow = serialized.length - maxChars
  return {
    payload: `${serialized.slice(0, maxChars)}\n...[truncated ${overflow} chars]`,
    truncated: true,
  }
}

export function readNavigationState(value: unknown): { ready: boolean; href: string } | undefined {
  if (typeof value !== 'string') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record: Record<string, unknown> = { ...parsed }
  const ready = record['ready']
  const href = record['href']
  return typeof ready === 'boolean' && typeof href === 'string' ? { ready, href } : undefined
}

export function axIdentity(nodes: readonly AxNode[], backendNodeId: number): { role: string; name: string } | undefined {
  const node = nodes.find(item => item.backendDOMNodeId === backendNodeId) ?? nodes[0]
  if (node === undefined) return undefined
  const roleRaw = node.role?.value
  const role = (typeof roleRaw === 'string' ? roleRaw : 'generic').toLowerCase()
  const nameRaw = node.name?.value
  const name = typeof nameRaw === 'string' ? clipObservedName(nameRaw) : ''
  return { role, name }
}

function clipObservedName(raw: string): string {
  const text = raw.replace(/\s+/gu, ' ').trim()
  const max = DEFAULT_SNAPSHOT_LIMITS.maxTextLength
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function viewportBoxFromMetrics(metrics: LayoutMetricsResult): BoxRect | undefined {
  const view = metrics.cssVisualViewport
    ?? metrics.visualViewport
    ?? metrics.cssLayoutViewport
    ?? metrics.layoutViewport
  if (view === undefined) return undefined
  const width = view.clientWidth
  const height = view.clientHeight
  if (typeof width !== 'number' || typeof height !== 'number') return undefined
  return { x: view.pageX ?? 0, y: view.pageY ?? 0, width, height }
}

export function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47]
  const signatureMatches = PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  if (!signatureMatches || bytes.length < 24) {
    throw new BrowserError('the captured screenshot is not a PNG image', 'BROWSER_PROTOCOL_ERROR')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}
