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
import {execFileSync} from 'node:child_process';
const source=execFileSync('/usr/bin/unzip',['-p','build/Codex-iO-Mac-0.2.40.rpk','main.js'],{encoding:'utf8'});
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
  let target, scene, mobileScene, socket, session, nextTimer = 0, parent, tabPage;
  const element = kind => (props, children) => {
    const node = {
      kind, props, styles: {}, events: {},
      design(){return this;},
      alert(props){config.modal=props;return this;},
      style(style) { Object.assign(this.styles, style); return this; },
      onClick(fn) { this.click = fn; return this; },
      onEvent(type, fn) { this.events[type] = fn; return this; },
      onDispose(fn) { this.dispose = fn; return this; },
    };
    target.push(node);
    node.page=tabPage;
    node.children=[];
    if(parent)parent.children.push(node);
    const outer=parent;
    parent=node;
    if(kind==='Tab') {
      // Mount all factories in the broad harness so existing locator tests
      // can inspect hidden controls. Test real lazy mounting separately.
      const built=new Set();
      const view=target;
      const mount=i=>{
        if(built.has(i))return;
        built.add(i);
        const old=target, oldPage=tabPage, oldParent=parent;
        target=view;tabPage=i;parent=node;
        children[i]();
        target=old;tabPage=oldPage;parent=oldParent;
      };
      props.controller.mount=mount;
      if(initial.lazy)mount(props.controller.current());
      else children.forEach((_,i)=>mount(i));
    } else children?.();
    parent=outer;
    return node;
  };
  const subscribe = listeners => fn => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const speech = {
    capabilities: async () => config.capHook?config.capHook():({ available: config.available, sources: config.sources }),
    async start(options) {
      starts.push(options.source);
      session = { sessionId: 'mic-' + starts.length, source: config.actualSource ?? options.source, state:config.startState };
      const mine=session;
      assert.deepEqual({...options},{source:'glasses',language:'zh-CN'});
      const wait=config.beforeStartReturns?.(mine);
      if(wait)await wait;
      return mine;
    },
    status: async () => config.onStatus ? config.onStatus(session) : ({ ...session, state: config.state }),
    onResult: subscribe(config.results=new Set()),
    onState: subscribe(states), onError: subscribe(errors),
    async finish(id) { finishes.push(id); const text=config.transcript; const wait=config.beforeFinishReturns?.(id); if(wait)await wait; return {text,sessionId:config.finishId??id,source:config.finishSource??'glasses',state:'completed'}; },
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
    Dialog:props=>({props,design(){return this;}}),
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
      setTimeout(fn,ms) { fn.testMs=ms; timeouts.set(++nextTimer, fn); return nextTimer; },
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
    storage: { remove:async key=>saved.delete(key), get: async key => saved.get(key) ?? (initial.firstAudioNotice?null:key==='macAudioNotice.v1'?(initial.consentCert??bridge?.fingerprint??'1'.repeat(64)):key==='rayAudioNotice.v1'?true:null) ?? (key==='voiceEngine.v1' && !initial.localMic?'rayneo':null), set: async (key, keys) => saved.set(key, keys) },
    speechRecognition: speech,
    state(initial) { return { get: () => initial, set: next => { config.updates=(config.updates??0)+1; initial = next; } }; },
    appContext: {
      isSceneVisible: () => !config.hidden, onSceneVisibilityChanged: fn => {
        const listeners=config.listeners??=new Set();
        listeners.add(fn);config.visibility=event=>listeners.forEach(f=>f(event));
        return ()=>listeners.delete(fn);
      },
      runScene(Scene, { on }) {
        if(on==='phone' && initial.glassesOnly)return;
        target = on === 'glasses' ? glasses : phone;
        const instance = new Scene();
        if (on === 'glasses') scene = instance; else mobileScene=instance;
        instance.buildContent();
      },
    },
    tabController: ({initialIndex:index})=>({
      current:()=>index,select(i){index=i;this.mount?.(i);},
    }),
    UIScene: class {onResize(){} }, withUIConfigure: (fn, args, configure) => configure(fn(...args)),
    Color: { argb: argb => ({ argb }) }, Dimension: { percent: n => n },
    textFieldController: () => ({
      focus: async () => { keyboard.push('focus'); },
      showKeyboard: async () => { keyboard.push('show'); return config.keyboard; },
    }),
    scrollController: () => ({scrollTo(y){this.offset=y;},scrollToEnd(){this.offset='end';}}),
    scanner: { scan: async () => {if(config.scanDenied)throw Error('denied');return config.scan} }, clipboard: { read: async () => {if(config.pasteDenied)throw Error('denied');return config.paste} },
    webSocketTrust: { revoke:async()=>{config.revocations=(config.revocations||0)+1;await config.onRevoke?.();}, authorize: async ({ url, certificateSha256 }) => {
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
  for (const kind of ['Text','Stack', 'Column', 'Row', 'Button', 'Scroll', 'Space', 'TextField','Tab']) rapp[kind] = element(kind);
  class SimDate extends Date {
    static now() { return config.clock ?? Date.now(); }
  }
  runInNewContext(source, { Date: SimDate, rapp, crypto: webcrypto, __appRuntimeMeta: { argv: [] } });
  await flush();
  const fields = phone.filter(el => el.kind === 'TextField');
  const texts = nodes => nodes.filter(el => el.kind === 'Text').map(el => value(el.props.str)).join('\n');
  async function press(label) {
    if(config.modal?.bind.get()){
      const content=config.modal.content;
      const dialog=typeof content==='function'?content():content;
      const action=dialog.props.actions.find(a=>a.label===label);
      assert.ok(action,'请先处理确认窗口 '+label);
      action.click();await flush();return;
    }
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
    visible:()=>texts(phone.filter(n=>n.page===phone.find(x=>x.kind==='Tab').props.controller.current())),
    active:()=>phone.find(n=>n.kind==='Tab').props.controller.current(),
    resize:(width,height)=>mobileScene.onResize({width,height}),
    async adjust(name,step){
      const row=phone.find(n=>n.kind==='Row' && n.children[0]?.children[0]?.props?.str===name);
      assert.ok(row,name);
      const hit=row.children[step<0?1:step>0?5:3];
      assert.ok(hit?.click);
      hit.click();
      await flush();
    },
    imu(a,g){scene.onInputEvent(new rapp.IMUEvent(a,g));},
    push(event,threadId){socket.onmessage({data:JSON.stringify({event,threadId})});},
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
    assert.ok(['Text', 'Stack', 'Row', 'Column'].includes(el.kind));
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
  await a.press('校准拨轮');
  for (const code of [80, 80, 81, 82]) await a.turn(code);
  assert.equal(a.starts.length, 0);
  const b = process.env.MAC_RELEASE ? await host(saved,undefined,{localMic:true}) : await paired(saved);
  if(process.env.MAC_RELEASE){
    b.config.intercept=(request,reply)=>{
      if(request.op==='pair'){reply({result:{delivery:'queue',desktopSpeech:true}});return true}
      if(request.op==='speech'){reply({result:{ok:true,continuous:true}});return true}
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
  await app.press('清空');await app.press('确认删除');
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
  assert.ok([...app.timeouts.values()].every(t=>t.testMs===4000));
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
  await app.press('清空');await app.press('确认删除');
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
  return app.requests.filter(r => ['send','create','steer'].includes(r.op));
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

test('Mac 插话 · 旧桥接未声明能力时不降级成排队，保留草稿', async()=>{
  const app=await pairedQueue();
  app.config.task='running';
  await app.tick();
  await app.type('接着检查');
  await app.press('发送');
  assert.match(app.hud(),/更新 Mac 桥接/);
  assert.deepEqual(writes(app),[]);
  assert.equal(value(app.fields[1].props.bind),'接着检查');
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
  assert.match(app.mobile(), /会话.{0,8}权限/);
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
    for (const screen of [app.hud(), app.visible()]) {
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
  const app = await host(new Map(), server,{localMic:true});
  async function settled(pattern, timerCount = 0) {
    for (let i = 0; i < 200; i++) {
      if ([...app.timeouts.values()].every(t=>t.testMs===4000) && pattern.test(app.hud())) return;
      await delay(10);
    }
    assert.fail('未等到 ' + pattern + '，当前显示 ' + app.hud());
  }
  app.config.scan = { text: [endpoint, server.fingerprint, server.token].join('|') };
  await app.press('扫码配对');
  await settled(/上一轮回复/);
  await app.click();
  await settled(/请说话/);
  assert.deepEqual([...app.config.audioSources].map(s => s.kind), ['glasses']);
  app.config.frame({ ...app.config.audioSources[0], bytes: [...samples], epoch: 7 });
  await app.click();
  await settled(/按下(?:排队|发送)/);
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

test('新建 · 手机新会话按钮仅进入待创建页，再次录入并确认首条消息才创建', async () => {
  const app = await pairedQueue();
  await app.right();
  await app.press('新会话');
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
  await app.press('新会话');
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

test('新建 · 未开放新建能力时，按键不会创建或发送消息', async () => {
  const app = await pairedQueue({ createAvailable: false });
  await app.press('新会话');
  assert.deepEqual(writes(app), []);
  assert.equal(value(app.fields[1].props.bind), '');
});
test('电脑转写 · 设备未就绪时不改用手机或雷鸟识别', async () => {
  const app = await host(new Map(),undefined,{localMic:true});
  app.config.intercept = ({ op }, reply) => {
    if (op !== 'pair') return false;
    reply({ result: { delivery:'queue', desktopSpeech:false, speechIssue:'请检查 CABLE 录音设备' } });
    return true;
  };
  await app.connect();
  await app.click();
  assert.match(app.hud(), /Mac 本地转写不可用/);
  assert.match(app.mobile(), /Mac 本地转写不可用/);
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
if(process.env.MAC_RELEASE)test('单次录音 · 选择雷鸟时只传文字，禁止录音流和语音 RPC',async()=>{
  const app=await paired();
  await app.click();
  assert.deepEqual(app.starts,['glasses']);
  assert.equal(app.config.audioSources,undefined);
  await app.left();
  assert.equal(app.requests.some(req=>req.op==='speech'),false);
  const input=await readFile(new URL('./build/mac/src/HostSpeech.ts',import.meta.url),'utf8');
  assert.match(input,/speechRecognition\.start\(\{source:'glasses',language:'zh-CN'\}\)/);
  assert.doesNotMatch(input,/console\.|audioCapture|GlassesMic|[aA]tod|[bB]toa/);
});

test('Mac 小程序内检测并转换 48k 双声道，仅发送 16k 单声道，语音稿待确认', async () => {
  const app = await host(new Map(),undefined,{localMic:true});
  app.config.glassesFormat = { sampleRate: 48000, channels: 2, format: 'pcm_s16le' };
  app.config.intercept = (r, reply) => {
    if (r.op === 'pair') { reply({ result: { delivery: 'queue', desktopSpeech: true } }); return true; }
    if (r.op === 'speech') { reply({ result: r.action === 'finish' ? { text: '声音测试' } : { ok: true, continuous:true } }); return true; }
  };
  await app.press('检测语音');
  assert.match(app.mobile(), /48000Hz ×2.*16kHz/);
  assert.equal(app.requests.length, 0);
  assert.equal(app.config.audioSources, undefined);
  await app.connect();
  await app.click();
  assert.match(app.hud(), /请说话/);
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
test('Mac 短熄屏保留长语音稿，唤醒不提交，确认发送后恢复原时长',async()=>{
  const text='字'.repeat(124);
  const app=await simulatedVoice(text,new Map([['lensIdleSeconds.v1',10]]));
  await app.click();app.say();await app.pause();
  await app.fire(10000);assert.equal(app.hud(),'');
  await countFor(app,35);assert.deepEqual(writes(app),[]);
  await app.click();assert.equal(wakeDraft(app),text);assert.deepEqual(writes(app),[]);
  app.config.clock+=500;await app.click();
  assert.deepEqual(app.sends(),[['a',text]]);
  await app.fire(10000);assert.equal(app.hud(),'');
});

test('Mac 30 秒无操作镜片透明，手机状态可见，转动不唤醒，按下只唤醒',async()=>{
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
    assert.equal(app.hud(),'');await app.click();
    assert.match(app.hud(),/任务乙/);
    assert.deepEqual(app.starts,[]);
    assert.deepEqual(app.sends(),[]);
    await app.left();
    assert.match(app.hud(),/任务甲/);
  }
});

test('Mac 休眠保留待确认语音，唤醒键不提交，校准和语音中不休眠',async()=>{
  const app=await host(new Map(),undefined,{localMic:true});
  app.config.intercept=(r,reply)=>{
    if(r.op==='pair'){reply({result:{desktopSpeech:true,delivery:'queue'}});return true}
    if(r.op==='speech'){reply({result:r.action==='finish'?{text:'别自动发'}:{ok:true,continuous:true}});return true}
  };
  await app.connect();
  await app.press('校准拨轮');
  await app.fire(30000);
  assert.match(app.hud(),/校准/);
  await app.press('校准拨轮');
  await app.click();
  await app.fire(30000);
  assert.match(app.hud(),/请说话/);
  app.config.frame({...app.config.audioSources[0],epoch:7,bytes:[...spoken()]});
  await app.click();
  assert.match(app.hud(),/别自动发/);
  await app.press('休眠');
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

async function simulatedVoice(text='测试说话', saved, createAvailable=false) {
  const app=await host(saved);
  app.config.clock=100000;
  app.config.intercept=(r,reply)=>{
    let result;
    if(r.op==='pair')result={desktopSpeech:true,delivery:'queue',createAvailable};
    assert.notEqual(r.op,'speech');
    if(r.op==='read')result={messages:[],task:'completed',queueAvailable:true};
    if(r.op==='send')result={queued:true,queuedSubmissionId:'fake'};
    if(!result)return;
    reply({result});return true;
  };
  await app.connect();
  app.say=()=>{assert.equal(app.starts.at(-1),'glasses');app.config.transcript=text;};
  app.pause=async(ms=1200)=>{app.config.clock+=ms;await app.click();};
  return app;
}

test('Mac 休眠按下先唤醒，再按录音，无帧及直流均按设置的静音阈值停止',async()=>{
 for(const dc of [true,false]){
  const app=await localHost();await app.fire(30000);await app.click();assert.deepEqual(app.audioActions(),[]);
  app.config.clock+=500;await app.click();
  if(dc)app.feed(Buffer.alloc(6400,9));
  await app.advance(14900);assert.deepEqual(app.audioActions(),['start']);
  await app.advance(100);assert.match(app.hud(),/没有听到/);assert.deepEqual(app.audioActions(),['start','cancel']);
  assert.deepEqual(writes(app),[]);
 }
});
test('Mac 15 秒静音结束后等待不提交，按下只发一次',async()=>{
 const app=await localHost();await app.click();app.feed(spoken(4800));await flush();await app.advance(15000);
 assert.match(app.hud(),/按下(?:排队|发送)/);await countFor(app,4);assert.deepEqual(writes(app),[]);
 await countFor(app,31);assert.deepEqual(writes(app),[]);await app.click();expectWrite(app,'send','a','整段终稿');
});
test('Mac 按下立即发，左转撤销，编辑、断开、隐藏和时钟跳变均不会自动提交',async()=>{
  for(const action of ['click','left','edit','drop','hide','stall']){
    const app=await simulatedVoice();
    await app.click();app.say();await app.pause();
  assert.ok(![...app.intervals.values()].some(t=>t.ms===1000));
    if(action==='edit')await app.type('编辑');
    else if(action==='hide'){app.config.hidden=true;app.config.visibility({target:'glasses',visible:false});}
    else if(action==='stall'){app.config.clock+=3456;}
    else await app[action]();
    app.config.clock+=1000;await flush();
    assert.equal(writes(app).length,action==='click'?1:0);
    assert.ok(![...app.intervals.values()].some(t=>t.ms===1000));
  }
  const blank=await simulatedVoice('。。。');
  await blank.click();blank.say();await blank.pause();
  assert.match(blank.hud(),/没有听清/);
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

async function calibrated(raw,sign=1,saved,createAvailable=false) {
  const app=await simulatedVoice('测试说话',saved,createAvailable);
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
  await app.click();app.config.clock+=500;await app.click();app.say();await app.pause();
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
    assert.equal(app.hud(),'');await app.click();app.hold(0,40);app.shake(-sign);await flush();assert.match(app.hud(),/录音中/);
    app.say();await app.pause();
    app.hold(0,4);app.shake(sign);await flush();
    assert.match(app.hud(),/已取消发送/);
    assert.deepEqual(writes(app),[]);
    assert.equal(app.starts.length,1);
    app.hold(0,40);await app.click();app.shake(sign);await flush();
    assert.match(app.hud(),/已取消录音/);

    app.hold(0,40);app.shake(-sign);await flush();
    assert.equal(app.starts.length,3);
    assert.match(app.hud(),/录音中/);await app.left();
  }
});

test('Mac 试头控显示动作，拨轮与手势均不录音、不发送，退出后恢复',async()=>{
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
test('Mac 歪头不会改变休眠、录音、语音确认、编辑和试用期间的任务',async()=>{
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
  assert.equal(app.starts.length,1);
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
test('Mac 点头关闭后重启保持，点头不执行，手机确认和按下不受影响',async()=>{
  const saved=new Map([['headProfile.v1',{flat:[0,0,1],up:[Math.sin(Math.PI/9),0,Math.cos(Math.PI/9)],left:0,frame:'motion'}]]);
  const setup=await host(saved);
  await setup.press('点头确认 · 开');
  assert.equal(saved.get('gestureSettings.v1').nod,false);
  for(const byPhone of [true,false]) {
    const app=await simulatedVoice('设置验证',saved);
    await app.click();app.say();await app.pause();
    assert.doesNotMatch(app.hud(),/点头\/按下发/);
    for(const angle of [0,0,-12,-12,0]){app.config.clock+=250;app.config.motion({acceleration:pose(angle)});}
    await flush();assert.deepEqual(writes(app),[]);
    await countFor(app,32);assert.deepEqual(writes(app),[]);
    if(byPhone)await app.press('发送');else await app.click();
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
  await second.press('忘记配对');await second.press('确认删除');
  assert.equal(second.requests.at(-1).op,'forgetDevice');
  assert.equal(saved.has('macDevice.v1'),false);
  const third=await host(saved);
  assert.deepEqual(third.authorizations,[]);
});
test('Mac 非本机地址、无效配对、坏记录绝不自动连接或持久化原始扫码凭据',async()=>{
  const saved=new Map([['macDevice.v1',{url:'wss://203.0.113.7:7446/codex',certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}]]);
  const app=await host(saved);
  assert.deepEqual(app.connections,[]);
  await app.press('忘记配对');await app.press('确认删除');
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
test('Mac 沿用基础校准 · 三轴测到小幅低头仍保留安全下限，校准中禁止拨轮提交',async()=>{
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
test('Mac 抬头开关屏 · 不打断录音，熄屏保留语音稿，唤醒不提交',async()=>{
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
test('Mac 归零期间按下仍能说话，录音和看稿时不允许重设零点',async()=>{
 const app=await simulatedVoice('短句',new Map([['headProfile.v1',{...savedProfile(),frame:'motion',left:0}]]));
 assert.match(app.hud(),/姿态归零/);await app.click();
 assert.match(app.hud(),/录音中/);await app.press('重新归零');
 assert.doesNotMatch(app.hud(),/姿态归零/);app.say();await app.pause();await app.press('重新归零');
 assert.match(app.hud(),/按下(?:排队|发送)/);await app.left();
 assert.deepEqual(writes(app),[]);
});

function hudRows(app) {
  const nodes = app.glasses.filter(n=>n.kind==='Text' && n.styles.width===508 && value(n.styles.fontSize)===22 && value(n.styles.height)>0);
  assert.equal(nodes.length,3);
  assert.equal(new Set(nodes.map(n=>n.props.str)).size,3);
  for (const n of nodes) {
    assert.equal(value(n.styles.height),30);
    assert.equal(n.props.maxLines,1);
    assert.equal(n.styles.backgroundColor.argb,0);
  }
  const end=app.glasses.find(n=>n.kind==='Text' && n.styles.width===508 && n.styles.height===26);
  assert.ok(end && app.glasses.indexOf(end)>app.glasses.indexOf(nodes[2]));
  return nodes.map(n=>value(n.props.str));
}
test('Mac 三行 · 41、60、61 码点落位，跨页不拆代理对，短页和精简无残影',async()=>{
  const app=await host();
  const one='你 · '+'甲'.repeat(15)+'😀';
  const two='乙'.repeat(19)+'𠀋';
  const three='丙'+'丁'.repeat(18)+'🌙';
  const last='末';
  let full=one+two+three+last;
  app.config.history=()=>[{role:'你',text:full.slice(4)}];
  await app.connect();await app.press('22 px');
  assert.deepEqual(hudRows(app),[one,two,three]);
  assert.ok(app.mobile().includes(one+two+three));
  assert.match(app.hud(),/1 \/ 2/);
  await app.press('后页');
  assert.deepEqual(hudRows(app),[last,'','']);
  assert.match(app.hud(),/2 \/ 2/);
  await app.press('前页');
  assert.deepEqual(hudRows(app),[one,two,three]);
  await app.press('只看状态');
  assert.deepEqual(hudRows(app),['','','']);
  assert.ok(app.mobile().includes(one+two+three));
  await app.press('显示正文');
  assert.deepEqual(hudRows(app),[one,two,three]);
  for (const [n,expected] of [[60,[one,two,three]],[41,[one,two,'丙']],[40,[one,two,'']],[20,[one,'','']],[5,['你 · 甲','','']]]) {
    full=Array.from(one+two+three).slice(0,n).join('');
    await app.tick();
    assert.deepEqual(hudRows(app),expected);
  }
  assert.equal(writes(app).length,0);
});
test('Mac 三行 · 头控两行以显式换行分隔，取消恢复原文',async()=>{
  const app=await host();
  app.config.raw=true;app.config.clock=100000;
  app.config.history=()=>[{role:'你',text:'甲'.repeat(56)}];
  await app.connect();
  const original=hudRows(app);
  assert.equal(original[2],'甲'.repeat(20));
  await app.press('校准头控');
  for(let i=0;i<10;i++){
    app.config.clock+=40;
    app.imu(pose(0),{x:0,y:0,z:0,clockId:3,timestampUs:app.config.clock*1000});
  }
  const rows=hudRows(app);
  assert.match(rows[0],/^平视 · 晃动/);
  assert.match(rows[1],/^保持稳定/);
  assert.equal(rows[2],'');
  assert.ok(app.mobile().includes(rows[0]+'\n'+rows[1]));
  await app.press('取消校准');
  assert.deepEqual(hudRows(app),original);
  assert.equal(writes(app).length,0);
});
test('Mac 三行 · 精简时语音稿仍显示三行，取消不投递',async()=>{
  const app=await simulatedVoice('字'.repeat(55)+'尾');
  await app.press('只看状态');
  await app.click();app.say();await app.pause();
  const rows=hudRows(app);
  assert.equal(rows.join(''),'草稿 · '+'字'.repeat(55));
  assert.deepEqual(rows.map(x=>Array.from(x).length),[20,20,20]);
  await app.press('后页');assert.deepEqual(hudRows(app),['尾','','']);
  await app.left();
  assert.deepEqual(hudRows(app),['','','']);
  assert.equal(writes(app).length,0);
});


test('Mac 六向 · 六个方向独立保存，单项与全部恢复不改动校准、零点和点头开关',async()=>{
  const profile=savedProfile(), prefs={nod:false,reverse:false};
  const saved=new Map([['headProfile.v1',profile],['gestureSettings.v1',prefs]]);
  const original=JSON.stringify([...saved]);
  const app=await host(saved,undefined,{raw:true,clock:100000});
  posture(app,7,-8,28);
  await app.press('眼镜');
  for(const [name,step] of [['抬头',1],['低头',-1],['左转',-1],['右转',1],['左歪',-1],['右歪',1]]) {
    await app.adjust(name,step);
  }
  const expected={up:12,nod:6,left:19,right:19,previous:11.5,next:6.5};
  assert.deepEqual({...saved.get('headAngles.v1')},expected);
  await app.press('试头控');posture(app,7,-8,5);
  assert.match(app.hud(),/[抬低]头 0.0°/);
  assert.match(app.hud(),/[左右]歪 0.0°/);
  await app.press('结束试用');
  const restored=await host(saved,undefined,{raw:true,clock:100000});
  posture(restored,0,0,28);await restored.press('眼镜');
  assert.match(restored.mobile(),/右歪 6.5° · 点头 6°/);
  await restored.adjust('右歪',0);
  delete expected.next;
  assert.deepEqual({...saved.get('headAngles.v1')},expected);
  assert.match(restored.mobile(),/右歪 6° · 点头 6°/);
  await restored.press('恢复全部自动角度');
  assert.match(restored.mobile(),/右歪 6° · 点头 6.5°/);
  assert.equal(JSON.stringify([...saved]),original);
  assert.deepEqual(writes(app),[]);assert.deepEqual(writes(restored),[]);
});

test('Mac 六向 · 仅镜片启动仍用手动抬头角，非法值逐项回退，保持和回正照常生效',async()=>{
  const saved=new Map([['headProfile.v1',savedProfile()],['headAngles.v1',{
    up:16,nod:0,left:'15',right:110,next:5.25,previous:-1,
  }]]);
  const app=await host(saved,undefined,{raw:true,clock:100000,glassesOnly:true});
  posture(app,0,0,28);posture(app,0,14,14);
  assert.notEqual(app.hud(),'');
  posture(app,0,17,4);assert.notEqual(app.hud(),'');
  posture(app,0,17,10);assert.equal(app.hud(),'');
  posture(app,0,17,25);assert.equal(app.hud(),'');
  posture(app,0,0,8);posture(app,0,17,10);assert.notEqual(app.hud(),'');
  const phone=await host(saved,undefined,{raw:true,clock:100000});
  posture(phone,0,0,28);await phone.press('眼镜');
  assert.match(phone.mobile(),/抬头 16.0° · 左转 20° · 右转 18°/);
  assert.match(phone.mobile(),/左歪 12° · 右歪 6° · 点头 6.5°/);
  assert.deepEqual(writes(app),[]);assert.deepEqual(writes(phone),[]);
});

test('Mac 六向 · 降低左歪、提高右歪，各自按保持时长切换且不重复',async()=>{
  const app=await calibrated(true);
  await app.press('眼镜');
  for(let i=0;i<2;i++){await app.adjust('左歪',-1);await app.adjust('右歪',1);}
  app.hold(0,8);lean(app,-8.5,15);await flush();
  assert.match(app.hud(),/任务甲/);
  lean(app,-9.3,4);await flush();assert.match(app.hud(),/任务甲/);
  lean(app,-9.3,15);await flush();assert.match(app.hud(),/任务乙/);
  lean(app,-9.3,30);await flush();assert.doesNotMatch(app.hud(),/最后一个/);
  app.hold(0,8);lean(app,11.3,12);await flush();
  assert.match(app.hud(),/任务甲/);assert.deepEqual(writes(app),[]);
});

test('Mac 六向 · 右转阈值调低后仍需回正才录音，左转阈值调高后小幅转动不误取消',async()=>{
  for(const sign of [-1,1]){
    const app=await calibrated(true,sign);
    await app.press('眼镜');
    for(let i=0;i<4;i++){await app.adjust('左转',1);await app.adjust('右转',-1);}
    app.hold(0,8);
    // Five 40 ms samples at 2 rad/s produce a 22.9° excursion.
    app.hold(0,5,-sign*2);await flush();
    assert.equal(app.config.audioSources,undefined);
    app.hold(0,5,sign*2);await flush();assert.match(app.hud(),/录音中/);
    app.hold(0,40);app.hold(0,5,sign*2);app.hold(0,5,-sign*2);await flush();
    assert.match(app.hud(),/录音中/);
    app.hold(0,40);app.shake(sign);await flush();
    assert.match(app.hud(),/已取消录音/);assert.deepEqual(writes(app),[]);
  }
});

test('Mac 六向 · 低头按相对看稿角度判断，调高后须达到新角度并回正才确认一次',async()=>{
  const app=await calibrated(true);
  await app.press('眼镜');
  for(let i=0;i<4;i++)await app.adjust('低头',1);
  await app.click();app.say();await app.pause();
  app.hold(-4,10);app.hold(-12,5);app.hold(-4,8);await flush();
  assert.deepEqual(writes(app),[]);
  app.hold(-13.5,5);await flush();assert.deepEqual(writes(app),[]);
  app.hold(-4,8);await flush();
  assert.deepEqual(app.sends(),[['a','测试说话']]);
});

test('Mac 手机布局 · 按需挂载，首次连接后打开会话，切页保留草稿和键盘位置',async()=>{
  const app=await host(undefined,undefined,{lazy:true});
  assert.equal(app.active(),0);
  assert.equal(app.phone.filter(n=>n.kind==='TextField').length,1);
  const code=app.fields[0];assert.ok(code.props.obscureText);
  code.events.focusChange({data:{focused:true}});
  assert.ok(app.phone.find(n=>n.page===0 && n.kind==='Scroll').props.controller.offset>0);
  await app.connect();
  assert.equal(app.active(),1);
  assert.match(app.visible(),/任务甲/);
  const msg=app.phone.find(n=>n.page===1 && n.kind==='TextField');
  msg.events.focusChange({data:{focused:true}});
  assert.equal(app.phone.find(n=>n.page===1 && n.kind==='Scroll').props.controller.offset,'end');
  msg.props.bind.set('保留文字');msg.events.textChange({});
  const before=app.hud();
  await app.press('眼镜');assert.equal(app.active(),2);
  assert.match(app.visible(),/触发角度/);assert.doesNotMatch(app.visible(),/reply-a/);
  await app.press('连接');assert.equal(app.active(),0);
  await app.press('会话');assert.equal(app.active(),1);
  assert.equal(app.hud(),before);
  assert.equal(value(msg.props.bind),'保留文字');
  assert.deepEqual(writes(app),[]);
});

test('Mac 手机布局 · 三页适配小米不同宽度，按钮足够大，每行不溢出',async()=>{
  const app=await host();
  for(const [w,h] of [[320,560],[360,680],[393,846],[430,920],[393,365]]){
    app.resize(w,h);
    const tab=app.phone.find(n=>n.kind==='Tab');
    assert.equal(value(tab.styles.height)+62,h);
    for(const n of app.phone) {
      if(n.kind==='Row') {
        const used=n.children.reduce((sum,c)=>sum+(c.kind==='Space'?c.props:value(c.styles.width)),0);
        assert.ok(used<=w-24 && used>=w-28,'width '+w+' / '+used);
      }
      if(n.kind==='Button'){
        assert.ok(value(n.styles.height)>=44 && value(n.styles.width)>=44);
        assert.ok(value(n.styles.width)<=w-24);
      }
      if(n.kind==='Scroll')assert.equal(value(n.styles.height),h-62);
    }
    assert.equal(app.phone.filter(n=>n.kind==='Scroll').length,3);
  }
});

async function steeringApp(options={}) {
  const app=await host(new Map(),undefined,{clock:100000,localMic:true});
  const cfg=app.config;
  cfg.turn='round-1';cfg.task='running';
  cfg.intercept=(r,reply)=>{
    let result;
    if(r.op==='pair')result={desktopSpeech:true,delivery:'queue',steerAvailable:true};
    if(r.op==='speech')result=r.action==='finish'?{text:'请检查'}:{ok:true,continuous:true};
    if(r.op==='read')result={messages:[],task:cfg.task,latestTurnId:cfg.turn,queueAvailable:false,queuePending:!!options.pending};
    if(r.op==='steer'){
      if(options.reject){reply({error:'当前 Mac 无法向此任务插话，未排队，草稿已保留'});return true;}
      result={steered:true,turnId:options.bad?'wrong':r.expectedTurnId};
    }
    if(r.op==='receipt')result={state:'done',result:{steered:true,turnId:'round-1'}};
    if(!result)return;
    reply({result});return true;
  };
  await app.connect();
  app.start=async()=>{
    await app.click();
    cfg.frame({...cfg.audioSources[0],epoch:7,bytes:[...spoken()]});
  };
  return app;
}
test('Mac 插话 · 等待后按下、即时按下及手机发送指向同一轮，不挤占已排队消息',async()=>{
  for(const method of ['wait','click','phone']){
    const app=await steeringApp({pending:true});
    await app.press('眼镜');await app.start();assert.equal(app.active(),1);
    await app.click();assert.match(app.hud(),/按下插话/);
    await countFor(app,method==='wait'?32:4);assert.deepEqual(writes(app),[]);
    if(method==='phone')await app.press('发送');else await app.click();
    assert.equal(writes(app).length,1);
    const r=writes(app)[0];
    assert.deepEqual([r.op,r.delivery,r.threadId,r.expectedTurnId,r.text],['steer','steer','a','round-1','请检查']);
    assert.match(r.operationId,uuid);
    assert.equal(value(app.fields[1].props.bind),'');
    assert.match(app.hud(),/已插话/);
    await app.type('第二条');await app.press('发送');
    assert.equal(writes(app).length,2);
    assert.equal(writes(app)[1].op,'steer');
  }
});
test('Mac 插话 · 换轮、结束和审批不降级，离开会话页保留草稿，左转取消',async()=>{
  for(const change of ['during','review','completed','approval','cancel','leave']){
    const app=await steeringApp();
    await app.start();
    if(change==='during'){app.config.turn='round-2';await app.tick();}
    await app.click();
    if(change==='review'){app.config.turn='round-2';await app.tick();}
    if(['completed','approval'].includes(change)){app.config.task=change;await app.tick();}
    if(change==='cancel')await app.left();
    else if(change==='leave')await app.press('眼镜');
    else await app.press('发送');
    assert.equal([...app.intervals.values()].some(t=>t.ms===1000),false);
    assert.deepEqual(writes(app),[]);
    assert.equal(value(app.fields[1].props.bind),change==='cancel'?'':'请检查');
  }
});
test('Mac 插话 · 不支持时保留文字，回执异常只查原操作，不重复投递',async()=>{
  for(const bad of [true,false]){
    const app=await steeringApp({bad,reject:!bad});
    await app.type('改变方向');await app.press('发送');
    assert.equal(value(app.fields[1].props.bind),'改变方向');
    assert.match(app.hud(),bad?/结果未知/:/未排队/);
    if(bad){
      await app.press('发送');await app.tick();
      assert.equal(value(app.fields[1].props.bind),'');
      assert.equal(app.requests.find(r=>r.op==='receipt').operationId,writes(app)[0].operationId);
    }
    assert.equal(writes(app).length,1);
  }
});
test('Mac 插话 · 无法直接插话时显示将排队，左转撤销不投递',async()=>{
  const app=await steeringApp();
  const prior=app.config.intercept;
  app.config.intercept=(r,reply)=>{
    if(r.op==='read'){
      reply({result:{messages:[],task:'running',latestTurnId:'round-1',steerReady:false,queueAvailable:true}});
      return true;
    }
    return prior(r,reply);
  };
  await app.tick();await app.start();await app.click();
  assert.match(app.hud(),/将排队.*按下确认/);
  assert.equal(value(app.fields[1].props.bind),'请检查');
  await app.left();await countFor(app,8);assert.deepEqual(writes(app),[]);
});

function lensCells(app) {
  return app.glasses.filter(n=>n.kind==='Text' && n.styles.width===508 &&
    typeof n.styles.fontSize?.get==='function');
}
function lensLines(app){return lensCells(app).map(n=>value(n.props.str));}
function hasSwitch(app,label){return app.phone.some(n=>n.kind==='Button' && value(n.props.label)===label);}
test('Mac 正文字号 · 四档逐字分页，三行和四行双向切换，无残影且不越界',async()=>{
 const saved=new Map(), app=await host(saved);
 let text='甲'.repeat(130);
 app.config.history=()=>[{role:'你',text}];
 await app.connect();
 for(const [size,col,rows] of [[22,20,3],[20,22,3],[18,24,4],[16,28,4],[22,20,3]]){
   const n=col*rows;
   await app.press(size+' px');
   text='甲'.repeat(n-5)+'🌙尾';
   await app.tick();
   assert.equal(lensCells(app).length,4);
   assert.equal(lensCells(app).reduce((total,node)=>total+value(node.styles.height),0),rows===4?92:90);
   const lines=lensLines(app);
   assert.deepEqual(lines.map(x=>Array.from(x).length),[col,col,col,rows===4?col:0]);
   assert.equal(lines.join(''),'你 · '+text.slice(0,-1));
   assert.ok(lensCells(app).every(c=>value(c.styles.fontSize)===size && c.props.maxLines===1 && c.styles.backgroundColor.argb===0));
   assert.ok(app.visible().includes('你 · '+text.slice(0,-1)));
   await app.press('后页');assert.deepEqual(lensLines(app),['尾','','','']);
   await app.press('前页');await app.press('只看状态');assert.deepEqual(lensLines(app),['','','','']);
   await app.press('显示正文');assert.deepEqual(lensLines(app),lines);
   assert.equal(saved.get('lensBodyPx.v1'),size);
 }
 assert.deepEqual(writes(app),[]);
});
test('Mac 正文字号 · 保留阅读位置，重启恢复，校准和语音稿保持 22 px',async()=>{
 const saved=new Map(),app=await host(saved);
 app.config.history=()=>[{role:'Codex',text:'甲'.repeat(52)+'乙'.repeat(60)+'丙'.repeat(60)+'丁'.repeat(28)}];
 await app.connect();await app.press('22 px');
 await app.press('后页');await app.press('后页');
 assert.ok(lensLines(app)[0].startsWith('丙'));
 await app.press('16 px');assert.match(app.hud(),/2 \/ 2/);
 assert.match(lensLines(app).join(''),/丙{60}/);
 const boot=await host(saved,undefined,{glassesOnly:true});
 assert.ok(lensCells(boot).every(c=>value(c.styles.fontSize)===16));
 const voice=await simulatedVoice('甲'.repeat(54)+'🌙乙',saved);
 await voice.press('校准头控');
 assert.ok(lensCells(voice).every(c=>value(c.styles.fontSize)===22));
 await voice.press('取消校准');
 await voice.click();voice.say();await voice.pause();
 assert.ok(lensCells(voice).every(c=>value(c.styles.fontSize)===22));
 assert.equal(lensLines(voice)[3],'');
 await voice.left();assert.ok(lensCells(voice).every(c=>value(c.styles.fontSize)===16));
 assert.deepEqual(writes(voice),[]);
});
test('Mac 头控开关 · 暂停保留七步设置和角度，重进不自启，点开启复用并归零',async()=>{
 const profile=savedProfile(), angles={next:9};
 const saved=new Map([['headProfile.v1',profile],['headAngles.v1',angles]]);
 const app=await host(saved,undefined,{raw:true,clock:100000});
 await app.press('眼镜');posture(app,0,0,30);
 await app.press('关闭头控');
 assert.ok(hasSwitch(app,'开启头控'));assert.equal(app.config.streaming,false);
 assert.deepEqual(saved.get('headProfile.v1'),profile);assert.deepEqual(saved.get('headAngles.v1'),angles);
 assert.equal(saved.get('headPaused.v1'),true);
 for(const visible of [false,true])app.config.visibility({target:'glasses',visible});
 await flush();assert.equal(app.config.streaming,false);
 const reopened=await host(saved,undefined,{raw:true,clock:100000});
 assert.ok(hasSwitch(reopened,'开启头控'));
 assert.equal(reopened.config.rawStarts,undefined);
 await reopened.press('开启头控');
 assert.equal(reopened.config.streaming,true);assert.ok(hasSwitch(reopened,'关闭头控'));
 assert.equal(saved.has('headPaused.v1'),false);
 assert.match(reopened.hud(),/姿态归零/);
 posture(reopened,0,0,30);assert.match(reopened.mobile(),/已归零/);
 assert.deepEqual(saved.get('headProfile.v1'),profile);assert.deepEqual(saved.get('headAngles.v1'),angles);
 assert.deepEqual(writes(reopened),[]);
});
test('Mac 头控开关 · 旧版无校准记录，开启进入第一步，取消后可再开启',async()=>{
 const app=await host(undefined,undefined,{raw:true,clock:100000});
 await app.press('眼镜');await app.press('开启头控');
 assert.match(app.hud(),/1\/7 平视/);
 await app.press('取消校准');assert.ok(hasSwitch(app,'开启头控'));
 await app.press('开启头控');assert.match(app.hud(),/1\/7 平视/);
 assert.deepEqual(writes(app),[]);
});
test('Mac 一页摘要 · 各档字号保持三行语义独立，后页完整，手机无填充符',async()=>{
 const app=await host();
 const {splitReply}=await import('./one-page.mjs');
 const details='原文'.repeat(56);
 const {summary}=splitReply('【摘要】结果仍未确认｜电压 1.5 V，纹波未测｜请复查示波器接地\n\n'+details);
 app.config.history=()=>[{role:'Codex',text:details},{role:'摘要',text:summary}];
 await app.connect();
 for(const size of [22,20,18,16]){
   await app.press(size+' px');
   assert.deepEqual(lensLines(app),['摘要 · 结果仍未确认','电压 1.5 V，纹波未测','请复查示波器接地','']);
   assert.doesNotMatch(app.mobile(),/\u200b/);
   await app.press('后页');const first=lensLines(app).join('');
   await app.press('后页');assert.equal(first+lensLines(app).join(''),'Codex · '+details);
   await app.press('前页');await app.press('前页');
 }
});

const wakePhrase='小科，小科！', wakeQuery='请检查当前进度';
const wakeControl=(app,label)=>app.phone.find(n=>n.kind==='Button' && value(n.props.label)===label);
const wakeDraft=app=>value(app.fields[1].props.bind);
const wakeRetries=app=>[...app.timeouts].filter(([,fn])=>fn.testMs>0&&fn.testMs<=1600);
const wakeResult=(id,state='completed')=>({sessionId:'mic-'+id,source:'glasses',state});
function wakeNoAudio(app) {
  assert.ok(app.starts.every(source=>source==='glasses'));
  assert.equal(app.config.audioSources,undefined,'raw audio capture must not start');
  assert.equal(app.config.frame,undefined);
  assert.ok(app.requests.every(r=>r.op!=='speech' && !('pcm' in r)),'no wake or command audio sent to Mac');
  assert.ok(app.requests.every(r=>!JSON.stringify(r).includes('小科')),'wake phrase stays on device');
}
function wakeNoSend(app) {
  wakeNoAudio(app);
  assert.deepEqual(writes(app),[]);
}
function wakeStopped(app) {
  assert.equal(app.states.size+app.errors.size,0,'speech subscriptions must be released');
  assert.equal(wakeRetries(app).length,0,'no stale wake retries');
  wakeNoSend(app);
}
async function wakeHost({profile=false,saved=new Map(),connect=true,desktopSpeech=true,task='completed'}={}) {
  if(profile)saved.set('headProfile.v1',savedProfile());
  const app=await host(saved,undefined,{clock:100000,raw:profile});
  app.config.task=task;
  app.config.latest='turn-a';
  app.config.intercept=(r,reply)=>{
    let result;
    if(r.op==='pair')result={delivery:'queue',desktopSpeech,steerAvailable:true,createAvailable:true};
    if(r.op==='read')result={messages:app.config.history(r.threadId),task:app.config.task,
      latestTurnId:app.config.latest,queueAvailable:true,queuePending:false,steerReady:true};
    if(r.op==='send')result={queued:true,queuedSubmissionId:'queued-once'};
    if(r.op==='steer')result={steered:true,turnId:r.expectedTurnId};
    if(!result)return;
    reply({result});return true;
  };
  if(connect)await app.connect();
  if(profile){posture(app,0,0,32);await flush();assert.match(app.mobile(),/已归零/);}
  await app.press('眼镜');
  assert.equal(app.active(),2);
  return app;
}
async function wakeSay(app,text) {
  app.config.transcript=text;
  await app.complete();
}
test('单次录音 · 桌面识别开或关都只用眼镜，手动结束后等待确认，左转取消',async()=>{
  for(const desktopSpeech of [false,true]) {
    const app=await wakeHost({desktopSpeech});
    app.config.transcript=wakeQuery;
    await app.click();
    await app.click();
    assert.deepEqual(app.starts,['glasses']);
    assert.deepEqual(app.finishes,['mic-1']);
    assert.equal(wakeDraft(app),wakeQuery);
    assert.match(app.hud(),/按下(?:排队|发送)/);
    await app.left();
    assert.equal(wakeDraft(app),'');
    await app.right();
    assert.match(app.hud(),/任务乙/);
    wakeStopped(app);
  }
});

test('单次录音 · 运行中看稿期间可立即插话，确认前轮次改变不得转为排队',async()=>{
  for(const changed of [false,true]){
    const app=await wakeHost({task:'running'});
    await app.click();
    app.config.transcript=wakeQuery;await app.click();
    if(changed){app.config.latest='turn-b';await app.tick();}
    await app.press('发送');
    if(changed){
      assert.equal(wakeDraft(app),wakeQuery);
      wakeNoSend(app);
    } else {
      const emitted=writes(app);
      assert.equal(emitted.length,1);
      const [request]=emitted;
      assert.deepEqual([request.op,request.expectedTurnId,request.threadId,request.text],['steer','turn-a','a',wakeQuery]);
      wakeNoAudio(app);
    }
  }
});



// Appended after wake.test. Probe only the compiled RPK through its mock
// recognizer and fake timers. No sleeps, host microphones or bridge processes.
const transitionTimers=app=>[...app.timeouts.values()].map(fn=>fn.testMs);
async function transitionFire(app,ms,advance=ms) {
  const due=[...app.timeouts].filter(([,fn])=>fn.testMs===ms);
  assert.equal(due.length,1,'expected one '+ms+'ms timer, found '+transitionTimers(app));
  const [id,tick]=due[0];
  app.timeouts.delete(id);
  app.config.clock+=advance;
  tick();
  await flush();
}
function transitionEmit(app,id,state) {
  for(const fn of [...app.states])fn(wakeResult(id,state));
}
function transitionSilence(app,id) {
  for(const fn of [...app.errors])fn({sessionId:'mic-'+id,code:'ASR_NO_SPEECH'});
}

const choiceFixture=()=>({id:'call-1',turnId:'turn-a',questions:[{title:'选哪个方案？',options:['保留','修改','放弃']}]});
async function choiceHost(prompt,task='running'){
 const app=await host();
 app.config.current=prompt;
 app.config.intercept=(r,reply)=>{
  if(r.op==='pair')reply({result:{delivery:'queue',questionMenu:true}});
  else if(r.op==='read')reply({result:{messages:app.config.history(r.threadId),task,
   latestTurnId:'turn-a',prompt:app.config.current,queueAvailable:true}});
  else return false;
  return true;
 };
 await app.connect();
 return app;
}
const answersSent=app=>app.requests.filter(r=>r.op==='answer');
test('提问只读 · 所有原本可答、独立和排队题均只读，一次按下跳过不提交不开麦',async()=>{
 for(const flags of [{},{queued:true},{blocked:'桌面独立会话'}]){
  const app=await choiceHost({...choiceFixture(),...flags});
  assert.match(app.hud(),/选哪个方案？.*只读.*1. 保留.*2. 修改.*3. 放弃/s);
  assert.doesNotMatch(app.hud(),/▶|按下选中|提交答案|确认答案/);
  await app.click();await app.tick();assert.doesNotMatch(app.hud(),/选哪个方案/);
  assert.match(app.hud(),/再按说话/);await app.turn(23,'enter',true);
  assert.deepEqual(answersSent(app),[]);assert.deepEqual(app.starts,[]);wakeNoSend(app);
 }
});
test('提问只读 · 多题和长选项只翻页，任意页面按下跳过整组',async()=>{
 const prompt=choiceFixture();
 prompt.questions.push({title:'你要几份',options:['一份','两份']});
 const app=await choiceHost(prompt);
 await app.right();await app.tick();assert.match(app.hud(),/你要几份.*一份.*两份/s);
 await app.left();assert.match(app.hud(),/选哪个方案/);await app.right();await app.click();
 assert.doesNotMatch(app.hud(),/你要几份|选哪个方案|提交答案/);
 assert.deepEqual(answersSent(app),[]);assert.deepEqual(app.starts,[]);wakeNoSend(app);
});
test('提问只读 · 跳过问题后可重开，切换任务、审批与过期状态不触发提交',async()=>{
 const app=await choiceHost(choiceFixture());
 await app.click();await app.tick();
 assert.doesNotMatch(app.hud(),/选哪个方案/);
 await app.press('重看提问');
 assert.match(app.hud(),/1\. 保留/);
 await app.click();
 app.config.current=undefined;await app.tick();
 assert.doesNotMatch(app.hud(),/提交答案/);
 await app.right();assert.match(app.hud(),/任务乙/);
 assert.deepEqual(answersSent(app),[]);
 const approval=await choiceHost(choiceFixture(),'approval');
 assert.match(approval.hud(),/等待审批/);
 assert.doesNotMatch(approval.hud(),/1\. 保留/);
 assert.deepEqual(answersSent(approval),[]);
});
test('提问只读 · 提问不覆盖草稿，熄屏时提问等唤醒后显示且不收音',async()=>{
 for(const edit of [false,true]){
  const app=await choiceHost(undefined);
  if(edit)await app.type('正在编辑');
  else await app.press('休眠');
  app.config.current=choiceFixture();await app.tick();
  if(edit){assert.equal(wakeDraft(app),'正在编辑');assert.doesNotMatch(app.hud(),/1\. 保留/);}
  else {assert.equal(app.hud(),'');await app.click();await app.tick();assert.match(app.hud(),/1\. 保留/);assert.deepEqual(app.cancels,[]);assert.deepEqual(app.starts,[]);}
  assert.deepEqual(answersSent(app),[]);wakeStopped(app);
 }
});

test('提问只读 · 签名包经真实回环 WSS 读取题目，按下跳过向 Mac 零投递', {timeout:9000},async t=>{
 const {createBridgeServer:serverForTest}=await import('./bridge-server.mjs');
 const item={type:'agentMessage',id:'call_test',questions:choiceFixture().questions,text:''};
 const inputs=[];
 const fake={async call(method,params){
  switch(method){
    case 'thread/list':return {data:[{id:'aa',name:'本地测试'}]};
    case 'thread/read':return {thread:{id:'aa',status:{type:'active',activeFlags:[]}}};
    case 'thread/turns/list':return {data:[{id:'turn-a',status:'inProgress',items:[item]}]};
    case 'thread/items/list':return {data:[{turnId:'turn-a',item}]};
    case 'thread/queue/list':return {data:[]};
    case 'turn/steer':inputs.push(params);return {turnId:'turn-a'};
    default:throw Error('unexpected operation');
  }
 }};
 const server=await serverForTest(fake,{delivery:'queue'});
 t.after(()=>server.close());
 const app=await host(new Map(),server);
 app.config.scan={text:[endpoint,server.fingerprint,server.token].join('|')};
 await app.press('扫码配对');
 const until=async test=>{for(let n=0;n<120;n++){if(test())return;await delay(10);}assert.fail('界面未按期刷新');};
 await until(()=>app.hud().includes('1. 保留'));
 await app.click();await app.tick();await delay(100);
 assert.doesNotMatch(app.hud(),/按下跳过|1. 保留/);assert.equal(inputs.length,0);assert.deepEqual(app.starts,[]);
 assert.deepEqual(answersSent(app),[]);
});

test('单次录音 · 静态页面连续 500 次同步和相同尺寸通知不重复绘制，100 次刷新只留一次在途请求',async t=>{
 const app=await wakeHost();
 app.resize(393,846);await app.tick();
 const before=app.config.updates;
 for(let i=0;i<500;i++){
  app.resize(393,846);await app.tick();
 }
 t.diagnostic('500 次重复通知产生 '+(app.config.updates-before)+' 次状态写入');
 assert.equal(app.config.updates,before);
 let count=0,done;
 const intercept=app.config.intercept;
 app.config.intercept=(r,reply)=>{
  if(r.op==='list'){count++;done=()=>reply({result:app.config.threads});return true;}
  return intercept(r,reply);
 };
 for(let i=0;i<100;i++)await app.press('刷新');
 assert.equal(count,1);assert.equal(app.timeouts.size,1);
 done();await flush();assert.equal(app.timeouts.size,0);
 assert.match(app.hud(),/任务甲/);
});

const notice=app=>value(app.glasses.find(n=>n.kind==='Text' && n.styles.height===52).props.str);
const activity=(app,id,text,source='glasses')=>{
 for(const cb of [...app.config.results])cb({...wakeResult(id),source,text,isFinal:false,revision:1,segmentId:'r'});
};
test('单次录音 · 彻底移除语音唤醒，休眠无收音，拨轮唤起后仅录正文',async()=>{
 assert.doesNotMatch(source,/小科|小可小可|熄屏并监听|语音唤醒|同音兼容|预览下一句|reconcileWake/);
 const app=await wakeHost();await app.press('休眠');
 for(let i=0;i<8;i++)await app.tick();
 assert.equal(app.hud(),'');assert.deepEqual(app.starts,[]);
 await app.click();assert.deepEqual(app.starts,[]);app.config.clock+=500;await app.click();assert.deepEqual(app.starts,['glasses']);assert.match(app.hud(),/请说话/);
 await app.left();wakeStopped(app);
});
test('单次录音 · 运行转完成时保持全黑，按下唤醒后显示五秒任务条且不收音',async()=>{
 const app=await wakeHost({task:'running'});
 await app.press('休眠');app.config.task='completed';await app.tick();app.push('turn/completed','a');await flush();
 assert.equal(notice(app),'');assert.equal(app.hud(),'');
 await app.click();assert.equal(notice(app),'完成：任务甲');assert.deepEqual(app.starts,[]);
 await transitionFire(app,5000);assert.equal(notice(app),'');await app.tick();
 assert.equal(notice(app),'');assert.deepEqual(app.starts,[]);wakeStopped(app);
});
test('单次录音 · 启动历史、失败、中断、等待输入、空闲均不报完成',async()=>{
 const app=await wakeHost();assert.equal(notice(app),'');await app.tick();assert.equal(notice(app),'');
 for(const code of ['failed','interrupted','input','idle']){
   app.config.task='running';await app.tick();app.config.task=code;app.push('turn/completed','a');await flush();
   assert.equal(notice(app),'');
 }
});
test('单次录音 · 非当前任务推送核对状态，连续两条依次显示，拨轮可立即操作',async()=>{
 const app=await wakeHost({task:'running'});app.config.task='completed';
 app.push('turn/completed','b');await flush();
 assert.equal(notice(app),'完成：任务乙');
 assert.equal(app.requests.at(-1).choices,undefined);
 await app.tick();assert.equal(notice(app),'完成：任务乙');
 await transitionFire(app,5000);assert.equal(notice(app),'完成：任务甲');
 await app.click();assert.equal(notice(app),'');assert.match(app.hud(),/请说话/);
 await app.left();wakeStopped(app);
});
test('单次录音 · 切换会话后仍检查前一个运行任务，完成提示可关闭并持久化',async()=>{
 const saved=new Map(),app=await wakeHost({task:'running',saved});
 await app.right();assert.match(app.hud(),/任务乙/);
 const orig=app.config.intercept;
 app.config.intercept=(r,reply)=>{
   if(r.op==='read'&&r.threadId==='a'){reply({result:{messages:[],task:'completed',latestTurnId:'turn-a'}});return true;}
   return orig(r,reply);
 };
 await app.tick();assert.equal(notice(app),'完成：任务甲');assert.match(app.hud(),/任务乙/);
 await app.press('完成提示 · 开');assert.equal(notice(app),'');assert.equal(saved.get('completionBanner.v1'),false);
 const next=await wakeHost({saved,task:'running'});next.config.task='completed';await next.tick();
 assert.equal(notice(next),'');assert.ok(wakeControl(next,'完成提示 · 关'));
});
test('单次录音 · 录音和草稿确认时延迟提示，取消后显示完成条且不发送',async()=>{
 const app=await wakeHost({task:'running'});await app.click();app.config.task='completed';await app.tick();
 assert.equal(notice(app),'');await app.click();await app.tick();assert.equal(notice(app),'');
 await app.left();await app.tick();assert.equal(notice(app),'完成：任务甲');wakeNoSend(app);
});
test('单次录音 · 已完成历史的迟到推送和断线重连不会重复亮屏',async()=>{
 const app=await wakeHost();app.push('turn/completed','a');await flush();assert.equal(notice(app),'');
 app.config.latest='turn-new';app.config.task='running';await app.tick();
 app.config.task='completed';await app.tick();assert.match(notice(app),/完成：/);
 app.drop();await flush();assert.equal(notice(app),'');
 await app.connect();app.push('turn/completed','a');await flush();assert.equal(notice(app),'');
 assert.equal(app.starts.length,0);
});
test('单次录音 · 后台任务读取超时不切断正在使用的会话，不影响现有录音',async()=>{
 const app=await wakeHost();const original=app.config.intercept;
 app.config.intercept=(r,reply)=>(r.op==='read'&&r.threadId==='b')||original(r,reply);
 await app.click();app.push('turn/completed','b');await flush();
 await transitionFire(app,25000);assert.equal(notice(app),'');
 assert.equal(app.cancels.length,0);app.config.transcript='仍可以录音';await app.click();
 assert.equal(wakeDraft(app),'仍可以录音');await app.left();wakeStopped(app);
});
test('单次录音 · 提示条与对话分层，自动熄屏隐藏提示，超长任务名只占一行',async()=>{
 const app=await wakeHost({task:'running',connect:false});
 app.config.threads[0].title='验证项目名称🌙'.repeat(6);
 await app.connect();app.config.task='completed';await app.tick();
 const text=notice(app);assert.ok(Array.from(text).length<=20);assert.match(text,/^完成：.+…$/);
 const root=app.glasses.find(n=>n.kind==='Stack');
 assert.deepEqual(root.children.map(n=>n.kind),['Column','Text','Text']);
 assert.equal(root.children[1].props.maxLines,1);
 assert.equal(value(root.children[0].children[0].styles.opacity),0);
 await app.fire(30000);assert.equal(notice(app),'');assert.equal(app.hud(),'');
 assert.equal(notice(app),'');assert.equal(app.hud(),'');
 assert.equal(value(root.children[0].children[0].styles.opacity),1);
});
test('单次录音 · 没有眼镜源、没有识别配置、实际手机源均不自动切换麦克风',async()=>{
 for(const invalid of [{sources:['phone']},{available:false},{actualSource:'phone'}]){
  const app=await wakeHost();Object.assign(app.config,invalid);await app.click();
  assert.equal(app.starts.length,invalid.actualSource?1:0);
  assert.equal(app.config.results.size,0);assert.equal(wakeDraft(app),'');wakeStopped(app);
 }
});
test('单次录音 · 原生启动未返回时退出，不接受迟到会话，不重复开麦',async()=>{
 const app=await wakeHost(),gate=Promise.withResolvers();app.config.beforeStartReturns=()=>gate.promise;
 await app.click();await app.left();gate.resolve();await flush();
 assert.deepEqual(app.cancels,['mic-1']);assert.equal(app.config.results.size,0);
 assert.equal(app.timeouts.size,0);wakeStopped(app);
});
const phraseEvent=(app,text,overrides={})=>{
 for(const listener of [...app.config.results])listener({sessionId:'mic-1',source:'glasses',segmentId:'p1',revision:1,text,isFinal:false,...overrides});
};
test('单次录音 · 旧续录偏好不生效，提前结束时只取一次稿，拨轮立即发',async()=>{
 const app=await wakeHost({saved:new Map([['manualAppend.v1',true],['dictationPause.v1',{enabled:true,seconds:8}]])});
 assert.doesNotMatch(source,/手动续录|延时续录|补录|manualAppend|dictationPause|请继续说/);
 await app.click();await wakeSay(app,'只有一句');
 assert.deepEqual(app.starts,['glasses']);assert.equal(wakeDraft(app),'只有一句');
 assert.equal(app.config.results.size,0);
 assert.match(app.hud(),/按下(?:排队|发送)/);await app.click();expectWrite(app,'send','a','只有一句');
 assert.equal(app.starts.length,1);
});
test('单次录音 · 5、10、15、20 秒固定上限持久化，多次出字不重置倒计时',async()=>{
 for(const n of [5,10,15,20]){
   const saved=new Map(),first=await wakeHost({saved});
   await first.press(n+' 秒');
   assert.equal(saved.get('singleRecordingLimit.v1'),n);
   const app=await wakeHost({saved});await app.click();assert.ok(app.hud().includes(n+' 秒后停止'));
   const timer=()=>[...app.timeouts].find(([,fn])=>fn.testMs===n*1000)?.[0];
   const id=timer();assert.ok(id);
   for(let i=1;i<n;i++){
    app.config.clock+=900;phraseEvent(app,'内容'+i,{revision:i});
    await transitionFire(app,100);await app.fire(250);assert.equal(id,timer());
    assert.ok(app.hud().includes((n-i)+' 秒后停止'));
    assert.equal(wakeDraft(app),'');wakeNoSend(app);
   }
   app.config.transcript='最终字句';await transitionFire(app,n*1000,1000);
   assert.equal(wakeDraft(app),'最终字句');assert.deepEqual(app.starts,['glasses']);assert.deepEqual(app.finishes,['mic-1']);
   assert.match(app.hud(),/按下(?:排队|发送)/);assert.doesNotMatch(app.hud(),/秒后停止/);
   await app.left();wakeStopped(app);
 }
});
test('单次录音 · 流式修订按段替换，手机镜片同时刷新，快照与终稿严格分离',async()=>{
 const saved=new Map(),app=await wakeHost({saved});
 app.config.capHook=async()=>({available:true,sources:['glasses'],streaming:true,maxDurationMs:14000});
 await app.press('检测语音');assert.match(app.visible(),/支持流式识别/);assert.equal(app.starts.length,0);
 await app.click();assert.match(app.hud(),/14 秒后停止/);
 phraseEvent(app,'旧稿');phraseEvent(app,'新稿',{revision:3,isFinal:true});
 phraseEvent(app,'过期',{revision:2});phraseEvent(app,'后段',{segmentId:'p2'});
 phraseEvent(app,'别的麦克风',{revision:4,source:'phone'});
 phraseEvent(app,'上次会话',{sessionId:'mic-0',revision:5});
 await transitionFire(app,100);
 assert.match(app.hud(),/新稿后段/);assert.match(app.visible(),/新稿后段/);
 assert.doesNotMatch(app.mobile(),/过期|别的麦克风|上次会话|旧稿/);
 assert.equal(wakeDraft(app),'');assert.equal(app.finishes.length,0);wakeNoSend(app);
 await app.tick();assert.match(app.hud(),/新稿后段/);
 await wakeSay(app,'校正终稿');assert.equal(wakeDraft(app),'校正终稿');assert.doesNotMatch(app.mobile(),/新稿后段/);
 await countFor(app,6);wakeNoSend(app);await app.click();expectWrite(app,'send','a','校正终稿');
 assert.doesNotMatch(JSON.stringify([app.requests,[...saved]]),/新稿|后段|旧稿/);
});
test('单次录音 · 整段识别明确提示限制，无中间稿时不模拟文字',async()=>{
 const app=await wakeHost();app.config.capHook=async()=>({available:true,sources:['glasses'],streaming:false,maxDurationMs:20000});
 await app.press('检测语音');assert.match(app.visible(),/只在录音结束后出字/);
 await app.click();assert.equal(wakeDraft(app),'');assert.doesNotMatch(app.hud(),/测试语音/);
 await wakeSay(app,'真正的终稿');assert.equal(wakeDraft(app),'真正的终稿');await app.left();wakeStopped(app);
});
test('单次录音 · 早到中间稿等待会话和 recording 确认，左转后迟到事件无效',async()=>{
 const app=await wakeHost();app.config.startState='starting';app.config.state='starting';
 app.config.beforeStartReturns=()=>{phraseEvent(app,'先到');phraseEvent(app,'不相关',{sessionId:'mic-other'});};
 await app.click();assert.doesNotMatch(app.mobile(),/先到|不相关/);assert.ok(!transitionTimers(app).includes(20000));
 transitionEmit(app,1,'recording');await flush();await transitionFire(app,100);
 assert.match(app.hud(),/先到/);assert.doesNotMatch(app.mobile(),/不相关/);
 const stale=[...app.config.results][0];await app.left();
 stale({sessionId:'mic-1',source:'glasses',segmentId:'p1',revision:2,text:'迟到'});
 assert.doesNotMatch(app.mobile(),/先到|迟到/);assert.equal(app.config.results.size,0);
 assert.equal(wakeDraft(app),'');assert.equal(app.timeouts.size,0);wakeStopped(app);
});
test('单次录音 · 无声、出错、断线、隐藏和手机编辑均不提交中间稿或重新开麦',async()=>{
 for(const how of ['silent','bad','drop','hide','edit','stop']){
  const app=await wakeHost();await app.click();phraseEvent(app,'敏感临时文字');await transitionFire(app,100);
  if(how==='silent')transitionSilence(app,1);
  if(how==='bad'){app.config.finishSource='phone';await wakeSay(app,'错误声源');}
  if(how==='hide')app.config.visibility({target:'glasses',visible:false});
  if(how==='drop')app.drop();
  if(how==='edit'){await app.type('手机改写');await wakeSay(app,'不应覆盖');}
  if(how==='stop')await app.left();
  await flush();await countFor(app,30);
  assert.equal(app.config.results.size,0);assert.equal(app.starts.length,1);assert.doesNotMatch(app.mobile(),/敏感临时文字/);
  assert.equal(wakeDraft(app),how==='edit'?'手机改写':'');wakeStopped(app);
 }
});
test('单次录音 · 只看状态时也能看实时尾部，结束即恢复，快速修订只有一个刷新计时器',async()=>{
 const app=await wakeHost();await app.press('只看状态');await app.click();
 for(let i=1;i<=500;i++)phraseEvent(app,'前文'+'测'.repeat(80)+'末尾'+i,{revision:i});
 assert.equal(transitionTimers(app).filter(ms=>ms===100).length,1);await transitionFire(app,100);
 assert.equal(hudRows(app).join('').length,60);assert.match(hudRows(app).join(''),/末尾500/);
 assert.doesNotMatch(app.hud(),/前文/);await app.left();assert.deepEqual(hudRows(app),['','','']);wakeStopped(app);
});
test('单次录音 · 右转头录音，出稿后右转头不追加，点头仅提交最终稿一次',async()=>{
 const app=await calibrated(true);app.hold(0,40);app.shake(-1);await flush();
 assert.equal(app.starts.length,1);await wakeSay(app,'头控确认');
 app.hold(0,40);app.shake(-1);await flush();assert.equal(app.starts.length,1);wakeNoSend(app);
 app.hold(0,25);await countFor(app,8);wakeNoSend(app);
 app.hold(0,15);app.hold(-12,6);app.hold(0,10);await flush();
 assert.deepEqual(app.sends(),[['a','头控确认']]);
});
async function localHost({wrong=false,differentMac=false,format,real,available=true,task='completed',saved=new Map(),state,receipt,createAvailable=false,macOutbox=false}={}){
 const app=await host(saved,undefined,{clock:100000,localMic:true,consentCert:(differentMac?'3':'2').repeat(64)});
 app.config.voiceState=state;
 const ip='10.8.7.6',cert=(differentMac?'3':'2').repeat(64);
 if(wrong)app.config.onGrant=()=>{throw {code:'TLS_ERROR'};};
 if(!wrong)app.config.scan={text:['wss://'+ip+':7446/codex',cert,'T'.repeat(32)].join('|')};
 app.config.glassesFormat=format;
 app.config.intercept=(r,reply)=>{
   if(r.op==='pair')reply({result:{desktopSpeech:available,summaryToggle:true,delivery:'queue',steerAvailable:true,createAvailable,macOutbox,questionMenu:macOutbox}});
   else if(r.op==='read')reply({result:{task,latestTurnId:'turn-a',messages:[],queueAvailable:true,steerReady:true,...app.config.voiceState}});
   else if(r.op==='speech'){
    if(real)real(r).then(result=>reply({result}),e=>reply({error:e.message}));
    else reply({result:r.action==='start'?{ok:true,continuous:true}:r.action==='finish'?{text:'整段终稿'}:r.action==='chunk'&&r.preview?{ok:true,partial:'临时预览'}:{ok:true}});
   }
   else if(r.op==='receipt' && receipt)reply({result:receipt});
   else if(r.op==='send')reply({result:{queued:true,queuedSubmissionId:'test'}});
   else if(r.op==='steer')reply({result:{steered:true,turnId:'turn-a'}});
   else return false;
   return true;
 };
 if(wrong)await app.press('扫码配对');else await app.connect();
 app.feed=bytes=>app.config.frame({...app.config.audioSources[0],epoch:7,bytes:[...bytes]});
 app.advance=async n=>{app.config.clock+=n;await app.fire(100);};
 app.audioActions=()=>app.requests.filter(r=>r.op==='speech'&&r.action!=='chunk').map(r=>r.action);
 return app;
}
test('单次录音 · 14.9 秒停顿后接着说，最后连续静音 15 秒才收尾',async()=>{
 const app=await localHost();await app.click();assert.deepEqual(app.starts,[]);assert.equal(app.config.audioSources[0].kind,'glasses');
 app.feed(spoken(4800));await flush();await transitionFire(app,100);
 assert.match(app.hud(),/临时预览/);assert.equal(wakeDraft(app),'');assert.deepEqual(writes(app),[]);
 for(let i=0;i<5;i++){
   await app.advance(i===0?14800:14900);assert.match(app.hud(),/静音 1 秒后停/);assert.deepEqual(app.audioActions(),['start']);
   app.feed(spoken(4800));await flush();await app.advance(0);assert.match(app.hud(),/眼镜录音中/);assert.doesNotMatch(app.hud(),/剩/);
 }
 await app.advance(14900);assert.deepEqual(app.audioActions(),['start']);await app.advance(100);
 assert.deepEqual(app.audioActions(),['start','finish']);assert.equal(wakeDraft(app),'整段终稿');
 assert.doesNotMatch(app.hud(),/临时预览/);assert.deepEqual(writes(app),[]);
 await app.click();expectWrite(app,'send','a','整段终稿');
});
test('单次录音 · 本地转写无声或恒定直流 15 秒停止，不识别不提交',async()=>{
 for(const dc of [false,true]){
  const app=await localHost();await app.click();if(dc)app.feed(Buffer.alloc(9600,9));
  await app.advance(14900);assert.deepEqual(app.audioActions(),['start']);await app.advance(100);
  assert.deepEqual(app.audioActions(),['start','cancel']);assert.match(app.hud(),/没有听到/);
  assert.equal(wakeDraft(app),'');assert.deepEqual(writes(app),[]);
 }
});
test('单次录音 · 持续语音超过一分钟后手动结束或按设置静音停止，不重开',async()=>{
 for(const manual of [false,true]){
  const app=await localHost();await app.press('眼镜');await app.press('10 秒');await app.press('会话');await app.click();
  for(let i=0;i<260;i++){app.feed(spoken(3840));await flush();await app.advance(240);}
  assert.deepEqual(app.audioActions(),['start']);assert.match(app.hud(),/眼镜录音中/);
  if(manual)await app.click();else {await app.advance(9759);assert.match(app.hud(),/静音 1 秒/);await app.advance(1);}
  assert.deepEqual(app.audioActions(),['start','finish']);assert.equal(wakeDraft(app),'整段终稿');
  assert.equal(app.requests.filter(r=>r.action==='chunk').length,260);
  assert.equal(app.config.frame,undefined);await app.left();assert.deepEqual(writes(app),[]);
 }
});
test('单次录音 · 本地采用 48 kHz 双声道眼镜，转为 16 kHz 单声道，插话保留原轮',async()=>{
 const app=await localHost({format:{sampleRate:48000,channels:2,format:'pcm_s16le'},task:'running'});
 await app.click();const b=Buffer.alloc(48000*4);
 for(let i=0;i<b.length;i+=4)b.writeInt16LE(Math.round(11000*Math.sin(i/70)),i);
 app.feed(b);await app.click();
 const rpc=app.requests.filter(r=>r.op==='speech');
 assert.equal(rpc[0].sampleRate,16000);
 assert.equal(rpc.filter(r=>r.action==='chunk').reduce((n,r)=>n+Buffer.from(r.pcm,'base64').length,0),32000);
 assert.match(app.hud(),/按下插话/);await countFor(app,35);assert.deepEqual(writes(app),[]);await app.click();
 assert.equal(writes(app).length,1);assert.equal(writes(app)[0].expectedTurnId,'turn-a');
});
test('单次录音 · 本地取消、退后台、断线均停止采集，延迟回调不生成草稿',async()=>{
 for(const action of ['cancel','drop','hide']){
   const app=await localHost();await app.click();const stale=app.config.frame;app.feed(spoken(5000));await flush();
   if(action==='cancel')await app.left();
   if(action==='drop')app.drop();
   if(action==='hide')app.config.visibility({target:'glasses',visible:false});
   await flush();const n=app.requests.length;
   stale({...app.config.audioSources[0],epoch:7,bytes:[...spoken()]});await flush();
   assert.equal(app.config.frame,undefined);assert.equal(n,app.requests.length);assert.equal(wakeDraft(app),'');
   assert.doesNotMatch(app.mobile(),/临时预览/);assert.deepEqual(writes(app),[]);
 }
});
test('单次录音 · 不向其他电脑传输，转写不可用不降级，手机源不能采集',async()=>{
 for(const opts of [{wrong:true},{available:false},{format:{kind:'phone'}}]){
  const app=await localHost(opts);await app.click();assert.deepEqual(app.starts,[]);assert.equal(app.config.audioSources,undefined);
  assert.deepEqual(app.audioActions(),[]);assert.deepEqual(writes(app),[]);
 }
});
test('单次录音 · 本地与雷鸟仅手动切换，录音期间不得切换',async()=>{
 const app=await localHost();await app.press('眼镜');await app.press('雷鸟识别');await app.click();
 assert.deepEqual(app.starts,['glasses']);await app.left();await app.press('眼镜');await app.press('Mac 本地');await app.click();
 assert.deepEqual(app.audioActions(),['start']);await app.press('眼镜');await app.press('雷鸟识别');assert.match(app.visible(),/先结束录音/);
 await app.left();assert.deepEqual(writes(app),[]);
});
test('单次录音 · 回复与预览并列；中途完成或出稿时完成，只有主动确认才发同会话新消息',async()=>{
 for(const phase of ['record','review']){
  const app=await localHost({task:'running'});
  await app.click();app.feed(spoken(4800));await flush();await transitionFire(app,100);
  if(phase==='review')await app.click();
  app.config.voiceState={task:'completed',messages:[{role:'Codex',text:'刚刚完成的回复'}]};
  await app.tick();
  if(phase==='record'){
   assert.match(app.hud(),/刚刚完成的回复[\s\S]*临时预览/);
   assert.match(app.mobile(),/刚刚完成的回复/);assert.match(app.mobile(),/临时预览/);
   assert.equal(wakeDraft(app),'');await app.click();
  }
  assert.match(app.hud(),/本轮已完成 · 按下发新消息/);await countFor(app,28);
  assert.deepEqual(writes(app),[]);assert.equal(wakeDraft(app),'整段终稿');await app.click();
  expectWrite(app,'send','a','整段终稿');assert.equal(writes(app)[0].expectedTurnId,'turn-a');
  assert.equal(writes(app)[0].requireIdle,true);
 }
});
test('单次录音 · 已换轮、队列非空、审批或中断不可改投',async()=>{
 for(const state of [{latestTurnId:'other'},{queuePending:true},{task:'approval'},{task:'interrupted'},{task:'failed'}]){
  const app=await localHost({task:'running'});await app.click();app.feed(spoken(4800));await flush();
  app.config.voiceState={task:'completed',...state};
  await app.tick();await app.click();await countFor(app,10);await app.click();
  assert.deepEqual(writes(app),[]);assert.equal(wakeDraft(app),'整段终稿');await app.left();assert.equal(wakeDraft(app),'');
 }
});
test('提问只读 · 录音中显示题目，停录后跳过题目，原语音稿仍保留且不自动发',async()=>{
 const app=await localHost({task:'running'});await app.click();app.feed(spoken(4800));await flush();await transitionFire(app,100);
 app.config.voiceState={task:'input',prompt:choiceFixture()};await app.tick();
 assert.match(app.hud(),/提问 · 选哪个方案[\s\S]*临时预览/);assert.deepEqual(app.audioActions(),['start']);
 await app.click();assert.match(app.hud(),/1\. 保留/);assert.deepEqual(answersSent(app),[]);
 await countFor(app,30);await app.right();await app.click();await app.click();
 assert.deepEqual(answersSent(app),[]);await app.tick();await countFor(app,30);
 assert.equal(wakeDraft(app),'整段终稿');assert.deepEqual(writes(app),[]);await app.left();
});
const queuedHost=(saved=new Map(),state={},receipt)=>localHost({task:'running',saved,state:{steerReady:false,...state},receipt});
const popupText=app=>value(app.glasses.find(n=>n.kind==='Stack').children.at(-1).props.str);
async function localSentence(app){
 await app.click();app.feed(spoken(4800));await flush();await app.click();
}
test('单次录音 · 无法插话会提前提示，手机或拨轮确认后排队，左转取消',async()=>{
 for(const method of ['phone','wheel','cancel']){
  const saved=new Map(),app=await queuedHost(saved);
  assert.match(app.hud(),/无法插话 · 将排队/);
  await localSentence(app);
  assert.match(app.hud(),/将排队 · 按下确认/);
  assert.equal(saved.get('pendingSpeech.v1').text,'整段终稿');
  await countFor(app,32);assert.deepEqual(writes(app),[]);
  if(method==='wheel')await app.click();else if(method==='cancel')await app.left();else await app.press('发送');
  await countFor(app,7);
  assert.ok(!saved.has('pendingSpeech.v1'));
  if(method==='cancel'){assert.deepEqual(writes(app),[]);continue;}
  expectWrite(app,'send','a','整段终稿');
  const r=writes(app)[0];assert.equal(r.requireIdle,false);
  assert.equal(popupText(app),'现在正在排队');assert.match(app.mobile(),/现在正在排队/);
  await transitionFire(app,4000);assert.equal(popupText(app),'');
  app.config.voiceState={latestTurnId:'b',recentTurns:[{id:'b',userClientIds:['not-ours']}]};await app.tick();assert.equal(popupText(app),'');
  app.config.voiceState.recentTurns[0].userClientIds=[r.operationId];await app.tick();
  assert.match(popupText(app),/发送成功/);assert.match(app.mobile(),/发送成功/);
  await transitionFire(app,4000);await app.tick();assert.equal(popupText(app),'');
 }
});
test('单次录音 · 优先插话，明确拒绝才改排队，未知、过期、断线不改投',async()=>{
 for(const action of ['steer','reject','uncertain','timeout','expired','rejectThenBusy']){
  const saved=new Map(),app=await localHost({task:'running',saved});
  const normal=app.config.intercept;
  app.config.intercept=(r,reply)=>{
   if(r.op==='steer' && action!=='steer'){
    if(action==='timeout'){app.drop();return true;}
    if(action==='rejectThenBusy')app.config.voiceState={queuePending:true};
    reply(action==='uncertain'?{error:'回执异常',uncertain:true}:{error:action==='expired'?'当前轮次已结束或已变化，未插话，草稿已保留':'当前 Mac 无法向此任务插话，未排队，草稿已保留'});return true;
   }
   return normal(r,reply);
  };
  await localSentence(app);await countFor(app,32);assert.deepEqual(writes(app),[]);await app.click();await flush();
  assert.deepEqual(writes(app).map(x=>x.op),action==='reject'?['steer','send']:['steer']);
  if(action==='steer'){assert.match(popupText(app),/发送成功 · 已插话/);continue;}
  if(action==='reject'){assert.equal(popupText(app),'现在正在排队');assert.notEqual(writes(app)[0].operationId,writes(app)[1].operationId);continue;}
  assert.equal(wakeDraft(app),'整段终稿');
  if(['timeout','uncertain'].includes(action)){
    assert.match(popupText(app),/结果待核对/);
    assert.equal(saved.get('pendingSpeech.v1').id,writes(app)[0].operationId);
  }else assert.match(popupText(app),/失败|未排队/);
 }
});
test('单次录音 · 队列已占用或发出失败保留一份文字，重启不自动发送，取消清理',async()=>{
 for(const pending of [false,true]){
  const saved=new Map(),app=await queuedHost(saved,{queuePending:pending});
  const normal=app.config.intercept;
  app.config.intercept=(r,reply)=>{
    if(r.op==='send'){reply({error:'已有消息排队，请等桌面端接收'});return true;}
    return normal(r,reply);
  };
  await localSentence(app);await countFor(app,32);assert.deepEqual(writes(app),[]);await app.click();
  assert.equal(writes(app).length,pending?0:1);assert.equal(wakeDraft(app),'整段终稿');
  if(!pending)assert.match(popupText(app),/发送失败/);
  const cached=saved.get('pendingSpeech.v1');
  assert.equal(cached.text,'整段终稿');assert.equal(cached.id,undefined);assert.equal(cached.thread,'a');
  assert.equal(cached.pcm,undefined);
  const other=await localHost({saved,differentMac:true});assert.equal(wakeDraft(other),'');
  const next=await queuedHost(saved);assert.equal(wakeDraft(next),'整段终稿');
  await countFor(next,35);assert.deepEqual(writes(next),[]);
  await next.left();assert.equal(wakeDraft(next),'');assert.ok(!saved.has('pendingSpeech.v1'));
 }
});
test('单次录音 · 未知回执重开只核对原操作，收到回执不再投递',async()=>{
 const saved=new Map(),app=await queuedHost(saved);
 const normal=app.config.intercept;
 app.config.intercept=(r,reply)=>{
  if(r.op==='send'){reply({error:'未知',uncertain:true});return true;}
  return normal(r,reply);
 };
 await localSentence(app);await app.click();
 const id=writes(app)[0].operationId;
 const next=await queuedHost(saved,{}, {state:'done',result:{queued:true,queuedSubmissionId:'receipt'}});
 assert.equal(next.requests.find(r=>r.op==='receipt').operationId,id);assert.equal(wakeDraft(next),'');assert.deepEqual(writes(next),[]);
 assert.ok(!saved.has('pendingSpeech.v1'));assert.equal(popupText(next),'现在正在排队');
});
test('单次录音 · 排队前重新读取，轮次变化、审批、队列占用时不再提交',async()=>{
 for(const blocked of [{latestTurnId:'other'},{task:'approval'},{queuePending:true},{task:'completed'}]){
  const app=await queuedHost();await localSentence(app);app.config.voiceState={steerReady:false,...blocked};await app.click();
  assert.equal(wakeDraft(app),'整段终稿');assert.deepEqual(writes(app),[]);assert.match(popupText(app),/未排队/);
 }
});

test('单次录音 · 队列确认前同轮重新可插话，优先插话且仅写一次',async()=>{
 const app=await queuedHost();await localSentence(app);
 app.config.voiceState={steerReady:true};await app.click();
 assert.deepEqual(writes(app).map(r=>r.op),['steer']);assert.match(popupText(app),/发送成功 · 已插话/);
});
test('单次录音 · 离开原任务后仍可核对队列送达，关闭完成提示不影响结果条',async()=>{
 const saved=new Map([['completionBanner.v1',false]]);
 const app=await queuedHost(saved);await localSentence(app);await app.click();
 const id=writes(app)[0].operationId;await transitionFire(app,4000);
 await app.right();assert.match(app.hud(),/任务乙/);
 app.config.voiceState={latestTurnId:'new',recentTurns:[{id:'new',userClientIds:[id]}]};
 await app.tick();assert.match(popupText(app),/发送成功 · 任务甲/);assert.match(app.hud(),/任务乙/);
});
async function durableHost(state={},saved=new Map(),macState='waiting'){
 const app=await localHost({macOutbox:true,state,saved});
 const normal=app.config.intercept;
 app.config.intercept=(r,reply)=>{
  if(r.op==='deliver'){
   const entry={operationId:r.operationId,state:macState,at:app.config.clock};
   app.config.voiceState.outbox=[entry];reply({result:{mac:entry}});return true;
  }
  return normal(r,reply);
 };
 app.outgoing=()=>app.requests.filter(r=>['send','steer','deliver','answer'].includes(r.op));
 return app;
}
test('单次录音 · 录制前空闲，录音中或看稿时启动任务，更新确认提示并保留原文',async()=>{
 for(const phase of ['record','review','wire']){
  const saved=new Map(),app=await durableHost({},saved);
  await app.click();app.feed(spoken(4800));await flush();
  if(phase!=='record'){await app.click();await countFor(app,4);assert.equal(saved.get('pendingSpeech.v1').text,'整段终稿');}
  app.config.voiceState={task:'running',latestTurnId:'new',steerReady:false,queuePending:true};
  if(phase!=='wire')await app.tick();
  if(phase==='record')await app.click();
  assert.doesNotMatch(app.hud(),/清空后重新输入/);
  if(phase!=='wire'){assert.match(app.hud(),/将排队/);await countFor(app,4);assert.equal(app.outgoing().length,0);}
  await countFor(app,32);assert.equal(app.outgoing().length,0);await app.click();
  assert.equal(app.outgoing().length,1);const r=app.outgoing()[0];
  assert.deepEqual([r.op,r.threadId,r.text,r.confirmed],['deliver','a','整段终稿',true]);
  assert.equal(r.expectedTurnId,phase==='wire'?undefined:'new');
  assert.match(popupText(app),/Mac 已缓存/);assert.equal(wakeDraft(app),'');assert.equal(saved.has('pendingSpeech.v1'),false);
  app.config.voiceState.outbox[0].state='queued';await app.tick();assert.equal(popupText(app),'现在正在排队');
  app.config.voiceState.outbox[0].state='delivered';await app.tick();assert.match(popupText(app),/发送成功/);
  await countFor(app,30);assert.equal(app.outgoing().length,1);
 }
});
test('单次录音 · Mac 待发箱只接收确认终稿，左转取消或正在录音都不上传草稿',async()=>{
 const app=await durableHost({task:'running',steerReady:true},new Map(),'steered');
 await localSentence(app);await app.left();assert.equal(app.outgoing().length,0);
 await localSentence(app);await app.click();assert.match(popupText(app),/发送成功 · 已插话/);
 assert.equal(app.outgoing().length,1);assert.equal(app.outgoing()[0].expectedTurnId,'turn-a');
});
test('提问只读 · 已在桌面等待回答时不排队提交，保留语音稿，不被排队通知抢占',async()=>{
 for(const blocked of [undefined,'答案在队列 · 请在 Mac 点引导']){
  const app=await durableHost({task:'running'});
  await app.click();app.feed(spoken(4800));await flush();
  app.config.voiceState={task:'input',prompt:{...choiceFixture(),queued:!blocked,blocked},
   outbox:[{operationId:'other',state:'waiting',at:100000}]};
  await app.tick();await app.click();
  assert.match(app.hud(),/按下跳过/);assert.equal(popupText(app),'');
  for(let i=0;i<3;i++){await app.tick();await app.click();}
  await countFor(app,20);assert.equal(wakeDraft(app),'整段终稿');
  assert.equal(app.outgoing().length,0);
 }
});
test('提问只读 · 桌面短题无光标，按下立即返回，语音独立投递',async()=>{
 const ask={...choiceFixture(),blocked:'桌面独立会话 · 请在 Mac 原提问作答'};
 const app=await durableHost({task:'input',prompt:ask});
 assert.match(app.hud(),/只读/);assert.match(app.hud(),/按下跳过 · 8秒收起/);
 assert.match(app.hud(),/待 Mac 处理/);assert.doesNotMatch(app.hud(),/▶/);
 assert.match(app.hud(),/转动切任务/);
 await app.click();assert.doesNotMatch(app.hud(),/▶ /);assert.match(app.hud(),/再按说话/);
 await app.click();await app.tick();assert.deepEqual(app.audioActions(),[]);
 app.config.clock+=500;
 await localSentence(app);assert.equal(wakeDraft(app),'整段终稿');assert.equal(app.outgoing().length,0);
 await app.click();assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
});
test('提问只读 · 只读长题首屏按下退出，已有语音稿不被连按发出',async()=>{
 const app=await durableHost({task:'running'});await app.click();app.feed(spoken(4800));await flush();
 const ask={...choiceFixture(),blocked:'桌面独立会话 · 请在 Mac 原提问作答'};
 ask.questions[0].title='长题目'.repeat(25);
 app.config.voiceState={task:'input',prompt:ask};await app.tick();await app.click();
 assert.match(app.hud(),/转动翻页/);await app.click();await app.click();await app.tick();
 assert.match(app.hud(),/草稿 · 整段终稿/);assert.equal(wakeDraft(app),'整段终稿');assert.equal(app.outgoing().length,0);
});
test('提问只读 · 只读计时不被轮询重置，自动返回可重新查看，按下不会录音',async()=>{
 const app=await durableHost({task:'input',prompt:{...choiceFixture(),blocked:'桌面独立会话'}});
 const timers=[...app.timeouts.keys()];await app.tick();
 assert.deepEqual([...app.timeouts.keys()],timers);
 await transitionFire(app,8000);await app.click();await app.tick();
 assert.doesNotMatch(app.hud(),/只读|▶|选哪个方案/);assert.deepEqual(app.audioActions(),[]);
 await app.press('重看提问');assert.match(app.hud(),/只读/);
 await app.press('跳过提问');assert.ok(!transitionTimers(app).includes(8000));
 assert.deepEqual(app.outgoing(),[]);
});
test('提问只读 · 只读长题翻页无选择，旧计时器不收起新题',async()=>{
 const prompt={...choiceFixture(),blocked:'桌面独立会话'};
 prompt.questions[0].options.push('第四项');
 const app=await durableHost({task:'input',prompt});
 const old=[...app.timeouts.values()].find(fn=>fn.testMs===8000);
 await app.right();old();await flush();assert.match(app.hud(),/第四项/);assert.doesNotMatch(app.hud(),/▶/);
 app.config.voiceState={task:'input',prompt:{...choiceFixture(),id:'call-2'}};
 await app.tick();assert.match(app.hud(),/1\. 保留/);assert.ok(transitionTimers(app).includes(8000));
 assert.deepEqual(app.outgoing(),[]);
});
test('提问只读 · 错误校准中按下映成右转，标准按下仍然跳过',async()=>{
 const saved=new Map([['wheel',['21/left','23/enter','22/right']]]);
 const app=await durableHost({task:'input',prompt:choiceFixture()},saved);
 await app.click();await app.tick();assert.doesNotMatch(app.hud(),/选哪个方案/);
 assert.match(app.mobile(),/最近拨轮操作 · 按下/);assert.deepEqual(app.outgoing(),[]);
 assert.deepEqual(saved.get('wheel'),['21/left','23/enter','22/right']);
});
test('提问只读 · 长选项只读，未知键不提交，标准中心键跳过',async()=>{
 const prompt=choiceFixture();prompt.questions[0].options[1]='修改细节'.repeat(26);
 const app=await choiceHost(prompt);await app.right();assert.match(app.hud(),/转动翻页/);
 await app.turn(700,'other');assert.match(app.hud(),/按键未识别/);assert.deepEqual(answersSent(app),[]);
 await app.turn(23,'DPAD_CENTER');assert.doesNotMatch(app.hud(),/修改细节/);
 assert.deepEqual(answersSent(app),[]);assert.deepEqual(app.starts,[]);
});
const gestureSaved=(enabled=true)=>new Map([
 ['headProfile.v1',{flat:[0,0,1],up:[Math.sin(Math.PI/9),0,Math.cos(Math.PI/9)],left:0,frame:'motion'}],
 ['gestureSettings.v1',{nod:enabled,reverse:false}]
]);
function samplePitch(app,...angles){
 for(const angle of angles){app.config.clock+=180;app.config.motion({acceleration:pose(angle)});}
}
async function nod28(app){
 samplePitch(app,0,0,0,-14,-14,0);
 await flush();
}
async function ask28(enabled=true,blocked=false) {
 const app=await durableHost({task:'running'},gestureSaved(enabled));
 samplePitch(app,...Array(18).fill(0));
 app.config.voiceState={task:'input',prompt:{...choiceFixture(),blocked:blocked?'桌面独立会话':undefined}};
 await app.tick();
 return app;
}
test('提问只读 · 可答提问点头无动作，按下只跳过，同题刷新和切回均不重弹',async()=>{
 const app=await ask28();const old=app.hud();
 await nod28(app);await nod28(app);assert.equal(app.hud(),old);await app.click();
 app.config.voiceState={task:'running'};await app.tick();
 await app.right();await app.left();app.config.voiceState={task:'input',prompt:choiceFixture()};await app.tick();
 assert.doesNotMatch(app.hud(),/选哪个方案/);assert.deepEqual(app.outgoing(),[]);assert.deepEqual(app.audioActions(),[]);
 await app.press('重看提问');assert.match(app.hud(),/选哪个方案/);
});
test('提问只读 · 跳过只影响本题，下一轮同 ID 的新题仍可显示',async()=>{
 const app=await ask28();await app.click();
 app.config.voiceState={task:'input',latestTurnId:'turn-b',prompt:{...choiceFixture(),turnId:'turn-b'}};
 await app.tick();assert.match(app.hud(),/选哪个方案/);assert.deepEqual(app.outgoing(),[]);
});
test('提问只读 · 点头开关关闭、只读提示、审批都不允许点头提交',async()=>{
 for(const [enabled,blocked] of [[true,true],[false,false]]){
  const app=await ask28(enabled,blocked);const before=app.hud();
  await nod28(app);await nod28(app);assert.equal(app.hud(),before);assert.deepEqual(app.outgoing(),[]);
  app.config.voiceState={task:'approval'};await app.tick();await nod28(app);assert.deepEqual(app.outgoing(),[]);
  assert.deepEqual(app.audioActions(),[]);
 }
});
test('单次录音 · 静音倒计时点头只结束录音，第二次点头才确认稿件',async()=>{
 const app=await durableHost({task:'completed'},gestureSaved());
 samplePitch(app,...Array(18).fill(0));await app.click();app.feed(spoken(4800));await flush();
 await app.advance(600);assert.match(app.hud(),/静音.*点头\/按下结束/);
 await nod28(app);assert.deepEqual(app.audioActions(),['start','finish']);assert.equal(wakeDraft(app),'整段终稿');
 await app.click();assert.deepEqual(app.outgoing(),[]);await nod28(app);assert.equal(app.outgoing().length,1);
});
test('单次录音 · 重新开口撤掉静音点头，提问不截断语音，只读不误发草稿',async()=>{
 const app=await durableHost({task:'running'},gestureSaved());
 samplePitch(app,...Array(18).fill(0));await app.click();app.feed(spoken(4800));await flush();
 await app.advance(600);samplePitch(app,0,0,0,-12,-12);
 app.feed(spoken(4800));await flush();await app.advance(100);samplePitch(app,0,0);await flush();
 assert.deepEqual(app.audioActions(),['start']);
 app.config.voiceState={task:'input',prompt:choiceFixture()};await app.tick();await app.advance(600);
 await nod28(app);assert.match(app.hud(),/1\. 保留/);assert.equal(wakeDraft(app),'整段终稿');
 await nod28(app);assert.match(app.hud(),/按下跳过/);assert.deepEqual(app.outgoing(),[]);
});
const autoBtn='自动字号 · 16–32 px';
async function reading29(text,saved=new Map()){
 const app=await host(saved);
 app.config.value=text;
 app.config.history=()=>[{role:'Codex',text:app.config.value}];
 await app.connect();return app;
}
const size29=app=>value(lensCells(app)[0].styles.fontSize);
test('自动排版 · 旧用户默认自动，短文放大，长文不小于16，全档无残影',async()=>{
 const app=await reading29('可以',new Map([['lensBodyPx.v1',16]]));
 for(const [n,size,lines] of [[12,32,2],[28,32,2],[29,26,2],[36,26,2],[37,22,3],[60,22,3],[61,20,3],[66,20,3],[67,18,4],[96,18,4],[97,16,4],[112,16,4],[113,16,4],[11,32,2]]){
  const text='甲'.repeat(n-8);app.config.value=text;await app.tick();
  assert.equal(size29(app),size);
  const cells=lensCells(app);
  assert.equal(cells.filter(n=>value(n.styles.height)>0).length,lines);
  assert.ok(cells.reduce((t,n)=>t+value(n.styles.height),0)<=92);
  assert.equal(lensLines(app).join(''),'Codex · '+text.slice(0,104));
  if(n===113){
    await app.press('后页');assert.equal(size29(app),32);
    assert.deepEqual(lensLines(app),['甲','','','']);
    await app.press('前页');
  }
 }
});
test('自动排版 · 网页链接转标题或域名、表格及分隔线整理，手机保留原文',async()=>{
 const text='## **电源**\n---\n[规格书](https://www.parts.cn/data?a=12345) 见 https://www.site.cn/a/b?q=678。\n|节点|电压|\n|:---|---:|\n|D|1.5 V|\n=====\n未验证';
 const app=await reading29(text);
 const body=lensLines(app).join('');
 assert.equal(body,'Codex · 电源 规格书 见 site.cn。 节点，电压 D，1.5 V 未验证');
 const hud=app.hud();await app.press('查看原文');assert.ok(app.mobile().includes('https://www.parts.cn/data?a=12345'));
 await app.press('后页');assert.ok(app.mobile().includes('====='));
 assert.equal(app.hud(),hud);
 await app.press('返回正文');assert.equal(app.hud(),hud);assert.ok(app.mobile().includes(body));
 assert.deepEqual(writes(app),[]);
});
test('自动排版 · 数值和单位一起换行，不丢负号、位运算、斜杠和结论',async()=>{
 const app=await reading29('电压是 -1.5 V，仍未验证。');
 assert.equal(size29(app),32);
 assert.ok(lensLines(app).some(row=>row.includes('-1.5 V')));
 app.config.value='CO₂ 24/5 V · D0 | D1 || D2 · 500 mV · -12.3 °C';await app.tick();
 assert.equal(lensLines(app).join(''),'Codex · '+app.config.value);
});
test('自动排版 · 速读使用四行，超过一页按内容放大尾页，手动和自动均能保存',async()=>{
 const saved=new Map(),text='【摘要】'+'甲'.repeat(95)+'仍未验证。';
 const app=await reading29(text,saved);assert.equal(size29(app),16);
 assert.equal(lensLines(app).join(''),'摘要：'+text.slice(4));
 assert.ok(lensLines(app)[3].includes('未验证'));
 await app.press('22 px');assert.equal(size29(app),22);
 await app.press('后页');assert.match(lensLines(app).join(''),/未验证/);
 const boot=await reading29(text,saved);assert.equal(size29(boot),22);
 await app.press(autoBtn);assert.equal(size29(app),16);
 assert.equal(lensLines(app).join(''),'摘要：'+text.slice(4));
 const auto=await reading29('完成',saved);assert.equal(size29(auto),32);
 assert.equal(saved.get('lensBodyPx.v1'),22);
});
test('自动排版 · 旧三行也清理，语音稿内容的符号和网址保持原样',async()=>{
 const app=await host();
 const legacy=['已发布','网页见 https://a.cn','下载后测试'];
 app.config.history=()=>[{role:'摘要',text:legacy.map((v,i)=>v.padEnd(i?20:15,'\u200b')).join('')}];
 await app.connect();assert.equal(lensLines(app).join(''),'摘要：已发布，网页见 a.cn，下载后测试');
 const text='**电压** 1.5 V｜https://a.cn/test';
 const voice=await simulatedVoice(text);await voice.click();voice.say();await voice.pause();
 assert.equal(lensLines(voice).join(''),'草稿 · '+text);assert.equal(size29(voice),22);
 await voice.left();assert.deepEqual(writes(voice),[]);
});
test('自动排版 · 单位与标点在行尾，引用标记、中文分隔和原始表格符号',async()=>{
 const app=await reading29('测量500 mV，未通过。');
 assert.equal(size29(app),32);
 assert.ok(lensLines(app).some(x=>x.includes('500 mV，')));
 app.config.value='**未通过** | 再测 \ue200cite\ue202turn1search2\ue201\n-----\n[手册](https://example.test/file(a).pdf)';
 await app.tick();assert.equal(lensLines(app).join(''),'Codex · 未通过，再测 手册');
 await app.press('查看原文');assert.ok(app.mobile().includes('https://example.test/file(a).pdf'));
});
test('自动排版 · 限制超长网址、保留代码运算，刷新和翻页不触发发送',async()=>{
 const app=await reading29('网页 https://example.org/a?q='+'x'.repeat(1400)+' 。\n\x60\x60\x60c\nD0 | D1 || D2\n\x60\x60\x60');
 assert.equal(lensLines(app).join(''),'Codex · 网页 example.org 。 D0 | D1 || D2');
 await app.press('查看原文');const before=app.hud();
 for(let i=0;i<25;i++)await app.press('后页');
 assert.ok(app.mobile().includes('D0 | D1 || D2'));assert.equal(app.hud(),before);
 await app.press('返回正文');assert.deepEqual(writes(app),[]);
});
test('自动排版 · 短句末尾不孤留一位数字，视图变化不截断原句',async()=>{
 const app=await reading29('普通桌面回复1');
 const rows=lensLines(app);assert.equal(size29(app),32);
 assert.deepEqual(rows,['Codex · ','普通桌面回复1','','']);
 await app.press('查看原文');assert.deepEqual(lensLines(app),rows);
 await app.press('返回正文');assert.deepEqual(lensLines(app),rows);
});

async function nodApp30(state={},saved=gestureSaved()){
 const app=await durableHost(state,saved);
 samplePitch(app,...Array(18).fill(0));await flush();
 return app;
}
test('单次录音 · 旧版自动发送设置不生效，点头可确认，连按不会再发或开麦',async()=>{
 for(const legacy of [true,false]){
  const saved=gestureSaved();saved.set('voiceAutoReview.v1',legacy);
  const app=await nodApp30({task:'running'},saved);
  await localSentence(app);assert.equal(wakeControl(app,'倒计时自动发送 · 开'),undefined);
  await countFor(app,10);assert.equal(app.outgoing().length,0);assert.match(app.hud(),/点头/);
  await nod28(app);await app.click();assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
  assert.equal(app.outgoing()[0].expectedTurnId,'turn-a');assert.deepEqual(app.audioActions(),['start','finish']);
 }
});
test('单次录音 · 点头和按下在普通、待答、待审批、排队和插话时投递相同语音稿，绝不答审批',async()=>{
 for(const state of [{task:'completed'},{task:'input'},{task:'approval'},{task:'running',steerReady:false},{task:'running',steerReady:true}]){
  const results=[];
  for(const gesture of [false,true]){
   const app=await nodApp30(state);await localSentence(app);
   if(gesture)await nod28(app);else await app.click();
   const sent=app.outgoing();assert.equal(sent.length,1,app.hud());assert.equal(sent[0].op,'deliver');
   results.push([sent[0].threadId,sent[0].text,sent[0].expectedTurnId]);
  }
  assert.deepEqual(results[0],results[1]);
 }
});
test('单次录音 · 点头开关关闭或手动改稿不触发，重新开启后需完整点头',async()=>{
 for(const edit of [false,true]){
  const app=await nodApp30();await localSentence(app);
  if(edit)await app.type('已修改');else await app.press('点头确认 · 开');
  await nod28(app);assert.deepEqual(app.outgoing(),[]);
  if(!edit){await app.press('点头确认 · 关');await nod28(app);assert.equal(app.outgoing().length,1);}
 }
});
test('单次录音 · 休眠或换轮时不继承半次点头，醒后点头可发',async()=>{
 for(const sleep of [true,false]){
  const app=await nodApp30({task:'running'});await localSentence(app);
  samplePitch(app,0,0,0,-14,-14);
  if(sleep){await app.press('休眠');await app.press('唤醒');}
  else {app.config.voiceState={task:'completed',latestTurnId:'turn-b'};await app.tick();}
  samplePitch(app,0,0);await flush();assert.deepEqual(app.outgoing(),[]);
  await nod28(app);assert.equal(app.outgoing().length,1,app.hud());
 }
});
test('单次录音 · 重新打开小程序后恢复的草稿可以点头发送',async()=>{
 const saved=gestureSaved(),old=await nodApp30({task:'running'},saved);
 await localSentence(old);const app=await nodApp30({task:'running'},saved);
 assert.equal(wakeDraft(app),'整段终稿');await countFor(app,10);assert.deepEqual(app.outgoing(),[]);
 await nod28(app);assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
});
test('提问只读 · 只读长题先看选项，确认退出后点头可投递独立草稿',async()=>{
 const app=await nodApp30({task:'running'});await app.click();app.feed(spoken(4800));await flush();
 const prompt={...choiceFixture(),blocked:'桌面独立会话'};prompt.questions[0].title='很长的测试问题'.repeat(6);
 app.config.voiceState={task:'input',prompt};await app.tick();await app.click();
 assert.match(app.hud(),/保留.*修改.*放弃/s);await nod28(app);assert.deepEqual(app.outgoing(),[]);
 await app.click();await countFor(app,10);assert.deepEqual(app.outgoing(),[]);await nod28(app);
 assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
});
test('提问只读 · 跳过后重回等待的草稿，需再次独立点头才发送',async()=>{
 const app=await nodApp30({task:'running'});
 await app.click();app.feed(spoken(4800));await flush();app.config.voiceState={task:'input',prompt:choiceFixture()};
 await app.tick();await app.click();await app.right();await nod28(app);await nod28(app);await app.click();
 await app.tick();await countFor(app,10);assert.deepEqual(app.outgoing(),[]);
 await nod28(app);assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
});
test('提问只读 · 任务页方向键不被错位校准劫持，按下仍是录音，厂商自定义码保留',async()=>{
 const saved=new Map([['wheel',['21/left','23/enter','22/right']]]);
 const app=await durableHost({},saved);
 await app.right();assert.match(app.hud(),/任务乙/);await app.turn(30,'DPAD_LEFT');assert.match(app.hud(),/任务甲/);
 await app.turn(31,'Dpad-Right');assert.match(app.hud(),/任务乙/);assert.deepEqual(app.audioActions(),[]);
 await app.click();assert.deepEqual(app.audioActions(),['start']);await app.left();assert.deepEqual(app.outgoing(),[]);
 const vendor=await durableHost({},new Map([['wheel',['80/','81/','82/']]]));
 await vendor.turn(81);assert.match(vendor.hud(),/任务乙/);await vendor.turn(80);assert.match(vendor.hud(),/任务甲/);
});
test('提问只读 · 只读短题直接切任务，跳过后可切任务，普通草稿不跨会话',async()=>{
 for(const readOnly of [true,false]){
  const app=await durableHost({task:'input',prompt:{...choiceFixture(),blocked:readOnly?'桌面独立会话':undefined}});
  if(!readOnly){await app.click();app.config.clock+=500;}
  app.config.voiceState={task:'completed'};await app.right();assert.match(app.hud(),/任务乙/);
  await app.left();assert.match(app.hud(),/任务甲/);assert.deepEqual(app.audioActions(),[]);assert.deepEqual(app.outgoing(),[]);
  await localSentence(app);await app.right();assert.match(app.hud(),/任务甲/);assert.equal(wakeDraft(app),'整段终稿');
  await app.left();await app.right();assert.match(app.hud(),/任务乙/);assert.deepEqual(app.outgoing(),[]);
 }
});
test('单次录音 · 新会话首条草稿只能主动确认，点头创建一次',async()=>{
 const app=await localHost({saved:gestureSaved(),createAvailable:true,macOutbox:true});
 const normal=app.config.intercept;
 app.config.intercept=(r,reply)=>{
  if(r.op==='create'){reply({result:{thread:{id:'c',title:'新会话丙'},turnId:'turn-c'}});return true;}
  return normal(r,reply);
 };
 samplePitch(app,...Array(18).fill(0));app.config.threads[0].projectLabel='测试项目';await app.press('刷新');
 await app.press('新会话');assert.match(app.hud(),/待创建/);await localSentence(app);await countFor(app,20);
 assert.match(app.hud(),/点头\/按下新建/);assert.ok(!app.requests.some(r=>r.op==='create'));
 await nod28(app);await app.click();assert.equal(app.requests.filter(r=>r.op==='create').length,1);
 assert.deepEqual(app.audioActions(),['start','finish']);
});
test('单次录音 · 原轮结束，语音稿主动点头后发送到原会话的新一轮',async()=>{
 const app=await localHost({task:'running',saved:gestureSaved()});
 samplePitch(app,...Array(18).fill(0));await localSentence(app);
 app.config.voiceState={task:'completed'};await app.tick();await countFor(app,20);
 assert.match(app.hud(),/点头\/按下发新消息/);assert.deepEqual(writes(app),[]);await nod28(app);
 expectWrite(app,'send','a','整段终稿');assert.equal(writes(app)[0].requireIdle,true);
});
test('提问只读 · 归零过程中出现的问题，归零完成后只读',async()=>{
 const app=await durableHost({task:'input',prompt:choiceFixture()},gestureSaved());
 samplePitch(app,...Array(18).fill(0));await flush();await nod28(app);assert.match(app.hud(),/只读.*1. 保留/s);
 assert.deepEqual(app.audioActions(),[]);assert.deepEqual(app.outgoing(),[]);
});
test('提问只读 · 休眠左右转和未知键无操作，按下只唤醒，再按才录音',async()=>{
 const app=await durableHost();await app.press('休眠');await app.right();await app.left();await app.turn(808,'unknown');
 assert.equal(app.hud(),'');assert.deepEqual(app.audioActions(),[]);
 await app.click();assert.match(app.hud(),/任务甲/);assert.match(app.hud(),/已唤醒/);
 await app.click();assert.deepEqual(app.audioActions(),[]);app.config.clock+=500;
 await app.right();assert.match(app.hud(),/任务乙/);await app.click();assert.deepEqual(app.audioActions(),['start']);
 await app.left();assert.deepEqual(app.outgoing(),[]);
});
test('提问只读 · 跳过后再次按下录入语音，普通发送只带确认文字，不含选项或原题协议',async()=>{
 for(const task of ['running','input']){
  for(const key of ['click','nod','cancel']){
   const app=await nodApp30({task,prompt:choiceFixture()});await app.tick();
   assert.match(app.hud(),/按下跳过/);await app.click();await app.click();await app.tick();
   assert.deepEqual(app.audioActions(),[]);assert.deepEqual(app.outgoing(),[]);
   app.config.clock+=500;await app.click();app.feed(spoken(4800));await flush();await app.tick();await transitionFire(app,100);
   assert.doesNotMatch(app.hud(),/选哪个方案|▶/);await app.click();assert.equal(wakeDraft(app),'整段终稿');
   assert.deepEqual(app.audioActions(),['start','finish']);assert.deepEqual(app.outgoing(),[]);
   if(task==='input'){assert.match(app.hud(),/存入 Mac 待发箱/);await countFor(app,12);assert.deepEqual(app.outgoing(),[]);}
   if(key==='cancel'){await app.left();assert.deepEqual(app.outgoing(),[]);continue;}
   if(key==='click')await app.click();else await nod28(app);
   assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
   const sent=app.outgoing()[0];assert.equal(sent.text,'整段终稿');assert.equal(sent.threadId,'a');
   assert.equal(sent.expectedTurnId,task==='running'?'turn-a':undefined);
   assert.doesNotMatch(JSON.stringify(sent),/choices|questionId|call-1|选哪个方案|保留|修改|放弃/);
  }
 }
});
test('提问只读 · 录音中同一提问不重弹，新问题只提示且不截断，跳过还原语音稿',async()=>{
 const app=await nodApp30({task:'running',prompt:choiceFixture()});await app.tick();await app.click();
 app.config.clock+=500;await app.click();app.feed(spoken(4800));await flush();await app.tick();
 app.config.voiceState={task:'running',prompt:{id:'new',turnId:'turn-a',questions:[{title:'第二个问题',options:['甲','乙']}]}};
 await app.tick();assert.match(app.hud(),/第二个问题/);assert.deepEqual(app.audioActions(),['start']);
 await app.click();assert.match(app.hud(),/只读.*1. 甲/s);await app.click();await countFor(app,20);
 assert.deepEqual(app.outgoing(),[]);assert.equal(wakeDraft(app),'整段终稿');
});
test('提问只读 · 签名包彻底移除选项提交协议与选择确认界面',()=>{
 const src=source;
 assert.doesNotMatch(src,/["']answer["']|提交答案|确认答案|重新选择|按下选中|稍后回答|当前问题可直接回答/);
});
test('单次录音 · 熄屏时左右摇头、点头都不开麦不唤醒，抬头唤醒后右转仍能说话',async()=>{
 const app=await calibrated(true);app.hold(0,40);await app.press('休眠');
 for(const direction of [-1,1,-1]){
  app.hold(0,40);app.shake(direction);await flush();assert.equal(app.hud(),'');assert.deepEqual(app.starts,[]);
 }
 app.hold(0,40);app.hold(-14,6);app.hold(0,12);await flush();assert.equal(app.hud(),'');
 app.hold(22,15);await flush();assert.match(app.hud(),/任务甲/);assert.deepEqual(app.starts,[]);
 app.hold(0,40);app.shake(-1);await flush();assert.deepEqual(app.starts,['glasses']);await app.left();wakeNoSend(app);
});
test('单次录音 · 熄屏后左转不丢稿、按下不误发、重复键无操作',async()=>{
 const app=await nodApp30();await localSentence(app);await app.press('休眠');
 await app.left();await app.right();await app.turn(23,'enter',true);await nod28(app);
 assert.equal(app.hud(),'');await app.click();assert.equal(wakeDraft(app),'整段终稿');
 await app.click();assert.deepEqual(app.outgoing(),[]);app.config.clock+=500;
 await app.click();assert.deepEqual(app.outgoing().map(r=>r.op),['deliver']);
});
test('单次录音 · 单轮摘要开关跨重启，语音确认原文不受影响，仅写入操作带开关',async()=>{
 const saved=new Map();const app=await durableHost({},saved);
 await app.press('单轮摘要 · 开');assert.equal(saved.get('onePageSummary.v1'),false);
 const off=await durableHost({},saved);assert.ok(wakeControl(off,'单轮摘要 · 关'));
 await localSentence(off);await off.click();assert.equal(off.outgoing()[0].summary,false);
 assert.equal(off.outgoing()[0].text,'整段终稿');
 assert.ok(off.requests.every(r=>r.op==='deliver'||!('summary' in r)));
 await off.press('单轮摘要 · 关');const on=await durableHost({},saved);
 await localSentence(on);await on.click();assert.equal(on.outgoing()[0].summary,true);
});


async function countFor(app,n) {
 for(let i=0;i<n;i++){
   app.config.clock+=1000;
   for(const t of [...app.intervals.values()])if(t.ms===1000)t.fn();
   await flush();
 }
}
test('单次录音 · 不同长度语音稿超过旧时限后仍等待确认，翻页后按下只发一次',async()=>{
 for(const [text,n] of [['短句',5],['1234567890123456',8],['很长'.repeat(62),25]]){
  const app=await wakeHost();
  await app.click();app.config.transcript=text;await app.click();
  assert.match(app.hud(),/按下(?:排队|发送)/);
  assert.ok(![...app.intervals.values()].some(t=>t.ms===1000));
  await countFor(app,n);wakeNoSend(app);await countFor(app,32);wakeNoSend(app);
  if(n===25){await app.right();wakeNoSend(app);}
  assert.equal(wakeDraft(app),text);
  await app.click();await countFor(app,n);expectWrite(app,'send','a',text);
 }
});
test('单次录音 · 确认后只插话原轮次，原轮次变化不误投',async()=>{
 for(const action of ['normal','other','end']){
  const app=await wakeHost({task:'running'});await app.click();
  app.config.transcript='补充';await app.click();
  assert.match(app.hud(),/按下插话/);await countFor(app,4);wakeNoSend(app);
  if(action==='other')app.config.latest='turn-b';
  if(action==='end')app.config.task='completed';
  await app.tick();await countFor(app,3);
  wakeNoSend(app);if(action==='normal'){
   await app.click();
   assert.equal(writes(app).length,1);assert.equal(writes(app)[0].op,'steer');
   assert.equal(writes(app)[0].expectedTurnId,'turn-a');
  } else {wakeNoSend(app);assert.equal(wakeDraft(app),'补充');}
 }
});
test('单次录音 · 断线或中断不补发，左转取消、按下立即发、草稿编辑防重',async()=>{
 for(const action of ['click','left','edit','drop','hide','stall','sleep','change','approval']){
  const app=await wakeHost({saved:new Map([['manualAppend.v1',false]])});await app.click();app.config.transcript='你好';await app.click();
  assert.ok(![...app.intervals.values()].some(t=>t.ms===1000));
  await countFor(app,4);wakeNoSend(app);
  if(action==='edit')await app.type('手机编辑');
  else if(action==='hide'){app.config.hidden=true;app.config.visibility({target:'glasses',visible:false});}
  else if(action==='stall'){app.config.clock+=3200;}
  else if(action==='sleep'){await app.press('休眠');}
  else if(action==='change'){app.config.latest='turn-b';await app.tick();}
  else if(action==='approval'){app.config.task='approval';await app.tick();}
  else await app[action]();
  app.config.clock+=1000;await flush();await countFor(app,6);
  assert.equal(writes(app).length,action==='click'?1:0,action);
  assert.ok(![...app.intervals.values()].some(t=>t.ms===1000),action);
 }
});
test('单次录音 · 隐藏自动发送设置，旧版开关及默认值均不能绕过明确确认',async()=>{
 for(const legacy of [true,false,undefined]){
  const saved=new Map();if(legacy!==undefined)saved.set('voiceAutoReview.v1',legacy);
  const app=await wakeHost({saved});
  assert.ok(!app.phone.some(n=>n.kind==='Button' && String(value(n.props.label)).includes('自动发送')));
  await app.click();app.config.transcript='手动确认';await app.click();
  assert.doesNotMatch(app.hud(),/秒后发送/);await countFor(app,32);wakeNoSend(app);
  await app.press('发送');expectWrite(app,'send','a','手动确认');
  assert.equal(saved.get('voiceAutoReview.v1'),legacy);
 }
});
test('单次录音 · 空闲会话在录制时换轮，仅保留草稿不自动发',async()=>{
 const app=await wakeHost();await app.click();app.config.latest='turn-b';await app.tick();
 app.config.transcript='是否看到我';await app.click();
 await countFor(app,32);wakeNoSend(app);assert.equal(wakeDraft(app),'是否看到我');
});


test('收起保护 · 仅 Mac 可答时收起后不自动投递草稿，超时瞬间按下也不发',async()=>{
 const app=await durableHost({task:'running'});
 await app.click();app.feed(spoken(4800));await flush();
 app.config.voiceState={task:'input',prompt:{...choiceFixture(),blocked:'桌面独立会话'}};
 await app.tick();await app.click();assert.match(app.hud(),/只读/);
 await transitionFire(app,8000);await app.click();await app.tick();await countFor(app,30);
 assert.doesNotMatch(app.hud(),/只读/);assert.equal(wakeDraft(app),'整段终稿');
 assert.deepEqual(app.outgoing(),[]);
});
test('收起保护 · 录音中提示问题不会提前开计时器或者打断录音',async()=>{
 const app=await durableHost({task:'running'});await app.click();app.feed(spoken(4800));await flush();
 app.config.voiceState={task:'input',prompt:{...choiceFixture(),blocked:'桌面独立会话'}};
 for(let i=0;i<3;i++){await app.tick();assert.ok(!transitionTimers(app).includes(8000));}
 assert.deepEqual(app.audioActions(),['start']);await app.click();assert.match(app.hud(),/只读/);
 assert.deepEqual(app.audioActions(),['start','finish']);assert.deepEqual(app.outgoing(),[]);
});

test('稳定性 · 小米切页、键盘伸缩与任务刷新交错 100 轮，保留草稿和滚动区域', async () => {
  const app = await host(undefined, undefined, {lazy:true});
  await app.connect();
  const field = app.phone.find(n => n.page === 1 && n.kind === 'TextField');
  field.props.bind.set('测试草稿，不投递');
  field.events.textChange({});
  for (const tab of ['眼镜','连接','会话']) await app.press(tab);
  const nodes = app.phone.length;
  for (let i = 0; i < 100; i++) {
    field.events.focusChange({data:{focused:true}});
    app.resize(393, 365);
    await app.tick();
    field.events.focusChange({data:{focused:false}});
    app.resize(393, 846);
    for (const tab of ['眼镜','连接','会话']) await app.press(tab);
    const scroll = app.phone.filter(n => n.kind === 'Scroll' && n.page === app.active());
    assert.equal(scroll.length, 1);
    assert.equal(value(scroll[0].styles.height), 846 - 62);
    assert.equal(value(field.props.bind), '测试草稿，不投递');
    assert.equal(app.phone.length, nodes);
  }
  assert.deepEqual(writes(app), []);
});

test('稳定性 · 连续断线重连 50 轮，恢复后拨轮可用，配对授权和轮询不叠加', async () => {
  const saved = new Map([['macDevice.v1',{url:endpoint,certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}]]);
  const app = await host(saved, undefined, {glassesOnly:true});
  await app.reopen();
  for (let i = 0; i < 50; i++) {
    app.drop();
    for (const visible of [false,true]) app.config.visibility({target:'glasses',visible});
    await flush();
    await app.reopen();
    await app.tick();
    assert.equal(app.timeouts.size, 0);
    assert.equal(app.connections.length, i + 2);
  }
  assert.equal(app.authorizations.length, 1);
  await app.right();
  assert.match(app.hud(), /任务乙/);
  assert.deepEqual(writes(app), []);
});

test('稳定性 · 录音换代后旧帧抵达，新录音只接受本次帧，取消不提交', async () => {
  const app = await localHost();
  for (let i = 0; i < 20; i++) {
    await app.click();
    const previous = app.config.frame;
    const frame = {...app.config.audioSources[0],epoch:7,bytes:[...spoken()]};
    await app.left();
    assert.equal(app.config.frame, undefined);
    app.config.clock += 1000;
    await app.click();
    assert.equal(typeof app.config.frame, 'function');
    const count = app.requests.length;
    previous(frame);
    await flush();
    assert.equal(app.requests.length, count);
    app.feed(spoken(4800));
    await flush();
    await app.left();
    app.config.clock += 1000;
    assert.equal(app.config.frame, undefined);
    assert.equal(wakeDraft(app), '');
    assert.deepEqual(writes(app), []);
  }
});

if (process.env.QA_SPEECH_FIXTURES) {
  test('实包音频 · 连续停顿 12 秒和 10 秒，预览出现、终稿顺序正确、全程无提交', {timeout:90000}, async t => {
    const {EventEmitter} = await import('node:events');
    const {createSenseVoice} = await import('./sensevoice.mjs');
    const engine = createSenseVoice(process.env.SENSE_TEST_DIR);
    t.after(() => engine.close());
    const socket = new EventEmitter();
    const handler = createSpeechHandler(engine);
    const app = await localHost({real:request=>handler(request,socket)});
    const first = await readFile(process.env.QA_SPEECH_FIXTURES+'/first.pcm');
    const last = await readFile(process.env.QA_SPEECH_FIXTURES+'/last.pcm');
    const silence = seconds => Buffer.alloc(32000*seconds);
    const pcm = Buffer.concat([first, silence(12), last, silence(10), first, silence(16)]);
    let preview = false;
    await app.click();
    for (let offset = 0; offset < pcm.length; offset += 3200) {
      app.feed(pcm.subarray(offset,offset+3200));
      await delay(100);
      if (transitionTimers(app).includes(100)) await transitionFire(app,100,0);
      if (/第[一1]/.test(hudRows(app).join(''))) preview = true;
      await app.advance(100);
      if (app.audioActions().includes('finish')) {
        assert.ok(offset >= pcm.length-32000*2, '第三句结束后过早关麦');
        break;
      }
    }
    for (let i=0; i<100 && !wakeDraft(app); i++) await delay(50);
    assert.ok(preview);
    assert.match(wakeDraft(app), /第[一1].*第[二2].*第[一1]/);
    assert.deepEqual(app.audioActions(), ['start','finish']);
    assert.deepEqual(writes(app), []);
    assert.equal(app.config.frame, undefined);
    await app.left();
    assert.equal(wakeDraft(app), '');
  });
}

test('任务零号 · 01 左转进入 00，空页右转返回 01，不能生成空任务', async () => {
  const app = await pairedQueue();
  await app.left();
  for (const screen of [app.hud(), app.mobile()]) {
    assert.match(screen, /任务 00 \/ 02/);
    assert.match(screen, /新建任务/);
    assert.match(screen, /工程甲/);
    assert.doesNotMatch(screen, /reply-a/);
  }
  await app.tick();
  await app.right();
  await app.tick();
  assert.match(app.hud(), /任务 01 \/ 02/);
  assert.match(app.hud(), /任务甲/);
  assert.deepEqual(writes(app), []);
});
test('任务零号 · 第一条语音确认后创建一次，原 01 顺延，分母只算真实会话', async () => {
  const app = await pairedQueue();
  await app.left();
  await dictate(app, '检查新的项目');
  assert.deepEqual(writes(app), []);
  await app.click();
  expectWrite(app,'create','a','检查新的项目');
  await app.tick();
  assert.match(app.hud(), /任务 01 \/ 03/);
  await app.left();
  assert.match(app.hud(), /任务 00 \/ 03/);
  await app.right();
  await app.right();
  assert.match(app.hud(), /任务 02 \/ 03/);
  assert.match(app.hud(), /任务甲/);
  assert.equal(writes(app).length,1);
});
test('任务零号 · 手机从第二个项目新建，取消回原会话，向后浏览回到第一项', async () => {
  const app=await pairedQueue();
  await app.right();
  await app.press('新会话');
  assert.match(app.hud(), /任务 00 \/ 02/);
  assert.match(app.hud(), /工程乙/);
  await app.left();
  await app.tick();
  assert.match(app.hud(), /任务乙/);
  await app.press('新会话');
  await app.press('下个会话');
  await app.tick();
  assert.match(app.hud(), /任务甲/);
  assert.deepEqual(writes(app), []);
});
test('任务零号 · 草稿锁定来源，未支持创建的桥接不会打开空白入口',async()=>{
  const app=await pairedQueue();
  await app.type('原会话内容');
  await app.left();
  assert.match(app.hud(),/任务甲/);
  assert.equal(value(app.fields[1].props.bind),'原会话内容');
  const legacy=await pairedQueue({createAvailable:false});
  await legacy.left();
  assert.doesNotMatch(legacy.hud(),/任务 00/);
  assert.deepEqual(writes(legacy),[]);
  assert.deepEqual(writes(app),[]);
});
test('任务零号 · 新建页手工草稿不会被右转或手机翻页丢弃',async()=>{
  const app=await pairedQueue();
  await app.left();
  await app.type('待确认的新消息');
  await app.right();
  await app.press('下个会话');
  assert.match(app.hud(),/任务 00 \/ 02/);
  assert.equal(value(app.fields[1].props.bind),'待确认的新消息');
  assert.deepEqual(writes(app),[]);
});
test('任务零号 · 始终手动确认，确认首句前无请求，取消后保留原任务',async()=>{
  const app=await localHost({saved:gestureSaved(),createAvailable:true,macOutbox:true});
  samplePitch(app,...Array(18).fill(0));
  app.config.threads[0].projectLabel='测试项目';
  await app.press('刷新');
  await app.left();
  assert.match(app.hud(),/任务 00 \/ 02/);
  await localSentence(app);
  await countFor(app,30);
  assert.deepEqual(writes(app),[]);
  await app.left();await app.tick();
  assert.match(app.hud(),/任务 01 \/ 02/);
  assert.deepEqual(writes(app),[]);
});
test('任务零号 · 歪头从第一项进入空白页，再右歪返回。保持姿势只切换一次',async()=>{
  const app=await calibrated(true,1,new Map(),true);
  app.config.threads[0].projectLabel='测试工程';
  await app.press('刷新');
  lean(app,14,18);
  await flush();
  assert.match(app.hud(),/任务 00 \/ 02/);
  lean(app,0,24);
  lean(app,-14,22);
  await flush();
  assert.match(app.hud(),/任务 01 \/ 02/);
  assert.deepEqual(writes(app),[]);
  assert.equal(app.config.audioSources,undefined);
});

test('任务零号 · 无法核实项目时保持在原会话，补齐项目后可重试',async()=>{
  const app=await pairedQueue();
  app.config.threads[0].projectLabel='';
  await app.press('刷新');
  await app.left();
  assert.doesNotMatch(app.hud(),/任务 00/);
  app.config.threads[0].projectLabel='测试工程';
  await app.press('刷新');await app.left();
  assert.match(app.hud(),/任务 00 \/ 02/);
  assert.deepEqual(writes(app),[]);
});

const dualId='2de277c5-c94a-439c-ae7f-67198a61dc34';
const dualMac={id:dualId,title:'Mac · 同名会话',projectLabel:'Mac · 项目'};
const dualWin={id:'win:'+dualId,host:'win',title:'Win · 同名会话',projectLabel:'Win · 项目'};
async function dualReconnect(app){
  app.drop();
  const retry=[...app.timeouts].find(([,fn])=>fn.testMs===2000);
  assert.ok(retry,'等待原配对自动重连');
  app.timeouts.delete(retry[0]);
  retry[1]();
  await flush();
  await app.reopen();
}
async function dualHost(state={}){
  const app=await localHost({macOutbox:true,createAvailable:true,state});
  const normal=app.config.intercept;
  app.config.threads=[{id:'a',title:'Mac · 起始页'},dualWin,dualMac];
  app.config.intercept=(r,reply)=>{
    if(r.op==='pair')reply({result:{desktopSpeech:true,delivery:'queue',steerAvailable:true,
      createAvailable:true,macOutbox:true,questionMenu:true,multiHost:true}});
    else if(r.op==='deliver'){
      const entry={operationId:r.operationId,state:'waiting',at:app.config.clock};
      app.config.voiceState.outbox=[entry];
      reply({result:{mac:entry}});
    }else if(r.op==='create')reply({result:{thread:app.config.created,turnId:'created-turn'}});
    else return normal(r,reply);
    return true;
  };
  app.outgoing=()=>app.requests.filter(r=>['deliver','send','steer','create','answer'].includes(r.op));
  await dualReconnect(app);
  await app.right();
  assert.match(app.hud(),/Win · 同名会话/);
  return app;
}

test('双机 · 拨轮区分同名同 ID，眼镜语音在 Mac 转写，确认后投递到 Win',async()=>{
  const app=await dualHost({task:'running',steerReady:false});
  assert.ok(app.requests.filter(r=>r.op==='list').every(r=>r.multiHost===true));
  assert.match(app.hud(),/任务 02 \/ 03/);
  assert.match(app.hud(),/Win 缓存/);
  await app.click();
  assert.match(app.hud(),/Win · 同名会话/);
  app.feed(spoken(4800));await flush();await app.click();
  assert.match(app.hud(),/Win · 同名会话/);
  assert.deepEqual(app.audioActions(),['start','finish']);
  assert.ok(app.requests.filter(r=>r.op==='speech').every(r=>!r.threadId));
  assert.deepEqual(app.outgoing(),[]);
  await app.click();
  assert.deepEqual(app.outgoing().map(r=>[r.op,r.threadId,r.text,r.confirmed,r.expectedTurnId]),
    [['deliver',dualWin.id,'整段终稿',true,'turn-a']]);
  assert.match(popupText(app),/Win 已缓存/);
  await app.right();
  assert.match(app.hud(),/Mac · 同名会话/);
  assert.equal(app.requests.filter(r=>r.op==='read').at(-1).threadId,dualMac.id);
});

test('双机 · Win 暂时离线不改投 Mac，恢复后按原 ID 归位，也可主动拨轮退出',async()=>{
  const app=await dualHost();
  app.config.threads=[dualMac];
  await app.press('刷新');
  assert.match(app.hud(),/Win 任务未连接/);
  assert.match(app.mobile(),/Win 暂无任务/);
  await app.click();await app.press('新会话');
  assert.deepEqual(app.audioActions(),[]);
  assert.deepEqual(app.outgoing(),[]);
  app.config.threads=[dualWin,dualMac];
  await app.tick();
  assert.match(app.hud(),/任务 01 \/ 02/);
  assert.match(app.hud(),/Win · 同名会话/);
  app.config.threads=[dualMac];
  await dualReconnect(app);
  assert.match(app.hud(),/Win 任务未连接/);
  await app.right();
  assert.match(app.hud(),/Mac · 同名会话/);
  app.config.threads=[dualWin,dualMac];
  await app.press('刷新');
  assert.match(app.hud(),/Mac · 同名会话/);
  assert.deepEqual(app.outgoing(),[]);
});

test('双机 · 仅返回 Win 时保留上次 Mac 选择，主动切换前不能写入',async()=>{
  const app=await dualHost();
  await app.right();
  app.config.threads=[dualWin];
  await dualReconnect(app);
  assert.match(app.hud(),/Mac 任务未连接/);
  await app.click();await app.type('保留给 Mac');await app.press('发送');await app.left();
  assert.deepEqual(app.outgoing(),[]);
  assert.deepEqual(app.audioActions(),[]);
  app.config.threads=[dualMac,dualWin];
  await app.tick();
  assert.match(app.hud(),/Mac · 同名会话/);
  await app.press('发送');
  assert.deepEqual(app.outgoing().map(r=>r.threadId),[dualMac.id]);
});

test('双机 · Win 语音稿断线后保留，不能转投同 ID 的 Mac 或在恢复后自动发送',async()=>{
  const app=await dualHost();
  await localSentence(app);
  app.config.threads=[dualMac];
  await dualReconnect(app);
  await app.right();await app.click();await app.press('发送');await countFor(app,20);
  assert.equal(wakeDraft(app),'整段终稿');
  assert.deepEqual(app.outgoing(),[]);
  app.config.threads=[dualMac,dualWin];
  await app.tick();await countFor(app,20);
  assert.match(app.hud(),/Win · 同名会话/);
  assert.deepEqual(app.outgoing(),[]);
  await app.click();
  assert.deepEqual(app.outgoing().map(r=>r.threadId),[dualWin.id]);
});

test('双机 · 00 沿用 Win 项目，新建后只淘汰该电脑第 24 条，另一台完整保留',async()=>{
  const app=await dualHost();
  const rest=Array.from({length:23},(_,i)=>[
    {...dualWin,id:'win:'+i,title:'Win · 任务'+i},
    {...dualMac,id:String(i),title:'Mac · 任务'+i},
  ]).flat();
  app.config.threads=[dualWin,dualMac,...rest];
  app.config.created={...dualWin,id:'win:created',title:'Win · 新任务'};
  await app.press('刷新');await app.left();
  assert.match(app.hud(),/任务 00 \/ 48/);
  assert.match(app.hud(),/Win · 项目/);
  await localSentence(app);await countFor(app,10);
  assert.deepEqual(app.outgoing(),[]);
  await app.click();
  assert.deepEqual(app.outgoing().map(r=>[r.op,r.threadId]),[['create',dualWin.id]]);
  assert.match(app.hud(),/任务 01 \/ 48/);
  assert.match(app.hud(),/Win · 新任务/);
  for(let i=0;i<47;i++)await app.right();
  assert.match(app.hud(),/任务 48 \/ 48/);
  assert.match(app.hud(),/Mac · 任务22/);
});

test('双机 · 跨电脑的新建回执不能被当作成功，未知投递回执不重发',async()=>{
  for(const kind of ['create','deliver']){
    const app=await dualHost();
    if(kind==='create'){
      app.config.created={...dualMac,id:'other'};
      await app.press('新会话');
      assert.match(app.hud(),/Win · 项目/);
    }else{
      const normal=app.config.intercept;
      app.config.intercept=(r,reply)=>{
        if(r.op==='deliver'){reply({error:'Win 响应超时',uncertain:true});return true;}
        return normal(r,reply);
      };
    }
    await localSentence(app);await app.click();
    assert.match(popupText(app),/结果待核对/);
    await app.click();await app.press('发送');await app.tick();await countFor(app,20);
    assert.deepEqual(app.outgoing().map(r=>[r.op,r.threadId]),[[kind,dualWin.id]]);
    assert.equal(wakeDraft(app),'整段终稿');
    assert.ok(app.requests.filter(r=>r.op==='receipt').every(r=>r.threadId===dualWin.id));
  }
});

test('双机 · Win 提问保留来源，按下仅收起，不回答也不投递',async()=>{
  const app=await dualHost();
  app.config.voiceState={task:'input',prompt:choiceFixture()};
  await app.tick();
  assert.match(app.hud(),/Win · /);
  assert.match(app.hud(),/待 Win 处理/);
  assert.match(app.hud(),/按下跳过/);
  await app.click();
  assert.match(app.hud(),/Win · 同名会话/);
  assert.deepEqual(app.outgoing(),[]);
});

test('双机 · 首次仅有 Mac 时提示刷新，手动重连同一台 Mac 后仍保留离线的 Win 目标',async()=>{
  const saved=new Map([['macDevice.v1',{url:endpoint,certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}]]);
  const app=await host(saved);
  app.config.threads=[dualMac];
  app.config.intercept=(r,reply)=>{
    if(r.op!=='pair')return false;
    reply({result:{delivery:'queue',shared:true,multiHost:true}});
    return true;
  };
  await app.reopen();
  assert.match(app.mobile(),/桥接已共享 · Win 暂无任务/);
  app.config.threads=[dualMac,dualWin];
  await app.press('刷新');await app.right();
  app.config.threads=[dualMac];
  await app.press('刷新');await app.press('断开');await app.press('重连');await app.reopen();
  assert.match(app.hud(),/Win 任务未连接/);
  app.config.threads=[dualMac,dualWin];
  await app.tick();
  assert.match(app.hud(),/Win · 同名会话/);
  assert.deepEqual(writes(app),[]);
});

function assertHostRow(app,expected,label){
  for(const [screen,nodes] of [['镜片',app.glasses],['手机',app.phone]]){
    const badges=nodes.filter(n=>n.kind==='Text' && /^(Mac|WIN)$/.test(value(n.props.str)));
    assert.deepEqual(badges.map(n=>value(n.props.str)),expected?[expected]:[],screen+' 的独立电脑标识');
    if(!expected)continue;
    const row=nodes.find(n=>n.kind==='Row' && n.children.includes(badges[0]));
    assert.ok(row,screen+' 缺少标识所在行');
    const texts=row.children.filter(n=>n.kind==='Text').map(n=>value(n.props.str));
    assert.ok(texts.some(s=>label.test(s)),screen+' 标识应和状态同行');
    if(screen==='镜片'){
      const widths=row.children.filter(n=>n.kind==='Text').map(n=>value(n.styles.width));
      assert.ok(widths.every(w=>w>0) && widths.reduce((a,b)=>a+b,0)<=508,'镜片状态行宽度不得超过 508 px');
    }
  }
}

test('双机 · 状态栏在只看状态和拨轮切换时保留计时并按任务 ID 显示电脑',async()=>{
  const app=await dualHost({task:'running',timing:{elapsedMs:3723000}});
  assertHostRow(app,'WIN',/^运行中 01:02:03$/);
  await app.press('只看状态');
  await app.right();
  assertHostRow(app,'Mac',/^运行中 01:02:03$/);
  assert.match(app.hud(),/任务 03 \/ 03/);
  app.config.voiceState={task:'completed',timing:{finishedAt:'14:05:06'}};
  await app.left();
  assertHostRow(app,'WIN',/^已完成 14:05:06$/);
  assert.match(app.hud(),/任务 02 \/ 03/);
});

test('双机 · WIN 代理补回同一轮状态时，手机和镜片自动恢复计时，不把独立进程的快照当作中断',async()=>{
  const snapshot={status:'interrupted',latestTurnId:'turn-win',steerReady:false,
    messages:[{role:'Codex',text:'上一条可见回复'}]};
  const app=await dualHost({...snapshot,task:'unknown'});
  assertHostRow(app,'WIN',/^状态未知$/);
  assert.match(app.hud(),/上一条可见回复/);
  app.config.voiceState={...snapshot,task:'running',timing:{elapsedMs:448000}};
  await app.tick();
  assertHostRow(app,'WIN',/^运行中 00:07:28$/);
  app.config.voiceState={...snapshot,task:'completed',timing:{finishedAt:'11:42:03'}};
  await app.tick();
  assertHostRow(app,'WIN',/^已完成 11:42:03$/);
  assert.equal(app.requests.filter(r=>r.op==='read').at(-1).threadId,dualWin.id);
  assert.deepEqual(app.outgoing(),[]);
});

test('双机 · 状态栏在任务 00 跟随新建项目，返回原任务后可切换电脑',async()=>{
  const app=await dualHost();
  app.config.threads=[dualWin,dualMac];
  await app.press('刷新');await app.left();
  assert.match(app.hud(),/任务 00 \/ 02/);
  assertHostRow(app,'WIN',/^新建任务$/);
  await app.right();await app.right();await app.press('新会话');
  assert.match(app.hud(),/任务 00 \/ 02/);
  assertHostRow(app,'Mac',/^新建任务$/);
  assert.deepEqual(app.outgoing(),[]);
});

test('双机 · 状态栏在远程目标暂时离线时锁定 WIN，桥接断开后清空',async()=>{
  const app=await dualHost();
  app.config.threads=[dualMac];
  await app.press('刷新');
  assertHostRow(app,'WIN',/任务未连接/);
  app.config.threads=[dualMac,dualWin];
  await app.tick();
  assertHostRow(app,'WIN',/^已完成/);
  app.drop();await flush();
  assertHostRow(app,null);
  assert.deepEqual(app.outgoing(),[]);
});

test('拨轮灵敏度 · 默认一格，四档可选且重开仍按保存值切换，忽略重复按键',async()=>{
  const saved=new Map();
  const app=await localHost({saved});
  await app.right();assert.match(app.hud(),/任务乙/);
  for(const n of [2,3,4,1]){
    await app.press(n+' 格');
    assert.equal(saved.get('wheelSteps.v1'),n);
    const fresh=await localHost({saved});
    const reads=()=>fresh.requests.filter(r=>r.op==='read').length;
    const before=reads();
    for(let i=1;i<n;i++){
      await fresh.right();await fresh.turn(22,'right',true);
      assert.match(fresh.hud(),/任务甲/);
      assert.equal(reads(),before);
    }
    await fresh.right();assert.match(fresh.hud(),/任务乙/);
    assert.equal(reads(),before+1);
    assert.deepEqual(fresh.audioActions(),[]);
  }
});

test('拨轮灵敏度 · 反向、超过两秒停顿和换档均从第一格重新累计',async()=>{
  const app=await dualHost();
  await app.press('2 格');
  await app.right();await app.left();assertHostRow(app,'WIN',/^已完成/);
  app.config.clock+=2001;
  await app.left();assertHostRow(app,'WIN',/^已完成/);
  await app.press('3 格');
  await app.left();await app.left();assertHostRow(app,'WIN',/^已完成/);
  app.config.clock+=1500;
  await app.left();assert.match(app.hud(),/任务 01 \/ 03/);
  assertHostRow(app,'Mac',/^已完成/);
  assert.deepEqual(app.outgoing(),[]);
});

test('拨轮灵敏度 · 任务 00 进出各自计格，休眠清空半途进度，手机按钮始终单次切换',async()=>{
  const app=await dualHost();
  app.config.threads[0].projectLabel='Mac · 测试项目';
  await app.press('刷新');
  await app.press('2 格');
  await app.press('上个会话');assert.match(app.hud(),/任务 01 \/ 03/);
  await app.left();await app.press('休眠');await app.left();
  assert.equal(app.hud(),'');
  await app.press('唤醒');
  await app.left();assert.match(app.hud(),/任务 01 \/ 03/);
  await app.left();assert.match(app.hud(),/任务 00 \/ 03/);
  await app.right();assert.match(app.hud(),/任务 00 \/ 03/);
  await app.right();assert.match(app.hud(),/任务 01 \/ 03/);
  await app.press('下个会话');assertHostRow(app,'WIN',/^已完成/);
  assert.deepEqual(app.outgoing(),[]);assert.deepEqual(app.audioActions(),[]);
});

test('拨轮灵敏度 · 按下立刻录音且清空残余格数，录音和终稿左转一格立即取消',async()=>{
  const app=await dualHost();
  await app.press('2 格');
  await app.right();await app.click();
  assert.deepEqual(app.audioActions(),['start']);
  await app.left();assert.deepEqual(app.audioActions(),['start','cancel']);
  await app.right();assertHostRow(app,'WIN',/^已完成/);
  await app.right();assertHostRow(app,'Mac',/^已完成/);
  await localSentence(app);assert.equal(wakeDraft(app),'整段终稿');
  await app.left();assert.equal(wakeDraft(app),'');
  assert.match(app.hud(),/任务 03 \/ 03/);
  await app.left();assert.match(app.hud(),/任务 03 \/ 03/);
  await app.left();assertHostRow(app,'WIN',/^已完成/);
  assert.deepEqual(app.outgoing(),[]);
});

test('拨轮灵敏度 · 四格模式下校准只需各一次，厂商按键沿用档位，歪头仍一次切换',async()=>{
  const saved=new Map(),app=await localHost({saved});
  await app.press('4 格');await app.press('校准拨轮');
  for(const code of [80,81,82])await app.turn(code);
  assert.deepEqual([...saved.get('wheel')],['80/','81/','82/']);
  for(let i=0;i<3;i++)await app.turn(81);
  assert.match(app.hud(),/任务甲/);
  await app.turn(81);assert.match(app.hud(),/任务乙/);
  const tilt=await calibrated(true,1,new Map(),true);
  await tilt.press('4 格');
  lean(tilt,-14,18);await flush();
  assert.match(tilt.hud(),/任务乙/);
  assert.deepEqual(app.audioActions(),[]);assert.deepEqual(writes(tilt),[]);
});

test('拨轮灵敏度 · 同向连续计数排除重复事件，停顿后从一开始',async()=>{
  const app=await dualHost();
  await app.press('4 格');
  await app.right();await app.turn(22,'right',true);await app.right();
  assert.match(app.mobile(),/右转 · 连续 2 格/);
  assertHostRow(app,'WIN',/^已完成/);
  await app.left();assert.match(app.mobile(),/左转 · 连续 1 格/);
  await app.left();await app.left();await app.left();
  assert.match(app.mobile(),/左转 · 连续 4 格/);
  assert.match(app.hud(),/任务 01 \/ 03/);
  app.config.clock+=2001;await app.left();
  assert.match(app.mobile(),/左转 · 连续 1 格/);
  assert.match(app.hud(),/任务 01 \/ 03/);
});

async function fastDialHost(saved=new Map()){
  const app=await localHost({saved,createAvailable:true,macOutbox:true});
  app.config.threads=Array.from({length:12},(_,i)=>{
    const host=i%2?'Win':'Mac';
    return {id:i===0?'a':(i%2?'win:':'')+'dial-'+(i+1),title:host+' · 会话'+(i+1),projectLabel:host+' · 示例项目'};
  });
  await app.press('刷新');
  app.dial=async(direction,ms=100)=>{
    app.config.clock+=ms;
    await app[direction]();
  };
  app.atTask=n=>{
    assert.ok(app.hud().includes('任务 '+String(n).padStart(2,'0')+' / 12'),app.hud());
    if(n)assertHostRow(app,n%2?'Mac':'WIN',/./);
  };
  app.atTask(1);
  return app;
}

test('快拨加速 · 首格和反向逐个，连续同向 300 毫秒跳三项，301 毫秒回到逐个',async()=>{
  const app=await fastDialHost();
  await app.dial('right');app.atTask(2);
  await app.dial('right',300);app.atTask(5);
  await app.dial('right');app.atTask(8);
  await app.dial('right',301);app.atTask(9);
  await app.dial('left');app.atTask(8);
  await app.dial('left');app.atTask(5);
  await app.dial('right');app.atTask(6);
  assert.deepEqual(writes(app),[]);
});

test('快拨加速 · 首尾截停不循环，快速左拨不能误入 00，停稳后单格可以进入',async()=>{
  const app=await fastDialHost();
  for(const n of [2,5,8,11,12,12]){await app.dial('right');app.atTask(n);}
  for(const n of [11,8,5,2,1,1,1]){await app.dial('left');app.atTask(n);}
  await app.dial('left',301);app.atTask(0);
  assert.match(app.hud(),/示例项目/);
  await app.dial('right');app.atTask(1);
  assert.deepEqual(writes(app),[]);
  assert.deepEqual(app.audioActions(),[]);
});

test('快拨加速 · 快档覆盖多格慢档，二三五项和不加速重开后均生效',async()=>{
  for(const jump of [2,3,5,1]){
    const saved=new Map();
    const setup=await fastDialHost(saved);
    await setup.press('4 格');
    await setup.press(jump===1?'不加速':'跳 '+jump+' 个');
    const app=await fastDialHost(saved);
    await app.dial('right');app.atTask(2);
    await app.dial('right');app.atTask(2+jump);
    await app.dial('right',600);app.atTask(3+jump);
    await app.press('2 格');
    await app.dial('right');app.atTask(3+jump);
    await app.dial('right');app.atTask(4+jump);
  }
});

test('快拨加速 · 手机切换和休眠均中止加速，录音与草稿仍然一格取消',async()=>{
  const app=await fastDialHost();
  await app.dial('right');await app.dial('right');app.atTask(5);
  await app.press('下个会话');app.atTask(6);
  await app.dial('right');app.atTask(7);
  await app.press('休眠');await app.dial('right');assert.equal(app.hud(),'');
  await app.press('唤醒');await app.dial('right');app.atTask(8);
  await app.click();await app.dial('left');app.atTask(8);
  assert.deepEqual(app.audioActions(),['start','cancel']);
  await localSentence(app);assert.equal(wakeDraft(app),'整段终稿');
  await app.dial('left');assert.equal(wakeDraft(app),'');app.atTask(8);
  await app.dial('left');app.atTask(7);
  assert.deepEqual(writes(app),[]);
});

test('快拨加速 · 跳过的会话不读取，前两项回执倒序到达不会改写最后的目标',async()=>{
  const app=await fastDialHost();
  const pending=[];
  const normal=app.config.intercept;
  app.config.intercept=(r,reply)=>{
    if(r.op!=='read')return normal(r,reply);
    pending.push({id:r.threadId,reply});return true;
  };
  for(const n of [2,5,8]){await app.dial('right');app.atTask(n);}
  assert.deepEqual(pending.map(p=>p.id),['win:dial-2','dial-5','win:dial-8']);
  for(const item of pending.reverse()){
    item.reply({result:{task:'completed',messages:[{role:'Codex',text:'来自'+item.id}]}});
    await flush();app.atTask(8);
    const text=app.hud().replace(/\n/g,'');
    assert.match(text,/来自win:dial-8/);
    assert.doesNotMatch(text,/来自win:dial-2|来自dial-5/);
  }
  assert.deepEqual(writes(app),[]);
});

async function recoveringMac(state={}){
  const app=await localHost({state,macOutbox:true});
  const normal=app.config.intercept;
  app.config.threads=[
    {id:'a',title:'Mac · 当前项目',updatedAt:80},
    {id:'b',title:'Mac · 其他项目',updatedAt:60},
  ];
  const pending=[];
  app.config.intercept=(r,reply)=>{
    if(r.op==='pair')reply({result:{multiHost:true,winRecovery:true,desktopSpeech:true,
      delivery:'queue',steerAvailable:true,macOutbox:true,questionMenu:true}});
    else if(r.op==='list' && r.recoverWindows)pending.push(reply);
    else return normal(r,reply);
    return true;
  };
  await dualReconnect(app);
  assert.match(app.hud(),/Mac · 当前项目/);
  app.later=async ms=>{app.config.clock+=ms;await app.tick();};
  app.probes=()=>app.requests.filter(r=>r.op==='list' && r.recoverWindows===true);
  app.restoreWin=()=>pending.shift()({result:[{...dualWin,updatedAt:100}]});
  app.emptyWin=()=>pending.shift()({result:[]});
  app.submissions=()=>app.requests.filter(r=>['deliver','send','steer','create','answer'].includes(r.op));
  return app;
}

test('双机恢复 · 10 秒后只补 Windows，合并有序且不打断 Mac 正文翻页',async()=>{
  const app=await recoveringMac({messages:[{role:'Codex',text:'甲'.repeat(100)+'乙'.repeat(100)+'丙'.repeat(100)}]});
  await app.press('后页');
  const body=lensLines(app);
  assert.match(app.hud(),/2 \/ \d+/);
  await app.later(5000);assert.equal(app.probes().length,0);
  await app.later(5000);assert.equal(app.probes().length,1);
  assert.equal(app.probes()[0].multiHost,true);
  await app.later(5000);assert.equal(app.probes().length,1);
  app.restoreWin();await flush();
  assert.match(app.hud(),/任务 02 \/ 03/);
  assert.match(app.hud(),/Mac · 当前项目/);
  assert.match(app.hud(),/2 \/ \d+/);
  assert.deepEqual(lensLines(app),body);
  await app.later(60000);assert.equal(app.probes().length,1);
  assert.equal(app.requests.filter(r=>r.op==='read').at(-1).threadId,'a');
  await app.left();assert.match(app.hud(),/Win · 同名会话/);
  assert.equal(app.requests.filter(r=>r.op==='read').at(-1).threadId,dualWin.id);
  assert.deepEqual(app.submissions(),[]);
});

test('双机恢复 · 空结果保留 Mac 任务，退避后才重试，成功后停止补拉',async()=>{
  const app=await recoveringMac();
  await app.later(10000);assert.equal(app.probes().length,1);
  app.emptyWin();await flush();
  assert.match(app.hud(),/任务 01 \/ 02/);
  await app.later(15000);assert.equal(app.probes().length,1);
  await app.later(5000);assert.equal(app.probes().length,2);
  app.restoreWin();await flush();
  assert.match(app.hud(),/任务 02 \/ 03/);
  await app.later(60000);assert.equal(app.probes().length,2);
  assert.deepEqual(app.submissions(),[]);
});

test('双机恢复 · 录音、草稿及只读提问中的轮询不会补拉或投递',async()=>{
  for(const phase of ['record','draft','question']){
    const app=await recoveringMac();
    if(phase==='record')await app.click();
    if(phase==='draft')await app.type('保留我的草稿');
    if(phase==='question'){
      app.config.voiceState={task:'input',prompt:choiceFixture()};
      await app.tick();
      assert.match(app.hud(),/选哪个方案/);
    }
    await app.later(10000);
    assert.equal(app.probes().length,0,phase);
    if(phase==='record')assert.deepEqual(app.audioActions(),['start']);
    if(phase==='draft')assert.equal(wakeDraft(app),'保留我的草稿');
    if(phase==='question')assert.match(app.hud(),/选哪个方案/);
    assert.deepEqual(app.submissions(),[]);
  }
});

test('双机恢复 · 旧连接补拉的迟到响应不得改写新连接',async()=>{
  const app=await recoveringMac();
  await app.later(10000);assert.equal(app.probes().length,1);
  await dualReconnect(app);
  app.restoreWin();await flush();
  assert.match(app.hud(),/任务 01 \/ 02/);
  assert.match(app.hud(),/Mac · 当前项目/);
  assert.doesNotMatch(app.hud(),/Win · 同名会话/);
  assert.deepEqual(app.submissions(),[]);
});

test('双机恢复 · 补拉期间转到其他会话，旧结果暂缓合并且下轮保留新选择',async()=>{
  const app=await recoveringMac();
  await app.later(10000);assert.equal(app.probes().length,1);
  await app.right();assert.match(app.hud(),/Mac · 其他项目/);
  app.restoreWin();await flush();
  assert.match(app.hud(),/任务 02 \/ 02/);
  await app.later(20000);assert.equal(app.probes().length,2);
  app.restoreWin();await flush();
  assert.match(app.hud(),/任务 03 \/ 03/);
  assert.match(app.hud(),/Mac · 其他项目/);
  assert.equal(app.requests.filter(r=>r.op==='read').at(-1).threadId,'b');
  assert.deepEqual(app.submissions(),[]);
});

test('上架 · 镜片所有文字、通知和隐藏层遵守单色、透明底、兼容字号',async()=>{
 const app=await paired();
 const nodes=app.glasses.filter(n=>n.kind==='Text');
 assert.equal(nodes.length,12);
 for(const n of nodes){
   assert.equal(value(n.styles.textColor),0x44ff66);
   assert.equal(n.styles.backgroundColor.argb,0);
   assert.ok([16,18,20,22,24,26,28,30,32].includes(value(n.styles.fontSize)));
   assert.equal(n.props.maxLines,1);
 }
 assert.equal(value(nodes.at(-1).styles.fontSize),22);
 assert.ok(app.phone.filter(n=>n.kind==='Text').some(n=>value(n.styles.textColor)!==0x44ff66));
});

test('上架 · 相机或剪贴板拒绝均可降级到手动配对，不主动连接',async()=>{
 const app=await host(new Map(),undefined,{scanDenied:true,pasteDenied:true});
 await app.press('扫码配对');assert.match(app.mobile(),/相机未授权.*手动输入/);
 await app.press('粘贴配对');assert.match(app.mobile(),/剪贴板不可用.*手动输入/);
 assert.deepEqual(app.connections,[]);
 app.fields[0].props.bind.set(pairing);
 await app.press('配对');await app.reopen();
 assert.deepEqual(app.connections,[endpoint]);
});

test('上架 · 确认窗口内不能用按键误发，取消、内容变化和切后台均不清空',async()=>{
 const app=await paired();
 await app.type('保留这个草稿');await app.press('清空');
 assert.equal(app.config.modal.bind.get(),true);
 await app.click();await app.left();
 assert.deepEqual(writes(app),[]);
 assert.equal(value(app.fields[1].props.bind),'保留这个草稿');
 await app.press('取消');
 assert.equal(value(app.fields[1].props.bind),'保留这个草稿');
 await app.press('清空');await app.type('新编辑');await app.press('确认删除');
 assert.equal(value(app.fields[1].props.bind),'新编辑');
 await app.press('清空');app.config.visibility({target:'phone',visible:false});
 assert.equal(app.config.modal.bind.get(),false);
 assert.equal(value(app.fields[1].props.bind),'新编辑');
 await app.press('清空');await app.press('确认删除');
 assert.equal(value(app.fields[1].props.bind),'');
});

for(const remote of ['success','error','offline'])test('上架 · 忘记配对明确确认，区分本地与远端撤销 '+remote,async()=>{
 const saved=new Map([['macDevice.v1',{url:endpoint,certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}]]);
 const app=await host(saved);
 app.config.intercept=(r,reply)=>{
  if(r.op!=='forgetDevice')return false;
  reply(remote==='success'?{result:{ok:true}}:{error:'暂时不可用'});return true;
 };
 await app.reopen();
 if(remote==='offline')await app.press('断开');
 await app.type('保留草稿');
 await app.press('忘记配对');
 assert.equal(saved.has('macDevice.v1'),true);
 assert.equal(app.requests.some(r=>r.op==='forgetDevice'),false);
 await app.press('取消');
 assert.equal(value(app.fields[1].props.bind),'保留草稿');
 await app.press('忘记配对');await app.press('确认删除');await flush();
 assert.equal(saved.has('macDevice.v1'),false);
 assert.equal(value(app.fields[1].props.bind),'');
 assert.equal(app.requests.filter(r=>r.op==='forgetDevice').length,remote==='offline'?0:1);
 assert.equal(app.config.revocations,1);
 assert.match(app.mobile(),remote==='success'?/Mac 已撤销授权/:/撤销未确认/);
});

for(const localMic of [true,false])test('上架 · 首次开麦先告知，取消和重复点按不会采集，确认后仅用眼镜 '+(localMic?'Mac':'雷鸟'),async()=>{
 const saved=new Map(),app=await host(saved,undefined,{localMic,clock:100000,firstAudioNotice:true});
 app.config.intercept=(r,reply)=>{
  if(r.op==='pair')reply({result:{delivery:'queue',desktopSpeech:true}});
  else if(r.op==='speech')reply({result:{ok:true,continuous:true}});
  else return false;return true;
 };
 const noCapture=()=>{assert.equal(app.starts.length,0);assert.equal(app.requests.some(r=>r.op==='speech'),false);assert.equal(app.config.audioSources,undefined);};
 await app.connect();
 await app.click();noCapture();assert.match(app.hud(),localMic?/音频传至 Mac/:/雷鸟转写可能联网/);
 await app.click();noCapture();
 await app.left();noCapture();assert.match(app.hud(),/未录音/);
 await app.click();app.config.clock+=16000;await app.click();noCapture();
 app.config.clock+=500;await app.click();await flush();
 assert.equal(saved.get(localMic?'macAudioNotice.v1':'rayAudioNotice.v1'),localMic?'1'.repeat(64):true);
 assert.ok(!saved.has(localMic?'rayAudioNotice.v1':'macAudioNotice.v1'));
 if(localMic)assert.deepEqual(Array.from(app.config.audioSources,s=>s.kind),['glasses']);
 else assert.deepEqual(app.starts,['glasses']);
 await app.left();assert.deepEqual(writes(app),[]);
});

test('镜片隐私 · 敏感格式整项隐藏，手机正文及查看原文不变，普通数值不受影响',async()=>{
 const app=await reading29('测量 500 mV，输出 1.5 V');
 for(const text of ['密码是短串','验\n证码 ８３２６','OTP 3912','配对码为四位','API_KEY=q4','密钥是红色',
   'Authorization: Bearer abcd','test.user+qa@example.org','138 0000 1234','11010119900101002X',
   '4111-1111-1111-1111','一三八零零零零一二三四','qvJ2D_xLuQ5Ma9H43rTagisM','qvJ2D_xLuQ5M\n  a9H43rTagisM','7681','wss://10.0.0.1/path']){
   app.config.value=text;await app.tick();
   assert.deepEqual(lensLines(app),['内容已遮蔽','请在手机核对','',''],text);
   await app.press('查看原文');assert.ok(app.mobile().includes(text.replace(/\s+/gu,' ')),text);await app.press('返回正文');
 }
 app.config.value='测量 500 mV，输出 1.5 V，时间 2026-12-29 12:33:05';await app.tick();
 assert.match(lensLines(app).join(''),/500 mV，输出 1.5 V/);
});
test('镜片隐私 · 邮箱跨页、改字号及查看手机原文时都不露首尾',async()=>{
 const app=await reading29('甲'.repeat(97)+'sample-user@example.org'+'乙'.repeat(110));
 for(let i=0;i<3;i++){
   if(i)await app.press('后页');
   assert.match(app.hud(),/请在手机核对/);
   assert.doesNotMatch(lensLines(app).join(''),/sample|example|user|org|甲|乙/);
 }
 await app.press('眼镜');await app.press('22 px');
 assert.match(app.hud(),/请在手机核对/);assert.doesNotMatch(app.hud(),/example|user|org/);
});
test('镜片隐私 · 流式前缀先于裁切及合并检测，确认仍提交完整终稿',async()=>{
 const app=await wakeHost(),draftText='这个密码是银杏松柏';
 await app.click();phraseEvent(app,'密钥'+ '甲'.repeat(145)+'银杏松柏');
 await transitionFire(app,100);
 assert.match(app.hud(),/请在手机核对/);assert.doesNotMatch(app.hud(),/银杏松柏/);
 assert.match(app.mobile(),/银杏松柏/);
 phraseEvent(app,'银杏松柏',{revision:2});await transitionFire(app,100);
 assert.doesNotMatch(app.hud(),/银杏松柏/);assert.match(app.mobile(),/银杏松柏/);
 await wakeSay(app,draftText);assert.equal(wakeDraft(app),draftText);
 assert.doesNotMatch(app.hud(),/银杏松柏/);assert.match(app.hud(),/草稿已遮蔽/);
 wakeNoSend(app);await app.click();expectWrite(app,'send','a',draftText);
});
test('镜片隐私 · 提问全页遮蔽，手机显示原始选项，转动不会漏出第二页',async()=>{
 const q=choiceFixture();
 q.questions[0]={title:'今天如何处理',options:['栗子','月亮','测试用户 qa@example.org','银杏松柏']};
 const app=await choiceHost(q);
 assert.match(app.hud(),/请在手机核对/);assert.doesNotMatch(app.hud(),/栗子|月亮|测试用户|example/);
 assert.match(app.mobile(),/栗子/);
 await app.right();assert.doesNotMatch(app.hud(),/example|银杏松柏/);assert.match(app.mobile(),/银杏松柏/);
 await app.click();assert.deepEqual(answersSent(app),[]);
});
test('镜片隐私 · 任务标题及完成条先检查再截断，手机标题保持原样',async()=>{
 const app=await wakeHost({task:'running',connect:false});
 app.config.threads[0].title='只显示在手机上的项目名称，邮箱 qa@example.org';
 await app.connect();assert.match(app.mobile(),/qa@example.org/);
 assert.doesNotMatch(app.hud(),/项目名称|example/);
 app.config.task='completed';await app.tick();
 assert.match(notice(app),/完成：.*请在手机核对/);assert.doesNotMatch(notice(app),/项目名称|example/);
});
test('镜片隐私 · 录音期间新回复、提问及 Mac 预览均独立遮蔽',async()=>{
 const app=await localHost({task:'running',real:async r=>r.action==='start'?{ok:true,continuous:true}:{ok:true,partial:'口令是松子'}});
 await app.click();app.feed(spoken(4800));await flush();await transitionFire(app,100);
 assert.match(app.hud(),/请在手机核对/);assert.match(app.mobile(),/口令是松子/);
 app.config.voiceState={messages:[{role:'Codex',text:'银杏松柏'.repeat(6)+' OTP 1882'}]};await app.tick();
 assert.doesNotMatch(app.hud(),/松子|银杏松柏|1882/);
 app.config.voiceState={task:'input',prompt:{...choiceFixture(),questions:[{title:'红豆花生'.repeat(6)+' Token: wtwo',options:['安全']}]}};await app.tick();
 assert.doesNotMatch(app.hud(),/松子|红豆花生|wtwo/);await app.left();assert.deepEqual(writes(app),[]);
});
test('镜片隐私 · 回执使用完整任务名判定，手机照常显示，提示到期后两端清空',async()=>{
 const app=await queuedHost();
 app.config.threads[0].title='松子栗子花生测试项目名称 qa@example.org';
 await app.press('刷新');assert.match(app.mobile(),/松子栗子/);
 await localSentence(app);await app.click();
 const id=writes(app)[0].operationId;
 await transitionFire(app,4000);
 app.config.voiceState={latestTurnId:'b',recentTurns:[{id:'b',userClientIds:[id]}]};await app.tick();
 assert.match(popupText(app),/发送成功.*请在手机核对/);assert.doesNotMatch(app.hud(),/松子栗子/);
 assert.match(app.mobile(),/发送成功 · 松子栗子/);
 await transitionFire(app,4000);assert.equal(popupText(app),'');assert.doesNotMatch(app.mobile(),/发送成功/);
});
test('镜片隐私 · 返回的异常状态和错误详情不透传到镜片',async()=>{
 const app=await host();
 app.config.timing={finishedAt:'qa@example.org'};await app.connect();
 assert.match(app.mobile(),/qa@example\.org/);assert.doesNotMatch(app.hud(),/example/);
 app.config.intercept=(r,reply)=>{if(r.op==='read'){reply({error:'OTP: 4392'});return true;}};
 await app.tick();assert.match(app.mobile(),/4392/);assert.doesNotMatch(app.hud(),/4392/);
});

for(const grant of ['refuse','timeout'])test('上架 · Mac 无响应时先清本机，宿主授权撤销异常单独提示 '+grant,async()=>{
 const saved=new Map([['macDevice.v1',{url:endpoint,certificateSha256:'a'.repeat(64),device:'d'.repeat(43)}],
   ['macAudioNotice.v1','a'.repeat(64)],['pendingSpeech.v1',{text:'无效旧草稿'}]]);
 const app=await host(saved,undefined,{clock:100000});
 let finish,late;
 app.config.intercept=(r,reply)=>{if(r.op==='forgetDevice'){late=reply;return true;}return false;};
 app.config.onRevoke=async()=>{if(grant==='refuse')throw Error('denied');await new Promise(res=>{finish=res;});};
 await app.reopen();
 await app.press('忘记配对');await app.press('确认删除');
 for(const key of ['macDevice.v1','pendingSpeech.v1','macAudioNotice.v1'])assert.equal(saved.has(key),false,key);
 assert.equal(app.config.revocations,undefined);
 await transitionFire(app,3000);
 assert.equal(app.config.revocations,1);
 if(grant==='timeout')await transitionFire(app,3000);
 assert.match(app.mobile(),/本机已忘记.*Mac 撤销未确认.*雷鸟 AI 核对连接授权/);
 await app.connect();assert.match(app.hud(),/任务甲/);
 finish?.();late({result:{ok:true}});await flush();
 assert.doesNotMatch(app.mobile(),/Mac 已撤销授权/);
 assert.match(app.hud(),/任务甲/);assert.deepEqual(writes(app),[]);
});

for(const prior of [true,'2'.repeat(64)])test('上架 · 换绑后不继承旧版或其他 Mac 录音确认 '+typeof prior,async()=>{
 const saved=new Map([['macAudioNotice.v1',prior]]);
 const app=await host(saved,undefined,{clock:100000,localMic:true,firstAudioNotice:true});
 app.config.intercept=(r,reply)=>{if(r.op!=='pair')return false;reply({result:{delivery:'queue',desktopSpeech:true}});return true;};
 await app.connect();await app.click();
 assert.match(app.hud(),/眼镜音频传至 Mac/);assert.equal(app.config.audioSources,undefined);
 assert.equal(app.requests.some(r=>r.op==='speech'),false);await app.left();
});
