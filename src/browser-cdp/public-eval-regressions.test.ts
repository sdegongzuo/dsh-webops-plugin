import { describe, expect, it } from 'vitest'
import { PageNavigation } from './page-navigation.ts'
import { HIT_TEST_FUNCTION } from './page-scripts.ts'
import type { CdpConnection } from './protocol.ts'

describe('公网 v2 评测沉淀回归（session-a8387cde）', () => {
  it('同 URL 带 hash 重复导航且 CDP 无 loaderId 时应立即收敛，不卡超时', async () => {
    const url = 'https://vite.dev/config/server-options#server-proxy'
    const calls: string[] = []
    const fakeConnection = {
      async send(method: string) {
        calls.push(method)
        if (method === 'Page.navigate') return { frameId: 'f1' }
        if (method === 'Runtime.evaluate') {
          return { result: { value: JSON.stringify({ ready: true, href: url }) } }
        }
        return {}
      },
    } as unknown as CdpConnection

    const nav = new PageNavigation({
      commandTimeoutMs: 500,
      navigationTimeoutMs: 250,
    })

    const started = Date.now()
    const loaded = await nav.navigateTo(fakeConnection, url, url)
    expect(loaded).toBe(true)
    expect(Date.now() - started).toBeLessThan(200)
    expect(calls).toContain('Page.navigate')
  })

  it('跨页无 loaderId 导航在页面尚未切换前不会提前误判完成', async () => {
    const previousUrl = 'https://vite.dev/guide/'
    const targetUrl = 'https://vite.dev/config/server-options#server-proxy'
    const fakeConnection = {
      async send(method: string) {
        if (method === 'Page.navigate') return { frameId: 'f1' }
        if (method === 'Runtime.evaluate') {
          return { result: { value: JSON.stringify({ ready: true, href: previousUrl }) } }
        }
        return {}
      },
    } as unknown as CdpConnection

    const nav = new PageNavigation({
      commandTimeoutMs: 500,
      navigationTimeoutMs: 120,
    })

    const loaded = await nav.navigateTo(fakeConnection, targetUrl, previousUrl)
    expect(loaded).toBe(false)
  })

  it('多行折行 inline 链接中心落在父级 h4.card-title 间隙时，回退命中行框并返回坐标', () => {
    const link = {
      tagName: 'A',
      href: 'https://www.demoblaze.com/prod.html?idp_=1',
      textContent: 'Samsung galaxy s6',
      className: 'hrefch',
      id: '',
      nodeType: 1,
      parentElement: null as unknown,
      getAttribute: (name: string) => (name === 'href' ? 'prod.html?idp_=1' : null),
      contains: (other: unknown) => other === link,
      getClientRects: () => [
        { left: 100, top: 200, width: 140, height: 22 },
        { left: 100, top: 230, width: 40, height: 22 },
      ],
    }
    const heading = {
      tagName: 'H4',
      className: 'card-title',
      id: '',
      nodeType: 1,
      textContent: 'Samsung galaxy s6',
      parentElement: null as unknown,
      getAttribute: () => null,
      contains: (other: unknown) => other === heading || other === link,
    }
    link.parentElement = heading

    const document = {
      body: { nodeType: 1 },
      elementFromPoint: (x: number, y: number) => {
        // 大外接矩形中心点 (170, 226) 落在两行之间缝隙，穿透到父级 h4；第一行框中心 (170, 211) 命中 link
        if (x === 170 && y === 211) return link
        return heading
      },
    }
    const fn = new Function('document', `return ${HIT_TEST_FUNCTION};`)
    const outcome = fn(document).call(link, { x: 170, y: 226 }) as {
      hit: string
      point?: { x: number; y: number }
      href?: string | null
    }
    expect(outcome.hit).toBe('target')
    expect(outcome.point).toEqual({ x: 170, y: 211 })
    expect(outcome.href).toBe('https://www.demoblaze.com/prod.html?idp_=1')
  })

  it('真正外部遮罩盖住链接时仍报 hit=other，不被行框回退绕过', () => {
    const link = {
      tagName: 'A',
      href: 'https://example.com/item',
      textContent: 'Samsung galaxy s6',
      className: 'hrefch',
      id: '',
      nodeType: 1,
      parentElement: null as unknown,
      getAttribute: () => null,
      contains: (other: unknown) => other === link,
      getClientRects: () => [{ left: 100, top: 200, width: 140, height: 22 }],
    }
    const modal = {
      tagName: 'DIV',
      className: 'modal-backdrop',
      id: '',
      nodeType: 1,
      textContent: 'Login Required',
      parentElement: null as unknown,
      getAttribute: () => null,
      contains: (other: unknown) => other === modal,
    }
    const document = {
      body: { nodeType: 1 },
      elementFromPoint: () => modal,
    }
    const fn = new Function('document', `return ${HIT_TEST_FUNCTION};`)
    const outcome = fn(document).call(link, { x: 170, y: 211 }) as {
      hit: string
      node?: { hint: string } | null
    }
    expect(outcome.hit).toBe('other')
    expect(outcome.node?.hint).toBe('.modal-backdrop')
  })
})
