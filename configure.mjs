// Run in a disposable build copy. The checked-in template uses loopback.
import {isIPv4} from 'node:net'
import {readFile,writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
process.chdir(fileURLToPath(new URL('.',import.meta.url)))
const ip=process.argv[2] || ''
const [a,b]=ip.split('.').map(Number)
if(!isIPv4(ip) || !(a===10 || a===172 && b>=16 && b<=31 || a===192 && b===168))
  throw new Error('需要 Mac 私网 IPv4 地址')
const files=['manifest.json','package.json','src/CodexScene.ts','ui.test.mjs','deploy-local.sh','console/Service.swift','console/share.cjs']
const edits=await Promise.all(files.map(async path=>{
  const text=await readFile(path,'utf8')
  if(text.split('127.0.0.1').length!==(path==='console/Service.swift'?3:2))
    throw new Error('请在未配置的源码副本中运行，检查 '+path)
  return [path,text.replaceAll('127.0.0.1',ip)]
}))
for(const [path,text] of edits) await writeFile(path,text)
console.log('已同步手机网络白名单、配对地址、桥接和控制台，请重新构建。此副本包含私网地址，请勿提交。')
