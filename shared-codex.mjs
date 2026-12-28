import { lstat, readlink, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import WebSocket from 'ws';

// Reader for the queue-mode bridge only. Never take ownership of a thread or
// subscribe to desktop requests. A new read-only thread gets its own creator.
const allowed = new Set([
  'thread/list', 'thread/read', 'thread/turns/list', 'thread/items/list', 'project/read',
  'thread/queue/list', 'thread/queue/add', 'turn/steer',
]);
const events = new Set(['turn/started', 'turn/completed', 'thread/status/changed', 'thread/queue/changed']);
const unavailable = () => Error('本机 Codex 共享服务不可用');
const check = ok => { if (!ok) throw unavailable(); };

async function endpoint(home) {
  check(typeof process.getuid === 'function' && typeof home === 'string' && isAbsolute(home));
  check(resolve(home) !== '/' && !home.split('/').includes('..'));
  const uid = process.getuid();
  const dir = await realpath(home);
  const control = join(dir, 'app-server-control');
  const sock = join(control, 'app-server-control.sock');
  const root = await lstat(resolve(home));
  // CODEX_HOME may be 0755. Its control directory must be user-private.
  check(root.isDirectory() && root.uid === uid && !(root.mode & 0o022));
  for (let parent=dirname(dir); parent!=='/'; parent=dirname(parent)) {
    const ancestor = await lstat(parent);
    // Allow the system sticky temp directory, never a replaceable ancestor.
    check(ancestor.isDirectory() && (ancestor.uid === uid || ancestor.uid === 0));
    check(!(ancestor.mode & 0o022) || (ancestor.uid === 0 && (ancestor.mode & 0o1000)));
  }
  const folder = await lstat(control);
  check(folder.isDirectory() && folder.uid === uid && !(folder.mode & 0o077));
  const link = await lstat(sock);
  check(link.uid === uid);
  let target = sock;
  if (link.isSymbolicLink()) {
    // The Mac CLI uses a per-user shorter path to stay below sockaddr_un's limit.
    target = await readlink(sock);
    const parent = join(await realpath('/tmp'), 'codex-daemon-' + uid);
    check(/^[a-f0-9]{64}$/.test(basename(target)) && target === join(parent, basename(target)));
    const tmp = await lstat(parent);
    check(tmp.isDirectory() && tmp.uid === uid && !(tmp.mode & 0o077));
  }
  const file = await lstat(target);
  check(file.isSocket() && file.uid === uid && !(file.mode & 0o077) && Buffer.byteLength(target) < 104);
  return { dir, target, dev:file.dev, ino:file.ino };
}

class SharedConnection {
  #socket;
  #next = 0;
  #pending = new Map();
  onEvent;
  onClose;
  error;

  constructor(target) {
    // Do not expose an arbitrary URL, use TCP, handle redirects or invoke a CLI.
    this.#socket = new WebSocket('ws://localhost/rpc', {
      createConnection: () => createConnection({path:target}),
      handshakeTimeout:2500, followRedirects:false, perMessageDeflate:false, maxPayload:16*1024*1024,
    });
    this.#socket.on('error', () => this.close());
    this.#socket.once('close', () => this.close());
    this.#socket.on('message', (data,binary) => {
      if (binary) return this.close();
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return this.close(); }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return this.close();
      // Server requests can share an ID with an outstanding client RPC. Never
      // answer, reject, forward, or consume the RPC slot for any such request.
      if ('method' in msg) {
        if (!('id' in msg) && events.has(msg.method) && typeof msg.params?.threadId === 'string') {
          this.onEvent?.({method:msg.method, params:{threadId:msg.params.threadId}});
        }
        return;
      }
      const settle = this.#pending.get(msg.id);
      if (!settle) return;
      if (msg.error) settle(Error(String(msg.error.message ?? '共享服务请求失败')));
      else if ('result' in msg) settle(null,msg.result);
      else this.close();
    });
  }

  async initialize(home, before) {
    await new Promise((resolve,reject)=>{
      this.#socket.once('open',resolve);
      this.#socket.once('close',()=>reject(unavailable()));
    });
    const current = await endpoint(home);
    check(before.target === current.target && before.dir === current.dir &&
          before.ino === current.ino && before.dev === current.dev);
    const info = await this.#request('initialize',{
      clientInfo:{name:'codex_io',title:'Codex iO',version:'0.2.14'},
      capabilities:{experimentalApi:true,requiredHumanApproval:false,requestAttestation:false},
    },3000);
    check(info?.platformFamily === 'unix' && typeof info.codexHome === 'string' &&
          [resolve(home),before.dir].includes(info.codexHome));
    this.#socket.send(JSON.stringify({jsonrpc:'2.0',method:'initialized'}));
  }

  call(method, params = {}) {
    if (!allowed.has(method)) return Promise.reject(Error('此操作需要在桌面端完成'));
    return this.#request(method,params,20000);
  }

  #request(method, params, timeout) {
    if (this.error || this.#socket.readyState !== WebSocket.OPEN) return Promise.reject(this.error ?? unavailable());
    const id = ++this.#next;
    return new Promise((resolve,reject)=>{
      const settle = (error,result) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const timer = setTimeout(()=>settle(Error('Codex 请求超时 ('+method+')')),timeout);
      this.#pending.set(id,settle);
      try {
        this.#socket.send(JSON.stringify({jsonrpc:'2.0',id,method,params}),err=>{ if (err) this.close(); });
      } catch { this.close(); }
    });
  }

  close() {
    if (this.error) return;
    this.error = unavailable();
    for (const settle of this.#pending.values()) settle(this.error);
    this.#socket.terminate();
    this.onClose?.();
  }
}

export async function connectSharedCodex(home) {
  let connection;
  try {
    const before = await endpoint(home);
    connection = new SharedConnection(before.target);
    await connection.initialize(home,before);
    if (connection.error) throw connection.error;
    return connection;
  } catch {
    connection?.close();
    throw unavailable();
  }
}
