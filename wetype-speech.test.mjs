import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import WebSocket from 'ws';
import { createBridgeServer } from './bridge-server.mjs';
import { createSpeechHandler } from './wetype-speech.mjs';

function fixture(overrides = {}) {
  const signals = [], audio = [];
  const transcribe = createSpeechHandler({
    async check(signal) { signals.push(signal); },
    async convert(bytes, signal) {
      assert.equal(signal, signals.at(-1));
      audio.push(Buffer.from(bytes));
      return '  新任务  ';
    },
    ...overrides,
  });
  function client() {
    const socket = new EventEmitter();
    const send = (action, fields) => transcribe({ op: 'speech', action, ...fields }, socket);
    return {
      socket, send,
      start: () => send('start', { sampleRate: 16000 }),
      chunk: (sequence = 0, bytes = Buffer.from([1, 2])) => send('chunk', { sequence, pcm: bytes.toString('base64') }),
      finish: () => send('finish'),
      cancel: () => send('cancel'),
    };
  }
  return { owner: client(), other: client(), signals, audio };
}

test('电脑语音 · 16kHz 分片按序拼接，完成后解除监听并允许下一次录音', async () => {
  const { owner, audio, signals } = fixture();
  await assert.rejects(owner.send('start', { sampleRate: 48000 }), /16000/);
  assert.equal(signals.length, 0);
  assert.deepEqual(await owner.start(), { ok: true });
  const head = Buffer.alloc(12_288, 17), tail = Buffer.from([0, 255]);
  await owner.chunk(0, head);
  await owner.chunk(1, tail);
  assert.deepEqual(await owner.finish(), { text: '新任务' });
  assert.deepEqual(audio, [Buffer.concat([head, tail])]);
  assert.equal(owner.socket.listenerCount('close'), 0);
  await owner.start();
  await assert.rejects(owner.finish(), /没有收到/);
  await owner.start();
  await owner.cancel();
  assert.equal(signals.at(-1).aborted, true);
});

test('电脑语音 · 会话互斥，其他连接不能追加、结束或取消当前用户的录音', async () => {
  const { owner, other, signals, audio } = fixture();
  await owner.start();
  await assert.rejects(other.start(), /正在使用/);
  await assert.rejects(owner.start(), /正在使用/);
  await assert.rejects(other.chunk(), /当前连接/);
  await assert.rejects(other.finish(), /当前连接/);
  await assert.rejects(other.cancel(), /当前连接/);
  await owner.chunk();
  owner.socket.emit('close');
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(audio, []);
  await other.start();
  await other.cancel();
  await other.cancel();
});

test('电脑语音 · 重复、跳号、超长、奇数字节和损坏分片均丢弃整段录音', async () => {
  const { owner, signals, audio } = fixture();
  for (const bad of [
    () => owner.chunk(0), () => owner.chunk(2),
    () => owner.chunk(1, Buffer.alloc(12_290)), () => owner.chunk(1, Buffer.alloc(3)),
    () => owner.send('chunk', { sequence: 1, pcm: '!!!' }),
    () => owner.send('chunk', { sequence: 1, pcm: '' }),
  ]) {
    await owner.start();
    await owner.chunk(0);
    await assert.rejects(bad(), /分片/);
    assert.equal(signals.at(-1).aborted, true);
    assert.equal(owner.socket.listenerCount('close'), 0);
    await assert.rejects(owner.finish(), /当前连接/);
  }
  assert.deepEqual(audio, []);
});

test('电脑语音 · 最多 20 秒加两帧，超限拒绝而不截断', async () => {
  const { owner, audio } = fixture();
  const full = async () => {
    await owner.start();
    for (let i = 0; i < 80; i++) await owner.chunk(i, Buffer.alloc(8000));
    await owner.chunk(80, Buffer.alloc(1280));
  };
  await full();
  await owner.finish();
  assert.equal(audio[0].length, 641280);
  await full();
  await assert.rejects(owner.chunk(81), /20 秒/);
  assert.equal(audio.length, 1);
});

test('电脑语音 · 检查尚未返回时断线，旧结果不会抢占新连接', async () => {
  const checked = Promise.withResolvers();
  let firstSignal;
  const { owner, other } = fixture({
    check(signal) {
      if (firstSignal) return;
      firstSignal = signal;
      return checked.promise;
    },
  });
  const pending = owner.start();
  await assert.rejects(other.start(), /正在使用/);
  await assert.rejects(owner.chunk(), /处理中/);
  owner.socket.emit('close');
  await assert.rejects(pending, /断开/);
  assert.equal(firstSignal.aborted, true);
  await other.start();
  checked.resolve();
  await other.chunk();
  await other.cancel();
});

test('电脑语音 · 转写中不接收额外分片或重复结束，取消和断线中止转写', async () => {
  for (const reason of ['cancel', 'close']) {
    const delayed = Promise.withResolvers();
    const { owner, other, signals } = fixture({ convert: () => delayed.promise });
    await owner.start();
    await owner.chunk();
    const pending = owner.finish();
    await assert.rejects(other.start(), /正在使用/);
    await assert.rejects(owner.chunk(1), /处理中/);
    await assert.rejects(owner.finish(), /处理中/);
    if (reason === 'cancel') await owner.cancel();
    else owner.socket.emit('close');
    await assert.rejects(pending, /取消|断开/);
    assert.equal(signals[0].aborted, true);
    assert.equal(owner.socket.listenerCount('close'), 0);
    await other.start();
    delayed.resolve('迟到的识别结果');
    await other.chunk();
    await other.cancel();
  }
});

test('电脑语音 · 检查、录音传输和转写超时都释放占用，转写上限 36 秒', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checkSignal;
  const never = new Promise(() => {});
  const blocked = fixture({ check(signal) { checkSignal = signal; return never; } });
  const checking = blocked.owner.start();
  t.mock.timers.tick(10_000);
  await assert.rejects(checking, /检查超时/);
  assert.equal(checkSignal.aborted, true);
  assert.equal(blocked.owner.socket.listenerCount('close'), 0);
  const { owner, signals } = fixture({ convert: () => never });
  await owner.start();
  t.mock.timers.tick(35_000);
  assert.equal(signals[0].aborted, true);
  await owner.start();
  await owner.chunk();
  const converting = owner.finish();
  t.mock.timers.tick(35_999);
  assert.equal(signals[1].aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(converting, /识别超时/);
  assert.equal(signals[1].aborted, true);
  assert.equal(owner.socket.listenerCount('close'), 0);
  await owner.start();
  await owner.cancel();
});

test('电脑语音 · 后端检查和识别报错或返回空白时允许重试', async () => {
  let checks = 0, attempts = 0;
  const { owner } = fixture({
    check() { if (++checks === 1) throw new Error('未准备好'); },
    convert() { if (++attempts === 1) throw new Error('转写失败'); return '  '; },
  });
  await assert.rejects(owner.start(), /未准备好/);
  for (const expected of [/转写失败/, /没听清/]) {
    await owner.start();
    await owner.chunk();
    await assert.rejects(owner.finish(), expected);
    assert.equal(owner.socket.listenerCount('close'), 0);
  }
});

test('电脑语音 · WSS 仅在配对后接收模拟音频，完成会话后再次录音并断线中止', { timeout: 7000 }, async t => {
  const signals = [];
  const samples = Buffer.alloc(7680, 42);
  const transcribe = createSpeechHandler({
    check(signal) { signals.push(signal); },
    convert(bytes) { assert.deepEqual(bytes, samples); return '转写预览'; },
  });
  const server = await createBridgeServer({}, { transcribe });
  t.after(() => server.close());
  const open = async () => {
    const ws = new WebSocket(server.url, { ca: server.certificate });
    await once(ws, 'open');
    return ws;
  };
  const visitor = await open();
  const rejected = once(visitor, 'close');
  visitor.send(JSON.stringify({ op: 'speech', action: 'start', sampleRate: 16000 }));
  assert.equal((await rejected)[0], 1008);
  assert.equal(signals.length, 0);
  const socket = await open();
  let id = 0;
  async function request(data) {
    const message = once(socket, 'message');
    socket.send(JSON.stringify({ ...data, id: ++id }));
    const reply = JSON.parse((await message)[0]);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  assert.equal((await request({ op: 'pair', token: server.token })).desktopSpeech, true);
  const start = { op: 'speech', action: 'start', sampleRate: 16000 };
  await request(start);
  await request({ op: 'speech', action: 'chunk', sequence: 0, pcm: samples.toString('base64') });
  assert.deepEqual(await request({ op: 'speech', action: 'finish' }), { text: '转写预览' });
  await request(start);
  const aborted = once(signals[1], 'abort');
  socket.close();
  await aborted;
  assert.equal(signals[1].aborted, true);
});
