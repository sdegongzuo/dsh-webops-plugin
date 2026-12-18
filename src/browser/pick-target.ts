/** 把一次点选解析成当前快照里的 ref。解析不了就失败，不新造 ref，也不把只读锚点提升成可点击。 */

export interface PickHit {
  readonly ok: boolean
  readonly reason?: string
  readonly backendNodeId?: number
  readonly nodeName?: string
}

export interface PickRef {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly anchor?: boolean
  readonly backendNodeId: number
}

export type PickResolution =
  | { readonly ok: true; readonly ref: string; readonly role: string; readonly name: string }
  | { readonly ok: false; readonly reason: string }

export function resolvePick(hit: PickHit, target: PickRef | undefined): PickResolution {
  if (hit.ok !== true) return { ok: false, reason: hit.reason ?? 'miss' }
  if (hit.nodeName === 'CANVAS') return { ok: false, reason: 'canvas' }
  if (hit.nodeName === 'IFRAME' || hit.nodeName === 'FRAME') return { ok: false, reason: 'iframe' }
  if (target === undefined || target.backendNodeId !== hit.backendNodeId) return { ok: false, reason: 'unmapped' }
  if (target.anchor === true) return { ok: false, reason: 'anchor' }
  return { ok: true, ref: target.ref, role: target.role, name: target.name }
}
