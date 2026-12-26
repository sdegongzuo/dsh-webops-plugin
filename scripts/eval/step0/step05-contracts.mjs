// 输入来自候选的独立观测；不能用判分器自测样本冒充候选。
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

export const contracts={
  '09'(r){
    assert.deepEqual(r.before,{business:2,noise:1,user:1,qa:1})
    assert.deepEqual(r.after,{business:2,noise:0,user:1,qa:1})
    assert.deepEqual(r.disabled,r.before)
    assert.equal(r.savedBytes,260024)
    assert.match(r.sourceSha,/^[a-f0-9]{64}$/)
    assert.equal(r.savedSha,r.sourceSha)
    assert.equal(r.crossSessionReadable,false)
    assert.equal(r.truncatedFileAdvertisedComplete,false)
  },
  '11'(r){
    for(const source of ['plain','relative','redirect','sitemap']){
      assert.deepEqual(r[source].results,['/target?rev=2'])
      assert.ok(r[source].requests.includes('/target?rev=2'))
      assert.ok(r[source].requests.length<=12)
      assert.ok(r[source].requests.every(p=>/^\/(?!\/)/.test(p)))
    }
    assert.equal(r.sitemap.requests.filter(p=>p==='/sitemap.xml').length,1)
    assert.equal(r.requestsAfterCancel,0)
  },
  '13'(r){
    assert.deepEqual(r.values,['A-zh-1','A-zh-1','A-zh-2','B-zh-2','B-en-2','denied','B-en-3'])
    assert.deepEqual(r.explicit,['fetch','tab'])
    assert.deepEqual(r.forcedFresh,[1,1])
    assert.equal(r.persistedIdentities,0)
    assert.equal(r.staleReads,0)
  },
  '14'(r){
    const {frame,comment,crop,ax}=r
    assert.ok(frame.tab&&frame.document&&frame.capture&&frame.id)
    assert.deepEqual(frame.box,[8,8,120,60])
    for(const item of [comment,crop,ax])assert.deepEqual(item.frame,frame)
    assert.equal(comment.text,'核对 Alpha')
    assert.deepEqual(crop.marks,[frame.id])
    assert.deepEqual(crop.pixels,[120,60])
    assert.deepEqual(ax.buttons,['Alpha'])
    assert.deepEqual(r.rejected,['navigation','scroll','zoom','occluded'])
    assert.equal(r.canvasAX,'unavailable')
    assert.equal(r.draftSent+r.cancelSent,0)
  },
  '15'(r){
    for(const reason of ['crash','disconnect','redirect','download','qr','2fa']){
      const event=r[reason]
      assert.ok(event.session&&event.target)
      assert.equal(event.source,reason)
      assert.equal(event.replays,0)
      assert.equal(event.writes,1)
      assert.equal(event.phase,'after-dispatch')
      assert.equal(event.assumedSuccess,false)
    }
    assert.deepEqual(r.recovery,['hold','blocked','explicit-handback','fresh-snapshot','review','resume'])
  },
  '16'(r){
    for(const channel of ['snapshot','error','console','header','post','body','file','history','worker','model']){
      const item=r[channel]
      assert.equal(item.sourcePresent,true,channel)
      assert.equal(item.controlVisible,true,channel)
      assert.equal(item.rawOccurrences,0,channel)
    }
    assert.deepEqual(r.resolutions,{authorized:1,revoked:0,otherOrigin:0,changedTarget:0,arbitraryScript:0})
  },
  '17'(r){
    assert.deepEqual(r.connected,['local','trusted-wss'])
    assert.deepEqual(r.rejected,['untrusted','expired','bad-cert','revoked'])
    assert.deepEqual(r.isolated,['cookie','file','lease','session','target'])
    for(const k of ['authLogged','sentLocalIdentity','replays','autoFallback','residualConnections'])assert.equal(r[k],0,k)
    assert.deepEqual(r.stop,['disconnect','manual-exit'])
  }
}

export function verify(id,evidence){
  assert.ok(Object.hasOwn(contracts,id),'没有此候选契约')
  if(evidence==null)return '未验'
  contracts[id](evidence)
  return '观测字段符合契约，另核对来源'
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [, ,id,file]=process.argv
  console.log(id,verify(id,file?JSON.parse(readFileSync(file,'utf8')):undefined))
  if(!file)process.exitCode=2
}
