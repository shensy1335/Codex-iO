import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createNewChats } from './new-chats.mjs';

const args = { threadId:'source', text:'确认的第一条消息', operationId:'test-message', isConnected:()=>true };
async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(),'codex-io-project-'));
  const root = join(temp,'project'), cwd = join(root,'work');
  await mkdir(cwd,{recursive:true});
  const source = {id:'source',cwd,projectId:'project-1'};
  const created = {...source,id:'new',turns:[],ephemeral:false};
  const project = { id:'project-1', roots:[{path:root}] };
  const calls = [], state = { closed:0, opened:0, queue:[], latest:{id:'first',status:'completed'}, idle:false };
  const reader = { async call(method, params) {
    calls.push(['reader', method, params]);
    if (method==='thread/read') return { thread: params.threadId==='source' ? source : state.observed ?? created };
    if (method==='project/read') return {project};
    if (method==='thread/turns/list') return {data:[state.latest]};
    if (method==='thread/queue/list') return {data:state.queue};
    throw new Error('reader must not write');
  }};
  const creator = {
    async call(method, params) {
      calls.push(['creator', method, params]);
      if (state.fail===method) throw new Error('lost acknowledgement');
      if (method==='thread/start') return {thread:created};
      if (method==='thread/resume') return {thread:source};
      if (method==='turn/start') return {turn:{id:'first',status:'inProgress'}};
      if (method==='thread/read') return {thread:{...(state.writerView ?? created),status:{type:state.idle?'idle':'active'}}};
      if (method==='thread/metadata/update') {
        const thread = {...created,projectId:params.projectId};
        if (!state.ignoreMetadata) state.observed = thread;
        return {thread};
      }
      if (method==='thread/queue/list') return {data:state.queue};
      if (method==='thread/unsubscribe') return {status:'unsubscribed'};
      throw new Error('unexpected method');
    },
    close(){ state.closed++; this.onClose?.(); },
  };
  const chats = createNewChats({reader,openCreator:async()=>{state.opened++;return creator;}});
  t.after(async () => { await chats.close(); await rm(temp,{recursive:true,force:true}); });
  return { chats, project, source, created, state, calls, creator, temp, root, cwd };
}

test('新建 · 沿用项目、工作目录，只在新 ID 提交首轮，只读且先记录 ID',async t=>{
  const {chats,calls,cwd,source} = await fixture(t);
  assert.equal(chats.describe(source),'work');
  const reply = await chats.create({...args,cwd:'ignored',projectId:'ignored', onCreated: async id=>{
    assert.equal(id,'new');
    assert.equal(calls.some(c=>c[1]==='turn/start'),false);
  }});
  assert.equal(reply.thread.id,'new');
  assert.equal(reply.turnId,'first');
  const writer = calls.filter(c=>c[0]==='creator');
  assert.deepEqual(writer.map(c=>c[1]),['thread/start','turn/start']);
  assert.deepEqual(writer[0][2],{cwd,projectId:'project-1',ephemeral:false,sandbox:'read-only',approvalPolicy:'never'});
  assert.equal(writer[1][2].threadId,'new');
  assert.equal(writer[1][2].input[0].text,args.text);
  assert.equal(writer[1][2].sandboxPolicy.type,'readOnly');
  assert.equal(writer[1][2].approvalPolicy,'never');
  assert.equal(writer[1][2].clientUserMessageId,args.operationId);
  assert.ok(calls.some(c=>c[0]==='reader' && c[2].threadId==='new'));
});

test('新建 · 无项目的已存在本地目录明确标注，不能采用客户端参数',async t=>{
  const {chats,source,created,calls,cwd} = await fixture(t);
  source.projectId = created.projectId = null;
  assert.equal(chats.describe(source),'目录 · work');
  const reply = await chats.create({...args,cwd:'/other',projectId:'other'});
  assert.equal(reply.thread.projectLabel,'目录 · work');
  assert.equal(calls.find(c=>c[1]==='thread/start')[2].cwd,cwd);
  assert.ok(!calls.some(c=>c[1]==='project/read'));
});

test('新建 · 持久化项目为空时仅专属进程绑定新 ID，并由另一进程读回',async t=>{
  const {chats,created,calls,state} = await fixture(t);
  state.observed = state.writerView = {...created,projectId:null};
  const reply = await chats.create({...args,projectId:'ignored'});
  assert.equal(reply.thread.id,'new');
  const writes = calls.filter(c=>c[1]==='thread/metadata/update');
  assert.deepEqual(writes,[['creator','thread/metadata/update',{threadId:'new',projectId:'project-1'}]]);
  assert.ok(calls.indexOf(writes[0]) > calls.findIndex(c=>c[1]==='turn/start'));
  assert.ok(calls.slice(calls.indexOf(writes[0])+1).some(c=>c[0]==='reader' && c[1]==='thread/read' && c[2].threadId==='new'));
  assert.equal(calls.filter(c=>c[1]==='turn/start').length,1);
});

test('新建 · 项目冲突、目录变化、其他会话及未知归属均禁止写入项目',async t=>{
  const {chats,created,calls,state,root} = await fixture(t);
  for (const change of [{projectId:'other'},{projectId:undefined},{cwd:root},{id:'source'},{ephemeral:true},{forkedFromId:'x'}]) {
    state.observed = {...created,projectId:null,...change};
    await assert.rejects(chats.create(args),e=>e.uncertain && e.createdThreadId==='new');
  }
  state.observed = {...created,projectId:null};
  state.writerView = {...created,projectId:'other'};
  await assert.rejects(chats.create(args),e=>e.uncertain && e.createdThreadId==='new');
  assert.equal(calls.some(c=>c[1]==='thread/metadata/update'),false);
});

test('新建 · 项目更新回执不能代替跨进程读回，不重发首轮或重复绑定',async t=>{
  const {chats,created,calls,state} = await fixture(t);
  state.observed = {...created,projectId:null};
  state.ignoreMetadata = true;
  await assert.rejects(chats.create(args),e=>e.uncertain && e.createdThreadId==='new');
  assert.equal(calls.filter(c=>c[1]==='thread/metadata/update').length,1);
  assert.equal(calls.filter(c=>c[1]==='turn/start').length,1);
});

test('新建 · 未确认、空稿、断线、路径无效和所属根目录不符均不启动创建进程',async t=>{
  const {chats,source,project,state,temp,cwd} = await fixture(t);
  await assert.rejects(chats.create({...args,text:'   '}));
  await assert.rejects(chats.create({...args,isConnected:()=>false}));
  for (const path of ['relative','//remote/share','C:relative',join(temp,'missing')]) {
    source.cwd=path;
    assert.equal(chats.describe(source),undefined);
    await assert.rejects(chats.create(args));
  }
  source.cwd=cwd;
  project.id='different';
  await assert.rejects(chats.create(args));
  project.id='project-1';
  source.cwd=join(temp,'project-evil');
  await mkdir(source.cwd);
  await assert.rejects(chats.create(args));
  assert.equal(state.opened,0);
});

test('新建 · 目录链接跳出项目根时拒绝',async t=>{
  const {chats,source,root,temp,state} = await fixture(t);
  const outside = join(temp,'outside');
  await mkdir(outside);
  source.cwd=join(root,'junction');
  await symlink(outside,source.cwd,'junction');
  await assert.rejects(chats.create(args));
  assert.equal(state.opened,0);
});

test('新建 · 服务端回传旧 ID 或项目不符，不向原会话发消息',async t=>{
  const {chats,created,calls} = await fixture(t);
  created.id='source';
  await assert.rejects(chats.create(args),e=>e.uncertain && !e.createdThreadId);
  created.id='new';
  created.projectId='other';
  await assert.rejects(chats.create(args),e=>e.uncertain && e.createdThreadId==='new');
  assert.equal(calls.some(c=>c[1]==='turn/start'),false);
});

test('新建 · 首轮失败与创建回执丢失均标记结果未知，禁止自动重试',async t=>{
  const {chats,state,calls} = await fixture(t);
  state.fail='thread/start';
  await assert.rejects(chats.create(args),e=>e.uncertain && !e.createdThreadId);
  state.fail='turn/start';
  await assert.rejects(chats.create(args),e=>e.uncertain && e.createdThreadId==='new');
  assert.equal(calls.filter(c=>c[1]==='turn/start').length,1);
});

test('新建 · 断线发生在记录新 ID 后，终止首轮提交并保留待核对 ID',async t=>{
  const {chats,state,calls} = await fixture(t);
  let connected=true;
  await assert.rejects(chats.create({...args,isConnected:()=>connected,onCreated:async()=>{connected=false;}}),
    e=>e.uncertain && e.createdThreadId==='new');
  assert.equal(state.closed,1);
  assert.equal(calls.some(c=>c[1]==='turn/start'),false);
});

test('新建 · 首轮已结束但有待执行消息不退出，第二轮结束可见才释放专属进程',async t=>{
  const {chats,state,creator,calls} = await fixture(t);
  await chats.create(args);
  const signal = (method,id)=>creator.onEvent({method,params:{threadId:'new',turn:{id}}});
  state.idle=true;
  state.queue=[{id:'pending'}];
  signal('turn/completed','first');
  await delay(550);
  assert.ok(calls.some(c=>c[1]==='thread/queue/list'));
  assert.equal(state.closed,0);
  state.idle=false;
  state.queue=[];
  signal('turn/started','next');
  await delay(550);
  assert.equal(state.closed,0);
  state.idle=true;
  signal('turn/completed','next');
  await delay(550);
  assert.equal(state.closed,0,'old history cannot release newer turn');
  state.latest={id:'next',status:'completed'};
  signal('thread/status/changed');
  await delay(550);
  assert.equal(state.closed,1);
  assert.equal(calls.at(-1)[1],'thread/unsubscribe');
  await chats.close();
  assert.equal(state.closed,1);
});

test('新建 · 插话只复用已核实且尚在工作的新会话进程',async t=>{
  const {chats,creator,state}=await fixture(t);
  assert.equal(chats.writerFor('new'),undefined);
  await chats.create({...args,onCreated:async id=>{assert.equal(chats.writerFor(id),undefined);}});
  assert.equal(chats.writerFor('source'),undefined);
  assert.equal(chats.writerFor('new'),creator);
  creator.onClose();
  assert.equal(chats.writerFor('new'),undefined);
  assert.equal(state.opened,1);
});

test('唤醒 · 插话可复用取得原任务的进程，关闭后不复用',async t=>{
  const {chats,creator,state,source}=await fixture(t);
  source.status={type:'notLoaded'};
  state.queue=[{id:'submission',clientUserMessageId:args.operationId}];
  assert.equal(await chats.wakeQueued(source.id,'submission',args.operationId),true);
  assert.equal(chats.writerFor(source.id),creator);
  assert.equal(chats.writerFor('other'),undefined);
  await chats.close();
  assert.equal(chats.writerFor(source.id),undefined);
  assert.equal(state.opened,1);
});
