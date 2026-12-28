import { createSenseVoice } from './sensevoice.mjs';
import { identityFor } from './mac-identity.mjs';
import { networkInterfaces } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { once } from 'node:events';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';
import { createNewChats } from './new-chats.mjs';
import { createOperationStore } from './operation-store.mjs';
import { createSpeechHandler } from './wetype-speech.mjs';

import { createBridgeServer, friendlyError } from './bridge-server.mjs';

process.umask(0o077);
const { values } = parseArgs({ options: {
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
    this.child.on('error', error => this.fail(error));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.once('close', () => this.fail(new Error('Codex App Server 已断开')));
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => this.receive(line));
  }

  fail(error) {
    if (this.error) return;
    this.error = error;
    for (const request of this.waiting.values()) request.settle(error);
    this.waiting.clear();
    this.onClose?.();
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if ('id' in message && 'method' in message) {
      // This client has no approval dialog. Reject the server request instead of granting anything.
      this.send({ id: message.id, error: { code: -32601, message: '该请求需在 Codex 客户端处理' } });
    } else if ('id' in message) {
      this.waiting.get(message.id)?.settle(message.error ? new Error(message.error.message) : null, message.result);
    } else if (message.method) {
      this.onEvent?.(message);
    }
  }

  send(message) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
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
    await this.call('initialize', { clientInfo: { name: 'codex_io', title: 'Codex iO', version: '0.2.6' }, capabilities: { experimentalApi: true } });
    this.send({ method: 'initialized' });
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}

const executable = findCodex();
const localArgs = ['app-server', '--listen', 'stdio://'];
const socketArgs = ['app-server', 'proxy', ...(values.socket ? ['--sock', values.socket] : [])];

async function connect() {
  const shared = new CodexConnection(executable, socketArgs, !values.socket);
  try {
    await shared.initialize();
    return { codex: shared, shared: true };
  } catch (error) {
    shared.close();
    if (values.socket) throw error;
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
  const [first, second] = host.split('.').map(Number);
  const privateAddress = [10, 127].includes(first) || (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31);
  if (!isIPv4(host) || !privateAddress || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请指定本机的私有 IPv4 地址和有效端口');
  }
  const present=()=>Object.values(networkInterfaces()).flat().some(n=>n?.address===host);
  if(!values['check-codex']&&!present())throw Error('等待已配置私网地址恢复');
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
    shared, delivery: 'queue', newChats,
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
    const identity = await identityFor(fileURLToPath(new URL('./.bridge',import.meta.url)),host);
    const bridge = await createBridgeServer(codex, { host, port, identity, ...options });
    const onClose = codex.onClose;
    let stopping=false;
    const stop=async(code=0)=>{
      if(stopping)return;
      stopping=true;
      setTimeout(()=>process.exit(code),4000).unref();
      cleanup(); await onClose?.();codex.close();process.exit(code);
    };
    codex.onClose = () => void stop(1);
    if(codex.error)throw codex.error;
    process.once('SIGTERM',()=>void stop());
    process.once('SIGINT',()=>void stop());
    // macOS retains the bound listener while a link is down. Avoid interrupting local tasks.
    let offline=false;
    setInterval(()=>{const down=!present();if(down!==offline){offline=down;console.log(down?'等待私网地址恢复':'私网地址已恢复')}},10000).unref();
    if (voice.issue) console.log(voice.issue);
    const pairing = [bridge.url, bridge.fingerprint, bridge.token].join('|');
    try {
      const manifestPath = new URL('./manifest.json', import.meta.url);
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.networkHosts?.length !== 1 || manifest.networkHosts[0] !== host) {
        manifest.networkHosts = [host];
        throw Error('安装包白名单与 Mac 私网地址不一致');
      }
      if (values.qr) {
        const { default: QRCode } = await import('qrcode');
        const folder = new URL('./.bridge/', import.meta.url);
        await mkdir(folder, { recursive: true });
        const image = await QRCode.toBuffer(pairing, { width: 550, margin: 4, errorCorrectionLevel: 'M' });
        const tmp=new URL('pair.tmp',folder);
        await writeFile(tmp,image,{mode:0o600});
        await rename(tmp,new URL(`phone-pair-${port}.png`,folder));
        console.log(`手机在 Codex iO 内扫码配对。请勿转发 .bridge/phone-pair-${port}.png`);
      }
    } catch (error) {
      await bridge.close();
      throw error;
    }
    console.log(`Codex iO ${bridge.url} (${shared ? '共享服务' : '本地独立服务'})`);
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
