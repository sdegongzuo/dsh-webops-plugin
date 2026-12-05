import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const { completeChildEnvironment } = createRequire(import.meta.url)('./child-environment.cjs')

describe('completeChildEnvironment（外部工具子进程的 Windows 系统变量补全）', () => {
  it('空环境或仅 PTC 白名单 6 键时，补出 SystemDrive / SystemRoot / windir / ProgramData（run_code 场景）', () => {
    const empty = completeChildEnvironment({}, { platform: 'win32' })
    expect(empty).toEqual({
      SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', SystemDrive: 'C:', ProgramData: 'C:\\ProgramData',
    })
    const allowlist = { Path: 'C:\\Windows\\system32', PATHEXT: '.EXE', SYSTEMROOT: 'D:\\Windows', windir: 'D:\\Windows', TEMP: 'T', TMP: 'T' }
    const completed = completeChildEnvironment({ ...allowlist }, { platform: 'win32' })
    expect(completed).toMatchObject({ ...allowlist, SystemDrive: 'D:', ProgramData: 'D:\\ProgramData' })
    expect(Object.keys(completed).sort()).toEqual([...Object.keys(allowlist), 'SystemDrive', 'ProgramData'].sort())
  })

  it('SystemRoot 也缺时由 windir 推导盘符；两者都缺按 Windows 默认 C: 假定', () => {
    expect(completeChildEnvironment({ windir: 'E:\\Windows' }, { platform: 'win32' })).toEqual({
      windir: 'E:\\Windows', SystemRoot: 'E:\\Windows', SystemDrive: 'E:', ProgramData: 'E:\\ProgramData',
    })
    expect(completeChildEnvironment({ SystemRoot: 'F:\\Win' }, { platform: 'win32' })).toEqual({
      SystemRoot: 'F:\\Win', windir: 'F:\\Win', SystemDrive: 'F:', ProgramData: 'F:\\ProgramData',
    })
  })

 it('已有的值一律不覆盖，空串视为缺失', () => {
   const kept = completeChildEnvironment(
     { SystemRoot: 'D:\\Win', windir: 'D:\\Win', SystemDrive: 'Z:', ProgramData: 'Z:\\Custom' },
     { platform: 'win32' },
   )
   expect(kept).toEqual({ SystemRoot: 'D:\\Win', windir: 'D:\\Win', SystemDrive: 'Z:', ProgramData: 'Z:\\Custom' })
   expect(completeChildEnvironment({ SystemDrive: '   ' }, { platform: 'win32' }).SystemDrive).toBe('C:')
 })

  it('已有键但值为空串时写回原键名，不新增大小写变体（并存时子进程取哪个没有保证）', () => {
    const completed = completeChildEnvironment({ SYSTEMDRIVE: '', PROGRAMDATA: '  ', SystemRoot: 'E:\\Windows' }, { platform: 'win32' })
    expect(completed).toEqual({
      SYSTEMDRIVE: 'E:', PROGRAMDATA: 'E:\\ProgramData', SystemRoot: 'E:\\Windows', windir: 'E:\\Windows',
    })
    expect(Object.keys(completed).filter(key => key.toUpperCase() === 'SYSTEMDRIVE')).toHaveLength(1)
  })

  it('非 Windows 原样返回，不添加任何键', () => {
    const env = { PATH: '/usr/bin' }
    expect(completeChildEnvironment(env, { platform: 'linux' })).toBe(env)
    expect(env).toEqual({ PATH: '/usr/bin' })
  })

  it('不区分键名大小写：小写 windir 不会被重复补出 windir/SystemRoot 以外的副本', () => {
    const completed = completeChildEnvironment({ windir: 'E:\\Windows', systemdrive: 'E:' }, { platform: 'win32' })
    expect(completed).toEqual({ windir: 'E:\\Windows', systemdrive: 'E:', SystemRoot: 'E:\\Windows', ProgramData: 'E:\\ProgramData' })
  })

  it('startChild 与 resolveHostLaunch 都经 helper 补全（源码级接线断言；spawn 本身由上面的用例覆盖）', () => {
    const runner = readFileSync(new URL('./video-download-runner.cjs', import.meta.url), 'utf8')
    expect(runner).toContain("require('./child-environment.cjs')")
    expect(runner).toMatch(/completeChildEnvironment\(\{ \.\.\.process\.env, TEMP: workspace, TMP: workspace, TMPDIR: workspace \}\)/u)
    const bridge = readFileSync(new URL('./bridge.ts', import.meta.url), 'utf8')
    expect(bridge).toContain("createRequire(import.meta.url)('./child-environment.cjs')")
    expect(bridge).toMatch(/delete environment\['ELECTRON_RUN_AS_NODE'\][\s\S]*completeChildEnvironment\(environment\)/u)
  })
})
