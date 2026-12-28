import { codexInput } from './one-page.mjs';
import { realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, normalize, parse, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const invalidProject = () => new Error('无法核实项目，请在手机选择其他任务');
const terminal = new Set(['completed', 'interrupted', 'failed']);
const unknown = createdThreadId => Object.assign(new Error('创建结果未知，请先核对会话历史'), {
  uncertain: true, createdThreadId,
});

// Never resolve relative paths against the bridge working directory or follow a UNC path.
function directory(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f]/.test(raw)) return;
  const name = raw.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  if (!isAbsolute(name) || /^[\\/]{2}/.test(name) || /(^|[\\/])\.\.([\\/]|$)/.test(name)) return;
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(name) || name.slice(2).includes(':'))) return;
  try {
    // Darwin exposes /var and /tmp as system aliases for /private/{var,tmp}.
    // Normalize only these OS aliases; keep both lexical and real containment checks.
    const path = process.platform === 'darwin' && /^\/(?:var|tmp)\//.test(name)
      && realpathSync.native('/'+name.split('/')[1]) === '/private/'+name.split('/')[1]
      ? normalize('/private'+name) : normalize(name);
    if (parse(path).root === path || !statSync(path).isDirectory()) return;
    const real = realpathSync.native(path);
    if (/^[\\/]{2}/.test(real) || parse(real).root === real) return;
    return { path: normalize(name), comparable: path, real };
  } catch { return; }
}

function contains(root, child) {
  const rel = relative(root, child);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function describe(thread) {
  const dir = directory(thread?.cwd);
  if (!dir) return;
  const name = basename(dir.path);
  return thread.projectId ? name : '目录 · ' + name;
}

async function origin(reader, threadId) {
  const { thread } = await reader.call('thread/read', { threadId });
  const dir = directory(thread?.cwd);
  if (!dir || thread.id !== threadId || thread.ephemeral) throw invalidProject();
  const projectId = thread.projectId ?? null;
  if (projectId !== null) {
    if (typeof projectId !== 'string' || !projectId.trim()) throw invalidProject();
    const { project } = await reader.call('project/read', { projectId });
    if (project?.id !== projectId || !Array.isArray(project.roots) || !project.roots.some(entry => {
      const root = directory(entry?.path);
      return root && contains(root.comparable, dir.comparable) && contains(root.real, dir.real);
    })) throw invalidProject();
  }
  return { dir, projectId, projectLabel: describe(thread) };
}

function matches(thread, id, source) {
  const dir = directory(thread?.cwd);
  return dir && thread.id === id && !thread.ephemeral &&
    (thread.projectId ?? null) === source.projectId && !relative(source.dir.real, dir.real);
}

// Some App Server versions echo projectId at thread/start but persist null
// when the first turn is written. Only the private creator may repair its own
// new ID. A different project, directory, or missing field is never overwritten.
async function confirmProject(reader, creator, sourceId, source, id, ensureConnected) {
  const unassigned = { ...source, projectId: null };
  let assigned = false;
  for (const wait of [0, 120, 300, 600]) {
    if (wait) await delay(wait);
    let observed;
    try { observed = (await reader.call('thread/read', { threadId: id })).thread; }
    catch { continue; }
    if (matches(observed, id, source)) return;
    if (!source.projectId || observed?.projectId !== null || observed.forkedFromId ||
        !matches(observed, id, unassigned)) throw unknown(id);
    if (!wait || assigned) continue;

    // Revalidate the original project roots and both views of the new thread
    // immediately before the single metadata write.
    const current = await origin(reader, sourceId);
    if (current.projectId !== source.projectId || relative(current.dir.real, source.dir.real)) throw unknown(id);
    const { thread } = await creator.call('thread/read', { threadId: id });
    if (thread?.forkedFromId || !(matches(thread, id, source) ||
        (thread?.projectId === null && matches(thread, id, unassigned)))) throw unknown(id);
    ensureConnected();
    const updated = await creator.call('thread/metadata/update', { threadId: id, projectId: source.projectId });
    if (!matches(updated.thread, id, source)) throw unknown(id);
    assigned = true;
  }
  throw unknown(id);
}

// The creator is the sole writer for its own new thread. The observer must see the
// same terminal turn and no pending input before the writer can relinquish it.
function watchCreator(reader, creator, active) {
  let timer, checking = false, generation = 0;
  const handle = { creator, id: null, started: false, verifying: true, lastTurn: null, ended: null, close, schedule };
  active.add(handle);
  function forget() {
    active.delete(handle);
    clearTimeout(timer);
    generation++;
  }
  function close() {
    if (!active.has(handle)) return;
    forget();
    return creator.close();
  }
  function schedule(ms = 400) {
    if (!active.has(handle) || !handle.started || handle.verifying || checking) return;
    clearTimeout(timer);
    timer = setTimeout(check, ms);
    timer.unref?.();
  }
  creator.onClose = forget;
  creator.onEvent = ({ method, params }) => {
    if (!handle.id || params?.threadId !== handle.id) return;
    if (method === 'turn/started' || method === 'turn/completed') {
      handle.lastTurn = params.turn.id;
      handle.ended = method === 'turn/completed' ? params.turn.id : null;
    } else if (!['thread/queue/changed', 'thread/status/changed'].includes(method)) return;
    generation++;
    schedule();
  };
  async function check() {
    const threadId = handle.id, version = generation;
    checking = true;
    try {
      const { thread } = await creator.call('thread/read', { threadId });
      if (thread?.id !== threadId || thread.status?.type === 'active') return;
      const history = await reader.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' });
      const latest = history.data[0];
      if (!latest?.id || !terminal.has(latest.status) || (handle.lastTurn && latest.id !== handle.lastTurn)) return;
      // A separate observer may label a still-running turn "interrupted".
      if (latest.status === 'interrupted' && latest.completedAt == null && handle.ended !== latest.id) return;
      const queue = await creator.call('thread/queue/list', { threadId, limit: 1 });
      if (version !== generation || queue.data.length || queue.nextCursor || !active.has(handle)) return;
      await creator.call('thread/unsubscribe', { threadId });
      if (version === generation) await close();
    } catch {
      // A transient observer or queue failure is not evidence of a terminal turn.
    } finally {
      checking = false;
      schedule(version === generation ? 2500 : 400);
    }
  }
  return handle;
}

export function createNewChats({ reader, openCreator }) {
  const active = new Set();
  let closed = false;
  // Queue/add alone cannot wake an unloaded Mac thread. Only consider the exact
  // receipt we just created. A busy owner always keeps its writer lock.
  async function wakeQueued(threadId, receiptId, operationId) {
    if(closed || !receiptId || !operationId) return false;
    await delay(800);
    const queued=async()=>{
      const {data}=await reader.call('thread/queue/list',{threadId,limit:2});
      return data?.length===1 && data[0].id===receiptId && data[0].clientUserMessageId===operationId;
    };
    if(closed || !(await queued()))return false;
    const source=await origin(reader,threadId);
    const before=(await reader.call('thread/read',{threadId})).thread;
    if(before.status?.type!=='notLoaded'||!matches(before,threadId,source)||closed)return false;
    const writer=await openCreator();
    const owner=watchCreator(reader,writer,active);
    try {
      if(closed||!(await queued())||closed){await owner.close();return false;}
      owner.id=threadId;
      const {thread}=await writer.call('thread/resume',{threadId,excludeTurns:true});
      if(!matches(thread,threadId,source)){await owner.close();return false;}
      owner.started=true;owner.verifying=false;owner.schedule(1500);
      return true;
    }catch(e){await owner.close();throw e;}
  }
  async function create({ threadId, text, operationId, onePage=false, isConnected = () => true, onCreated }) {
    const ensureConnected = () => {
      if (closed || !isConnected()) throw new Error('连接已断开，未创建会话');
    };
    ensureConnected();
    if (typeof text !== 'string' || !text.trim() || !threadId || !operationId) throw new Error('请确认首条消息');
    const source = await origin(reader, threadId);
    ensureConnected();
    const creator = await openCreator();
    const owner = watchCreator(reader, creator, active);
    let creating = false;
    try {
      ensureConnected();
      creating = true;
      const { thread } = await creator.call('thread/start', {
        cwd: source.dir.path, ...(source.projectId ? {projectId: source.projectId} : {}),
        ephemeral: false, sandbox: 'read-only', approvalPolicy: 'never',
      });
      if (typeof thread?.id !== 'string' || !thread.id.trim() || thread.id === threadId) throw unknown();
      owner.id = thread.id;
      await onCreated?.(thread.id);
      if (!matches(thread, owner.id, source) || thread.forkedFromId || thread.turns?.length) throw unknown(owner.id);
      ensureConnected();
      owner.started = true;
      const { turn } = await creator.call('turn/start', {
        threadId: owner.id, clientUserMessageId: operationId,
        input: codexInput(text.trim(),onePage),
        approvalPolicy:'never', sandboxPolicy:{type:'readOnly'},
      });
      if (!turn?.id || turn.status === 'failed') throw unknown(owner.id);
      owner.lastTurn ??= turn.id;
      await confirmProject(reader, creator, threadId, source, owner.id, ensureConnected);
      const title = text.trim().replace(/\s+/gu, ' ').slice(0, 90);
      return { thread: { id: owner.id, title, projectLabel: source.projectLabel }, turnId: turn.id };
    } catch (error) {
      if (!owner.started) await owner.close();
      if (creating) throw unknown(owner.id ?? undefined);
      throw error;
    } finally {
      owner.verifying = false;
      owner.schedule();
    }
  }
  return {
    describe, create, wakeQueued,
    // The observer may not own a running turn. Reuse the already-open writer
    // for this exact thread only, never open/resume a second writer to steer.
    writerFor(threadId) {
      if (!closed && threadId) {
        for (const owner of active) {
          if (owner.id === threadId && owner.started && !owner.verifying) return owner.creator;
        }
      }
    },
    async close() {
      closed = true;
      await Promise.allSettled([...active].map(owner => owner.close()));
    },
  };
}
