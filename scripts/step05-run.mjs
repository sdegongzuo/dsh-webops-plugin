// node --import tsx scripts/step05-run.mjs all|01..17；只跑本地探针，模型运行必须显式发起。
import {spawnSync} from 'node:child_process'
import {appendFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {probes} from './step05-browser.mjs'
import {fetchProbes} from './step05-fetch.mjs'
import {contracts} from './step05-contracts.mjs'

const build=JSON.parse(readFileSync('lib/build-manifest.json')).buildSha
const files=['run','browser','fetch','diff','contracts','adapter'].map(x=>'scripts/step05-'+x+'.mjs')
const hash=createHash('sha256')
for(const file of files)hash.update(readFileSync(file))
const suite=hash.digest('hex')
const log=join(tmpdir(),'s05-fixed-'+Date.now()+'.jsonl')
const keys=Array.from({length:17},(_,i)=>String(i+1).padStart(2,'0'))
const selected=process.argv.slice(2)
if(!selected.length||selected.some(k=>!keys.includes(k)&&k!=='all'))throw Error('参数为 all 或 01 至 17')
if(!process.env.DSH_CDP_ENDPOINT)throw Error('需要独立 Chrome 的 DSH_CDP_ENDPOINT')
const commands={
  '01':['node_modules/vitest/vitest.mjs','run','src/browser/fetch-live.test.ts','src/browser/fetch-challenge.test.ts'],
  '02':['scripts/verify-upgrade-controls.mjs'],
  '03':['node_modules/vitest/vitest.mjs','run','src/tool-browser/snapshot-cache.test.ts'],
  '04':['scripts/verify-ref-identity.mjs'],
  '05':['--import','tsx','scripts/verify-batch-modal.mjs'],
  '06':['scripts/verify-upgrade-controls.mjs'],
  '10':['--test','scripts/step0.test.mjs','scripts/step05.test.mjs'],
}
const companion={'01':'C1','02':'A1','03':'A2','04':'B1','05':'B1','06':'B2','07':'diff','10':'route','12':'D1'}
console.log(log)
const done=new Map()
for(const id of selected.includes('all')?keys:selected){
  const row={id,build,suite,modelCase:companion[id],candidateContract:contracts[id]?'须另验':undefined}
  try{
    const args=commands[id]
    if(args){
      const key=args.join(' ')
      if(!done.has(key)){
        const result=spawnSync(process.execPath,args,{encoding:'utf8',timeout:180000,windowsHide:true})
        done.set(key,{status:result.status,output:result.stdout+result.stderr,error:result.error?.message})
      }
      row.command=key
      row.details=done.get(key)
      if(row.details.status!==0)throw Error(row.details.error??'子命令失败，见原始日志')
    }else row.details=await (probes[id]??fetchProbes[id])()
    row.status='当前探针通过'
    if(id==='10')row.status='仅验证判分，路由须另跑'
    if(id==='14'&&!row.details.deliveredTogether)row.status='未交付三元组'
  }catch(error){
    row.status='失败'
    row.reason=error.message
    process.exitCode=1
  }
  appendFileSync(log,JSON.stringify(row)+'\n')
  console.log(id,row.status,row.reason??'',row.modelCase??'',row.candidateContract??'')
}
