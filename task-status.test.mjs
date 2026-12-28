import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { taskStatus } from './task-status.mjs';

const turn = { id: 'turn', status: 'interrupted', completedAt: null, items: [] };
const question = { id: 'call_42', type: 'agentMessage', questions: [{ title: 'Which one?' }], text: 'Which one?' };
const withQuestion = { ...turn, items: [question] };
const event = (type, item) => ({ type: 'event_msg', payload: { type, turn_id: turn.id, item } });
const start = event('task_started');
const ask = event('item_completed', question);
const progress = event('item_completed', { type: 'CommandExecution' });
const old = new Date(Date.now() - 20 * 60_000);
const reply = (callId, answer = 'yes') => {
  const questionItemId = JSON.stringify(['request_user_input_async', callId, 0]);
  const text = '<send_user_message_question_reply>\n' + JSON.stringify([{ questionItemId, answer }]) +
    '\n</send_user_message_question_reply>';
  return { type: 'response_item', payload: { role: 'user', content: [{ text }] } };
};

// All histories are synthetic and live only in a per-test temporary directory.
async function history(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-io-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'test.jsonl');
  const thread = { path, status: { type: 'notLoaded' } };
  return {
    path,
    read: (latest = turn) => taskStatus(thread, latest),
    write: (...lines) => writeFile(path, lines.map(line =>
      typeof line === 'string' ? line : JSON.stringify(line)
    ).join('\n')),
  };
}

test('live approval and input flags take precedence over each other and stale history', async () => {
  const active = (...activeFlags) => taskStatus({ status: { type: 'active', activeFlags } }, withQuestion);
  assert.equal(await active('waitingOnApproval', 'waitingOnUserInput'), 'approval');
  assert.equal(await active('waitingOnUserInput'), 'input');
  assert.equal(await active('other'), 'running');
  assert.equal(await active(), 'running');
});

test('system error, empty thread and explicit turn states are preserved', async () => {
  assert.equal(await taskStatus({ status: { type: 'systemError' } }, turn), 'failed');
  assert.equal(await taskStatus({}), 'idle');
  for (const [status, expected] of [['inProgress', 'running'], ['failed', 'failed'], ['interrupted', 'interrupted']]) {
    assert.equal(await taskStatus({}, { ...turn, status }), expected);
  }
});

test('a completed structured question is not proof that Codex is still waiting', async () => {
  const completed = { ...withQuestion, status: 'completed', completedAt: 123 };
  assert.equal(await taskStatus({ status: { type: 'notLoaded' } }, completed), 'completed');
  assert.equal(await taskStatus({ status: { type: 'idle' } }, completed), 'completed');
});

test('only a plain final question is marked as possibly needing a reply', async () => {
  const completed = text => taskStatus({}, { status: 'completed', items: [{ type: 'agentMessage', text }] });
  assert.equal(await completed('还继续吗？'), 'question');
  assert.equal(await completed('**Continue?**'), 'question');
  assert.equal(await completed('已完成。'), 'completed');
});

test('missing, corrupt or unrelated local records give unknown', async t => {
  const h = await history(t);
  assert.equal(await h.read(), 'unknown');
  await h.write('{"type":"event_msg","payload":{"turn_id":"turn",', event('token_count'));
  assert.equal(await h.read(), 'unknown');
  await h.write({ ...start, payload: { ...start.payload, turn_id: 'turn-2' } });
  assert.equal(await h.read(), 'unknown');
  await h.write(start, '{"type":"event_msg","payload":{"turn_id":"turn",');
  assert.equal(await h.read(), 'running');
});

test('stale logs and stale turn events in a recently touched log do not imply activity', async t => {
  const h = await history(t);
  await h.write(start, ask);
  await utimes(h.path, old, old);
  assert.equal(await h.read(withQuestion), 'unknown');
  await h.write({ ...start, timestamp: old.toISOString() }, event('token_count'));
  assert.equal(await h.read(), 'unknown');
});

test('terminal markers override intermediate questions and late bookkeeping', async t => {
  const h = await history(t);
  for (const [type, expected] of [['turn_aborted', 'interrupted'], ['task_complete', 'completed']]) {
    await h.write(start, ask, event(type), progress);
    await utimes(h.path, old, old);
    assert.equal(await h.read(withQuestion), expected);
  }
});

test('only an unanswered question from this running turn indicates waiting', async t => {
  const h = await history(t);
  await h.write(start, ask, progress);
  assert.equal(await h.read(withQuestion), 'input');
  await h.write(start, ask, reply(question.id), progress);
  assert.equal(await h.read(withQuestion), 'running');
  await h.write(start, reply(question.id), ask);
  assert.equal(await h.read(withQuestion), 'input');
});

test('similar IDs and answer content cannot satisfy this question', async t => {
  const h = await history(t);
  await h.write(start, ask, reply('call_420'), reply('call_11', question.id), progress);
  assert.equal(await h.read(withQuestion), 'input');
});

import { turnTime } from './task-status.mjs';
test('本轮计时兼容秒和毫秒，不使用会话创建时间或旧轮完成时间',()=>{
  const now=new Date(2026,11,28,11,33,18).getTime();
  for (const start of [now-59000,(now-59000)/1000]) {
    assert.deepEqual(turnTime('running',{startedAt:start},{},now),{elapsedMs:59000});
  }
  assert.deepEqual(turnTime('completed',{completedAt:(now-12000)/1000},{},now),{finishedAt:'11:33:06'});
  assert.deepEqual(turnTime('completed',{completedAt:now-86400000},{},now),{finishedAt:'12/27 11:33'});
  for (const invalid of [{createdAt:now-100}, {startedAt:now+5000}, {startedAt:now-5000,completedAt:now}, {startedAt:NaN}]) {
    assert.equal(turnTime('running',invalid,{},now),undefined);
  }
  assert.equal(turnTime('completed',{startedAt:now-8000},{},now),undefined);
  assert.equal(turnTime('input',{startedAt:now-9000},{},now),undefined);
});
test('桌面恢复状态只读本轮生命周期时间',async t=>{
  const h=await history(t);
  const stamp=Date.now()-4000;
  const markers={};
  await h.write({...start,timestamp:new Date(stamp).toISOString()});
  const thread={path:h.path,status:{type:'notLoaded'}};
  const running=await taskStatus(thread,turn,markers);
  assert.deepEqual(turnTime(running,turn,markers,stamp+4000),{elapsedMs:4000});
  await h.write({...event('task_complete'),timestamp:new Date(stamp+1000).toISOString()});
  assert.equal(await taskStatus(thread,turn,markers),'completed');
  assert.equal(markers.completedAt,stamp+1000);
});
