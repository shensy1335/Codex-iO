import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createBridgeServer } from './bridge-server.mjs';
import { createSpeechHandler } from './wetype-speech.mjs';

// Exercise the SDK-compiled entry, never a separate implementation of the scenes.
// The host has no real device or microphone. Only integration cases use loopback WSS.
const source = await readFile(new URL(process.env.MAC_RELEASE ? './build/mac/build/intermediate/main.js' : './build/intermediate/main.js', import.meta.url), 'utf8');
const endpoint = 'wss://10.1.2.99:7446/codex';
const pairing = endpoint + '|' + '1'.repeat(64) + '|' + 'a'.repeat(32);
const flush = () => new Promise(resolve => setImmediate(resolve));
const value = binding => binding?.get?.() ?? binding;

const spoken = (frames=3200) => {
  const b=Buffer.alloc(2*frames);
  for(let i=0;i<frames;i++) b.writeInt16LE(Math.round(5000*Math.sin(2*Math.PI*i/40)),2*i);
  return b;
};

async function host(saved = new Map(), bridge, initial = {}) {
  const phone = [], glasses = [], requests = [], connections = [], keyboard = [];
  const intervals = new Map(), timeouts = new Map(), states = new Set(), errors = new Set();
  const starts = [], finishes = [], cancels = [], authorizations = [];
  const config = {
    ...initial,
    scan: { text: pairing }, paste: pairing, keyboard: 'requested', available: true,
    sources: ['glasses'], transcript: '测试语音', state: 'recording',
    threads: [{ id: 'a', title: '任务甲' }, { id: 'b', title: '任务乙' }],
    task: 'completed', history: id => [{ role: 'Codex', text: 'reply-' + id }],
  };
  let target, scene, socket, session, nextTimer = 0;
  const element = kind => (props, children) => {
    const node = {
      kind, props, styles: {}, events: {},
      style(style) { Object.assign(this.styles, style); return this; },
      onClick(fn) { this.click = fn; return this; },
      onEvent(type, fn) { this.events[type] = fn; return this; },
      onDispose(fn) { this.dispose = fn; return this; },
    };
    target.push(node);
    children?.();
    return node;
  };
  const subscribe = listeners => fn => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const speech = {
    capabilities: async () => ({ available: config.available, sources: config.sources }),
    async start(options) {
      starts.push(options.source);
      session = { sessionId: 'mic-' + starts.length, source: config.actualSource ?? options.source };
      config.beforeStartReturns?.(session);
      return session;
    },
    status: async () => ({ ...session, state: config.state }),
    onState: subscribe(states), onError: subscribe(errors),
    async finish(id) { finishes.push(id); return { text: config.transcript }; },
    async cancel(id) { cancels.push(id); },
  };
  class MockSocket {
    static OPEN = 1;
    readyState = 1;
    constructor(url) { connections.push(url); socket = this; }
    close() { this.readyState = 3; this.onclose({ code: 1000 }); }
    send(payload) {
      const request = JSON.parse(payload);
      requests.push(request);
      const reply = response => this.onmessage({ data: JSON.stringify({ id: request.id, ...response }) });
      if (config.intercept?.(request, reply)) return;
      const result = request.op === 'pair' ? { delivery: 'direct' }
        : request.op === 'list' ? config.threads
        : request.op === 'read' ? { messages: config.history(request.threadId), task: config.task, timing: config.timing }
        : {};
      reply({ result });
    }
  }
  const rapp = {
    Buffer, crypto: initial.crypto ?? webcrypto, tls:initial.tls,
    audioCapture: {
      capabilities: async () => ({ available: true, sources: [
        { kind: 'phone', sourceId: 'p', channelId: 'voice', sampleRate: 16000, channels: 1, format: 'pcm16' },
        { kind: 'glasses', sourceId: 'g', channelId: 'voice', sampleRate: 16000, channels: 1, format: 'pcm16', ...config.glassesFormat },
      ] }),
      onError: () => () => {}, onSourceChanged: () => () => {},
      onData(fn) { config.frame = fn; return () => { config.frame = undefined; }; },
      async startStream(options) {
        config.audioSources = options.sources;
        return { streaming: true, active: options.sources, epoch: 7 };
      },
      async stopStream() { return { streaming: false }; },
    },
    timers: {
      setTimeout(fn) { timeouts.set(++nextTimer, fn); return nextTimer; },
      clearTimeout(id) { timeouts.delete(id); },
      setInterval(fn, ms) { intervals.set(++nextTimer, { fn, ms }); return nextTimer; },
      clearInterval(id) { intervals.delete(id); },
    },
    IMUEvent: class { constructor(a,g) { Object.assign(this,{streamId:7,accelerometer:a,gyroscope:g}); } },
    sensors:{
      deviceMotion: async ({kind})=> {
        assert.equal(kind,'glasses');
        if (config.openError)throw config.openError;
        if (config.noSensor)return null;
        return {watch: async (fn,ms)=>{assert.equal(ms,250);if(config.watchError)throw config.watchError;config.motion=fn;return {cancel(){config.motion=null;}};}};
      },
      imu:{
        capabilities: ({target})=>{assert.equal(target,'glasses');if(config.syncThrow)throw Error('METHOD_NOT_FOUND');return {available:config.raw,source:'physical',
          mountingProfileId:5,coordinateFrames:config.frames??['device'],components:config.components??['accelerometer','gyroscope'],minFrequencyHz:10,maxFrequencyHz:50};},
        start:async o=>{assert.equal(o.target,'glasses');(config.rawStarts??=[]).push(o);
          if(config.rawDenied)throw Error('PERMISSION_DENIED');
          if(config.comboError && o.components.length===2)throw Error('UNSUPPORTED');
          config.streaming=true;return {streamId:7,target:'glasses',source:'physical',stop:async()=>{config.streaming=false;}};},
        onStopped:fn=>{config.stopped=fn;return ()=>{config.stopped=null;};}
      }
    },
    KeyEvent: class { constructor(code, key, repeat) { Object.assign(this, { code, key, repeat }); } },
    storage: { remove:async key=>saved.delete(key), get: async key => saved.get(key) ?? null, set: async (key, keys) => saved.set(key, keys) },
    speechRecognition: speech,
    state(initial) { return { get: () => initial, set: next => { initial = next; } }; },
    appContext: {
      isSceneVisible: () => !config.hidden, onSceneVisibilityChanged: fn => {config.visibility=fn;return ()=>{};},
      runScene(Scene, { on }) {
        if(on==='phone' && initial.glassesOnly)return;
        target = on === 'glasses' ? glasses : phone;
        const instance = new Scene();
        if (on === 'glasses') scene = instance;
        instance.buildContent();
      },
    },
    UIScene: class {}, withUIConfigure: (fn, args, configure) => configure(fn(...args)),
    Color: { argb: argb => ({ argb }) }, Dimension: { percent: n => n },
    textFieldController: () => ({
      focus: async () => { keyboard.push('focus'); },
      showKeyboard: async () => { keyboard.push('show'); return config.keyboard; },
    }),
    scrollController: () => ({ scrollTo() {}, scrollToEnd() {} }),
    scanner: { scan: async () => config.scan }, clipboard: { read: async () => config.paste },
    webSocketTrust: { authorize: async ({ url, certificateSha256 }) => {
      if(bridge)assert.equal(certificateSha256,bridge.fingerprint);
      if(config.onGrant)await config.onGrant(url,certificateSha256);
      authorizations.push(url);
    } },
    WebSocket: bridge ? class extends WebSocket {
      constructor(url) {
        assert.equal(url, endpoint);
        super(bridge.url, { ca: bridge.certificate, handshakeTimeout: 3000 });
      }
    } : MockSocket,
  };
  for (const kind of ['Text', 'Column', 'Row', 'Button', 'Scroll', 'Space', 'TextField']) rapp[kind] = element(kind);
  class SimDate extends Date {
    static now() { return config.clock ?? Date.now(); }
  }
  runInNewContext(source, { Date: SimDate, rapp, crypto: webcrypto, __appRuntimeMeta: { argv: [] } });
  await flush();
  const fields = phone.filter(el => el.kind === 'TextField');
  const texts = nodes => nodes.filter(el => el.kind === 'Text').map(el => value(el.props.str)).join('\n');
  async function press(label) {
    const button = phone.find(el => value(el.props.label) === label);
    assert.ok(button, '缺少手机按钮 ' + label);
    button.click();
    await flush();
  }
  async function turn(code, key, repeat = false) {
    scene.onInputEvent(new rapp.KeyEvent(code, key, repeat));
    await flush();
  }
  return {
    phone, glasses, fields, config, keyboard, starts, finishes, cancels, states, errors, intervals, timeouts,
    connections, authorizations, press, turn, requests,
    imu(a,g){scene.onInputEvent(new rapp.IMUEvent(a,g));},
    drop(){socket.readyState=3;socket.onclose({code:1006});},
    async reopen(){socket.onopen();await flush();},
    hud: () => value(glasses.find(n => n.kind === 'Column' && n.styles.width === 540)?.styles.opacity) === 0 ? '' : texts(glasses),
    async fire(ms) {
      const timers=[...intervals.values()].filter(t=>t.ms===ms);
      assert.equal(timers.length,1,'定时器 '+ms);
      timers[0].fn();
      await flush();
    }, mobile: () => texts(phone),
    sends: () => requests.filter(r => r.op === 'send').map(r => [r.threadId, r.text]),
    async connect() { await press('扫码配对'); socket.onopen(); await flush(); },
    async tick() {
      await this.fire(5000);
    },
    async type(text) {
      const field = fields[1];
      field.props.bind.set(text);
      field.events.textChange?.({ data: { value: { text }, source: 'ime', revision: 1 } });
      await flush();
    },
    async complete() {
      for (const listener of states) listener({ ...session, state: 'completed' });
      await flush();
    },
    left: () => turn(21, 'left'), right: () => turn(22, 'right'), click: () => turn(23, 'enter'),
  };
}

async function paired(saved) {
  const app = await host(saved);
  await app.connect();
  assert.match(app.hud(), /任务甲/);
  return app;
}

test('镜片只有透明文字，手机两个输入框及快捷编辑按钮均请求焦点和键盘', async () => {
  const app = await host();
  for (const el of app.glasses) {
    if (el.kind === 'Space') continue;
    assert.ok(['Text', 'Row', 'Column'].includes(el.kind));
    assert.equal(el.styles.backgroundColor?.argb, 0);
  }
  assert.ok(app.glasses.some(el => el.kind === 'Text'));
  assert.equal(app.fields.length, 2);
  for (const field of app.fields) {
    assert.ok(field.styles.focusable);
    field.click();
    await flush();
  }
  await app.press('输入配对码');
  await app.press('编辑');
  assert.deepEqual(app.keyboard, ['focus', 'show', 'focus', 'show', 'focus', 'show', 'focus', 'show']);
  app.config.keyboard = 'unavailable';
  await app.press('编辑');
  assert.match(app.mobile(), /键盘不可用/);
});

test('取消扫码和工程码不会发起连接，扫描、粘贴、手动配对均走证书授权', async () => {
  const app = await host();
  for (const scan of [null, { text: 'rapp-dev://pair?v=3' }, { text: 'invalid' }]) {
    app.config.scan = scan;
    await app.press('扫码配对');
  }
  assert.deepEqual(app.connections, []);
  assert.deepEqual(app.authorizations, []);
  app.config.scan = { text: pairing };
  for (const label of ['扫码配对', '粘贴配对', '配对']) {
    app.fields[0].props.bind.set(label === '配对' ? pairing : '');
    await app.press(label);
    assert.deepEqual(app.authorizations.splice(0), [endpoint]);
    assert.deepEqual(app.connections.splice(0), [endpoint]);
    await app.press('断开');
  }
});

test('手机与镜片同步任务状态，只看状态时隐藏正文，恢复后可以阅读', async () => {
  const app = await paired();
  await app.press('只看状态');
  for (const [task, label] of Object.entries({
    running: '运行中', approval: '等待审批', input: '等待回答', completed: '已完成',
    failed: '失败', interrupted: '已中断', idle: '空闲', unknown: '状态未知',
  })) {
    app.config.task = task;
    await app.tick();
    assert.ok(app.hud().includes(label) && app.mobile().includes(label), label);
    assert.doesNotMatch(app.hud(), /reply-a/);
  }
  await app.press('显示正文');
  assert.match(app.hud(), /reply-a/);
});

test('左右切换、忽略重复键及边界，延迟的旧任务响应不得覆盖当前任务', async () => {
  const app = await paired();
  await app.turn(22, 'right', true);
  await app.left();
  assert.match(app.hud(), /任务甲/);
  let release;
  app.config.intercept = (r, reply) => {
    if (r.op === 'read' && r.threadId === 'b') { release = reply; return true; }
  };
  await app.right();
  assert.match(app.hud(), /任务乙/);
  await app.left();
  release({ result: { messages: [{ role: 'Codex', text: 'stale' }], task: 'failed' } });
  await flush();
  assert.match(app.hud(), /reply-a/);
  assert.doesNotMatch(app.hud(), /stale|失败|任务乙/);
});

test('校准三个不同按键后能在全新进程复用，校准本身不启动麦克风', async () => {
  const saved = new Map();
  const a = await paired(saved);
  await a.press('校准波轮');
  for (const code of [80, 80, 81, 82]) await a.turn(code);
  assert.equal(a.starts.length, 0);
  const b = process.env.MAC_RELEASE ? await host(saved) : await paired(saved);
  if(process.env.MAC_RELEASE){
    b.config.intercept=(request,reply)=>{
      if(request.op==='pair'){reply({result:{delivery:'queue',desktopSpeech:true}});return true}
      if(request.op==='speech'){reply({result:{ok:true}});return true}
    };
    await b.connect();
  }
  await b.turn(81);
  assert.match(b.hud(), /任务乙/);
  await b.turn(80);
  assert.match(b.hud(), /任务甲/);
  await b.turn(82);
  if(process.env.MAC_RELEASE){
    assert.deepEqual(b.starts,[]);assert.deepEqual([...b.config.audioSources].map(s=>s.kind),['glasses']);
    assert.equal(b.requests.filter(r=>r.op==='speech'&&r.action==='start').length,1);
  } else assert.deepEqual(b.starts, ['glasses']);
});

test('手输草稿锁定原任务，清空后可以切换', async () => {
  const app = await paired();
  await app.type('任务甲草稿');
  await app.right();
  await app.press('下个会话');
  assert.match(app.hud(), /任务甲/);
  await app.press('发送');
  assert.deepEqual(app.sends(), [['a', '任务甲草稿']]);
  await app.type('临时内容');
  await app.press('清空');
  await app.right();
  assert.match(app.hud(), /任务乙/);
});

test('眼镜无识别服务或无眼镜麦克风时不启动，实际声源不符则取消', async () => {
  const app = await paired();
  app.config.available = false;
  await app.click();
  app.config.available = true;
  app.config.sources = ['phone'];
  await app.click();
  assert.deepEqual(app.starts, []);
  assert.match(app.hud(), /眼镜麦克风/);
  app.config.sources = ['phone', 'glasses'];
  app.config.actualSource = 'phone';
  await app.click();
  assert.deepEqual(app.starts, ['glasses']);
  assert.equal(app.cancels.length, 1);
  assert.deepEqual(app.sends(), []);
  await app.right();
  assert.match(app.hud(), /任务乙/);
});

test('手动结束只生成预览，录音和预览期间锁定任务，左转取消', async () => {
  const app = await paired();
  await app.press('只看状态');
  await app.click();
  await app.right();
  assert.match(app.hud(), /任务甲/);
  await app.click();
  assert.equal(app.finishes.length, 1);
  assert.match(app.hud(), /测试语音/);
  app.config.task = 'input';
  await app.tick();
  await app.press('下个会话');
  assert.match(app.hud(), /等待回答/);
  assert.match(app.hud(), /测试语音/);
  await app.left();
  assert.doesNotMatch(app.hud(), /测试语音|reply-a/);
  assert.deepEqual(app.sends(), []);
  await app.right();
  assert.match(app.hud(), /任务乙/);
});

test('自动结束后必须再次单击确认，只发送给选中会话一次', async () => {
  const app = await paired();
  await app.right();
  await app.click();
  await app.complete();
  assert.equal(app.finishes.length, 1);
  assert.match(app.hud(), /测试语音/);
  assert.deepEqual(app.sends(), []);
  await app.click();
  assert.deepEqual(app.sends(), [['b', '测试语音']]);
  assert.equal(value(app.fields[1].props.bind), '');
});

test('手机改过识别草稿后，镜上确认不能把改动直接发出', async () => {
  const app = await paired();
  await app.click();
  await app.click();
  await app.type('手机重新编辑');
  await app.click();
  assert.deepEqual(app.sends(), []);
  assert.equal(value(app.fields[1].props.bind), '手机重新编辑');
});

test('旧直发模式 · 运行、审批和等待回答期间保护草稿，任务完成后再确认提交', async () => {
  const app = await paired();
  await app.click();
  await app.complete();
  for (const task of ['running', 'approval', 'input']) {
    app.config.task = task;
    await app.tick();
    await app.click();
    await app.press('发送');
    assert.deepEqual(app.sends(), [], task);
    assert.equal(value(app.fields[1].props.bind), '测试语音');
  }
  app.config.task = 'completed';
  await app.tick();
  assert.deepEqual(app.sends(), []);
  await app.click();
  assert.deepEqual(app.sends(), [['a', '测试语音']]);
});

test('识别失败早于 start 返回时不残留录音锁，允许切换任务', async () => {
  const app = await paired();
  app.config.state = 'idle';
  app.config.beforeStartReturns = session => {
    for (const listener of app.errors) listener({ ...session, code: 'ASR_NO_SPEECH' });
  };
  await app.click();
  assert.equal(app.starts.length, 1);
  await app.right();
  assert.match(app.hud(), /任务乙/);
  assert.equal(app.states.size + app.errors.size, 0);
  assert.deepEqual(app.sends(), []);
});

test('录音中断线时释放监听、定时器并取消本次录音，迟到的完成事件无效', async () => {
  const app = await paired();
  await app.click();
  const stale = [...app.states];
  assert.ok(stale.length);
  await app.press('断开');
  for (const listener of stale) listener({ sessionId: 'mic-1', state: 'completed' });
  await flush();
  assert.match(app.hud(), /未连接/);
  assert.deepEqual([...app.intervals.values()].map(t=>t.ms),[30000],'断开后只保留镜片休眠');
  app.glasses.find(el=>el.kind==='Column' && el.styles.width===540).dispose();
  assert.equal(app.states.size + app.errors.size + app.intervals.size + app.timeouts.size, 0);
  assert.equal(app.cancels.length, 1);
  assert.deepEqual(app.finishes, []);
  assert.deepEqual(app.sends(), []);
});

test('重连后找到语音草稿原会话并恢复预览，等待确认且不自动重发', async () => {
  const app = await paired();
  await app.click();
  await app.complete();
  await app.press('断开');
  app.config.threads.reverse();
  await app.connect();
  assert.match(app.hud(), /任务甲/);
  assert.match(app.hud(), /测试语音/);
  assert.deepEqual(app.sends(), []);
  await app.click();
  assert.deepEqual(app.sends(), [['a', '测试语音']]);
});

test('读取暂时失败后自动重试，恢复空会话时旧错误和加载提示消失', async () => {
  const app = await paired();
  app.config.intercept = (r, reply) => {
    if (r.op === 'read') { reply({ error: '临时读取故障' }); return true; }
  };
  await app.right();
  assert.match(app.hud(), /失败|临时读取故障/);
  app.config.intercept = undefined;
  app.config.history = () => [];
  await app.tick();
  assert.match(app.hud(), /任务乙/);
  assert.match(app.hud(), /已完成/);
  assert.doesNotMatch(app.hud() + app.mobile(), /临时读取故障|读取消息|同步失败/);
});

test('桌面独占会话时保留语音稿，可主动取消，不创建其他会话', async () => {
  const app = await paired();
  app.config.intercept = (request, reply) => {
    if (request.op === 'send') { reply({ error: '桌面端占用会话' }); return true; }
  };
  await app.click();
  await app.complete();
  await app.click();
  await app.tick();
  assert.match(app.hud(), /桌面端占用/);
  assert.match(app.hud(), /测试语音/);
  assert.deepEqual(app.sends(), [['a', '测试语音']]);
  await app.left();
  await app.right();
  assert.match(app.hud(), /任务乙/);
  assert.equal(app.sends().length, 1);
});

test('提交期间断线及重连，不重发结果未知的消息，原任务历史可核对', async () => {
  const app = await paired();
  app.config.intercept = request => request.op === 'send';
  await app.click();
  await app.complete();
  await app.click();
  await app.click();
  await app.press('发送');
  await app.press('断开');
  assert.equal(app.timeouts.size, 0);
  app.config.threads.reverse();
  await app.connect();
  assert.match(app.hud(), /结果未知/);
  assert.match(app.hud(), /reply-a/);
  await app.press('发送');
  await app.click();
  assert.deepEqual(app.sends(), [['a', '测试语音']]);
  assert.equal(value(app.fields[1].props.bind), '测试语音');
});

test('重连列表缺失草稿的原任务时不可改投，清空后恢复浏览', async () => {
  const app = await paired();
  await app.type('仅发给甲');
  await app.press('断开');
  app.config.threads.shift();
  await app.connect();
  assert.match(app.hud(), /原任务/);
  await app.press('发送');
  await app.click();
  assert.deepEqual(app.sends(), []);
  await app.press('清空');
  assert.match(app.hud(), /任务乙/);
  assert.deepEqual(app.sends(), []);
});

test('提交超时后显示历史，禁止直接重复确认', async () => {
  const app = await paired();
  app.config.intercept = (request, reply) => {
    if (request.op === 'send') { reply({ error: '提交结果未知，请先核对会话历史' }); return true; }
  };
  await app.click();
  await app.complete();
  await app.click();
  assert.match(app.hud(), /结果未知/);
  assert.match(app.hud(), /reply-a/);
  await app.press('发送');
  assert.equal(app.sends().length, 1);
});

test('长语音识别稿可翻页，取消后不发送', async () => {
  const app = await paired();
  app.config.transcript = '甲'.repeat(60) + '第二页';
  await app.click();
  await app.complete();
  assert.match(app.hud(), /1 \/ 2/);
  await app.right();
  assert.match(app.hud(), /第二页/);
  await app.left();
  assert.deepEqual(app.sends(), []);
});

test('全链路模拟 · 编译后双端界面经真实 WSS 切到乙，确认语音并读取乙的回复', { timeout: 12000 }, async t => {
  const submitted = [];
  const desktop = {
    async call(method, params) {
      const id = params.threadId;
      if (method === 'thread/list') return { data: [{ id: 'a', name: '任务甲' }, { id: 'b', name: '任务乙' }] };
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id, status: { type: 'idle' } } };
      if (method === 'thread/turns/list') {
        const text = submitted.some(p => p.threadId === id) ? '已收到乙的消息' : '原始内容-' + id;
        return { data: [{ status: 'completed', items: [{ type: 'agentMessage', text }] }] };
      }
      if (method === 'turn/start') {
        submitted.push(params);
        return { turn: { id: 'turn-b' } };
      }
      throw new Error('未预期调用 ' + method);
    },
  };
  const server = await createBridgeServer(desktop, { delivery: 'direct' });
  t.after(() => server.close());
  const app = await host(new Map(), server);
  async function visible(text) {
    for (let i = 0; i < 150 && !app.hud().includes(text); i++) await delay(10);
    assert.ok(app.hud().includes(text), app.hud());
  }
  app.config.scan = { text: [endpoint, server.fingerprint, server.token].join('|') };
  await app.press('扫码配对');
  await visible('原始内容-a');
  await app.right();
  await visible('原始内容-b');
  await app.click();
  await app.complete();
  await visible('测试语音');
  assert.equal(submitted.length, 0);
  await app.click();
  await visible('已收到乙的消息');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].threadId, 'b');
  assert.equal(submitted[0].input[0].text, '测试语音');
  assert.match(app.mobile(), /已收到乙的消息/);
  await app.press('断开');
  await visible('未连接');
});

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

async function pairedQueue({ pending = false, available = true, createAvailable = true } = {}) {
  const app = await host();
  const { config } = app;
  config.threads[0].projectLabel = '工程甲';
  config.threads[1].projectLabel = '工程乙';
  config.queued = new Set(pending ? ['a'] : []);
  config.clientTurns = new Map();
  config.latest = new Map([['a', 'old-a'], ['b', 'old-b']]);
  config.intercept = (request, reply) => {
    const { op, threadId } = request;
    if (op === 'pair') reply({ result: { delivery: 'queue', createAvailable } });
    else if (op === 'read') reply({ result: {
      messages: config.history(threadId), task: config.task, latestTurnId: config.latest.get(threadId),
      latestClientTurnId: config.clientTurns.get(threadId) ?? null,
      queuePending: config.queued.has(threadId), queueAvailable: available,
    } });
    else if (op === 'send') {
      config.queued.add(threadId);
      reply({ result: { queued: true, queuedSubmissionId: 'q1' } });
    } else if (op === 'create') {
      const projectLabel = config.threads.find(thread => thread.id === threadId)?.projectLabel;
      const thread = { id: 'c', title: '新任务丙', projectLabel };
      config.latest.set(thread.id, 'first-c');
      config.threads.unshift(thread);
      reply({ result: { thread, turnId: 'first-c' } });
    } else return false;
    return true;
  };
  await app.connect();
  return app;
}

function writes(app) {
  return app.requests.filter(r => r.op === 'send' || r.op === 'create');
}

function expectWrite(app, op, threadId, text) {
  const requests = writes(app);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.deepEqual([request.op, request.delivery, request.threadId, request.text], [op, 'queue', threadId, text]);
  assert.match(request.operationId, uuid);
  assert.equal(request.cwd, undefined);
}

async function dictate(app, text) {
  app.config.transcript = text;
  await app.click();
  await app.complete();
}

test('显示 · 两端状态采用 32 px，精简模式保留标题和序号，换序后按会话 ID 定位', async () => {
  const app = await pairedQueue();
  app.config.task = 'approval';
  await app.tick();
  for (const nodes of [app.glasses, app.phone]) {
    const label = nodes.find(node => node.kind === 'Text' && value(node.props.str) === '等待审批');
    assert.ok(label, '缺少独立状态文字');
    assert.equal(value(label.styles.fontSize), 32);
  }
  for (const screen of [app.hud(), app.mobile()]) assert.match(screen, /任务 01 \/ 02/);
  await app.press('只看状态');
  await app.right();
  assert.doesNotMatch(app.hud(), /reply-b/);
  for (const screen of [app.hud(), app.mobile()]) {
    assert.match(screen, /任务乙/);
    assert.match(screen, /任务 02 \/ 02/);
  }
  app.config.threads.reverse();
  await app.press('刷新');
  await app.press('显示正文');
  for (const screen of [app.hud(), app.mobile()]) {
    assert.match(screen, /任务 01 \/ 02/);
    assert.match(screen, /任务乙/);
    assert.match(screen, /reply-b/);
  }
});

test('桌面队列 · 正在运行时允许确认入队，状态与下一条进度同时可见', async () => {
  const app = await pairedQueue();
  app.config.task = 'running';
  await app.tick();
  await dictate(app, '接着检查');
  assert.equal(writes(app).length, 0);
  await app.click();
  expectWrite(app, 'send', 'a', '接着检查');
  await app.tick();
  for (const screen of [app.hud(), app.mobile()]) {
    assert.match(screen, /运行中/);
    assert.match(screen, /排队|队列/);
  }
  await app.type('暂存草稿');
  await app.press('发送');
  assert.equal(value(app.fields[1].props.bind), '暂存草稿');
  assert.equal(writes(app).length, 1);
});

test('桌面队列 · 等待审批和专用回答时拒绝普通稿，普通问句可以续聊', async () => {
  const app = await pairedQueue();
  await dictate(app, '继续检查');
  for (const task of ['approval', 'input']) {
    app.config.task = task;
    await app.tick();
    await app.click();
    await app.press('发送');
    assert.deepEqual(writes(app), []);
    assert.equal(value(app.fields[1].props.bind), '继续检查');
  }
  app.config.task = 'question';
  await app.tick();
  await app.click();
  expectWrite(app, 'send', 'a', '继续检查');
});

test('桌面队列 · 桌面取走消息后旧轮完成不作新回复，切换任务后再确认新轮', async () => {
  const app = await pairedQueue();
  await app.type('跟进甲');
  await app.press('发送');
  expectWrite(app, 'send', 'a', '跟进甲');
  app.config.queued.clear();
  await app.tick();
  assert.doesNotMatch(app.hud(), /已完成/);
  await app.right();
  assert.match(app.hud(), /已完成/);
  await app.left();
  assert.doesNotMatch(app.hud(), /已完成/);
  app.config.latest.set('a', 'next-a');
  app.config.task = 'running';
  await app.tick();
  assert.match(app.hud(), /运行中/);
  app.config.task = 'completed';
  app.config.clientTurns.set('a', writes(app)[0].operationId);
  app.config.history = () => [{ role: '你', text: '跟进甲' }, { role: 'Codex', text: '新一轮回复' }];
  await app.tick();
  assert.match(app.hud(), /已完成/);
  assert.match(app.hud(), /新一轮回复/);
  assert.equal(writes(app).length, 1);
});

test('桌面队列 · 语音确认前提示原会话权限，已排队不能误报完成或重复投递', async () => {
  const app = await pairedQueue();
  await app.right();
  await app.click();
  await app.complete();
  assert.match(app.hud(), /会话.{0,8}权限/);
  assert.match(app.hud(), /测试语音/);
  assert.deepEqual(app.sends(), []);
  await app.click();
  expectWrite(app, 'send', 'b', '测试语音');
  assert.equal(value(app.fields[1].props.bind), '');
  assert.match(app.hud(), /排队|队列/);
  await app.tick();
  for (const screen of [app.hud(), app.mobile()]) {
    assert.match(screen, /排队|队列/);
    assert.doesNotMatch(screen, /已完成|运行中/);
  }
  await app.type('再次发送');
  await app.press('发送');
  assert.equal(app.sends().length, 1);
  assert.equal(value(app.fields[1].props.bind), '再次发送');
});

test('桌面队列 · 已有待取消息时审批和回答优先显示，换任务不会沿用排队状态', async () => {
  const app = await pairedQueue({ pending: true });
  assert.match(app.hud(), /排队|队列/);
  for (const [task, expected] of [['approval', '等待审批'], ['input', '等待回答']]) {
    app.config.task = task;
    await app.tick();
    for (const screen of [app.hud(), app.mobile()]) {
      assert.equal(screen.match(/等待审批|等待回答|排队|队列/)?.[0], expected, screen);
    }
  }
  app.config.task = 'completed';
  await app.right();
  assert.match(app.hud(), /任务乙/);
  assert.match(app.hud(), /已完成/);
  await app.left();
  assert.match(app.hud(), /排队|队列/);
});

test('桌面队列 · 队列不可用仍可查看历史，禁止发送并保留草稿', async () => {
  const app = await pairedQueue({ available: false });
  assert.match(app.hud(), /reply-a/);
  await app.type('应当保留的草稿');
  await app.press('发送');
  await app.tick();
  assert.deepEqual(app.sends(), []);
  assert.equal(value(app.fields[1].props.bind), '应当保留的草稿');
});

test('全链路模拟 · 真实 WSS 投递原会话队列，桌面取走后依次显示运行中和新回复', { timeout: 12000 }, async t => {
  const calls = [], queue = [];
  let phase = 'before', operationId;
  const desktop = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/list') return { data: [{ id: 'a', name: '任务甲' }] };
      if (method === 'thread/read') {
        const status = phase === 'running' ? { type: 'active', activeFlags: [] } : { type: 'idle' };
        return { thread: { id: 'a', status } };
      }
      if (method === 'thread/turns/list') {
        const previous = { id: 'old', status: 'completed', items: [{ type: 'agentMessage', text: '上一轮回复' }] };
        if (phase === 'before') return { data: [previous] };
        const items = [{ type: 'userMessage', id: 'timeline-item', clientId: operationId, content: [{ type: 'text', text: '测试语音' }] }];
        if (phase === 'done') items.push({ type: 'agentMessage', text: '桌面端新回复' });
        return { data: [{ id: 'new', clientTurnId: null, status: phase === 'running' ? 'inProgress' : 'completed', items }, previous] };
      }
      if (method === 'thread/queue/list') return { data: [...queue], nextCursor: null };
      if (method === 'thread/queue/add') {
        operationId = params.clientUserMessageId;
        const queuedSubmission = { id: 'q1', clientUserMessageId: params.clientUserMessageId, input: params.input };
        queue.push(queuedSubmission);
        return { queuedSubmission };
      }
      throw new Error('队列模式不应调用 ' + method);
    },
  };
  const samples = spoken();
  let converted = 0;
  const transcribe = createSpeechHandler({
    async check() {},
    async convert(pcm) {
      assert.deepEqual(pcm, samples);
      converted++;
      return '测试语音';
    },
  });
  const server = await createBridgeServer(desktop, { delivery: 'queue', transcribe });
  t.after(() => server.close());
  const app = await host(new Map(), server);
  async function settled(pattern, timerCount = 0) {
    for (let i = 0; i < 200; i++) {
      if (app.timeouts.size === timerCount && pattern.test(app.hud())) return;
      await delay(10);
    }
    assert.fail('未等到 ' + pattern + '，当前显示 ' + app.hud());
  }
  app.config.scan = { text: [endpoint, server.fingerprint, server.token].join('|') };
  await app.press('扫码配对');
  await settled(/上一轮回复/);
  await app.click();
  await settled(/眼镜录音中/, 1);
  assert.deepEqual([...app.config.audioSources].map(s => s.kind), ['glasses']);
  app.config.frame({ ...app.config.audioSources[0], bytes: [...samples], epoch: 7 });
  await app.click();
  await settled(/秒后发送/);
  assert.match(app.mobile(),/原会话权限/);
  assert.equal(converted, 1);
  assert.deepEqual(app.starts, []);
  assert.equal(queue.length, 0);
  await app.click();
  await settled(/排队|队列/);
  assert.equal(queue.length, 1);
  assert.match(operationId, uuid);
  assert.equal(queue[0].input[0].text, '测试语音');
  await app.tick();
  await settled(/排队|队列/);
  assert.doesNotMatch(app.hud(), /已完成|桌面端新回复/);
  queue.shift();
  phase = 'running';
  await app.tick();
  await settled(/运行中/);
  phase = 'done';
  await app.tick();
  await settled(/桌面端新回复/);
  assert.match(app.hud(), /已完成/);
  assert.match(app.mobile(), /桌面端新回复/);
  assert.deepEqual(calls.filter(c => c.method === 'thread/queue/add').map(c => c.params.threadId), ['a']);
  assert.ok(calls.every(c => ['thread/list', 'thread/read', 'thread/turns/list', 'thread/queue/list', 'thread/queue/add'].includes(c.method)));
  await app.press('断开');
  await settled(/未连接/);
});

test('桌面队列 · 其他客户端的轮次不能作为本次提交的完成回执', async () => {
  const app = await pairedQueue();
  await app.type('确认任务');
  await app.press('发送');
  expectWrite(app, 'send', 'a', '确认任务');
  app.config.queued.clear();
  app.config.latest.set('a', 'other-turn');
  app.config.clientTurns.set('a', webcrypto.randomUUID());
  app.config.history = () => [{ role: '你', text: '确认任务' }, { role: 'Codex', text: '其他客户端的回复' }];
  await app.tick();
  assert.doesNotMatch(app.hud(), /已完成/);
  app.config.latest.set('a', 'our-turn');
  app.config.clientTurns.set('a', writes(app)[0].operationId);
  app.config.history = () => [{ role: '你', text: '确认任务' }, { role: 'Codex', text: '本次提交的回复' }];
  await app.tick();
  assert.match(app.hud(), /已完成/);
  assert.match(app.hud(), /本次提交的回复/);
  assert.equal(writes(app).length, 1);
});

test('投递能力 · 未声明模式的桥接只能浏览，发送时保留文字', async () => {
  const app = await host();
  app.config.intercept = ({ op }, reply) => {
    if (op === 'pair') { reply({ result: {} }); return true; }
  };
  await app.connect();
  assert.match(app.hud(), /reply-a/);
  await app.type('不可静默发送');
  await app.press('发送');
  assert.equal(value(app.fields[1].props.bind), '不可静默发送');
  assert.deepEqual(writes(app), []);
});

test('新建 · 眼镜完整口令仅进入待创建页，再次录入并确认首条消息才创建', async () => {
  const app = await pairedQueue();
  await app.right();
  await dictate(app, '  新建会话。  ');
  assert.match(app.hud(), /新会话|新建/);
  assert.match(app.hud(), /工程乙/);
  assert.deepEqual(writes(app), []);
  await dictate(app, '检查新的项目');
  assert.match(app.hud(), /检查新的项目/);
  assert.match(app.hud(), /工程乙/);
  assert.deepEqual(writes(app), []);
  await app.click();
  expectWrite(app, 'create', 'b', '检查新的项目');
  assert.equal(value(app.fields[1].props.bind), '');
  await app.tick();
  for (const screen of [app.hud(), app.mobile()]) {
    assert.match(screen, /新任务丙/);
    assert.match(screen, /任务 0[1-3] \/ 03/);
    assert.doesNotMatch(screen, /reply-b/);
  }
  assert.equal(app.requests.findLast(r => r.op === 'read').threadId, 'c');
});

test('新建 · 正文提到口令时仍投到当前任务', async () => {
  const app = await pairedQueue();
  const text = '请解释新建会话。';
  await dictate(app, text);
  assert.match(app.hud(), /请解释新建会话/);
  await app.click();
  expectWrite(app, 'send', 'a', text);
});

test('新建 · 进入待创建状态后左转取消，回到原任务且没有空会话', async () => {
  const app = await pairedQueue();
  await app.right();
  await dictate(app, '新建会话');
  assert.match(app.hud(), /工程乙/);
  await app.left();
  await app.tick();
  assert.match(app.hud(), /任务乙/);
  assert.match(app.hud(), /任务 02 \/ 02/);
  assert.deepEqual(writes(app), []);
});

test('新建 · 空识别结果和未确认的首条语音稿均不创建会话', async () => {
  const app = await pairedQueue();
  await app.press('新会话');
  await dictate(app, '   ');
  assert.deepEqual(writes(app), []);
  assert.equal(value(app.fields[1].props.bind), '');
  const preview = await pairedQueue();
  await preview.press('新会话');
  await dictate(preview, '待取消的首条消息');
  assert.match(preview.hud(), /待取消的首条消息/);
  await preview.left();
  assert.equal(value(preview.fields[1].props.bind), '');
  assert.deepEqual(writes(preview), []);
});

test('新建 · 手机入口按来源项目创建，重复点击待回执期间只创建一次', async () => {
  const app = await pairedQueue();
  await app.press('新会话');
  assert.match(app.hud(), /工程甲/);
  await app.press('发送');
  assert.deepEqual(writes(app), []);
  await app.type('首条手机文字');
  const respond = app.config.intercept;
  let release;
  app.config.intercept = (request, reply) => {
    if (request.op !== 'create') return respond(request, reply);
    release = () => respond(request, reply);
    return true;
  };
  await app.press('发送');
  await app.press('发送');
  await app.click();
  expectWrite(app, 'create', 'a', '首条手机文字');
  release();
  await flush();
  assert.match(app.hud(), /新任务丙/);
  assert.equal(value(app.fields[1].props.bind), '');
  await app.type('跟进新任务');
  await app.press('发送');
  assert.deepEqual(app.sends(), [['c', '跟进新任务']]);
  const [create, send] = writes(app);
  assert.match(send.operationId, uuid);
  assert.notEqual(create.operationId, send.operationId);
});

test('新建 · 原任务已有草稿，点击新会话不能把草稿改投', async () => {
  const app = await pairedQueue();
  await app.type('属于甲的草稿');
  await app.press('新会话');
  assert.equal(value(app.fields[1].props.bind), '属于甲的草稿');
  assert.deepEqual(writes(app), []);
  await app.press('发送');
  expectWrite(app, 'send', 'a', '属于甲的草稿');
});

test('新建 · 未开放新建能力时，语音口令不会创建或发送消息', async () => {
  const app = await pairedQueue({ createAvailable: false });
  await dictate(app, '新建会话');
  assert.deepEqual(writes(app), []);
  assert.equal(value(app.fields[1].props.bind), '');
});
test('电脑转写 · 设备未就绪时不改用手机或雷鸟识别', async () => {
  const app = await host();
  app.config.intercept = ({ op }, reply) => {
    if (op !== 'pair') return false;
    reply({ result: { delivery:'queue', desktopSpeech:false, speechIssue:'请检查 CABLE 录音设备' } });
    return true;
  };
  await app.connect();
  await app.click();
  assert.match(app.hud(), /CABLE/);
  assert.match(app.mobile(), /CABLE/);
  assert.deepEqual(app.starts, []);
  assert.equal(app.config.audioSources, undefined);
  assert.equal(writes(app).length, 0);
});

test('桌面队列 · 断线后用原操作号恢复成功回执，不再发一次', async () => {
  const app = await pairedQueue();
  const previous = app.config.intercept;
  app.config.intercept = (r, reply) => {
    if (r.op === 'send') return true;
    if (r.op === 'receipt') {
      assert.equal(r.operationId, writes(app)[0].operationId);
      assert.equal(r.threadId, 'a');
      if (app.requests.filter(x => x.op === 'receipt').length === 1) reply({result:{state:'pending'}});
      else reply({result:{state:'done',result:{queued:true,queuedSubmissionId:'q1'}}});
      return true;
    }
    return previous(r, reply);
  };
  await app.type('不能发两遍');
  await app.press('发送');
  await app.press('断开');
  app.config.queued.add('a');
  await app.connect();
  assert.equal(app.requests.filter(r => r.op === 'receipt').length, 1);
  assert.match(app.hud(), /核对回执/);
  await app.tick();
  assert.equal(app.requests.filter(r => r.op === 'receipt').length, 2);
  assert.equal(writes(app).length, 1);
  assert.equal(value(app.fields[1].props.bind), '');
  assert.match(app.hud(), /排队/);
});

test('桌面核对 · 同文不同标识无法冒充回执，队列非空不可解除，手动核对不会重发', async () => {
  const app = await pairedQueue();
  await app.type('继续');
  await app.press('发送');
  app.config.latest.set('a', 'other');
  app.config.history = () => [{ role: '你', text: '继续' }, { role: 'Codex', text: '另一窗口' }];
  await app.press('待同步 · 已在电脑核对');
  assert.match(app.hud(), /不能解除/);
  app.config.queued.clear();
  await app.tick();
  assert.match(app.hud(), /待同步/);
  await app.press('待同步 · 已在电脑核对');
  assert.match(app.hud(), /已核对/);
  assert.equal(writes(app).length, 1);
});

test('Mac 网络中断后恢复选择，不发送草稿，主动断开取消重连', async () => {
  const app=await paired();
  await app.right();await app.type('仅保留草稿');
  app.drop();assert.equal(app.timeouts.size,1);
  const [id,fn]=[...app.timeouts][0];app.timeouts.delete(id);fn();await flush();
  assert.equal(app.connections.length,2);await app.reopen();
  assert.match(app.hud(),/任务乙/);assert.equal(value(app.fields[1].props.bind),'仅保留草稿');
  assert.equal(app.sends().length,0);
  await app.press('断开');assert.equal(app.timeouts.size,0);
});
if(process.env.MAC_RELEASE)test('Mac 正式开发包不允许宿主识别或手机收音降级',async()=>{
 const app=await paired();await app.click();await app.press('说话');
 assert.equal(app.starts.length,0);assert.equal(app.sends().length,0);assert.match(app.hud(),/本地识别未就绪/);
 const releaseSource=await readFile(new URL('./build/mac/src/CodexScene.ts',import.meta.url),'utf8');
 assert.doesNotMatch(releaseSource,/speechRecognition/);
 // The SDK injects all platform bindings. Verify that this one has no use sites.
 const handle=/([A-Za-z_$][\w$]*)=\w+\.speechRecognition/.exec(source)?.[1];
 // A minifier alias such as os may also occur as a different property (e.os).
 if(handle)assert.equal(source.split(new RegExp('(?<![.\\w$])'+handle.replaceAll('$','\\$')+'(?![\\w$])')).length-1,1);
});

test('Mac 小程序内检测并转换 48k 双声道，仅发送 16k 单声道，语音稿待确认', async () => {
  const app = await host();
  app.config.glassesFormat = { sampleRate: 48000, channels: 2, format: 'pcm_s16le' };
  app.config.intercept = (r, reply) => {
    if (r.op === 'pair') { reply({ result: { delivery: 'queue', desktopSpeech: true } }); return true; }
    if (r.op === 'speech') { reply({ result: r.action === 'finish' ? { text: '声音测试' } : { ok: true } }); return true; }
  };
  await app.press('检测麦克风');
  assert.match(app.mobile(), /48000Hz ×2.*16kHz/);
  assert.equal(app.requests.length, 0);
  assert.equal(app.config.audioSources, undefined);
  await app.connect();
  await app.click();
  assert.match(app.hud(), /眼镜录音中/);
  const [s] = app.config.audioSources;
  assert.equal(s.kind, 'glasses');
  assert.equal(s.sampleRate, 48000);
  const frame = Buffer.alloc(960 * 4);
  for (let i = 0; i < frame.length; i += 4) frame.writeInt16LE(i<1920?Math.round(8500*Math.sin(Math.PI*i/240)):-8000, i);
  for (let n = 0; n < 15; n++) app.config.frame({ ...s, bytes: [...frame], epoch: 7 });
  await app.click();
  const rpc = app.requests.filter(r => r.op === 'speech');
  assert.equal(rpc[0].sampleRate, 16000);
  const out = Buffer.concat(rpc.filter(r => r.action === 'chunk').map(r => Buffer.from(r.pcm,'base64')));
  assert.equal(out.length, 9600);
  assert.equal(out.readInt16LE(9500), -4000);
  assert.match(app.hud(), /声音测试/);
  assert.deepEqual(writes(app), []);
});

test('Mac 自动熄屏逐档切换，重启恢复，关闭后仍可手动休眠',async()=>{
  const saved=new Map();
  const app=await host(saved);
  const periods=a=>[...a.intervals.values()].map(t=>t.ms).filter(ms=>ms>=10000);
  for(const [label,seconds] of [['30秒',60],['1分',120],['2分',300],['5分',0],['关',10],['10秒',15],['15秒',30]]){
    await app.press('自动熄屏 · '+label);
    const next=await host(saved);
    for(const scene of [app,next]){
      assert.deepEqual(periods(scene),seconds?[seconds*1000]:[]);
      if(!seconds){
        await scene.press('休眠');assert.equal(scene.hud(),'');
        await scene.press('唤醒');assert.ok(scene.hud());assert.deepEqual(periods(scene),[]);
      }
    }
    if(seconds){await next.fire(seconds*1000);assert.equal(next.hud(),'');}
  }
});
test('Mac 熄屏设置损坏回退 30 秒，保存失败仍在本次生效',async()=>{
  const saved=new Map([['lensIdleSeconds.v1',-1]]);
  saved.set=()=>{throw Error('full')};
  const app=await host(saved);
  await app.press('自动熄屏 · 30秒');
  assert.match(app.mobile(),/熄屏时间仅本次生效/);
  await app.fire(60000);assert.equal(app.hud(),'');
});
test('Mac 短熄屏时间不会截断长语音稿，发送后恢复原时长',async()=>{
  const text='字'.repeat(124);
  const app=await simulatedVoice(text,new Map([['lensIdleSeconds.v1',10]]));
  await app.click();app.say();await app.pause();
  assert.ok(![...app.intervals.values()].some(t=>t.ms===10000));
  await app.seconds(25);
  assert.deepEqual(app.sends(),[['a',text]]);
  await app.fire(10000);assert.equal(app.hud(),'');
});

test('Mac 30 秒无操作镜片透明，手机状态可见，首次波轮只唤醒',async()=>{
  for(const key of ['left','right']) {
    const app=await paired();
    const initial=[...app.intervals].find(([,t])=>t.ms===30000)[0];
    await app.right();
    assert.equal(app.intervals.has(initial),false);
    await app.tick();
    await app.fire(30000);
    assert.equal(app.hud(),'');
    assert.match(app.mobile(),/任务乙/);
    await app.tick();
    assert.equal(app.hud(),'');
    await app[key]();
    assert.match(app.hud(),/任务乙/);
    assert.deepEqual(app.starts,[]);
    assert.deepEqual(app.sends(),[]);
    await app.left();
    assert.match(app.hud(),/任务甲/);
  }
});

test('Mac 休眠保留待确认语音，唤醒键不提交，校准和语音中不休眠',async()=>{
  const app=await host();
  app.config.intercept=(r,reply)=>{
    if(r.op==='pair'){reply({result:{desktopSpeech:true,delivery:'queue'}});return true}
    if(r.op==='speech'){reply({result:r.action==='finish'?{text:'别自动发'}:{ok:true}});return true}
  };
  await app.connect();
  await app.press('校准波轮');
  await app.fire(30000);
  assert.match(app.hud(),/校准/);
  await app.press('校准波轮');
  await app.click();
  await app.fire(30000);
  assert.match(app.hud(),/录音中/);
  app.config.frame({...app.config.audioSources[0],epoch:7,bytes:[...spoken()]});
  await app.click();
  assert.match(app.hud(),/别自动发/);
  await app.fire(30000);
  assert.equal(app.hud(),'');
  await app.click();
  assert.deepEqual(writes(app),[]);
  assert.match(app.hud(),/别自动发/);
  await app.press('休眠');
  assert.equal(app.hud(),'');
  await app.press('唤醒');
  assert.match(app.hud(),/别自动发/);
  assert.deepEqual(writes(app),[]);
});

test('Mac 运行按轮计时，每秒本地刷新，切换、结束及排队清掉旧时长',async()=>{
  const app=await paired();
  app.config.task='running';
  app.config.clock=987654321;
  app.config.timing={elapsedMs:3599000};
  await app.tick();
  assert.match(app.hud(),/运行中 00:59:59/);
  const n=app.requests.length;
  app.config.clock+=1000;
  await app.fire(1000);
  assert.match(app.hud(),/运行中 01:00:00/);
  assert.match(app.mobile(),/运行中 01:00:00/);
  assert.equal(app.requests.length,n);
  app.config.timing={elapsedMs:3000};
  await app.right();
  assert.match(app.hud(),/运行中 00:00:03/);
  app.config.task='completed';
  app.config.timing={finishedAt:'11:05:09'};
  await app.tick();
  assert.match(app.hud(),/已完成 11:05:09/);
  assert.equal([...app.intervals.values()].some(t=>t.ms===1000),false);
  app.config.timing={finishedAt:'12/27 17:03'};
  await app.tick();
  assert.match(app.mobile(),/已完成 12\/27 17:03/);
  app.config.intercept=(r,reply)=>{
    if(r.op!=='read')return false;
    reply({result:{task:'completed',queuePending:true,timing:app.config.timing,messages:[]}});return true
  };
  await app.tick();
  assert.match(app.hud(),/已排队/);
  assert.doesNotMatch(app.hud(),/17:03/);
});

async function simulatedVoice(text='测试说话', saved) {
  const app=await host(saved);
  app.config.clock=100000;
  app.config.intercept=(r,reply)=>{
    let result;
    if(r.op==='pair')result={desktopSpeech:true,delivery:'queue'};
    if(r.op==='speech')result=r.action==='finish'?{text}:{ok:true};
    if(r.op==='read')result={messages:[],task:'completed',queueAvailable:true};
    if(r.op==='send')result={queued:true,queuedSubmissionId:'fake'};
    if(!result)return;
    reply({result});return true;
  };
  await app.connect();
  app.say=()=>app.config.frame({...app.config.audioSources[0],epoch:7,bytes:[...spoken()]});
  app.pause=async(ms=1200)=>{app.config.clock+=ms;await app.fire(200);};
  app.seconds=async n=>{for(let i=0;i<n;i++){app.config.clock+=1000;await app.fire(1000);}};
  return app;
}

test('Mac 休眠单击启动眼镜，无帧和恒定直流均在 5 秒取消，不转写',async()=>{
  for(const dc of [false,true]){
    const app=await simulatedVoice();
    await app.fire(30000);await app.click();
    assert.match(app.hud(),/录音中/);
    if(dc)app.config.frame({...app.config.audioSources[0],epoch:7,bytes:[...Buffer.alloc(6400,9)]});
    await app.pause(4800);
    assert.match(app.hud(),/录音中/);
    await app.pause(200);
    assert.match(app.hud(),/没有听到/);
    assert.deepEqual(app.requests.filter(r=>r.op==='speech'&&r.action!=='chunk').map(r=>r.action),['start','cancel']);
    assert.deepEqual(writes(app),[]);
  }
});

test('Mac 说完静音 1.2 秒停止，按稿长倒计时只发一次',async()=>{
  for(const [text,seconds] of [['短句',5],['1234567890123456',8],['字'.repeat(124),25]]){
    const app=await simulatedVoice(text);
    await app.click();app.say();await app.pause(1000);
    assert.match(app.hud(),/录音中/);
    await app.pause(200);
    assert.ok(app.hud().includes(seconds+' 秒后发送'),app.hud());
    const old=[...app.intervals.values()].find(t=>t.ms===1000).fn;
    await app.seconds(seconds-1);
    assert.deepEqual(writes(app),[]);
    await app.seconds(1);old();await flush();
    assert.deepEqual(app.sends(),[['a',text]]);
  }
});

test('Mac 按下立即发，左转撤销，编辑、断开、隐藏和计时中断均使旧回调失效',async()=>{
  for(const action of ['click','left','edit','drop','hide','stall']){
    const app=await simulatedVoice();
    await app.click();app.say();await app.pause();
    const old=[...app.intervals.values()].find(t=>t.ms===1000).fn;
    if(action==='edit')await app.type('编辑');
    else if(action==='hide'){app.config.hidden=true;app.config.visibility({target:'glasses',visible:false});}
    else if(action==='stall'){app.config.clock+=3456;old();}
    else await app[action]();
    app.config.clock+=1000;old();await flush();
    assert.equal(writes(app).length,action==='click'?1:0);
    assert.ok(![...app.intervals.values()].some(t=>t.ms===1000));
  }
  const blank=await simulatedVoice('。。。');
  await blank.click();blank.say();await blank.pause();
  assert.match(blank.hud(),/没听清/);
  assert.deepEqual(writes(blank),[]);
});

const pose=angle=>({x:9.81*Math.sin(angle*Math.PI/180),y:0,z:9.81*Math.cos(angle*Math.PI/180)});
async function skipFineSteps(app) {
  assert.match(app.hud(),/5\/7 左歪/);
  await app.press('跳过本步');
  assert.match(app.hud(),/6\/7 右歪/);
  await app.press('跳过本步');
  assert.match(app.hud(),/7\/7 点头/);
  await app.press('跳过本步');
}

async function calibrated(raw,sign=1,saved) {
  const app=await simulatedVoice('测试说话',saved);
  app.config.raw=raw;
  await app.press('校准头控');
  app.hold=(angle,n,rate=0)=>{
    for(let i=0;i<n;i++){
      app.config.clock+=raw?40:250;
      if(raw)app.imu(pose(angle),{x:0,y:0,z:rate,clockId:5,timestampUs:app.config.clock*1000});
      else app.config.motion({acceleration:pose(angle)});
    }
  };
  app.shake=s=>{app.hold(0,7,s*2);app.hold(0,7,-s*2);};
  app.hold(0,raw?24:5);
  assert.match(app.hud(),/正向抬头/);
  app.hold(21,raw?24:5);
  if(raw){
    assert.match(app.hud(),/向左/);
    app.hold(0,10);
    app.shake(sign);
    assert.match(app.hud(),/4\/7 右转脸/);
    app.hold(0,10);app.shake(-sign);
  }
  await skipFineSteps(app);
  assert.match(app.hud(),/已校准/);
  app.hold(0,raw?42:7);
  return app;
}

test('Mac 仅三轴时校准、抬头显示、保持不重复唤醒，回正后点头确认',async()=>{
  const app=await calibrated(false);
  assert.match(app.mobile(),/左右头控不可用/);
  await app.fire(30000);
  app.hold(-19,3);app.hold(0,2);
  assert.equal(app.hud(),'');
  app.hold(22,3);await flush();
  assert.match(app.hud(),/任务甲/);
  assert.equal(app.config.audioSources,undefined);
  await app.fire(30000);app.hold(22,4);assert.equal(app.hud(),'');
  await app.click();app.say();await app.pause();
  app.hold(0,3);app.hold(-19,2);
  assert.deepEqual(writes(app),[]);
  app.hold(0,2);await flush();
  assert.deepEqual(app.sends(),[['a','测试说话']]);
  await app.press('关闭头控');assert.equal(app.config.motion,null);
});

test('Mac 物理 IMU 左右极性按校准，右摇回正说话、左摇撤销，不反弹、不重复发送',async()=>{
  for(const sign of [1,-1]){
    const app=await calibrated(true,sign);
    await app.fire(30000);
    app.hold(0,7,-sign*2);await flush();
    assert.equal(app.config.audioSources,undefined);
    app.hold(0,7,sign*2);await flush();
    assert.match(app.hud(),/录音中/);
    app.say();await app.pause();
    app.hold(0,4);app.shake(sign);await flush();
    assert.match(app.hud(),/已取消发送/);
    assert.deepEqual(writes(app),[]);
    assert.equal(app.requests.filter(r=>r.action==='start').length,1);
    app.hold(0,40);await app.click();app.shake(sign);await flush();
    assert.match(app.hud(),/已取消录音/);
    app.config.stopped({streamId:7});
    app.hold(0,40);app.shake(-sign);await flush();
    assert.equal(app.requests.filter(r=>r.action==='start').length,2);
    assert.match(app.mobile(),/已中断/);
  }
});

test('Mac 试头控显示动作，波轮与手势均不录音、不发送，退出后恢复',async()=>{
  const app=await calibrated(true);
  await app.press('试头控');
  app.shake(-1);
  assert.match(app.hud(),/右摇说话.*未执行/);
  app.hold(0,40);app.shake(1);
  assert.match(app.hud(),/左摇取消.*未执行/);
  app.hold(0,40);app.hold(-20,6);app.hold(0,4);
  assert.match(app.hud(),/点头发送.*未执行/);
  app.hold(23,10);
  assert.match(app.hud(),/抬头亮灭屏.*未执行/);
  await app.click();
  assert.equal(app.requests.some(r=>r.op==='speech'),false);
  assert.deepEqual(writes(app),[]);
  await app.press('结束试用');
  await app.click();assert.match(app.hud(),/录音中/);
  await app.left();
});

test('Mac 不开启模拟 IMU，传感器离开前台释放，旧回调不可唤醒',async()=>{
  const app=await calibrated(false);
  await app.fire(30000);
  const stale=app.config.motion;
  app.config.hidden=true;app.config.visibility({target:'glasses',visible:false});
  assert.equal(app.config.motion,null);
  for(let i=0;i<5;i++){app.config.clock+=250;stale({acceleration:pose(i===0?0:20)});}
  assert.equal(app.hud(),'');
  app.config.hidden=false;app.config.visibility({target:'glasses',visible:true});await flush();
  app.hold(0,5);app.hold(23,3);await flush();
  assert.match(app.hud(),/任务甲/);
});

test('Mac 运动检测区分眼镜未连、权限拒绝、接口缺失和没有传感器',async()=>{
  for (const [key,err,stage,code] of [
    ['openError',{code:'NO_DEVICE'},'OPEN','NO_DEVICE'],
    ['watchError',{message:'PERMISSION_DENIED'},'WATCH','PERMISSION_DENIED'],
    ['openError',Error('METHOD_NOT_FOUND'),'OPEN','METHOD_NOT_FOUND'],
    ['noSensor',true,'OPEN','NO_HANDLE'],
  ]) {
    const app=await paired();
    app.config[key]=err;
    await app.press('检测传感器');
    assert.ok(app.mobile().includes(code),app.mobile());
    const report=app.requests.find(r=>r.op==='sensorCheck');
    assert.deepEqual(report,{op:'sensorCheck',id:report.id,step:stage,code,raw:'UNAVAILABLE',gyro:false});
    assert.equal(app.config.audioSources,undefined);
    await app.press('校准头控');
    assert.ok(app.mobile().includes(code));
    assert.deepEqual(writes(app),[]);
  }
});

test('Mac 运动检测必须收到两个非零三轴样本，通过后取消监听，仅向已配对 Mac 传状态码',async()=>{
  const app=await paired();app.config.syncThrow=true;
  await app.press('检测传感器');
  app.config.motion({acceleration:{x:0,y:0,z:0}});
  app.config.motion({acceleration:pose(0)});
  await app.click();
  assert.equal(app.requests.some(r=>r.op==='sensorCheck'),false);
  app.config.motion({acceleration:pose(1)});await flush();
  assert.equal(app.config.motion,null);
  assert.match(app.mobile(),/权限可用[\s\S]*已同步/);
  const r=app.requests.find(r=>r.op==='sensorCheck');
  assert.deepEqual(r,{id:r.id,op:'sensorCheck',step:'DATA',code:'OK',raw:'METHOD_NOT_FOUND',gyro:false});
  await app.press('校准头控');
  assert.match(app.hud(),/平视保持/);
  assert.equal(app.config.audioSources,undefined);
  assert.deepEqual(writes(app),[]);
});

test('Mac 传感器订阅后无数据、无效样本、离开前台不会误报授权成功',async()=>{
  for(const kind of ['NO_DATA','INVALID_DATA','CANCELLED']){
    const app=await host();
    await app.press('检测传感器');
    const stale=app.config.motion;
    if(kind==='INVALID_DATA')stale({});
    if(kind==='CANCELLED')app.config.visibility({target:'glasses',visible:false});
    else [...app.timeouts.values()][0]();
    stale({acceleration:pose(0)});stale({acceleration:pose(1)});
    assert.ok(app.mobile().includes(kind),app.mobile());
    assert.equal(app.requests.length,0);
    assert.equal(app.config.motion,null);
  }
});

test('Mac 普通接口无句柄，原始 IMU 仅支持传感器坐标和加速度，检测校准抬头均可用',async()=>{
  const app=await paired();
  Object.assign(app.config,{raw:true,frames:['sensor'],components:['accelerometer'],noSensor:true,clock:100000});
  await app.press('检测传感器');
  assert.equal(app.config.rawStarts[0].coordinateFrame,'sensor');
  assert.deepEqual([...app.config.rawStarts[0].components],['accelerometer']);
  app.imu(pose(0));app.imu(pose(2));await flush();
  assert.equal(app.config.streaming,false);
  assert.match(app.mobile(),/传感器坐标 · 加速度/);
  const r=app.requests.find(r=>r.op==='sensorCheck');
  assert.equal(r.raw,'SENSOR_A');assert.equal(r.code,'OK');assert.equal(r.gyro,false);
  await app.press('校准头控');
  function hold(degrees){for(let i=0;i<24;i++){app.config.clock+=40;app.imu(pose(degrees));}}
  hold(0);hold(22);
  await skipFineSteps(app);
  assert.match(app.hud(),/已校准/);
  hold(0);await app.fire(30000);
  assert.equal(app.hud(),'');
  hold(21);await flush();
  assert.match(app.hud(),/任务甲/);
  assert.deepEqual(writes(app),[]);
  assert.equal(app.config.audioSources,undefined);
});

test('Mac 验证真实双路样本，组合不支持则只请求加速度，拒绝授权立即结束',async()=>{
  for(const mode of ['both','subset','denied','empty']){
    const app=await paired();
    Object.assign(app.config,{raw:true,comboError:mode==='subset',rawDenied:mode==='denied'});
    await app.press('检测传感器');
    if(mode==='denied'){
      assert.equal(app.config.rawStarts.length,1);
      assert.match(app.mobile(),/PERMISSION_DENIED/);
      assert.equal(app.config.motion,undefined);
      continue;
    }
    if(mode==='empty'){
      [...app.timeouts.values()][0]();await flush();
      assert.match(app.mobile(),/NO_DATA/);
      assert.equal(app.config.streaming,false);
      continue;
    }
    assert.equal(app.config.rawStarts.length,mode==='subset'?2:1);
    for(let i=0;i<2;i++)app.imu(pose(0),mode==='both'?{x:0,y:0,z:0}:undefined);
    await flush();
    const r=app.requests.find(r=>r.op==='sensorCheck');
    assert.equal(r.code,'OK');
    assert.equal(r.raw,mode==='both'?'DEVICE_AG':'DEVICE_A');
    assert.equal(r.gyro,mode==='both');
    assert.equal(app.config.streaming,false);
    assert.deepEqual(writes(app),[]);
  }
});

async function turnGuide(){
  const app=await simulatedVoice();
  app.config.raw=true;
  await app.press('校准头控');
  app.feed=(angle,frames,rate=0,dt=40)=>{
    for(let i=0;i<frames;i++){
      app.config.clock+=dt;
      app.imu(pose(angle),{x:0,y:0,z:rate*Math.PI/180,clockId:3,timestampUs:app.config.clock*1000});
    }
  };
  app.feed(0,10);
  assert.match(app.hud(),/晃动.*°/);
  assert.match(app.mobile(),/保持稳定.*%/);
  app.feed(0,14);app.feed(10,5);
  assert.match(app.hud(),/抬头 10.0°/);
  assert.match(app.mobile(),/再抬高/);
  app.feed(21,25);
  assert.match(app.hud(),/回到平视|偏离平视/);
  app.feed(0,12);
  assert.match(app.hud(),/目标 20°/);
  return app;
}

test('Mac 第三步可慢速转头并停留超过 35 秒，两种方向均显示实时角度，回正成功',async()=>{
  for(const sign of [-1,1]){
    const app=await turnGuide();
    app.feed(0,25,10*sign);
    assert.match(app.hud(),/转头 (9\.[0-9]|10\.0)°/);
    assert.match(app.mobile(),/目标 20°/);
    await app.tick();await app.fire(30000);
    assert.match(app.hud(),/转头 .*°/);
    app.feed(0,35,10*sign);
    assert.match(app.hud(),/已达标/);
    app.feed(0,1000);
    await app.fire(1000);
    assert.match(app.mobile(),/回正至 8° 内/);
    assert.doesNotMatch(app.hud(),/超时/);
    app.feed(0,30,-sign*10);
    assert.doesNotMatch(app.hud(),/已校准/);
    app.feed(0,25,-sign*10);
    assert.match(app.hud(),/4\/7 右转脸/);
    app.feed(0,12);app.feed(0,60,-sign*10);app.feed(0,60,sign*10);
    await skipFineSteps(app);
    assert.match(app.hud(),/已校准/);
    assert.doesNotMatch(app.hud(),/目标 20°/);
    assert.deepEqual(writes(app),[]);
    assert.equal(app.config.audioSources,undefined);
    await app.press('试头控');
    app.feed(15,8);
    assert.match(app.hud(),/抬头 15.0°/);
    assert.match(app.mobile(),/相对起始/);
    await app.press('结束试用');
    assert.doesNotMatch(app.hud(),/相对起始/);
  }
});

test('Mac 校准第三步按下只归零，超长采样间隔不伪造转角，允许跳过左右保留抬头点头',async()=>{
  const app=await turnGuide();
  app.feed(0,8,45);
  await app.click();
  assert.equal(app.config.audioSources,undefined);
  assert.match(app.hud(),/平视位置/);
  app.feed(0,12);
  app.feed(0,1,80,1600);
  assert.match(app.hud(),/数据间断/);
  assert.doesNotMatch(app.hud(),/已校准/);
  await app.press('转脸归零');
  app.feed(0,12);
  await app.press('跳过本步');
  assert.match(app.hud(),/4\/7 右转脸/);
  await app.press('跳过本步');
  await skipFineSteps(app);
  assert.match(app.hud(),/已校准/);
  assert.match(app.mobile(),/左右头控不可用/);
  app.feed(0,40);
  await app.fire(30000);app.feed(21,12);await flush();
  assert.match(app.hud(),/任务甲/);
  assert.deepEqual(writes(app),[]);
});

test('Mac 头控校准数据中断时提示等待，恢复后继续本步，取消后释放传感器',async()=>{
  const app=await turnGuide();
  app.config.clock+=5000;
  await app.fire(1000);
  assert.match(app.hud(),/等待加速度数据/);
  app.feed(0,15);
  assert.match(app.hud(),/目标 20°/);
  await app.press('取消校准');
  assert.equal(app.config.streaming,false);
  assert.match(app.hud(),/已取消校准/);
  assert.equal([...app.intervals.values()].some(t=>t.ms===1000),false);
  assert.deepEqual(writes(app),[]);
});

test('Mac 旧版已保存的头控校准可直接试头控，不重写原校准，不开麦',async()=>{
  const prior={flat:[0,0,1],up:[Math.sin(Math.PI/9),0,Math.cos(Math.PI/9)],left:0,frame:'motion'};
  const saved=new Map([['headProfile.v1',prior]]);
  const app=await simulatedVoice('模拟',saved);
  for(let i=0;i<5;i++){app.config.clock+=250;app.config.motion({acceleration:pose(0)});}
  await app.press('试头控');
  app.config.motion({acceleration:pose(15)});
  assert.match(app.mobile(),/抬头 15.0°/);
  assert.match(app.hud(),/抬头 15.0°/);
  await app.press('结束试用');
  assert.equal(saved.get('headProfile.v1'),prior);
  assert.equal(app.config.audioSources,undefined);
  assert.deepEqual(writes(app),[]);
});

test('Mac 旧版第三步已通过，原始双路校准可直接试左右角度，不重做校准',async()=>{
  const prior={flat:[0,0,1],up:[Math.sin(Math.PI/9),0,Math.cos(Math.PI/9)],left:-1,frame:'imu:5'};
  const saved=new Map([['headProfile.v1',prior]]);
  const app=await host(saved,undefined,{raw:true,clock:100000});
  posture(app,0,0,26);
  await app.press('试头控');
  for(let i=0;i<26;i++) {
    app.config.clock+=40;
    app.imu(pose(0),{x:0,y:0,z:-10*Math.PI/180,clockId:2,timestampUs:app.config.clock*1000});
  }
  assert.match(app.mobile(),/转头 左(9\.[0-9]|10\.0)°/);
  assert.match(app.hud(),/转头 左/);
  await app.press('结束试用');
  assert.equal(saved.get('headProfile.v1'),prior);
  assert.equal(app.config.audioSources,undefined);
  assert.deepEqual(writes(app),[]);
});

function lean(app,deg,n=11,polarity=1) {
  const rad=deg*Math.PI/180;
  for(let i=0;i<n;i++) {
    app.config.clock+=40;
    app.imu({x:0,y:-polarity*9.81*Math.sin(rad),z:9.81*Math.cos(rad)},
      {x:0,y:0,z:0,clockId:5,timestampUs:app.config.clock*1000});
  }
}
test('Mac 左歪上一个右歪下一个，短抖不动，保持只切一次，回正解锁，两种极性可反向',async()=>{
  for(const polarity of [1,-1]) {
    const app=await calibrated(true,polarity);
    lean(app,-14,4,polarity);
    app.hold(0,8);
    assert.match(app.hud(),/任务甲/);
    lean(app,-14,12,polarity);await flush();
    assert.match(app.hud(),/任务乙/);
    lean(app,-14,50,polarity);await flush();
    assert.doesNotMatch(app.hud(),/最后一个/);
    app.hold(0,8);lean(app,13,11,polarity);await flush();
    assert.match(app.hud(),/任务甲/);
    await app.press('歪头方向 · 正常');app.hold(0,8);
    lean(app,13,11,polarity);await flush();assert.match(app.hud(),/任务乙/);
    assert.equal(app.config.audioSources,undefined);
    assert.deepEqual(writes(app),[]);
  }
});
test('Mac 歪头不会改变休眠、录音、语音倒计时、编辑和试用期间的任务',async()=>{
  const app=await calibrated(true);
  await app.fire(30000);
  lean(app,-14);await flush();assert.equal(app.hud(),'');
  await app.press('唤醒');await app.press('试头控');
  app.hold(0,10);lean(app,-14);await flush();
  assert.match(app.hud(),/右歪 · 下个任务.*未执行/);
  await app.press('结束试用');await app.click();
  app.hold(0,10);lean(app,-15);app.say();await app.pause();
  app.hold(0,10);lean(app,-15);
  assert.match(app.hud(),/任务甲/);
  assert.deepEqual(writes(app),[]);
  await app.type('保留这条');app.hold(0,10);lean(app,-16);await flush();
  assert.match(app.hud(),/任务甲/);
  assert.equal(app.requests.filter(r=>r.action==='start').length,1);
});
test('Mac 轻点头按看稿姿势相对 7 度回正发送，未回正、噪声、单帧毛刺不确认',async()=>{
  const app=await calibrated(true);
  await app.click();app.say();await app.pause();
  app.hold(-4,10);app.hold(-9,5);app.hold(-4,8);
  app.hold(-15,1);app.hold(-4,8);await flush();
  assert.deepEqual(writes(app),[]);
  app.hold(-11.5,5);assert.deepEqual(writes(app),[]);
  app.hold(-4,5);await flush();
  assert.deepEqual(app.sends(),[['a','测试说话']]);
});
test('Mac 点头关闭后重启保持，点头不执行，自动发送和按下不受影响',async()=>{
  const saved=new Map([['headProfile.v1',{flat:[0,0,1],up:[Math.sin(Math.PI/9),0,Math.cos(Math.PI/9)],left:0,frame:'motion'}]]);
  const setup=await host(saved);
  await setup.press('点头确认 · 开');
  assert.equal(saved.get('gestureSettings.v1').nod,false);
  for(const auto of [true,false]) {
    const app=await simulatedVoice('设置验证',saved);
    await app.click();app.say();await app.pause();
    assert.doesNotMatch(app.hud(),/点头\/按下发/);
    for(const angle of [0,0,-12,-12,0]){app.config.clock+=250;app.config.motion({acceleration:pose(angle)});}
    await flush();assert.deepEqual(writes(app),[]);
    if(auto)await app.seconds(4);else await app.click();
    assert.deepEqual(app.sends(),[['a','设置验证']]);
  }
});

test('Mac 扫一次配对后冷启动自动连接，只保存专用凭据，断开保留，忘记删除',async()=>{
  const saved=new Map(), device='z'.repeat(43);
  const first=await host(saved);
  const url='wss://192.168.1.100:7446/codex';
  first.config.scan={text:[url,'a'.repeat(64),'x'.repeat(32)].join('|')};
  first.config.intercept=(r,reply)=>{
    if(r.op==='pair'){assert.equal(r.remember,true);reply({result:{delivery:'queue',device}});return true;}
  };
  await first.connect();
  assert.equal(saved.get('macDevice.v1').device,device);
  assert.ok(!JSON.stringify([...saved]).includes('x'.repeat(32)));
  assert.ok(!first.mobile().includes(device));
  await first.press('断开');
  assert.ok(saved.has('macDevice.v1'));
  const second=await host(saved);
  assert.deepEqual(second.authorizations,[url]);assert.deepEqual(second.connections,[url]);
  await second.reopen();
  assert.equal(second.requests[0].device,device);
  assert.equal(second.requests[0].token,undefined);
  assert.match(second.hud(),/任务甲/);
  assert.deepEqual(writes(second),[]);
  await second.press('断开');await second.press('重连');await second.reopen();
  assert.equal(second.connections.length,2);
  assert.deepEqual(second.authorizations,[url]);
  await second.press('忘记配对');
  assert.equal(second.requests.at(-1).op,'forgetDevice');
  assert.equal(saved.has('macDevice.v1'),false);
  const third=await host(saved);
  assert.deepEqual(third.authorizations,[]);
});
test('Mac 非本机地址、无效配对、坏记录绝不自动连接或持久化原始扫码凭据',async()=>{
  const saved=new Map([['macDevice.v1',{url:'wss://203.0.113.7:7446/codex',certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}]]);
  const app=await host(saved);
  assert.deepEqual(app.connections,[]);
  await app.press('忘记配对');
  await app.connect();
  assert.equal(saved.has('macDevice.v1'),false);
});

test('Mac 同包换 IP · 新地址重新授权，成功后只保存新设备，不带旧凭据',async()=>{
  const saved=new Map();
  const app=await host(saved);
  for(const [hostName,c] of [['192.168.2.45','a'],['10.5.0.6','b'],['172.31.0.7','c']]){
    const url='wss://'+hostName+':7446/codex',fp=c.repeat(64);
    app.config.scan={text:[url,fp,c.repeat(32)].join('|')};
    app.config.onGrant=(u,f)=>{assert.equal(u,url);assert.equal(f,fp);};
    app.config.intercept=(r,reply)=>{
      if(r.op==='pair'){assert.equal(r.device,undefined);assert.equal(r.token,c.repeat(32));reply({result:{device:c.repeat(43)}});return true;}
    };
    await app.connect();
    assert.match(app.mobile(),new RegExp(hostName));
    assert.equal(saved.get('macDevice.v1').url,url);
    assert.equal(saved.get('macDevice.v1').certificateSha256,fp);
    assert.equal(saved.get('macDevice.v1').device,c.repeat(43));
    await app.press('断开');
  }
  const restored=await host(saved);
  assert.deepEqual(restored.connections,['wss://172.31.0.7:7446/codex']);
  assert.deepEqual(writes(app),[]);
});
test('Mac 扫码 · 拒绝公网、环回、非规范 IP、错误端口及路径，授权失败不发凭据',async()=>{
 const app=await host();
 for(const target of ['127.0.0.1','0.0.0.0','172.15.1.1','172.32.1.1','192.169.1.1','1.1.1.1','10.005.0.1','10.0.256.1','10.0.0.1@evil.com','10.2.3.4:7446/codex?url=','[::1]']){
   app.config.scan={text:pairing.replace('10.1.2.99',target)};await app.press('扫码配对');
 }
 for(const s of [pairing.replace('7446','443'),pairing.replace('wss:','ws:'),pairing.replace('codex','other')]){
   app.config.scan={text:s};await app.press('扫码配对');
 }
 assert.deepEqual(app.authorizations,[]);
 app.config.scan={text:pairing};
 app.config.onGrant=()=>{throw {code:'TLS_ERROR'};};
 await app.press('扫码配对');
 assert.match(app.mobile(),/证书校验失败/);
 assert.deepEqual(app.connections,[]);assert.deepEqual(app.requests,[]);
});

function rollSample(app,roll,pitch=0,polarity=1,ms=40) {
  const x=Math.tan(pitch*Math.PI/180), y=-polarity*Math.tan(roll*Math.PI/180);
  const z=9.81/Math.hypot(1,x,y);
  app.config.clock+=ms;
  app.imu({x:x*z,y:y*z,z},{x:0,y:0,z:0,clockId:5,timestampUs:app.config.clock*1000});
}
test('Mac 轻右歪 · 低头看字时 8.5 度持续 200 毫秒可切换，保持不重触发',async()=>{
 for(const sign of [1,-1]){
  const app=await calibrated(true,sign);
  for(let i=0;i<5;i++)rollSample(app,-8.5,-7,sign);
  await flush();assert.match(app.hud(),/任务甲/);
  rollSample(app,-8.5,-7,sign);await flush();assert.match(app.hud(),/任务乙/);
  for(let i=0;i<42;i++)rollSample(app,-8.5,-7,sign);
  await flush();assert.doesNotMatch(app.hud(),/最后一个/);
  assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
 }
});
test('Mac 轻右歪 · 眼镜偏左 4 度，从稳定平视再向右歪 9 度，无需重新校准',async()=>{
 const app=await calibrated(true);
 lean(app,4,20);
 lean(app,-5,9);await flush();assert.match(app.hud(),/任务乙/);
 lean(app,-5,40);await flush();assert.doesNotMatch(app.hud(),/最后一个/);
 lean(app,4,10);lean(app,17,10);await flush();assert.match(app.hud(),/任务甲/);
 assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
});
test('Mac 轻右歪 · 角度小幅波动不中断，单帧抖动、轻微歪头、偏低头不切换',async()=>{
 const app=await calibrated(true);
 lean(app,-7,14);lean(app,0,7);
 lean(app,-11,1);lean(app,-5.5,10);lean(app,0,7);
 for(let i=0;i<14;i++)rollSample(app,-9,-11);
 await flush();assert.match(app.hud(),/任务甲/);
 lean(app,0,8);
 for(const r of [-8.5,-8.1,-7.6,-7.8,-8.1,-8.5])rollSample(app,r);
 await flush();assert.match(app.hud(),/任务乙/);
 assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
});
test('Mac 轻右歪 · 三轴低频可触发，左歪仍需原幅度和时长，试用有目标角度',async()=>{
 const app=await calibrated(false);
 const feed=(angle,n)=>{for(let i=0;i<n;i++){
  const r=angle*Math.PI/180;app.config.clock+=250;
  app.config.motion({acceleration:{x:0,y:-9.81*Math.sin(r),z:9.81*Math.cos(r)}});
 }};
 feed(-8.5,2);await flush();assert.match(app.hud(),/任务乙/);
 feed(0,3);feed(9,5);await flush();assert.match(app.hud(),/任务乙/);
 feed(0,3);feed(14,3);await flush();assert.match(app.hud(),/任务甲/);
 await app.press('试头控');feed(0,3);feed(-6.5,2);
 assert.match(app.hud(),/右歪 6.5°.*8°/);
 feed(-9,2);await flush();assert.match(app.hud(),/右歪 · 下个任务.*未执行/);
 assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
});

function posture(app,roll,pitch,n) {
  for(let i=0;i<n;i++)rollSample(app,roll,pitch);
}
test('Mac 连续校准 · 一次进入七步，左右转脸、左右歪头和点头回正后统一保存，途中不录音或发送',async()=>{
 const saved=new Map(),app=await simulatedVoice('测试说话',saved);
 app.config.raw=true;
 assert.ok(!app.phone.some(el=>['校准右歪','校准点头'].includes(value(el.props.label))));
 await app.press('校准头控');
 assert.match(app.hud(),/1\/7 平视/);
 posture(app,0,0,24);assert.match(app.hud(),/2\/7 抬头/);
 posture(app,0,21,24);assert.match(app.hud(),/3\/7 左转脸/);
 posture(app,0,0,12);
 for(const rate of [2,-2])for(let i=0;i<7;i++){
   app.config.clock+=40;
   app.imu(pose(0),{x:0,y:0,z:rate,clockId:5,timestampUs:app.config.clock*1000});
 }
 assert.match(app.hud(),/4\/7 右转脸/);
 posture(app,0,0,12);
 for(const rate of [-1.2,1.2])for(let i=0;i<8;i++){
   app.config.clock+=40;
   app.imu(pose(0),{x:0,y:0,z:rate,clockId:5,timestampUs:app.config.clock*1000});
 }
 assert.match(app.hud(),/5\/7 左歪/);
 posture(app,4,-5,15);posture(app,-4,-5,12);
 assert.match(app.hud(),/方向相反/);
 posture(app,14,-5,12);assert.match(app.hud(),/请.*回正/);
 posture(app,4,-5,6);
 assert.equal(saved.has('headProfile.v1'),false);
 assert.match(app.hud(),/6\/7 右歪/);
 posture(app,4,-5,15);await app.click();
 assert.match(app.hud(),/自然平视/);
 posture(app,4,-5,15);posture(app,12,-5,12);
 assert.match(app.hud(),/方向相反/);
 posture(app,-4,-5,10);
 assert.match(app.hud(),/请.*回正/);
 assert.equal(saved.has('headProfile.v1'),false);
 posture(app,4,-5,6);await flush();
 assert.match(app.hud(),/7\/7 点头/);
 assert.equal(saved.has('headProfile.v1'),false);
 posture(app,0,-3,15);posture(app,0,-11,6);await flush();
 assert.match(app.hud(),/请.*回正/);
 assert.equal(saved.has('headProfile.v1'),false);
 posture(app,0,-3,7);await flush();
 const result=saved.get('headProfile.v1');
 assert.equal(result.right.threshold,6);assert.equal(result.nod,6);
 assert.equal(result.left,1);
 assert.equal(result.leftTurn,24.1);assert.equal(result.rightTurn,16.5);
 assert.equal(result.leftTilt.threshold,7.5);
 assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
 assert.match(app.hud(),/任务甲/);
 const next=await host(saved,undefined,{raw:true,clock:200000});
 await next.connect();
 posture(next,4,-5,26);
 assert.match(next.mobile(),/抬头 12.4° · 左转 24.1° · 右转 16.5°/);
 assert.match(next.mobile(),/左歪 7.5° · 右歪 6° · 点头 6°/);
 posture(next,4,-5,10);posture(next,-2.4,-5,7);await flush();
 assert.match(next.hud(),/任务乙/);
 posture(next,4,-5,10);posture(next,11,-5,15);await flush();
 assert.match(next.hud(),/任务乙/);
 posture(next,12,-5,15);await flush();assert.match(next.hud(),/任务甲/);
 await app.click();app.say();await app.pause();
 posture(app,0,-3,10);posture(app,0,-9.5,5);
 await flush();assert.deepEqual(writes(app),[]);
 posture(app,0,-3,6);await flush();assert.deepEqual(app.sends(),[['a','测试说话']]);
});
async function reuse(app,kind) {
 await app.press('校准头控');await app.press('沿用基础');
 assert.match(app.hud(),/5\/7 左歪/);
 if(kind==='leftTilt')return;
 await app.press('跳过本步');
 assert.match(app.hud(),/6\/7 右歪/);
 if(kind==='nod'){await app.press('跳过本步');assert.match(app.hud(),/7\/7 点头/);}
}
test('Mac 沿用基础校准 · 取消、切到后台、中断、关闭点头都不会替换原值或开启确认',async()=>{
 const saved=new Map(),app=await calibrated(true,1,saved);
 const old=saved.get('headProfile.v1');
 await app.press('点头确认 · 开');
 await reuse(app,'right');lean(app,0,15);lean(app,-7,10);
 await app.press('取消校准');assert.equal(saved.get('headProfile.v1'),old);
 await reuse(app,'nod');app.hold(0,15);app.hold(-8,3);
 app.config.clock+=3200;await app.fire(1000);
 assert.match(app.hud(),/等待加速度数据/);
 app.hold(-8,2);app.hold(0,8);
 assert.equal(saved.get('headProfile.v1'),old);
 await app.left();assert.match(app.hud(),/保留原设置/);
 await reuse(app,'nod');app.hold(0,15);app.hold(-8,6);app.hold(0,6);await flush();
 assert.equal(saved.get('headProfile.v1').nod,6);
 assert.equal(saved.get('gestureSettings.v1').nod,false);
 await app.click();app.say();await app.pause();
 app.hold(0,10);app.hold(-10,6);app.hold(0,6);await flush();
 assert.deepEqual(writes(app),[]);
 await app.left();
 await reuse(app,'right');lean(app,0,15);lean(app,-11,12);
 app.config.visibility({target:'glasses',visible:false});
 await flush();assert.equal(saved.get('headProfile.v1').right,undefined);
 assert.deepEqual(writes(app),[]);
});
test('Mac 沿用基础校准 · 三轴测到小幅低头仍保留安全下限，校准中禁止波轮提交',async()=>{
 const saved=new Map(),app=await calibrated(false,1,saved);
 await reuse(app,'nod');app.hold(0,4);app.hold(-3,5);
 assert.match(app.hud(),/至少 6°/);
 await app.click();await app.press('发送');
 assert.match(app.hud(),/自然平视/);app.hold(0,4);
 app.hold(-6.4,2);app.hold(0,2);await flush();
 assert.equal(saved.get('headProfile.v1').nod,5.5);
 assert.equal(app.config.audioSources,undefined);
 assert.deepEqual(writes(app),[]);
});

test('Mac 校准头控 · 已有记录可沿用基础，最后一步取消回滚，跳过保留原值',async()=>{
 const saved=new Map(),app=await calibrated(true,1,saved);
 const old=saved.get('headProfile.v1');
 await reuse(app,'right');lean(app,0,15);lean(app,-8,10);lean(app,0,6);
 assert.match(app.hud(),/7\/7 点头/);
 await app.press('取消校准');
 assert.equal(saved.get('headProfile.v1'),old);
 assert.match(app.mobile(),/右歪 8° · 点头 7°/);
 await reuse(app,'right');lean(app,0,15);lean(app,-8,10);lean(app,0,6);
 await app.right();
 assert.equal(saved.get('headProfile.v1').right.threshold,6);
 await reuse(app,'right');await app.right();await app.right();
 assert.equal(saved.get('headProfile.v1').right.threshold,6);
 assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
});

test('Mac 慢歪 · 从平视缓慢歪头，停住切一次，慢慢回正后才能反向切换',async()=>{
 for(const sign of [-1,1]) {
  const app=await calibrated(true,sign);
  function sweep(from,to,n) {
    for(let i=1;i<=n;i++)rollSample(app,from+(to-from)*i/n,0,sign);
  }
  sweep(0,-8.2,125);lean(app,-8.2,20,sign);await flush();
  assert.match(app.hud(),/任务乙/);
  lean(app,-8.2,180,sign);await flush();assert.doesNotMatch(app.hud(),/最后一个/);
  sweep(-8.2,0,95);lean(app,0,12,sign);
  sweep(0,12.2,150);lean(app,12.2,20,sign);await flush();
  assert.match(app.hud(),/任务甲/);
  lean(app,12.2,180,sign);await flush();assert.doesNotMatch(app.hud(),/第一个任务/);
  assert.deepEqual(writes(app),[]);assert.equal(app.config.audioSources,undefined);
 }
});
test('Mac 慢歪 · 第六步缓慢歪到舒服的位置，使用停稳时的幅度而非经过的角度',async()=>{
 const saved=new Map(),app=await calibrated(true,1,saved);
 await reuse(app,'right');lean(app,0,16);
 for(let i=1;i<=125;i++)rollSample(app,-12*i/125);
 lean(app,-12,18);
 assert.match(app.hud(),/回正/);
 lean(app,0,10);await app.press('跳过本步');
 assert.ok(Math.abs(saved.get('headProfile.v1').right.threshold-9)<0.3);
 assert.deepEqual(writes(app),[]);
});
test('Mac 慢歪 · 三轴低频缓慢移到右侧保持，断流不累计保持时长',async()=>{
 const app=await calibrated(false);
 const feed=(r,ms=250)=>{
   const a=r*Math.PI/180;
   app.config.clock+=ms;
   app.config.motion({acceleration:{x:0,y:-9.81*Math.sin(a),z:9.81*Math.cos(a)}});
 };
 for(let i=1;i<=20;i++)feed(-8.3*i/20);
 for(let i=0;i<5;i++)feed(-8.3);
 await flush();assert.match(app.hud(),/任务乙/);
 for(let i=0;i<5;i++)feed(0);
 feed(13);feed(13,900);feed(13);feed(13);await flush();assert.match(app.hud(),/任务乙/);
 for(let i=0;i<5;i++)feed(0);
 feed(13);feed(13);feed(13);await flush();assert.match(app.hud(),/任务甲/);
});

test('Mac 抬头开关屏 · 亮屏时抬头熄屏，保持和单帧回弹不闪烁，回正再抬头唤醒',async()=>{
 for (const raw of [true,false]) {
  const app=await calibrated(raw);
  app.hold(22,raw?4:1);
  assert.match(app.hud(),/任务甲/);
  app.hold(22,raw?9:3);await flush();
  assert.equal(app.hud(),'');
  app.hold(22,30);app.hold(0,1);app.hold(22,12);await flush();
  assert.equal(app.hud(),'');
  app.hold(0,8);app.hold(22,12);await flush();
  assert.match(app.hud(),/任务甲/);
  app.hold(22,20);assert.match(app.hud(),/任务甲/);
  assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
 }
});
test('Mac 抬头开关屏 · 不打断录音，熄屏保留语音稿并取消自动发送，唤醒不提交',async()=>{
 const app=await calibrated(true);
 await app.click();app.hold(22,12);
 assert.match(app.hud(),/录音中/);
 app.hold(0,8);app.say();await app.pause();
 assert.match(app.hud(),/测试说话/);
 app.hold(0,10);app.hold(22,12);await flush();
 assert.equal(app.hud(),'');
 assert.ok(![...app.intervals.values()].some(t=>t.ms===1000));
 app.hold(0,8);app.hold(22,10);await flush();
 assert.match(app.hud(),/测试说话/);
 assert.deepEqual(writes(app),[]);
});

test('Mac 转脸校准 · 向同侧重复转动不能通过，重做右侧不丢失左侧，实测幅度分别生效',async()=>{
 for(const sign of [1,-1]) {
  const app=await turnGuide();
  const swing=(direction,speed)=>{app.feed(0,10,direction*speed);app.feed(0,10,-direction*speed);};
  swing(sign,80);
  assert.match(app.hud(),/4\/7 右转脸/);
  app.feed(0,12);app.feed(0,10,sign*70);
  assert.match(app.hud(),/方向相反/);app.feed(0,12);app.feed(0,10,-sign*70);
  assert.match(app.hud(),/4\/7 右转脸/);
  await app.press('转脸归零');app.feed(0,12);swing(-sign,55);
  await skipFineSteps(app);
  assert.match(app.mobile(),/左转 24° · 右转 16.5°/);
  assert.deepEqual(writes(app),[]);assert.equal(app.config.audioSources,undefined);
  app.feed(0,30);
  await app.press('试头控');
  swing(sign,55);await flush();assert.doesNotMatch(app.hud(),/左摇取消/);
  app.feed(0,40);swing(sign,70);await flush();assert.match(app.hud(),/左摇取消.*未执行/);
  app.feed(0,40);swing(-sign,50);await flush();assert.match(app.hud(),/右摇说话.*未执行/);
  assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
 }
});
test('Mac 七步校准 · 转脸重测中取消完整回滚，单独校准左歪保持慢动作灵敏度',async()=>{
 const saved=new Map(), app=await calibrated(true,1,saved);
 const original=saved.get('headProfile.v1');
 await app.press('校准头控');app.hold(0,24);app.hold(20,24);app.hold(0,12);app.shake(1);
 assert.match(app.hud(),/4\/7 右转脸/);await app.press('取消校准');
 assert.equal(saved.get('headProfile.v1'),original);
 await reuse(app,'leftTilt');lean(app,0,16);
 for(let i=1;i<=125;i++)rollSample(app,8*i/125);
 lean(app,8,18);lean(app,0,10);await app.right();await app.right();
 const result=saved.get('headProfile.v1');
 assert.ok(Math.abs(result.leftTilt.threshold-6)<0.25);
 assert.equal(result.leftTurn,original.leftTurn);assert.equal(result.rightTurn,original.rightTurn);
 app.hold(0,35);await app.right();lean(app,0,8);lean(app,6.5,20);await flush();
 assert.match(app.hud(),/任务甲/);assert.deepEqual(writes(app),[]);
});

test('Mac 只打开眼镜也能恢复配对，隐藏和重新进入不重复连接，断线沿用同一授权',async()=>{
 const url='wss://10.1.2.99:7446/codex';
 const saved=new Map([['macDevice.v1',{url,certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}]]);
 const app=await host(saved,undefined,{glassesOnly:true});
 assert.equal(app.phone.length,0);assert.deepEqual(app.connections,[url]);
 await app.reopen();assert.match(app.hud(),/任务甲/);
 for(const visible of [false,true])app.config.visibility({target:'glasses',visible});
 await flush();assert.deepEqual(app.connections,[url]);
 app.drop();assert.equal(app.timeouts.size,1);
 for(const visible of [false,true])app.config.visibility({target:'glasses',visible});
 await flush();await app.reopen();
 assert.deepEqual(app.connections,[url,url]);
 assert.deepEqual(app.authorizations,[url]);
 assert.equal(app.timeouts.size,0);
 assert.equal(app.requests.filter(r=>r.op==='pair' && r.device==='d'.repeat(43)).length,2);
 assert.deepEqual(writes(app),[]);
});
const savedProfile=()=>({flat:[0,0,1],up:[Math.sin(Math.PI/9),0,Math.cos(Math.PI/9)],left:1,frame:'imu:5',
 right:{zero:-4,pitch:-3,reverse:false,threshold:6},leftTurn:20,rightTurn:18,nod:6.5});
test('Mac 启动归零 · 佩戴偏移后俯仰和左右歪头归零，实测幅度和原七步记录不变',async()=>{
 const prior=savedProfile(),before=JSON.stringify(prior),saved=new Map([['headProfile.v1',prior]]);
 const app=await host(saved,undefined,{raw:true,clock:100000});
 await app.connect();
 assert.match(app.hud(),/姿态归零/);
 posture(app,7,-8,25);assert.match(app.hud(),/保持 1 秒/);
 posture(app,7,-8,1);assert.match(app.mobile(),/已归零/);
 assert.match(app.mobile(),/右歪 6° · 点头 6.5°/);
 await app.press('试头控');posture(app,7,-8,5);
 assert.match(app.hud(),/[抬低]头 0.0°/);assert.match(app.hud(),/[左右]歪 0.0°/);
 await app.press('结束试用');posture(app,7,-8,8);posture(app,0,-8,12);await flush();
 assert.match(app.hud(),/任务乙/);
 await app.press('重新归零');posture(app,-6,6,26);
 await app.press('试头控');posture(app,-6,6,5);
 assert.match(app.hud(),/[抬低]头 0.0°/);assert.match(app.hud(),/[左右]歪 0.0°/);
 assert.equal(JSON.stringify(saved.get('headProfile.v1')),before);
 assert.deepEqual(writes(app),[]);assert.equal(app.config.audioSources,undefined);
});
test('Mac 启动归零 · 晃动、异常角度、断流和转脸均不计时，无误唤醒或录音',async()=>{
 const app=await host(new Map([['headProfile.v1',savedProfile()]]),undefined,{raw:true,clock:100000});
 await app.connect();posture(app,0,24,32);
 assert.match(app.hud(),/偏离平视/);
 for(let i=0;i<40;i++)rollSample(app,i%2?4:-4);
 posture(app,0,0,20);app.config.clock+=600;posture(app,0,0,20);
 for(const rate of [-2,2])for(let i=0;i<9;i++){
  app.config.clock+=40;app.imu(pose(0),{x:0,y:0,z:rate,clockId:5,timestampUs:app.config.clock*1000});
 }
 posture(app,0,0,16);assert.match(app.hud(),/姿态归零/);
 posture(app,0,0,12);await flush();assert.match(app.hud(),/任务甲/);
 assert.equal(app.config.audioSources,undefined);assert.deepEqual(writes(app),[]);
});
test('Mac 手动归零 · 取消、超时、隐藏后旧回调不生效，重新打开按本次姿势归零',async()=>{
 const saved=new Map([['headProfile.v1',{...savedProfile(),frame:'motion',left:0}]]);
 const app=await host(saved,undefined,{clock:100000});
 const hold=(v,n)=>{for(let i=0;i<n;i++){app.config.clock+=250;app.config.motion({acceleration:pose(v)});}};
 hold(-10,5);assert.match(app.mobile(),/已归零/);
 await app.press('重新归零');hold(4,3);await app.press('取消归零');
 await app.press('重新归零');const timeout=[...app.timeouts.values()][0];timeout();
 assert.match(app.mobile(),/保留原零点/);
 await app.press('试头控');hold(-10,2);assert.match(app.hud(),/[抬低]头 0.0°/);
 await app.press('结束试用');await app.press('重新归零');
 const late=[...app.timeouts.values()].at(-1);
 app.config.visibility({target:'glasses',visible:false});
 app.config.visibility({target:'glasses',visible:true});await flush();late();
 hold(8,5);assert.match(app.mobile(),/已归零/);
 await app.press('试头控');hold(8,2);assert.match(app.hud(),/[抬低]头 0.0°/);
 assert.deepEqual(writes(app),[]);
});
test('Mac 归零期间按下仍能说话，录音和倒计时不允许重设零点',async()=>{
 const app=await simulatedVoice('短句',new Map([['headProfile.v1',{...savedProfile(),frame:'motion',left:0}]]));
 assert.match(app.hud(),/姿态归零/);await app.click();
 assert.match(app.hud(),/录音中/);await app.press('重新归零');
 assert.doesNotMatch(app.hud(),/姿态归零/);app.say();await app.pause();await app.press('重新归零');
 assert.match(app.hud(),/秒后发送/);await app.left();
 assert.deepEqual(writes(app),[]);
});
