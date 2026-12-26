import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const { createBrowserHistory, isRecordableUrl } = createRequire(import.meta.url)('./browser-history.cjs')

const tempDirs: string[] = []

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-browser-history-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('browser-history', () => {
  it('只记录 http(s) 地址，过滤内部与空地址', () => {
    expect(isRecordableUrl('https://example.com/a')).toBe(true)
    expect(isRecordableUrl('http://localhost:3000/test')).toBe(true)
    expect(isRecordableUrl('about:blank')).toBe(false)
    expect(isRecordableUrl('chrome-error://chromewebdata/')).toBe(false)
    expect(isRecordableUrl('file:///D:/test.html')).toBe(false)
    expect(isRecordableUrl('javascript:alert(1)')).toBe(false)
    expect(isRecordableUrl('')).toBe(false)
  })

  it('记录访问、5 分钟内同 URL 去重合并，并在超过窗口后新建条目', () => {
    const dir = makeTempDir()
    let now = 1_700_000_000_000
    const history = createBrowserHistory({ storageDir: dir, now: () => now, saveDebounceMs: 0 })

    const first = history.recordVisit({ url: 'https://example.com', title: '', actor: 'agent' })
    expect(first.title).toBe('https://example.com')
    expect(first.visitCount).toBe(1)
    expect(first.actor).toBe('agent')

    now += 60_000
    const merged = history.recordVisit({ url: 'https://example.com', title: 'Example Domain', actor: 'human' })
    expect(merged.id).toBe(first.id)
    expect(merged.visitCount).toBe(2)
    expect(merged.title).toBe('Example Domain')
    expect(merged.actor).toBe('human')
    expect(history.stats().total).toBe(1)

    now += 6 * 60_000
    const second = history.recordVisit({ url: 'https://example.com', title: 'Example Again', actor: 'human' })
    expect(second.id).not.toBe(first.id)
    expect(history.stats().total).toBe(2)
  })

  it('页面标题延迟到达时回填最近匹配记录并持久化', () => {
    const dir = makeTempDir()
    const history = createBrowserHistory({ storageDir: dir, saveDebounceMs: 0 })
    history.recordVisit({ url: 'https://news.ycombinator.com/', title: '', actor: 'human' })

    expect(history.updateTitle('https://news.ycombinator.com/', 'Hacker News')).toBe(true)
    expect(history.updateTitle('https://news.ycombinator.com/', 'Hacker News')).toBe(false)

    const reloaded = createBrowserHistory({ storageDir: dir, saveDebounceMs: 0 })
    const items = reloaded.query()
    expect(items).toHaveLength(1)
    expect(items[0].title).toBe('Hacker News')
    expect(items[0].actor).toBe('human')
  })

  it('支持按关键词与来源（人工/Agent）筛选、单条删除与清空', () => {
    const dir = makeTempDir()
    let now = 1_700_000_000_000
    const history = createBrowserHistory({ storageDir: dir, now: () => now, saveDebounceMs: 0 })

    const a = history.recordVisit({ url: 'https://github.com/deepseek-ai', title: 'DeepSeek GitHub', actor: 'human' })
    now += 1000
    history.recordVisit({ url: 'https://developer.mozilla.org/zh-CN/', title: 'MDN Web Docs', actor: 'agent' })

    expect(history.query({ actor: 'human' }).map((i: { url: string }) => i.url)).toEqual(['https://github.com/deepseek-ai'])
    expect(history.query({ actor: 'agent' }).map((i: { url: string }) => i.url)).toEqual(['https://developer.mozilla.org/zh-CN/'])
    expect(history.query({ search: 'mdn docs' }).map((i: { url: string }) => i.url)).toEqual(['https://developer.mozilla.org/zh-CN/'])

    expect(history.remove(a.id)).toBe(true)
    expect(history.stats().total).toBe(1)

    expect(history.clear()).toBe(true)
    expect(history.stats().total).toBe(0)
    expect(JSON.parse(readFileSync(history.filePath, 'utf8'))).toEqual([])
  })

  it('超出 maxEntries 上限时裁剪最旧记录，损坏 JSON 文件可安全兜底', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'browser-history.json'), '{not-valid-json', 'utf8')
    let now = 1_700_000_000_000
    const history = createBrowserHistory({ storageDir: dir, maxEntries: 3, now: () => now, saveDebounceMs: 0 })
    expect(history.stats().total).toBe(0)

    for (let i = 1; i <= 5; i++) {
      now += 1000
      history.recordVisit({ url: `https://example.com/${i}`, title: `Page ${i}`, actor: 'human' })
    }
    expect(history.query().map((item: { url: string }) => item.url)).toEqual([
      'https://example.com/5',
      'https://example.com/4',
      'https://example.com/3',
    ])
  })

  it('地址栏联想按 URL 去重并优先匹配域名与前缀', () => {
    const dir = makeTempDir()
    let now = 1_700_000_000_000
    const history = createBrowserHistory({ storageDir: dir, now: () => now, saveDebounceMs: 0 })

    history.recordVisit({ url: 'https://docs.example.com/guide', title: 'Guide', actor: 'agent' })
    now += 10 * 60_000
    history.recordVisit({ url: 'https://github.com/openai', title: 'GitHub Org', actor: 'human' })
    now += 10 * 60_000
    history.recordVisit({ url: 'https://example.com/about-github', title: 'About', actor: 'human' })
    now += 10 * 60_000
    history.recordVisit({ url: 'https://github.com/openai', title: 'GitHub Org', actor: 'human' })

    const results = history.suggest('github', 5)
    expect(results.map((r: { url: string }) => r.url)).toEqual([
      'https://github.com/openai',
      'https://example.com/about-github',
    ])
  })

  it('维护最近关闭标签页栈，按后进先出或指定 id 恢复', () => {
    const dir = makeTempDir()
    const history = createBrowserHistory({ storageDir: dir, maxClosedTabs: 3, saveDebounceMs: 0 })

    expect(history.pushClosedTab({ url: 'about:blank', title: '', actor: 'human' })).toBeUndefined()
    const c1 = history.pushClosedTab({ url: 'https://a.com', title: 'A', actor: 'human' })
    const c2 = history.pushClosedTab({ url: 'https://b.com', title: 'B', actor: 'agent' })
    const c3 = history.pushClosedTab({ url: 'https://c.com', title: 'C', actor: 'human' })

    expect(history.listClosedTabs().map((i: { url: string }) => i.url)).toEqual(['https://c.com', 'https://b.com', 'https://a.com'])
    expect(history.popClosedTab(c2.id)?.url).toBe('https://b.com')
    expect(history.popClosedTab()?.url).toBe('https://c.com')
    expect(history.popClosedTab()?.url).toBe('https://a.com')
    expect(history.popClosedTab()).toBeUndefined()
    expect(c1.actor).toBe('human')
    expect(c3.actor).toBe('human')
  })

  it('持久化与内存记录脱敏 URL 敏感参数/hash/凭据与标题敏感串，保留非敏感参数', () => {
    const dir = makeTempDir()
    let now = 1_700_000_000_000
    const history = createBrowserHistory({ storageDir: dir, now: () => now, saveDebounceMs: 0 })

    history.recordVisit({
      url: 'https://example.com/p?token=SECRET&page=2',
      title: 'Auth token=SECRET page',
      actor: 'agent',
    })
    now += 1000
    history.recordVisit({
      url: 'https://user:pass@example.com/p#access_token=SECRET',
      title: 'https://user:pass@example.com/p#access_token=SECRET',
      actor: 'human',
    })
    now += 1000
    history.recordVisit({
      url: 'https://example.com/items?rev=2&page=1&sort=asc',
      title: 'Items list',
      actor: 'agent',
    })
    history.flush()

    const disk = readFileSync(history.filePath, 'utf8')
    expect(disk).not.toContain('SECRET')
    expect(disk).not.toContain(':pass@')
    expect(disk).toContain('page=2')
    expect(disk).toContain('https://example.com/items?rev=2&page=1&sort=asc')

    const reloaded = createBrowserHistory({ storageDir: dir, now: () => now, saveDebounceMs: 0 })
    const urls = reloaded.query().map((i: { url: string }) => i.url)
    expect(urls).toEqual([
      'https://example.com/items?rev=2&page=1&sort=asc',
      'https://user:redacted@example.com/p#access_token=%5Bredacted%5D',
      'https://example.com/p?token=%5Bredacted%5D&page=2',
    ])
    expect(reloaded.query()[2].title).toBe('Auth token=[redacted] page')

    // 旧版未脱敏历史文件重新加载时也会脱敏
    const legacyDir = makeTempDir()
    writeFileSync(join(legacyDir, 'browser-history.json'), JSON.stringify([{
      id: 'hist-legacy',
      url: 'https://example.com/old?session_id=SECRET&rev=2',
      title: 'Legacy password=SECRET',
      visitedAt: now,
      visitCount: 1,
      actor: 'agent',
    }]), 'utf8')
    const legacy = createBrowserHistory({ storageDir: legacyDir, now: () => now, saveDebounceMs: 0 })
    const legacyItem = legacy.query()[0]
    expect(legacyItem.url).toBe('https://example.com/old?session_id=%5Bredacted%5D&rev=2')
    expect(legacyItem.title).toBe('Legacy password=[redacted]')
  })
})
