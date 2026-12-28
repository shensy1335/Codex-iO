import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const valid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const unknown = id => Object.assign(new Error('提交结果未知，请先核对会话历史'), { uncertain: true, createdThreadId: id });
const hasId = value => typeof value === 'string' && value.trim().length > 0;

// Persist IDs and receipts only. A pending write after a crash must never be retried automatically.
export function createOperationStore(directory) {
  const active = new Map();
  const memory = new Map();
  function check(id) {
    if (typeof id !== 'string' || !valid.test(id)) throw new Error('无效的操作标识');
  }
  async function read(id) {
    if (!directory) return memory.get(id);
    try {
      const record = JSON.parse(await readFile(join(directory, id + '.json'), 'utf8'));
      if (!hasId(record?.threadId) || !hasId(record.key)) throw unknown();
      return record;
    }
    catch (e) { if (e.code !== 'ENOENT') throw unknown(); }
  }
  async function write(id, record, initial = false) {
    if (!directory) { memory.set(id,record); return; }
    const path = join(directory,id + '.json');
    const tmp = initial ? path : path + '.tmp';
    await writeFile(tmp, JSON.stringify(record), {flag:initial?'wx':'w',mode:0o600,flush:true});
    if (!initial) await rename(tmp,path);
  }
  function restored(record) {
    if (record.state !== 'done') throw unknown(record.createdThreadId);
    if (record.kind === 'steer') {
      if (!hasId(record.turnId)) throw unknown();
      return {steered:true, turnId:record.turnId};
    }
    if (record.kind === 'send') {
      if (!hasId(record.queuedSubmissionId)) throw unknown();
      return {queued:true, queuedSubmissionId:record.queuedSubmissionId};
    }
    if (record.kind !== 'create' || !hasId(record.createdThreadId) ||
        record.createdThreadId === record.threadId || !hasId(record.turnId)) throw unknown();
    return {thread:{id:record.createdThreadId,title:'新会话'},turnId:record.turnId};
  }
  async function execute(id, data, key, fn) {
    if (directory) await mkdir(directory,{recursive:true,mode:0o700});
    const previous = await read(id);
    if (previous) {
      if (previous.key !== key || previous.threadId !== data.threadId) throw new Error('重复操作与原任务不符');
      return restored(previous);
    }
    const record = {kind:data.kind, threadId:data.threadId, key, time:Date.now(), state:'pending'};
    try { await write(id,record,true); } catch { throw unknown(); }
    let accepted = false;
    try {
      const result = await fn(async createdThreadId => {
        record.createdThreadId = createdThreadId;
        await write(id,record);
      });
      accepted = true;
      if (record.kind === 'steer') {
        if (!result?.steered || result.turnId !== data.expectedTurnId) throw unknown();
        record.turnId = result.turnId;
      } else if (record.kind === 'create') {
        record.createdThreadId = result.thread.id;
        record.turnId = result.turnId;
      } else record.queuedSubmissionId = result.queuedSubmissionId;
      record.state = 'done';
      await write(id,record);
      return result;
    } catch (error) {
      if (record.createdThreadId || accepted || error.uncertain) {
        record.state = 'unknown';
        record.createdThreadId ??= error.createdThreadId;
        await write(id,record).catch(()=>{});
        throw unknown(record.createdThreadId);
      }
      if (directory) await unlink(join(directory,id+'.json'));
      else memory.delete(id);
      throw error;
    }
  }
  return {
    async run(id,data,fn) {
      check(id);
      // Keep the original send/create fingerprint for existing installations.
      const fields = [id,data.kind,data.threadId,data.text];
      if (data.kind === 'steer' || (data.kind === 'send' && data.expectedTurnId!==undefined)) {
        if (!hasId(data.expectedTurnId)) throw new Error('插话缺少轮次标识');
        fields.push(data.expectedTurnId);
      }
      const key = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
      const running = active.get(id);
      if (running) {
        if (running.key !== key) throw new Error('重复操作与原任务不符');
        return running.promise;
      }
      const promise = execute(id,data,key,fn);
      active.set(id,{key,threadId:data.threadId,promise});
      try { return await promise; } finally { active.delete(id); }
    },
    async lookup(id,threadId) {
      check(id);
      const running = active.get(id);
      if (running?.threadId === threadId) return {state:'pending'};
      try {
        const record = await read(id);
        if (!record || record.threadId !== threadId) return {state:'missing'};
        return {state:'done',result:restored(record)};
      } catch (error) {
        if (error.uncertain) return {state:'unknown'};
        throw error;
      }
    }
  };
}
