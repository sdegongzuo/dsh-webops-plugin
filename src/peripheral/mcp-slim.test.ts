import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { responseResult, structuredContentFor, slimSnapshotStructuredRecord } from './mcp.ts'
// @ts-ignore 纯 ESM .mjs 脚本无 d.ts，按声明形状断言类型
import * as manifestModRaw from '../../scripts/build/write-build-manifest.mjs'
const manifestMod = manifestModRaw as unknown as { computeBuildSha: (r?: string) => { buildSha: string }; writeBuildManifest: (r?: string) => { buildSha: string } }

describe('AC-08 MCP structuredContent 双轨瘦身与无损保证', () => {
  it('内联 execute：content 携带完整紧凑值 JSON，不附 200 字摘要副本；structuredContent 仅保留控制面且字节降 ≥50%', () => {
    const value = { rows: Array.from({ length: 40 }, (_, id) => ({ id, name: 'item-' + String(id), text: '内容' + String(id) })) }
    const json = JSON.stringify(value)
    const textBody = 'script on session_id=s1 (at https://example.test/, ref epoch 1)\n' + json + '\n'
    const res = responseResult({
      ok: true, requestId: 'r1', dispatchState: 'dispatched',
      data: { session_id: 's1', method: 'script', has_value: true, epoch: 1, url: 'https://example.test/', navigated: false, truncated: false, result_state: 'inline', value },
      content: [{ type: 'text', text: textBody }],
    })
    const texts = res.content.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
    expect(texts).toContain(json)
    const scData = res.structuredContent['data'] as Record<string, unknown>
    expect(scData).not.toHaveProperty('value')
    expect(scData['session_id']).toBe('s1')
    expect(scData['url']).toBe('https://example.test/')
    expect(scData['epoch']).toBe(1)
    expect(scData['truncated']).toBe(false)
    expect(scData['counts']).toMatchObject({ value_chars: json.length })
    const fullBytes = Buffer.byteLength(JSON.stringify({ ...res.structuredContent, data: { session_id: 's1', method: 'script', has_value: true, epoch: 1, url: 'https://example.test/', navigated: false, truncated: false, result_state: 'inline', value } }))
    const slimBytes = Buffer.byteLength(JSON.stringify(res.structuredContent))
    expect(slimBytes / fullBytes).toBeLessThan(0.5)
  })

  it('快照类：文本含完整 outline 时 structuredContent 剔除 outline/refs 并给 counts，字节降 ≥50%', () => {
    const outline = Array.from({ length: 120 }, (_, i) => '- button "按钮' + String(i) + ' 测试描述文字" [ref=e' + String(i + 1) + ']').join('\n')
    const refs = Array.from({ length: 120 }, (_, i) => ({ ref: 'e' + String(i + 1), role: 'button', name: '按钮' + String(i) + ' 测试描述文字' }))
    const data = { session_id: 's1', url: 'https://example.test/', title: 'Title', epoch: 2, observation_id: 9, truncated: false, outline, refs }
    const baseline = structuredContentFor({ ok: true, dispatchState: 'dispatched', requestId: '', data, content: [] })
    const res = responseResult({ ok: true, requestId: 'r2', dispatchState: 'dispatched', data, content: [{ type: 'text', text: 'Snapshot\n' + outline }] })
    const texts = res.content.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n')
    expect(texts).toContain('按钮119')
    const scData = res.structuredContent['data'] as Record<string, unknown>
    expect(scData).not.toHaveProperty('outline')
    expect(scData).not.toHaveProperty('refs')
    expect(scData['observation_id']).toBe(9)
    expect(scData['title']).toBe('Title')
    expect(scData['counts']).toMatchObject({ refs: 120, outline_chars: outline.length })
    expect(Buffer.byteLength(JSON.stringify(res.structuredContent))).toBeLessThan(Buffer.byteLength(JSON.stringify(baseline)) * 0.5)
  })

  it('C-2 护栏：文本中找不到 outline 内容时绝不剔除 structuredContent 中的原字段', () => {
    const rec = { session_id: 's1', outline: '完整大纲只在结构化轨道里存在，文本未包含此内容', refs: [{ ref: 'e1' }] }
    const out = slimSnapshotStructuredRecord(rec, '纯文本说明，不包含大纲正文')
    expect(out.changed).toBe(false)
    expect(out.record['outline']).toBe(rec.outline)
    expect(out.record['refs']).toEqual(rec.refs)
  })
})

describe('AC-04 buildSha 构建产物哈希', () => {
  it('manifest 写入与重算一致，产物改动后哈希立即变化，map 与 manifest 自身不计入', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webops-buildsha-'))
    try {
      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'lib', 'index.js'), 'export const a = 1\n')
      writeFileSync(join(dir, 'lib', 'index.js.map'), '{"mappings":""}')
      const m = manifestMod.writeBuildManifest(dir)
      expect(manifestDiskMatch(dir, m.buildSha)).toBe(true)
      expect(manifestMod.computeBuildSha(dir).buildSha).toBe(m.buildSha)
      writeFileSync(join(dir, 'lib', 'index.js.map'), '{"mappings":"changed"}')
      expect(manifestMod.computeBuildSha(dir).buildSha).toBe(m.buildSha)
      writeFileSync(join(dir, 'lib', 'index.js'), 'export const a = 2\n')
      expect(manifestMod.computeBuildSha(dir).buildSha).not.toBe(m.buildSha)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function manifestDiskMatch(dir: string, sha: string): boolean {
  for (const sub of ['lib/build-manifest.json', 'peripheral/lib/build-manifest.json']) {
    const p = join(dir, sub)
    if (!existsSync(p)) continue
    if ((JSON.parse(readFileSync(p, 'utf8')) as { buildSha?: string }).buildSha !== sha) return false
  }
  return existsSync(join(dir, 'lib', 'build-manifest.json'))
}
