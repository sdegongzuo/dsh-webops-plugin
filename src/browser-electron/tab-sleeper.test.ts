import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const { canSleepTab, selectTabsToSleep } = nodeRequire('./tab-sleeper.cjs') as {
  canSleepTab: (entry: Record<string, unknown>, context: {
    activeTabId?: string
    now: number
    sleepAfterMs: number
    unownedSleepAfterMs?: number
    isOwned?: (tabId: string) => boolean
    isBusy?: (tabId: string) => boolean
  }) => boolean
  selectTabsToSleep: (entries: Record<string, unknown>[], context: {
    activeTabId?: string
    now: number
    sleepAfterMs: number
    unownedSleepAfterMs?: number
    isOwned?: (tabId: string) => boolean
    isBusy?: (tabId: string) => boolean
  }) => string[]
}

describe('tab-sleeper', () => {
  const now = 20 * 60 * 1000
  const sleepAfterMs = 15 * 60 * 1000

  it('严格豁免前台、人工持有、历史页、已休眠、忙碌中与未满阈值的标签', () => {
    const base = { holder: 'agent', sleeping: false, isHistoryTab: false, lastActiveAt: 1000 }
    expect(canSleepTab({ ...base, id: 't-active' }, { activeTabId: 't-active', now, sleepAfterMs })).toBe(false)
    expect(canSleepTab({ ...base, id: 't-human', holder: 'human' }, { activeTabId: 'other', now, sleepAfterMs })).toBe(false)
    expect(canSleepTab({ ...base, id: 't-hist', isHistoryTab: true }, { activeTabId: 'other', now, sleepAfterMs })).toBe(false)
    expect(canSleepTab({ ...base, id: 't-gw', isGatewayTab: true }, { activeTabId: 'other', now, sleepAfterMs })).toBe(false)
    expect(canSleepTab({ ...base, id: 't-slept', sleeping: true }, { activeTabId: 'other', now, sleepAfterMs })).toBe(false)
    expect(canSleepTab({ ...base, id: 't-busy' }, { activeTabId: 'other', now, sleepAfterMs, isBusy: id => id === 't-busy' })).toBe(false)
    expect(canSleepTab({ ...base, id: 't-recent', lastActiveAt: now - 1000 }, { activeTabId: 'other', now, sleepAfterMs })).toBe(false)
  })

  it('按最久未使用顺序选出符合休眠条件的后台标签', () => {
    const entries = [
      { id: 't1', holder: 'agent', sleeping: false, isHistoryTab: false, lastActiveAt: 5000 },
      { id: 't2', holder: 'agent', sleeping: false, isHistoryTab: false, lastActiveAt: 1000 },
      { id: 't3', holder: 'agent', sleeping: false, isHistoryTab: false, lastActiveAt: 3000 },
      { id: 't-active', holder: 'agent', sleeping: false, isHistoryTab: false, lastActiveAt: 500 },
      { id: 't-human', holder: 'human', sleeping: false, isHistoryTab: false, lastActiveAt: 500 },
    ]
    const selected = selectTabsToSleep(entries, { activeTabId: 't-active', now, sleepAfterMs })
    expect(selected).toEqual(['t2', 't3', 't1'])
  })

  it('已释放/无归属的后台标签按更短阈值优先休眠，有归属标签维持原阈值', () => {
    const idle3m = { holder: 'agent', sleeping: false, isHistoryTab: false, lastActiveAt: now - 3 * 60 * 1000 }
    const ctx = {
      activeTabId: 't-active',
      now,
      sleepAfterMs: 15 * 60 * 1000,
      unownedSleepAfterMs: 2 * 60 * 1000,
      isOwned: (id: string) => id === 't-owned',
    }
    expect(canSleepTab({ ...idle3m, id: 't-unowned' }, ctx)).toBe(true)
    expect(canSleepTab({ ...idle3m, id: 't-owned' }, ctx)).toBe(false)
    expect(canSleepTab({ ...idle3m, id: 't-human', holder: 'human' }, ctx)).toBe(false)
  })
})
