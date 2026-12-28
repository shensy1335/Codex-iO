import { audioCapture, Buffer, type AudioSource, type AudioBinaryFrame, type AudioFrame } from 'rapp';

type Request = (payload: Record<string, unknown>) => Promise<unknown>;
const rate = 16000;
// 240 ms of mono PCM16 = 7680 bytes, or 10240 base64 characters before framing.
const packetBytes = 7680;
const maxPendingPackets=64;

function supported(s: AudioSource) {
  return s.kind === 'glasses' && s.provenance !== 'simulator' &&
    Number.isInteger(s.sampleRate) && s.sampleRate >= 8000 && s.sampleRate <= 96000 &&
    Number.isInteger(s.channels) && s.channels >= 1 && s.channels <= 4 &&
    /^(?:pcm(?:s|signed|int)?16|s16|int16)(?:bit)?(?:le)?$/i.test((s.format || '').replace(/[-_ ]/g, ''));
}

function describe(s: AudioSource) {
  return s.sampleRate + 'Hz ×' + s.channels + ' ' + String(s.format).slice(0, 20);
}

async function detect() {
  const caps = await audioCapture.capabilities();
  if (caps.provenance === 'simulator') throw new Error('模拟器不能使用眼镜麦克风');
  let sources = caps.sources;
  if (!sources.some(supported) && typeof audioCapture.sources === 'function') {
    sources = await audioCapture.sources().catch(() => sources);
  }
  const choices = sources.filter(supported);
  const source = choices.find(s => s.channelId === 'microphone.24h') ||
    choices.find(s => s.sampleRate === rate && s.channels === 1) || choices[0];
  if (!source) {
    const real = sources.filter(s => s.kind === 'glasses' && s.provenance !== 'simulator');
    if (real.length) throw new Error('眼镜格式不支持 ' + real.slice(0, 2).map(describe).join(' / '));
    if (!sources.length) throw new Error('未发现眼镜麦克风，请检查雷鸟 AI 连接和录音权限');
    const kinds = sources.slice(0, 3).map(s => String(s.kind).slice(0, 16)).join('/');
    throw new Error('未发现真实眼镜麦克风，仅检测到 ' + kinds);
  }
  if (!caps.available) throw new Error('眼镜录音未就绪，请检查权限和占用 ' + describe(source));
  return { source, binary: caps.binaryFrames === true };
}

export async function checkGlassesMic() {
  try {
    const { source } = await detect();
    return '已检测到眼镜 ' + describe(source) +
      (source.sampleRate === rate && source.channels === 1 ? ' · 直传' : ' → 16kHz 单声道');
  } catch (error) {
    return error instanceof Error ? error.message : '眼镜麦克风查询失败，请检查录音权限';
  }
}

// Causal polyphase FIR, with fractional time carried between SDK callbacks.
// Filter before decimation so high frequencies cannot fold into speech.
class Mono16 {
  private history = new Float32Array(64);
  private kernels: Float32Array[] = [];
  private cursor = 0;
  private phase = 0;

  constructor(private readonly hz: number, private readonly channels: number) {
    if (hz === rate) return;
    const cutoff = 0.43 * Math.min(1, rate / hz);
    for (let p = 0; p <= 64; p++) {
      const taps = new Float32Array(64);
      let sum = 0;
      for (let n = 0; n < 64; n++) {
        const x = Math.PI * (n - 31 - p / 64);
        const a = 2 * Math.PI * n / 63;
        const window = 0.42 - 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a);
        taps[n] = window * (x === 0 ? 2 * cutoff : Math.sin(2 * cutoff * x) / x);
        sum += taps[n];
      }
      for (let n = 0; n < 64; n++) taps[n] /= sum;
      this.kernels.push(taps);
    }
  }

  push(bytes: Uint8Array | number[], emit: (sample: number) => void) {
    for (let i = 0; i < bytes.length;) {
      let sample = 0;
      for (let ch = 0; ch < this.channels; ch++, i += 2) {
        sample += ((bytes[i] | (bytes[i + 1] << 8)) << 16) >> 16;
      }
      sample /= this.channels;
      if (this.hz === rate) {
        emit(Math.round(sample));
        continue;
      }
      this.cursor = (this.cursor - 1) & 63;
      this.history[this.cursor] = sample;
      this.phase += rate;
      while (this.phase >= this.hz) {
        this.phase -= this.hz;
        const taps = this.kernels[Math.round(this.phase * 64 / rate)];
        let out = 0;
        for (let j = 0; j < 64; j++) out += taps[j] * this.history[(this.cursor + j) & 63];
        emit(Math.max(-32768, Math.min(32767, Math.round(out))));
      }
    }
  }
}

// Evaluate 20 ms blocks after downmix and resampling. Remove DC before
// measuring level, and require a short run of energy to ignore clicks.
class VoiceActivity {
  private sum = 0;
  private square = 0;
  private count = 0;
  private evidence = 0;
  private silentBlocks = 0;
  private floor = 60;
  private lastSound = 0;
  private blocks = 0;
  heard = false;

  push(sample: number) {
    this.sum += sample;
    this.square += sample * sample;
    if (++this.count !== 320) return;
    const rms = Math.sqrt(Math.max(0, this.square / 320 - (this.sum / 320) ** 2));
    this.count = this.sum = this.square = 0;
    this.blocks++;
    const threshold = Math.max(this.heard ? 125 : 190, this.floor * (this.heard ? 1.9 : 2.8));
    if (rms >= threshold) {
      this.lastSound = Date.now();
      this.silentBlocks = 0;
      this.evidence = Math.min(5, this.evidence + 1);
      if (this.evidence >= 4) this.heard = true;
    } else {
      this.silentBlocks++;
      this.evidence = Math.max(0, this.evidence - 1);
      this.floor = Math.min(350, this.floor * 0.94 + rms * 0.06);
    }
  }
  get quietMs(){return this.heard?Math.max(0,Date.now()-this.lastSound):0;}
  get voiced(){return this.heard && this.silentBlocks<14;}
}

// audioCapture is application-wide, and speech RPCs share one stream per socket.
// A cancelled stream must relinquish both before another session can start.
let owner: Capture | undefined;

export class GlassesMic {
  private capture?: Capture;
  private cancelled=false;
  constructor(private readonly request: Request, private readonly onFailure: (msg: string) => void, private readonly preview:(text:string)=>void) {}

  async start(): Promise<void> {
    if (owner?.closing) await owner.closing;
    if(this.cancelled)throw Error('语音已取消');
    if (owner) throw new Error('眼镜麦克风正在使用');
    const capture = new Capture(this.request, this.onFailure,this.preview);
    this.capture = owner = capture;
    try { await capture.open(); }
    catch (error) { capture.close(); throw error; }
  }

  get heard() { return this.capture?.activity.heard === true; }
  get quietMs(){return this.capture?.activity.quietMs??0;}

  async finish(): Promise<string> {
    if (!this.capture) throw new Error('尚未开始录音');
    return this.capture.finish();
  }

  cancel(): void {
    this.cancelled=true;
    this.capture?.close();
  }
}

class Capture {
  readonly activity = new VoiceActivity();
  private listeners: Array<() => void> = [];
  private opening?: ReturnType<typeof audioCapture.startStream>;
  private stopping?: ReturnType<typeof audioCapture.stopStream>;
  private ready = false;
  private finishing = false;
  private remote = false;
  private error = '语音已取消';
  private epoch?: number;
  private sequence = 0;
  private size = 0;
  private queued=0;
  private packet = Buffer.alloc(packetBytes);
  private used = 0;
  private wire: Promise<unknown> = Promise.resolve();
  closing?: Promise<void>;

  constructor(private readonly request: Request, private readonly onFailure: (msg: string) => void, private readonly preview:(text:string)=>void) {}

  private check() {
    if (this.closing) throw new Error(this.error);
  }

  private fail(message: string) {
    if (this.closing) return;
    this.error = message;
    this.close();
    // The open/finish caller handles its own rejection. While recording, errors
    // arrive out of band and the scene needs a single notification.
    if (this.ready && !this.finishing) this.onFailure(message);
  }

  async open() {
    const { source, binary } = await detect();
    this.check();
    const matches = (s: AudioSource) => supported(s) && s.sourceId === source.sourceId &&
      s.channelId === source.channelId && s.sampleRate === source.sampleRate && s.channels === source.channels;
    const converter = source.sampleRate === rate && source.channels === 1
      ? undefined : new Mono16(source.sampleRate, source.channels);
    this.remote = true;
    this.wire = this.request({ op: 'speech', action: 'start', sampleRate: rate, continuous:true });
    const ack=await this.wire as {continuous?:boolean}|undefined;
    if(ack?.continuous!==true)throw Error('请更新 Mac 桥接以支持长录音');
    this.check();

    const frame = (f: AudioFrame | AudioBinaryFrame) => {
      if (this.closing) return;
      if (f.sourceId !== source.sourceId || f.channelId !== source.channelId ||
          f.sampleRate !== source.sampleRate || f.channels !== source.channels ||
          f.bytes.length % (2 * source.channels) ||
          ('packet' in f && f.packet) || (this.epoch !== undefined && this.epoch !== f.epoch)) {
        this.fail('眼镜音频来源或格式已变化');
        return;
      }
      this.epoch = f.epoch;
      if (!converter) this.append(f.bytes);
      else converter.push(f.bytes, sample => {
        this.activity.push(sample);
        this.packet[this.used++] = sample & 255;
        this.packet[this.used++] = (sample >> 8) & 255;
        this.size += 2;
        if (this.used === packetBytes) this.flush();
      });
    };
    this.listeners.push(audioCapture.onError(() => this.fail('眼镜录音失败，请检查连接和授权')));
    this.listeners.push(audioCapture.onSourceChanged(change => {
      if (this.finishing && change.stopped && !change.lost?.length) return;
      if (change.stopped || change.lost?.length || change.active.length !== 1 || !matches(change.active[0])) {
        this.fail('眼镜麦克风已断开');
      }
    }));
    this.listeners.push(binary ? audioCapture.onBinaryData(frame) : audioCapture.onData(frame));
    this.check();
    this.opening = Promise.resolve().then(() => {
      this.check();
      return audioCapture.startStream({
        sources: [source], mode: 'independent', onSourceLoss: 'stopAll', delivery: binary ? 'binary' : 'json',
      });
    });
    // Early SDK frames must not leave the phone before the actual source is confirmed.
    this.wire = this.opening.then(() => undefined, () => undefined);
    const started = await this.opening;
    this.check();
    if (started.delivery === 'sourcePackets' || !started.streaming || started.deliveryFailed || started.active.length !== 1 ||
        !matches(started.active[0]) || (this.epoch !== undefined && this.epoch !== started.epoch)) {
      throw new Error('眼镜麦克风不可用');
    }
    this.epoch = started.epoch;
    this.ready = true;
  }

  private append(bytes: Uint8Array | number[]) {
    const count = bytes.length;
    this.size += count;
    for (let i = 0; i < count; i += 2) {
      this.activity.push(((bytes[i] | (bytes[i+1] << 8)) << 16) >> 16);
      this.packet[this.used++] = bytes[i];
      this.packet[this.used++] = bytes[i+1];
      if (this.used === packetBytes) this.flush();
    }
  }

  private flush() {
    if (!this.used) return;
    if(this.closing){this.used=0;return;}
    if(this.queued>=maxPendingPackets){
      this.used=0;
      this.fail('语音传输积压，已停止且未发送');
      return;
    }
    ++this.queued;
    const sequence = this.sequence++;
    const voiced=this.activity.voiced;
    const pcm = this.packet.toString('base64', 0, this.used);
    this.used = 0;
    // Queue writes without holding an SDK frame buffer or awaiting stopStream
    // from its own callback. Bound outstanding packets, not recording time.
    this.wire = this.wire.then(() => {
      if (this.ready && !this.closing) return this.request({op:'speech',action:'chunk',sequence,pcm,preview:!this.finishing,voiced}).then(result=>{
        const line=(result as {partial?:unknown})?.partial;
        if(!this.closing && !this.finishing && typeof line==='string' && line.trim())
          this.preview(Array.from(line.replace(/[\s\p{C}]+/gu,' ').trim()).slice(-120).join(''));
      });
    }).catch(error=>this.fail(error instanceof Error && error.message.includes('1500')?
        '语音稿超过 1500 字，未发送':'传输语音失败，请检查电脑连接')).finally(()=>{this.queued--;});
  }

  private stop() {
    if (!this.opening) return;
    if (!this.stopping) this.stopping = this.opening.then(() => audioCapture.stopStream());
    return this.stopping;
  }

  private unsubscribe() {
    for (const off of this.listeners.splice(0)) off();
  }

  async finish(): Promise<string> {
    this.check();
    if (!this.ready || this.finishing) throw new Error('录音尚未就绪或已结束');
    this.finishing = true;
    try {
      const stopped = await this.stop();
      this.check();
      this.unsubscribe();
      if (stopped?.deliveryFailed) throw new Error('眼镜录音传输不完整');
      if (!this.size) throw new Error('未收到眼镜音频');
      this.flush();
      await this.wire;
      this.check();
      this.wire = this.request({ op: 'speech', action: 'finish' });
      const result = await this.wire as { text?: unknown } | undefined;
      this.check();
      this.remote = false;
      if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('没听清，请再说一次');
      return result.text.trim();
    } finally { this.close(); }
  }

  close() {
    if (this.closing) return;
    this.closing = Promise.resolve().then(async () => {
      this.unsubscribe();
      this.packet.fill(0);
      await this.stop()?.catch(() => undefined);
      if (this.remote) {
        // A pending finish may take 36 seconds. Cancel it on the same socket immediately.
        await this.request({ op: 'speech', action: 'cancel' }).catch(() => undefined);
      }
    }).finally(() => { if (owner === this) owner = undefined; });
  }
}
