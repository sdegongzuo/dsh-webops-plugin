import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const guard: {
  humanBlocksCommand: (holder: string, method: string) => boolean
  pickBlocksCommand: (method: string) => boolean
  HUMAN_WRITE_METHODS: string[]
} = nodeRequire('./command-guard.cjs')
const { humanBlocksCommand, pickBlocksCommand, HUMAN_WRITE_METHODS } = guard

describe('host command guard', () => {
  it('人工持有时拒绝输入、导航和弹框关闭，只读方法仍放行', () => {
    expect(humanBlocksCommand('human', 'Input.dispatchMouseEvent')).toBe(true)
    expect(humanBlocksCommand('human', 'Page.navigate')).toBe(true)
    expect(humanBlocksCommand('human', 'Page.handleJavaScriptDialog')).toBe(true)
    expect(humanBlocksCommand('human', 'DOM.setFileInputFiles')).toBe(true)
    expect(humanBlocksCommand('human', 'Runtime.evaluate')).toBe(false)
    expect(humanBlocksCommand('agent', 'Page.handleJavaScriptDialog')).toBe(false)
    expect(HUMAN_WRITE_METHODS).toContain('Page.handleJavaScriptDialog')
  })

  it('点选进行时拦住写操作，Runtime.evaluate 仍放行', () => {
    expect(pickBlocksCommand('Input.dispatchMouseEvent')).toBe(true)
    expect(pickBlocksCommand('Page.navigate')).toBe(true)
    expect(pickBlocksCommand('Page.reload')).toBe(true)
    expect(pickBlocksCommand('DOM.setFileInputFiles')).toBe(true)
    expect(pickBlocksCommand('Runtime.evaluate')).toBe(false)
    expect(pickBlocksCommand('Page.captureScreenshot')).toBe(false)
  })
})
