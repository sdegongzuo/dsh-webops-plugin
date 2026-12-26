import {mkdirSync,mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {bootBrowser,e2ePaths} from '../../../e2e/lib/boot.mjs'

export const electron=process.argv.includes('--electron')

// 只复用测试包的可执行文件。独立目录避免并发占用 quick 或用户的数据。
export async function bootStep05(){
  const paths=e2ePaths()
  mkdirSync(paths.work,{recursive:true})
  const dir=mkdtempSync(join(paths.work,'step05-'))
  return bootBrowser({...paths,userData:join(dir,'browser-data'),uploads:join(dir,'uploads')})
}
