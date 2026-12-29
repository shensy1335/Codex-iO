import {WindowsHost, labelThread} from './windows-host.mjs';
import { openOutbox } from './mac-outbox.mjs';
import { questionReplies } from './question-replies.mjs';
import { withSteers, codexInput, visibleMessages, titleWithoutHint, limit } from './one-page.mjs';
import { mkdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createHmac, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import selfsigned from 'selfsigned';
import { WebSocketServer } from 'ws';
import { taskStatus, turnTime } from './task-status.mjs';
import { createOperationStore } from './operation-store.mjs';

const listOptions = { limit: 24, sortKey: 'updated_at', modelProviders: [], sourceKinds: ['vscode', 'appServer', 'cli'] };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const uncertain = () => Object.assign(new Error('提交结果未知，请先核对会话历史'), { uncertain: true });
const turnChanged = () => new Error('当前轮次已结束或已变化，未插话，草稿已保留');
// Only definite server rejections allow the user to make another attempt.
// Any transport failure, unrecognized error or bad receipt is ambiguous.
function steerFailure(error) {
  if (error?.uncertain) return uncertain();
  const message = error?.message ?? '';
  if (/no active turn|turn (?:is not (?:running|active)|id mismatch|has ended)|expected active turn id .*? but found |expectedTurnId .*?match/iu.test(message)) {
    return turnChanged();
  }
  if (/thread (?:not found|is not loaded|not loaded)|no such thread|unknown thread|active writer|thread writer|(?:cannot|can't|unable to) steer|not steerable|method not found|unsupported method|unknown method/iu.test(message)) {
    return new Error('当前 Mac 无法向此任务插话，未排队，草稿已保留');
  }
  return uncertain();
}
function operationKey(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new Error('无效的操作标识');
  return id.toLowerCase();
}

export const friendlyError = (error) => {
  if (/请求超时 \(turn\/start\)/u.test(error.message)) return '提交结果未知，请先核对会话历史';
  if (/active writer|thread writer/i.test(error.message)) {
    return '桌面端占用会话，草稿已保留，请在电脑处理。';
  }
  return error.message.slice(0, 230);
};

export async function createBridgeServer(codex, {
  host = '127.0.0.1', port = 0, shared = false, delivery = 'queue', onePage=false,
  windows, operationStore = createOperationStore(), newChats, transcribe, speechIssue, identity, deviceDir, outboxDir, manageClose=true,
} = {}) {
  if (!['queue', 'direct'].includes(delivery)) throw new Error('不支持的投递方式');
  const certificates = identity ?? await selfsigned.generate([{ name: 'commonName', value: host }], {
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 7, ip: host }] }],
  });
  const fingerprint = new X509Certificate(certificates.cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const token = identity?.token ?? randomBytes(24).toString('base64url');
  // The Mac keeps a private registration marker, never the reusable device credential.
  // Replacing the Mac pairing identity also invalidates every old registration.
  const marker = key => join(deviceDir, createHmac('sha256',token).update(key).digest('hex'));
  function registerPhone() {
    const key=randomBytes(32).toString('base64url');
    mkdirSync(deviceDir,{recursive:true,mode:0o700});
    writeFileSync(marker(key),'',{flag:'wx',mode:0o600});
    return key;
  }
  const server = createServer({ key: certificates.private, cert: certificates.cert, minVersion:'TLSv1.2',handshakeTimeout:8000 }, (_, response) => {
    response.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ server, path: '/codex', maxPayload: 64 * 1024 });
  server.maxConnections=20;
  const live = new WeakSet();
  const heartbeat = setInterval(()=>{
    for(const socket of sockets.clients){
      if(!live.has(socket))socket.terminate();
      else { live.delete(socket); if(socket.readyState===1)socket.ping(); }
    }
  },25000);
  heartbeat.unref();
  const approved = new Map();
  // Only the last explicit device test. No sensor vectors, identifiers or raw host errors.
  let lastSensorCheck;
  const stages = new Set(['SCENE','API','IMU','OPEN','WATCH','DATA']);
  const statuses = new Set(['OK','NO_HANDLE','INTERRUPTED','NO_DEVICE','PERMISSION_DENIED','PERMISSION_NOT_GRANTED',
    'METHOD_NOT_FOUND','UNAVAILABLE','UNSUPPORTED','INVALID_ARGUMENT','TARGET_UNAVAILABLE',
    'HOST_ERROR','TIMEOUT','NO_DATA','INVALID_DATA','HIDDEN','RESOURCE_LIMIT','TYPE_ERROR','UNKNOWN']);
  const sending = new Set();

  function push(socket, message) {
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  async function queueState(threadId) {
    if (delivery === 'queue') {
      try {
        const result = await codex.call('thread/queue/list', { threadId, limit: 1 });
        if (Array.isArray(result?.data)) {
          return { queueAvailable: true, queuePending: result.data.length > 0 || Boolean(result.nextCursor) };
        }
      } catch {
        // Queue support is optional for reading a conversation, mandatory for submitting.
      }
    }
    return { queueAvailable: false, queuePending: false };
  }

  const writerFor = threadId => newChats?.writerFor?.(threadId) ?? codex;
  async function readTurns(threadId, limit, connection) {
    const [{ thread }, { data: turns }] = await Promise.all([
      connection.call('thread/read', { threadId }),
      connection.call('thread/turns/list', { threadId, limit, sortDirection: 'desc', itemsView: 'summary' }),
    ]);
    if (thread.id !== threadId) throw new Error('会话已变更，请刷新');
    const markers = {};
    const task = await taskStatus(thread, turns[0], markers);
    return { thread, turns, task, timing: turnTime(task, turns[0], markers) };
  }

  // The compact turn view omits user messages added via turn/steer.
  // Inspect completed, marked replies once, never pull full tool transcripts
  // on each five-second poll. Keep only the visible text items, in RAM.
  const briefs=new Map();
  async function includeSteers(threadId,turns) {
    if(!onePage)return turns;
    const expanded=new Map();
    const keys=turns.map(turn=>{
      if(turn.status!=='completed')return;
      const last=turn.items.findLast(item=>item.type==='agentMessage');
      if(!last || !/^\s*(?:\*\*)?【摘要】/u.test(last.text))return;
      const compact=withSteers(turn);
      if(compact){expanded.set(turn,compact);return;}
      return JSON.stringify([threadId,turn.id,last.id]);
    });
    const need=keys.findLastIndex(key=>key && !briefs.has(key));
    if(need>=0){
      const writer=writerFor(threadId);
      try {
        const full=await writer.call('thread/turns/list',{threadId,limit:need+1,sortDirection:'desc',itemsView:'full',deferImages:true});
        for(const [i,turn] of turns.entries()){
          const key=keys[i];
          if(!key||briefs.has(key))continue;
          const row=full.data.find(t=>t.id===turn.id && t.status==='completed');
          if(!row)continue;
          const items=row.items.filter(x=>x.type==='userMessage' || x.type==='agentMessage' && x.phase!=='commentary');
          const last=items.at(-1);
          if(last?.type!=='agentMessage'||last.text!==turn.items.findLast(x=>x.type==='agentMessage')?.text)continue;
          if(briefs.size>=12)briefs.delete(briefs.keys().next().value);
          briefs.set(key,items.filter(x=>x.type==='userMessage'||x===last).map(x=>x.type==='userMessage'
            ? {type:x.type,clientId:x.clientId,content:x.content.filter(p=>p.type==='text')} : x));
        }
      }catch{ /* Keep the ordinary summary view if this optional read fails. */ }
    }
    return turns.map((turn,i)=>expanded.get(turn)??(briefs.has(keys[i])?{...turn,items:briefs.get(keys[i])}:turn));
  }

  async function inspect(threadId, limit) {
    const writer=writerFor(threadId);
    let [state, queue] = await Promise.all([readTurns(threadId, limit, writer), queueState(threadId)]);
    // Immediately after turn/start, even the owner can briefly report an
    // incomplete 'interrupted' snapshot. Only repeat reads, never submissions.
    for(const delay of [40,120,240]){
      const latest=state.turns[0];
      if(writer===codex || latest?.completedAt!=null || !['idle','active'].includes(state.thread.status?.type))break;
      if(latest?.status==='inProgress' && state.thread.status.type==='active')break;
      if(latest && !['interrupted','inProgress'].includes(latest.status))break;
      await pause(delay);
      if(writer!==writerFor(threadId))break;
      state=await readTurns(threadId,limit,writer);
    }
    return { ...state, queue };
  }

  async function steer(threadId, text, operationId, expectedTurnId, isConnected, startWrite, summary=true) {
    // Pin the writer before checking state. No queue lookup or fallback to a
    // different writer, even if this writer disappears after the write.
    const writer = writerFor(threadId);
    const { thread, turns, task } = await readTurns(threadId, 1, writer);
    if (task === 'approval') throw new Error('等待审批，请在电脑处理');
    if (task === 'input') throw new Error('等待回答，请在电脑处理');
    const latest = turns[0];
    // Independent observers can report an active desktop turn as interrupted.
    // In that case taskStatus also requires recent lifecycle markers.
    const observed = thread.status?.type === 'notLoaded' && latest?.status === 'interrupted';
    if (!['active', 'notLoaded'].includes(thread.status?.type) || task !== 'running' ||
        latest?.id !== expectedTurnId || latest.completedAt != null ||
        (latest.status !== 'inProgress' && !observed)) throw turnChanged();
    if (!isConnected() || writerFor(threadId) !== writer) throw new Error('会话或连接已变更，请刷新后重试');
    let receipt;
    startWrite?.();
    try {
      receipt = await writer.call('turn/steer', {
        threadId, expectedTurnId, clientUserMessageId: operationId,
        input: codexInput(text,onePage && summary),
      });
    } catch (error) {
      throw steerFailure(error);
    }
    if (receipt?.turnId !== expectedTurnId) throw uncertain();
    return { steered: true, turnId: expectedTurnId };
  }

  async function enqueue(threadId, text, operationId, isConnected, requireIdle, expectedTurnId, startWrite, summary=true) {
    const { thread, task, queue, turns } = await inspect(threadId, 1);
    if (task === 'approval') throw new Error('等待审批，请在电脑处理');
    if (task === 'input') throw new Error('等待回答，请在电脑处理');
    if (thread.status?.type === 'systemError') throw new Error('会话异常，请在电脑检查');
    if (requireIdle && ['running','inProgress'].includes(task)) throw new Error('任务已开始，未排队 · 请重新确认输入');
    if (expectedTurnId!==undefined &&
        (!requireIdle || !['completed','question'].includes(task) || turns[0]?.id!==expectedTurnId ||
         turns[0]?.status!=='completed')) throw new Error('原轮次已变化，草稿已保留');
    if (!queue.queueAvailable) throw new Error('无法检查桌面队列，草稿已保留');
    if (queue.queuePending) throw new Error('已有消息排队，请等桌面端接收');
    if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
    // The owner may consume the submission before the response arrives. Never
    // infer failure from an empty queue or retry a write after a lost receipt.
    let receipt;
    startWrite?.();
    try {
      receipt = await codex.call('thread/queue/add', {
        threadId, clientUserMessageId: operationId, input: codexInput(text,onePage && summary),
      });
    } catch {
      throw uncertain();
    }
    const item = receipt?.queuedSubmission;
    if (typeof item?.id !== 'string' || !item.id.trim() || item.clientUserMessageId !== operationId) throw uncertain();
    if (thread.status?.type==='notLoaded' && ['completed','idle','failed','interrupted'].includes(task) && newChats?.wakeQueued) {
      void newChats.wakeQueued(threadId,item.id,operationId).catch(()=>{ /* Desktop owner may have acquired the writer. Never re-submit. */ });
    }
    return { queued: true, queuedSubmissionId: item.id };
  }

  async function serialize(threadId, fn) {
    if (sending.has(threadId)) throw new Error('此会话正在提交');
    sending.add(threadId);
    try { return await fn(); }
    finally { sending.delete(threadId); }
  }

  const outbox=outboxDir && delivery==='queue' ? openOutbox({
    directory:outboxDir,
    async attempt(item,start,alive){
      const {thread:id,text,turn,id:op}=item;
      if(item.state==='queued')return (await readTurns(id,5,writerFor(id))).turns;
      return serialize(id,async()=>{
        const state=await inspect(id,1);
        if(!alive() || ['approval','input','syncing','unknown'].includes(state.task) ||
          state.thread.status?.type==='systemError')return;
        // A stale/absent turn can never steer an unrelated new execution.
        if(turn && !item.queueOnly && state.task==='running' && state.turns[0]?.id===turn &&
           state.thread.status?.type==='active' && state.turns[0].status==='inProgress'){
          try{return await steer(id,text,op,turn,alive,start,item.summary);}
          catch(error){
            if(error.uncertain)throw error;
            if(error.message==='当前 Mac 无法向此任务插话，未排队，草稿已保留' ||
              error.message===turnChanged().message)return {rejected:true};
            throw error;
          }
        }
        if(!state.queue.queueAvailable || state.queue.queuePending)return;
        return enqueue(id,text,op,alive,false,undefined,start,item.summary);
      });
    },
  }):undefined;
  const questions=questionReplies({writerFor,store:operationStore,inspect,serialize});
  async function action(request, socket, client) {
    if(request.op==='forgetDevice') {
      if(client.device && deviceDir) {
        const file=marker(client.device);
        if(existsSync(file))unlinkSync(file);
        for(const [other,saved] of approved)if(other!==socket && saved.device===client.device)other.close(1008,'removed');
        client.device=undefined;
        // Return the receipt before closing this connection.
        setImmediate(()=>socket.close(1000,'removed'));
      }
      return {ok:true};
    }
    if (request.op === 'sensorCheck') {
      const { step, code } = request;
      if (!stages.has(step) || !statuses.has(code) || (code==='OK' && step!=='DATA')) throw Error('无效检测码');
      const { raw, gyro } = request;
      const routes=['NOT_CHECKED','SIMULATED','NO_FRAME','NO_ACCEL','DEVICE_A','SENSOR_A','DEVICE_AG','SENSOR_AG'];
      if (raw!==undefined && ((!statuses.has(raw) && !routes.includes(raw)) || typeof gyro!=='boolean'))
        throw Error('无效检测码');
      lastSensorCheck = { step, code, at:Date.now(), ...(raw===undefined?{}:{raw,gyro}) };
      return { ok:true };
    }
    if (request.op === 'sensorStatus') {
      if (lastSensorCheck && Date.now()-lastSensorCheck.at > 900000) lastSensorCheck=undefined;
      return lastSensorCheck ?? null;
    }
    if (request.op === 'speech' && transcribe) return transcribe(request, socket);
    if (request.op === 'list' && request.recoverWindows === true) {
      // An idle retry must not revoke access to the selected Mac thread or
      // discard its question menu. Only a prior dual list enables this path.
      if (!windows || !client.dual || !client.windows || request.multiHost !== true)
        throw new Error('请先刷新双机任务列表');
      const version = client.version;
      const rows = await client.windows.list();
      if (version !== client.version || !client.dual || approved.get(socket)!==client)
        throw new Error('列表已刷新');
      client.ids = new Set([...Array.from(client.ids).filter(id=>!id.startsWith('win:')),
        ...rows.map(row=>row.id)]);
      return rows;
    }
    if (request.op === 'list') {
      const version = ++client.version;
      const dual = !!windows && request.multiHost === true;
      if (dual && !client.windows) {
        client.windows = new WindowsHost(windows, event => {
          if (client.dual && client.ids.has(event.threadId)) push(socket,event);
        });
      }
      const [result,remote] = await Promise.all([
        codex.call('thread/list', listOptions),
        dual ? client.windows.list().catch(()=>[]) : [],
      ]);
      if (client.version !== version) throw new Error('列表已刷新');
      const rows = result.data.slice(0,24).map(thread => {
        const raw=thread.name || thread.preview || '未命名会话';
        const title=limit((onePage?titleWithoutHint(raw):raw).replace(/\s+/gu,' '),90);
        const projectLabel = newChats?.describe?.(thread);
        const row = { id: thread.id, title, projectLabel };
        return dual ? {...labelThread(row,false),updatedAt:Number(thread.updatedAt)||0} : row;
      });
      if (dual) {
        rows.push(...remote);
        rows.sort((a,b)=>b.updatedAt-a.updatedAt);
      } else if (client.windows) {
        client.windows.close();
        client.windows=undefined;
      }
      client.ids = new Set(rows.map(t=>t.id));
      client.dual=dual;
      client.menus.clear();
      return rows;
    }
    const threadId = request.threadId;
    if (!client.ids.has(threadId)) throw new Error('请先刷新并选择会话');
    const isConnected = () => socket.readyState === 1 && client.ids.has(threadId);
    if (threadId.startsWith('win:')) {
      if (!client.dual || !client.windows) throw Error('请刷新双机任务列表');
      const result=await client.windows.route(request,isConnected);
      const created=request.op==='create' ? result : request.op==='receipt' && result.state==='done' ? result.result : null;
      if (created?.thread?.id && isConnected()) client.ids.add(created.thread.id);
      return result;
    }
    if(request.op==='answer' && delivery==='queue') {
      return questions.answer(request,isConnected,client.menus.get(threadId));
    }
    // Clients predating the toggle keep their existing per-message default.
    const summary=request.summary!==false;
    if(request.op==='deliver' && outbox){
      if(request.confirmed!==true || typeof request.text!=='string' || !request.text.trim() ||
         request.text.length>1500 || (request.expectedTurnId!=null && (typeof request.expectedTurnId!=='string' ||
         !request.expectedTurnId.trim() || request.expectedTurnId.length>256)))throw Error('语音稿未确认或格式错误');
      if(!isConnected())throw Error('原会话已断开');
      const id=operationKey(request.operationId);
      try{outbox.accept(id,threadId,request.text.trim(),request.expectedTurnId,summary);}
      catch{throw Error('Mac 未保存，请保留本机草稿');}
      // Fast direct writes can report a receipt straight away. The worker
      // continues independently if the phone goes offline or Codex is busy.
      await Promise.race([outbox.drain(threadId),pause(650)]);
      return {mac:outbox.get(threadId,id)};
    }
    if (request.op === 'receipt') {
      const stored=outbox?.get(threadId,operationKey(request.operationId));
      if(stored)return {state:'done',result:{mac:stored}};
      const receipt = await operationStore.lookup(operationKey(request.operationId), threadId);
      const createdId = receipt.result?.thread?.id;
      if (receipt.state === 'done' && createdId && isConnected()) client.ids.add(createdId);
      if (client.dual && createdId) return {...receipt,result:{...receipt.result,thread:labelThread(receipt.result.thread,false)}};
      return receipt;
    }
    if (request.op === 'read') {
      const writer=writerFor(threadId);
      const state=await inspect(threadId, 5);
      const {thread,turns,task,queue,timing}=state;
      let prompt;
      if(delivery==='queue' && request.choices===true && isConnected()){
        prompt=await questions.prompt(threadId,state,writer).catch(()=>undefined);
        if(prompt)client.menus.set(threadId,prompt);else client.menus.delete(threadId);
      }
      if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
      const latest = turns[0];
      const history=await includeSteers(threadId,turns);
      if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
      const messages = visibleMessages(history,onePage);
      if(outbox && request.outbox===true)outbox.observe(threadId,history);
      return {
        ...(prompt?{prompt}:{}),
        steerReady: task==='running' && thread.status?.type==='active' && latest?.status==='inProgress',
        ...(outbox && request.outbox===true ? {outbox:outbox.list(threadId)}:{}),
        messages, task, timing, status: latest?.status ?? 'idle', latestTurnId: latest?.id ?? null,
        latestClientTurnId: latest?.clientTurnId ?? null,
        // Queue submissions persist their ID on the user item, independently of clientTurnId.
        recentTurns: history.map(turn => ({
          id: turn.id, clientTurnId: turn.clientTurnId ?? null,
          userClientIds: turn.items.filter(i => i.type === 'userMessage' && i.clientId).map(i => i.clientId),
        })), ...queue,
      };
    }
    if (!['send', 'create', 'steer'].includes(request.op) || typeof request.text !== 'string') throw new Error('无效请求');
    const text = request.text.trim();
    if (!text || text.length > 1500) throw new Error('消息须为 1 至 1500 字符');
    if (delivery === 'queue') {
      const kind = request.op;
      if (request.delivery !== (kind === 'steer' ? 'steer' : 'queue')) throw new Error('请升级小程序并确认投递方式');
      const operationId = operationKey(request.operationId);
      const { expectedTurnId } = request;
      if ((kind === 'steer' || (kind==='send' && expectedTurnId!==undefined)) && (typeof expectedTurnId !== 'string' || !expectedTurnId.trim() || expectedTurnId.length > 256)) {
        throw new Error('插话缺少有效轮次，请刷新');
      }
      if (kind === 'create' && !newChats) throw new Error('当前桥接不支持新建会话');
      const result = await operationStore.run(operationId, { kind, threadId, text, expectedTurnId }, onCreated => serialize(threadId, async () => {
        if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
        if (kind === 'send') return enqueue(threadId, text, operationId, isConnected, request.requireIdle === true, expectedTurnId,undefined,summary);
        if (kind === 'steer') return steer(threadId, text, operationId, expectedTurnId, isConnected,undefined,summary);
        const created = await newChats.create({ threadId, text, operationId, isConnected, onCreated, onePage:onePage && summary });
        const id = created?.thread?.id;
        if (typeof id !== 'string' || !id.trim() || id === threadId) throw uncertain();
        return created;
      }));
      // A reconnect may recover the original receipt. Authorize the new ID only
      // for the client that presented the matching operation and source thread.
      if (kind === 'create' && isConnected()) client.ids.add(result.thread.id);
      if (kind === 'create' && client.dual) return {...result,thread:labelThread(result.thread,false)};
      return result;
    }
    if (request.op !== 'send' || (request.delivery != null && request.delivery !== 'direct')) {
      throw new Error('当前桥接不支持所选投递方式');
    }
    return serialize(threadId, async () => {
      const { thread } = await codex.call('thread/resume', { threadId, excludeTurns: true });
      if (!isConnected() || thread.id !== threadId) {
        throw new Error('会话或连接已变更，请刷新后重试');
      }
      if (thread.status?.type === 'active') {
        const state = await taskStatus(thread);
        if (state === 'approval') throw new Error('等待审批，请在电脑处理');
        if (state === 'input') throw new Error('等待回答，请在电脑处理');
        throw new Error('任务仍在运行，请稍后再发');
      }
      if (thread.status?.type === 'systemError') throw new Error('会话异常，请在电脑检查');
      const result = await codex.call('turn/start', {
        threadId, input: [{ type: 'text', text }],
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' },
      });
      return { turnId: result.turn.id };
    });
  }

  sockets.on('connection', socket => {
    live.add(socket); socket.on('pong',()=>live.add(socket));
    const timeout = setTimeout(() => socket.close(1008, 'pairing required'), 8000);
    socket.on('error', () => socket.terminate());
    socket.once('close', () => { clearTimeout(timeout); approved.get(socket)?.windows?.close(); approved.delete(socket); });
    socket.on('message', async (data, binary) => {
      if (binary) { socket.close(1003, 'text only'); return; }
      let request;
      try { request = JSON.parse(data.toString()); } catch { socket.close(1007, 'invalid request'); return; }
      if (!request || typeof request !== 'object') { socket.close(1007, 'invalid request'); return; }
      if (!approved.has(socket)) {
        const proof = Buffer.from(typeof request.token === 'string' ? request.token : '');
        const secret = Buffer.from(token);
        const primary=proof.length===secret.length && timingSafeEqual(proof,secret);
        const key=request.device;
        const accepted=deviceDir && typeof key==='string' && /^[a-zA-Z0-9_-]{43}$/.test(key) && existsSync(marker(key));
        if (request.op !== 'pair' || (!primary && !accepted)) {
          socket.close(1008, 'invalid pairing');
          return;
        }
        clearTimeout(timeout);
        let issued;
        if(primary && request.remember===true && deviceDir) {
          try {issued=registerPhone();} catch { /* current session still works */ }
        }
        approved.set(socket, { version: 0, ids: new Set(), menus:new Map(), device:issued || (accepted?key:undefined) });
        push(socket, { id: request.id, result: {
          device:issued,...(outbox?{macOutbox:true}:{}),...(windows?{multiHost:true,winRecovery:true}:{}),
          questionMenu:delivery==='queue', summaryToggle:onePage && delivery==='queue', shared, delivery, onePage: onePage && delivery==='queue', steerAvailable: delivery === 'queue', createAvailable: Boolean(newChats), desktopSpeech: Boolean(transcribe), speechIssue,
        } });
        return;
      }
      try {
        push(socket, { id: request.id, result: await action(request, socket, approved.get(socket)) });
      } catch (error) {
        push(socket, { id: request.id, error: friendlyError(error), uncertain: error.uncertain || undefined });
      }
    });
  });

  codex.onEvent = ({ method, params }) => {
    if (!['turn/completed', 'turn/started', 'thread/status/changed', 'thread/queue/changed'].includes(method)) return;
    for (const [socket, client] of approved) {
      if (client.ids.has(params?.threadId)) push(socket, { event: method, threadId: params.threadId });
    }
  };
  async function close() {
    clearInterval(heartbeat);
    for (const client of approved.values()) client.windows?.close();
    await outbox?.close();
    for (const socket of sockets.clients) socket.terminate();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
  if(manageClose)codex.onClose = close;
  try { await new Promise((resolve,reject)=>server.once('error',reject).listen(port,host,resolve)); }
  catch(error){ clearInterval(heartbeat); throw error; }
  outbox?.start();
  return {
    url: `wss://${host}:${server.address().port}/codex`,
    certificate: certificates.cert, fingerprint, token, close,
  };
}
