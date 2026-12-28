const sampleRate = 16_000;
const maxChunk = 12_288;
// Signed 16-bit mono PCM. Allow two 20 ms capture frames after the stop signal.
// The native decoder takes short windows. A continuous session advances the
// window, not the microphone, and renews its watchdog on every valid packet.
const second=sampleRate*2;
function quietCut(pcm) {
  // Prefer a quiet 80 ms interval late in the window. In uninterrupted speech
  // keep at least one second for the next decode. Each sample belongs to one
  // final window only, regardless of how many previews have been published.
  let best=16*second, low=Infinity;
  for(let start=12*second;start<=17*second;start+=640){
    let sum=0,energy=0;
    for(let i=start;i<start+2560;i+=2){
      const x=pcm.readInt16LE(i);
      sum+=x;energy+=x*x;
    }
    const variance=energy-sum*sum/1280;
    if(variance<=low){low=variance;best=start+1280;}
  }
  return best;
}
const maxBytes = sampleRate * 2 * 20 + 2 * 640;

function append(session, { sequence, pcm }) {
  if (sequence !== session.sequence) throw new Error('录音分片顺序错误，请重新录音');
  if (typeof pcm !== 'string' || !pcm.length || pcm.length > maxChunk / 3 * 4) {
    throw new Error('录音分片大小无效');
  }
  const bytes = Buffer.from(pcm, 'base64');
  // Buffer.from alone also accepts truncated or non-base64 input.
  if (bytes.length % 2 || bytes.toString('base64') !== pcm) throw new Error('录音分片格式无效');
  if (session.size + bytes.length > maxBytes) throw new Error('录音超过 20 秒，请分段说');
  bytes.copy(session.pcm, session.size);
  session.size += bytes.length;
  session.sequence++;
}

// Reject promptly even when a backend is still shutting down after an abort.
async function invoke(session, run) {
  const { signal } = session.controller;
  signal.throwIfAborted();
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  const abort = () => rejectAbort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await Promise.race([run(signal), aborted]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function createSpeechHandler(backend) {
  // One desktop recognizer, one owner, including while checking or converting.
  let active;
  function release(session, error) {
    if (active !== session) return;
    active = undefined;
    clearTimeout(session.timer);
    session.socket.off('close', session.onClose);
    if (error) session.controller.abort(error);
    session.pcm?.fill(0, 0, session.size);
    session.pcm = undefined;
    session.partial = undefined;
    session.committed='';
  }
  function deadline(session, ms, message) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => release(session, new Error(message)), ms);
    session.timer.unref?.();
  }

  // Only a client that opted into previews receives interim text. Decode a
  // snapshot, never a live buffer, and never block an audio acknowledgement.
  // Final recognition is serialized after any in-flight preview.
  function preview(session, voiced) {
    const partial=session.partial;
    session.partial=undefined;
    if (voiced) session.voicedAt=session.size;
    const last=session.snapshotSize??0;
    if (!session.preview && session.size>=30720 && (!last || session.size-last>=46080) &&
        session.voicedAt>last && session.size<sampleRate*2*19) {
      const copy=Buffer.from(session.pcm.subarray(0,session.size));
      session.snapshotSize=session.size;
      const signal=session.controller.signal;
      session.preview=Promise.resolve().then(async()=>{
        if (active!==session || session.phase!=='recording' || signal.aborted) return;
        const text=await backend.convert(copy,signal);
        if (active===session && session.phase==='recording' && !signal.aborted &&
            typeof text==='string' && /[\p{L}\p{N}]/u.test(text)) {
          session.partial=Array.from(session.committed+text.trim()).slice(-120).join('');
        }
      }).catch(()=>{}).finally(()=>{
        copy.fill(0);
        session.preview=undefined;
      });
    }
    return partial?{ok:true,partial}:{ok:true};
  }

  async function commit(session,cut) {
    if(session.preview)await session.preview;
    session.controller.signal.throwIfAborted();
    if(session.voicedAt>0){
      const piece=await invoke(session,signal=>backend.convert(session.pcm.subarray(0,cut),signal));
      session.controller.signal.throwIfAborted();
      if(typeof piece!=='string')throw Error('语音识别未完成');
      // Preserve the full text across decoder calls. Never send a truncated
      // prefix if the resulting message would exceed the bridge contract.
      if(piece.trim())session.committed+=piece.trim();
      if(session.committed.length>1500)throw Error('语音稿超过 1500 字，未发送');
    }
    const left=session.size-cut;
    session.pcm.copyWithin(0,cut,session.size);
    session.pcm.fill(0,left,session.size);
    session.size=left;
    session.voicedAt=Math.max(0,(session.voicedAt??0)-cut);
    session.snapshotSize=0;
    session.partial=undefined;
  }

  async function continuousChunk(session,request){
    deadline(session,35000,'语音传输中断');
    if(request.voiced===true)session.voicedAt=session.size;
    const tail=session.size-session.voicedAt;
    if(!session.voicedAt && session.size>=2*second){
      // Retain pre-roll for the beginning of a word after a long pause.
      const left=second/2;
      session.pcm.copyWithin(0,session.size-left,session.size);
      session.pcm.fill(0,left,session.size);
      session.size=left;
      return {ok:true};
    }
    const pause=session.voicedAt>0 && tail>=1.5*second;
    if(pause || session.size>=18*second){
      session.phase='decoding';
      const cut=pause?session.size-second/2:quietCut(session.pcm);
      await commit(session,cut);
      session.phase='recording';
      deadline(session,35000,'语音传输中断');
      return request.preview===true && session.committed?
        {ok:true,partial:Array.from(session.committed).slice(-120).join('')}:{ok:true};
    }
    return request.preview===true?preview(session,false):{ok:true};
  }

  async function start(socket, rate, continuous) {
    if (active) throw new Error('电脑语音正在使用，请稍后重试');
    if (rate !== sampleRate) throw new Error('需要 16000 Hz 单声道录音');
    if (socket.readyState !== undefined && socket.readyState !== 1) throw new Error('语音连接已断开');
    const session = { socket, controller: new AbortController(), phase: 'checking', size: 0, sequence: 0, continuous, committed:'', voicedAt:0 };
    active = session;
    session.onClose = () => release(session, new Error('语音连接已断开'));
    socket.once('close', session.onClose);
    deadline(session, 10_000, '电脑语音检查超时');
    try {
      await invoke(session, signal => backend.check(signal));
      session.controller.signal.throwIfAborted();
      session.pcm = Buffer.alloc(maxBytes);
      session.phase = 'recording';
      // Older clients keep their original contract.
      deadline(session, 35_000, '录音传输超时');
      return continuous?{ok:true,continuous:true}:{ok:true};
    } catch (error) {
      release(session, error);
      throw error;
    }
  }

  return async function transcribe(request, socket) {
    const { action } = request;
    if (action === 'start') return start(socket, request.sampleRate, request.continuous===true);
    const session = active;
    if (!session && action === 'cancel') return { ok: true };
    if (session?.socket !== socket) throw new Error('当前连接没有录音，请重新开始');
    if (action === 'cancel') {
      release(session, new Error('语音已取消'));
      return { ok: true };
    }
    if (session.phase !== 'recording') throw new Error('语音处理中，请稍候');
    if (action === 'chunk') {
      try {
        append(session, request);
        if(session.continuous)return await continuousChunk(session,request);
        if (request.preview===true) return preview(session,request.voiced===true);
        return { ok: true };
      } catch (error) {
        // Never transcribe an incomplete utterance after a skipped or corrupt packet.
        release(session, error);
        throw error;
      }
    }
    if (action !== 'finish') throw new Error('无效的语音操作');
    session.phase = 'finishing';
    deadline(session, 36_000, '电脑语音识别超时');
    try {
      if(session.continuous){
        if(session.size)await commit(session,session.size);
        const text=session.committed.trim();
        if(!text)throw Error('没听清，请再说一次');
        return {text};
      }
      if (!session.size) throw new Error('没有收到眼镜录音');
      if(session.preview)await session.preview;
      session.controller.signal.throwIfAborted();
      const pcm = session.pcm.subarray(0, session.size);
      const text = await invoke(session, signal => backend.convert(pcm, signal));
      session.controller.signal.throwIfAborted();
      if (typeof text !== 'string' || !text.trim()) throw new Error('没听清，请再说一次');
      return { text: text.trim() };
    } finally {
      release(session);
    }
  };
}
