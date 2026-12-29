import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import selfsigned from 'selfsigned';
import WebSocket, { WebSocketServer } from 'ws';
import { createBridgeServer } from './bridge-server.mjs';

// Give both fake App Servers identical IDs, including the active turn. Only
// the host selected by the phone can distinguish their messages and writes.
const threadId = randomUUID();
const winId = 'win:' + threadId;
const list = { op: 'list', multiHost: true };
const send = target => ({
  op: 'send', threadId: target, text: '试验消息', summary: false,
  delivery: 'queue', operationId: randomUUID(),
});
const receipt = request => ({ op:'receipt', threadId:request.threadId, operationId:request.operationId });

function desktop(name, directory) {
  const client = {
    writes: [], speech: [], reads: [], active: false,
    async call(method, args) {
      switch (method) {
        case 'thread/list':
          return { data: [{ id:threadId, name:'任务', updatedAt:100 }] };
        case 'thread/read':
          this.reads.push(args.threadId);
          return { thread:{ id:args.threadId, status:{ type:this.active ? 'active' : 'idle' } } };
        case 'thread/turns/list':
          return { data:[{
            id:'turn', status:this.active ? 'inProgress' : 'completed',
            items:[{ type:'agentMessage', text:name + ' 回复' }],
          }] };
        case 'thread/queue/list': return { data:[] };
        case 'thread/queue/add':
          this.writes.push({ method, args });
          return { queuedSubmission:{ id:name, clientUserMessageId:args.clientUserMessageId } };
        case 'turn/steer':
          this.writes.push({ method, args });
          return { turnId:args.expectedTurnId };
        default: throw Error('Unexpected fixture RPC ' + method);
      }
    },
  };
  const options = {
    delivery:'queue', onePage:true, outboxDir:join(directory, name),
    transcribe(request) {
      client.speech.push(request);
      return { text:name };
    },
    newChats:{
      describe: () => '项目',
      async create({threadId, text}) {
        client.writes.push({ method:'create', args:{threadId, text} });
        return { thread:{id:randomUUID(), title:'新任务', projectLabel:'项目'}, turnId:'created' };
      },
    },
  };
  return { client, options };
}

async function phone(t, server) {
  const socket = new WebSocket(server.url, { ca:server.certificate });
  t.after(() => socket.terminate());
  await once(socket,'open');
  let seq = 0;
  const events = [];
  socket.on('message', raw => {
    const msg = JSON.parse(raw);
    if (msg.event) events.push(msg);
  });
  async function request(fields) {
    const id = ++seq;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No response to ' + fields.op)), 8000);
      function reply(raw) {
        const msg = JSON.parse(raw);
        if (msg.id !== id) return;
        clearTimeout(timer);
        socket.off('message', reply);
        resolve(msg);
      }
      socket.on('message', reply);
    });
    socket.send(JSON.stringify({ ...fields, id }));
    return result;
  }
  const paired = await request({ op:'pair', token:server.token });
  assert.equal(paired.result?.multiHost, true);
  return { request, events, socket };
}

async function setup(t, override) {
  const dir = await mkdtemp(join(tmpdir(), 'io-two-hosts-'));
  const mac = desktop('Mac', dir);
  const win = desktop('Win', dir);
  const peer = override ?? await createBridgeServer(win.client, win.options);
  const { url, token, fingerprint } = peer;
  const server = await createBridgeServer(mac.client, { ...mac.options, windows:{url,token,fingerprint} });
  t.after(async () => {
    await server.close();
    if (!override) await peer.close();
    await rm(dir, {recursive:true, force:true});
  });
  return {mac:mac.client, win:win.client, server, peer, ...await phone(t,server)};
}

test('双机 · 同号任务按主机读写，旧客户端和未列出的 ID 无权访问 Windows', async t => {
  const {request, mac, win, server} = await setup(t);
  const legacy = await phone(t,server);
  assert.deepEqual((await legacy.request({op:'list'})).result, [{id:threadId,title:'任务',projectLabel:'项目'}]);
  const {result:rows} = await request(list);
  assert.equal(rows.length,2);
  const a = rows.find(row=>row.id===threadId);
  const b = rows.find(row=>row.id===winId);
  assert.equal(a.title,'Mac · 任务');
  assert.equal(a.projectLabel,'Mac · 项目');
  assert.equal(b.title,'Win · 任务');
  assert.equal(b.projectLabel,'Win · 项目');
  assert.equal(b.host,'win');
  assert.ok((await legacy.request(send(winId))).error);
  assert.ok((await request(send('win:' + randomUUID()))).error);
  assert.ok((await request(send('win:' + winId))).error);
  assert.deepEqual(win.writes,[]);
  for (const [id, source] of [[winId,'Win'],[threadId,'Mac']]) {
    const data = (await request({op:'read', threadId:id})).result;
    assert.equal(data.messages.at(-1).text, source+' 回复');
    const message = send(id);
    const delivered = await request(message);
    assert.equal(delivered.result?.queuedSubmissionId,source);
    assert.deepEqual((await request(message)).result,delivered.result);
    assert.equal((await request(receipt(message))).result.state,'done');
  }
  for (const origin of [mac,win]) {
    assert.equal(origin.writes.length,1);
    assert.equal(origin.writes[0].args.threadId,threadId);
    assert.equal(origin.writes[0].args.input[0].text,'试验消息');
  }
  await request({op:'speech',threadId:winId,action:'chunk',pcm:'AA=='});
  assert.deepEqual(win.speech,[]);
});

test('双机 · 远程新建与回执均返回完整主机标识，重连后恢复到原电脑', async t => {
  const {request, server, mac, win} = await setup(t);
  await request(list);
  const create = {...send(winId), op:'create'};
  const created = (await request(create)).result;
  assert.match(created.thread.id,/^win:[\da-f-]{36}$/u);
  assert.match(created.thread.title,/^Win · /u);
  const again = await phone(t,server);
  await again.request(list);
  const recovered = (await again.request(receipt(create))).result;
  assert.equal(recovered.state,'done');
  assert.equal(recovered.result.thread.id, created.thread.id);
  assert.match(recovered.result.thread.title,/^Win · /u);
  const read = await again.request({op:'read',threadId:created.thread.id});
  assert.equal(read.result.messages[0].text,'Win 回复');
  assert.equal(win.reads.at(-1),created.thread.id.slice(4));
  assert.equal(win.writes.length,1);
  assert.equal(win.writes[0].args.threadId,threadId);
  assert.deepEqual(mac.writes,[]);
});

test('双机 · 插话和确认后排队只投递至 Windows，推送携带对应的任务 ID', async t => {
  const {request, mac, win, events, socket} = await setup(t);
  await request(list);
  mac.active = win.active = true;
  const signal = AbortSignal.timeout(4000);
  for (const client of [win,mac]) {
    const incoming = once(socket, 'message', {signal});
    client.onEvent({method:'turn/started',params:{threadId}});
    await incoming;
  }
  assert.deepEqual(events.map(e=>e.threadId),[winId,threadId]);
  const steer = {...send(winId), op:'steer', delivery:'steer', expectedTurnId:'turn'};
  assert.equal((await request(steer)).result?.steered,true);
  win.active = false;
  const queued = {...send(winId), op:'deliver', confirmed:true};
  const result = (await request(queued)).result;
  assert.equal(result.mac.operationId,queued.operationId);
  assert.equal((await request(receipt(queued))).result.result.mac.state,'queued');
  assert.deepEqual(win.writes.map(w=>w.method), ['turn/steer','thread/queue/add']);
  assert.ok(win.writes.every(w=>w.args.threadId===threadId));
  assert.deepEqual(mac.writes,[]);
});

test('双机 · Windows 下线后禁止把同号任务的请求转交 Mac，本机会话依然可读', async t => {
  const {request, mac, peer} = await setup(t);
  assert.ok((await request(list)).result.some(row=>row.id===winId));
  await peer.close();
  assert.ok((await request(send(winId))).error);
  const refreshed = (await request(list)).result;
  assert.ok(refreshed.some(row=>row.id===threadId));
  assert.ok((await request({op:'read',threadId:winId})).error);
  const read = await request({op:'read',threadId});
  assert.equal(read.result.messages.at(-1).text,'Mac 回复');
  assert.deepEqual(mac.writes,[]);
});

test('双机 · 远端已入队但回执前掉线，标记结果未知且不补发到本机', async t => {
  const {request, mac, win, peer} = await setup(t);
  await request(list);
  const call = win.call.bind(win);
  win.call = async (method, args) => {
    const result = await call(method, args);
    if (method === 'thread/queue/add') await peer.close();
    return result;
  };
  const reply = await request(send(winId));
  assert.ok(reply.error);
  assert.ok(reply.uncertain || reply.error.includes('结果未知'));
  assert.equal(win.writes.length,1);
  assert.deepEqual(mac.writes,[]);
});

test('双机 · Windows 证书指纹不匹配时保持本机可用，远端收不到配对请求', async t => {
  const pem = await selfsigned.generate([{name:'commonName',value:'127.0.0.1'}],{
    extensions:[{name:'subjectAltName',altNames:[{type:7,ip:'127.0.0.1'}]}],
  });
  const server = createServer({key:pem.private,cert:pem.cert});
  const sockets = new WebSocketServer({server});
  let messages=0;
  sockets.on('connection',socket=>socket.on('message',()=>{messages++;socket.close();}));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    for(const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise(resolve=>server.close(resolve));
  });
  const {request} = await setup(t,{
    url:'wss://127.0.0.1:'+server.address().port+'/codex',
    fingerprint:'a'.repeat(64), token:randomBytes(24).toString('base64url'),
  });
  const rows = (await request(list)).result;
  assert.deepEqual(rows.map(row=>row.id),[threadId]);
  assert.equal(messages,0);
});

test('双机恢复 · Windows 列表耗时 4.4 秒时保留远程任务，历史和队列仍然可读', async t => {
  const {request,win}=await setup(t);
  const call=win.call.bind(win);
  win.call=async(method,args)=>{
    if(method==='thread/list')await new Promise(resolve=>setTimeout(resolve,4400));
    return call(method,args);
  };
  const {result:rows}=await request(list);
  assert.equal(rows.length,2);
  const {result:r}=await request({op:'read',threadId:winId,outbox:true});
  assert.equal(r.messages.at(-1).text,'Win 回复');
  assert.equal(r.queueAvailable,true);
  assert.deepEqual(win.writes,[]);
});

test('双机恢复 · 先离线再恢复仅补充 Windows，原 Mac 授权保持，旧客户端不可用', async t => {
  const {request,win,mac,server}=await setup(t);
  const recover={...list,recoverWindows:true};
  const legacy=await phone(t,server);
  await legacy.request({op:'list'});
  assert.ok((await legacy.request(recover)).error);
  assert.ok((await request(recover)).error);
  const original=win.call.bind(win);
  let down=true;
  win.call=async(method,args)=>{
    if(method==='thread/list' && down)throw Error('暂时不可用');
    return original(method,args);
  };
  assert.deepEqual((await request(list)).result.map(t=>t.id),[threadId]);
  assert.ok((await request({op:'read',threadId:winId})).error);
  assert.ok((await request(recover)).error);
  down=false;
  const before=mac.call.bind(mac);
  let lists=0;
  mac.call=(method,args)=>{if(method==='thread/list')lists++;return before(method,args)};
  const reply=await request(recover);
  assert.deepEqual(reply.result.map(t=>t.id),[winId]);
  assert.equal(lists,0);
  for(const [id,source] of [[threadId,'Mac'],[winId,'Win']]){
    const r=await request({op:'read',threadId:id});
    assert.equal(r.result.messages.at(-1).text,source+' 回复');
  }
  assert.deepEqual([...mac.writes,...win.writes],[]);
});
