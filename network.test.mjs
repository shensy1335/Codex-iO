import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {once} from 'node:events'
import {WebSocket} from 'ws'
import {resolveHost,isPrivate,makeListener} from './network.mjs'

test('只跟随已选择的私网网卡，接口重排不换网，多地址不猜测',()=>{
 const item=address=>({address,internal:false})
 const saved={name:'en1',address:'10.1.2.3'}
 const resolve=(...ips)=>resolveHost(saved,{en0:[item('192.168.8.9')],en1:ips.map(item)})
 assert.equal(resolve('10.1.2.3','10.3.2.1'),'10.1.2.3')
 assert.equal(resolve('192.168.2.55'),'192.168.2.55')
 assert.equal(resolve('10.7.2.3','10.3.2.1'),null)
 assert.equal(resolve('172.16.0.2','8.8.8.8'),'172.16.0.2')
 assert.equal(resolve(),null)
 for(const address of ['172.15.255.255','172.32.0.0','0.0.0.0','127.0.0.1','169.254.4.5','10.1.1.256','10.001.0.1','::1','8.8.8.8']){
   assert.equal(isPrivate(address),false);assert.equal(resolve(address),null)
 }
})
test('仅重建 WSS，断网时清除二维码，回到同一地址沿用身份，Codex 进程不重启',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'codex-io-network-'))
 const png=join(dir,'phone-pair-0.png')
 const stop=()=>assert.fail('触发不必要的 Codex 关闭')
 const codex={onClose:stop,call:()=>assert.fail('配对不应调用模型')}
 let host='127.0.0.1'
 const listener=makeListener({codex,dir,port:0,qr:true,options:{},select:async()=>host})
 t.after(async()=>{await listener.close();await rm(dir,{recursive:true,force:true})})
 await Promise.all([listener.refresh(),listener.refresh()])
 const addr=listener.url
 assert.equal(codex.onClose,stop)
 const identity=async()=>JSON.parse(await readFile(join(dir,'mac-identity.json'),'utf8'))
 const before=await identity()
 assert.equal((await stat(png)).mode&0o077,0)
 const ws=new WebSocket(addr,{ca:before.cert})
 await once(ws,'open')
 ws.send(JSON.stringify({op:'pair',id:1,token:before.token}))
 assert.ok(JSON.parse((await once(ws,'message'))[0]).result)
 const close=once(ws,'close')
 host=null
 await listener.refresh()
 await close
 assert.equal(listener.url,undefined)
 await assert.rejects(stat(png),{code:'ENOENT'})
 host='127.0.0.1'
 await listener.refresh()
 assert.equal((await identity()).cert,before.cert)
 assert.equal(codex.onClose,stop)
 await listener.close()
 await assert.rejects(stat(png),{code:'ENOENT'})
})
