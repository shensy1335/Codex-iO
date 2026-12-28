import {mkdir,readFile,writeFile,rename,stat} from 'node:fs/promises'
import {join} from 'node:path'
import {randomBytes,X509Certificate,createPrivateKey} from 'node:crypto'
import selfsigned from 'selfsigned'
export async function identityFor(dir,host){
  await mkdir(dir,{recursive:true,mode:0o700})
  const file=join(dir,'mac-identity.json')
  try{
    const st=await stat(file)
    if(st.mode & 0o077 || st.uid!==process.getuid())throw Error('请检查配对文件权限')
    const id=JSON.parse(await readFile(file,'utf8'))
    const x=new X509Certificate(id.cert)
    if(!x.checkPrivateKey(createPrivateKey(id.private))||!/^[a-zA-Z0-9_-]{32}$/.test(id.token))throw Error('无效配对凭据')
    if(x.checkIP(host)&&Date.parse(x.validTo)>Date.now()+86400000)return id
  }catch(e){if(e.code!=='ENOENT')throw e}
  const pems=await selfsigned.generate([{name:'commonName',value:host}],{
    algorithm:'sha256',keySize:2048,notBeforeDate:new Date(Date.now()-3600000),
    extensions:[{name:'basicConstraints',cA:false},{name:'subjectAltName',altNames:[{type:7,ip:host}]}]})
  const id={cert:pems.cert,private:pems.private,token:randomBytes(24).toString('base64url')}
  const tmp=file+'.'+randomBytes(6).toString('hex')
  await writeFile(tmp,JSON.stringify(id),{flag:'wx',mode:0o600,flush:true})
  await rename(tmp,file)
  return id
}
