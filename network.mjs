import {isIPv4} from 'node:net'
import {networkInterfaces} from 'node:os'
import {readFile, writeFile, rename, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {identityFor} from './mac-identity.mjs'
import {createBridgeServer} from './bridge-server.mjs'

export function isPrivate(ip) {
  if (!isIPv4(ip)) return false
  const [a,b]=ip.split('.').map(Number)
  return a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168)
}
export function candidates(nics=networkInterfaces()) {
  return Object.entries(nics).flatMap(([name,items])=>(items??[])
    .filter(x=>!x.internal && isPrivate(x.address)).map(x=>({name,address:x.address})))
}
export function resolveHost(config,nics=networkInterfaces()) {
  if (!config?.name || !isPrivate(config.address)) return null
  const choices=candidates(nics).filter(x=>x.name===config.name)
  if (choices.some(x=>x.address===config.address)) return config.address
  return choices.length===1 ? choices[0].address : null
}
export async function loadHost(dir) {
  return resolveHost(JSON.parse(await readFile(join(dir,'network.json'),'utf8')))
}
export async function atomicFile(path,data){
  const tmp=path+'.'+randomUUID()
  try {
    await writeFile(tmp,data,{mode:0o600,flag:'wx',flush:true})
    await rename(tmp,path)
  } finally {await rm(tmp,{force:true})}
}

// Rebind only the HTTPS listener. Keep the Codex process, queue and operation store alive.
export function makeListener({dir,port,qr,codex,options,select}) {
  const png=join(dir,'phone-pair-'+port+'.png')
  let active=null, current=null, pending=Promise.resolve(), closed=false
  async function retire() {
    const old=active
    active=null
    current=null
    if(old) await old.close()
    if(qr) await rm(png,{force:true})
  }
  async function sync() {
    if (closed) return
    const host=await select().catch(()=>null)
    if (host && host===current) return
    if(active || qr) await retire()
    if(!host || closed) return
    const identity=await identityFor(dir,host)
    const listener=await createBridgeServer(codex,{...options,host,port,identity,manageClose:false})
    try {
      if (qr) {
        const {default:QRCode}=await import('qrcode')
        const payload=[listener.url,listener.fingerprint,listener.token].join('|')
        const image=await QRCode.toBuffer(payload,{width:550,margin:4,errorCorrectionLevel:'M'})
        if (closed || host!==await select()) {await listener.close();return}
        await atomicFile(png,image)
      }
      active=listener
      current=host
      console.log('Codex iO 已监听所选私网，地址变化后请重新扫码')
    } catch(error) {await listener.close();throw error}
  }
  return {
    get url(){return active?.url},
    refresh(){pending=pending.catch(()=>{}).then(sync);return pending},
    async close(){closed=true;await pending.catch(()=>{});await retire()},
  }
}
