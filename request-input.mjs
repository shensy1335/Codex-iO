import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const inputMethod = 'item/tool/requestUserInput';
const maxAge = 10 * 60_000;
const validText = s => typeof s === 'string' && s.length <= 1024 && !!s.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(s);
const validId = s => validText(s) && s.length <= 240 && s.trim() === s && !/[\n\r\t]/u.test(s);
const optionalText = s => s === undefined || s === '' || validText(s);
export const unsupportedRequest = id => ({ id, error: { code: -32601, message: '该请求需在 Codex 客户端处理' } });

// A question can allow "other" in the desktop UI. Never invent an extra
// answer here. The only possible choices are the supplied labels.
function parse(params) {
  if (!validId(params?.threadId) || !validId(params.turnId) || !validId(params.itemId) ||
      (params.isBlocking !== undefined && params.isBlocking !== true) ||
      !Array.isArray(params.questions) || !params.questions.length || params.questions.length > 12) return;
  const questions = [], labels = new Map();
  for (const q of params.questions) {
    if (!validId(q?.id) || labels.has(q.id) || q.isSecret !== false ||
        !validText(q.question) || !optionalText(q.header) ||
        !Array.isArray(q.options) || !q.options.length || q.options.length > 24) return;
    const title = q.header?.trim() ? q.header.trim() + ' · ' + q.question.trim() : q.question.trim();
    const options = [], originals = [];
    for (const option of q.options) {
      if (!validText(option?.label) || !optionalText(option.description)) return;
      originals.push(option.label);
      const description = option.description?.trim();
      options.push(option.label.trim() + (description ? ' · ' + description : ''));
    }
    if (title.length > 1024 || options.some(s => s.length > 1024) ||
        new Set(originals.map(s => s.trim())).size !== originals.length || new Set(options).size !== options.length) return;
    labels.set(q.id, originals);
    questions.push({ title, options });
  }
  if (Buffer.byteLength(JSON.stringify(questions)) > 18 * 1024) return;
  return { questions, labels };
}

// One registry per private stdio connection. No raw RPC or question ids go
// to the phone, and no prompt or answer is persisted here.
export function createInputRequests(write) {
  const pending = new Map(), writing = new Map();
  let closed = false;

  function remove(record) {
    clearTimeout(record.timer);
    pending.delete(record.rpc);
  }
  function expire(record) {
    if (pending.get(record.rpc) !== record) return;
    remove(record);
    write(unsupportedRequest(record.rpc));
  }
  function accept({ method, id, params }) {
    if (closed) return false;
    const parsed = method === inputMethod && parse(params);
    const previous = pending.get(id);
    if (previous) {
      if (parsed && previous.threadId === params.threadId && previous.turnId === params.turnId &&
          previous.itemId === params.itemId && isDeepStrictEqual(previous.questions, parsed.questions) &&
          isDeepStrictEqual([...previous.labels], [...parsed.labels])) return true;
      // An ambiguous, reused RPC id cannot safely receive either answer.
      remove(previous);
      return false;
    }
    if (!parsed || !(validId(id) || Number.isSafeInteger(id)) ||
        pending.size >= 16 || writing.has(id)) return false;
    // Older servers omit isBlocking and may supply their own earlier deadline.
    const limit = params.autoResolutionMs ?? maxAge;
    if (!Number.isSafeInteger(limit) || limit <= 0) return false;
    const age = Math.min(maxAge, limit);
    const record = {
      rpc: id, threadId: params.threadId, turnId: params.turnId, itemId: params.itemId,
      id: 'native-' + randomUUID(), ...parsed, deadline: Date.now() + age,
    };
    pending.set(id, record);
    record.timer = setTimeout(() => expire(record), age);
    record.timer.unref?.();
    return true;
  }
  function current(threadId, turnId) {
    for (const record of pending.values()) {
      if (Date.now() >= record.deadline) expire(record);
      else if (record.threadId === threadId && record.turnId === turnId) return record;
    }
  }
  function inputPrompt(threadId, turnId) {
    const record = current(threadId, turnId);
    if (record) return { id: record.id, turnId, questions: structuredClone(record.questions) };
  }
  async function answerInput(threadId, turnId, id, choices) {
    const record = current(threadId, turnId);
    if (!record || id !== record.id || !Array.isArray(choices) || choices.length !== record.labels.size) return false;
    const answers = Object.create(null);
    let i = 0;
    for (const [questionId, options] of record.labels) {
      const index = choices[i++];
      if (!Number.isInteger(index) || index < 0 || index >= options.length) return false;
      answers[questionId] = { answers: [options[index]] };
    }
    // Claim synchronously. A failed/late pipe write has an unknown outcome
    // and must never reinstate the prompt or automatically resend.
    remove(record);
    const rpc = record.rpc;
    return new Promise((resolve, reject) => {
      const done = error => {
        if (writing.get(rpc) !== done) return;
        writing.delete(rpc);
        clearTimeout(timer);
        if (error) reject(Object.assign(new Error('回答结果未知，请在电脑核对'), { uncertain: true }));
        else resolve(true);
      };
      const timer = setTimeout(() => done(true), 20_000);
      timer.unref?.();
      writing.set(rpc, done);
      try { write({ id: rpc, result: { answers } }, done); } catch { done(true); }
    });
  }
  function notify({ method, params }) {
    if (!params?.threadId || !pending.size) return;
    for (const r of pending.values()) {
      if (params.threadId !== r.threadId) continue;
      if ((method === 'serverRequest/resolved' && params.requestId === r.rpc) ||
          (method === 'turn/completed' && params.turn?.id === r.turnId) ||
          (method === 'turn/started' && params.turn?.id && params.turn.id !== r.turnId) ||
          (method === 'item/completed' && params.turnId === r.turnId && params.item?.id === r.itemId) ||
          (method === 'thread/status/changed' && ['notLoaded', 'idle', 'systemError'].includes(params.status?.type)) ||
          ['thread/closed', 'thread/archived', 'thread/deleted'].includes(method)) remove(r);
    }
  }
  function close() {
    closed = true;
    for (const r of pending.values()) remove(r);
    for (const done of writing.values()) done(true);
  }
  return { accept, inputPrompt, answerInput, notify, close };
}
