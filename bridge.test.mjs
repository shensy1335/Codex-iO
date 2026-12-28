import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import { createBridgeServer } from './bridge-server.mjs';

const threadId = 'fixture-a';
const read = { op: 'read', threadId };
const send = { op: 'send', threadId, text: '  继续  ' };
const enqueue = { ...send, delivery: 'queue', operationId: randomUUID() };
const receipt = { op: 'receipt', threadId, operationId: enqueue.operationId };
const steer = { ...send, op:'steer', delivery:'steer', expectedTurnId:'live-turn', operationId:randomUUID() };
const steerReceipt = { ...receipt, operationId:steer.operationId };
const steered = { steered:true, turnId:steer.expectedTurnId };

// Use an actual TLS/WebSocket listener, but never start or contact desktop Codex.
function bridgeTest(name, check, options = { delivery: 'direct' }) {
  test(name, { timeout: 12_000 }, async t => {
    const fake = {
      calls: [],
      queue: [],
      threads: [{ id: threadId, name: '任务 A' }],
      status: { type: 'idle' },
      async call(method, params) {
        this.calls.push({ method, params });
        switch (method) {
          case 'thread/list': return { data: this.threads };
          case 'thread/read': return { thread: { id: params.threadId, status: this.status, path:this.path } };
          case 'thread/turns/list':
            await this.beforeTurns?.();
            if (this.latest) return {data:[this.latest]};
            return { data: [{ id: 'past-turn', clientTurnId: 'past-client-turn', status: 'completed', items: [
              { type: 'userMessage', content: [{ type: 'text', text: '检查任务' }] },
              { type: 'agentMessage', text: '已检查' },
            ] }] };
          case 'thread/queue/list':
            await this.beforeQueueList?.();
            if (this.queueUnavailable) throw new Error('queue not available');
            return { data: [...this.queue], nextCursor: null };
          case 'thread/queue/add': {
            const { clientUserMessageId, input } = params;
            const queuedSubmission = { id: 'fixture-queued', clientUserMessageId, input };
            this.queue.push(queuedSubmission);
            if (this.lostReceipt) throw new Error('Codex 请求超时 (thread/queue/add)');
            if (this.wrongReceipt) return { queuedSubmission: { ...queuedSubmission, clientUserMessageId: randomUUID() } };
            return { queuedSubmission };
          }
          case 'thread/resume':
            await this.beforeResume?.();
            return { thread: { id: params.threadId, status: this.status } };
          case 'turn/start': return { turn: { id: 'new-turn' } };
          case 'turn/steer':
            if (this.steerError) throw this.steerError;
            return { turnId: this.wrongReceipt ? 'other' : params.expectedTurnId };
          default: throw new Error('Unexpected method: ' + method);
        }
      },
    };
    const server = await createBridgeServer(fake, options);
    const clients = new Set();
    t.after(async () => {
      for (const ws of clients) ws.terminate();
      await server.close();
    });
    assert.match(server.url, /^wss:\/\/127\.0\.0\.1:\d+\/codex$/);
    async function connect(mode = 'listed') {
      const socket = new WebSocket(server.url, { ca: server.certificate, handshakeTimeout: 3000 });
      clients.add(socket);
      await once(socket, 'open');
      let sequence = 0;
      async function request(fields) {
        const id = ++sequence;
        const response = once(socket, 'message', { signal: AbortSignal.timeout(3000) });
        socket.send(JSON.stringify({ id, ...fields }));
        const reply = JSON.parse((await response)[0]);
        assert.equal(reply.id, id);
        return reply;
      }
      if (mode !== 'new') {
        const paired = await request({ op: 'pair', token: server.token });
        assert.ok(paired.result);
        assert.equal(paired.result.delivery, options.delivery ?? 'queue');
        assert.equal(paired.result.steerAvailable, options.delivery !== 'direct');
        assert.equal(paired.result.createAvailable, Boolean(options.newChats));
        assert.equal(paired.result.desktopSpeech, Boolean(options.transcribe));
      }
      if (mode === 'listed') {
        assert.deepEqual((await request({ op: 'list' })).result, [{ id: threadId, title: '任务 A' }]);
      }
      return { socket, request };
    }
    await check({ server, fake, connect });
  });
}

bridgeTest('桥接 · 证书指纹正确，拒绝未配对请求和错误配对码', async ({ server, fake, connect }) => {
  const cert = new X509Certificate(server.certificate);
  assert.equal(server.fingerprint, cert.fingerprint256.replaceAll(':', '').toLowerCase());
  for (const message of [{ op: 'list' }, { op: 'pair', token: 'invalid' }]) {
    const { socket } = await connect('new');
    const closed = once(socket, 'close');
    socket.send(JSON.stringify(message));
    assert.equal((await closed)[0], 1008);
  }
  assert.deepEqual(fake.calls, []);
});

bridgeTest('桥接 · 各连接独立选择会话，刷新移除的会话不可再读写', async ({ fake, connect }) => {
  const first = await connect();
  const second = await connect('paired');
  assert.ok((await second.request(read)).error);
  assert.ok((await second.request(send)).error);
  assert.ok((await first.request(read)).result);
  fake.threads = [];
  assert.deepEqual((await first.request({ op: 'list' })).result, []);
  assert.ok((await first.request(read)).error);
  assert.ok((await first.request(send)).error);
  assert.equal(fake.calls.some(c => c.method === 'turn/start'), false);
});

bridgeTest('桥接 · 同一会话的消息、等待审批、等待回答和状态推送', async ({ fake, connect }) => {
  const { socket, request } = await connect();
  for (const [flag, task] of [['waitingOnApproval', 'approval'], ['waitingOnUserInput', 'input']]) {
    fake.status = { type: 'active', activeFlags: [flag] };
    const { result } = await request(read);
    assert.equal(result.task, task);
    assert.deepEqual(result.messages, [{ role: '你', text: '检查任务' }, { role: 'Codex', text: '已检查' }]);
  }
  const event = 'thread/status/changed';
  const notification = once(socket, 'message');
  fake.onEvent({ method: event, params: { threadId, status: fake.status } });
  const pushed = JSON.parse((await notification)[0]);
  assert.equal(pushed.event, event);
  assert.equal(pushed.threadId, threadId);
});

bridgeTest('桥接 · 拒绝空白和超过 1500 字的消息，不调用恢复或启动', async ({ fake, connect }) => {
  const { request } = await connect();
  for (const text of [' \t\n ', '字'.repeat(1501)]) assert.ok((await request({ ...send, text })).error);
  assert.equal(fake.calls.some(c => ['thread/resume', 'turn/start'].includes(c.method)), false);
});

bridgeTest('桥接 · 运行中、待回答、待审批和桌面写入锁均不另开一轮', async ({ fake, connect }) => {
  const { request } = await connect();
  for (const activeFlags of [[], ['waitingOnUserInput'], ['waitingOnApproval']]) {
    fake.status = { type: 'active', activeFlags };
    assert.ok((await request(send)).error);
  }
  fake.status = { type: 'idle' };
  fake.beforeResume = () => { throw new Error('thread already has an active writer'); };
  assert.ok((await request(send)).error);
  assert.equal(fake.calls.some(c => c.method === 'turn/start'), false);
});

bridgeTest('桥接 · 同一任务并发发送只启动一次，原 ID 和只读策略不变', async ({ fake, connect }) => {
  const first = await connect();
  const second = await connect();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fake.beforeResume = () => { entered.resolve(); return release.promise; };
  const result = first.request(send);
  await entered.promise;
  try {
    assert.ok((await second.request(send)).error);
  } finally {
    release.resolve();
    assert.equal((await result).result.turnId, 'new-turn');
  }
  const resumes = fake.calls.filter(c => c.method === 'thread/resume');
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].params.threadId, threadId);
  const starts = fake.calls.filter(c => c.method === 'turn/start');
  assert.equal(starts.length, 1);
  const { params } = starts[0];
  assert.equal(params.threadId, threadId);
  assert.deepEqual(params.input, [{ type: 'text', text: '继续' }]);
  assert.equal(params.approvalPolicy, 'never');
  assert.deepEqual(params.sandboxPolicy, { type: 'readOnly' });
});

bridgeTest('桥接 · 恢复期间小程序离线，放弃启动并释放任务锁', async ({ fake, connect }) => {
  const { socket } = await connect();
  const other = await connect();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fake.beforeResume = () => { entered.resolve(); return release.promise; };
  socket.send(JSON.stringify({ id: 3, ...send }));
  await entered.promise;
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  release.resolve();
  await setImmediate();
  assert.equal(fake.calls.some(c => c.method === 'turn/start'), false);
  assert.ok((await other.request({ ...send, text: '重新确认' })).result);
  assert.equal(fake.calls.filter(c => c.method === 'turn/start').length, 1);
});

function queueTest(name, check) {
  bridgeTest(name, async fixture => {
    await check(fixture);
    const { calls } = fixture.fake;
    assert.deepEqual(calls.filter(c => ['thread/resume', 'turn/start'].includes(c.method)), []);
    for (const { method, params } of calls) {
      if (method === 'thread/queue/list' || method === 'thread/queue/add') {
        assert.equal(params.threadId, threadId);
      }
    }
  }, {});
}

queueTest('队列 · 配对声明投递方式，仅接受显式确认队列的发送请求', async ({ fake, connect }) => {
  const { request } = await connect();
  assert.ok((await request(send)).error);
  assert.ok((await request({ ...enqueue, delivery: 'direct' })).error);
  assert.ok((await request({ ...enqueue, delivery: undefined })).error);
  assert.ok((await request({ ...enqueue, operationId: undefined })).error);
  assert.ok((await request({ ...enqueue, operationId: 'bad-id' })).error);
  assert.ok((await request({ ...enqueue, op: 'create' })).error);
  assert.ok((await request({ ...enqueue, text: '字'.repeat(1501) })).error);
  assert.equal(fake.calls.some(c => c.method === 'thread/queue/add'), false);
});

function liveTurn(fake) {
  fake.status = { type:'active', activeFlags:[] };
  fake.latest = { id:steer.expectedTurnId, status:'inProgress', items:[] };
}

bridgeTest('插话 · 旧直发不能处理插话，也不会误开新轮次', async ({fake,connect}) => {
  const {request} = await connect();
  liveTurn(fake);
  assert.ok((await request(steer)).error);
  assert.deepEqual(fake.calls.map(c=>c.method),['thread/list']);
});

queueTest('插话 · 已有排队也直接补充当前轮，重连核对及重放不写第二次', async ({fake,connect}) => {
  const {request} = await connect();
  liveTurn(fake);
  fake.queue.push({id:'pending'});
  assert.deepEqual((await request(steer)).result,steered);
  fake.status = {type:'idle'};
  const next = await connect();
  assert.deepEqual((await next.request(steerReceipt)).result,{state:'done',result:steered});
  assert.deepEqual((await next.request(steer)).result,steered);
  for (const change of [{text:'改动'},{expectedTurnId:'new-turn'},{op:'send',delivery:'queue'}]) {
    assert.match((await next.request({...steer,...change})).error,/重复操作/);
  }
  assert.deepEqual(fake.calls.filter(c=>c.method==='turn/steer'),[{
    method:'turn/steer',params:{threadId, expectedTurnId:steer.expectedTurnId,
      clientUserMessageId:steer.operationId, input:[{type:'text',text:'继续',text_elements:[]}]},
  }]);
  assert.ok(!fake.calls.some(c=>c.method.startsWith('thread/queue/')));
  assert.deepEqual(fake.queue,[{id:'pending'}]);
});

queueTest('插话 · 仅可向已列出且轮次一致的运行任务提交，审批待答和过期状态均保留草稿',async ({fake,connect})=>{
  const unlisted = await connect('paired');
  liveTurn(fake);
  assert.ok((await unlisted.request(steer)).error);
  const {request} = await connect();
  for (const change of [{threadId:'other'},{delivery:'queue'},{op:'send'},{operationId:'bad'},
    {expectedTurnId:' '},{expectedTurnId:1},{expectedTurnId:undefined},{expectedTurnId:'old'},
    {text:'  '},{text:'字'.repeat(1501)}]) assert.ok((await request({...steer,...change})).error);
  for (const flag of ['waitingOnApproval','waitingOnUserInput']) {
    fake.status.activeFlags=[flag];
    assert.match((await request(steer)).error,/等待审批|等待回答/);
  }
  liveTurn(fake);
  for(const type of ['systemError','idle']) {
    fake.status={type};
    assert.ok((await request(steer)).error);
  }
  for(const change of [{status:'completed'},{status:'failed'},{status:'interrupted'},{completedAt:1}]) {
    liveTurn(fake);
    Object.assign(fake.latest,change);
    assert.ok((await request(steer)).error);
  }
  assert.equal((await request(steerReceipt)).result.state,'missing');
  assert.ok(!fake.calls.some(c=>c.method==='turn/steer' || c.method==='thread/queue/add'));
});

queueTest('插话 · 明确拒绝时不排队，超时或回执错轮时禁止再次投递',async ({fake,connect})=>{
  const {request} = await connect();
  liveTurn(fake);
  for (const message of ['thread not found: fixture-a','no active turn to steer','expected active turn id old but found new']) {
    fake.steerError = new Error(message);
    const rejected=await request(steer);
    assert.match(rejected.error,/草稿已保留/);
    assert.ok(!rejected.uncertain);
    assert.equal((await request(steerReceipt)).result.state,'missing');
  }
  for (const error of [new Error('Codex 请求超时 (turn/steer)'),new Error('connection lost'),undefined]) {
    fake.steerError = error;
    fake.wrongReceipt = true;
    const operationId=randomUUID();
    assert.equal((await request({...steer,operationId})).uncertain,true);
    assert.equal((await request({...steer,operationId})).uncertain,true);
    assert.equal((await request({...steerReceipt,operationId})).result.state,'unknown');
  }
  assert.equal(fake.calls.filter(c=>c.method==='turn/steer').length,6);
  assert.ok(!fake.calls.some(c=>c.method==='thread/queue/add'));
});

queueTest('插话 · 独立观察进程只在生命周期仍运行时尝试一次，外部写入进程不可达不排队',async ({fake,connect})=>{
  const {mkdtemp,rm,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'io-observer-'));
  try {
    const {request}=await connect();
    liveTurn(fake);
    fake.status={type:'notLoaded'};
    fake.latest.status='interrupted';
    fake.path=join(dir,'fixture.jsonl');
    fake.steerError=Error('thread not found: fixture-a');
    assert.ok((await request(steer)).error);
    const marker=type=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload:{type,turn_id:steer.expectedTurnId}});
    await writeFile(fake.path,marker('task_started'));
    const denied=await request(steer);
    assert.match(denied.error,/无法向此任务插话/);
    assert.ok(!denied.uncertain);
    await writeFile(fake.path,[marker('task_started'),marker('task_complete')].join('\n'));
    assert.match((await request(steer)).error,/当前轮次已结束/);
    assert.equal(fake.calls.filter(c=>c.method==='turn/steer').length,1);
    assert.ok(!fake.calls.some(c=>c.method==='thread/queue/add'));
  } finally { await rm(dir,{recursive:true,force:true}); }
});

queueTest('插话 · 重新检查状态期间离线时放弃投递',async ({fake,connect})=>{
  const first=await connect(), second=await connect();
  liveTurn(fake);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  fake.beforeTurns=()=>{entered.resolve();return release.promise;};
  first.socket.send(JSON.stringify({id:3,...steer}));
  await entered.promise;
  try {
    assert.deepEqual((await second.request(steerReceipt)).result,{state:'pending'});
    const closed=once(first.socket,'close');
    first.socket.close();
    await closed;
  } finally { release.resolve(); }
  await setImmediate();
  assert.equal((await second.request(steerReceipt)).result.state,'missing');
  assert.ok(!fake.calls.some(c=>c.method==='turn/steer' || c.method==='thread/queue/add'));
});

const writer={ calls:[], async call(method,params) {
  this.calls.push(method);
  if(method==='thread/read')return {thread:{id:params.threadId,status:{type:'active',activeFlags:[]}}};
  if(method==='thread/turns/list')return {data:[{id:steer.expectedTurnId,status:'inProgress',items:[]}]};
  if(method==='turn/steer'){
    if(this.fail)throw Error('response lost');
    return {turnId:params.expectedTurnId};
  }
  throw Error('unexpected writer method');
}};
bridgeTest('插话 · 自建会话向原写入进程核对并投递，回执丢失不得换进程补发',async ({fake,connect})=>{
  const {request}=await connect();
  assert.equal((await request(read)).result.task,'running');
  assert.deepEqual((await request(steer)).result,steered);
  writer.fail=true;
  assert.equal((await request({...steer,operationId:randomUUID()})).uncertain,true);
  assert.equal(writer.calls.filter(m=>m==='turn/steer').length,2);
  assert.ok(fake.calls.every(c=>['thread/list','thread/queue/list'].includes(c.method)));
},{newChats:{describe:()=>undefined,writerFor:id=>id===threadId?writer:undefined}});

queueTest('队列 · 提交原会话和 UUID，入队与消费不覆盖真实任务状态', async ({ fake, connect }) => {
  const { request } = await connect();
  const reply = await request(enqueue);
  assert.deepEqual(reply.result, { queued: true, queuedSubmissionId: 'fixture-queued' });
  const operations = fake.calls.filter(c => c.method.startsWith('thread/queue/'));
  assert.deepEqual(operations.map(c => c.method), ['thread/queue/list', 'thread/queue/add']);
  const { params } = operations[1];
  assert.equal(params.clientUserMessageId, enqueue.operationId);
  assert.deepEqual(params.input, [{ type: 'text', text: '继续', text_elements: [] }]);
  const pending = (await request(read)).result;
  assert.equal(pending.queuePending, true);
  assert.equal(pending.queueAvailable, true);
  assert.equal(pending.task, 'completed');
  assert.equal(pending.latestTurnId, 'past-turn');
  assert.equal(pending.latestClientTurnId, 'past-client-turn');
  fake.queue = [];
  fake.status = { type: 'active', activeFlags: [] };
  const consumed = (await request(read)).result;
  assert.equal(consumed.queuePending, false);
  assert.equal(consumed.queueAvailable, true);
  assert.equal(consumed.task, 'running');
});

queueTest('队列 · 等待回答或审批时阻拦，运行中可显式确认排队', async ({ fake, connect }) => {
  const { request } = await connect();
  for (const [activeFlags, task] of [[['waitingOnUserInput'], 'input'], [['waitingOnApproval'], 'approval']]) {
    fake.status = { type: 'active', activeFlags };
    assert.equal((await request(read)).result.task, task);
    assert.ok((await request(enqueue)).error);
  }
  assert.equal(fake.calls.some(c => c.method === 'thread/queue/add'), false);
  fake.status = { type: 'active', activeFlags: [] };
  assert.equal((await request(enqueue)).result.queued, true);
  const { result } = await request(read);
  assert.equal(result.task, 'running');
  assert.equal(result.queuePending, true);
});

queueTest('队列 · 读取后已有其他待消费消息，发送前再次检查并拒绝重复入队', async ({ fake, connect }) => {
  const { request } = await connect();
  assert.equal((await request(read)).result.queuePending, false);
  fake.queue.push({ id: 'other', clientUserMessageId: 'other-message', input: [] });
  assert.ok((await request(enqueue)).error);
  assert.equal(fake.calls.some(c => c.method === 'thread/queue/add'), false);
  assert.equal((await request(read)).result.queuePending, true);
});

queueTest('队列 · 无法检查队列时仍可读任务，但阻止提交', async ({ fake, connect }) => {
  const { request } = await connect();
  fake.queueUnavailable = true;
  const { result } = await request(read);
  assert.equal(result.task, 'completed');
  assert.equal(result.queueAvailable, false);
  assert.equal(typeof result.queuePending, 'boolean');
  assert.ok((await request(enqueue)).error);
  assert.equal(fake.calls.some(c => c.method === 'thread/queue/add'), false);
});

queueTest('队列 · 写入后回执丢失时不重试、不切换直发，刷新可确认已入队', async ({ fake, connect }) => {
  const { request } = await connect();
  fake.lostReceipt = true;
  const reply = await request(enqueue);
  assert.equal(reply.uncertain, true);
  assert.match(reply.error, /结果未知/);
  assert.equal((await request(read)).result.queuePending, true);
  fake.queue = [];
  assert.equal((await request(receipt)).result.state, 'unknown');
  assert.ok((await request(enqueue)).error);
  assert.equal(fake.calls.filter(c => c.method === 'thread/queue/add').length, 1);
});

queueTest('队列 · 同操作只投递一次，换文案不得重放，重连只读回执', async ({ fake, connect }) => {
  const first = await connect();
  assert.equal((await first.request(receipt)).result.state, 'missing');
  const { result } = await first.request(enqueue);
  assert.equal(result.queued, true);
  fake.queue = [];
  const next = await connect();
  assert.deepEqual((await next.request(receipt)).result, { state: 'done', result });
  assert.deepEqual((await next.request(enqueue)).result, result);
  assert.ok((await next.request({ ...enqueue, text: '不同内容' })).error);
  assert.equal(fake.calls.filter(c => c.method === 'thread/queue/add').length, 1);
});

queueTest('队列 · 回执中的客户端消息 ID 不符时，不得把其他提交当作成功', async ({ fake, connect }) => {
  const { request } = await connect();
  fake.wrongReceipt = true;
  assert.equal((await request(enqueue)).uncertain, true);
  assert.equal((await request(receipt)).result.state, 'unknown');
  assert.equal(fake.calls.filter(c => c.method === 'thread/queue/add').length, 1);
});

queueTest('队列 · 预检期间可以查进度，确认方断线后放弃写入并释放操作号', async ({ fake, connect }) => {
  const first = await connect();
  const next = await connect();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fake.beforeQueueList = () => { entered.resolve(); return release.promise; };
  first.socket.send(JSON.stringify({ ...enqueue, id: 3 }));
  await entered.promise;
  try {
    assert.equal((await next.request(receipt)).result.state, 'pending');
    const closed = once(first.socket, 'close');
    first.socket.close();
    await closed;
  } finally {
    release.resolve();
  }
  await setImmediate();
  assert.equal((await next.request(receipt)).result.state, 'missing');
  assert.equal(fake.calls.some(c => c.method === 'thread/queue/add'), false);
});

const created = { thread: { id: 'new-thread', title: '新任务', projectLabel: '项目 A' }, turnId: 'first-turn' };
bridgeTest('新会话 · 来源授权、项目名、独立 ID，重新连接核对回执后恢复授权', async ({ fake, connect }) => {
  const create = { ...enqueue, op: 'create' };
  const readCreated = { op: 'read', threadId: created.thread.id };
  const first = await connect('paired');
  assert.ok((await first.request(create)).error);
  assert.deepEqual((await first.request({ op: 'list' })).result, [{ id: threadId, title: '任务 A', projectLabel: '项目 A' }]);
  assert.ok((await first.request({ ...create, delivery: undefined })).error);
  assert.ok((await first.request({ ...create, operationId: undefined })).error);
  assert.ok((await first.request({ ...create, text: ' ' })).error);
  assert.deepEqual((await first.request(create)).result, created);
  assert.ok((await first.request(readCreated)).result);
  const next = await connect('paired');
  assert.ok((await next.request(receipt)).error);
  await next.request({ op: 'list' });
  assert.ok((await next.request(readCreated)).error);
  const recovered = (await next.request(receipt)).result;
  assert.equal(recovered.state, 'done');
  assert.equal(recovered.result.thread.id, created.thread.id);
  assert.equal(recovered.result.turnId, created.turnId);
  assert.notEqual(recovered.result.thread.title, created.thread.title);
  assert.ok((await next.request(readCreated)).result);
  assert.ok((await next.request(enqueue)).error);
  assert.deepEqual(fake.calls.filter(c => ['thread/resume', 'turn/start', 'thread/queue/add'].includes(c.method)), []);
}, {
  newChats: {
    describe: () => '项目 A',
    async create(params) {
      assert.equal(params.threadId, threadId);
      assert.equal(params.operationId, enqueue.operationId);
      assert.equal(params.text, '继续');
      assert.equal(params.isConnected(), true);
      assert.equal(typeof params.onCreated, 'function');
      await params.onCreated(created.thread.id);
      return created;
    },
  },
});

bridgeTest('新会话 · 来源 ID 不得当作新建结果返回', async ({ connect }) => {
  const { request } = await connect();
  const rejected = await request({ ...enqueue, op: 'create' });
  assert.equal(rejected.uncertain, true);
  assert.equal((await request(receipt)).result.state, 'unknown');
}, { newChats: { describe: () => undefined, create: async () => ({ thread: { id: threadId } }) } });

bridgeTest('语音 · 配对后未选会话也可发送音频分片，识别入口不触碰 Codex', async ({ fake, connect }) => {
  const { request } = await connect('paired');
  const reply = await request({ op: 'speech', data: 'A'.repeat(16 * 1024) });
  assert.deepEqual(reply.result, { bytes: 16 * 1024 });
  assert.deepEqual(fake.calls, []);
}, {
  transcribe: async (request, socket) => {
    assert.equal(socket.readyState, WebSocket.OPEN);
    return { bytes: request.data.length };
  },
});

bridgeTest('传感器 · 仅已配对连接交换最近检测码，不调用 Codex，不保存原始字段', async ({fake,connect})=>{
  const {request}=await connect('paired');
  assert.equal((await request({op:'sensorStatus'})).result,null);
  for(const req of [{step:'OPEN',code:'OK'},{step:'DATA',code:'raw text'},{step:'bad',code:'NO_DEVICE'}])
    assert.match((await request({op:'sensorCheck',...req})).error,/无效/);
  await request({op:'sensorCheck',step:'WATCH',code:'PERMISSION_DENIED',x:1,text:'ignored'});
  const other=await connect('paired');
  const {result}=await other.request({op:'sensorStatus'});
  assert.deepEqual(result,{step:'WATCH',code:'PERMISSION_DENIED',at:result.at});
  assert.ok(Number.isFinite(result.at));
  assert.deepEqual(fake.calls,[]);
});

bridgeTest('传感器 · 两条路径结果仅转发规定的状态标志',async({fake,connect})=>{
  const {request}=await connect('paired');
  const event={op:'sensorCheck',step:'DATA',code:'OK',raw:'SENSOR_A',gyro:false};
  assert.match((await request({...event,raw:'any text'})).error,/无效/);
  await request({...event,vector:[9,0,0]});
  const {result}=await request({op:'sensorStatus'});
  assert.deepEqual(result,{step:'DATA',code:'OK',raw:'SENSOR_A',gyro:false,at:result.at});
  assert.deepEqual(fake.calls,[]);
});

test('Mac 独立重连凭据跨进程有效，忘记后失效，原始凭据不会落盘',async t=>{
  const {mkdtemp,rm,readdir,readFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'io-device-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let server=await createBridgeServer({}, {deviceDir:dir});
  t.after(()=>server.close());
  async function pair(data,deny=false) {
    const c=new WebSocket(server.url,{ca:server.certificate});
    await once(c,'open');
    const reply=once(c,deny?'close':'message');
    c.send(JSON.stringify({op:'pair',id:1,...data}));
    const [frame]=await reply;
    if(deny){assert.equal(frame,1008);return;}
    return {c,r:JSON.parse(frame).result};
  }
  const {c,r}=await pair({token:server.token,remember:true});
  assert.match(r.device,/^[a-zA-Z0-9_-]{43}$/);
  const [name]=await readdir(dir);assert.notEqual(name,r.device);
  assert.equal((await readFile(join(dir,name))).length,0);
  c.close();await once(c,'close');
  const identity={token:server.token};
  await server.close();
  // Preserve the primary identity for the second listener, like a Mac restart.
  const {default:selfsigned}=await import('selfsigned');
  const pem=await selfsigned.generate([{name:'commonName',value:'127.0.0.1'}],{extensions:[{name:'subjectAltName',altNames:[{type:7,ip:'127.0.0.1'}]}]});
  server=await createBridgeServer({}, {deviceDir:dir,identity:{...pem,...identity}});
  const {c:restored}=await pair({device:r.device});
  const close=once(restored,'close');
  restored.send(JSON.stringify({op:'forgetDevice',id:2}));await close;
  await pair({device:r.device},true);
  assert.deepEqual(await readdir(dir),[]);
});
bridgeTest('插话 · 普通稿送达前任务已启动时保留草稿，不排队不插话',async({fake,connect})=>{
  const {request}=await connect('listed');
  fake.status={type:'active',activeFlags:[]};
  fake.latest={id:'new-turn',status:'inProgress',items:[]};
  const state=(await request(read)).result;
  assert.equal(state.steerReady,true);
  const reply=await request({...enqueue,requireIdle:true});
  assert.match(reply.error,/任务已开始/);
  assert.ok(!fake.calls.some(c=>['thread/queue/add','turn/start','turn/steer'].includes(c.method)));
},{delivery:'queue'});
bridgeTest('完成后补发 · 核对原轮次、状态和队列，回执重放不重复提交',async({fake,connect})=>{
 const {request}=await connect('listed');
 const message={...enqueue,requireIdle:true,expectedTurnId:'past-turn'};
 for(const latest of [{id:'other',status:'completed'},{id:'past-turn',status:'failed'},{id:'past-turn',status:'inProgress'}]){
  fake.latest={...latest,items:[]};
  assert.ok((await request({...message,operationId:randomUUID()})).error);
 }
 fake.latest=undefined;assert.ok((await request({...message,requireIdle:false})).error);
 assert.equal(fake.queue.length,0);
 const result=(await request(message)).result;
 assert.equal(result.queued,true);assert.deepEqual((await request(message)).result,result);
 assert.ok((await request({...message,expectedTurnId:'other'})).error);
 assert.equal(fake.queue.length,1);
},{delivery:'queue'});
