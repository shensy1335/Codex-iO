import { open } from 'node:fs/promises';

const maxAgeMs = 15 * 60_000;
const replyMarker = '<send_user_message_question_reply>';

// Codex serializes questionItemId as a JSON tuple inside the reply JSON.
// Match the call ID itself, never a substring or a value in the answer text.
function answersQuestion(text, questionId) {
  if (typeof text !== 'string' || !text.trimStart().startsWith(replyMarker)) return false;
  const body = text.trimStart().slice(replyMarker.length).replace(/<\/send_user_message_question_reply>\s*$/u, '').trim();
  if (body === questionId) return true;
  let replies;
  try { replies = JSON.parse(body); } catch { return false; }
  if (!Array.isArray(replies)) return false;
  return replies.some(reply => {
    let id = reply?.questionItemId;
    if (id === questionId) return true;
    if (typeof id === 'string') {
      try { id = JSON.parse(id); } catch { return false; }
    }
    return Array.isArray(id) && id[0] === 'request_user_input_async' && id[1] === questionId;
  });
}

// An independent App Server can label an unfinished desktop turn interrupted.
// Read only the latest lifecycle markers from Codex's own local thread path.
async function desktopState(path, turnId, questionId, markers) {
  if (!path?.endsWith('.jsonl') || !turnId) return 'unknown';
  const file = await open(path, 'r');
  try {
    const { size, mtimeMs } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    let lastActivity;
    let answered = false;
    let waiting = false;
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index];
      const possibleReply = questionId && line.includes(questionId) && line.includes(replyMarker);
      if (!possibleReply && (!line.includes(turnId) || !line.includes('event_msg'))) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const event = entry.payload;
      if (possibleReply && entry.type === 'response_item' && event?.role === 'user' &&
          (event.turn_id == null || event.turn_id === turnId) && Array.isArray(event.content) &&
          event.content.some(part => answersQuestion(part?.text, questionId))) {
        answered = true;
      }
      if (entry.type !== 'event_msg' || event?.turn_id !== turnId) continue;
      if (event.type === 'turn_aborted') return 'interrupted';
      if (event.type === 'task_complete') {
        markers.completedAt = Date.parse(entry.timestamp);
        return 'completed';
      }
      if (event.type === 'task_started' || event.type === 'item_completed') {
        // A late bookkeeping item must not hide a terminal marker. Keep scanning
        // this turn back to its start, and ignore older, unrelated activity.
        if (lastActivity == null) {
          const timestamp = Date.parse(entry.timestamp);
          lastActivity = Number.isFinite(timestamp) ? Math.min(timestamp, mtimeMs) : mtimeMs;
        }
        if (event.type === 'task_started') {
          markers.startedAt = Date.parse(entry.timestamp);
          break;
        }
        if (questionId && !answered && event.item?.id === questionId && event.item.questions?.length) waiting = true;
      }
    }
    if (lastActivity == null || Date.now() - lastActivity >= maxAgeMs) return 'unknown';
    return waiting ? 'input' : 'running';
  } finally {
    await file.close();
  }
}

export async function taskStatus(thread, turn, markers = {}) {
  const runtime = thread?.status;
  if (runtime?.type === 'systemError') return 'failed';
  if (runtime?.type === 'active') {
    if (runtime.activeFlags?.includes('waitingOnApproval')) return 'approval';
    if (runtime.activeFlags?.includes('waitingOnUserInput')) return 'input';
    return 'running';
  }
  if (!turn) return 'idle';
  if (turn.status === 'failed') return 'failed';
  if (turn.status === 'inProgress') return 'running';
  const state = turn.status;
  const lastMessage = turn.items?.findLast(item => item.type === 'userMessage' || item.type === 'agentMessage');
  if (state === 'interrupted' && turn.completedAt == null && runtime?.type === 'notLoaded') {
    const questionId = lastMessage?.questions?.length ? lastMessage.id : undefined;
    return desktopState(thread.path, turn.id, questionId, markers).catch(() => 'unknown');
  }
  if (lastMessage?.type === 'agentMessage' && state === 'completed' && !lastMessage.questions?.length) {
    if (/[?？][”」"'*）)]*\s*$/u.test(lastMessage.text)) return 'question';
  }
  return state;
}

const twoDigits = n => String(n).padStart(2, '0');
function millis(value) {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const ms = value < 1e11 ? value * 1000 : value;
  return Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

// Anchor elapsed time on the Mac. Never use thread creation, queue or poll time.
export function turnTime(task, turn, markers = {}, now = Date.now()) {
  if (!turn) return undefined;
  const end = millis(turn.completedAt) ?? millis(markers.completedAt);
  if (task === 'running' || task === 'inProgress') {
    const start = millis(turn.startedAt) ?? millis(markers.startedAt);
    if (!start || start > now || end || ['completed','failed'].includes(turn.status)) return undefined;
    return { elapsedMs: Math.floor(now - start) };
  }
  if (task !== 'completed' || !end || end > now + 1000) return undefined;
  const d = new Date(end);
  const hm = twoDigits(d.getHours()) + ':' + twoDigits(d.getMinutes());
  const stamp = d.toDateString() === new Date(now).toDateString()
    ? hm + ':' + twoDigits(d.getSeconds())
    : twoDigits(d.getMonth() + 1) + '/' + twoDigits(d.getDate()) + ' ' + hm;
  return { finishedAt: stamp };
}
