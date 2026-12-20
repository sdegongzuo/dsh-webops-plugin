import { expect, it } from 'vitest'
import { SDK_VERSION, help } from './help.ts'

it('help.script 首行要求多页与弹窗循环在单次脚本调用内完成',()=>{
  const lines = help.script.split('\n')
  expect(lines[0]).toContain('Put the full multi-page/popup loop in ONE script call; do not split 1 query per script')
  expect(lines[0]).toContain(`SDK ${SDK_VERSION}`)
  expect(lines.filter(line=>line.includes('ONE script call'))).toHaveLength(1)
})
