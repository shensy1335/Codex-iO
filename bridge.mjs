import {loadWindows} from './windows-host.mjs';
import { createSenseVoice } from './sensevoice.mjs';
import { makeListener,loadHost,isPrivate } from './network.mjs';
import { networkInterfaces, homedir } from 'node:os';
import { join } from 'node:path';
import { connectSharedCodex } from './shared-codex.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';
import { createNewChats } from './new-chats.mjs';
import { createInputRequests, unsupportedRequest } from './request-input.mjs';
import { createOperationStore } from './operation-store.mjs';
import { createSpeechHandler } from './wetype-speech.mjs';

import { createBridgeServer, friendlyError } from './bridge-server.mjs';

process.umask(0o077);
const { values } = parseArgs({ options: {
  follow: { type: 'boolean' },
  bind: { type: 'string', default: '127.0.0.1' },
  port: { type: 'string', default: '7443' },
  'codex-bin': { type: 'string' },
  socket: { type: 'string' },
  'check-codex': { type: 'boolean' },
  qr: { type: 'boolean' },
  sensevoice: { type: 'boolean' },
} });

function findCodex() {
  if (values['codex-bin']) return values['codex-bin'];
  if (process.platform !== 'win32') return 'codex';
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command',
      '$p = Get-AppxPackage -Name OpenAI.Codex; if ($p) { Join-Path $p.InstallLocation "app/resources/codex.exe" }',
    ], { encoding: 'utf8', windowsHide: true }).trim() || 'codex.exe';
  } catch {
    return 'codex.exe';
  }
}

class CodexConnection {
  waiting = new Map();
  sequence = 0;
  onEvent;
  onClose;

  constructor(executable, args, quiet = false) {
    this.child = spawn(executable, args, { stdio: ['pipe', 'pipe', quiet ? 'ignore' : 'inherit'], windowsHide: true });
    // Leave requests from a shared desktop/proxy session to its own client.
    if (args.length === 3 && args[0] === 'app-server' && args[1] === '--listen' && args[2] === 'stdio://') {
      this.inputs = createInputRequests((reply, done) => this.send(reply, done));
    }
    this.child.on('error', error => this.fail(error));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.once('close', () => this.fail(new Error('Codex App Server 已断开')));
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => this.receive(line));
  }

  fail(error) {
    if (this.error) return;
    this.error = error;
    this.inputs?.close();
    for (const request of this.waiting.values()) request.settle(error);
    this.waiting.clear();
    this.onClose?.();
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (this.error || this.closed || !message || typeof message !== 'object') return;
    if ('id' in message && 'method' in message) {
      // Approval, secret input and every other unsupported request stay rejected.
      if (!this.inputs?.accept(message)) this.send(unsupportedRequest(message.id));
    } else if ('id' in message) {
      this.waiting.get(message.id)?.settle(message.error ? new Error(message.error.message) : null, message.result);
    } else if (message.method) {
      this.inputs?.notify(message);
      this.onEvent?.(message);
    }
  }

  inputPrompt(threadId, turnId) {
    return this.inputs?.inputPrompt(threadId, turnId);
  }

  async answerInput(threadId, turnId, id, choices) {
    return this.inputs?.answerInput(threadId, turnId, id, choices) ?? false;
  }

  send(message, done) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', done);
  }

  call(method, params = {}) {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const settle = (error, result) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => settle(new Error(`Codex 请求超时 (${method})`)), 20_000);
      this.waiting.set(id, { settle });
      this.send({ id, method, params });
    });
  }

  async initialize() {
    await this.call('initialize', { clientInfo: { name: 'codex_io', title: 'Codex iO', version: '0.2.40' }, capabilities: { experimentalApi: true } });
    this.send({ method: 'initialized' });
  }

  close() {
    this.closed = true;
    this.inputs?.close();
    this.child.stdin.end();
    this.child.kill();
  }
}

const executable = findCodex();
const localArgs = ['app-server', '--listen', 'stdio://'];
const socketArgs = ['app-server', 'proxy', ...(values.socket ? ['--sock', values.socket] : [])];

async function connect() {
  // The default Mac socket speaks WebSocket frames. A raw proxy pipe
  // cannot receive line-delimited JSON. Never start or replace a daemon.
  if (!values.socket && process.platform==='darwin') {
    try {
      const shared = await connectSharedCodex(process.env.CODEX_HOME || join(homedir(),'.codex'));
      return { codex:shared, shared:true };
    } catch { /* no suitable local listener, retain the private reader */ }
  } else {
    const shared = new CodexConnection(executable, socketArgs, !values.socket);
    try {
      await shared.initialize();
      return { codex:shared, shared:true };
    } catch(error) {
      shared.close();
      if(values.socket)throw error;
    }
  }
  const codex = new CodexConnection(executable, localArgs, true);
  try {
    await codex.initialize();
    return { codex, shared: false };
  } catch (error) {
    codex.close();
    throw error;
  }
}

function voiceSupport() {
  if (!values.sensevoice) return {issue:'Mac 尚未启用本地转写'};
  const backend=createSenseVoice();
  try {backend.check();return {backend}}
  catch {return {issue:'Mac 本地语音组件或模型缺失'}}
}

async function main() {
  const host = values.bind;
  const port = Number(values.port);
  if ((!isPrivate(host) && host!=='127.0.0.1') || !Number.isInteger(port) || port<1 || port>65535)
    throw Error('请指定本机的私有 IPv4 地址和有效端口');
  const dir=fileURLToPath(new URL('./.bridge/',import.meta.url));
  const select=async()=>values.follow?loadHost(dir):
    Object.values(networkInterfaces()).flat().some(n=>n?.address===host)?host:null;
  const { codex, shared } = await connect();
  const newChats = createNewChats({
    reader: codex,
    async openCreator() {
      const creator = new CodexConnection(executable, localArgs, true);
      try { await creator.initialize(); return creator; }
      catch (error) { creator.close(); throw error; }
    },
  });
  const voice = voiceSupport();
  const options = {
    windows:loadWindows(fileURLToPath(new URL('./.bridge/',import.meta.url))),
    shared, delivery: 'queue', onePage:true, newChats,
    outboxDir:join(dir,'outbox'),
    deviceDir:fileURLToPath(new URL('./.bridge/devices/',import.meta.url)),
    operationStore: createOperationStore(fileURLToPath(new URL('./.bridge/operations/', import.meta.url))),
    transcribe: voice.backend ? createSpeechHandler(voice.backend) : undefined,
    speechIssue: voice.issue,
  };
  const cleanup = () => { voice.backend?.close(); void newChats.close(); };
  try {
    if (values['check-codex']) {
      const probe = await createBridgeServer(codex, options);
      try { await checkDesktop(probe); } finally { await probe.close(); }
      return;
    }
    const listener=makeListener({dir,port,qr:values.qr,codex,options,select});
    let stopping=false,monitor;
    const stop=async(code=0)=>{
      if(stopping)return;
      stopping=true;
      clearInterval(monitor);
      setTimeout(()=>process.exit(code),4000).unref();
      await listener.close().catch(()=>{});
      cleanup();codex.close();process.exit(code);
    };
    codex.onClose = () => void stop(1);
    if(codex.error)throw codex.error;
    process.once('SIGTERM',()=>void stop());
    process.once('SIGINT',()=>void stop());
    let refreshing=false;
    const refresh=async()=>{
      if(stopping||refreshing)return;
      refreshing=true;
      try {await listener.refresh();}
      catch {console.error('监听失败，请检查私网地址、证书权限和端口占用，稍后重试');}
      finally {refreshing=false;}
    };
    monitor=setInterval(refresh,3000);
    await refresh();
    if(!listener.url)console.log('等待所选私网恢复');
    if(voice.issue)console.log(voice.issue);
  } catch (error) {
    cleanup();
    if (!values['check-codex']) codex.close();
    throw error;
  } finally {
    if (values['check-codex']) { cleanup(); codex.close(); }
  }
}

// Exercise the same loopback WSS routes as the phone. No message text or secrets in output.
async function checkDesktop(bridge) {
  const client = new WebSocket(bridge.url, { ca: bridge.certificate, handshakeTimeout: 4000 });
  const queue = new Map();
  let id = 0;
  client.on('message', raw => {
    const reply = JSON.parse(raw);
    queue.get(reply.id)?.(reply);
  });
  function request(fields) {
    const key = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('桌面联调超时')), 25000);
      queue.set(key, reply => {
        clearTimeout(timer);
        queue.delete(key);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result);
      });
      client.send(JSON.stringify({ id: key, ...fields }));
    });
  }
  try {
    await once(client, 'open');
    const { shared, delivery, createAvailable, desktopSpeech, speechIssue } = await request({ op: 'pair', token: bridge.token });
    const list = await request({ op: 'list' });
    if (!list.length) throw new Error('会话列表为空，未验证历史读取');
    const selected = list.find(item => item.id === process.env.CODEX_THREAD_ID) ?? list[0];
    const data = await request({ op: 'read', threadId: selected.id });
    if (!Array.isArray(data.messages) || !data.task) throw new Error('未收到会话历史或状态');
    if (delivery !== 'queue' || !data.queueAvailable) throw new Error('桌面队列不可用');
    console.log(JSON.stringify({ transport: 'wss', shared, threads: list.length, messages: data.messages.length, task: data.task,
      delivery, queueAvailable: data.queueAvailable, createAvailable, hasProjectLabel: Boolean(selected.projectLabel),
      desktopSpeech, speechIssue }));
  } finally {
    client.close();
  }
}

main().catch(error => { console.error(friendlyError(error)); process.exitCode = 1; });
