import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
// @ts-expect-error fixture 脚本为无类型声明的 mjs 模块
import { makePdf as rawMakePdf } from '../../scripts/eval/step0/step0-fixtures.mjs'
const makePdf: (scan?: boolean) => Buffer = rawMakePdf
import { BrowserRuntime } from './index.ts'
import type { BrowserFetchResource, BrowserProvider } from './types.ts'
import { extractPdfText, formatPdfText, isPdfContentType } from './fetch-pdf.ts'

function buildPdf(objects: string[], trailerExtra = ''): Buffer {
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((body, idx) => {
    const offset = pdf.length
    pdf += `${idx + 1} 0 obj\n${body}\nendobj\n`
    return `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  const xrefOffset = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function buildBinaryPdf(objects: (string | { dict: string; data: Buffer })[], trailerExtra = ''): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = []
  let pos = chunks[0]!.length
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pos)
    const obj = objects[i]!
    if (typeof obj === 'string') {
      const part = Buffer.from(`${i + 1} 0 obj\n${obj}\nendobj\n`, 'latin1')
      chunks.push(part)
      pos += part.length
    } else {
      const head = Buffer.from(`${i + 1} 0 obj\n<< ${obj.dict} /Length ${obj.data.length} >>\nstream\n`, 'latin1')
      const tail = Buffer.from('\nendstream\nendobj\n', 'latin1')
      chunks.push(head, obj.data, tail)
      pos += head.length + obj.data.length + tail.length
    }
  }
  const xrefOffset = pos
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${xrefOffset}\n%%EOF\n`
  chunks.push(Buffer.from(xref, 'latin1'))
  return Buffer.concat(chunks)
}

function makeMockProvider(resourcesByUrl: Record<string, BrowserFetchResource>): BrowserProvider {
  return {
    id: 'mock-pdf-provider',
    available: () => true,
    async open() { return { id: 't1', targetId: 't1', url: 'http://fixture.test/', title: '', epoch: 1 } },
    async close() {},
    async navigate() { throw new Error('unexpected tab escalation') },
    async observe() { throw new Error('unexpected observe') },
    async tabs() { throw new Error('unexpected tabs') },
    async mutate() { throw new Error('unexpected mutate') },
    async console() { throw new Error('unexpected console') },
    async network() { throw new Error('unexpected network') },
    async execute() { throw new Error('unexpected execute') },
    async locate() { throw new Error('unexpected locate') },
    async revalidate() { throw new Error('unexpected revalidate') },
    async fetchL0(req) {
      return req.urls.map(u => resourcesByUrl[u] ?? { url: u, ok: false, error: 'missing' })
    },
  }
}

describe('isPdfContentType', () => {
  it('识别带参数的 application/pdf 并排除其他类型', () => {
    expect(isPdfContentType('application/pdf')).toBe(true)
    expect(isPdfContentType('APPLICATION/PDF; charset=binary')).toBe(true)
    expect(isPdfContentType('  application/pdf ; name="a.pdf" ')).toBe(true)
    expect(isPdfContentType('text/html')).toBe(false)
    expect(isPdfContentType('application/pdfx')).toBe(false)
    expect(isPdfContentType('application/octet-stream')).toBe(false)
    expect(isPdfContentType(undefined)).toBe(false)
  })
})

describe('extractPdfText', () => {
  it('提取 D1 5页中英混合 UTF-16BE 文本并对齐页码', () => {
    const info = extractPdfText(makePdf(false))
    expect(info.status).toBe('ok')
    expect(info.pageCount).toBe(5)
    expect(info.pages).toHaveLength(5)
    expect(info.pages?.[0]?.text).toBe('第1页 Relay 核定容量 12 MW')
    expect(info.pages?.[3]).toEqual({ page: 4, text: '第4页 Relay 核定容量 78 MW' })
    expect(formatPdfText(info)).toContain('--- Page 4 ---\n第4页 Relay 核定容量 78 MW')
  })

  it('扫描件无文本层返回 no_text 且不输出正文', () => {
    const info = extractPdfText(makePdf(true))
    expect(info.status).toBe('no_text')
    expect(info.pageCount).toBe(5)
    expect(formatPdfText(info)).toBeUndefined()
  })

  it('损坏或非 PDF 内容返回 corrupted', () => {
    expect(extractPdfText(Buffer.from('%PDF-broken', 'latin1')).status).toBe('corrupted')
    expect(extractPdfText(Buffer.from('<html>not a PDF</html>', 'utf8')).status).toBe('corrupted')
    expect(extractPdfText(Buffer.alloc(0)).status).toBe('corrupted')
  })

  it('truncated=true 时拒绝解析正文，即便前缀为合法 PDF', () => {
    const large = Buffer.concat([makePdf(false), Buffer.alloc(2_000_000, 32)])
    const info = extractPdfText(large, { truncated: true })
    expect(info.status).toBe('truncated')
    expect(info.pages).toBeUndefined()
    expect(formatPdfText(info)).toBeUndefined()
  })

  it('支持 FlateDecode、非恒等 ToUnicode(bfchar/bfrange数组/代理对)、嵌套 /Pages、TJ、转义与操作符换行', () => {
    const cmap = Buffer.from(
      `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
1 begincodespacerange
<0001> <00FF>
endcodespacerange
2 beginbfchar
<0001> <4E2D>
<0002> <6587>
endbfchar
2 beginbfrange
<0003> <0004> [<0041> <D83DDE00>]
<0010> <0011> <0058>
endbfrange
endcmap
end end`,
      'latin1',
    )
    const content1 = Buffer.from(
      'BT /F1 12 Tf 1 0 0 1 50 700 Tm [<0001> -50 <0002> -150 <0003> <0004>] TJ 0 -20 Td <00100011> Tj ET',
      'latin1',
    )
    const content2 = Buffer.from(
      'BT /F2 12 Tf 14 TL 50 700 Td (Hi \\(ok\\) \\\\ \\101) Tj T* (Next) \' 0 0 (Third) " ET',
      'latin1',
    )
    const pdf = buildBinaryPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 2 /Resources << /Font << /F1 4 0 R /F2 6 0 R >> >> >>',
      '<< /Type /Pages /Parent 2 0 R /Kids [7 0 R 9 0 R] /Count 2 >>',
      '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 5 0 R >>',
      { dict: '/Filter /FlateDecode', data: deflateSync(cmap) },
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      '<< /Type /Page /Parent 3 0 R /Contents 8 0 R >>',
      { dict: '/Filter /FlateDecode', data: deflateSync(content1) },
      '<< /Type /Page /Parent 3 0 R /Contents 10 0 R >>',
      { dict: '/Filter /FlateDecode', data: deflateSync(content2) },
    ])
    const info = extractPdfText(pdf)
    expect(info.status).toBe('ok')
    expect(info.pageCount).toBe(2)
    expect(info.pages?.[0]?.text).toBe('中文 A😀\nXY')
    expect(info.pages?.[1]?.text).toBe('Hi (ok) \\ A\nNext\nThird')
  })

  it('支持继承 /Resources /Font 且子页可覆盖同名引用', () => {
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 4 0 R >> >> >>',
      '<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      '<< /Length 36 >>\nstream\nBT /F1 12 Tf 10 10 Td (Inherited) Tj ET\nendstream',
    ])
    const info = extractPdfText(pdf)
    expect(info.status).toBe('ok')
    expect(info.pages?.[0]?.text).toBe('Inherited')
  })

  it('无 ToUnicode 时 /Encoding /Identity-H 按 UTF-16BE 解码，单字节支持常见 WinAnsi 标点', () => {
    const utf16Hex = Buffer.from('测试', 'utf16le').swap16().toString('hex')
    const pdf = buildBinaryPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
      '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      { dict: '', data: Buffer.concat([Buffer.from(`BT /F1 12 Tf 10 20 Td <${utf16Hex}> Tj /F2 12 Tf 0 -12 Td (`, 'latin1'), Buffer.from([0x93, 0x61, 0x94, 0x20, 0x97, 0x20, 0x62]), Buffer.from(') Tj ET', 'latin1')]) },
    ])
    const info = extractPdfText(pdf)
    expect(info.status).toBe('ok')
    expect(info.pages?.[0]?.text).toBe('测试\n“a” — b')
  })

  it('遇 /Encrypt 返回 encrypted', () => {
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [] /Count 0 >>',
      '<< /Filter /Standard /V 2 /R 3 >>',
    ], '/Encrypt 3 0 R ')
    expect(extractPdfText(pdf).status).toBe('encrypted')
  })

  it('遇 /ObjStm 返回 unsupported', () => {
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /ObjStm /N 1 /First 5 /Length 10 >>\nstream\n1 0 <<>>  \nendstream',
    ])
    expect(extractPdfText(pdf).status).toBe('unsupported')
  })

  it('遇未实现 /Filter 或 /DecodeParms /Predictor 返回 unsupported', () => {
    const ascii85 = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
      '<< /Filter /ASCII85Decode /Length 4 >>\nstream\n9jqo\nendstream',
    ])
    expect(extractPdfText(ascii85).status).toBe('unsupported')

    const predictor = buildBinaryPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
      { dict: '/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 1 >>', data: deflateSync(Buffer.from('BT ET')) },
    ])
    expect(extractPdfText(predictor).status).toBe('unsupported')
  })

  it('FlateDecode 解压输出超过 maxOutputLength 时拒绝解压', () => {
    const bomb = deflateSync(Buffer.alloc(200_000, 0x41))
    const pdf = buildBinaryPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
      { dict: '/Filter /FlateDecode', data: bomb },
    ])
    const info = extractPdfText(pdf, { maxStreamBytes: 10_000, maxTotalInflatedBytes: 20_000 })
    expect(info.status).toBe('unsupported')
  })

  it('循环 /Pages 树返回 corrupted 且不死循环', () => {
    const pdf = buildPdf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >>',
    ])
    expect(extractPdfText(pdf).status).toBe('corrupted')
  })

  it('已取消的 AbortSignal 抛出 AbortError', () => {
    const controller = new AbortController()
    controller.abort()
    expect(() => extractPdfText(makePdf(false), { signal: controller.signal })).toThrow(/abort/i)
  })
})

describe('BrowserRuntime.fetch PDF 接线', () => {
  it('仅在 status=ok 时写 text，保留 base64，截断拒析，且不触发 L1 tab 升级', async () => {
    const good = makePdf(false)
    const scan = makePdf(true)
    const broken = Buffer.from('%PDF-broken', 'latin1')
    const wrong = Buffer.from(`not a PDF ${'html-body '.repeat(15)}`, 'utf8')
    const large = Buffer.concat([good, Buffer.alloc(2_000_000, 32)])

    const base = 'http://fixture.test'
    const provider = makeMockProvider({
      [`${base}/good`]: { url: `${base}/good`, ok: true, status: 200, contentType: 'application/pdf', base64: good.toString('base64'), bytes: good.length, truncated: false },
      [`${base}/scan`]: { url: `${base}/scan`, ok: true, status: 200, contentType: 'application/pdf', base64: scan.toString('base64'), bytes: scan.length, truncated: false },
      [`${base}/broken`]: { url: `${base}/broken`, ok: true, status: 200, contentType: 'application/pdf', base64: broken.toString('base64'), bytes: broken.length, truncated: false },
      [`${base}/wrong`]: { url: `${base}/wrong`, ok: true, status: 200, contentType: 'text/html', text: wrong.toString('utf8'), bytes: wrong.length, truncated: false },
      [`${base}/large`]: { url: `${base}/large`, ok: true, status: 200, contentType: 'application/pdf', base64: large.subarray(0, 2_000_000).toString('base64'), bytes: large.length, truncated: true },
    })

    const ctx = new Context()
    await ctx.plugin(BrowserRuntime, {})
    const browser = ctx.browser
    browser.registerProvider(provider)
    const caller = { ownerId: 'test-pdf' }
    try {
      const { id: sessionId } = await browser.open({ url: base }, caller)
      const res = await browser.fetch({
        sessionId,
        urls: [`${base}/good`, `${base}/scan`, `${base}/broken`, `${base}/wrong`, `${base}/large`],
        transport: 'auto',
      }, caller)
      const [pGood, pScan, pBroken, pWrong, pLarge] = res.pages
      expect(pGood?.transport_used).toBe('fetch')
      expect(pGood?.pdf?.status).toBe('ok')
      expect(pGood?.text).toContain('第4页 Relay 核定容量 78 MW')
      expect(Buffer.from(pGood?.base64 ?? '', 'base64').equals(good)).toBe(true)

      expect(pScan?.transport_used).toBe('fetch')
      expect(pScan?.pdf?.status).toBe('no_text')
      expect(pScan?.text).toBeUndefined()
      expect(pScan?.base64).toBeDefined()

      expect(pBroken?.transport_used).toBe('fetch')
      expect(pBroken?.pdf?.status).toBe('corrupted')
      expect(pBroken?.text).toBeUndefined()

      expect(pWrong?.transport_used).toBe('fetch')
      expect(pWrong?.pdf).toBeUndefined()
      expect(pWrong?.text).toContain('not a PDF')

      expect(pLarge?.transport_used).toBe('fetch')
      expect(pLarge?.pdf?.status).toBe('truncated')
      expect(pLarge?.text).toBeUndefined()
      expect(pLarge?.truncated).toBe(true)
      expect(Buffer.from(pLarge?.base64 ?? '', 'base64').length).toBe(2_000_000)
    } finally {
      browser.releaseCaller(caller)
      await browser.dispose()
    }
  })
})
