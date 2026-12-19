import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText } from './diagnostics.ts'

/**
 * 复制路径（`copyText` / `copyWithSelection`）的行为回归。
 *
 * ## 这些用例只钉契约，不证明真剪贴板
 *
 * 全部断言都跑在**伪造的 `document` 与 `navigator.clipboard`** 上：node 环境没有真的事件派发、
 * 没有焦点，也没有系统剪贴板。所以这里能证明的只有「实现按哪几条判据判成败」「焦点有没有
 * 还回去」「writeText 不 settle 时会不会挂住」——**不能**证明真实 Electron 渲染进程里一次
 * 复制真的落到了系统剪贴板。判据本身的来源是真机实测（Electron 44.11.5：文档失焦时
 * `execCommand('copy')` 返回 true、`copy` 事件照派发，而剪贴板里没有内容），那次实测不是
 * 这些用例复现出来的；改判据前请回真机复测。
 */
describe('copyText', () => {
  /** 临时替换 `navigator.clipboard`，返回还原函数。 */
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

  /** 明确抹掉 `navigator.clipboard`：单独验兜底路径的用例不该受前一条用例的残留影响。 */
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

  /**
   * 假的 `document`：只实现复制路径用得到的那几个接口。
   *
   * `dispatchCopy` 模拟「`execCommand('copy')` 真的走了复制流程」——真浏览器里那是它**同步
   * 派发**的 `copy` 事件；假 document 没有事件循环，只能在这里按开关手动派发。`execCommand`
   * 恒返回 `true`：要钉的正是「返回 true 也不能直接当成功」。
   */
  function fakeDocument(options: {
    readonly dispatchCopy: boolean
    readonly hasFocus?: boolean
    /** 让 `execCommand` 抛错：验收尾（摘监听、摘 textarea、还焦点）在异常路径上照做。 */
    readonly execThrows?: boolean
  }): {
    document: Record<string, unknown>
    selected: string[]
    focusCalls: { preventScroll?: boolean }[]
    /** 关键动作的时间顺序；焦点恢复必须排在 execCommand 之后（说明它走的是 finally）。 */
    log: string[]
    execCalls: () => number
    listenerCount: () => number
  } {
    const listeners: ((event: unknown) => void)[] = []
    const selected: string[] = []
    const focusCalls: { preventScroll?: boolean }[] = []
    const log: string[] = []
    let execCalls = 0
    // 复制前的 activeElement：兜底路径结束时应该被 focus 回来（`preventScroll: true`）。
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

  /** 把假 `document` 挂到 `globalThis` 上，退出时还原。 */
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
    // 钉住「不能用 execCommand 的返回值当成功」：实测失焦时它就是返回 true 而剪贴板没内容，
    // 所以判据换成「窗口内有没有真的收到 copy 事件」。这里是伪造 DOM 的行为断言，不代表真机。
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: false })
    stubDocument(fake.document)

    await expect(copyText('兜底正文')).resolves.toBe(false)
    // 兜底确实执行过：文本被选中、execCommand 调了一次、焦点还回去了。
    expect(fake.selected).toEqual(['兜底正文'])
    expect(fake.execCalls()).toBe(1)
    expect(fake.focusCalls).toEqual([{ preventScroll: true }])
    // 一次性监听不能在复制之后留在 document 上。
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
    // 实测那条：失焦时事件照派发、返回值也照给 true，但系统剪贴板没被写入。焦点因此是
    // 与 copy 事件并列的第二条判据，缺一不可。
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: true, hasFocus: false })
    stubDocument(fake.document)

    await expect(copyText('兜底正文')).resolves.toBe(false)
    expect(fake.execCalls()).toBe(1)
  })

  it('兜底结束后把焦点还给复制前的元素', async () => {
    // 实测缺口：复制后 document.activeElement 会从按钮变成 BODY，键盘用户就此掉出按钮。
    // 参考实现（harness ui-primitives 的 writeClipboard）在 finally 里恢复，这里钉住这条：
    // 焦点恢复必须发生在 execCommand 之后——只在失败分支里补一句是做不到这个顺序的。
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: true, hasFocus: true })
    stubDocument(fake.document)

    await expect(copyText('焦点正文')).resolves.toBe(true)
    expect(fake.focusCalls).toEqual([{ preventScroll: true }])
    expect(fake.log).toEqual(['exec', 'focus'])
  })

  it('execCommand 抛错时也还原现场（焦点与监听都要收尾）', async () => {
    // 异常路径同样要收尾：否则一次失败的复制会留下抢走焦点的 textarea 和挂着的监听。
    stubNoClipboard()
    const fake = fakeDocument({ dispatchCopy: false, execThrows: true })
    stubDocument(fake.document)

    await expect(copyText('异常正文')).resolves.toBe(false)
    expect(fake.focusCalls).toEqual([{ preventScroll: true }])
    expect(fake.listenerCount()).toBe(0)
  })

  it('writeText 永不 settle 时在上限内继续走兜底，不挂住按钮', async () => {
    // 伪造 DOM 上的行为断言：真机里这个 promise 长时间不 settle 会让按钮一直卡在「复制中」，
    // 所以给 writeText 加了超时；超时按「这条路失败」处理，接着试兜底（这里兜底成功）。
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

      // 上限之内不返回：证明它确实在等异步结果，而不是立刻判失败。
      await vi.advanceTimersByTimeAsync(1000)
      expect(settled).toBeUndefined()

      // 越过上限：转兜底并成功，不把「异步那条没回音」直接当最终失败。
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
    // node 环境没有 navigator.clipboard，也没有 document。
    await expect(copyText('无处可写')).resolves.toBe(false)
  })
})
