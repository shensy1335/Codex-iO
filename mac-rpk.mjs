import {readFile,writeFile,cp,symlink,mkdir,copyFile} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
import {X509Certificate} from 'node:crypto'
import {isPrivate} from './network.mjs'
const dest=resolve('build/mac')
await mkdir(dest,{recursive:true})
for(const p of ['manifest.json','package.json','tsconfig.json','res','src'])await cp(p,dest+'/'+p,{recursive:true})
await symlink(resolve('node_modules'),dest+'/node_modules').catch(e=>{if(e.code!=='EEXIST')throw e})
// Bind only a public certificate for a host declared in a personal package.
// Never include an identity file, pairing token, or private key in the bundle.
if(process.env.CODEX_IO_PUBLIC_CERT){
  const {networkHosts}=JSON.parse(await readFile('manifest.json','utf8'))
  const host=networkHosts[0]
  const pem=(await readFile(process.env.CODEX_IO_PUBLIC_CERT,'utf8')).trim()
  if(!/^-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\r\n]+-----END CERTIFICATE-----$/.test(pem))throw Error('Expected one public certificate')
  const cert=new X509Certificate(pem)
  if(networkHosts.length!==1 || !isPrivate(host) || cert.checkIP(host)!==host || cert.ca ||
     Date.parse(cert.validFrom)>Date.now() || Date.parse(cert.validTo)<=Date.now())throw Error('Certificate or host mismatch')
  const pin={host,certificateSha256:cert.fingerprint256.replaceAll(':','').toLowerCase(),ca:cert.toString()}
  const module=await readFile('src/BuildTrust.ts','utf8')
  if(!module.includes('=undefined;'))throw Error('BuildTrust format changed')
  await writeFile(dest+'/src/BuildTrust.ts',module.replace('=undefined;', '='+JSON.stringify(pin)+';'))
}
let s=await readFile('src/CodexScene.ts','utf8')
s=s.replace('Space, speechRecognition, state','Space, state')
  .replace('let voiceId: string | undefined;','')
  .replace('let voiceWatch: (() => void) | undefined;','')
  .replace('  voiceId = undefined;','')
  .replace('  voiceWatch?.();','').replace('  voiceWatch = undefined;','')
  .replace('  const id = voiceId;','').replace(/  if \(id\) void speechRecognition.cancel[^\n]+/,'')
  .replace('if (voiceId || mic)', 'if (mic)')
  .replace(/const result = mic \? .*?;/,'const result = { text: await mic.finish() };')
  .replace(/    const capability = await speechRecognition\.capabilities\(\);[\s\S]+?\n  } catch \(error\) \{/,"    throw new Error('Mac 本地识别未就绪');\n  } catch (error) {")
  .replace("'雷鸟语音'","'Mac 本地识别未就绪'")
if(/speechRecognition|voiceWatch|voiceId|手机录音中/.test(s))throw Error('release must not use host speech')
await writeFile(dest+'/src/CodexScene.ts',s)
const run=(...args)=>execFileSync(process.execPath,[resolve('node_modules/@rayneo/rapp-pack/packer/cli.mjs'),...args],{cwd:dest,stdio:'inherit'})
run('lint');run('check');run('build');run('verify','build/mac.rpk','--json')
await copyFile(dest+'/build/mac.rpk','build/Codex-iO-Mac-0.2.12.rpk')
