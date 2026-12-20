import { appendFileSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { SDK_VERSION } from './help.ts'
import { BrowserError } from '../../browser/types.ts'

const cleaned = new Map<string, string>()

/** 只记录动作计数与域名，不存代码、参数、页面内容或完整网址。 */
export class ExecuteAudit {
  private readonly start = performance.now()
  private readonly domains = new Set<string>()
  readonly flags = new Set<string>()
  private readonly counts: Record<string, number> = Object.create(null)
  bytes = 0

  op(name: string) { this.counts[name] = (this.counts[name] ?? 0) + 1 }
  visit(url: string) {
    try { const domain = new URL(url).hostname; if (domain) this.domains.add(domain) } catch { /* 空白页 */ }
  }

  write(session: string, mode: 'page' | 'script', directory?: string, failure?: unknown) {
    const root = directory ?? (process.env['DSH_HOME'] ? join(process.env['DSH_HOME'], 'plugins', 'dsh-webops-plugin') : undefined)
    if (!root || !isAbsolute(root)) return
    try {
      const dir = join(root, 'webops-audit')
      const ts = new Date().toISOString()
      const day = ts.slice(0,10)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (lstatSync(dir).isSymbolicLink()) return
      if (cleaned.get(dir) !== day) {
        const cutoff = Date.parse(day) - 6 * 86400000
        for (const name of readdirSync(dir)) {
          if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && Date.parse(name.slice(0,10)) < cutoff
            && lstatSync(join(dir,name)).isFile()) unlinkSync(join(dir,name))
        }
        cleaned.set(dir,day)
      }
      const ops = Object.values(this.counts).reduce((n,count)=>n+count,0)
      const file = join(dir, day + '.jsonl')
      try { if (!lstatSync(file).isFile()) return } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      appendFileSync(file, JSON.stringify({
        ts, session_id:session, mode, sdk_version:SDK_VERSION, duration_ms:Math.round(performance.now()-this.start),
        ops_total:ops, ops_counts:this.counts, domains_visited:[...this.domains], artifact_bytes:this.bytes,
        failure_code:failure instanceof BrowserError ? failure.code : failure ? 'UNKNOWN' : undefined,
        audit_flags:[...this.flags], single_step_script_flag:mode==='script' && ops<=2,
      })+'\n', { mode:0o600 })
    } catch (error) { console.warn('网页执行审计写入失败', error) }
  }
}
