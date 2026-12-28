import { mkdirSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import selfsigned from 'selfsigned';
import { WebSocketServer } from 'ws';
import { taskStatus, turnTime } from './task-status.mjs';
import { createOperationStore } from './operation-store.mjs';

const listOptions = { limit: 24, sortKey: 'updated_at', modelProviders: [], sourceKinds: ['vscode', 'appServer', 'cli'] };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;
const uncertain = () => Object.assign(new Error('提交结果未知，请先核对会话历史'), { uncertain: true });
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
  host = '127.0.0.1', port = 0, shared = false, delivery = 'queue',
  operationStore = createOperationStore(), newChats, transcribe, speechIssue, identity, deviceDir, manageClose=true,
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

  async function inspect(threadId, limit) {
    const [{ thread }, { data: turns }, queue] = await Promise.all([
      codex.call('thread/read', { threadId }),
      codex.call('thread/turns/list', { threadId, limit, sortDirection: 'desc', itemsView: 'summary' }),
      queueState(threadId),
    ]);
    if (thread.id !== threadId) throw new Error('会话已变更，请刷新');
    const markers = {};
    const task = await taskStatus(thread, turns[0], markers);
    return { thread, turns, task, queue, timing: turnTime(task, turns[0], markers) };
  }

  async function enqueue(threadId, text, operationId, isConnected) {
    const { thread, task, queue } = await inspect(threadId, 1);
    if (task === 'approval') throw new Error('等待审批，请在电脑处理');
    if (task === 'input') throw new Error('等待回答，请在电脑处理');
    if (thread.status?.type === 'systemError') throw new Error('会话异常，请在电脑检查');
    if (!queue.queueAvailable) throw new Error('无法检查桌面队列，草稿已保留');
    if (queue.queuePending) throw new Error('已有消息排队，请等桌面端接收');
    if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
    // The owner may consume the submission before the response arrives. Never
    // infer failure from an empty queue or retry a write after a lost receipt.
    let receipt;
    try {
      receipt = await codex.call('thread/queue/add', {
        threadId, clientUserMessageId: operationId, input: [{ type: 'text', text, text_elements: [] }],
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
    if (request.op === 'list') {
      const version = ++client.version;
      const result = await codex.call('thread/list', listOptions);
      if (client.version !== version) throw new Error('列表已刷新');
      client.ids = new Set(result.data.map(thread => thread.id));
      return result.data.map(thread => {
        const title = (thread.name || thread.preview || '未命名会话').replace(/\s+/gu, ' ').slice(0, 90);
        const projectLabel = newChats?.describe(thread);
        return { id: thread.id, title, projectLabel };
      });
    }
    const threadId = request.threadId;
    if (!client.ids.has(threadId)) throw new Error('请先刷新并选择会话');
    const isConnected = () => socket.readyState === 1 && client.ids.has(threadId);
    if (request.op === 'receipt') {
      const receipt = await operationStore.lookup(operationKey(request.operationId), threadId);
      const createdId = receipt.result?.thread?.id;
      if (receipt.state === 'done' && createdId && isConnected()) client.ids.add(createdId);
      return receipt;
    }
    if (request.op === 'read') {
      const { turns, task, queue, timing } = await inspect(threadId, 5);
      if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
      const latest = turns[0];
      const messages = turns.toReversed().flatMap(turn => turn.items.flatMap(item => {
        if (item.type === 'userMessage') return [{ role: '你', text: item.content.filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 1000) }];
        if (item.type === 'agentMessage') {
          const questions = item.questions?.map(question => question.title).join(' ') || '';
          return [{ role: 'Codex', text: [questions, item.text].filter(Boolean).join(' ').slice(0, 2400) }];
        }
        return [];
      })).filter(message => message.text.trim()).slice(-8);
      return {
        messages, task, timing, status: latest?.status ?? 'idle', latestTurnId: latest?.id ?? null,
        latestClientTurnId: latest?.clientTurnId ?? null,
        // Queue submissions persist their ID on the user item, independently of clientTurnId.
        recentTurns: turns.map(turn => ({
          id: turn.id, clientTurnId: turn.clientTurnId ?? null,
          userClientIds: turn.items.filter(i => i.type === 'userMessage' && i.clientId).map(i => i.clientId),
        })), ...queue,
      };
    }
    if (!['send', 'create'].includes(request.op) || typeof request.text !== 'string') throw new Error('无效请求');
    const text = request.text.trim();
    if (!text || text.length > 1500) throw new Error('消息须为 1 至 1500 字符');
    if (delivery === 'queue') {
      if (request.delivery !== 'queue') throw new Error('请升级小程序并确认队列投递');
      const operationId = operationKey(request.operationId);
      const kind = request.op;
      if (kind === 'create' && !newChats) throw new Error('当前桥接不支持新建会话');
      const result = await operationStore.run(operationId, { kind, threadId, text }, onCreated => serialize(threadId, async () => {
        if (!isConnected()) throw new Error('会话或连接已变更，请刷新后重试');
        if (kind === 'send') return enqueue(threadId, text, operationId, isConnected);
        const created = await newChats.create({ threadId, text, operationId, isConnected, onCreated });
        const id = created?.thread?.id;
        if (typeof id !== 'string' || !id.trim() || id === threadId) throw uncertain();
        return created;
      }));
      // A reconnect may recover the original receipt. Authorize the new ID only
      // for the client that presented the matching operation and source thread.
      if (kind === 'create' && isConnected()) client.ids.add(result.thread.id);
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
    socket.once('close', () => { clearTimeout(timeout); approved.delete(socket); });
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
        approved.set(socket, { version: 0, ids: new Set(), device:issued || (accepted?key:undefined) });
        push(socket, { id: request.id, result: {
          device:issued,
          shared, delivery, createAvailable: Boolean(newChats), desktopSpeech: Boolean(transcribe), speechIssue,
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
    for (const socket of sockets.clients) socket.terminate();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
  if(manageClose)codex.onClose = close;
  try { await new Promise((resolve,reject)=>server.once('error',reject).listen(port,host,resolve)); }
  catch(error){ clearInterval(heartbeat); throw error; }
  return {
    url: `wss://${host}:${server.address().port}/codex`,
    certificate: certificates.cert, fingerprint, token, close,
  };
}
