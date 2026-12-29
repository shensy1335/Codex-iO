// A phone connection gets its own Windows session and remote authorization list.
// The Windows service is a Codex iO bridge, never a raw App Server endpoint.
import {readFileSync, lstatSync} from 'node:fs';
import {join} from 'node:path';
import {isIPv4} from 'node:net';
import {connect} from 'node:tls';
import {X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import WebSocket from 'ws';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const offline = () => new Error('Win 未连接，请检查远程电脑和私网后刷新');
const uncertain = () => Object.assign(new Error('Win 提交结果未知，请核对原会话'), {uncertain:true});
// A real 24-thread Windows list can take over four seconds on a warm
// connection. Keep a finite deadline independent of pairing and reads.
const listTimeoutMs = 10_000;
const operations = new Set(['read','deliver','send','steer','create','receipt']);
const changes = new Set(['turn/completed','turn/started','thread/status/changed','thread/queue/changed']);

function endpoint(config) {
  const address = new URL(config.url);
  const ip = address.hostname;
  if (!isIPv4(ip) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|127\.0\.0\.1$)/.test(ip) ||
      address.protocol !== 'wss:' || !address.port || address.pathname !== '/codex' ||
      address.search || address.hash || address.username || address.password ||
      !/^[a-f\d]{64}$/i.test(config.fingerprint) || !/^[\w-]{32,128}$/.test(config.token))
    throw offline();
  return address;
}

export function loadWindows(directory) {
  const path = join(directory,'windows.json');
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 4096 || st.mode & 0o077 || st.uid !== process.getuid()) throw offline();
    const config = JSON.parse(readFileSync(path,'utf8'));
    endpoint(config);
    return config;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Win 配置无效或权限不正确，已停用远程连接');
    return undefined;
  }
}

// No application bytes are sent during certificate discovery. Only the
// out-of-band pin may establish the trust anchor for actual authenticated WSS.
async function pinnedCA(address, fingerprint) {
  const socket = connect({host:address.hostname, port:Number(address.port),
    minVersion:'TLSv1.2', rejectUnauthorized:false});
  try {
    await once(socket,'secureConnect',{signal:AbortSignal.timeout(1800)});
    const cert = new X509Certificate(socket.getPeerCertificate().raw);
    if (cert.fingerprint256.replaceAll(':','').toLowerCase() !== fingerprint.toLowerCase() ||
        cert.checkIP(address.hostname) !== address.hostname || cert.ca ||
        Date.parse(cert.validFrom)>Date.now() || Date.parse(cert.validTo)<=Date.now()) throw offline();
    return cert;
  } finally {
    socket.destroy();
  }
}

export function labelThread(thread, remote) {
  const {id,projectLabel} = thread;
  if (typeof id !== 'string' || !id || (remote ? !uuid.test(id) : id.startsWith('win:'))) throw offline();
  const name = remote ? 'Win · ' : 'Mac · ';
  return {
    id:remote ? 'win:'+id : id, host:remote?'win':'mac',
    title:name+String(thread.title||'未命名会话').slice(0,180),
    ...(projectLabel ? {projectLabel:name+String(projectLabel).slice(0,160)} : {}),
  };
}

export class WindowsHost {
  #config;
  #notify;
  #socket;
  #cert;
  #closed=false;
  #listing;
  #ids=new Set();
  #pending=new Map();
  #sequence=0;

  constructor(config, notify) {
    this.#config=config;
    this.#notify=notify;
  }

  #disconnect(socket) {
    if (!socket || socket!==this.#socket) return;
    this.#socket=undefined;
    this.#ids.clear();
    for (const item of this.#pending.values()) {
      clearTimeout(item.timer);
      item.reject(item.writing ? uncertain() : offline());
    }
    this.#pending.clear();
    socket.terminate();
  }

  close() {
    this.#closed=true;
    this.#disconnect(this.#socket);
  }

  #receive(socket, data, binary) {
    if (this.#socket!==socket) return;
    let msg;
    try { if (!binary) msg=JSON.parse(data.toString()); } catch {}
    if (!msg || typeof msg!=='object') return this.#disconnect(socket);
    if (msg.event) {
      if (changes.has(msg.event) && this.#ids.has(msg.threadId))
        this.#notify({event:msg.event,threadId:'win:'+msg.threadId});
      return;
    }
    const item=this.#pending.get(msg.id);
    if (!item) return;
    this.#pending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.error) {
      if (msg.uncertain || /结果未知|连接已断开|超时/.test(msg.error))
        item.reject(item.writing ? uncertain() : offline());
      else item.reject(new Error('Win · '+String(msg.error).slice(0,180)));
    } else if (msg.result == null) item.reject(item.writing ? uncertain() : offline());
    else item.resolve(msg.result);
  }

  #call(request, timeout, writing=false) {
    const socket=this.#socket;
    if (this.#closed || socket?.readyState!==WebSocket.OPEN || this.#pending.size>=32)
      return Promise.reject(offline());
    const id=++this.#sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.#disconnect(socket),timeout);
      this.#pending.set(id,{resolve,reject,writing,timer});
      try {
        socket.send(JSON.stringify({...request,id}),error=>{ if(error)this.#disconnect(socket); });
      } catch { this.#disconnect(socket); }
    });
  }

  async #open() {
    const address=endpoint(this.#config);
    const ca=this.#cert ??= await pinnedCA(address,this.#config.fingerprint);
    if (this.#closed) throw offline();
    const socket=this.#socket=new WebSocket(address,{
      ca:ca.toString(), rejectUnauthorized:true, minVersion:'TLSv1.2', agent:false,
      followRedirects:false, handshakeTimeout:2000, maxPayload:512*1024, perMessageDeflate:false,
    });
    socket.on('error',()=>this.#disconnect(socket));
    socket.once('close',()=>this.#disconnect(socket));
    socket.on('message',(bytes,binary)=>this.#receive(socket,bytes,binary));
    await once(socket,'open',{signal:AbortSignal.timeout(2300)});
    if (this.#closed || socket!==this.#socket || !socket._socket.authorized ||
        !ca.raw.equals(socket._socket.getPeerCertificate().raw)) throw offline();
    const mode=await this.#call({op:'pair', token:this.#config.token},1800);
    if (mode.delivery!=='queue' || !mode.macOutbox || !mode.createAvailable || !mode.summaryToggle) throw offline();
  }

  async #list() {
    try {
      if (this.#closed) throw offline();
      if (this.#socket?.readyState!==WebSocket.OPEN) await this.#open();
      const rows=await this.#call({op:'list'},listTimeoutMs);
      if (!Array.isArray(rows)) throw offline();
      const seen=new Set();
      const result=[];
      for (const item of rows.slice(0,24)) {
        if (!item || !uuid.test(item.id) || seen.has(item.id)) continue;
        result.push({...labelThread(item,true),updatedAt:Number(item.updatedAt)||0});
        seen.add(item.id);
      }
      this.#ids=seen;
      return result;
    } catch {
      this.#disconnect(this.#socket);
      throw offline();
    }
  }

  list() {
    this.#listing ??= this.#list().finally(()=>{this.#listing=undefined;});
    return this.#listing;
  }

  async route(request, stillSelected) {
    const {op,operationId,text,expectedTurnId,confirmed,delivery,requireIdle,summary,choices,outbox}=request;
    const threadId=request.threadId.slice(4);
    if (!operations.has(op) || !uuid.test(threadId)) throw Error('Win 请求无效');
    // Reauthorize on a fresh socket before sending anything to a task.
    if (this.#listing || !this.#ids.has(threadId) || this.#socket?.readyState!==WebSocket.OPEN) await this.list();
    if (!stillSelected() || !this.#ids.has(threadId)) throw Error('Win 会话已变化，请刷新');
    const writing=op!=='read' && op!=='receipt';
    const timeout=op==='create'?80000:op==='send'||op==='steer'?35000:12000;
    const args = op==='read' ? {choices,outbox} : op==='receipt' ? {operationId}
      : {operationId,text,expectedTurnId,confirmed,delivery,requireIdle,summary};
    const result=await this.#call({op,threadId,...args},timeout,writing);
    if (op==='create' || (op==='receipt' && result.state==='done' && result.result?.thread)) {
      const created=op==='create'?result:result.result;
      const id=created?.thread?.id;
      if (!uuid.test(id) || id===threadId || !created.turnId) throw uncertain();
      created.thread=labelThread(created.thread,true);
      this.#ids.add(id);
    }
    return result;
  }
}
