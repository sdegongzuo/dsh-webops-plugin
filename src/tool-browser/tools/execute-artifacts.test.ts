import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ExecuteArtifacts } from './execute-artifacts.ts'

describe('执行存档幂等与覆盖策略', () => {
  it('同名同内容直接复用同一路径与摘要，不重复占用配额', () => {
    const store = new ExecuteArtifacts()
    try {
      const first = store.save('s1', 'json', { ok: 1 }, 'same.json')
      const second = store.save('s1', 'json', { ok: 1 }, 'same.json')
      expect(second.path).toBe(first.path)
      expect(second.sha256).toBe(first.sha256)
      expect(second.bytes).toBe(first.bytes)
    } finally {
      store.release('s1')
    }
  })

  it('同名不同内容默认报错并提示覆盖方式', () => {
    const store = new ExecuteArtifacts()
    try {
      store.save('s1', 'json', { ok: 1 }, 'same.json')
      expect(() => store.save('s1', 'json', { ok: 2 }, 'same.json'))
        .toThrow(/文件名 same\.json 已存在，请换一个名字。.*overwrite:true/s)
    } finally {
      store.release('s1')
    }
  })

  it('显式 overwrite 覆盖文件并返回新摘要', () => {
    const store = new ExecuteArtifacts()
    try {
      const first = store.save('s1', 'text', 'old', 'data.txt')
      const second = store.save('s1', 'text', 'new', 'data.txt', { overwrite: true })
      expect(second.path).toBe(first.path)
      expect(second.sha256).not.toBe(first.sha256)
      expect(readFileSync(second.path, 'utf8')).toBe('new')
    } finally {
      store.release('s1')
    }
  })

  it('会话配额已满时同名同内容仍幂等复用', () => {
    const store = new ExecuteArtifacts()
    const content = 'x'.repeat(10_000_000)
    try {
      const first = store.save('s1', 'text', content, 'same.txt')
      for (let index = 0; index < 4; index++) {
        store.save('s1', 'text', content, `full-${index}.txt`)
      }
      expect(store.save('s1', 'text', content, 'same.txt')).toMatchObject({ path: first.path, sha256: first.sha256 })
    } finally {
      store.release('s1')
    }
  })
})
