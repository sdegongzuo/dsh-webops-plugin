import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { createPromptBridge } = createRequire(import.meta.url)('./prompt-bridge.cjs') as {
  createPromptBridge: (send: (message: Record<string, unknown>) => void) => {
    install: (
      sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
      tabId: string,
      urlOf: () => string,
      shouldBridge?: () => boolean,
    ) => Promise<void>
    answer: (tabId: string, params: { accept?: boolean; promptText?: string }) => boolean
    close: () => void
  }
}

describe('prompt bridge', () => {
  it('把提问框交给 dialog 工具，接受空字符串和取消都不会自动答应', async () => {
    const events: Record<string, unknown>[] = []
    const bridge = createPromptBridge(message => { events.push(message) })
    let source = ''
    await bridge.install(async (method, params) => {
      if (method === 'Runtime.evaluate') source = String(params?.['expression'] ?? '')
    }, 'tab-a', () => 'http://127.0.0.1/dialogs')
    const endpoint = /xhr\.open\("POST", ("http:\/\/127\.0\.0\.1:\d+\/prompt")/.exec(source)?.[1]
    expect(endpoint).toBeDefined()
    expect(source).toContain('tab-a')
    expect(source).not.toContain('accept:true')
    const url = JSON.parse(endpoint ?? '""') as string

    const accepted = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ tabId: 'tab-a', message: 'PROMPT-MARKER', defaultText: '默认' }),
    })
    const opened = await waitFor(() => events.find(item => item['method'] === 'Page.javascriptDialogOpening'))
    expect(opened?.['params']).toMatchObject({ type: 'prompt', message: 'PROMPT-MARKER', defaultPrompt: '默认' })
    expect(bridge.answer('tab-b', { accept: true, promptText: '别的标签' })).toBe(false)
    expect(bridge.answer('tab-a', { accept: true, promptText: '' })).toBe(true)
    await expect(accepted.then(response => response.json())).resolves.toEqual({ accept: true, text: '' })

    events.length = 0
    const cancelled = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ tabId: 'tab-a', message: '再问', defaultText: '' }),
    })
    await waitFor(() => events.find(item => item['method'] === 'Page.javascriptDialogOpening'))
    expect(bridge.answer('tab-a', { accept: false })).toBe(true)
    await expect(cancelled.then(response => response.json())).resolves.toEqual({ accept: false, text: '' })
    bridge.close()
  })

  it('同时桥接 alert 与 confirm，人工接管时返回 passthrough 放行原生弹框', async () => {
    const events: Record<string, unknown>[] = []
    const bridge = createPromptBridge(message => { events.push(message) })
    let source = ''
    let holder: 'agent' | 'human' = 'agent'
    await bridge.install(async (method, params) => {
      if (method === 'Runtime.evaluate') source = String(params?.['expression'] ?? '')
    }, 'tab-c', () => 'http://127.0.0.1/ops', () => holder !== 'human')
    const endpoint = /xhr\.open\("POST", ("http:\/\/127\.0\.0\.1:\d+\/prompt")/.exec(source)?.[1]
    expect(endpoint).toBeDefined()
    expect(source).toContain('window.alert =')
    expect(source).toContain('window.confirm =')
    const url = JSON.parse(endpoint ?? '""') as string

    const confirmed = fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ tabId: 'tab-c', type: 'confirm', message: '确认删除 ORD-207？' }),
    })
    const opened = await waitFor(() => events.find(item => item['method'] === 'Page.javascriptDialogOpening'))
    expect(opened?.['params']).toMatchObject({ type: 'confirm', message: '确认删除 ORD-207？' })
    expect(bridge.answer('tab-c', { accept: true })).toBe(true)
    await expect(confirmed.then(response => response.json())).resolves.toEqual({ accept: true, text: '' })

    events.length = 0
    holder = 'human'
    const passthrough = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ tabId: 'tab-c', type: 'alert', message: '人工点击' }),
    }).then(response => response.json())
    expect(passthrough).toEqual({ passthrough: true })
    expect(events).toEqual([])
    bridge.close()
  })
})

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('prompt bridge 没有发出弹框事件')
}
