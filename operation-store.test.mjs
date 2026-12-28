import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOperationStore } from './operation-store.mjs';

const request = { kind: 'send', threadId: 'source', text: '这条测试消息不应写入回执' };
const create = { ...request, kind: 'create' };
const sent = { queued: true, queuedSubmissionId: 'submission-one' };
const created = { thread: { id: 'new-thread', title: request.text, projectLabel: '测试项目' }, turnId: 'turn-one' };
const neverWrite = () => assert.fail('不应再次写入');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-io-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID();
  const restart = () => createOperationStore(dir);
  return { id, path: join(dir, id + '.json'), store: restart(), restart };
}

test('回执 · 重启后重放同一确认只读原回执，更换内容、任务或操作均拒绝', async t => {
  const { store, id, path, restart } = await fixture(t);
  assert.deepEqual(await store.run(id, request, async () => sent), sent);
  assert.equal((await readFile(path, 'utf8')).includes(request.text), false);
  const reopened = restart();
  assert.deepEqual(await reopened.lookup(id, request.threadId), { state: 'done', result: sent });
  assert.deepEqual(await reopened.lookup(id, 'other'), { state: 'missing' });
  assert.deepEqual(await reopened.run(id, request, neverWrite), sent);
  for (const changes of [{ text: '其他内容' }, { threadId: 'other' }, { kind: 'create' }]) {
    await assert.rejects(reopened.run(id, { ...request, ...changes }, neverWrite), /重复操作/);
  }
});

test('回执 · 并发确认只执行一次，其他实例见到未完成记录不重试', { timeout: 5000 }, async t => {
  const { store, id, restart } = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = store.run(id, request, async () => { entered.resolve(); return release.promise; });
  await entered.promise;
  const duplicate = store.run(id, request, neverWrite);
  try {
    assert.deepEqual(await store.lookup(id, request.threadId), { state: 'pending' });
    await assert.rejects(store.run(id, create, neverWrite), /重复操作/);
    const reopened = restart();
    assert.deepEqual(await reopened.lookup(id, request.threadId), { state: 'unknown' });
    await assert.rejects(reopened.run(id, request, neverWrite), { uncertain: true });
  } finally {
    release.resolve(sent);
    assert.deepEqual(await Promise.all([first, duplicate]), [sent, sent]);
  }
});

test('回执 · 预检失败可重新确认，写入超时跨重启保持未知', async t => {
  const { store, id, restart } = await fixture(t);
  await assert.rejects(store.run(id, request, () => { throw new Error('预检失败'); }), /预检失败/);
  assert.deepEqual(await store.lookup(id, request.threadId), { state: 'missing' });
  await assert.rejects(store.run(id, request, () => {
    throw Object.assign(new Error('提交超时'), { uncertain: true });
  }), { uncertain: true });
  const reopened = restart();
  assert.deepEqual(await reopened.lookup(id, request.threadId), { state: 'unknown' });
  await assert.rejects(reopened.run(id, request, neverWrite), { uncertain: true });
});

test('回执 · 新会话首轮失败时仍保留新 ID，重启后不重复创建', async t => {
  const { store, id, restart, path } = await fixture(t);
  const expected = { uncertain: true, createdThreadId: created.thread.id };
  await assert.rejects(store.run(id, create, async onCreated => {
    await onCreated(created.thread.id);
    throw new Error('首条消息失败');
  }), expected);
  const raw = await readFile(path, 'utf8');
  assert.equal(JSON.parse(raw).createdThreadId, created.thread.id);
  assert.equal(raw.includes(create.text), false);
  assert.deepEqual(await restart().lookup(id, request.threadId), { state: 'unknown' });
  await assert.rejects(restart().run(id, create, neverWrite), expected);
});

test('回执 · 新会话成功仅持久化标识，不保存语音正文、标题或项目名', async t => {
  const { store, id, restart, path } = await fixture(t);
  const result = await store.run(id, create, async onCreated => {
    await onCreated(created.thread.id);
    return created;
  });
  assert.deepEqual(result, created);
  const raw = await readFile(path, 'utf8');
  for (const value of [create.text, created.thread.projectLabel]) assert.equal(raw.includes(value), false);
  const replay = await restart().run(id, create, neverWrite);
  assert.equal(replay.thread.id, created.thread.id);
  assert.equal(replay.turnId, created.turnId);
  assert.notEqual(replay.thread.title, created.thread.title);
});

test('回执 · 运行中插话精确绑定轮次，重启核对仅返回原轮标识', async t => {
  const {store,id,path,restart}=await fixture(t);
  const steer={...request,kind:'steer',expectedTurnId:'live-turn'};
  const receipt={steered:true,turnId:'live-turn'};
  await assert.rejects(store.run(id,{...steer,expectedTurnId:''},neverWrite),/轮次/);
  assert.deepEqual(await store.run(id,steer,async()=>receipt),receipt);
  const raw=await readFile(path,'utf8');
  assert.equal(raw.includes(request.text),false);
  const reopened=restart();
  assert.deepEqual(await reopened.lookup(id,request.threadId),{state:'done',result:receipt});
  assert.deepEqual(await reopened.run(id,steer,neverWrite),receipt);
  await assert.rejects(reopened.run(id,{...steer,expectedTurnId:'other-turn'},neverWrite),/重复操作/);
  await assert.rejects(reopened.run(id,request,neverWrite),/重复操作/);
  const broken=JSON.parse(raw);
  delete broken.turnId;
  await writeFile(path,JSON.stringify(broken));
  assert.deepEqual(await restart().lookup(id,request.threadId),{state:'unknown'});
  await assert.rejects(restart().run(id,steer,neverWrite),{uncertain:true});
});

test('回执 · 插话的错轮回执跨重启标记为未知，不补发', async t => {
  const {store,id,restart}=await fixture(t);
  const steer={...request,kind:'steer',expectedTurnId:'live-turn'};
  await assert.rejects(store.run(id,steer,async()=>({steered:true,turnId:'other-turn'})),{uncertain:true});
  assert.deepEqual(await restart().lookup(id,request.threadId),{state:'unknown'});
  await assert.rejects(restart().run(id,steer,neverWrite),{uncertain:true});
});

test('回执 · 损坏或缺失关键标识的记录不可误报成功或自动重投', async t => {
  const { store, id, path, restart } = await fixture(t);
  await store.run(id, request, () => sent);
  const record = JSON.parse(await readFile(path, 'utf8'));
  delete record.queuedSubmissionId;
  for (const data of [JSON.stringify(record), '{"state":"pending"']) {
    await writeFile(path, data);
    const reopened = restart();
    assert.deepEqual(await reopened.lookup(id, request.threadId), { state: 'unknown' });
    await assert.rejects(reopened.run(id, request, neverWrite), { uncertain: true });
  }
});
