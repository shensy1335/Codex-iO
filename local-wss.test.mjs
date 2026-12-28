import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {createServer} from 'node:https';
import tls from 'node:tls';
import crypto from 'node:crypto';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import selfsigned from 'selfsigned';
import {WebSocketServer} from 'ws';

const host='10.1.2.99';
const url='wss://'+host+':7446/codex';
const cert=await selfsigned.generate([{name:'commonName',value:host}],{
  extensions:[{name:'basicConstraints',cA:false},{name:'subjectAltName',altNames:[{type:7,ip:host}]}]});
const pin={host,ca:cert.cert,certificateSha256:new crypto.X509Certificate(cert.cert).fingerprint256.replaceAll(':','').toLowerCase()};
const options={compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}};
const compile=async path=>ts.transpileModule(await readFile('src/'+path+'.ts','utf8'),options).outputText;
const endpoint={};
runInNewContext(await compile('PairEndpoint'),{exports:endpoint});
const api={},routing={};
const network={connect(o){
  assert.equal(o.host,host);assert.equal(o.port,7446);assert.equal(o.rejectUnauthorized,true);
  return tls.connect({...o,host:'127.0.0.1',port:routing.port,checkServerIdentity:(_,peer)=>tls.checkServerIdentity(host,peer)});
}};
runInNewContext(await compile('LocalWss'),{exports:api,require:name=>({
  './BuildTrust':{localTrust:pin},'./PairEndpoint':endpoint,rapp:{tls:network,Buffer,crypto}
})[name]});

test('专用连接 · 只对已配对且地址和指纹均吻合的设备生效',()=>{
  const valid={url,certificateSha256:pin.certificateSha256,device:'x'.repeat(43)};
  assert.equal(api.knownMac(valid),pin);
  for(const delta of [{url:url+'/'},{device:undefined},{certificateSha256:'0'.repeat(64)},{url:url.replace(host,'10.1.2.98')}]){
    assert.equal(api.knownMac({...valid,...delta}),undefined);
  }
});
async function serve(t){
  const server=createServer({key:cert.private,cert:cert.cert});
  const wss=new WebSocketServer({server,path:'/codex'});
  server.listen(0,'127.0.0.1');await once(server,'listening');routing.port=server.address().port;
  t.after(()=>{for(const sock of wss.clients)sock.terminate();wss.close();server.close();});
  return wss;
}
test('专用连接 · 实际 TLS 握手、JSON、长帧、心跳和关闭原因',{timeout:6000},async t=>{
  const wss=await serve(t),connected=once(wss,'connection');
  const client=new api.LocalWss(pin);
  const opened=new Promise((res,rej)=>{client.onopen=res;client.onerror=()=>rej(Error('failed'));});
  const messages=[];client.onmessage=e=>messages.push(e.data);
  const closed=new Promise(res=>{client.onclose=res;});
  await opened;const [server]=await connected;
  for(const data of ['中文消息','x'.repeat(3200),'y'.repeat(65536)]){
    const sent=once(server,'message');
    client.send(data);
    assert.equal((await sent)[0].toString(),data);
    server.send(data);
  }
  const pong=once(server,'pong');server.ping('ok');assert.equal((await pong)[0].toString(),'ok');
  assert.deepEqual(messages,['中文消息','x'.repeat(3200),'y'.repeat(65536)]);
  server.close(1008,'invalid pairing');
  const end=await closed;assert.equal(end.code,1008);assert.equal(end.reason,'invalid pairing');
});
test('专用连接 · 错误证书不升级连接，不发设备凭据',{timeout:6000},async t=>{
  const wss=await serve(t);
  let opened=false;wss.on('connection',()=>{opened=true;});
  const client=new api.LocalWss({...pin,ca:tls.rootCertificates[0]});
  client.onopen=()=>{opened=true;};
  await new Promise(res=>{client.onclose=res;});
  assert.equal(opened,false);
});
