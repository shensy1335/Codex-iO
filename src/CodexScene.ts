import {knownMac,LocalWss} from './LocalWss';
import { privateEndpoint, grantError } from './PairEndpoint';
import { MotionCheck, rawLabel, explain, type Step } from './MotionCheck';
import {
  appContext, Button, crypto, clipboard, Color, Column, Dimension, IMUEvent, KeyEvent, Row, scanner, Scroll, scrollController,
  Space, speechRecognition, state, storage, Text, TextField, textFieldController, timers, UIScene,
  WebSocket, webSocketTrust, type InputEvent, type Size, type State, type TextFieldController,
  type TextFocusChangeData, type UI,
} from 'rapp';

import { HeadControl } from './HeadControl';
import { GlassesMic, checkGlassesMic } from './GlassesMic';

type Thread = { id: string; title: string; projectLabel?: string };
type Mode = { delivery?: 'direct' | 'queue'; createAvailable?: boolean; desktopSpeech?: boolean; speechIssue?: string };
type Operation = { op: 'send' | 'create'; threadId: string; text: string; operationId: string; before?: string | null; at: number };
type Result = { thread?: Thread; turnId?: string; queued?: boolean; queuedSubmissionId?: string };
type TurnTime = { elapsedMs?: number; finishedAt?: string };
type History = { timing?: TurnTime; messages: Array<{ role: string; text: string }>; status: string; task?: string;
  recentTurns?: { id: string; clientTurnId?: string; userClientIds: string[] }[];
  queueAvailable?: boolean; queuePending?: boolean; latestTurnId?: string | null; latestClientTurnId?: string | null };
const labels: Record<string, string> = {
  running: '运行中', inProgress: '运行中', input: '等待回答', approval: '等待审批',
  question: '可能待答', completed: '已完成', failed: '失败', interrupted: '已中断',
  idle: '空闲', unknown: '状态未知',
};
type Reply = { id?: number; result?: unknown; error?: string; uncertain?: boolean; event?: string; threadId?: string };

const pairing = state('');
const draft = state('');
const title = state('Codex iO');
const status = state('请扫描电脑上的 Codex 配对码');
const display = state('请在手机上配对电脑');
const pageLabel = state('');
const recordLabel = state('说话');
const taskLabel = state('Mac 未连接');
const position = state('');
const permission = state('请先配对电脑');
const speechInfo = state('');
let mode: Mode = {};
let queueAvailable = false;
let queuePending = false;
let latestTurn: string | null | undefined;
let newSource: string | undefined;
let unconfirmed: Operation | undefined;
let probing: Operation | undefined;
const sent = new Map<string, Operation>();
let mic: GlassesMic | undefined;
let voiceLimit: ReturnType<typeof timers.setTimeout> | undefined;
const hint = state('请在手机配对');
const compactLabel = state('只看状态');
const glassBody = state('请在手机上配对电脑');
const glassPage = state('');
const defaultHint = '转动切换任务 · 按下说话';
let compact = false;
let historyPages: string[] = [];
let transcript = '';
let poll: ReturnType<typeof timers.setInterval> | undefined;
let fetching = false;
let taskCode = 'offline';
let syncError = '';
let listVersion = 0;
let uncertain = false;
let blockedHint = '';
let wheelKeys: string[] = [];
let learning: string[] | undefined;
let voiceVersion = 0;
let socket: WebSocket | LocalWss | undefined;
let connecting = false;
let nextId = 0;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let threads: Thread[] = [];
let selection = 0;
let pages: string[] = [];
let page = 0;
let reading = 0;
let submitting = false;
let voiceId: string | undefined;
let voiceThread: string | undefined;
let draftThread: string | undefined;
let voiceBusy = false;
let voiceWatch: (() => void) | undefined;

const lensOpacity = state(1);
const sleepLabel = state('休眠');
let lensMounted = false;
let idleTimer: ReturnType<typeof timers.setInterval> | undefined;
let elapsedTimer: ReturnType<typeof timers.setInterval> | undefined;
let elapsedBase: number | undefined;
let sampledAt = 0;
const idleOptions = [10, 15, 30, 60, 120, 300, 0];
const idleKey = 'lensIdleSeconds.v1';
const idleLabel = state('自动熄屏 · 30秒');
let idleSeconds = 30;
let idleLoad: Promise<void> | undefined;
let savingIdle = false;

function setIdleTime(seconds: number) {
  idleSeconds = seconds;
  const duration = seconds >= 60 ? seconds / 60 + '分' : seconds + '秒';
  idleLabel.set('自动熄屏 · ' + (seconds ? duration : '关'));
  armSleep();
}

function loadIdleTime() {
  return idleLoad ??= storage.get<number>(idleKey).then(seconds => {
    if (typeof seconds === 'number' && idleOptions.includes(seconds)) setIdleTime(seconds);
  }).catch(() => { status.set('未能读取熄屏设置 · 暂用 30 秒'); });
}

async function cycleIdleTime() {
  if (savingIdle) return;
  savingIdle = true;
  try {
    await loadIdleTime();
    setIdleTime(idleOptions[(idleOptions.indexOf(idleSeconds) + 1) % idleOptions.length]);
    await storage.set(idleKey, idleSeconds);
  } catch {
    status.set('熄屏时间仅本次生效 · 本地保存失败');
  } finally { savingIdle = false; }
}

const trialLabel = state('试头控');
const nodLabel=state('点头确认 · 读取中');
const tiltLabel=state('歪头方向 · 正常');
const prefsKey='gestureSettings.v1';
let nodEnabled=false, reverseTilt=false, prefsLoaded=false, savingPrefs=false;
function applyGestures(nod:boolean,reverse:boolean) {
  nodEnabled=nod;
  reverseTilt=reverse;
  prefsLoaded=true;
  head.configure(nod,reverse);
  nodLabel.set(nod?'点头确认 · 开':'点头确认 · 关');
  tiltLabel.set(reverse?'歪头方向 · 反向':'歪头方向 · 正常');
}
async function loadGestures() {
  if(prefsLoaded)return;
  try {
    const prefs=await storage.get<{nod:boolean;reverse:boolean}>(prefsKey);
    if(!prefsLoaded)applyGestures(prefs==null || prefs.nod===true,prefs?.reverse===true);
  } catch {
    applyGestures(false,false);
    status.set('偏好读取失败 · 点头确认已关闭');
  }
}
async function changeGesture(nod:boolean) {
  if(!prefsLoaded || savingPrefs)return;
  savingPrefs=true;
  applyGestures(nod?!nodEnabled:nodEnabled,nod?reverseTilt:!reverseTilt);
  try {
    await storage.set(prefsKey,{nod:nodEnabled,reverse:reverseTilt});
    if(countdown===undefined)feedback(nod?(nodEnabled?'点头确认已开 · 轻点头再回正':'点头确认已关 · 按下和倒计时仍发送') :
      (reverseTilt?'歪头方向已反向':'已恢复默认歪头方向'));
  } catch {status.set('设置只在本次生效 · 本地保存失败');}
  finally {savingPrefs=false;}
}
const learnLabel = state('校准头控');
const zeroLabel = state('重新归零');
function canZero() {
  return lensMounted && appContext.isSceneVisible('glasses') && head.enabled &&
    !head.calibrating && !motionCheck.busy && !trial && !learning && !submitting &&
    !voiceThread && !voiceBusy && !draft.get() && !uncertain && !newSource && countdown===undefined;
}
function zeroHead() {
  if(head.zeroing){head.cancelZero();return;}
  if(!head.enabled){status.set('请先打开镜片并校准头控');return;}
  if(!canZero()){status.set('请先结束当前操作');return;}
  head.beginZero();
}
async function resumeHead() {
  await head.start();
  if(trial)head.preview(true);
  else if(canZero())head.beginZero();
}
const limitsLabel=state('');
const controlLabel = state('关闭头控');
const angleText = state('');
const angleHeight = state(0);
let trial = false;
function testHead() {
  if (head.calibrating) {
    if(head.canReuse)head.reuseBase();
    else head.retryStep();
    return;
  }
  if (!trial && (!head.enabled || !lensMounted || !appContext.isSceneVisible('glasses'))) {
    status.set('请先打开镜片并校准头控');return;
  }
  if (!trial && (submitting || voiceBusy || voiceThread || learning || draft.get() || uncertain || newSource)) {
    status.set('请先结束当前操作');return;
  }
  trial = !trial;
  trialLabel.set(trial ? '结束试用' : '试头控');
  head.preview(trial);
  feedback(trial ? '试头控 · 仅显示动作，不录音不发送' : '已退出试用 · 单击说话');
}
const headInfo = state('首次使用请校准头控');
const head = new HeadControl(s => {headInfo.set(s);limitsLabel.set(head.limits);}, s => {feedback(s);armSleep();}, action => {
  if (!lensMounted || !appContext.isSceneVisible('glasses') || learning || submitting || connecting || uncertain) return;
  if (trial) {
    interact();
    feedback('试头控 · ' + ({up:'抬头亮灭屏',left:'左摇取消',right:'右摇说话',nod:nodEnabled?'点头发送':'点头已识别 · 确认已关',previous:'左歪 · 上个任务',next:'右歪 · 下个任务'})[action] + ' · 未执行');
    return;
  }
  if(action==='previous' || action==='next') {
    if(!lensOpacity.get() || voiceThread || voiceBusy || transcript || countdown!==undefined ||
       newSource || draft.get().trim() || !threads.length || taskCode==='syncing' ||
       !socket || socket.readyState!==WebSocket.OPEN)return;
    interact();
    void select(action==='previous'?-1:1).catch(report);
    return;
  }
  if (action === 'up') {
    if (!voiceThread && !voiceBusy && !motionCheck.busy) toggleSleep();
    return;
  }
  if (action === 'left') {
    if (voiceThread || voiceBusy) { stopVoice(); feedback('已取消录音'); }
    else if (countdown !== undefined && transcript && draft.get() === transcript) { discardDraft(); feedback('已取消发送'); }
    else if (newSource && !draft.get()) discardDraft();
    else return;
    interact();
  } else if (action === 'right' && !voiceBusy && !voiceThread && !transcript && !draft.get().trim() &&
      threads[selection] && socket?.readyState === WebSocket.OPEN && mode.desktopSpeech) {
    interact();
    void voice(true).catch(report);
  } else if (action === 'nod' && nodEnabled && countdown !== undefined && lensOpacity.get()) confirmByNod?.();
}, text=>{
  zeroLabel.set(head.zeroing?'取消归零':'重新归零');
  angleText.set(text);
  angleHeight.set(text?62:0);
  const active=!!text && head.calibrating;
  learnLabel.set(active?'取消校准':'校准头控');
  trialLabel.set(active?(head.turning?'转脸归零':head.canReuse?'沿用基础':'重做本步'):trial?'结束试用':'试头控');
  controlLabel.set(active?(head.turning || head.adjusting?'跳过本步':'校准提示'):'关闭头控');
  drawGlass();
});
const motionCheck = new MotionCheck();
const probeText = state('仅检测眼镜 · 配对后向 Mac 同步状态码');
function checkMotion() {
  if (trial || voiceThread || voiceBusy || submitting || learning || draft.get() || uncertain || head.calibrating) {
    status.set('请先结束当前操作');return;
  }
  const active = head.enabled;
  const channel = socket;
  const complete = (step:Step,code:string,raw='NOT_CHECKED',gyro=false) => {
    const text = explain(step,code);
    const detail = text+'\n'+rawLabel(raw)+(raw.endsWith('_AG')?(gyro?' · 双路已验证':' · 陀螺仪未验证'):'');
    probeText.set(detail);
    feedback(text);
    armSleep();
    if (code!=='CANCELLED' && channel && socket===channel && channel.readyState===WebSocket.OPEN) {
      void request({op:'sensorCheck',step,code,raw,gyro}).then(()=>{
        if(probeText.get()===detail)probeText.set(detail+' · 已同步');
      }).catch(()=>undefined);
    }
    if (active && code==='OK' && lensMounted && appContext.isSceneVisible('glasses')) void resumeHead();
  };
  if (!lensMounted || !appContext.isSceneVisible('glasses')) {complete('SCENE','HIDDEN');return;}
  head.stop();
  if(active)headInfo.set('检测中 · 头控暂停');
  probeText.set('检测中 · 如有提示请允许传感器权限');
  return motionCheck.run((step,code,raw,gyro)=>{
    if(active && code!=='OK')headInfo.set('头控暂停 · 请重新校准');
    complete(step,code,raw,gyro);
  });
}

function setupHead() {
  if (head.calibrating) {head.cancel();return;}
  if (!prefsLoaded || savingPrefs || voiceThread || voiceBusy || submitting || learning || draft.get() ||
      uncertain || newSource || transcript || countdown!==undefined || !lensMounted ||
      !appContext.isSceneVisible('glasses')) {status.set('请先打开镜片界面并结束当前操作');return;}
  return head.start(true);
}
function controlHead(){
  if(head.calibrating) {
    if(head.turning || head.adjusting)head.skipStep();
    else feedback('平视 → 抬头 → 左右转脸 → 左右歪头 → 点头');
    return;
  }
  feedback('头控已关闭 · 请用波轮');return head.disable();
}

function drawElapsed() {
  if (elapsedBase === undefined) return;
  const seconds = Math.floor((elapsedBase + Math.max(0, Date.now() - sampledAt)) / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  taskLabel.set('运行中 ' + pad(Math.floor(seconds / 3600)) + ':' + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60));
}

function showTask(label: string, time?: TurnTime) {
  timers.clearInterval(elapsedTimer);
  elapsedTimer = undefined;
  elapsedBase = undefined;
  if (label === '运行中' && typeof time?.elapsedMs === 'number' && Number.isFinite(time.elapsedMs) && time.elapsedMs >= 0) {
    elapsedBase = time.elapsedMs;
    sampledAt = Date.now();
    drawElapsed();
    elapsedTimer = timers.setInterval(drawElapsed, 1000);
  } else {
    taskLabel.set(label === '已完成' && time?.finishedAt ? label + ' ' + time.finishedAt : label);
  }
}

function armSleep() {
  timers.clearInterval(idleTimer);
  idleTimer = undefined;
  if (!lensMounted || !idleSeconds || lensOpacity.get() === 0) return;
  // Short idle settings must leave enough time to review the whole transcript.
  const seconds = Math.max(idleSeconds, countdown === undefined ? 0 : maxReviewSeconds + 1);
  idleTimer = timers.setInterval(sleepLens, seconds * 1000);
}

function sleepLens() {
  if (voiceThread || voiceBusy || learning || head.calibrating || head.zeroing || motionCheck.busy || submitting || connecting) return;
  holdDraft();
  timers.clearInterval(idleTimer);
  idleTimer = undefined;
  lensOpacity.set(0);
  sleepLabel.set('唤醒');
}

function interact() {
  const wasSleeping = lensOpacity.get() === 0;
  if (wasSleeping) {
    drawElapsed();
    lensOpacity.set(1);
    sleepLabel.set('休眠');
    if (socket?.readyState === WebSocket.OPEN) updateTask();
  }
  armSleep();
  return wasSleeping;
}

function toggleSleep() {
  if (lensOpacity.get() === 0) interact();
  else if (voiceThread || voiceBusy || learning || head.calibrating || head.zeroing || motionCheck.busy || submitting || connecting) status.set('操作结束后可休眠');
  else sleepLens();
}

function feedback(message: string) {
  status.set(message);
  hint.set(message);
}

function report(error: unknown) {
  feedback(error instanceof Error ? error.message : String(error));
}

function taskPosition() {
  return '任务 ' + String(selection + 1).padStart(2, '0') + ' / ' + String(threads.length).padStart(2, '0');
}

function trackDraft() {
  if (!draft.get().trim()) {
    if (!uncertain && !submitting) draftThread = undefined;
    if (transcript) {
      transcript = '';
      showText(historyPages);
      hint.set(compact ? '' : defaultHint);
    }
  } else if (!draftThread) {
    draftThread = threads[selection]?.id;
  }
}

const maxReviewSeconds = 25;
let countdown: ReturnType<typeof timers.setInterval> | undefined;
let countdownId = 0;
let confirmByNod: (()=>void) | undefined;
let silenceWatch: ReturnType<typeof timers.setInterval> | undefined;

function stopCountdown() {
  head.review(false);
  confirmByNod = undefined;
  countdownId++;
  if (countdown !== undefined) {
    timers.clearInterval(countdown);
    countdown = undefined;
    armSleep();
  }
}

function holdDraft() {
  if (countdown === undefined) return;
  stopCountdown();
  feedback('自动发送已取消 · 草稿已保留');
}

function scheduleDraft() {
  stopCountdown();
  if (!lensMounted || lensOpacity.get() === 0 || !appContext.isSceneVisible('glasses')) return;
  const original = transcript;
  const thread = draftThread;
  const source = newSource;
  const channel = socket;
  const id = countdownId;
  const seconds = Math.min(maxReviewSeconds, 4 + Math.ceil(Array.from(original).length / 5));
  const start = Date.now();
  let last = start;
  let autoPage = 0;
  const tick = (nod=false) => {
    if (id !== countdownId) return;
    const now = Date.now();
    // A suspended runtime must not replay an expired countdown on resume.
    if (channel !== socket || !channel || channel.readyState !== WebSocket.OPEN ||
        !thread || thread !== threads[selection]?.id || newSource !== source || draftThread !== thread ||
        draft.get() !== original || transcript !== original || uncertain || learning || submitting ||
        !lensMounted || lensOpacity.get() === 0 || !appContext.isSceneVisible('glasses') ||
        now < last || now - last > 2600) {holdDraft();return;}
    last = now;
    const left = Math.max(0, seconds - Math.floor((now - start) / 1000));
    if (!left || nod) {
      stopCountdown();
      void submit().catch(report);
      return;
    }
    if (pages.length > 1 && page === autoPage) {
      const next = Math.floor((seconds-left)*pages.length/seconds);
      if(next>page){setPage(next-page);autoPage=next;}
    }
    const text = left + ' 秒后' + (source ? '新建并发送' : '发送') + (head.enabled && nodEnabled?' · 点头/按下发':' · 按下立即发')+(head.yaw?' · 左摇/左转取消':' · 左转取消');
    hint.set(text);
    status.set(text + (mode.delivery === 'queue' && !source ? ' · 沿用原会话权限' : ''));
  };
  head.review(true);
  confirmByNod = () => tick(true);
  countdown = timers.setInterval(() => tick(), 1000);
  tick();
}

function confirmHint() {
  const confirm = newSource ? '首轮只读 · 按下新建' : mode.delivery === 'queue' ? '原会话权限 · 按下排队' : '按下发送';
  return (pages.length > 1 ? '右转翻页 · ' : '') + confirm + ' · 左转取消';
}

function preview() {
  showText([`草稿 · ${transcript}`]);
  feedback(confirmHint());
}

type Connection = {url:string; certificateSha256:string; token?:string; device?:string};
const pairKey='macDevice.v1';
const macState=state('首次扫码后，下次自动连接');
let booted=false, changingPair=false;
let sessionGrant:Pick<Connection,'url'|'certificateSha256'>|undefined;
async function authorizeMac(link:Connection,version:number,explicit=false) {
  const {url,certificateSha256}=link;
  if(!explicit && (knownMac(link) || (sessionGrant?.url===url && sessionGrant.certificateSha256===certificateSha256)))return;
  sessionGrant=undefined;
  await webSocketTrust.authorize({url,certificateSha256});
  if(version===connectionVersion)sessionGrant={url,certificateSha256};
}
let writeChain=Promise.resolve();
function persist(device?:Connection) {
  const action=writeChain.then(()=>device?.device ?
    storage.set(pairKey,{url:device.url,certificateSha256:device.certificateSha256,device:device.device}) :
    storage.remove(pairKey));
  writeChain=action.catch(()=>undefined);
  return action;
}
async function restoreMac(manual=false) {
  if(socket || connecting || changingPair)return;
  if(!manual && booted)return;
  booted=true;
  cancelRetry();
  const version=connectionVersion;
  connecting=true;
  try {
    await writeChain;
    const saved=await storage.get<{url:string;certificateSha256:string;device:string}>(pairKey);
    if(version!==connectionVersion)return;
    if(!saved){if(manual)macState.set('尚未保存 Mac · 请先扫码配对');return;}
    if(!privateEndpoint(saved.url) || !/^[a-f0-9]{64}$/.test(saved.certificateSha256) ||
       !/^[A-Za-z0-9_-]{43}$/.test(saved.device)) {
      macState.set('记录无效 · 请重新扫码');return;
    }
    macState.set('正在自动连接已配对的 Mac');
    if(!draft.get())showText(['正在自动连接 Mac…']);
    const restored={url:saved.url,certificateSha256:saved.certificateSha256,device:saved.device};
    try {
      await authorizeMac(restored,version);
    } catch (error) {
      if(version===connectionVersion){macState.set(grantError(error));if(!draft.get())showText([grantError(error)]);}
      return;
    }
    if(version!==connectionVersion)return;
    remembered=restored;
    openConnection(restored);
  } catch {if(version===connectionVersion)macState.set('读取或连接失败 · 可重新扫码');}
  finally {if(version===connectionVersion)connecting=false;}
}
async function forgetMac() {
  if(changingPair || submitting || voiceThread || voiceBusy){status.set('请先结束当前操作');return;}
  changingPair=true;
  const revoke=socket?.readyState===WebSocket.OPEN && remembered?.device;
  cancelRetry();
  connecting=false;
  lostId=undefined;
  pairing.set('');
  try {
    if(revoke)await request({op:'forgetDevice'}).catch(()=>undefined);
    socket?.close();
    await persist();
    sessionGrant=undefined;
    try {await webSocketTrust.revoke();}catch{/* no remaining host grant */}
    macState.set('已忘记这台 Mac · 下次需要扫码');
  } catch {macState.set('本机记录删除失败 · 请重试');}
  finally {changingPair=false;}
}

let reconnect: ReturnType<typeof timers.setTimeout> | undefined;
let retryNumber = 0;
let lostId: string | undefined;
let remembered: Connection | undefined;
let connectionVersion=0;
function cancelRetry() {
  ++connectionVersion;
  timers.clearTimeout(reconnect);
  reconnect=undefined;
  remembered=undefined;
  retryNumber=0;
}
function retry() {
  const saved=remembered;
  const version=connectionVersion;
  if(!saved||socket||connecting||reconnect!==undefined)return;
  const pause = Math.min(30000, 2000 * Math.pow(2,Math.min(retryNumber++,4)));
  status.set('连接中断 · '+pause/1000+' 秒后重连 Mac');
  reconnect=timers.setTimeout(()=>{
    reconnect=undefined;
    if(socket||connecting||version!==connectionVersion)return;
    void authorizeMac(saved,version).then(()=>{
      if(!socket&&!connecting&&version===connectionVersion)openConnection(saved);
    }).catch(()=>{if(version===connectionVersion){cancelRetry();status.set('证书授权未完成，请重扫 Mac 配对码');}});
  },pause);
}
function disconnect() {
  macState.set(remembered?.device?'已断开 · 已保存 Mac，点重连恢复':'已断开 · 可扫码配对');
  connecting=false;
  cancelRetry();
  lostId=undefined;
  socket?.close();
}

function request<T>(fields: Record<string, unknown>): Promise<T> {
  const current = socket;
  if (!current || current.readyState !== WebSocket.OPEN) return Promise.reject(new Error('请先在手机上配对电脑'));
  const id = ++nextId;
  return new Promise<unknown>((resolve, reject) => {
    const timeout = timers.setTimeout(() => {
      if (pending.delete(id)) {
        reject(new Error(['send', 'create'].includes(String(fields.op)) ? '提交结果未知，请先核对会话历史' : '电脑响应超时，请重新配对'));
        current.close();
      }
    }, fields.op === 'create' ? 95000 : fields.op === 'send' || fields.action === 'finish' ? 45000 : 25000);
    pending.set(id, {
      resolve(value) { timers.clearTimeout(timeout); resolve(value); },
      reject(error) { timers.clearTimeout(timeout); reject(error); },
    });
    try { current.send(JSON.stringify({ ...fields, id })); }
    catch (error) { timers.clearTimeout(timeout); pending.delete(id); reject(error); }
  }) as Promise<T>;
}

function setPage(offset: number) {
  page = Math.max(0, Math.min(pages.length - 1, page + offset));
  display.set(pages[page] || '暂无消息');
  pageLabel.set(pages.length ? `${page + 1} / ${pages.length}` : '');
  drawGlass();
}

function drawGlass() {
  if(angleText.get()) {
    glassBody.set(angleText.get());
    glassPage.set(trial?'试头控':head.progress);
    return;
  }
  glassBody.set(compact && !transcript ? '' : display.get());
  glassPage.set(compact && !transcript ? '' : pageLabel.get());
}

function toggleCompact() {
  compact = !compact;
  compactLabel.set(compact ? '显示正文' : '只看状态');
  drawGlass();
  if (!voiceThread && !transcript && !learning) hint.set(compact ? '' : defaultHint);
}

function showText(entries: string[]) {
  pages = entries.flatMap(text => {
    const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
    const chunks: string[] = [];
    for (let index = 0; index < chars.length; index += 60) chunks.push(chars.slice(index, index + 60).join(''));
    return chunks;
  });
  page = 0;
  setPage(0);
}

async function refreshHistory(background = false) {
  const thread = threads[selection];
  if (!thread || newSource || (background && fetching)) return;
  const version = ++reading;
  fetching = true;
  try {
    const history = await request<History>({ op: 'read', threadId: thread.id });
    if (version !== reading || threads[selection]?.id !== thread.id) return;
    const recovered = taskCode === 'syncError';
    const previousCode = taskCode;
    const wasBlocked = !queueAvailable || queuePending || sent.has(thread.id);
    taskCode = history.task ?? history.status;
    queueAvailable = history.queueAvailable === true;
    queuePending = history.queuePending === true;
    latestTurn = history.latestTurnId;
    const pendingOp = sent.get(thread.id);
    if (pendingOp && latestTurn && latestTurn !== pendingOp.before) {
      // Match the original user item even if other windows have already appended newer turns.
      if (history.recentTurns?.some(t => t.id !== pendingOp.before &&
          (t.userClientIds.length ? t.userClientIds.includes(pendingOp.operationId) : t.clientTurnId === pendingOp.operationId)) ||
          (!history.recentTurns && history.latestClientTurnId === pendingOp.operationId)) sent.delete(thread.id);
    }
    const waiting = sent.get(thread.id);
    const active = ['running', 'inProgress', 'input', 'approval'].includes(taskCode);
    const queueHint = queuePending
      ? waiting && Date.now() - waiting.at > 60000 ? '已排队 · 请在电脑打开此会话' : '下一条已排队'
      : waiting ? '待同步 · 请在电脑核对' : '';
    showTask(!active && (queuePending || waiting) ? (queuePending ? '已排队' : '待同步') : labels[taskCode] ?? labels.unknown, history.timing);
    if (mode.delivery === 'queue' && !voiceThread && !transcript && !learning && !submitting && !uncertain && !blockedHint) {
      const normal = compact ? '' : defaultHint;
      if (queueHint || /已排队|待同步|正在提交/u.test(hint.get())) {
        hint.set(queueHint || normal);
        status.set(queueHint || taskPosition());
      }
    }
    if (blockedHint && (taskCode !== previousCode || (wasBlocked && queueAvailable && !waiting && !queuePending))) {
      const prompt = transcript && !uncertain ? confirmHint() : '请在手机确认草稿';
      if (hint.get() === blockedHint) hint.set(prompt);
      if (status.get() === blockedHint) status.set(prompt);
      blockedHint = '';
    }
    if (recovered) {
      if (status.get() === syncError) status.set(taskPosition());
      if (hint.get() === syncError) hint.set(compact ? '' : defaultHint);
      syncError = '';
    }
    const entries = history.messages.slice().reverse().map(message => `${message.role} · ${message.text}`);
    const changed = historyPages.length !== entries.length || entries.some((text, i) => text !== historyPages[i]);
    if (changed || !background || recovered) {
      historyPages = entries;
      if (!transcript) {
        const previous = background && page > 0 ? pages[page] : undefined;
        showText(entries);
        if (previous) setPage(pages.indexOf(previous));
      }
    }
  } catch (error) {
    if (version !== reading) return;
    taskCode = 'syncError';
    showTask('同步失败');
    if (!voiceThread && !transcript && !learning && !submitting && !uncertain) {
      syncError = error instanceof Error ? error.message : String(error);
      feedback(syncError);
    }
  } finally {
    if (version === reading) fetching = false;
  }
}

function updateTask() {
  if (uncertain && unconfirmed) void checkReceipt().catch(report);
  void refreshHistory(true).catch(report);
}

function canSwitch() {
  trackDraft();
  if (uncertain) { feedback('结果待核对，请先在电脑确认'); return false; }
  if (newSource) { feedback('请先完成新建，或左转取消'); return false; }
  if (voiceThread || submitting || draft.get().trim() || learning) {
    feedback(learning ? '请先完成波轮校准' : voiceThread || submitting ? '请先结束语音或等待提交完成'
      : transcript && !uncertain ? confirmHint() : '请先在手机确认或清空草稿');
    return false;
  }
  return true;
}

async function select(offset: number) {
  if (!threads.length || !canSwitch()) return;
  if (selection + offset < 0 || selection + offset >= threads.length) {
    feedback(offset < 0 ? '已经是第一个任务' : '已经是最后一个任务');
    return;
  }
  selection += offset;
  await openSelected();
}

async function openSelected() {
  queuePending = queueAvailable = false;
  latestTurn = undefined;
  blockedHint = '';
  permission.set(mode.delivery === 'queue' ? '发送至当前任务 · 沿用原会话权限' : mode.delivery === 'direct' ? '旧版直发 · 只读' : '仅浏览 · 请升级电脑桥接');
  title.set(threads[selection].title);
  position.set(taskPosition());
  status.set(taskPosition());
  hint.set(compact ? '' : defaultHint);
  taskCode = 'syncing';
  showTask('同步中');
  historyPages = [];
  if (transcript && !uncertain && draft.get().trim() === transcript) preview();
  else {
    transcript = '';
    showText(['读取消息…']);
    if (uncertain) feedback('提交结果未知，请先核对会话历史');
  }
  await refreshHistory();
}

async function reloadThreads() {
  if (threads.length && !canSwitch()) return;
  const version = ++listVersion;
  const result = await request<Thread[]>({ op: 'list' });
  if (version !== listVersion || (threads.length && !canSwitch())) return;
  const lockedId = unconfirmed?.threadId ?? newSource ?? draftThread;
  const selectedId = lockedId ?? threads[selection]?.id ?? lostId;
  lostId=undefined;
  ++reading;
  fetching = false;
  if (lockedId && !result.some(item => item.id === lockedId)) {
    threads = [];
    showTask('草稿待处理');
    feedback('原任务不在列表，请刷新或清空草稿');
    showText([]);
    return;
  }
  threads = result;
  if (!threads.length) { title.set('Codex iO'); showTask('空闲'); feedback('没有找到本地会话'); showText([]); return; }
  selection = Math.max(0, threads.findIndex(thread => thread.id === selectedId));
  trackDraft();
  if (newSource) showNew();
  else await openSelected();
  await checkReceipt();
}

async function checkReceipt() {
  const op = unconfirmed;
  const channel = socket;
  if (!uncertain || !op || probing || !channel || mode.delivery !== 'queue' || threads[selection]?.id !== op.threadId) return;
  probing = op;
  try {
    const receipt = await request<{state:string; result?:Result}>({ op: 'receipt', threadId: op.threadId, operationId: op.operationId });
    if (!uncertain || op !== unconfirmed || socket !== channel || threads[selection]?.id !== op.threadId) return;
    if (receipt.state === 'done' && receipt.result) await acknowledge(op, receipt.result);
    else feedback(receipt.state === 'pending' ? '正在核对回执，请勿重复发送' : '结果未知 · 请在电脑核对，切勿重复发送');
  } finally { if (probing === op) probing = undefined; }
}

// A desktop operator may resolve an old receipt no longer present in the last five turns.
async function verifiedOnDesktop() {
  const thread = threads[selection];
  if (!thread || !sent.has(thread.id) || voiceThread || submitting || newSource || uncertain) {
    feedback('当前没有待同步的排队消息');
    return;
  }
  await refreshHistory();
  if (threads[selection]?.id !== thread.id || !sent.has(thread.id)) return;
  if (taskCode === 'syncError' || !queueAvailable || queuePending || fetching) {
    feedback('队列仍有消息或未同步，不能解除');
    return;
  }
  sent.delete(thread.id);
  blockedHint = '';
  await refreshHistory(true);
  feedback(transcript ? confirmHint() : '已核对 · 未重新发送');
}

function parsePairingCode(code: string) {
  if (code.trim().startsWith('rapp-dev:')) throw new Error('这是工程码，请扫描 Codex 电脑配对码');
  const parts = code.trim().split('|');
  const [url, certificateSha256, token] = parts;
  if (parts.length !== 3 || !privateEndpoint(url) ||
      !/^[a-f0-9]{64}$/u.test(certificateSha256) || !/^[A-Za-z0-9_-]{32}$/u.test(token)) {
    throw new Error('配对码不完整，请重扫电脑上的 Codex 配对码');
  }
  return { url, certificateSha256, token };
}

async function pairComputer(source: 'scan' | 'paste' | 'manual') {
  if (connecting || changingPair) return;
  if (socket) { status.set('当前连接尚未关闭，请先断开'); return; }
  cancelRetry();
  connecting = true;
  const attempt=connectionVersion;
  try {
    let code = pairing.get();
    if (source === 'scan') {
      status.set('请扫描 Codex 电脑配对码');
      const result = await scanner.scan({ formats: ['qrCode'] });
      if (!result) { status.set('已取消扫码'); return; }
      code = result.text;
    } else if (source === 'paste') {
      code = (await clipboard.read()) ?? '';
      if (!code.trim()) throw new Error('剪贴板里没有配对码');
    }
    const { url, certificateSha256, token } = parsePairingCode(code);
    if (attempt!==connectionVersion) return;
    macState.set('扫码识别 · '+url.slice(6,-6));
    status.set('请在手机上确认配对');
    try { await authorizeMac({url,certificateSha256},attempt,true); }
    catch (error) {
      if(attempt===connectionVersion) {macState.set(grantError(error));status.set(grantError(error));}
      return;
    }
    if(attempt!==connectionVersion)return;
    remembered={url,certificateSha256,token};
    openConnection(remembered);
  } finally {
    if(attempt===connectionVersion)connecting = false;
  }
}

function openConnection(link:Connection) {
  const {url}=link;
  const version=connectionVersion;
  status.set('正在连接电脑…');
  let current: WebSocket | LocalWss;
  const pin=knownMac(link);
  try { current = pin?new LocalWss(pin):new WebSocket(url); }
  catch {sessionGrant=undefined;cancelRetry();macState.set('雷鸟未建立安全连接 · 请重扫或检查宿主版本');return;}
  socket = current;
  current.onopen = () => {
    if (current !== socket || version!==connectionVersion) return;
    void request<Mode & {device?:string}>(link.device ? {op:'pair',device:link.device} :
      {op:'pair',token:link.token,remember:true}).then(result => {
      if (current !== socket || version!==connectionVersion) return;
      retryNumber=0;
      const {device,...settings}=result??{};
      mode=settings;
      if(device && /^[a-zA-Z0-9_-]{43}$/.test(device)){
        remembered={url,certificateSha256:link.certificateSha256,device};
        link.token=undefined;
        macState.set('Mac 已连接 · 正在保存');
        void persist(remembered).then(()=>{
          if(version===connectionVersion)macState.set('已保存 · '+url.slice(6,-6)+' · 下次自动连接');
        }).catch(()=>{if(version===connectionVersion)macState.set('已连接 · 保存失败，退出后需重扫');});
      } else macState.set('已连接 · '+url.slice(6,-6)+(link.device?' · 自动重连':' · 仅本次有效'));
      speechInfo.set(mode.desktopSpeech ? '眼镜录音 → Mac 本地 SenseVoice · 最长 20 秒' : mode.speechIssue || '雷鸟语音');
      pairing.set('');
      poll = timers.setInterval(updateTask, 5000);
      return reloadThreads();
    }).catch(e=>{if(current===socket && version===connectionVersion)report(e);});
  };
  current.onmessage = (event:{data:unknown}) => {
    if (current !== socket || typeof event.data !== 'string') return;
    let reply: Reply;
    try { reply = JSON.parse(event.data) as Reply; }
    catch { return; }
    if (!reply || typeof reply !== 'object') return;
    if (typeof reply.id === 'number') {
      const waiting = pending.get(reply.id);
      pending.delete(reply.id);
      if (reply.error) waiting?.reject(new Error(reply.uncertain && !reply.error.includes('结果未知') ? '提交结果未知，请核对历史' : reply.error));
      else waiting?.resolve(reply.result);
    }
    if (reply.event && reply.threadId === threads[selection]?.id) updateTask();
  };
  current.onclose = (event:{code:number;reason?:string}) => {
    if (socket !== current) return;
    socket = undefined;
    if(remembered)lostId=threads[selection]?.id??lostId;
    timers.clearInterval(poll);
    poll = undefined;
    fetching = false;
    stopVoice();
    learning = undefined;
    trackDraft();
    ++listVersion;
    taskCode = 'offline';
    historyPages = [];
    showTask('Mac 未连接');
    const rejected=event.code===1008 && event.reason!=='pairing required';
    const resuming=!!remembered && !rejected;
    hint.set(resuming?'等待重新连接 Mac':'请在手机配对电脑');
    ++reading;
    for (const waiting of pending.values()) waiting.reject(new Error('电脑连接已断开'));
    pending.clear();
    threads = [];
    position.set('');
    permission.set('请先配对电脑');
    speechInfo.set('');
    mode = {};
    title.set('Codex iO');
    showText([resuming?'连接中断 · 正在自动重连 Mac':'请在手机上配对电脑']);
    status.set(rejected ? '配对失效，请重新扫码' : '电脑连接已断开');
    if(rejected) {
      if(link.device && version===connectionVersion)void persist().catch(()=>undefined);
      cancelRetry();
      macState.set('配对失效 · 请重新扫码');
    } else if(remembered) {macState.set('重连中 · 如 Mac 已换 IP 请重新扫码');retry();}
  };
  current.onerror = () => status.set('连接失败，请检查电脑程序和网络');
}

function showNew() {
  ++reading;
  fetching = false;
  taskCode = 'new';
  position.set('待创建');
  showTask('新会话');
  title.set('项目 · ' + threads[selection].projectLabel);
  permission.set('新会话首轮只读 · 不复制历史');
  historyPages = ['按下说出第一条消息，确认后才创建会话'];
  showText(historyPages);
  if (uncertain) feedback('创建结果未知 · 请在电脑核对');
  else if (transcript) preview();
  else feedback('按下说话 · 左转取消新建');
}

function beginNew() {
  const source = threads[selection];
  if (!source || !canSwitch()) return;
  if (mode.delivery !== 'queue' || !mode.createAvailable) { feedback('电脑桥接不支持新会话'); return; }
  if (!source.projectLabel) { feedback('无法核实项目 · 请切换任务'); return; }
  newSource = source.id;
  showNew();
}

async function acknowledge(op: Operation, result: Result) {
  if (op.op === 'create' && (!result.thread?.id || result.thread.id === op.threadId || !result.turnId)) throw new Error('创建结果未知');
  if (op.op === 'send' && (!result.queued || !result.queuedSubmissionId)) throw new Error('提交结果未知');
  uncertain = false;
  unconfirmed = undefined;
  transcript = '';
  if (draft.get().trim() === op.text) { draft.set(''); draftThread = undefined; }
  if (op.op === 'create' && result.thread) {
    newSource = undefined;
    ++listVersion;
    threads = [result.thread, ...threads.filter(t => t.id !== result.thread?.id)].slice(0, 24);
    selection = 0;
    await openSelected();
    return;
  }
  sent.set(op.threadId, op);
  queuePending = true;
  if (!['running', 'inProgress', 'approval', 'input'].includes(taskCode)) showTask('已排队');
  feedback('下一条已排队');
  showText(historyPages);
  await refreshHistory();
}

async function submit() {
  stopCountdown();
  if (trial || submitting || voiceThread || learning) return;
  trackDraft();
  const thread = threads[selection];
  const text = draft.get().trim();
  if (!thread || !text) { status.set('请选择会话并输入消息'); return; }
  if (draftThread && thread.id !== draftThread) {
    feedback('草稿属于另一个会话，请切回后再发送');
    return;
  }
  if (uncertain) { feedback('先核对历史，清空后再重新输入'); return; }
  blockedHint = '';
  if (!mode.delivery) blockedHint = '仅可浏览，请升级电脑桥接';
  if (mode.delivery === 'direct' && (taskCode === 'running' || taskCode === 'inProgress')) blockedHint = '任务运行中，草稿已保留';
  if (mode.delivery === 'queue' && !newSource) {
    if (!queueAvailable) blockedHint = '桌面队列不可用，草稿已保留';
    if (queuePending || sent.has(thread.id)) blockedHint = '上一条排队中或待同步，草稿已保留';
  }
  if (newSource && (!mode.createAvailable || newSource !== thread.id || mode.delivery !== 'queue')) blockedHint = '当前项目不能新建，请取消';
  if (taskCode === 'approval' || taskCode === 'input') blockedHint = `${labels[taskCode]}，请在电脑处理，草稿已保留`;
  if (taskCode === 'syncing' || taskCode === 'syncError') blockedHint = '请等待任务状态同步后再发送';
  if (blockedHint) { feedback(blockedHint); return; }
  submitting = true;
  try {
    feedback(newSource ? '正在创建…' : '正在提交…');
    if (newSource) showTask('创建中');
    try {
      if (mode.delivery === 'queue') {
        const op: Operation = { op: newSource ? 'create' : 'send', operationId: crypto.randomUUID(), threadId: thread.id, text, before: latestTurn, at: Date.now() };
        unconfirmed = op;
        const result = await request<Result>({ op: op.op, operationId: op.operationId, delivery: 'queue', threadId: thread.id, text });
        await acknowledge(op, result);
        return;
      }
      await request({ op: 'send', threadId: thread.id, text });
    } catch (error) {
      if (!socket || (error instanceof Error && /结果未知|超时|连接已断开/u.test(error.message))) {
        uncertain = true;
        transcript = '';
        if (threads[selection]?.id === thread.id) showText(historyPages);
        feedback('提交结果未知，请先核对会话历史');
        return;
      }
      unconfirmed = undefined;
      if (newSource) showTask('新会话');
      throw error;
    }
    transcript = '';
    if (draft.get().trim() === text) { draft.set(''); draftThread = undefined; }
    if (threads[selection]?.id === thread.id) {
      taskCode = 'running';
      showTask('运行中');
      status.set('消息已发送');
      hint.set(compact ? '' : defaultHint);
      showText(historyPages);
      await refreshHistory();
    }
  } finally { submitting = false; armSleep(); }
}

function clearListeningTimers() {
  timers.clearInterval(silenceWatch);
  silenceWatch = undefined;
  timers.clearTimeout(voiceLimit);
  voiceLimit = undefined;
}

function releaseVoice() {
  if (voiceThread || voiceBusy) armSleep();
  ++voiceVersion;
  clearListeningTimers();
  mic = undefined;
  voiceId = undefined;
  voiceThread = undefined;
  voiceBusy = false;
  voiceWatch?.();
  voiceWatch = undefined;
  recordLabel.set('说话');
}

function stopVoice() {
  stopCountdown();
  const id = voiceId;
  mic?.cancel();
  releaseVoice();
  if (id) void speechRecognition.cancel(id).catch(() => undefined);
}

function discardDraft() {
  if (submitting || learning) return;
  stopVoice();
  draft.set('');
  draftThread = undefined;
  transcript = '';
  uncertain = false;
  unconfirmed = undefined;
  blockedHint = '';
  if (newSource) {
    newSource = undefined;
    if (threads[selection]) { void openSelected().catch(report); return; }
  }
  showText(historyPages);
  status.set('已清空草稿');
  hint.set(compact ? '' : defaultHint);
  if (!threads.length && socket?.readyState === WebSocket.OPEN) void reloadThreads().catch(report);
}

async function voice(glassesOnly = false) {
  if (trial || voiceBusy || submitting || learning) return;
  head.cancelZero();
  const version = voiceVersion;
  voiceBusy = true;
  if (voiceId || mic) {
    try {
      clearListeningTimers();
      if (mic && !mic.heard) {
        stopVoice();
        feedback('没有听到说话，已停止');
        return;
      }
      feedback(mic ? 'Mac 本地转写中 · 左转取消' : '正在识别…');
      const result = mic ? { text: await mic.finish() } : { text: (await speechRecognition.finish(voiceId as string)).text };
      if (version !== voiceVersion) return;
      if (!result.text.trim()) throw new Error('没听清，请再说一次');
      if (draft.get().trim()) throw new Error('手机有草稿，已保留手机文字');
      if (result.text.trim().length > 1500) throw new Error('超过 1500 字，请分段说');
      if (!newSource && /^新建会话[。.!！?？…]*$/u.test(result.text.trim())) {
        releaseVoice();
        beginNew();
        return;
      }
      if (mic && !/[\p{L}\p{N}]/u.test(result.text)) throw new Error('没听清，请再说一次');
      draftThread = voiceThread;
      transcript = result.text.trim();
      draft.set(transcript);
      preview();
      if (mic) scheduleDraft();
    } catch (error) {
      if (version === voiceVersion) { stopVoice(); throw error; }
    } finally { if (version === voiceVersion) releaseVoice(); }
    return;
  }
  try {
    const thread = threads[selection];
    if (uncertain) throw new Error('请先在电脑核对上次提交');
    if (!thread || socket?.readyState !== WebSocket.OPEN) throw new Error('请先配对电脑并选择会话');
    if (draft.get().trim() || transcript) throw new Error('请先发送或清空当前草稿');
    voiceThread = thread.id;
    feedback('正在打开麦克风…');
    if (mode.speechIssue) throw new Error(mode.speechIssue);
    if (mode.desktopSpeech) {
      const channel = socket;
      mic = new GlassesMic(fields => channel === socket ? request(fields) : Promise.reject(new Error('连接已断开')), message => {
        if (version !== voiceVersion) return;
        stopVoice();
        feedback(message);
      });
      await mic.start();
      if (version !== voiceVersion) return;
      voiceBusy = false;
      recordLabel.set('结束');
      feedback(head.yaw ? '眼镜录音中 · 停顿结束 · 左摇/左转取消' : '眼镜录音中 · 停顿自动结束 · 左转取消');
      const started = Date.now();
      silenceWatch = timers.setInterval(() => {
        if (version === voiceVersion && !voiceBusy && mic?.shouldStop(Date.now() - started)) void voice(true).catch(report);
      }, 200);
      voiceLimit = timers.setTimeout(() => {
        if (version === voiceVersion) void voice(true).catch(report);
      }, 19500);
      return;
    }
    const capability = await speechRecognition.capabilities();
    if (version !== voiceVersion) return;
    if (!capability.available) throw new Error('请在雷鸟 DevTool 配置语音输入');
    const glassesMic = capability.sources.includes('glasses');
    if (glassesOnly && !glassesMic) throw new Error('眼镜麦克风不可用，请检查连接和权限');
    if (!glassesMic && !capability.sources.includes('phone')) throw new Error('麦克风不可用');
    // The host can report a terminal event before start() resolves with the session ID.
    const early = new Map<string, string>();
    function terminal(id: string, outcome: string) {
      if (version !== voiceVersion) return;
      if (!voiceId) { early.set(id, outcome); return; }
      if (id !== voiceId) return;
      if (outcome === 'completed') void voice().catch(report);
      else { releaseVoice(); feedback(outcome === 'cancelled' ? '语音已取消' : '识别失败，请重试'); }
    }
    const offState = speechRecognition.onState(event => {
      if (event.state === 'completed' || event.state === 'cancelled') terminal(event.sessionId, event.state);
    });
    voiceWatch = offState;
    const offError = speechRecognition.onError(event => terminal(event.sessionId, 'error'));
    voiceWatch = () => { offState(); offError(); };
    const session = await speechRecognition.start({
      source: glassesMic ? 'glasses' : 'phone', language: 'zh-CN',
    });
    if (version !== voiceVersion || (glassesOnly && session.source !== 'glasses')) {
      await speechRecognition.cancel(session.sessionId);
      if (version === voiceVersion) throw new Error('眼镜麦克风不可用');
      return;
    }
    voiceId = session.sessionId;
    voiceBusy = false;
    const outcome = early.get(session.sessionId) ?? session.state;
    if (outcome === 'error' || outcome === 'completed' || outcome === 'cancelled') {
      terminal(session.sessionId, outcome);
      return;
    }
    recordLabel.set('结束');
    feedback(session.source === 'glasses' ? '眼镜录音中 · 按下结束 · 左转取消' : '手机录音中 · 请在手机结束');
    const current = await speechRecognition.status();
    if (version !== voiceVersion || voiceBusy) return;
    if (current.sessionId !== voiceId || current.state === 'idle') {
      stopVoice();
      feedback('录音未启动，请重试');
    } else if (current.state === 'completed' || current.state === 'cancelled') terminal(session.sessionId, current.state);
  } catch (error) {
    if (version === voiceVersion) stopVoice();
    throw error;
  }
}

function calibrate() {
  if (learning) { learning = undefined; feedback('已取消校准'); return; }
  if (!threads.length) { feedback('请先配对电脑'); return; }
  if (!canSwitch()) return;
  learning = [];
  feedback('校准 1/3 · 向左转一格');
}

async function wheel(event: KeyEvent) {
  const woke = interact();
  if(motionCheck.busy){feedback('传感器检测中');return;}
  if (head.zeroing) head.cancelZero();
  if (trial) {feedback('试头控 · 请在手机点结束试用');return;}
  const key = (event.key || '').toLowerCase();
  const id = `${event.code}/${key}`;
  if (learning) {
    if (learning.includes(id)) return;
    learning.push(id);
    if (learning.length === 1) feedback('校准 2/3 · 向右转一格');
    else if (learning.length === 2) feedback('校准 3/3 · 按下波轮');
    else {
      wheelKeys = learning;
      learning = undefined;
      feedback('已校准 · 转动切换任务 · 按下说话');
      await storage.set('wheel', wheelKeys);
    }
    return;
  }
  let action = wheelKeys.indexOf(id);
  if (!wheelKeys.length) {
    if (key === 'arrowleft' || key === 'left') action = 0;
    else if (key === 'arrowright' || key === 'right') action = 1;
    else if (['ok', 'enter', 'confirm', 'select', 'center', 'dpadcenter'].includes(key)) action = 2;
  }
  if (head.calibrating) {
    if(action===0)head.cancel();
    else if(action===2 && (head.turning || head.adjusting))head.retryStep();
    else if(action===1 && (head.turning || head.adjusting))head.skipStep();
    return;
  }
  if (woke && (action !== 2 || transcript || draft.get().trim() || uncertain)) return;
  if (action < 0) { feedback('按键未识别，请在手机点校准波轮'); return; }
  if (!threads[selection]) { feedback(draftThread ? '原任务未连接，请在手机查看' : '请先配对电脑并选择会话'); return; }
  if (submitting) return;
  if (transcript) {
    if (draft.get().trim() !== transcript) { feedback('草稿已修改，请在手机确认或清空'); return; }
    if (action === 0) discardDraft();
    else if (action === 1) setPage(1);
    else await submit();
    return;
  }
  if (action === 2) await voice(true);
  else if (voiceThread) {
    if (action === 0) { stopVoice(); feedback('已取消录音'); }
  } else if (newSource) {
    if (action === 0) discardDraft();
  } else await select(action === 0 ? -1 : 1);
}

function button(label: string | State<string>, width: number, action: () => void | Promise<void>, primary = false): UI {
  return Button({ label }).style({
    width, height: 44, fontSize: 16, borderRadius: 10,
    backgroundColor: primary ? 0xa0efbc : 0x193b2a,
    textColor: primary ? 0x061c10 : 0xe6ffea,
  }).onClick(() => {
    if (motionCheck.busy) {status.set('正在检测眼镜传感器');return;}
    if (trial && label !== trialLabel && label !== tiltLabel && label !== nodLabel) {status.set('试头控中 · 请先点结束试用');return;}
    if (head.calibrating && label!==learnLabel && label!==controlLabel && label!==trialLabel) {
      status.set('请先完成或取消校准');return;
    }
    if (head.zeroing && (label===trialLabel || label==='校准波轮')) {
      status.set('请先完成或取消归零');return;
    }
    if ((label===learnLabel || label===zeroLabel) && (countdown!==undefined || draft.get() || voiceThread || voiceBusy)) {
      status.set('请先结束当前操作');return;
    }
    if (label !== sleepLabel) interact();
    if (countdown !== undefined && label!==nodLabel && label !== '发送' && label !== '前页' && label !== '后页') holdDraft();
    void Promise.resolve().then(action).catch(report);
  });
}

function line(str: string | State<string>, width: number | State<number>, height: number | State<number>, fontSize: number, maxLines: number, muted = false): UI {
  return Text({ str, maxLines }).style({
    width, height, fontSize, textColor: muted ? 0xa0cfaa : 0xe6ffea, backgroundColor: Color.argb(0),
  });
}

export class GlassesScene extends UIScene {
  protected override onInputEvent(event: InputEvent): void {
    if (typeof IMUEvent !== 'undefined' && event instanceof IMUEvent) {if(motionCheck.busy)motionCheck.input(event);else head.input(event);return;}
    if (!(event instanceof KeyEvent) || event.repeat) return;
    void wheel(event).catch(report);
  }

  protected override buildContent(): UI {
    lensMounted = true;
    void restoreMac();
    void loadIdleTime();
    void loadGestures();
    if (appContext.isSceneVisible('glasses')) void resumeHead();
    const offVisibility = appContext.onSceneVisibilityChanged(event => {
      if (event.target === 'glasses' && event.visible) {
        if(!head.calibrating && !head.enabled)void resumeHead();
        if(!socket && !connecting && remembered && reconnect!==undefined) {
          timers.clearTimeout(reconnect);
          reconnect=undefined;
          openConnection(remembered);
        }
      }
      if (event.target === 'glasses' && !event.visible) {
        motionCheck.cancel();
        head.stop();
        holdDraft();
        if (voiceThread || voiceBusy) stopVoice();
      }
    });
    armSleep();
    const clear = Color.argb(0);
    void storage.get<string[]>('wheel').then(keys => {
      if (keys?.length === 3 && !learning && !wheelKeys.length) wheelKeys = keys;
    }).catch(() => undefined);
    return Column({}, [
      Row({}, [
        line(taskLabel, 318, 44, 32, 1),
        line(position, 190, 44, 22, 1),
      ]).style({ width: 508, backgroundColor: clear }),
      Space(4),
      Row({}, [
        line(title, 395, 30, 22, 1),
        line(glassPage, 113, 30, 18, 1),
      ]).style({ width: 508, backgroundColor: clear }),
      Space(4),
      line(glassBody, 508, 88, 22, 3),
      Space(4),
      line(hint, 508, 26, 18, 1),
    ]).style({ opacity: lensOpacity, width: 540, height: 220, padding: { left: 16, right: 16, top: 8, bottom: 8 }, backgroundColor: clear }).onDispose(() => {
      offVisibility();
      lensMounted = false;
      motionCheck.cancel();
      head.stop();
      stopVoice();
      armSleep();
      learning = undefined;
    });
  }
}

export class MobileScene extends UIScene {
  private readonly width = state(340);
  private readonly pairingField = textFieldController();
  private readonly messageField = textFieldController();
  private readonly scroll = scrollController();

  protected override onResize(size: Size): void {
    super.onResize(size);
    this.width.set(Math.max(180, size.width - 32));
  }

  private async edit(field: TextFieldController) {
    holdDraft();
    interact();
    await field.focus();
    if (await field.showKeyboard() === 'unavailable') {
      status.set('键盘不可用，可用扫码配对或语音输入');
    }
  }

  private input(field: TextFieldController): UI {
    const isCode = field === this.pairingField;
    return TextField({
      controller: field, bind: isCode ? pairing : draft,
      placeholder: isCode ? '手动输入电脑配对码' : '输入消息',
      readOnly: false, softKeyboard: 'auto', obscureText: isCode, autoCorrect: false,
      multiline: !isCode, maxLines: isCode ? 1 : 3, maxLength: isCode ? 256 : 1500,
      imeAction: isCode ? 'done' : 'newline',
    }).style({
      width: this.width, height: isCode ? 50 : 84, padding: 10, focusable: true,
      fontSize: 17, backgroundColor: 0x11291e, borderRadius: 10,
      cursorColor: 0xa0efbc, textColor: 0xffffff, placeholderColor: 0x93b9a1,
    }).onClick(() => { void this.edit(field).catch(report); })
      .onEvent('textChange', () => { if (draft.get() !== transcript) holdDraft(); interact(); if (!isCode) trackDraft(); })
      .onEvent('focusChange', event => {
        if (!(event.data as TextFocusChangeData)?.focused) return;
        holdDraft();
        if (isCode) this.scroll.scrollTo(0);
        else this.scroll.scrollToEnd();
      });
  }

  private controls(): UI {
    return Column({}, [
      line(taskLabel, this.width, 46, 32, 1),
      Row({}, [
        button('扫码配对', 104, () => pairComputer('scan'), true), Space(8),
        button('重连',80,()=>restoreMac(true)), Space(8), button('断开',80,disconnect),
      ]),
      line(macState,this.width,40,15,2,true),
      Row({}, [
        line(position, 108, 44, 15, 1, true), Space(6),
        button(sleepLabel, 54, toggleSleep), Space(6), button(idleLabel, 134, cycleIdleTime),
      ]),
      Row({}, [
        button(learnLabel, 96, setupHead), Space(8),
        button(trialLabel, 88, testHead), Space(8),
        button(controlLabel, 92, controlHead),
      ]),
      Space(8),
      Row({}, [
        button(nodLabel,142,()=>changeGesture(true)), Space(8),
        button(tiltLabel,148,()=>changeGesture(false)),
      ]),
      line(limitsLabel, this.width, 50, 14, 2, true),
      line(headInfo, this.width, 42, 15, 2, true),
      line(angleText, this.width, angleHeight, 18, 2),
      Row({}, [
        button(zeroLabel,96,zeroHead), Space(8), button('检测传感器',108,checkMotion), Space(8), line('0.2.12',72,44,14,1,true),
      ]),
      line(probeText,this.width,80,15,4,true),
      line(title, this.width, 54, 19, 2),
      line(status, this.width, 64, 16, 3, true),
      Row({}, [
        button(compactLabel, 108, toggleCompact), Space(8),
        button('校准波轮', 96, calibrate), Space(8),
        button('新会话', 76, beginNew),
      ]),
      Space(10),
      Row({}, [
        button('粘贴配对', 96, () => pairComputer('paste')), Space(8),
        button('忘记配对', 96, forgetMac),
      ]),
      Space(10),
      this.input(this.pairingField),
      Space(8),
      Row({}, [
        button('输入配对码', 114, () => this.edit(this.pairingField)), Space(8),
        button('配对', 72, () => pairComputer('manual')),
      ]),
      Space(8),
      Row({}, [
        button('上个会话', 96, () => select(-1)), Space(8),
        button('下个会话', 96, () => select(1)), Space(8), button('刷新', 64, reloadThreads),
      ]),
      Space(10),
      line(display, this.width, 116, 18, 5),
      Row({}, [button('前页', 70, () => setPage(-1)), Space(8), button('后页', 70, () => setPage(1)), Space(12), line(pageLabel, 90, 30, 15, 1, true)]),
      Space(14),
      line(permission, this.width, 28, 16, 1),
      button('检测麦克风', 126, async () => {
        speechInfo.set(await checkGlassesMic());
      }),
      line(speechInfo, this.width, 48, 14, 2, true),
      this.input(this.messageField),
      Space(8),
      Row({}, [
        button('编辑', 60, () => this.edit(this.messageField)), Space(8),
        button(recordLabel, 60, voice), Space(8),
        button('清空', 60, discardDraft), Space(8),
        button('发送', 68, submit, true),
      ]),
      Space(12),
      button('待同步 · 已在电脑核对', 214, verifiedOnDesktop),
    ]).style({ padding: 16 });
  }

  protected override buildContent(): UI {
    void loadIdleTime();
    void restoreMac();
    return Scroll({ axis: 'vertical', controller: this.scroll }, [this.controls()]).style({
      width: Dimension.percent(1), height: Dimension.percent(1), backgroundColor: 0x07160c,
    });
  }
}
