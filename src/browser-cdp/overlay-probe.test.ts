import { describe, expect, it } from 'vitest'

import { HIT_TEST_FUNCTION, OVERLAY_PROBE_EXPRESSION } from './provider.ts'

interface Rect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

interface ElInit {
  readonly tag?: 'DIV' | 'FORM' | 'DIALOG' | 'BUTTON' | 'A' | 'INPUT' | 'MAIN'
  readonly id?: string
  readonly className?: string
  readonly attrs?: Record<string, string>
  readonly text?: string
  readonly position?: string
  readonly zIndex?: string
  readonly rect?: Rect
}

const VIEW = { width: 1582, height: 804 }

class FakeEl {
  readonly nodeType = 1
  readonly tagName: string
  readonly id: string
  readonly className: string
  readonly style: { position: string; zIndex: string }
  readonly children: FakeEl[] = []
  parentElement: FakeEl | null = null

  private readonly attrs: Record<string, string>
  private readonly ownText: string
  private readonly rect: Rect

  constructor(init: ElInit = {}) {
    this.tagName = init.tag ?? 'DIV'
    this.id = init.id ?? ''
    this.className = init.className ?? ''
    this.attrs = init.attrs ?? {}
    this.ownText = init.text ?? ''
    this.style = { position: init.position ?? 'static', zIndex: init.zIndex ?? 'auto' }
    this.rect = init.rect ?? { left: 0, top: 0, right: 0, bottom: 0 }
  }

  add(...kids: FakeEl[]): this {
    for (const kid of kids) kid.parentElement = this, this.children.push(kid)
    return this
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }

  get textContent(): string {
    return this.ownText + this.children.map(child => child.textContent).join('')
  }

  getBoundingClientRect(): Rect {
    return this.rect
  }

  contains(other: unknown): boolean {
    return other === this || this.children.some(child => child.contains(other))
  }

  closest(selector: string): FakeEl | null {
    const parts = selector.split(',').map(part => part.trim()).filter(part => part.length > 0)
    for (let node: FakeEl | null = this; node !== null; node = node.parentElement) {
      if (parts.some(part => FakeEl.matches(node as FakeEl, part))) return node
    }
    return null
  }

  static matches(node: FakeEl, selector: string): boolean {
    const attr = /^\[([a-zA-Z-]+)="([^"]+)"\]$/.exec(selector)
    if (attr !== null) return node.getAttribute(attr[1] ?? '') === attr[2]
    return node.tagName.toLowerCase() === selector.toLowerCase()
  }
}

interface FakePage {
  readonly body: FakeEl
  readonly topAtCenter: FakeEl | null
  readonly hitAt?: (x: number, y: number) => FakeEl | null
}

function flatten(body: FakeEl): FakeEl[] {
  const out: FakeEl[] = []
  const walk = (el: FakeEl): void => { out.push(el); for (const child of el.children) walk(child) }
  walk(body)
  return out
}

function runOverlayScript(page: FakePage): { role: string; name: string; hint: string } | null {
  const body = page.body
  const all = flatten(body)
  const center = { x: Math.round(VIEW.width / 2), y: Math.round(VIEW.height / 2) }
  const rectHit = (x: number, y: number): FakeEl | null => {
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const el = all[i] as FakeEl
      const r = el.getBoundingClientRect()
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return el
    }
    return null
  }
  const document = {
    body,
    querySelectorAll: (selector: string): FakeEl[] =>
      all.filter(el => selector.split(',').some(part => FakeEl.matches(el, part.trim()))),
    elementFromPoint: (x: number, y: number): FakeEl | null => {
      if (page.hitAt !== undefined) return page.hitAt(x, y)
      if (x === center.x && y === center.y) return page.topAtCenter
      return rectHit(x, y)
    },
  }
  const window = { innerWidth: VIEW.width, innerHeight: VIEW.height }
  const script = new Function(
    'window',
    'document',
    'getComputedStyle',
    `return ${OVERLAY_PROBE_EXPRESSION};`,
  )
  return script(window, document, (el: FakeEl) => el.style) as { role: string; name: string; hint: string } | null
}

interface HitOutcome {
  href?: string | null
  hit?: 'target' | 'other' | 'none'
  node?: { role: string; name: string; hint: string } | null
}

function runHitTestScript(element: FakeEl, page: FakePage, point = { x: 400, y: 300 }): HitOutcome {
  const body = page.body
  const document = {
    body,
    elementFromPoint: () => page.topAtCenter,
  }
  const script = new Function('document', `return ${HIT_TEST_FUNCTION};`)
  return script(document).call(element, point) as HitOutcome
}

const FULL_RECT: Rect = { left: 7, top: 3, right: VIEW.width - 7, bottom: VIEW.height - 4 }

function zhihuLikeOverlay(overrides: ElInit = {}): FakeEl {
  const wrapper = new FakeEl({
    tag: 'DIV',
    className: 'Modal-wrapper Modal-enter-done',
    position: 'fixed',
    zIndex: '203',
    rect: FULL_RECT,
    ...overrides,
  })
  const backdrop = new FakeEl({
    tag: 'DIV',
    className: 'Modal-backdrop',
    position: 'absolute',
    zIndex: '0',
    rect: FULL_RECT,
  })
  const form = new FakeEl({
    tag: 'FORM',
    className: 'SignFlow Login-content',
    text: '密码登录 短信登录 登录',
    rect: { left: 691, top: 300, right: 891, bottom: 420 },
  })
  const inner = new FakeEl({
    tag: 'DIV',
    className: 'Modal-inner',
    rect: { left: 591, top: 250, right: 991, bottom: 520 },
  }).add(form)
  return wrapper.add(backdrop, inner)
}

function pageWith(overlay: FakeEl, hitTarget: FakeEl | null = null): FakePage {
  const contentButton = new FakeEl({
    tag: 'BUTTON',
    className: 'ContentButton',
    text: '正文按钮',
    rect: { left: 100, top: 100, right: 220, bottom: 140 },
  })
  const content = new FakeEl({ tag: 'DIV', className: 'PageContent' }).add(contentButton)
  const body = new FakeEl({ tag: 'DIV' }).add(content, overlay)
  return { body, topAtCenter: hitTarget }
}

describe('浮层取名（P0-a）', () => {
  it('知乎那种「不是 dialog、也没 aria-label」的浮层，名字要从文本读出来', () => {
    const overlay = zhihuLikeOverlay()
    const probe = runOverlayScript(pageWith(overlay, overlay.children[1]?.children[0] ?? null))

    expect(probe).not.toBeNull()
    expect(probe?.role).toBe('div')
    expect(probe?.hint).toBe('.Modal-wrapper')
    expect(probe?.name).toContain('登录')
  })

  it('盖住落点的遮罩自己没文本时，`occluded_by` 也要有名字', () => {
    const overlay = zhihuLikeOverlay()
    const backdrop = overlay.children[0] as FakeEl
    const target = new FakeEl({ tag: 'DIV', className: 'ContentItem-title' })

    const outcome = runHitTestScript(target, pageWith(overlay, backdrop))

    expect(outcome.hit).toBe('other')
    expect(outcome.node?.hint).toBe('.Modal-backdrop')
    expect(outcome.node?.name).toContain('登录')
  })

  it('开放 Shadow 的宿主不是遮挡：命中落到影子里的按钮', () => {
    const host = new FakeEl({ id: 'host', tag: 'DIV' })
    const button = new FakeEl({ tag: 'BUTTON', id: 'inner' })
    Object.assign(host, {
      shadowRoot: {
        elementFromPoint: () => button,
        contains: (node: unknown) => node === button,
      },
    })
    const outcome = runHitTestScript(button, { body: new FakeEl().add(host), topAtCenter: host })
    expect(outcome.hit).toBe('target')
  })

  it('影子里另有元素挡住时仍拒绝', () => {
    const host = new FakeEl({ id: 'host', tag: 'DIV' })
    const button = new FakeEl({ tag: 'BUTTON' })
    const cover = new FakeEl({ id: 'cover', tag: 'DIV' })
    Object.assign(host, { shadowRoot: { elementFromPoint: () => cover } })
    const outcome = runHitTestScript(button, { body: new FakeEl().add(host), topAtCenter: host })
    expect(outcome.hit).toBe('other')
    expect(outcome.node?.hint).toBe('#cover')
  })

  it('封闭 Shadow 没有 shadowRoot 时仍按宿主遮挡拒绝', () => {
    const host = new FakeEl({ id: 'closed-host', tag: 'DIV' })
    const button = new FakeEl({ tag: 'BUTTON' })
    const outcome = runHitTestScript(button, { body: new FakeEl().add(host), topAtCenter: host })
    expect(outcome.hit).toBe('other')
    expect(outcome.node?.hint).toBe('#closed-host')
  })

  it('多层嵌套开放 Shadow 逐层穿透命中目标按钮', () => {
    const outerHost = new FakeEl({ id: 'outer-host', tag: 'DIV' })
    const innerHost = new FakeEl({ id: 'inner-host', tag: 'DIV' })
    const button = new FakeEl({ tag: 'BUTTON', id: 'deep-btn' })
    Object.assign(innerHost, {
      shadowRoot: { elementFromPoint: () => button },
    })
    Object.assign(outerHost, {
      shadowRoot: { elementFromPoint: () => innerHost },
    })
    const outcome = runHitTestScript(button, { body: new FakeEl().add(outerHost), topAtCenter: outerHost })
    expect(outcome.hit).toBe('target')
  })

  it('有 aria-label 时仍以它为准（不被整段文本盖过）', () => {
    const overlay = zhihuLikeOverlay({ attrs: { 'aria-label': '请登录后查看' } })
    const probe = runOverlayScript(pageWith(overlay, overlay.children[1]?.children[0] ?? null))

    expect(probe?.name).toBe('请登录后查看')
  })

  it('命中 `[role=dialog]` 时，名字取 dialog 那一层', () => {
    const dialogInner = new FakeEl({
      tag: 'DIV',
      className: 'Modal-wrapper',
      position: 'fixed',
      rect: FULL_RECT,
      attrs: { role: 'dialog' },
      text: '登录后查看全部回答',
    })
    const probe = runOverlayScript(pageWith(dialogInner, dialogInner))

    expect(probe?.role).toBe('dialog')
    expect(probe?.name).toBe('登录后查看全部回答')
  })

  it('确实没有可读文本时空串（不捏造、不把整页正文当前缀）', () => {
    const mute = new FakeEl({
      tag: 'DIV',
      className: 'Overlay-silent',
      position: 'fixed',
      rect: FULL_RECT,
    })
    const probe = runOverlayScript(pageWith(mute, mute))

    expect(probe?.name).toBe('')
  })

  it('名字截断在 60 字以内（回执体积纪律）', () => {
    const chatty = new FakeEl({
      tag: 'DIV',
      className: 'Overlay-chatty',
      position: 'fixed',
      rect: FULL_RECT,
      text: '登录'.repeat(200),
    })
    const probe = runOverlayScript(pageWith(chatty, chatty))

    expect(probe?.name.length).toBeGreaterThan(0)
    expect(probe?.name.length).toBeLessThanOrEqual(60)
  })

  it('没有浮层时不误报（反向验证 · 不误伤正常页面）', () => {
    const article = new FakeEl({
      tag: 'DIV',
      className: 'Article',
      text: '正文',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: VIEW.height },
    })
    const body = new FakeEl({ tag: 'DIV' }).add(article)

    expect(runOverlayScript({ body, topAtCenter: article })).toBeNull()
  })


  it('普通 fixed main（可操作内容全在其中）不报 OVERLAY（Google 误报形状）', () => {
    const button = new FakeEl({
      tag: 'BUTTON', className: 'Send', text: '发送',
      rect: { left: 700, top: 700, right: 820, bottom: 740 },
    })
    const main = new FakeEl({
      tag: 'MAIN', className: 'PageMain', position: 'fixed',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: VIEW.height },
    }).add(button)
    const body = new FakeEl({ tag: 'DIV' }).add(main)

    expect(runOverlayScript({ body, topAtCenter: main })).toBeNull()
  })

  it('无 role / 无标签的真实遮罩照报：外部控件全部被盖', () => {
    const button = new FakeEl({
      tag: 'BUTTON', className: 'Submit', text: '提交',
      rect: { left: 100, top: 100, right: 220, bottom: 140 },
    })
    const main = new FakeEl({ tag: 'MAIN', className: 'PageMain', rect: FULL_RECT }).add(button)
    const backdrop = new FakeEl({
      tag: 'DIV', className: 'Modal-backdrop', position: 'fixed',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: VIEW.height },
    })
    const body = new FakeEl({ tag: 'DIV' }).add(main, backdrop)

    const probe = runOverlayScript({ body, topAtCenter: backdrop })
    expect(probe).not.toBeNull()
    expect(probe?.hint).toBe('.Modal-backdrop')
  })

  it('外部控件仍有可达者时不报（页面没有被盖死）', () => {
    const reachable = new FakeEl({
      tag: 'BUTTON', className: 'Reachable', text: '可达',
      rect: { left: 100, top: 600, right: 220, bottom: 640 },
    })
    const covered = new FakeEl({
      tag: 'BUTTON', className: 'Covered', text: '被盖',
      rect: { left: 100, top: 100, right: 220, bottom: 140 },
    })
    const main = new FakeEl({ tag: 'MAIN', className: 'PageMain', rect: FULL_RECT }).add(reachable, covered)
    const backdrop = new FakeEl({
      tag: 'DIV', className: 'Partial-backdrop', position: 'fixed',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: Math.round(VIEW.height * 0.7) },
    })
    const body = new FakeEl({ tag: 'DIV' }).add(main, backdrop)

    const probe = runOverlayScript({ body, topAtCenter: backdrop })
    expect(probe).toBeNull()
  })


  it('主内容区 main 盖住页头链接（/plain 夹具形状）不报 OVERLAY', () => {
    const heading = new FakeEl({
      tag: 'DIV', className: 'Heading', text: '独立复验 /plain',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: 60 },
    })
    const toc = new FakeEl({ tag: 'A', className: 'Toc', text: '目录', rect: { left: 0, top: 64, right: 60, bottom: 88 } })
    const chapter = new FakeEl({ tag: 'A', className: 'Chapter', text: '章节', rect: { left: 64, top: 64, right: 130, bottom: 88 } })
    const button = new FakeEl({
      tag: 'BUTTON', text: '正常 fixed 按钮',
      rect: { left: 100, top: 100, right: 300, bottom: 140 },
    })
    const main = new FakeEl({
      tag: 'MAIN', className: 'fixed', position: 'fixed',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: VIEW.height },
    }).add(button)
    const body = new FakeEl({ tag: 'DIV' }).add(heading, toc, chapter, main)

    expect(runOverlayScript({ body, topAtCenter: main })).toBeNull()
  })

  it('[role=main] 的主内容区同样豁免，普通 div 遮罩不受影响（反向）', () => {
    const roleMain = new FakeEl({
      tag: 'DIV', className: 'AppMain', position: 'fixed',
      attrs: { role: 'main' }, rect: FULL_RECT,
    })
    const body = new FakeEl({ tag: 'DIV' }).add(roleMain)
    expect(runOverlayScript({ body, topAtCenter: roleMain })).toBeNull()

    const covered = new FakeEl({
      tag: 'BUTTON', text: '被盖住的按钮',
      rect: { left: 100, top: 100, right: 220, bottom: 140 },
    })
    const mask = new FakeEl({
      tag: 'DIV', id: 'mask', position: 'fixed',
      rect: { left: 0, top: 0, right: VIEW.width, bottom: VIEW.height },
    })
    const maskButton = new FakeEl({ tag: 'BUTTON', text: '关闭遮罩', rect: { left: 400, top: 300, right: 520, bottom: 340 } })
    mask.add(maskButton)
    const body2 = new FakeEl({ tag: 'DIV' }).add(covered, mask)
    const probe = runOverlayScript({ body: body2, topAtCenter: mask })
    expect(probe).not.toBeNull()
    expect(probe?.hint).toBe('#mask')
  })
})
