import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Run just this SDK adapter. No microphone access, recording files or network.
const source = await readFile(new URL('./src/GlassesMic.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const drain = () => new Promise(resolve => setImmediate(resolve));
const glasses = {
  sourceId: 'g', channelId: 'mono', kind: 'glasses', provenance: 'real',
  sampleRate: 16000, channels: 1, format: 'pcm_s16le',
};
const phone = { ...glasses, sourceId: 'p', kind: 'phone' };

function setup() {
  const calls = [], errors = [], starts = [], listeners = new Map();
  const options = { sources: [phone, glasses], binaryFrames: true };
  const subscribe = event => callback => {
    listeners.set(event, callback);
    return () => listeners.delete(event);
  };
  let stops = 0;
  const capture = {
    capabilities: async () => ({ available: true, ...options }),
    onError: subscribe('error'), onSourceChanged: subscribe('change'),
    onBinaryData: subscribe('binary'), onData: subscribe('json'),
    async startStream(request) {
      starts.push(request);
      assert.ok(listeners.has(request.delivery), '须先订阅再启动麦克风');
      await options.open?.();
      return { streaming: true, epoch: 7, active: options.active ?? request.sources };
    },
    async stopStream() {
      stops++;
      await options.stop?.();
      return { streaming: false };
    },
  };
  const exports = {};
  runInNewContext(outputText, {
    exports, require(name) {
      assert.equal(name, 'rapp');
      return { Buffer, audioCapture: capture };
    },
  });
  const instance = () => new exports.GlassesMic(async payload => {
    assert.equal(payload.op, 'speech');
    calls.push(payload);
    await options.respond?.(payload);
    return payload.action === 'finish' ? { text: '  检查任务  ' } : { ok: true, continuous:true };
  }, message => errors.push(message),()=>{});
  return {
    options, listeners, calls, errors, starts, instance, mic: instance(), capture, check: exports.checkGlassesMic,
    actions: () => calls.map(c => c.action),
    stops: () => stops,
    emit(bytes, fields = {}) {
      const mode = options.binaryFrames ? 'binary' : 'json';
      listeners.get(mode)({ ...glasses, epoch: 7, bytes: options.binaryFrames ? bytes : Array.from(bytes), ...fields });
    },
  };
}

test('仅选用真实眼镜的可转换 PCM16，缺失时不发起录音', async () => {
  for (const fields of [{ kind: 'phone' }, { provenance: 'simulator' }, { channels: 0 }, { channels: 5 },
    { sampleRate: 0 }, { sampleRate: 96001 }, { format: 'opus' }, { format: 'pcm_s16be' }, { format: 'pcm_f32le' }]) {
    const f = setup();
    f.options.sources = [phone, { ...glasses, ...fields }];
    await assert.rejects(f.mic.start(), /眼镜/);
    assert.equal(f.starts.length, 0);
    assert.deepEqual(f.actions(), []);
  }
});

for (const binaryFrames of [true, false]) {
  test('眼镜 PCM · ' + (binaryFrames ? '二进制' : 'JSON') + ' 分包和末帧拼接后原样还原', async () => {
    const f = setup();
    f.options.binaryFrames = binaryFrames;
    await f.mic.start();
    assert.equal(f.calls[0].sampleRate, 16000);
    const [start] = f.starts;
    assert.equal(start.delivery, binaryFrames ? 'binary' : 'json');
    assert.equal(start.mode, 'independent');
    assert.equal(start.onSourceLoss, 'stopAll');
    assert.equal(start.sources.length, 1);
    assert.equal(start.sources[0], glasses);
    const pcm = Buffer.alloc(25126);
    for (let i = 0; i < pcm.length; i++) pcm[i] = i % 251;
    f.emit(pcm.subarray(0, 640));
    f.emit(pcm.subarray(640, 24576));
    f.options.stop = () => f.emit(pcm.subarray(24576)); // SDK stopStream still drains accepted frames
    assert.equal(await f.mic.finish(), '检查任务');
    await drain();
    const chunks = f.calls.filter(c => c.action === 'chunk');
    assert.ok(chunks.length >= 3);
    const recovered = chunks.map((chunk, index) => {
      assert.equal(chunk.sequence, index);
      assert.ok(chunk.pcm.length < 12288);
      return Buffer.from(chunk.pcm, 'base64');
    });
    assert.deepEqual(Buffer.concat(recovered), pcm);
    assert.deepEqual(f.actions(), ['start', ...chunks.map(() => 'chunk'), 'finish']);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.stops(), 1);
    assert.deepEqual(f.errors, []);
  });
}

test('每包等待上一包应答，取消会丢弃未发送分包和迟到事件', async () => {
  const f = setup();
  let release;
  f.options.respond = p => p.action === 'chunk' ? new Promise(resolve => { release = resolve; }) : undefined;
  await f.mic.start();
  const stale = f.listeners.get('binary');
  f.emit(Buffer.alloc(32000));
  await drain();
  assert.deepEqual(f.actions(), ['start', 'chunk']);
  f.mic.cancel();
  f.mic.cancel();
  await drain();
  assert.equal(f.listeners.size, 0);
  assert.equal(f.stops(), 1);
  stale({ ...glasses, epoch: 7, bytes: Buffer.alloc(32000) });
  release();
  await drain();
  assert.deepEqual(f.actions(), ['start', 'chunk', 'cancel']);
  await assert.rejects(f.mic.finish());
  assert.deepEqual(f.errors, []);
});

test('启动中取消先释放旧流，第二次录音不会被旧取消回执影响', async () => {
  const f = setup();
  let open;
  f.options.open = () => new Promise(resolve => { open = resolve; });
  const pending = f.mic.start();
  await drain();
  f.mic.cancel();
  f.options.open = undefined;
  const next = f.instance();
  const nextStart = next.start();
  open();
  await assert.rejects(pending, /取消/);
  await nextStart;
  assert.deepEqual(f.actions(), ['start', 'cancel', 'start']);
  assert.equal(f.stops(), 1);
  next.cancel();
  await drain();
  assert.equal(f.stops(), 2);
  assert.equal(f.listeners.size, 0);
});

test('拒绝未确认的实际声源和启动时权限失败，不传音频', async () => {
  for (const denied of [true, false]) {
    const f = setup();
    f.options.active = [phone];
    f.options.open = () => {
      if (denied) throw new Error('权限不足');
      f.emit(Buffer.alloc(9000));
    };
    await assert.rejects(f.mic.start(), /权限|不可用/);
    await drain();
    assert.equal(f.listeners.size, 0);
    assert.deepEqual(f.actions(), ['start', 'cancel']);
  }
});

test('异常格式、声源变化、断开及 SDK 错误均终止本次采集且只通知一次', async () => {
  for (const fail of [
    f => f.emit(Buffer.alloc(640), { sourceId: phone.sourceId }),
    f => f.emit(Buffer.alloc(640), { epoch: 99 }),
    f => f.emit(Buffer.alloc(640), { sampleRate: 44100 }),
    f => f.emit(Buffer.alloc(639)),
    f => f.listeners.get('change')({ active: [], stopped: true, lost: ['g'] }),
    f => f.listeners.get('error')({ code: 'SOURCE_LOST' }),
  ]) {
    const f = setup();
    await f.mic.start();
    const stale = f.listeners.get('error');
    fail(f);
    stale({ code: 'SOURCE_LOST' });
    await drain();
    assert.equal(f.errors.length, 1);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.stops(), 1);
    assert.deepEqual(f.actions(), ['start', 'cancel']);
  }
});

test('传输失败取消队列，空录音不请求识别', async () => {
  const f = setup();
  f.options.respond = p => { if (p.action === 'chunk') throw new Error('断线'); };
  await f.mic.start();
  f.emit(Buffer.alloc(32000));
  await drain();
  assert.equal(f.errors.length, 1);
  assert.deepEqual(f.actions(), ['start', 'chunk', 'cancel']);
  await f.mic.start();
  await assert.rejects(f.mic.finish(), /未收到/);
  await drain();
  assert.deepEqual(f.actions().slice(-2), ['start', 'cancel']);
  assert.equal(f.stops(), 2);
  assert.equal(f.listeners.size, 0);
});

test('超过 20 秒仍完整发送，finish 等待最后一包回执', async () => {
  const f = setup();
  let bytes = 0, release;
  f.options.respond = payload => {
    if (payload.action !== 'chunk') return;
    bytes += Buffer.from(payload.pcm, 'base64').length;
    if (bytes === 641280) return new Promise(resolve => { release = resolve; });
  };
  await f.mic.start();
  for (let i = 0; i < 1002; i++) {f.emit(Buffer.alloc(640));if(i%100===0)await drain();}
  const result = f.mic.finish();
  await drain();
  assert.equal(bytes, 641280);
  assert.equal(f.actions().at(-1), 'chunk');
  release();
  assert.equal(await result, '检查任务');
  assert.equal(f.actions().at(-1), 'finish');
});

test('等待电脑识别期间取消，迟到的识别结果不能返回给界面', async () => {
  const f = setup();
  let release;
  f.options.respond = p => p.action === 'finish' ? new Promise(resolve => { release = resolve; }) : undefined;
  await f.mic.start();
  f.emit(Buffer.alloc(640));
  const result = f.mic.finish();
  await drain();
  assert.equal(f.actions().at(-1), 'finish');
  f.mic.cancel();
  await drain();
  assert.equal(f.actions().at(-1), 'cancel');
  release();
  await assert.rejects(result, /取消/);
  await drain();
  assert.deepEqual(f.actions(), ['start', 'chunk', 'finish', 'cancel']);
  assert.equal(f.stops(), 1);
  assert.equal(f.listeners.size, 0);
  assert.deepEqual(f.errors, []);
});

test('检测只读，刷新来源，优先全天智记，拒绝手机与模拟器', async () => {
  const f = setup();
  f.options.sources = [phone];
  assert.match(await f.check(), /未发现.*phone/);
  const voice = { ...glasses, channelId: 'microphone.24h', sampleRate: 48000, channels: 2 };
  f.capture.sources = async () => [phone, glasses, voice];
  assert.match(await f.check(), /48000Hz ×2.*16kHz/);
  assert.deepEqual(f.actions(), []);
  assert.equal(f.starts.length, 0);
  await f.mic.start();
  assert.equal(f.starts[0].sources[0], voice);
  f.mic.cancel();
  await drain();
  f.options.provenance = 'simulator';
  await assert.rejects(f.instance().start(), /模拟器/);
  assert.equal(f.starts.length, 1);
});

test('无设备、格式不支持和暂不可用分别提示', async () => {
  const f = setup();
  f.options.sources = [];
  assert.match(await f.check(), /未发现.*权限/);
  f.options.sources = [{ ...glasses, format: 'opus' }];
  assert.match(await f.check(), /眼镜格式不支持.*opus/);
  f.options.sources = [glasses];
  f.options.available = false;
  assert.match(await f.check(), /未就绪/);
  assert.deepEqual(f.actions(), []);
});

async function convert(sampleRate, channels, hz, frames, chunk, binaryFrames = true) {
  const f = setup();
  const fields = { sampleRate, channels };
  f.options.binaryFrames = binaryFrames;
  f.options.sources = [phone, { ...glasses, ...fields, format: 'PCM_16BIT' }];
  await f.mic.start();
  assert.equal(f.calls[0].sampleRate, 16000);
  assert.equal(f.starts[0].sources[0].sourceId, 'g');
  const data = Buffer.alloc(frames * 2 * channels);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(12000 * Math.sin(2 * Math.PI * hz * i / sampleRate));
    data.writeInt16LE(sample, i * 2 * channels); // other channels silent
  }
  const stride = chunk * 2 * channels;
  for (let i = 0; i < data.length; i += stride) {f.emit(data.subarray(i, i + stride), fields);if(i%(stride*64)===0)await drain();}
  await f.mic.finish();
  await drain();
  const out = Buffer.concat(f.calls.filter(c => c.action === 'chunk').map(c => Buffer.from(c.pcm, 'base64')));
  assert.equal(out.length, 2 * Math.floor(frames * 16000 / sampleRate));
  return out;
}

test('48k 双声道下混，保留 1k 音调并抑制折叠频率', async () => {
  for (const hz of [1000, 12000]) {
    const out = await convert(48000, 2, hz, 24000, 473);
    let energy = 0, crosses = 0;
    for (let i = 128; i < out.length; i += 2) {
      const v = out.readInt16LE(i);
      if (v > 0 && out.readInt16LE(i - 2) <= 0) crosses++;
      energy += v * v;
    }
    const rms = Math.sqrt(energy / (out.length / 2 - 64));
    if (hz === 1000) {
      assert.ok(Math.abs(crosses - 496) < 2);
      assert.ok(rms > 4150 && rms < 4300, String(rms));
    } else assert.ok(rms < 10, String(rms));
  }
});

test('44.1k 非整比和 8k 上采样跨帧连续，JSON 与二进制结果相同', async () => {
  for (const [hz, channels] of [[44100, 2], [8000, 1], [24000, 1], [96000, 4], [16000, 2]]) {
    const a = await convert(hz, channels, 821, 13173, 13173);
    const b = await convert(hz, channels, 821, 13173, 113, false);
    assert.deepEqual(a, b);
    assert.ok(a.some(v => v !== 0));
  }
});

test('连续重采样 21 秒不截断', async () => {
  await convert(48000, 2, 730, 48000 * 21, 960);
});

test('转换中途换格式、断开或收到原始包立即停止，不回退手机', async () => {
  for (const action of ['format', 'unaligned', 'packet', 'lost', 'phone']) {
    const f = setup();
    const s = { ...glasses, sampleRate: 48000, channels: 2 };
    f.options.sources = [s, phone];
    await f.mic.start();
    f.emit(Buffer.alloc(1920), s);
    if (action === 'format') f.listeners.get('change')({ active: [glasses] });
    if (action === 'unaligned') f.emit(Buffer.alloc(6), s);
    if (action === 'packet') f.emit(Buffer.alloc(1920), { ...s, packet: {} });
    if (action === 'lost') f.listeners.get('change')({ active: [], lost: [s] });
    if (action === 'phone') f.emit(Buffer.alloc(1920), { ...s, sourceId: 'p' });
    await drain();
    assert.deepEqual(f.actions(), ['start', 'cancel']);
    assert.equal(f.stops(), 1);
    assert.equal(f.errors.length, 1);
  }
});
