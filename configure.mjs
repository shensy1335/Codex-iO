// Store only the user's NIC preference outside the application and RPK.
import {mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {candidates,atomicFile} from './network.mjs'
const dir=fileURLToPath(new URL('./.bridge/',import.meta.url))
const list=candidates()
const ip=process.argv[2]
const choices=ip?list.filter(item=>item.address===ip):list
if (choices.length!==1) {
  console.error('请选择唯一、手机可达的 Mac 私网地址，再运行 node configure.mjs <IP>')
  for(const item of list) console.error(item.name,item.address)
  process.exit(1)
}
await mkdir(dir,{recursive:true,mode:0o700})
await atomicFile(join(dir,'network.json'),JSON.stringify(choices[0]))
console.log('跟随网卡',choices[0].name,'。地址变化后重扫 Mac 配对码，无需重新构建。')
