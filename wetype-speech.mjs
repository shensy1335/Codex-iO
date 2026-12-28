const sampleRate = 16_000;
const maxChunk = 12_288;
// Signed 16-bit mono PCM. Allow two 20 ms capture frames after the stop signal.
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
  }
  function deadline(session, ms, message) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => release(session, new Error(message)), ms);
    session.timer.unref?.();
  }

  async function start(socket, rate) {
    if (active) throw new Error('电脑语音正在使用，请稍后重试');
    if (rate !== sampleRate) throw new Error('需要 16000 Hz 单声道录音');
    if (socket.readyState !== undefined && socket.readyState !== 1) throw new Error('语音连接已断开');
    const session = { socket, controller: new AbortController(), phase: 'checking', size: 0, sequence: 0 };
    active = session;
    session.onClose = () => release(session, new Error('语音连接已断开'));
    socket.once('close', session.onClose);
    deadline(session, 10_000, '电脑语音检查超时');
    try {
      await invoke(session, signal => backend.check(signal));
      session.controller.signal.throwIfAborted();
      session.pcm = Buffer.alloc(maxBytes);
      session.phase = 'recording';
      // Network transport may add delay, but never increases the sample limit.
      deadline(session, 35_000, '录音传输超时');
      return { ok: true };
    } catch (error) {
      release(session, error);
      throw error;
    }
  }

  return async function transcribe(request, socket) {
    const { action } = request;
    if (action === 'start') return start(socket, request.sampleRate);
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
      if (!session.size) throw new Error('没有收到眼镜录音');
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
