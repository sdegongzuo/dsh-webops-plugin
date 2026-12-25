import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'

const nodeRequire = createRequire(import.meta.url)
const {
  buildAnnotateProbeExpression,
  describeAnnotateTarget,
  refreshAnnotateBoxes,
} = nodeRequire('./annotate-probe.cjs') as {
  buildAnnotateProbeExpression: (x: number, y: number) => string
  describeAnnotateTarget: (send: (m: string, p: Record<string, unknown>) => Promise<unknown>, x: number, y: number) => Promise<Record<string, unknown>>
  refreshAnnotateBoxes: (send: (m: string, p: Record<string, unknown>) => Promise<unknown>, selectors: string[]) => Promise<unknown[]>
}

describe('annotate-probe', () => {
  it('generates read-only expression that skips form values, contenteditable, and secret fields', () => {
    const expr = buildAnnotateProbeExpression(42, 84)
    expect(expr).toContain('document.elementFromPoint(px, py)')
    expect(expr).toContain('el.shadowRoot.elementFromPoint')
    expect(expr).toContain('isFormField || isSecretField')
    expect(expr).toContain('isEditableHost')
    expect(expr).toContain('containsEditable')
    expect(expr).toContain('getRootNode')
    expect(expr).toContain('querySelectorAll')
    expect(expr).toContain("' >> '")
    expect(expr).toContain('\\bcc-')
    expect(expr).not.toContain("|^cc-")
    expect(expr).toContain('data-test-id')
    expect(expr).toContain("checkbox: 'checkbox'")
    expect(expr).not.toContain('.value')
  })

  it('returns target payload from CDP Runtime.evaluate', async () => {
    const send = vi.fn(async () => ({
      result: {
        value: {
          ok: true,
          url: 'https://example.com',
          title: 'Demo',
          target: { kind: 'element', tag: 'button', selector: '#go', selectorUnique: true, x: 10, y: 20 },
        },
      },
    }))
    const res = await describeAnnotateTarget(send, 10, 20)
    expect(res['ok']).toBe(true)
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ returnByValue: true }))
  })

  it('rejects invalid coordinates without calling CDP', async () => {
    const send = vi.fn()
    await expect(describeAnnotateTarget(send, Number.NaN, 10)).resolves.toEqual({ ok: false, reason: 'miss' })
    expect(send).not.toHaveBeenCalled()
  })

  it('refreshes boxes in batch and short-circuits empty lists', async () => {
    const send = vi.fn(async () => ({ result: { value: [{ x: 1, y: 2, width: 30, height: 20 }] } }))
    await expect(refreshAnnotateBoxes(send, [])).resolves.toEqual([])
    expect(send).not.toHaveBeenCalled()
    await expect(refreshAnnotateBoxes(send, ['#a'])).resolves.toEqual([{ x: 1, y: 2, width: 30, height: 20 }])
  })
})
