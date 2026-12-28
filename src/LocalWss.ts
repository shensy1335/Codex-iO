import { Buffer, crypto, tls, type TLSSocket } from 'rapp';
import { localTrust, type LocalTrust } from './BuildTrust';
import { privateEndpoint } from './PairEndpoint';

export function knownMac(link:{url:string;certificateSha256:string;device?:string}):LocalTrust|undefined {
  const pin=localTrust;
  if(pin && link.device && /^[A-Za-z0-9_-]{43}$/.test(link.device) && privateEndpoint(link.url) && link.url==='wss://'+pin.host+':7446/codex' &&
     link.certificateSha256===pin.certificateSha256)return pin;
  return undefined;
}

// The Mac bridge sends only uncompressed JSON and control frames. Use the
// SDK's verified TLS socket with the signed app's single explicit trust root.
// No device credential is written before the peer completes the WSS upgrade.
export class LocalWss {
  readyState=0;
  onopen?:()=>void;
  onerror?:()=>void;
  onmessage?:(e:{data:string})=>void;
  onclose?:(e:{code:number;reason:string})=>void;
  private conn:TLSSocket;
  private input:Buffer=Buffer.alloc(0);
  private code=1006;
  private reason='';
  private accept:string;
  private limit=1024*1024;
  constructor(pin:LocalTrust) {
    const key=crypto.randomBytes(16).toString('base64');
    this.accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const s=this.conn=tls.connect({host:pin.host,port:7446,ca:pin.ca,rejectUnauthorized:true,connectTimeoutMs:10000});
    s.on('error',()=>{if(this.readyState<2)this.onerror?.();s.destroy();});
    s.on('close',()=>{
      this.readyState=3;
      this.onclose?.({code:this.code,reason:this.reason});
    });
    s.setTimeout(10000,()=>s.destroy());
    s.once('secureConnect',()=>{
      if(this.readyState!==0 || !s.authorized || !s.encrypted){s.destroy();return;}
      s.write(['GET /codex HTTP/1.1','Host: '+pin.host+':7446','Upgrade: websocket',
        'Connection: Upgrade','Sec-WebSocket-Key: '+key,'Sec-WebSocket-Version: 13','',''].join('\r\n'));
      s.on('data',(chunk:Uint8Array)=>{
        try{this.receive(chunk);}catch{this.onerror?.();s.destroy();}
      });
    });
  }
  private receive(chunk:Uint8Array) {
    if(this.readyState>=2)return;
    this.input=Buffer.concat([this.input,chunk]);
    if(!this.readyState) {
      const end=this.input.indexOf('\r\n\r\n');
      if(end<0 && this.input.length<=8192)return;
      if(end<0 || end>8192)throw Error('Upgrade too long');
      const fields=this.input.toString('latin1',0,end).split('\r\n');
      const header=(name:string)=>fields.filter(h=>h.toLowerCase().startsWith(name+':'))
        .map(h=>h.slice(name.length+1).trim()).join(',');
      if(!/^HTTP\/1\.1 101( |$)/.test(fields[0]) || header('upgrade').toLowerCase()!=='websocket' ||
         !header('connection').toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
         header('sec-websocket-accept')!==this.accept || header('sec-websocket-extensions') ||
         header('sec-websocket-protocol'))throw Error('Invalid WSS response');
      this.input=this.input.subarray(end+4);
      this.readyState=1;
      this.conn.setTimeout(65000);
      this.onopen?.();
    }
    while(this.readyState===1 && this.input.length>=2) {
      const b=this.input;
      const op=b[0]&15;
      if((b[0]&240)!==128 || (b[1]&128) || ![1,8,9,10].includes(op))throw Error('Unsupported frame');
      const size=b[1],start=size===126?4:size===127?10:2;
      if(op>=8 && size>125)throw Error('Invalid control');
      if(b.length<start)return;
      if(start===10 && b.readUInt32BE(2)!==0)throw Error('Oversize');
      const len=start===4?b.readUInt16BE(2):start===10?b.readUInt32BE(6):size;
      if(len>this.limit)throw Error('Oversize');
      if(b.length<start+len)return;
      const data=b.subarray(start,start+len);
      this.input=b.subarray(start+len);
      if(op===1)this.onmessage?.({data:data.toString('utf8')});
      if(op===9)this.frame(10,data);
      if(op===8){
        this.code=len>=2?data.readUInt16BE(0):1005;
        this.reason=data.toString('utf8',2);
        this.close();
      }
    }
  }
  private frame(op:number,data:Buffer){
    if(this.readyState!==1 || data.length>65536)throw Error('连接未就绪或消息过长');
    const len=data.length,start=len<126?2:len<65536?4:10;
    const out=Buffer.alloc(start+4+len);
    out[0]=128|op;
    out[1]=128|(start===2?len:start===4?126:127);
    if(start===4)out.writeUInt16BE(len,2);
    if(start===10)out.writeUInt32BE(len,6);
    const mask=crypto.randomBytes(4);
    out.set(mask,start);
    for(let i=0;i<len;i++)out[start+4+i]=data[i]^mask[i%4];
    this.conn.write(out);
  }
  send(text:string){this.frame(1,Buffer.from(text));}
  close(){
    if(this.readyState>=2)return;
    if(this.readyState===1){
      this.frame(8,Buffer.alloc(0));
      this.conn.setTimeout(1500);
      this.conn.end();
    } else this.conn.destroy();
    this.readyState=2;
  }
}
