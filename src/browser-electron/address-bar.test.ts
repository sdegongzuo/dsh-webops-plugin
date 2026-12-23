import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

function addressBar() {
  const html = readFileSync(new URL('./tabbar.html', import.meta.url), 'utf8')
  const input = Object.assign(new EventTarget(), {
    value: '',
    blur(this: EventTarget) { this.dispatchEvent(new Event('blur')) },
    getBoundingClientRect: () => ({ left: 0, width: 400 }),
  })
  const loading = { hidden: true }
  const nav = vi.fn()
  let update!: (state: { tabId: string; url: string; loading: boolean }) => void
  const api = new Proxy({ nav, onNavState: (fn: typeof update) => { update = fn } }, {
    get: (target, key) => Reflect.get(target, key) ?? (() => {}),
  })
  runInNewContext(html.split('<script>')[1]!.split('</script>')[0]!, {
    window: { dshTabBar: api },
    document: {
      activeElement: input,
      getElementById(id: string) {
        if (id === 'url') return input
        if (id === 'nav-loading') return loading
        return Object.assign(new EventTarget(), { querySelector: () => null })
      },
    },
  })
  return { input, loading, nav, show: (url: string, pending = false, tabId = 't1') => update({ url, loading: pending, tabId }) }
}

it('回车后立即显示目标，重定向和提交时跟随主页面', () => {
  const { input, loading, nav, show } = addressBar()
  show('about:blank')
  input.value = 'example.test/start'
  input.dispatchEvent(new Event('input'))
  input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
  expect(input.value).toBe('https://example.test/start')
  expect(nav).toHaveBeenCalledWith('navigate', input.value)
  show('https://example.test/end', true)
  expect(input.value).toBe('https://example.test/end')
  expect(loading.hidden).toBe(false)
  show('https://example.test/end')
  expect(loading.hidden).toBe(true)
})

it('仅编辑时保留草稿，失焦和切换标签恢复当前地址', () => {
  const { input, show } = addressBar()
  show('https://example.test/')
  show('https://example.test/new')
  expect(input.value).toBe('https://example.test/new')
  input.value = '草稿'
  input.dispatchEvent(new Event('input'))
  show('https://example.test/latest')
  expect(input.value).toBe('草稿')
  input.blur()
  expect(input.value).toBe('https://example.test/latest')
  input.value = '另一个草稿'
  input.dispatchEvent(new Event('input'))
  show('about:blank', false, 't2')
  expect(input.value).toBe('about:blank')
})
