import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText } from './diagnostics.ts'

describe('copyText', () => {
  function stubClipboard(writeText: (text: string) => Promise<void>): () => void {
    const holder = globalThis.navigator as unknown as { clipboard?: unknown }
    const had = 'clipboard' in holder
    const previous = holder.clipboard
    Object.defineProperty(holder, 'clipboard', { value: { writeText }, configurable: true, writable: true })
    return () => {
      if (had) Object.defineProperty(holder, 'clipboard', { value: previous, configurable: true, writable: true })
      else Reflect.deleteProperty(holder, 'clipboard')
    }
  }

  function stubNoClipboard(): void {
    const holder = globalThis.navigator as unknown as { clipboard?: unknown }
    const had = 'clipboard' in holder
    const previous = holder.clipboard
    Object.defineProperty(holder, 'clipboard', { value: undefined, configurable: true, writable: true })
    restores.push(() => {
      if (had) Object.defineProperty(holder, 'clipboard', { value: previous, configurable: true, writable: true })
      else Reflect.deleteProperty(holder, 'clipboard')
    })
  }

  function fakeDocument(options: {
    readonly dispatchCopy: boolean
    readonly hasFocus?: boolean
    readonly execThrows?: boolean
  }): {
    document: Record<string, unknown>
    selected: string[]
    focusCalls: { preventScroll?: boolean }[]
    log: string[]
    execCalls: () => number
    listenerCount: () => number
  } {
    const listeners: ((event: unknown) => void)[] = []
    const selected: string[] = []
    const focusCalls: { preventScroll?: boolean }[] = []
    const log: string[] = []
    let execCalls = 0
    const activeElement = {
      focus: (focusOptions?: { preventScroll?: boolean }) => {
        focusCalls.push(focusOptions ?? {})
        log.push('focus')
      },
    }
    const area = {
      value: '',
      style: {} as Record<string, string>,
      setAttribute: () => {},
      select(this: { value: string }) { selected.push(this.value) },
      remove: () => {},
    }
    const document = {
      activeElement,
      body: { appendChild: () => {} },
      createElement: () => area,
      hasFocus: () => options.hasFocus ?? true,
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === 'copy') listeners.push(listener)
      },
      removeEventListener: (type: string, listener: (event: unknown) => void) => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      },
      execCommand: () => {
        execCalls += 1
        log.push('exec')
        if (options.execThrows === true) throw new Error('execCommand refused')
        if (options.dispatchCopy) for (const listener of [...listeners]) listener({ type: 'copy' })
        return true
      },
    }
    return {
      document,
      selected,
      focusCalls,
      log,
      execCalls: () => execCalls,
      listenerCount: () => listeners.length,
    }
  }

  function stubDocument(fake: Record<string, unknown>): void {
    const holder = globalThis as unknown as { document?: unknown }
    const had = 'document' in holder
    const previous = holder.document
    Object.defineProperty(holder, 'document', { value: fake, configurable: true, writable: true })
    restores.push(() => {
      if (had) Object.defineProperty(holder, 'document', { value: previous, configurable: true, writable: true })
      else Reflect.deleteProperty(holder, 'document')
    })
  }

  const restores: (() => void)[] = []
  afterEach(() => {
    for (const restore of restores.splice(0)) restore()
  })

  it('空串不写剪贴板', async () => {
    await expect(copyText('')).resolves.toBe(false)
  })

  it('异步剪贴板可用时走它', async () => {
    const written: string[] = []
    restores.push(stubClipboard(async (text) => { written.push(text) }))
    await expect(copyText('报告正文')).resolves.toBe(true)
    expect(written).toEqual(['报告正文'])
  })

  it('execCommand 返回 true 但没派发 copy 事件时判失败', async () => {
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: false })
    stubDocument(fake.document)

    await expect(copyText('兜底正文')).resolves.toBe(false)
    expect(fake.selected).toEqual(['兜底正文'])
    expect(fake.execCalls()).toBe(1)
    expect(fake.focusCalls).toEqual([{ preventScroll: true }])
    expect(fake.listenerCount()).toBe(0)
  })

  it('收到 copy 事件且文档有焦点时判成功', async () => {
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: true, hasFocus: true })
    stubDocument(fake.document)

    await expect(copyText('兜底正文')).resolves.toBe(true)
    expect(fake.execCalls()).toBe(1)
    expect(fake.listenerCount()).toBe(0)
  })

  it('收到 copy 事件但文档失焦时仍判失败', async () => {
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: true, hasFocus: false })
    stubDocument(fake.document)

    await expect(copyText('兜底正文')).resolves.toBe(false)
    expect(fake.execCalls()).toBe(1)
  })

  it('兜底结束后把焦点还给复制前的元素', async () => {
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: true, hasFocus: true })
    stubDocument(fake.document)

    await expect(copyText('焦点正文')).resolves.toBe(true)
    expect(fake.focusCalls).toEqual([{ preventScroll: true }])
    expect(fake.log).toEqual(['exec', 'focus'])
  })

  it('execCommand 抛错时也还原现场（焦点与监听都要收尾）', async () => {
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: false, execThrows: true })
    stubDocument(fake.document)

    await expect(copyText('异常正文')).resolves.toBe(false)
    expect(fake.focusCalls).toEqual([{ preventScroll: true }])
    expect(fake.listenerCount()).toBe(0)
  })

  it('writeText 永不 settle 时在上限内继续走兜底，不挂住按钮', async () => {
    vi.useFakeTimers()
    try {
      restores.push(stubClipboard(() => new Promise<void>(() => {})))
      const fake = fakeDocument({ dispatchCopy: true, hasFocus: true })
      stubDocument(fake.document)

      let settled: boolean | undefined
      const pending = copyText('超时正文').then((value) => {
        settled = value
        return value
      })

      await vi.advanceTimersByTimeAsync(1000)
      expect(settled).toBeUndefined()

      await vi.advanceTimersByTimeAsync(600)
      await expect(pending).resolves.toBe(true)
      expect(settled).toBe(true)
      expect(fake.execCalls()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('writeText 永不 settle 且兜底也没成时判失败，同样不挂住', async () => {
    vi.useFakeTimers()
    try {
      restores.push(stubClipboard(() => new Promise<void>(() => {})))
      const fake = fakeDocument({ dispatchCopy: false })
      stubDocument(fake.document)

      const pending = copyText('超时正文')
      await vi.advanceTimersByTimeAsync(1600)
      await expect(pending).resolves.toBe(false)
      expect(fake.execCalls()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('异步剪贴板被拒时退回 execCommand', async () => {
    restores.push(stubClipboard(async () => { throw new Error('not a secure context') }))
    const fake = fakeDocument({ dispatchCopy: true, hasFocus: true })
    stubDocument(fake.document)

    await expect(copyText('兜底正文')).resolves.toBe(true)
    expect(fake.selected).toEqual(['兜底正文'])
    expect(fake.execCalls()).toBe(1)
  })

  it('没有任何剪贴板通路时如实返回 false', async () => {
    const holder = globalThis as unknown as { document?: unknown }
    const hadDocument = 'document' in holder
    if (hadDocument) {
      const previousDocument = holder.document
      Reflect.deleteProperty(holder, 'document')
      restores.push(() => Object.defineProperty(holder, 'document', { value: previousDocument, configurable: true, writable: true }))
    }
    await expect(copyText('无处可写')).resolves.toBe(false)
  })
})
