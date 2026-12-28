import {openOutbox} from './mac-outbox.mjs';
import {createBridgeServer} from './bridge-server.mjs';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import WebSocket from 'ws';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
function tmp(t){
 const directory=mkdtempSync(join(tmpdir(),'io-outbox-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));return directory;
}
test('待发箱 · 写入前可恢复，边界写入后进程重启不得重投',async t=>{
 const directory=tmp(t),id=randomUUID(),trace=[];
 const file=join(directory,'messages.json');
 const a=openOutbox({directory,attempt:()=>{}});
 a.accept(id,'a','私有文字','one');assert.equal(statSync(file).mode&0o777,0o600);await a.close();
 const b=openOutbox({directory,attempt:async(row,start)=>{
   trace.push(row.text);start();
   assert.ok(!readFileSync(file,'utf8').includes(row.text));
   const c=openOutbox({directory,attempt(){assert.fail('duplicate')}});
   await c.cycle();assert.equal(c.get('a',id).state,'unknown');await c.close();
   throw Error('missing ack');
 }});
 await b.cycle();await b.cycle();assert.equal(b.get('a',id).state,'unknown');assert.deepEqual(trace,['私有文字']);await b.close();
});
test('待发箱 · 同会话顺序、不同会话独立、重复 ID、文本清理、无回执不重发',async t=>{
 const directory=tmp(t),trace=[],delivered=new Set();
 const box=openOutbox({directory,attempt:async(row,start)=>{
  if(!start)return delivered.has(row.id)?[{items:[{type:'userMessage',clientId:row.id}]}]:[];
  start();trace.push(row.text);return {queued:true,queuedSubmissionId:'ok'};
 }});
 const ids=[randomUUID(),randomUUID(),randomUUID()];
 box.accept(ids[0],'a','first');box.accept(ids[1],'a','second');box.accept(ids[2],'b','other');
 assert.throws(()=>box.accept(ids[0],'a','changed'));assert.throws(()=>box.accept(ids[0],'b','first'));
 await box.cycle();await box.cycle();assert.deepEqual(trace,['first','other']);
 assert.equal(box.accept(ids[0],'a','first').state,'queued');assert.equal(box.get('b',ids[0]),undefined);
 delivered.add(ids[0]);await box.cycle();assert.equal(box.get('a',ids[0]).state,'delivered');
 assert.deepEqual(trace,['first','other','second']);
 assert.ok(!readFileSync(join(directory,'messages.json'),'utf8').includes('second'));await box.close();
});
test('待发箱 · 24 小时过期不投递，等待 32 条后拒绝新稿',async t=>{
 let clock=0;
 const directory=tmp(t),box=openOutbox({directory,now:()=>clock,attempt(){assert.fail('expired')}});
 for(let i=0;i<32;i++)box.accept(randomUUID(),'x','未发');
 assert.throws(()=>box.accept(randomUUID(),'x','满'));
 clock=86400001;await box.cycle();assert.ok(!readFileSync(join(directory,'messages.json'),'utf8').includes('未发'));await box.close();
});
async function instance(t,directory,fake,extra={}){
 const server=await createBridgeServer(fake,{delivery:'queue',outboxDir:directory,...extra});
 const ws=new WebSocket(server.url,{ca:server.certificate});
 await once(ws,'open');let id=0;
 const request=async r=>{
  const pending=once(ws,'message',{signal:AbortSignal.timeout(4000)});
  ws.send(JSON.stringify({id:++id,...r}));return JSON.parse((await pending)[0]);
 };
 const close=async()=>{ws.terminate();await server.close()};
 t.after(close);
 assert.equal((await request({op:'pair',token:server.token})).result.macOutbox,true);
 await request({op:'list'});return {request,ws,close};
}
function mock(){
 const calls=[];
 return {calls,active:false,blocked:false,full:false,async call(method,p){
  if(method==='thread/list')return {data:[{id:'a',name:'A'}]};
  if(method==='thread/read')return {thread:{id:'a',status:{type:this.active?'active':'idle',activeFlags:this.blocked?['waitingOnApproval']:[]}}};
  if(method==='thread/turns/list')return {data:[{id:'live',status:this.active?'inProgress':'completed',items:[]}]};
  if(method==='thread/queue/list')return {data:this.full?[{id:'prior'}]:[]};
  if(method==='turn/steer'){calls.push('steer');if(this.reject)throw Error(this.reject);return {turnId:'live'};}
  if(method==='thread/queue/add'){calls.push('queue');return {queuedSubmission:{id:'new',clientUserMessageId:p.clientUserMessageId}};}
  assert.fail(method);
 }};
}
const entry=()=>({op:'deliver',operationId:randomUUID(),confirmed:true,threadId:'a',text:'接着说',expectedTurnId:'live'});
test('待发箱 · 未确认、未授权会话、空白及超长均不落盘，匹配轮次优先插话',async t=>{
 const directory=tmp(t),fake=mock();fake.active=true;
 const {request}=await instance(t,directory,fake);const r=entry();
 for(const props of [{confirmed:false},{threadId:'x'},{text:'  '},{text:'a'.repeat(1501)}])assert.ok((await request({...r,...props})).error);
 assert.equal((await request(r)).result.mac.state,'steered');
 assert.equal((await request(r)).result.mac.state,'steered');assert.deepEqual(fake.calls,['steer']);
});
test('待发箱 · 审批、已有队列、手机退出，桥接重启后按原 ID 一次排队',async t=>{
 const directory=tmp(t),fake=mock(),r=entry();fake.active=fake.blocked=true;
 const first=await instance(t,directory,fake);
 assert.equal((await first.request(r)).result.mac.state,'waiting');await first.close();
 fake.blocked=false;fake.active=false;fake.full=true;
 const second=await instance(t,directory,fake);assert.deepEqual(fake.calls,[]);await second.close();
 fake.full=false;
 const third=await instance(t,directory,fake);
 const receipt=await third.request({...r,op:'receipt'});
 assert.equal(receipt.result.result.mac.state,'queued');assert.deepEqual(fake.calls,['queue']);
 assert.equal((await third.request(r)).result.mac.state,'queued');assert.equal(fake.calls.length,1);
});
test('待发箱 · 插话明确拒绝可排队，结果不明不改投，手机已离线仍能处理',async t=>{
 for(const ambiguous of [true,false]){
  const directory=tmp(t),fake=mock(),r=entry();fake.active=true;fake.reject=ambiguous?'network unavailable':'thread not found';
  const client=await instance(t,directory,fake);
  assert.equal((await client.request(r)).result.mac.state,ambiguous?'unknown':'waiting');
  client.ws.terminate();await delay(3800);
  assert.deepEqual(fake.calls,ambiguous?['steer']:['steer','queue']);
 }
});

test('摘要开关 · 跨桥接重启的待发箱保留关闭状态，不重复投递',async t=>{
 const fake=mock(),directory=tmp(t),r={...entry(),summary:false};
 const writes=[],orig=fake.call.bind(fake);
 fake.call=async(m,p)=>{if(m==='thread/queue/add')writes.push(p.input);return orig(m,p);};
 fake.active=true;fake.blocked=true;
 const a=await instance(t,directory,fake,{onePage:true});
 assert.equal((await a.request(r)).result.mac.state,'waiting');await a.close();
 fake.active=fake.blocked=false;
 const b=await instance(t,directory,fake,{onePage:true});await b.request({...r,op:'receipt'});
 assert.deepEqual(writes.map(parts=>parts.map(x=>x.text)),[[r.text]]);
 assert.equal((await b.request({...r,summary:true})).result.mac.state,'queued');
 assert.equal(writes.length,1);
});
test('摘要开关 · 普通发送、插话和 Mac 缓存分别支持开关及旧客户端',async t=>{
 const fake=mock(),writes=[],orig=fake.call.bind(fake);
 fake.call=async(m,p)=>{if(['turn/steer','thread/queue/add'].includes(m))writes.push(p.input.map(x=>x.text));return orig(m,p);};
 const a=await instance(t,tmp(t),fake,{onePage:true});
 for(const op of ['steer','deliver','send'])for(const summary of [false,true,undefined]){
  fake.active=op!=='send';
  const r={...entry(),op,summary,delivery:op==='steer'?'steer':'queue'};
  if(op==='send')delete r.expectedTurnId;
  const result=await a.request(r);
  assert.ok(!result.error,JSON.stringify(result));
  const parts=writes.shift();assert.equal(parts[0],r.text);
  if(summary===false)assert.deepEqual(parts,[r.text]);
  else {assert.equal(parts.length,2);assert.match(parts[1],/【摘要】.*100字/);}
 }
});
test('摘要开关 · 新会话不受上一条摘要偏好影响',async t=>{
 const modes=[];
 const newChats={async create(args){modes.push(args.onePage);return {thread:{id:'child'},turnId:'first'};}};
 const a=await instance(t,tmp(t),mock(),{newChats,onePage:true});
 for(const summary of [false,true]){
  const request={...entry(),op:'create',summary,delivery:'queue'};delete request.expectedTurnId;
  const result=await a.request(request);assert.ok(result.result,JSON.stringify(result));
 }
 assert.deepEqual(modes,[false,true]);
});
