import { describe, expect, it } from 'vitest'
import { dispatchClick, dispatchDrag, dispatchHold, dispatchHover, dispatchTouch, pointerPath, type PointerSender } from './pointer-dispatch.ts'

function recorder(): { readonly sender: PointerSender; readonly events: Record<string, unknown>[] } {
  const events: Record<string, unknown>[] = []
  const sender: PointerSender = {
    send: (_method, params) => {
      events.push(params)
      return Promise.resolve({})
    },
  }
  return { sender, events }
}

describe('pointerPath', () => {
  it('短距离也拆成多步，终点落在目标上', () => {
    const path = pointerPath({ x: 0, y: 0 }, { x: 30, y: 0 })
    expect(path.length).toBeGreaterThanOrEqual(8)
    expect(path[0]).not.toEqual({ x: 30, y: 0 })
    expect(path[path.length - 1]).toEqual({ x: 30, y: 0 })
  })
})

describe('dispatchHover', () => {
  it('只移动，不按下', async () => {
    const { sender, events } = recorder()
    const trace = await dispatchHover(sender, { x: 10, y: 12 }, { timeoutMs: 1000 })
    expect(trace.pressed).toBe(false)
    expect(events.map(event => event['type'])).toEqual(['mouseMoved'])
    expect(events[0]).toMatchObject({ button: 'none', buttons: 0, clickCount: 0 })
  })
})

describe('dispatchClick', () => {
  it('普通左键单击只有按下和抬起，参数与原点击一致', async () => {
    const { sender, events } = recorder()
    await dispatchClick(sender, { x: 4, y: 5 }, { button: 'left', clickCount: 1 }, { timeoutMs: 1000 })
    expect(events).toEqual([
      { type: 'mousePressed', x: 4, y: 5, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 4, y: 5, button: 'left', clickCount: 1 },
    ])
  })

  it('双击在同一次调用里发两轮，第二轮 clickCount 为 2', async () => {
    const { sender, events } = recorder()
    await dispatchClick(sender, { x: 1, y: 2 }, { button: 'left', clickCount: 2 }, { timeoutMs: 1000 })
    expect(events.map(event => event['clickCount'])).toEqual([1, 1, 2, 2])
    expect(events.map(event => event['type'])).toEqual(['mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased'])
  })

  it('第二击前若目标不再安全，就停在第一击', async () => {
    const { sender, events } = recorder()
    const result = await dispatchClick(sender, { x: 1, y: 2 }, {
      button: 'left',
      clickCount: 2,
      beforeSecond: () => Promise.resolve('target-removed'),
    }, { timeoutMs: 1000 })
    expect(result.stopped).toBe('target-removed')
    expect(events).toHaveLength(2)
  })

  it('右键使用右键按钮，不发左键', async () => {
    const { sender, events } = recorder()
    await dispatchClick(sender, { x: 3, y: 4 }, { button: 'right', clickCount: 1 }, { timeoutMs: 1000 })
    expect(events.map(event => event['button'])).toEqual(['right', 'right'])
    expect(events[0]).toMatchObject({ buttons: 2 })
    expect(events[1]).toMatchObject({ buttons: 0 })
  })
})

describe('dispatchDrag', () => {
  it('按下后沿路径移动再抬起，移动时 buttons 为左键', async () => {
    const { sender, events } = recorder()
    const trace = await dispatchDrag(sender, { x: 0, y: 0 }, { x: 40, y: 0 }, { timeoutMs: 1000 })
    expect(trace.buttonState).toBe('up')
    expect(trace.steps).toBeGreaterThanOrEqual(8)
    const types = events.map(event => event['type'])
    expect(types[0]).toBe('mouseMoved')
    expect(types[1]).toBe('mousePressed')
    expect(types[types.length - 1]).toBe('mouseReleased')
    const moves = events.filter(event => event['type'] === 'mouseMoved' && event['buttons'] === 1)
    expect(moves.length).toBe(trace.steps)
    expect(events[events.length - 1]).toMatchObject({ type: 'mouseReleased', buttons: 0 })
  })

  it('移动中途失败时仍补一次抬起', async () => {
    const events: Record<string, unknown>[] = []
    let moves = 0
    const sender: PointerSender = {
      send: (_method, params) => {
        events.push(params)
        if (params['type'] === 'mouseMoved' && params['buttons'] === 1) {
          moves += 1
          if (moves === 2) return Promise.reject(new Error('cdp broke'))
        }
        return Promise.resolve({})
      },
    }
    await expect(dispatchDrag(sender, { x: 0, y: 0 }, { x: 80, y: 0 }, { timeoutMs: 1000 })).rejects.toThrow(/cdp broke/)
    expect(events[events.length - 1]).toMatchObject({ type: 'mouseReleased', buttons: 0 })
  })

  it('取消时抬起并继续抛出中止', async () => {
    const events: Record<string, unknown>[] = []
    const controller = new AbortController()
    let moves = 0
    const sender: PointerSender = {
      send: (_method, params) => {
        events.push(params)
        if (params['type'] === 'mouseMoved' && params['buttons'] === 1) {
          moves += 1
          if (moves === 1) controller.abort()
        }
        return Promise.resolve({})
      },
    }
    await expect(dispatchDrag(sender, { x: 0, y: 0 }, { x: 100, y: 0 }, {
      timeoutMs: 1000,
      signal: controller.signal,
    })).rejects.toThrow()
    expect(events.some(event => event['type'] === 'mouseReleased')).toBe(true)
  })
})

describe('dispatchHold', () => {
  it('按下后保持指定时长再抬起，事件序列完整', async () => {
    const { sender, events } = recorder()
    const trace = await dispatchHold(sender, { x: 12, y: 34 }, 30, { timeoutMs: 1000 })
    expect(trace).toMatchObject({ pressed: true, released: true, buttonState: 'up' })
    expect(events.map(event => event['type'])).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])
    expect(events[1]).toMatchObject({ button: 'left', buttons: 1 })
    expect(events[2]).toMatchObject({ button: 'left', buttons: 0 })
  })

  it('按住期间取消或失败时仍补一次抬起', async () => {
    const events: Record<string, unknown>[] = []
    const controller = new AbortController()
    const sender: PointerSender = {
      send: (_method, params) => {
        events.push(params)
        if (params['type'] === 'mousePressed') setTimeout(() => controller.abort(), 10)
        return Promise.resolve({})
      },
    }
    await expect(dispatchHold(sender, { x: 1, y: 2 }, 500, { timeoutMs: 1000, signal: controller.signal })).rejects.toThrow()
    expect(events[events.length - 1]).toMatchObject({ type: 'mouseReleased', buttons: 0 })
  })

  it('释放失败时报告按键状态未知', async () => {
    const events: Record<string, unknown>[] = []
    const sender: PointerSender = {
      send: (_method, params) => {
        events.push(params)
        if (params['type'] === 'mouseReleased') return Promise.reject(new Error('release failed'))
        return Promise.resolve({})
      },
    }
    const trace = await dispatchHold(sender, { x: 1, y: 2 }, 1, { timeoutMs: 1000 })
    expect(trace).toMatchObject({ pressed: true, released: false, buttonState: 'unknown' })
    expect(events.map(event => event['type'])).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased'])
  })
})

describe('dispatchTouch', () => {
  it('tap 发出 touchStart/touchEnd，不带鼠标事件', async () => {
    const { sender, events } = recorder()
    const trace = await dispatchTouch(sender, { action: 'tap', from: { x: 10, y: 20 }, durationMs: 1 }, { timeoutMs: 1000 })
    expect(trace).toMatchObject({ started: true, ended: true, touchState: 'up', steps: 1, durationMs: 1 })
    expect(events.map(event => event['type'])).toEqual(['touchStart', 'touchEnd'])
    const start = events[0] as { touchPoints?: Record<string, unknown>[] }
    expect(start.touchPoints?.[0]).toMatchObject({ x: 10, y: 20, id: 1 })
  })

  it('long_press 保持时长并最终 touchEnd', async () => {
    const { sender, events } = recorder()
    const started = Date.now()
    const trace = await dispatchTouch(sender, { action: 'long_press', from: { x: 5, y: 6 }, durationMs: 60 }, { timeoutMs: 1000 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(45)
    expect(trace).toMatchObject({ touchState: 'up', durationMs: 60 })
    expect(events.map(event => event['type'])).toEqual(['touchStart', 'touchEnd'])
  })

  it('swipe 分步 touchMove 到终点，步数与路径一致', async () => {
    const { sender, events } = recorder()
    const trace = await dispatchTouch(sender, { action: 'swipe', from: { x: 0, y: 0 }, to: { x: 40, y: 0 }, durationMs: 20 }, { timeoutMs: 1000 })
    expect(trace.started).toBe(true)
    expect(trace.ended).toBe(true)
    expect(trace.steps).toBe(pointerPath({ x: 0, y: 0 }, { x: 40, y: 0 }).length)
    const moves = events.filter(event => event['type'] === 'touchMove')
    expect(moves).toHaveLength(trace.steps)
    const lastPoints = moves[moves.length - 1]?.['touchPoints'] as { x: number; y: number }[]
    expect(lastPoints[0]).toMatchObject({ x: 40, y: 0 })
    expect(events[0]?.['type']).toBe('touchStart')
    expect(events[events.length - 1]?.['type']).toBe('touchEnd')
  })

  it('移动途中失败时补发 touchCancel', async () => {
    const events: Record<string, unknown>[] = []
    const sender: PointerSender = {
      send: (_method, params) => {
        events.push(params)
        if (params['type'] === 'touchMove') return Promise.reject(new Error('touch broke'))
        return Promise.resolve({})
      },
    }
    await expect(dispatchTouch(sender, { action: 'swipe', from: { x: 0, y: 0 }, to: { x: 30, y: 0 }, durationMs: 5 }, { timeoutMs: 1000 })).rejects.toThrow(/touch broke/)
    expect(events[events.length - 1]).toMatchObject({ type: 'touchCancel', touchPoints: [] })
  })
})

