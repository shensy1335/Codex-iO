import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { createInputRequests, unsupportedRequest } from './request-input.mjs';
import { questionReplies } from './question-replies.mjs';
import { createOperationStore } from './operation-store.mjs';

// bridge.mjs launches the CLI at module scope. Evaluate just the transport
// class with a fake child process; never import or start the real service.
const source = await readFile(new URL('./bridge.mjs', import.meta.url), 'utf8');
const transport = source.slice(source.indexOf('class CodexConnection {'), source.indexOf('const executable = findCodex()'));
const local = ['app-server', '--listen', 'stdio://'];
const threadId = 'thread-1', turnId = 'turn-1', itemId = 'item-1';
function native(id = 0) {
  return { id, method: 'item/tool/requestUserInput', params: {
    threadId, turnId, itemId, isBlocking: true, autoResolutionMs: null,
    questions: [
      { id: 'theme', question: '选择主题', header: '颜色', isSecret: false, isOther: true, options: [
        { label: '日间', description: '浅色' }, { label: ' 夜间 ', description: '深色' },
      ] },
      { id: 'time', question: '何时切换', header: '', isSecret: false, isOther: false, options: [
        { label: '马上', description: '' }, { label: '明天', description: '' },
      ] },
    ],
  } };
}
function fixture(t, args = local) {
  const child = new EventEmitter(), lines = new EventEmitter(), writes = [], events = [];
  child.stdin = new EventEmitter();
  child.stdin.end = child.kill = () => {};
  child.stdin.write = (data, done) => {
    writes.push(JSON.parse(data));
    if (done) queueMicrotask(done);
    return true;
  };
  const Connection = runInNewContext('(' + transport.trim() + ')', {
    spawn: () => child, createInterface: () => lines, setTimeout, clearTimeout,
    createInputRequests, unsupportedRequest,
  });
  const connection = new Connection('mock', args);
  connection.onEvent = event => events.push(event);
  t.after(() => connection.close());
  return {
    child, connection, writes, events,
    receive: message => lines.emit('line', JSON.stringify(message)),
    prompt: (thread = threadId, turn = turnId) => connection.inputPrompt(thread, turn),
    answer: (id, choices = [1, 0]) => connection.answerInput(threadId, turnId, id, choices),
  };
}

test('native input presents descriptions but writes only the original labels on the original numeric RPC id', async t => {
  const { receive, prompt, writes, answer } = fixture(t);
  receive(native());
  const menu = prompt();
  assert.match(menu.id, /^native-[\da-f-]{36}$/);
  assert.deepEqual(menu, { id: menu.id, turnId, questions: [
    { title: '颜色 · 选择主题', options: ['日间 · 浅色', '夜间 · 深色'] },
    { title: '何时切换', options: ['马上', '明天'] },
  ] });
  menu.questions[0].options[1] = '伪造答案';
  receive(native());
  assert.equal(prompt().id, menu.id);
  assert.equal(prompt().questions[0].options[1], '夜间 · 深色');
  assert.deepEqual(writes, []);
  assert.deepEqual(await Promise.all([answer(menu.id), answer(menu.id)]), [true, false]);
  assert.equal(prompt(), undefined);
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 0, result: { answers: {
    theme: { answers: [' 夜间 '] }, time: { answers: ['马上'] },
  } } }]);
});

test('native input accepts legacy missing isBlocking, preserves string RPC id and cannot replay a stale menu', async t => {
  const { receive, prompt, answer, writes } = fixture(t);
  const request = native('0');
  delete request.params.isBlocking;
  receive(request);
  const first = prompt().id;
  assert.equal(await answer(first), true);
  assert.equal(writes[0].id, '0');
  receive({ ...request, params: { ...request.params, itemId: 'next-item' } });
  assert.notEqual(prompt().id, first);
  assert.equal(await answer(first), false);
  assert.equal(writes.length, 1);
});

test('questionReplies checks the live turn, connection and approval flags, then deduplicates a native answer without steer', async t => {
  const { connection, receive, writes } = fixture(t);
  const flags = ['waitingOnUserInput'];
  const state = { thread: { id: threadId, status: { type: 'active', activeFlags: flags } },
    task: 'input', turns: [{ id: turnId, status: 'inProgress', items: [] }] };
  const replies = questionReplies({
    writerFor: () => connection, store: createOperationStore(), inspect: async () => state,
    serialize: (_, run) => run(),
  });
  receive(native('original-rpc'));
  const menu = await replies.prompt(threadId, state, connection);
  const response = { threadId, questionId: menu.id, expectedTurnId: turnId, choices: [0, 1], route: 'direct' };
  const submit = (connected = true) => replies.answer(response, () => connected, menu);
  flags.push('waitingOnApproval');
  assert.equal(await replies.prompt(threadId, state, connection), undefined);
  await assert.rejects(submit());
  flags.pop();
  await assert.rejects(submit(false));
  state.turns[0].id = 'later-turn';
  await assert.rejects(submit());
  state.turns[0].id = turnId;
  assert.deepEqual(writes, []);
  const result = await submit();
  assert.deepEqual(result, { answered: true, questionId: menu.id, queued: false });
  assert.deepEqual(await submit(), result);
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 'original-rpc', result: { answers: {
    theme: { answers: ['日间'] }, time: { answers: ['明天'] },
  } } }]);
});

test('native input requires matching thread, turn, menu and every exact zero-based index before replying', async t => {
  const { receive, prompt, answer, writes, connection } = fixture(t);
  receive(native());
  const { id } = prompt();
  assert.equal(prompt('other'), undefined);
  assert.equal(prompt(threadId, 'other'), undefined);
  assert.equal(await connection.answerInput('other', turnId, id, [0, 1]), false);
  assert.equal(await connection.answerInput(threadId, 'other', id, [0, 1]), false);
  assert.equal(await answer('different'), false);
  for (const invalid of [null, '0,0', [], [0], [0, 1, 2], [0, '1'], [0, -1], [0, 0.1], [2, 0], [0, 2], [0, ,], [0, null]]) {
    assert.equal(await answer(id, invalid), false);
  }
  assert.equal(prompt().id, id);
  assert.deepEqual(writes, []);
});

test('native input retains original rejection for approvals, secrets, nonblocking and malformed or oversize questions', t => {
  const { receive, prompt, writes } = fixture(t);
  function rejected(msg) {
    receive(msg);
    assert.equal(prompt(), undefined);
    assert.deepEqual(writes.splice(0), [{ jsonrpc: '2.0', id: msg.id,
      error: { code: -32601, message: '该请求需在 Codex 客户端处理' } }]);
  }
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
    'item/permissions/requestApproval', 'mcpServer/elicitation/request', 'item/tool/call', 'account/chatgptAuthTokens/refresh',
    'attestation/generate', 'applyPatchApproval', 'execCommandApproval', 'request_user_input_async']) {
    rejected({ ...native(), method });
  }
  for (const change of [
    p => { p.isBlocking = false; }, p => { p.isBlocking = 'true'; }, p => { p.questions = []; },
    p => { p.questions[1].isSecret = true; }, p => { delete p.questions[1].isSecret; },
    p => { p.questions[1].options = null; }, p => { p.questions[0].options = []; },
    p => { p.questions[1].id = 'theme'; }, p => { p.questions[1].options[1].label = ' 马上 '; },
    p => { p.questions[0].options[1].label = ' '; }, p => { p.questions[0].question = '\u202e伪装'; },
    p => { p.questions[1].question = '大'.repeat(1025); },
    p => { p.questions[0].options[1].description = '大'.repeat(1024); },
    p => { p.questions = Array.from({ length: 13 }, (_, i) => ({ ...p.questions[0], id: String(i) })); },
    p => { p.questions[0].options = Array.from({ length: 25 }, (_, i) => ({ label: String(i) })); },
    p => { p.questions[0].options = Array.from({ length: 8 }, (_, i) => ({ label: '题'.repeat(850) + i })); },
  ]) {
    const msg = native();
    change(msg.params);
    rejected(msg);
  }
});

test('native input stays off for shared proxy sockets', async t => {
  const { receive, prompt, answer, writes } = fixture(t, ['app-server', 'proxy', '--sock', 'mock']);
  receive(native());
  assert.equal(prompt(), undefined);
  assert.equal(await answer('0'), false);
  assert.equal(writes[0].error.code, -32601);
});

test('native input never consumes an outgoing RPC response or answers an ambiguously reused server id', async t => {
  const { receive, connection, prompt, writes, answer } = fixture(t);
  const outgoing = connection.call('thread/read', { threadId });
  const request = native(writes[0].id);
  receive(request);
  const first = prompt().id;
  receive({ id: request.id, result: { thread: { id: threadId } } });
  assert.equal((await outgoing).thread.id, threadId);
  assert.equal(prompt().id, first);
  request.params.questions[0].options[0].label = '换了选项';
  receive(request);
  assert.equal(await answer(first), false);
  assert.equal(prompt(), undefined);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].error.code, -32601);
});

test('native input consumes only matching resolution ids, and forwards notifications unchanged', async t => {
  const { receive, prompt, writes, events, answer } = fixture(t);
  receive(native());
  receive(native('0'));
  const first = prompt().id;
  const resolve = (thread, requestId) => receive({ method:'serverRequest/resolved', params:{threadId:thread, requestId} });
  resolve('elsewhere', 0);
  resolve(threadId, 1);
  assert.equal(prompt().id, first);
  resolve(threadId, 0);
  assert.notEqual(prompt().id, first);
  assert.equal(await answer(first), false);
  resolve(threadId, '0');
  assert.equal(prompt(), undefined);
  assert.equal(events.length, 4);
  assert.equal(events[3].params.requestId, '0');
  assert.deepEqual(writes, []);
});

test('native input removes pending prompts on completion, later turns, thread teardown, closure and child failure', async t => {
  for (const [method, extra] of [
    ['turn/completed', { turn: {id:turnId} }], ['turn/started', {turn: {id:'next'}}],
    ['item/completed', {turnId, item:{id:itemId}}], ['thread/status/changed', {status:{type:'idle'}}],
    ['thread/closed', {}], ['thread/archived', {}], ['close'], ['fail'],
  ]) {
    const { receive, prompt, writes, answer, connection, child } = fixture(t);
    receive(native());
    const { id } = prompt();
    receive({ method: 'turn/completed', params:{threadId, turn:{id:'other'}} });
    receive({ method: 'turn/started', params:{threadId, turn:{id:turnId}} });
    assert.equal(prompt().id, id);
    if (method === 'close') connection.close();
    else if (method === 'fail') child.emit('close');
    else receive({ method, params:{threadId, ...extra} });
    assert.equal(prompt(), undefined, method);
    assert.equal(await answer(id), false, method);
    assert.deepEqual(writes, []);
  }
});

test('native input expiry only rejects, and a resolved timer cannot touch a recycled id', async t => {
  t.mock.timers.enable({ apis:['Date', 'setTimeout'], now: 10_000 });
  const { receive, prompt, answer, writes } = fixture(t);
  const soon = native();
  soon.params.autoResolutionMs = 200;
  receive(soon);
  const first = prompt().id;
  t.mock.timers.tick(200);
  assert.equal(prompt(), undefined);
  assert.equal(await answer(first), false);
  receive(soon);
  receive({ method:'serverRequest/resolved', params:{threadId, requestId:0} });
  receive(native());
  const last = prompt().id;
  t.mock.timers.tick(201);
  assert.equal(prompt().id, last);
  // Simulate wake after an overdue timer, before its callback has run.
  t.mock.timers.setTime(Date.now() + 600_001);
  assert.equal(await answer(last), false);
  assert.equal(prompt(), undefined);
  assert.deepEqual(writes.map(w => w.error.code), [-32601, -32601]);
});

test('native input waits for the write callback and fails closed on pipe errors or timeouts', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  for (const mode of ['ok', 'error', 'throw', 'close', 'timeout']) {
    const { child, receive, prompt, answer, connection } = fixture(t);
    let callback, attempts = 0;
    child.stdin.write = (_, done) => {
      attempts++;
      if (mode === 'throw') throw new Error('pipe');
      callback = done;
      return false;
    };
    receive(native());
    const { id } = prompt();
    const result = answer(id);
    assert.equal(prompt(), undefined);
    assert.equal(await answer(id), false);
    if (mode === 'ok') callback();
    if (mode === 'error') callback(new Error('pipe'));
    if (mode === 'close') connection.close();
    if (mode === 'timeout') t.mock.timers.tick(20_001);
    if (mode === 'ok') assert.equal(await result, true);
    else await assert.rejects(result, { uncertain: true });
    callback?.();
    assert.equal(await answer(id), false);
    assert.equal(attempts, 1);
  }
});
