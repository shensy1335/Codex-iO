import {readFile,writeFile,cp,symlink,mkdir,copyFile,readdir,rm} from 'node:fs/promises'
import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
import {X509Certificate} from 'node:crypto'
import {isPrivate} from './network.mjs'
import ts from 'typescript'
const dest=resolve('build/mac')
await rm(dest,{recursive:true,force:true})
await mkdir(dest,{recursive:true})
for(const p of ['manifest.json','package.json','tsconfig.json','res','src'])
  await cp(p,dest+'/'+p,{recursive:true})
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
// Verify both staged TypeScript and the actual signed main.js. The SDK emits
// unused aliases for all APIs, including audioCapture. Only its binding is OK.
function verifySpeech(files, packaged) {
  let starts=0,streams=0
  for(const [name,body] of files){
    const fail=reason=>{throw Error(name+': '+reason)}
    const tree=ts.createSourceFile(name,body,ts.ScriptTarget.Latest,true)
    if(tree.parseDiagnostics.length)fail('Cannot audit invalid source')
    const ids=new Map()
    let audio=packaged?undefined:'audioCapture', speech=packaged?undefined:'speechRecognition'
    function walk(n) {
      if(ts.isIdentifier(n) || ts.isStringLiteralLike(n)){
        const id=n.text
        if(ts.isIdentifier(n))ids.set(id,(ids.get(id)??0)+1)
        if(packaged && (id==='audioCapture'||id==='speechRecognition')){
          const access=n.parent, binding=access.parent
          if(!packaged || !ts.isPropertyAccessExpression(access) || access.name!==n ||
             !ts.isVariableDeclaration(binding) || binding.initializer!==access ||
             !ts.isIdentifier(binding.name))fail('Unexpected SDK speech access')
          if(id==='audioCapture')audio=binding.name.text
          else speech=binding.name.text
        }
      }
      if(ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
         ts.isIdentifier(n.expression.expression) && n.expression.expression.text===speech &&
         n.expression.name.text==='start'){
        const opts=n.arguments[0]
        if(!opts || !ts.isObjectLiteralExpression(opts) ||
           opts.properties.some(p=>ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)))
          fail('Explicit recognition options required')
        const sources=opts.properties.filter(p=>p.name.text==='source')
        if(sources.length!==1 || !ts.isPropertyAssignment(sources[0]) ||
           !ts.isStringLiteralLike(sources[0].initializer) || sources[0].initializer.text!=='glasses')
          fail('Only glasses recognition is allowed')
        starts++
      }
      if(ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
         ts.isIdentifier(n.expression.expression) && n.expression.expression.text===audio &&
         n.expression.name.text==='startStream'){
        const opts=n.arguments[0]
        if(!opts||!ts.isObjectLiteralExpression(opts))fail('Missing capture options')
        const inputs=opts.properties.find(p=>p.name?.text==='sources')?.initializer
        if(!inputs||!ts.isArrayLiteralExpression(inputs)||inputs.elements.length!==1)fail('Only one glasses source allowed')
        streams++
      }
      ts.forEachChild(n,walk)
    }
    walk(tree)

  }
  if(streams!==1)throw Error('Expected one glasses capture path')
  if(!starts)throw Error('No glasses-only speechRecognition.start call found')
  console.log(packaged?'Signed RPK':'Staged source','verified glasses-only speech input')
}
const source=[]
for(const file of await readdir(dest+'/src',{recursive:true})){
  if(file.endsWith('.ts'))source.push([file,await readFile(dest+'/src/'+file,'utf8')])
}
verifySpeech(source,false)
const run=(...args)=>execFileSync(process.execPath,[resolve('node_modules/@rayneo/rapp-pack/packer/cli.mjs'),...args],{cwd:dest,stdio:'inherit'})
run('lint');run('check');run('build');run('verify','build/mac.rpk','--json')
const unpack=(...args)=>execFileSync('/usr/bin/unzip',args,{cwd:dest,encoding:'utf8',maxBuffer:16*1024*1024})
const entries=unpack('-Z1','build/mac.rpk').trim().split('\n')
if(entries.filter(f=>/\.[cm]?js$/i.test(f)).join(',')!=='main.js')throw Error('Unexpected script entries')
verifySpeech([['main.js',unpack('-p','build/mac.rpk','main.js')]],true)
await copyFile(dest+'/build/mac.rpk','build/Codex-iO-Mac-0.2.40.rpk')
