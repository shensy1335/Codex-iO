// Opt in by passing an absolute path to the installed codex.exe in CODEX_IO_TEST_BIN.
// CLI children receive only an allowlist of environment values, no user profile.
import { createNewChats } from './new-chats.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const bin = process.env.CODEX_IO_TEST_BIN;
const model = 'codex-io-isolated';
const provider = 'codex_io_fixture';

function client(name, env, cwd) {
  const child = spawn(bin, ['app-server', '--listen', 'stdio://'], {
    env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
  });
  const pending = new Map(), completed = [];
  let seq = 0, diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-1000); });
  const send = body => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  createInterface({input:child.stdout}).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.method === 'turn/completed') completed.push(msg.params.turn);
    if (msg.method && 'id' in msg) send({id:msg.id, error:{code:-32601,message:'Fixture rejects requests'}});
    else if (msg.method) api.onEvent?.(msg);
    else pending.get(msg.id)?.(msg);
  });
  const done = once(child,'exit');
  done.then(() => api.onClose?.());
  child.once('exit', () => {
    for (const resolve of pending.values()) resolve({error:{message:'CLI exited: ' + diagnostics}});
  });
  function call(method, params = {}) {
    if (name === 'B') assert.ok(['initialize','thread/queue/add','thread/queue/list','thread/turns/list','thread/read','thread/list','project/read'].includes(method));
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(name + ' ' + method + ' timeout: ' + diagnostics));
      }, 10000);
      pending.set(id, msg => {
        clearTimeout(timeout);
        pending.delete(id);
        if (msg.error) reject(new Error(name + ' ' + method + ' ' + msg.error.message));
        else resolve(msg.result);
      });
      send({id,method,params});
    });
  }
  const api = {
    call, completed, done,
    async initialize() {
      await call('initialize', {clientInfo:{name:'codex_io_fixture_' + name,version:'1.0.0'},capabilities:{experimentalApi:true}});
      send({method:'initialized'});
    },
    async close() {
      if (child.exitCode != null) return;
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 1500);
      try { await done; } finally { clearTimeout(timer); }
    },
  };
  return api;
}

test('隔离多进程 · A 运行中 B 仅入队，A 结束后取回；专属进程在相同项目新建并退出后由模拟桌面接手', {
  skip: !bin && 'set CODEX_IO_TEST_BIN to the installed Codex executable', timeout: 65000,
}, async t => {
  assert.ok(isAbsolute(bin));
  const root = await mkdtemp(join(tmpdir(),'codex-io-queue-'));
  const home = join(root,'codex'), cwd = join(root,'work');
  const clients = [], requests = [];
  const firstStarted = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  const marker = 'fixture-input-' + randomUUID();
  const mock = createServer(async (req,res) => {
    if (req.socket.remoteAddress !== '127.0.0.1' || req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    if (data.model !== model || req.headers.authorization) {
      res.writeHead(400).end();
      return;
    }
    requests.push(body.includes(marker));
    const id = 'resp_' + requests.length;
    const item = {type:'message',role:'assistant',id:'msg_' + requests.length,phase:'final_answer',
      content:[{type:'output_text',text:'fixture-reply-' + requests.length}]};
    res.writeHead(200, {'Content-Type':'text/event-stream', 'Cache-Control':'no-cache'});
    const event = payload => res.write('data: ' + JSON.stringify(payload) + '\n\n');
    event({type:'response.created',response:{id,object:'response',status:'in_progress'}});
    if (requests.length === 1) { firstStarted.resolve(); await releaseFirst.promise; }
    event({type:'response.output_item.added',output_index:0,item:{...item,content:[]}});
    event({type:'response.output_item.done',output_index:0,item});
    event({type:'response.completed',response:{id,object:'response',status:'completed',output:[item],
      usage:{input_tokens:1,output_tokens:1,total_tokens:2}}});
    res.end();
  });
  t.after(async () => {
    releaseFirst.resolve();
    await Promise.allSettled(clients.map(c => c.close()));
    mock.closeAllConnections();
    await new Promise(resolve => mock.close(resolve));
    await rm(root, {recursive:true,force:true,maxRetries:4,retryDelay:250});
  });
  await Promise.all([mkdir(home),mkdir(cwd)]);
  assert.deepEqual(await readdir(home), []);
  mock.listen(0,'127.0.0.1');
  await once(mock,'listening');
  assert.equal(mock.address().address,'127.0.0.1');
  const address = 'http://127.0.0.1:' + mock.address().port;
  const config = [
    'model = "' + model + '"', 'model_provider = "' + provider + '"',
    'check_for_update_on_startup = false', 'web_search = "disabled"',
    'chatgpt_base_url = "' + address + '"',
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
    '[model_providers.' + provider + ']', 'name = "Isolated loopback fixture"',
    'base_url = "' + address + '/v1"', 'wire_api = "responses"',
    'requires_openai_auth = false', 'supports_websockets = false',
    'request_max_retries = 0', 'stream_max_retries = 0',
  ].join('\n');
  await writeFile(join(home,'config.toml'), config, { flag:'wx' });
  const system = process.env.SystemRoot || 'C:\\Windows';
  const env = {
    SystemRoot:system, WINDIR:system, PATH:process.platform==='win32'?join(system,'System32'):'/usr/bin:/bin', TMPDIR:root, XDG_CONFIG_HOME:root, XDG_CACHE_HOME:root,
    TEMP:root, TMP:root, HOME:root, USERPROFILE:root, APPDATA:root, LOCALAPPDATA:root,
    CODEX_HOME:home, OPENAI_BASE_URL:address + '/v1',
    HTTP_PROXY:address, HTTPS_PROXY:address, ALL_PROXY:address, NO_PROXY:'127.0.0.1,localhost',
  };
  const owner = client('A',env,cwd);
  clients.push(owner);
  await owner.initialize();
  const {project} = await owner.call('project/create', {
    idempotencyKey:randomUUID(), name:'isolated-new-chats', roots:[{path:cwd}],
  });
  assert.ok(project.id);
  const created = await owner.call('thread/start', {cwd,model,modelProvider:provider,projectId:project.id,
    approvalPolicy:'never',sandbox:'read-only',ephemeral:false});
  assert.equal(created.modelProvider,provider);
  assert.equal(created.model,model);
  const threadId = created.thread.id;
  assert.ok(threadId);
  assert.equal(created.thread.projectId,project.id);
  const input = text => [{type:'text',text,text_elements:[]}];
  await owner.call('turn/start',{threadId,input:input('fixture-first-turn')});
  async function waitForTurn(number) {
    for (let i=0;i<180 && owner.completed.length<number;i++) await delay(100);
    const turn = owner.completed[number-1];
    assert.equal(turn?.status,'completed',turn?.error?.message ?? 'A did not complete turn ' + number);
  }
  await firstStarted.promise;
  assert.equal(owner.completed.length, 0);
  assert.deepEqual(requests,[false]);
  const bridge = client('B',env,cwd);
  clients.push(bridge);
  await bridge.initialize();
  const clientUserMessageId = randomUUID();
  const {queuedSubmission} = await bridge.call('thread/queue/add',{threadId,input:input(marker),clientUserMessageId});
  assert.ok(queuedSubmission.id);
  assert.equal(queuedSubmission.clientUserMessageId,clientUserMessageId);
  const list = () => bridge.call('thread/queue/list',{threadId,limit:20});
  const visible = (await list()).data.some(x=>x.id===queuedSubmission.id);
  t.diagnostic('B accepted the message. Visible before owner dispatch: ' + visible);
  assert.equal(visible, true);
  await delay(12500);
  assert.equal(owner.completed.length,0);
  assert.deepEqual(requests,[false]);
  assert.equal((await list()).data[0].id, queuedSubmission.id);
  t.diagnostic('A is still running and B input is still queued after 12.5s.');
  releaseFirst.resolve();
  await waitForTurn(1);
  await waitForTurn(2);
  assert.notEqual(owner.completed[0].id, owner.completed[1].id);
  assert.deepEqual(requests,[false,true]);
  assert.equal((await list()).data.length,0);
  const history = await bridge.call('thread/turns/list',{threadId,limit:5,sortDirection:'desc',itemsView:'summary'});
  assert.equal(history.data[0].id,owner.completed[1].id);
  assert.equal(history.data[0].items.find(x=>x.type==='userMessage')?.clientId,clientUserMessageId);
  t.diagnostic('Queued clientUserMessageId matched the user item clientId in the new turn.');
  assert.equal(history.data[0].items.find(x=>x.type==='agentMessage')?.text,'fixture-reply-2');
  t.diagnostic('A completed two turns, B verified the second reply, queue empty.');
  let creator;
  const chats = createNewChats({
    reader: bridge,
    async openCreator() {
      creator = client('creator',env,cwd);
      clients.push(creator);
      await creator.initialize();
      return creator;
    },
  });
  t.after(() => chats.close());
  const createdChat = await chats.create({ threadId, text:'new-thread-message', operationId:randomUUID() });
  const newId = createdChat.thread.id;
  assert.notEqual(newId,threadId);
  for (let i=0; i<120 && creator.completed.length===0; i++) await delay(100);
  assert.equal(creator.completed[0]?.id, createdChat.turnId);
  assert.equal(creator.completed[0]?.status, 'completed',creator.completed[0]?.error?.message);
  const seen = await bridge.call('thread/list',{modelProviders:[],limit:20});
  assert.ok(seen.data.some(item=>item.id===newId && item.projectId===project.id));
  const initial = await bridge.call('thread/turns/list',{threadId:newId,limit:5,itemsView:'summary'});
  assert.equal(initial.data.length,1);
  assert.equal(initial.data[0].id,createdChat.turnId);
  assert.equal(requests[2],false,'new conversation must not inherit prior messages');
  const exited = await Promise.race([creator.done.then(()=>true),delay(10000,false,{ref:false})]);
  assert.equal(exited,true,'creator did not release');
  const desktop = client('desktop',env,cwd);
  clients.push(desktop);
  await desktop.initialize();
  // Only the simulated desktop takes ownership of the newly created fixture after its writer exits.
  const resumed = await desktop.call('thread/resume',{threadId:newId,excludeTurns:true});
  assert.equal(resumed.thread.id,newId);
  assert.equal(resumed.thread.projectId,project.id);
  await desktop.call('turn/start',{threadId:newId,input:input('desktop-next-message')});
  for (let i=0; i<120 && desktop.completed.length===0; i++) await delay(100);
  assert.equal(desktop.completed[0]?.status, 'completed', desktop.completed[0]?.error?.message);
  const latest = await bridge.call('thread/turns/list',{threadId:newId,limit:5,itemsView:'summary',sortDirection:'desc'});
  assert.equal(latest.data.length,2);
  assert.equal(latest.data[0].id,desktop.completed[0].id);
  assert.deepEqual(requests,[false,true,false,false]);
  t.diagnostic('Independent writer exited; simulated desktop resumed the same new thread and completed turn 2.');

  await desktop.close(); await desktop.done;
  const id2=randomUUID();
  const queued2 = await bridge.call('thread/queue/add',{threadId:newId,input:input('fixture-queued-idle'),clientUserMessageId:id2});
  await delay(1000);
  assert.equal(requests.length,4);
  assert.equal(await chats.wakeQueued(newId,'wrong-id',id2),false);
  assert.equal(requests.length,4);
  assert.equal(await chats.wakeQueued(newId,queued2.queuedSubmission.id,id2),true);
  for(let i=0;i<80&&requests.length<5;i++)await delay(100);
  for(let i=0;i<80&&!creator.completed.length;i++)await delay(100);
  assert.equal(creator.completed[0]?.status,'completed');
  assert.equal((await bridge.call('thread/queue/list',{threadId:newId,limit:2})).data.length,0);
  t.diagnostic('Correct receipt woke unloaded thread and drained its queue. Wrong receipt did nothing.');
  assert.equal(requests.length,5);
});
