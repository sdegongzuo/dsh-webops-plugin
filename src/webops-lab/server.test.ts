import { describe, expect, it, afterEach } from 'vitest'
import { LAB_EXPORT_BODY, startLab, type LabServer } from './server.ts'

describe('webops-lab', () => {
  let lab: LabServer | undefined

  afterEach(async () => {
    await lab?.close()
    lab = undefined
  })

  it('提交只加一次，重置后回到零', async () => {
    lab = await startLab()
    const first = await fetch(`${lab.origin}/api/submit`, { method: 'POST' })
    expect(await first.json()).toMatchObject({ submit: 1 })
    await fetch(`${lab.origin}/api/submit`, { method: 'POST' })
    expect(lab.state().submit).toBe(2)
    await fetch(`${lab.origin}/api/reset?case=submit`, { method: 'POST' })
    expect(lab.state().submit).toBe(0)
    expect(lab.state().fast).toBe(0)
  })

  it('同名请求按查询分开计数，失败响应不是成功', async () => {
    lab = await startLab()
    await fetch(`${lab.origin}/api/named?op=save`)
    await fetch(`${lab.origin}/api/named?op=save&which=b`)
    await fetch(`${lab.origin}/api/named?op=other`)
    expect(lab.state().echo).toEqual({ save: 2, other: 1 })
    const failed = await fetch(`${lab.origin}/api/fail`)
    expect(failed.status).toBe(422)
    expect(await failed.json()).toEqual({ ok: false, error: 'business' })
  })

  it('导出正文固定，登录页不算文件', async () => {
    lab = await startLab()
    const file = await fetch(`${lab.origin}/api/export?name=report.txt`)
    expect(await file.text()).toBe(LAB_EXPORT_BODY)
    const login = await fetch(`${lab.origin}/api/export-login`)
    expect(await login.text()).toContain('sign in')
    expect(lab.state().exportCount).toBe(2)
    const page = await fetch(`${lab.origin}/`)
    expect(await page.text()).toContain('id="submit"')
  })
})
