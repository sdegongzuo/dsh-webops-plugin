import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'

it('离线审计汇总跨日、损坏行、空目录和 UTC 日期过滤',()=>{
  const dir = mkdtempSync(join(tmpdir(),'audit-summary-'))
  const summary = (...args:string[])=>JSON.parse(execFileSync(process.execPath,
    ['scripts/audit-summary.mjs','--dir',dir,'--json',...args],{encoding:'utf8'}))
  try {
    expect(summary()).toMatchObject({total:0,malformed_lines:0,success_rate:0})
    writeFileSync(join(dir,'2026-01-01.jsonl'),'{"mode":"page","artifact_bytes":4}\n')
    writeFileSync(join(dir,'2026-01-02.jsonl'),[
      JSON.stringify({mode:'script',ops_total:2,duration_ms:50,single_step_script_flag:true,audit_flags:['x']}),
      '{bad',JSON.stringify({mode:'script',ops_total:8,duration_ms:100,artifact_bytes:8,failure_code:'FAIL'}),
    ].join('\n'))
    expect(summary()).toMatchObject({total:3,malformed_lines:1,success_rate:2/3,
      modes:{page:{count:1,ratio:1/3},script:{count:2,ratio:2/3}},
      script:{ops_total:{mean:5,p95:8},duration_ms:{mean:75,p95:100},single_step_script_ratio:0.5},
      failures:[{code:'FAIL',count:1}],audit_flags:{x:{count:1,ratio:1/3}},artifact_bytes:{total:12,max:8}})
    expect(summary('--from','2026-01-02')).toMatchObject({total:2,success_rate:0.5})
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('离线审计汇总支持 --days/等号参数、失败码 Top 10 与非法参数退出码',()=>{
  const dir = mkdtempSync(join(tmpdir(),'audit-summary-'))
  const script = (...args:string[]) => spawnSync(process.execPath,
    ['scripts/audit-summary.mjs','--dir',dir,...args],{encoding:'utf8'})
  const day = (offset:number) => new Date(Date.now() - offset * 86400000).toISOString().slice(0,10)
  try {
    const today = day(0), yesterday = day(1), old = day(2)
    const counts: Record<string,number> = {}
    for (let i = 0; i < 12; i++) counts['F' + String(i).padStart(2,'0')] = i + 1
    const lines = Object.entries(counts).flatMap(([code,count]) =>
      Array.from({length:count},() => JSON.stringify({ ts: today + 'T01:00:00.000Z', mode: 'script', ops_total: 1, duration_ms: 10, failure_code: code })))
    lines.push(JSON.stringify({ ts: tomorrow(today), mode: 'page', failure_code: null }))
    writeFileSync(join(dir, today + '.jsonl'), lines.join('\n') + '\n')
    writeFileSync(join(dir, yesterday + '.jsonl'), JSON.stringify({ ts: yesterday + 'T01:00:00.000Z', mode: 'page', failure_code: null }))
    writeFileSync(join(dir, old + '.jsonl'), JSON.stringify({ ts: old + 'T01:00:00.000Z', mode: 'page', failure_code: null }))
    const result = script('--days=2','--json')
    expect(result.status).toBe(0)
    const summary = JSON.parse(result.stdout)
    expect(summary.total).toBe(80)
    expect(summary.failures).toHaveLength(10)
    expect(summary.failures[0]).toEqual({ code: 'F11', count: 12 })
    expect(summary.failures[9]).toEqual({ code: 'F02', count: 3 })
    expect(script('--from=2026-02-30').status).toBe(1)
    expect(script('--unknown').status).toBe(1)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

/** 生成一个明天（按 UTC）的日期字符串，用于测试跨日文件里的未来记录。 */
function tomorrow(day:string) {
  return new Date(Date.parse(day + 'T00:00:00.000Z') + 86400000).toISOString().slice(0,10)
}

it('单条记录内重复 audit_flags 去重，占比不超过 1',()=>{
  const dir = mkdtempSync(join(tmpdir(),'audit-summary-'))
  try {
    writeFileSync(join(dir,'2026-01-03.jsonl'),[
      JSON.stringify({mode:'page',audit_flags:['dup','dup','dup']}),
      JSON.stringify({mode:'script',ops_total:3,duration_ms:10,audit_flags:['dup','other','other']}),
      JSON.stringify({mode:'page',audit_flags:['other']}),
    ].join('\n'))
    const result = spawnSync(process.execPath,['scripts/audit-summary.mjs','--dir',dir,'--json'],{encoding:'utf8'})
    expect(result.status).toBe(0)
    const summary = JSON.parse(result.stdout)
    expect(summary.total).toBe(3)
    expect(summary.audit_flags).toEqual({dup:{count:2,ratio:2/3},other:{count:2,ratio:2/3}})
    for (const {count,ratio} of Object.values(summary.audit_flags) as {count:number,ratio:number}[]) {
      expect(count).toBeLessThanOrEqual(summary.total)
      expect(ratio).toBeLessThanOrEqual(1)
    }
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('离线审计汇总忽略 pnpm 透传的 -- 参数',()=>{
  const dir = mkdtempSync(join(tmpdir(),'audit-summary-'))
  try {
    writeFileSync(join(dir,'2026-01-04.jsonl'),JSON.stringify({mode:'page',audit_flags:['x']})+'\n')
    const result = spawnSync(process.execPath,['scripts/audit-summary.mjs','--','--dir',dir,'--json'],{encoding:'utf8'})
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({total:1,malformed_lines:0,audit_flags:{x:{count:1,ratio:1}}})
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
