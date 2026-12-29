import { lensCopy, lensSensitive, privacyNote, restrictedReading } from './LensPrivacy';
import { fixed as bodyModes, cleanReading, fitReading, type ReadingPage } from './Reading';
import { QuestionPages, type ChoicePrompt } from './QuestionMenu';
import {knownMac,LocalWss} from './LocalWss';
import { privateEndpoint, grantError } from './PairEndpoint';
import { MotionCheck, rawLabel, explain, type Step } from './MotionCheck';
import {
  appContext, Button, crypto, clipboard, Color, Column, Dialog, Dimension, IMUEvent, KeyEvent, Row, scanner, Scroll, scrollController, Tab, tabController,
  Space, Stack, state, storage, Text, TextField, textFieldController, timers, UIScene,
  WebSocket, webSocketTrust, type InputEvent, type Size, type State, type TextFieldController,
  type TextFocusChangeData, type UI,
} from 'rapp';

import { GlassesMic,checkGlassesMic } from './GlassesMic';
import { HeadControl, type Direction } from './HeadControl';
import { checkSpeech, explanation, startSpeech, finishSpeech, cancelSpeech, capabilityText } from './HostSpeech';


type Thread = { id: string; title: string; projectLabel?: string; updatedAt?:number };
type OutboxEntry={operationId:string;state:string;at:number};
type Mode = { multiHost?:boolean; winRecovery?:boolean; summaryToggle?:boolean; shared?:boolean; macOutbox?:boolean; desktopSpeech?:boolean; speechIssue?:string; questionMenu?:boolean; steerAvailable?: boolean; delivery?: 'direct' | 'queue'; createAvailable?: boolean; };
type Operation = { op: 'send' | 'create' | 'steer'; threadId: string; text: string; operationId: string; before?: string | null; at: number };
type Result = { mac?:OutboxEntry; steered?: boolean; thread?: Thread; turnId?: string; queued?: boolean; queuedSubmissionId?: string };
type TurnTime = { elapsedMs?: number; finishedAt?: string };
type History = { outbox?:OutboxEntry[]; prompt?: ChoicePrompt; steerReady?:boolean; timing?: TurnTime; messages: Array<{ role: string; text: string }>; status: string; task?: string;
  recentTurns?: { id: string; clientTurnId?: string; userClientIds: string[] }[];
  queueAvailable?: boolean; queuePending?: boolean; latestTurnId?: string | null; latestClientTurnId?: string | null };
const labels: Record<string, string> = {
  running: '运行中', inProgress: '运行中', input: '等待回答', approval: '等待审批',
  question: '可能待答', completed: '已完成', failed: '失败', interrupted: '已中断',
  idle: '空闲', unknown: '状态未知',
};
type Reply = { id?: number; result?: unknown; error?: string; uncertain?: boolean; event?: string; threadId?: string };

function render<T extends string|number>(binding:State<T>,value:T){
  if(binding.get()!==value)binding.set(value);
}
let phoneNavigate: ((event: 'paired'|'recording')=>void) | undefined;
const pairing = state('');
const draft = state('');
const title = state('Codex iO');
const lensTitle=state('Codex iO');
function setHeading(text:string,literal=false,restricted=false){
  render(title,text);
  const clean=literal?text:cleanReading(text);
  render(lensTitle,restricted||restrictedReading(text,clean)?privacyNote:clean);
}
const status = state('请扫描电脑上的 Codex 配对码');
const lensNote = state('试头控只预览动作，不录音、不发送。');
function lensFeedback(text:string) {
  lensNote.set(text);
  feedback(text);
}
function lensStatus(text:string) {
  lensNote.set(text);
  render(status,text);
}
const display = state('请在手机上配对电脑');
const pageLabel = state('');
const recordLabel = state('说话');
const taskLabel = state('Mac 未连接');
const lensTaskLabel=state('Mac 未连接');
const position = state('');
const taskHost = state('');
const phoneTaskWidth = state(336 - 58);
const phoneTaskSize = state(32);
function fitPhoneTask(){
  const text=taskLabel.get();
  render(lensTaskLabel,lensCopy(text));
  const timed=/\d{2}:\d{2}/.test(text);
  // Reserve space for the computer even on narrow split-screen views.
  const units=Array.from(text).reduce((n,c)=>n+(c.charCodeAt(0)>127?1:0.6),0);
  render(phoneTaskSize,Math.min(timed?24:32,Math.floor(phoneTaskWidth.get()/Math.max(1,units))));
}
const permission = state('请先配对电脑');
const speechInfo = state('');
let mode: Mode = {};
let queueAvailable = false;
let steerReady=false;
let queuePending = false;
let latestTurn: string | null | undefined;
let newSource: string | undefined;
let unconfirmed: Operation | undefined;
let probing: Operation | undefined;
const sent = new Map<string, Operation>();
const hint = state('请在手机配对');
const compactLabel = state('只看状态');
const glassLine1 = state('请在手机上配对电脑');
const glassLine2 = state('');
const glassLine3 = state('');
const glassLine4 = state('');
const bodySize=state(22);
const bodyHeight=state(30);
const extraHeight=state(0);
const mobileTextHeight=state(138);
const thirdHeight=state(30);
let bodyMode=bodyModes[0],autoFont=true;
const autoFontKey='lensAutoPx.v1';
const autoFontColor=state(0x087661);
const bodyColors=bodyModes.map(()=>state(0x203438));
const autoNote='短文放大，长文缩至 16 px 后分页';
const fontNote=state(autoNote);
const readingPages:(ReadingPage|undefined)[]=[];
const originalLabel=state('查看原文');
let sourceOffset=-1;
const fontKey='lensBodyPx.v1';
let loadingSize:Promise<void>|undefined;
let saveSize=Promise.resolve();
let shown:string[]=[];
let restrictedEntries:boolean[]=[];
let anchors:{entry:number;offset:number}[]=[];
let overviewRows:string[]|undefined;
function setBodySize(size:number){
  const next=size===0?bodyModes[0]:bodyModes.find(m=>m.size===size);
  if(!next)return;
  bodyMode=next;autoFont=size===0;
  autoFontColor.set(autoFont?0x087661:0x203438);
  bodyColors.forEach((c,i)=>c.set(!autoFont && bodyModes[i]===next?0x087661:0x203438));
  fontNote.set(autoFont?autoNote:size+' px · 每行 '+next.columns+' 字 × '+next.rows+' 行 · 每页 '+next.columns*next.rows+' 字');
  // Keep the first visible character on screen when the page capacity changes.
  if(shown.length && !transcript)showText(shown,anchors[page]);
  else drawGlass();
}
function loadBodySize(){
  return loadingSize??=Promise.all([storage.get<number>(fontKey),storage.get<boolean>(autoFontKey)]).then(([size,automatic])=>{
    if(automatic===false && typeof size==='number')setBodySize(size);
  }).catch(()=>{fontNote.set('字号读取失败 · 暂用自动字号');});
}
function changeBodySize(size:number) {
  saveSize=saveSize.then(async()=>{
    await loadBodySize();
    setBodySize(size);
    if(size)await storage.set(fontKey,size);
    await storage.set(autoFontKey,!size);
  }).catch(()=>{fontNote.set('字号保存失败 · 仅本次生效');});
  return saveSize;
}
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
const wheelInfo=state('最近拨轮操作 · 暂无');
const wheelStepKey='wheelSteps.v1';
const stepOptions=[1,2,3,4];
const jumpOptions=[1,2,3,5];
const quickIntervalMs=300;
const stepColors=stepOptions.map(()=>state(0x203438));
const jumpColors=jumpOptions.map(n=>state(n===3?0x087661:0x203438));
const stepNote=state('慢拨逐个切换，同向快拨从第二格起每次跳 3 个。');
let wheelSteps=1;
let wheelJump=3;
let wheelProgress=0;
let lastTaskTurn:{direction:number;at:number}|undefined;
let lastRotation:{direction:number;at:number;count:number}|undefined;
function resetTaskDial(){
  wheelProgress=0;
  lastTaskTurn=undefined;
}
function clearRotation(){
  lastRotation=undefined;
  resetTaskDial();
}
// Keep old numeric settings as fixed steps. A jump choice always starts
// from a single step, so the two controls never multiply or cancel out.
function applyWheelSteps(steps:number,jump=1){
  clearRotation();
  wheelSteps=steps;
  wheelJump=jump;
  stepColors.forEach((color,i)=>render(color,jump===1 && stepOptions[i]===steps?0x087661:0x203438));
  jumpColors.forEach((color,i)=>render(color,jumpOptions[i]===jump?0x087661:0x203438));
  render(stepNote,jump>1?'慢拨逐个切换，同向快拨从第二格起每次跳 '+jump+' 个。':
    steps===1?'每格切换一个任务，不加速。':'同向拨 '+steps+' 格切换任务。停顿超过 2 秒重新计数。');
}
function chooseWheelSteps(steps:number,jump=1){
  settingWrites=settingWrites.then(async()=>{
    await loadVoiceSettings();
    applyWheelSteps(steps,jump);
    await storage.set(wheelStepKey,jump>1?{jump}:steps);
  }).catch(()=>render(stepNote,'拨轮设置保存失败 · 本次有效'));
}
// A step is one non-repeated direction event. The host does not report angles.
function observeWheel(action:number){
  if(action!==0 && action!==1){
    clearRotation();
    render(wheelInfo,'最近拨轮操作 · '+(action===2?'按下':'未识别'));
    return;
  }
  const now=Date.now();
  const previous=lastRotation;
  const same=previous && action===previous.direction && now>=previous.at && now-previous.at<=2000;
  if(!same)resetTaskDial();
  const count=same?previous.count+1:1;
  lastRotation={direction:action,at:now,count};
  render(wheelInfo,'最近拨轮操作 · '+(action===0?'左转':'右转')+' · 连续 '+count+' 格');
}
async function wheelSelect(action:number){
  // A draft or an unknown receipt must never acquire a pending scroll.
  if(!draft.get().trim() && !uncertain){
    wheelProgress++;
    if(wheelProgress<wheelSteps)return;
  }
  await select(action===0?-1:1,true);
}
let learning: string[] | undefined;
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
let voiceThread: string | undefined;
let draftThread: string | undefined;
// undefined denotes an ordinary draft. null means the running turn was
// missing an ID, which must never fall through to a new queued message.
let draftTurn: string | null | undefined;

// Routing is determined by the bridge ID, never by a user-editable title.
function isWindows(id?:string){return !!id?.startsWith('win:');}
function destination(id=threads[selection]?.id){return isWindows(id)?'Win':'Mac';}
function macDelivery(){
  return !!mode.macOutbox && mode.delivery==='queue' && !newSource;
}
const deferred=new Map<string,string>();
const lastState=new Map<string,string>();
function deliveryState(thread:string,entry:OutboxEntry,explicit=false){
  const {operationId:id,state}=entry;
  const prior=lastState.get(id);
  if(!id || prior===state || (prior && ['delivered','steered','unknown','expired'].includes(prior)))return;
  const waiting=['waiting','writing','queued'].includes(state);
  if(picker && !explicit)return;
  if(waiting)deferred.set(id,thread);else deferred.delete(id);
  lastState.set(id,state);
  if(lastState.size>256)lastState.delete([...lastState.keys()][0]);
  if(!explicit && !prior && !waiting)return;
  const detail=state==='steered'?'发送成功 · 已插话':state==='delivered'?'发送成功 · 已进入会话':
    state==='expired'?'发送失败 · 已过期':state==='unknown'?'结果待核对 · 请勿重发':
    state==='queued'?'现在正在排队':state==='writing'?destination(thread)+' 正在投递':destination(thread)+' 已缓存 · 现在正在排队';
  deliveryPopup(detail);
  if(thread===threads[selection]?.id && !voiceThread && !picker && !transcript && !submitting)feedback(detail);
}
function inOutbox(thread:string){return [...deferred.values()].includes(thread);}
function running(){return taskCode==='running' || taskCode==='inProgress';}
function captureTurn() {
  return !newSource && mode.delivery==='queue' && (running() || taskCode==='input' || taskCode==='approval') ? latestTurn||null : undefined;
}
// A rejection is specific to a single thread + turn. Never retry a write
// without a definite negative acknowledgement from the authenticated Mac.
let rejectedTurn:{thread:string;turn:string}|undefined;
function unavailable(){
  return !steerReady || (!!rejectedTurn && rejectedTurn.thread===threads[selection]?.id && rejectedTurn.turn===latestTurn);
}
function fallback(){
  return mode.delivery==='queue' && mode.steerAvailable && !newSource && running() &&
    !!draftTurn && draftTurn===latestTurn && draftThread===threads[selection]?.id && unavailable();
}
function busyHint(){
  if(newSource || mode.delivery!=='queue')return '';
  if(taskCode==='input' && macDelivery())return '等待回答 · 语音确认后存入待发箱';
  if(taskCode==='approval' || taskCode==='input')return labels[taskCode]+' · 说话先存草稿';
  if(!running())return '';
  if(macDelivery() && (unavailable() || !latestTurn || inOutbox(threads[selection]?.id)))return '将排队 · '+destination()+' 缓存 · 按下说话';
  if(!latestTurn || !mode.steerAvailable)return '暂不能插话 · 说话先存草稿';
  if(!unavailable())return '可直接插话 · 按下说话';
  return queueAvailable && !queuePending && !sent.has(threads[selection]?.id)
    ?'无法插话 · 将排队 · 按下说话':'队列暂不可用 · 说话先存草稿';
}
const followHint='本轮已完成 · 按下发新消息 · 左转取消';
function canFollowUp(){
  return !newSource && mode.delivery==='queue' && !uncertain && !picker && !pendingNotice() &&
    !!draftThread && draftThread===threads[selection]?.id && !!draftTurn && draftTurn===latestTurn &&
    (taskCode==='completed' || taskCode==='question') && !!transcript && draft.get()===transcript &&
    queueAvailable && !queuePending && !sent.has(draftThread);
}
function deliveryIssue() {
  if(newSource || mode.delivery!=='queue')return '';
  if(macDelivery()){
    if(canFollowUp())return followHint;
    if(taskCode==='input'||taskCode==='approval')return labels[taskCode]+' · 按下存入 '+destination()+' 待发箱';
    if(draftTurn && draftTurn!==latestTurn)return '轮次已变 · 按下存入原会话待发箱';
    if(['failed','interrupted'].includes(taskCode) && draftTurn)return '本轮已停止 · 按下发新消息';
    return '';
  }
  if(draftTurn===undefined)return running()?'任务已开始 · 草稿保留，请更新桥接':'';
  if(canFollowUp())return followHint;
  if(!mode.steerAvailable)return '请更新 Mac 桥接后插话 · 草稿已保留';
  if(taskCode==='approval'||taskCode==='input')return labels[taskCode]+' · 请在电脑处理，草稿已保留';
  if(!draftTurn || !running() || latestTurn!==draftTurn)return '原轮次已结束或变化 · 草稿已保留';
  if(unavailable()){
    if(!queueAvailable || queuePending || sent.has(draftThread!))return '队列暂不可用 · 草稿已保留';
    if(!fallback())return '会话已变化 · 草稿已保留';
  }
  return '';
}
function updatePermission() {
  if(mode.delivery!=='queue'||newSource)return;
  const note=mode.multiHost && !threads.some(t=>isWindows(t.id))
    ?'Win 暂无任务 · 自动重试中':'发送至当前任务 · 沿用原会话权限';
  render(permission,busyHint() || note);
}
let voiceBusy = false;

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
  }).catch(() => { lensStatus('未能读取熄屏设置 · 暂用 30 秒'); });
}

async function cycleIdleTime() {
  if (savingIdle) return;
  savingIdle = true;
  try {
    await loadIdleTime();
    setIdleTime(idleOptions[(idleOptions.indexOf(idleSeconds) + 1) % idleOptions.length]);
    await storage.set(idleKey, idleSeconds);
  } catch {
    lensStatus('熄屏时间仅本次生效 · 本地保存失败');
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
  if(picker){drawQuestion();}
  else syncDraftNod();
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
    lensStatus('偏好读取失败 · 点头确认已关闭');
  }
}
async function changeGesture(nod:boolean) {
  if(!prefsLoaded || savingPrefs)return;
  savingPrefs=true;
  applyGestures(nod?!nodEnabled:nodEnabled,nod?reverseTilt:!reverseTilt);
  try {
    await storage.set(prefsKey,{nod:nodEnabled,reverse:reverseTilt});
    if(transcript && !picker && !uncertain)feedback(confirmHint());
    else if(!reviewing)lensFeedback(nod?(nodEnabled?'点头确认已开 · 轻点头再回正':'点头确认已关 · 按下拨轮确认') :
      (reverseTilt?'歪头方向已反向':'已恢复默认歪头方向'));
  } catch {lensStatus('设置只在本次生效 · 本地保存失败');}
  finally {savingPrefs=false;}
}
const learnLabel = state('校准头控');
const zeroLabel = state('重新归零');
function canZero() {
  return foreground() && !!lensOpacity.get() && head.enabled &&
    !head.calibrating && !motionCheck.busy && !trial && !learning && !submitting &&
    !voiceThread && !voiceBusy && !draft.get() && !uncertain && !newSource && !reviewing;
}
function zeroHead() {
  if(head.zeroing){head.cancelZero();return;}
  if(!head.enabled){lensStatus('请先打开镜片并校准头控');return;}
  if(!canZero()){lensStatus('请先结束当前操作');return;}
  head.beginZero();
}
async function resumeHead(manual=false) {
  const state=await head.start(false,manual);
  if(manual && state==='missing' && lensMounted && appContext.isSceneVisible('glasses')) {
    await setupHead();
    return;
  }
  refreshAngles();
  if(trial)head.preview(true);
  else if(canZero())head.beginZero();
  if(picker){drawQuestion();}
  else if(transcript && !uncertain)feedback(confirmHint());
}
const limitsLabel=state('');
const angleLabels: Record<Direction, State<string>> = {
  up: state(''), nod: state(''), left: state(''), right: state(''), previous: state(''), next: state(''),
};
function refreshAngles() {
  limitsLabel.set(head.limits);
  for(const dir of Object.keys(angleLabels) as Direction[])angleLabels[dir].set(head.angleLabel(dir));
}
const controlLabel = state('开启头控');
let changingHead=false;
function updateHeadButton(){
  if(!head.calibrating)render(controlLabel,head.enabled?'关闭头控':'开启头控');
}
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
    lensStatus('请先打开镜片并校准头控');return;
  }
  if (!trial && (submitting || voiceBusy || voiceThread || learning || draft.get() || uncertain || newSource)) {
    lensStatus('请先结束当前操作');return;
  }
  trial = !trial;
  render(trialLabel,trial ? '结束试用' : '试头控');
  head.preview(trial);
  lensFeedback(trial ? '试头控 · 仅显示动作，不录音不发送' : '已退出试用 · 单击说话');
}
const headInfo = state('首次使用请校准头控');
let nodGuardUntil=0;
let silenceNod=false;
function canNod(){return head.enabled && nodEnabled && !trial && !head.calibrating && !head.zeroing;}
// The same visible draft is actionable with either control. A changed target
// requires a fresh complete nod, never the return half of an old gesture.
let nodTarget:{channel:typeof socket;thread:string;text:string;turn:typeof latestTurn;route:string}|undefined;
function actionableDraft(){
  return !!transcript && draft.get().trim()===transcript && !!draftThread &&
    draftThread===threads[selection]?.id && (!newSource || newSource===draftThread) &&
    !!socket && socket.readyState===WebSocket.OPEN && !!mode.delivery &&
    !picker && !voiceThread && !voiceBusy && !trial && !learning && !connecting &&
    !uncertain && !submitting && !head.calibrating && !head.zeroing &&
    !motionCheck.busy && foreground() && !!lensOpacity.get() &&
    !['syncing','syncError','offline'].includes(taskCode);
}
function syncDraftNod(){
  if(!transcript && !nodTarget)return false;
  if(!canNod() || !actionableDraft()){
    if(nodTarget && !picker && !silenceNod && !trial)head.review(false);
    nodTarget=undefined;
    return false;
  }
  const route=taskCode+'|'+(newSource||'')+'|'+(draftTurn||'')+'|'+reviewQueue();
  if(nodTarget && nodTarget.channel===socket && nodTarget.thread===draftThread &&
     nodTarget.text===transcript && nodTarget.turn===latestTurn && nodTarget.route===route)return false;
  nodTarget={channel:socket,thread:draftThread!,text:transcript,turn:latestTurn,route};
  head.review(true);
  return true;
}
async function confirmLensDraft(){
  if(!actionableDraft())return;
  await submit();
}
const head = new HeadControl(s => {headInfo.set(s);refreshAngles();updateHeadButton();}, s => {lensFeedback(s);armSleep();}, action => {
  if (!foreground() || learning || submitting || connecting || uncertain || removeOpen.get() || changingPair) return;
  if(action==='left' && micPrompt){cancelMicPrompt();feedback('已取消 · 未录音');return;}
  if(!lensOpacity.get()){
    if(action==='up' && !voiceThread && !voiceBusy && !motionCheck.busy)toggleSleep();
    return;
  }
  if(picker)return;
  if(action==='nod' && !trial){
    if(!canNod() || !lensOpacity.get() || Date.now()<nodGuardUntil)return;
    if(voiceThread){
      if(!voiceBusy && silenceNod && mic?.heard && mic.quietMs>=350){
        nodGuardUntil=Date.now()+650;
        finishLocal?.();
      }
      return;
    }
  }
  if (trial) {
    interact();
    lensFeedback('试头控 · ' + ({up:'抬头亮灭屏',left:'左摇取消',right:'右摇说话',nod:nodEnabled?'点头发送':'点头已识别 · 确认已关',previous:'左歪 · 上个任务',next:'右歪 · 下个任务'})[action] + ' · 未执行');
    return;
  }
  if(action==='previous' || action==='next') {
    if(!lensOpacity.get() || voiceThread || voiceBusy || transcript || reviewing ||
       draft.get().trim() || !threads.length || taskCode==='syncing' ||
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
    if (voiceThread || voiceBusy) { cancelRecording(); }
    else if (transcript && draft.get() === transcript) { discardDraft(); feedback('已取消发送'); }
    else if (newSource && !draft.get()) discardDraft();
    else return;
    interact();
  } else if (action === 'right' && !voiceBusy && !voiceThread && !transcript && !draft.get().trim() &&
      threads[selection] && socket?.readyState === WebSocket.OPEN) {
    interact();
    void voice(false).catch(report);
  } else if(action==='nod' && nodTarget && !syncDraftNod() && nodTarget){
    nodGuardUntil=Date.now()+650;
    interact();
    void confirmLensDraft().catch(report);
  }
}, text=>{
  // A saved draft or question can arrive while the IMU is still zeroing.
  if(!text && !head.zeroing && head.enabled && !head.calibrating && !trial){
    if(!picker && latestPrompt)presentQuestion(latestPrompt);
    if(picker){drawQuestion();}
    else if(syncDraftNod())feedback(confirmHint());
  }
  render(zeroLabel,head.zeroing?'取消归零':'重新归零');
  render(angleText,text);
  render(angleHeight,text?62:0);
  const active=!!text && head.calibrating;
  render(learnLabel,active?'取消校准':'校准头控');
  render(trialLabel,active?(head.turning?'转脸归零':head.canReuse?'沿用基础':'重做本步'):trial?'结束试用':'试头控');
  render(controlLabel,active?(head.turning || head.adjusting?'跳过本步':'校准提示'):head.enabled?'关闭头控':'开启头控');
  drawGlass();
});
const motionCheck = new MotionCheck();
const probeText = state('仅检测眼镜 · 配对后向 Mac 同步状态码');
function checkMotion() {
  if (trial || voiceThread || voiceBusy || submitting || learning || draft.get() || uncertain || head.calibrating) {
    lensStatus('请先结束当前操作');return;
  }
  const active = head.enabled;
  const channel = socket;
  const complete = (step:Step,code:string,raw='NOT_CHECKED',gyro=false) => {
    const text = explain(step,code);
    const detail = text+'\n'+rawLabel(raw)+(raw.endsWith('_AG')?(gyro?' · 双路已验证':' · 陀螺仪未验证'):'');
    probeText.set(detail);
    lensFeedback(text);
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

async function setupHead() {
  if (head.calibrating) {head.cancel();return;}
  if (!prefsLoaded || savingPrefs || voiceThread || voiceBusy || submitting || learning || draft.get() ||
      uncertain || newSource || transcript || reviewing || !lensMounted ||
      !appContext.isSceneVisible('glasses')) {lensStatus('请先打开镜片界面并结束当前操作');return;}
  await head.start(true);
}
async function controlHead(){
  if(head.calibrating) {
    if(head.turning || head.adjusting)head.skipStep();
    else lensFeedback('平视 → 抬头 → 左右转脸 → 左右歪头 → 点头');
    return;
  }
  if(changingHead)return;
  if(voiceThread||voiceBusy||reviewing||learning||submitting){
    lensStatus('请先结束当前操作');return;
  }
  changingHead=true;
  try {
    if(head.enabled){
      lensFeedback('头控已关闭 · 校准已保留');
      await head.disable();
    }else if(!lensMounted||!appContext.isSceneVisible('glasses')){
      lensStatus('请先在眼镜上打开小程序，再开启头控');
    }else{
      lensNote.set('正在开启头控…');
      await resumeHead(true);
      if(!head.calibrating)lensNote.set(head.enabled?'头控已开启 · 请自然平视':'未能开启 · 请检查上方提示');
    }
  }finally{changingHead=false;updateHeadButton();}

}

function drawElapsed() {
  if (elapsedBase === undefined) return;
  const seconds = Math.floor((elapsedBase + Math.max(0, Date.now() - sampledAt)) / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  render(taskLabel,'运行中 ' + pad(Math.floor(seconds / 3600)) + ':' + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60));
  fitPhoneTask();
}

function showTask(label: string, time?: TurnTime) {
  if (label === '运行中' && typeof time?.elapsedMs === 'number' && Number.isFinite(time.elapsedMs) && time.elapsedMs >= 0) {
    elapsedBase = time.elapsedMs;
    sampledAt = Date.now();
    drawElapsed();
    if(elapsedTimer===undefined)elapsedTimer = timers.setInterval(drawElapsed, 1000);
  } else {
    timers.clearInterval(elapsedTimer);
    elapsedTimer=undefined;
    elapsedBase=undefined;
    render(taskLabel,label === '已完成' && time?.finishedAt ? label + ' ' + time.finishedAt : label);
    fitPhoneTask();
  }
}

// The notification is a sibling of the lens content. Showing it does not
// unhide a sleeping conversation, reset the sleep timer or take input focus.
const bannerText=state('');
const sendNotice=state('');
const lensSendNotice=state('');
function setDeliveryNotice(text:string,privateTitle=false){
  render(sendNotice,text);
  render(lensSendNotice,privateTitle?'发送成功 · '+privacyNote:lensCopy(text));
}
const sendHeight=state(0);
let deliveryTicket:ReturnType<typeof timers.setTimeout>|undefined;
function deliveryPopup(text:string,privateTitle=false){
  timers.clearTimeout(deliveryTicket);
  setDeliveryNotice(text,privateTitle);
  render(sendHeight,40);
  const ticket=timers.setTimeout(()=>{
    if(deliveryTicket!==ticket)return;
    deliveryTicket=undefined;
    setDeliveryNotice('');render(sendHeight,0);
    if(bannerTimer===undefined)render(headerOpacity,1);
    showNextBanner();
  },4000);
  deliveryTicket=ticket;
  hideBanner();
}
function sentReceipt(thread:Thread,history:History){
  const op=sent.get(thread.id);
  if(!op || !history.latestTurnId || history.latestTurnId===op.before)return;
  const matched=history.recentTurns?.some(t=>t.id!==op.before &&
    (t.userClientIds.length?t.userClientIds.includes(op.operationId):t.clientTurnId===op.operationId)) ||
    (!history.recentTurns && history.latestClientTurnId===op.operationId);
  if(!matched)return;
  sent.delete(thread.id);
  deliveryPopup('发送成功 · '+Array.from(cleanReading(thread.title||'已进入会话')).slice(0,12).join(''),lensSensitive(thread.title));
}

const headerOpacity=state(1);
const bannerColor=state(0x087661);
const bannerLabel=state('完成提示 · 开');
const bannerHelp='亮屏时显示任务名 5 秒。熄屏时等唤醒后再提示，最多保留 2 分钟。';
const bannerNote=state(bannerHelp);
let bannerEnabled=true;
let bannerTimer:ReturnType<typeof timers.setTimeout>|undefined;
const notices:{title:string;at:number}[]=[];
const seenTurns=new Map<string,{turn:string;active:boolean;completed:boolean}>();
const displayed=new Set<string>();
const completionEvents=new Set<string>();
let noticeProbe:string|undefined;
let backgroundIndex=0;
function hideBanner(){
  timers.clearTimeout(bannerTimer);
  bannerTimer=undefined;
  render(bannerText,'');
  render(headerOpacity,deliveryTicket===undefined?1:0);
}
function resetBanners(){
  hideBanner();
  notices.length=0;
  completionEvents.clear();
  seenTurns.clear();
  displayed.clear();
  noticeProbe=undefined;
}
function setBannerEnabled(on:boolean){
  bannerEnabled=on;
  render(bannerLabel,on?'完成提示 · 开':'完成提示 · 关');
  render(bannerColor,on?0x087661:0x203438);
  render(bannerNote,on?bannerHelp:'关闭后不再显示任务完成条。');
  if(!on)resetBanners();
}
function toggleBanner(){
  settingWrites=settingWrites.then(async()=>{
    await loadVoiceSettings();
    setBannerEnabled(!bannerEnabled);
    await storage.set('completionBanner.v1',bannerEnabled);
  }).catch(()=>render(bannerNote,'保存失败 · 仅本次生效'));
}
function showNextBanner(){
  if(!lensOpacity.get() || deliveryTicket!==undefined || !bannerEnabled || !notices.length || bannerTimer!==undefined || !foreground() ||
     picker || voiceThread || voiceBusy || transcript || draft.get().trim() ||
     reviewing || submitting || uncertain || newSource || learning || trial ||
     head.calibrating || head.zeroing || motionCheck.busy)return;
  while(notices.length && Date.now()-notices[0].at>120000)notices.shift();
  const notice=notices.shift();
  if(!notice)return;
  render(headerOpacity,0);
  render(bannerText,notice.title);
  const ticket=timers.setTimeout(()=>{
    if(bannerTimer!==ticket)return;
    hideBanner();
    showNextBanner();
  },5000);
  bannerTimer=ticket;
}
function observeTurn(thread:Thread,h:History){
  const id=thread.id, previous=seenTurns.get(id), turn=h.latestTurnId??'';
  const code=h.task??h.status;
  const active=['running','inProgress','input','approval','question'].includes(code);
  const pushed=completionEvents.delete(id);
  seenTurns.set(id,{turn,active,completed:code==='completed'});
  if(previous?.completed && previous.turn===turn)return;
  if(!bannerEnabled || code!=='completed')return;
  if(!pushed && !(previous?.active && previous.turn===turn) &&
     !(previous && turn && previous.turn!==turn))return;
  const key=JSON.stringify([id,turn]);
  if(turn && displayed.has(key))return;
  if(turn)displayed.add(key);
  if(displayed.size>96)displayed.delete([...displayed][0]);
  const chars=Array.from(cleanReading(lensCopy(thread.title)).replace(/[\s\p{C}]+/gu,' ').trim()||'未命名任务');
  const title='完成：'+chars.slice(0,16).join('')+(chars.length>16?'…':'');
  if(notices.length>=24)notices.shift();
  notices.push({title,at:Date.now()});
  showNextBanner();
}
// Read at most one background task concurrently. Never open it or request
// its question display. Poll previously seen running tasks after switching away.
function checkOther(id:string){
  const thread=threads.find(t=>t.id===id),channel=socket;
  if(!thread||!channel||(!bannerEnabled&&!sent.has(id)&&!inOutbox(id))||noticeProbe!==undefined||!foreground()||
     id===threads[selection]?.id || poll===undefined)return;
  noticeProbe=id;
  void request<History>({op:'read',threadId:id},true).then(h=>{
    if(channel===socket && foreground() && threads.includes(thread) && id!==threads[selection]?.id){
      h.outbox?.forEach(entry=>deliveryState(id,entry));
      sentReceipt(thread,h);
      if(bannerEnabled)observeTurn(thread,h);
    }
  }).catch(()=>undefined).finally(()=>{
    if(channel===socket && noticeProbe===id)noticeProbe=undefined;
  });
}
function pollOther(){
  if(noticeProbe!==undefined || !foreground())return;
  const items=threads.filter(t=>t.id!==threads[selection]?.id &&
    (inOutbox(t.id) || sent.has(t.id) || (bannerEnabled && (completionEvents.has(t.id)||seenTurns.get(t.id)?.active))));
  if(items.length)checkOther(items[backgroundIndex++%items.length].id);
}

function armSleep() {
  timers.clearInterval(idleTimer);
  idleTimer = undefined;
  if (!lensMounted || !idleSeconds || lensOpacity.get() === 0) return;
  idleTimer = timers.setInterval(sleepLens, idleSeconds * 1000);
}

function sleepLens() {
  cancelMicPrompt();
  if(picker)return;
  if (voiceThread || voiceBusy || learning || head.calibrating || head.zeroing || motionCheck.busy || submitting || connecting) return;
  holdDraft();
  timers.clearInterval(idleTimer);
  idleTimer = undefined;
  clearRotation();
  lensOpacity.set(0);
  hideBanner();
  syncDraftNod();
  sleepLabel.set('唤醒');
}

function interact() {
  hideBanner();
  const wasSleeping = lensOpacity.get() === 0;
  if (wasSleeping) {
    lensOpacity.set(1);
    drawElapsed();
    sleepLabel.set('休眠');
    if(transcript && !picker && !uncertain)feedback(confirmHint());
    if (socket?.readyState === WebSocket.OPEN) updateTask();
    if(!latestPrompt)showNextBanner();
  }
  armSleep();
  return wasSleeping;
}

function toggleSleep() {
  hideBanner();
  if (lensOpacity.get() === 0) interact();
  else if (voiceThread || voiceBusy || learning || head.calibrating || head.zeroing || motionCheck.busy || submitting || connecting) render(status,'操作结束后可休眠');
  else sleepLens();
}

function feedback(message: string) {
  if(transcript && !picker){
    syncDraftNod();
    if(nodTarget && !message.includes('点头') && !message.includes('已关')){
      message=message.replace(/按下(?=确认|存入|发|排队|立即|插话|新建)/u,'点头/按下');
    }
  }
  render(status,message);
  render(hint,lensCopy(message));
}

function report(error: unknown) {
  feedback(error instanceof Error ? error.message : String(error));
}

function setTaskHeader(id?:string, numbered=true) {
  wheelProgress=0;
  // Use the same ID that routes the draft, even when its computer drops out.
  render(taskHost, id ? (isWindows(id) ? 'WIN' : 'Mac') : '');
  render(position, id && numbered ? taskPosition() : '');
}

function taskPosition() {
  return '任务 ' + String(newSource ? 0 : selection + 1).padStart(2, '0') + ' / ' + String(threads.length).padStart(2, '0');
}

function trackDraft() {
  if (!draft.get().trim()) {
    if (!uncertain && !submitting) {void forgetSpeech();draftThread = undefined; draftTurn = undefined;}
    if (transcript) {
      transcript = '';
      showText(historyPages);
      render(hint,compact ? '' : defaultHint);
    }
  } else if (!draftThread) {
    draftThread = threads[selection]?.id ?? lostId;
    draftTurn = captureTurn();
  }
  recordButton();
  syncDraftNod();
}

// The store edition never schedules submission. A draft can only be
// dispatched by a phone action, a dial press or a fresh enabled nod.
let reviewing=false;
function stopReview(){
  reviewing=false;
  nodTarget=undefined;
  if(!picker && !silenceNod)head.review(false);
}
function holdDraft(){
  if(!reviewing)return;
  stopReview();
  feedback('草稿已保留 · 请确认或左转取消');
}
function reviewQueue(){
  return macDelivery()?!!(inOutbox(threads[selection]?.id) || queuePending ||
    (running() && (!draftTurn || unavailable() || draftTurn!==latestTurn))):!!fallback();
}
function reviewDraft(){
  stopReview();
  const issue=deliveryIssue();
  if(issue){feedback(issue);if(fallback())deliveryPopup('队列暂不可用 · 草稿已保留');return;}
  if(!foreground() || !lensOpacity.get() || !transcript)return;
  reviewing=true;
  feedback(confirmHint());
}

function confirmHint() {
  if(deliveryIssue())return deliveryIssue();
  if(reviewQueue())return '将排队 · '+(canNod()?'点头/按下确认':'按下确认')+' · 左转取消';
  const confirm = newSource ? '首轮只读 · 按下新建' : draftTurn!==undefined ? '原会话权限 · 按下插话' : mode.delivery === 'queue' ? '原会话权限 · 按下排队' : '按下发送';
  return (pages.length > 1 ? '右转翻页 · ' : '') + (canNod() ? confirm.replace('按下','点头/按下'):confirm) + ' · 左转取消';
}

function preview() {
  recordButton();
  showText([`草稿 · ${transcript}`]);
  feedback(confirmHint());
}

type Connection = {url:string; certificateSha256:string; token?:string; device?:string};
const pairKey='macDevice.v1';
const desktopMode=state('连接后显示桌面共享状态');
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
// Save one final voice draft in this rApp's storage, never PCM, interim text
// or a pairing credential. Bind it to the pinned Mac and original thread.
// Persist an operation marker before writing so a relaunch only checks receipts.
const savedKey='pendingSpeech.v1';
type SavedVoice={text:string;thread:string;turn:string;at:number;certificate:string;id?:string;kind?:'steer'|'send'};
let saveChain=Promise.resolve();
let hasVoiceCopy=false;
function saveSpeech(op?:Operation){
  if(!audioPeer || audioPeer!==socket || !audioCertificate || newSource || !draftThread || (!draftTurn && !macDelivery()) ||
     !transcript || draft.get()!==transcript || op?.op==='create')return Promise.resolve();
  const record:SavedVoice={text:transcript,thread:draftThread,turn:draftTurn||'',at:Date.now(),
    certificate:audioCertificate,...(op?{id:op.operationId,kind:op.op}:{})};
  hasVoiceCopy=true;
  return saveChain=saveChain.then(()=>storage.set(savedKey,record)).catch(()=>{
    deliveryPopup('草稿未能保存 · 请勿退出');
  });
}
function forgetSpeech(force=false){
  if(!hasVoiceCopy && !force)return;
  hasVoiceCopy=false;
  return saveChain=saveChain.then(()=>storage.remove(savedKey)).catch(()=>deliveryPopup('本地草稿清理失败'));
}
async function loadSpeech(channel:WebSocket|LocalWss){
  if(channel!==audioPeer || !audioCertificate || mode.delivery!=='queue' || draft.get() || unconfirmed)return;
  await saveChain;
  const old=await storage.get<SavedVoice>(savedKey).catch(()=>undefined);
  if(changingPair || channel!==socket || draft.get() || !old || old.certificate!==audioCertificate)return;
  if(typeof old.text!=='string' || !old.text.trim() || old.text.length>1500 ||
     typeof old.thread!=='string' || !old.thread || typeof old.turn!=='string' ||
     !Number.isFinite(old.at) || Date.now()-old.at>86400000 || old.at>Date.now()+60000){
    await forgetSpeech(true);return;
  }
  hasVoiceCopy=true;
  draftThread=old.thread;draftTurn=old.turn||undefined;draft.set(old.text);
  if(old.id && (old.kind==='steer'||old.kind==='send')){
    uncertain=true;
    unconfirmed={op:old.kind,before:old.turn,operationId:old.id,text:old.text,threadId:old.thread,at:old.at};
  }else{
    transcript=old.text;
    deliveryPopup('已恢复草稿 · 请确认');
  }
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
  if(manual && socket && !changingPair && !connecting){
    if(poll!==undefined && socket.readyState===WebSocket.OPEN){
      render(status,'Mac 已连接');
      return;
    }
    // An OS socket can stay in CONNECTING or CLOSING after network loss.
    // Retire it locally even if the host never delivers its close event.
    endConnection?.();
    if(remembered){resumeConnection();return;}
  }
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
// Phone confirmation is tied to the exact connection and draft shown on opening.
const removeOpen=state(false),removeTitle=state(''),removeNote=state('');
type Removal={kind:'draft'|'device';version:number;channel:typeof socket;peer:typeof remembered;text:string;thread?:string;op?:Operation;source?:string};
let removal:Removal|undefined;
function closeRemoval(){
  removal=undefined;
  removeOpen.set(false);
}
function askRemoval(kind:Removal['kind']){
  if(submitting||changingPair||connecting||voiceBusy||voiceThread||learning||picker){
    feedback('请先结束当前操作');return;
  }
  if(kind==='draft' && !draft.get() && !newSource && !uncertain){render(status,'没有可清空的草稿');return;}
  cancelMicPrompt();
  removal={kind,version:connectionVersion,channel:socket,peer:remembered,text:draft.get(),
    thread:draftThread,op:unconfirmed,source:newSource};
  removeTitle.set(kind==='device'?'忘记这台 Mac？':'清空当前草稿？');
  removeNote.set(kind==='device'?'将移除本机配对和草稿，重新连接需扫码。已送达电脑的消息仍会保留。':
    '清空后无法恢复。已提交或正在排队的消息不会被撤回。');
  removeOpen.set(true);
}
function approveRemoval(){
  const r=removal;
  if(!r||!removeOpen.get())return;
  closeRemoval();
  if(r.version!==connectionVersion || r.channel!==socket || r.peer!==remembered ||
     r.text!==draft.get() || r.thread!==draftThread || r.op!==unconfirmed || r.source!==newSource ||
     submitting || changingPair || connecting || voiceBusy || voiceThread || learning || picker){
    render(status,'内容或连接已变化，未删除，请重新确认');return;
  }
  if(r.kind==='draft')discardDraft();
  else void forgetMac().catch(report);
}
async function revokeWithin(action:Promise<boolean>) {
  let timer:ReturnType<typeof timers.setTimeout>|undefined;
  const deadline=new Promise<boolean>(resolve=>{timer=timers.setTimeout(()=>resolve(false),3000);});
  try {return await Promise.race([action.catch(()=>false),deadline]);}
  finally {timers.clearTimeout(timer);}
}
async function forgetMac() {
  if(changingPair || submitting || voiceThread || voiceBusy){render(status,'请先结束当前操作');return;}
  changingPair=true;
  const revoke=socket?.readyState===WebSocket.OPEN && remembered?.device;
  cancelRetry();
  connecting=false;
  lostId=undefined;
  pairing.set('');
  sessionGrant=undefined;
  cancelMicPrompt();macAudioNotice='';
  // Queue local deletion before waiting for a remote receipt or host grant.
  // A late response must never write into a subsequent pairing.
  const local=Promise.all([
    persist(),
    saveChain.then(()=>storage.remove(savedKey)),
    noticeWrites.then(()=>storage.remove('macAudioNotice.v1')),
  ]).then(()=>true,()=>false);
  const remote=revoke ? revokeWithin(request<{ok?:boolean}>({op:'forgetDevice'}).then(x=>x?.ok===true)) : Promise.resolve(false);
  const clearLocal=()=>{
    draft.set('');transcript='';newSource=undefined;draftThread=undefined;draftTurn=undefined;
    unconfirmed=undefined;uncertain=false;blockedHint='';stopReview();syncDraftNod();
    sent.clear();deferred.clear();lastState.clear();skipped.clear();rejectedTurn=undefined;
    hasVoiceCopy=false;
    timers.clearTimeout(deliveryTicket);deliveryTicket=undefined;setDeliveryNotice('');render(sendHeight,0);
  };
  clearLocal();
  macState.set('正在删除本机记录并撤销授权');
  try {
    const revoked=await remote;
    endConnection?.();clearLocal();
    const trust=await revokeWithin(Promise.resolve().then(()=>webSocketTrust.revoke()).then(()=>true));
    const note=((await local)?'本机已忘记':'本机删除失败，请重试')+
      (revoked?' · Mac 已撤销授权':' · Mac 撤销未确认，请在电脑核对')+
      (trust?'':' · 请在雷鸟 AI 核对连接授权');
    macState.set(note);render(status,note);
  } finally {changingPair=false;}
}

let reconnect: ReturnType<typeof timers.setTimeout> | undefined;
let retryNumber = 0;
let lostId: string | undefined;
let remembered: Connection | undefined;
let connectionVersion=0;
let endConnection:(()=>void)|undefined;
let handshakeDue=0;
const handshakeMs=12000;
function resumeConnection(){
  if(socket && handshakeDue && Date.now()>=handshakeDue)endConnection?.();
  if(socket || connecting || changingPair || !remembered || reconnect===undefined)return;
  timers.clearTimeout(reconnect);
  reconnect=undefined;
  retrySaved(remembered,connectionVersion);
}
function retrySaved(saved:Connection,version:number){
  if(socket || connecting || version!==connectionVersion)return;
  void authorizeMac(saved,version).then(()=>{
    if(!socket&&!connecting&&version===connectionVersion)openConnection(saved);
  }).catch(()=>{if(version===connectionVersion){cancelRetry();render(status,'证书授权未完成，请重扫 Mac 配对码');}});
}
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
  render(status,'连接中断 · '+pause/1000+' 秒后重连 Mac');
  reconnect=timers.setTimeout(()=>{
    reconnect=undefined;
    retrySaved(saved,version);
  },pause);
}
function disconnect() {
  macState.set(remembered?.device?'已断开 · 已保存 Mac，点重连恢复':'已断开 · 可扫码配对');
  connecting=false;
  cancelRetry();
  if(!mode.multiHost && !isWindows(lostId))lostId=undefined;
  endConnection?.();
}

const permittedOperations=['deliver','speech','pair','forgetDevice','list','read','receipt','sensorCheck','send','create','steer'];
function request<T>(fields: Record<string, unknown>,backgroundNotice=false): Promise<T> {
  if(!permittedOperations.includes(String(fields.op)))return Promise.reject(new Error('测试版禁止此请求'));
  if(mode.summaryToggle && ['send','steer','create','deliver'].includes(String(fields.op)))
    fields={...fields,summary:summaryOn};
  if(mode.macOutbox && fields.op==='read')fields={...fields,outbox:true};
  const current = socket;
  if (!current || current.readyState !== WebSocket.OPEN) return Promise.reject(new Error('请先在手机上配对电脑'));
  const id = ++nextId;
  // A cold Windows connection needs a fresh authorized list before routing.
  const remote=typeof fields.threadId==='string' && isWindows(fields.threadId);
  const budget=fields.op==='create' ? (remote?105000:95000)
    : fields.op==='send'||fields.op==='steer' ? (remote?55000:45000)
    : remote && ['read','receipt','deliver'].includes(String(fields.op)) ? 32000 : 25000;
  return new Promise<unknown>((resolve, reject) => {
    const timeout = timers.setTimeout(() => {
      if (pending.delete(id)) {
        reject(new Error(['send', 'create','steer','deliver'].includes(String(fields.op)) ? '提交结果未知，请先核对会话历史' : '电脑响应超时，请重新配对'));
        if(!backgroundNotice && current===socket)endConnection?.();
      }
    }, budget);
    pending.set(id, {
      resolve(value) { timers.clearTimeout(timeout); resolve(value); },
      reject(error) { timers.clearTimeout(timeout); reject(error); },
    });
    try { current.send(JSON.stringify({ ...fields, id })); }
    catch (error) { timers.clearTimeout(timeout); pending.delete(id); reject(error); }
  }) as Promise<T>;
}

// Original content is local to the phone. Paging through raw links must
// never disturb the HUD, or change the text used for speech confirmation.
function leaveOriginal(){
  sourceOffset=-1;
  render(originalLabel,'查看原文');
}
function originalPage(delta:number){
  const a=anchors[page];
  if(!a || transcript || voiceThread || picker || head.calibrating)return;
  const raw=Array.from(shown[a.entry].replace(/\u200b/gu,''));
  const count=Math.max(1,Math.ceil(raw.length/84));
  sourceOffset=Math.min(count-1,Math.max(0,sourceOffset+delta));
  render(display,raw.slice(84*sourceOffset,84*(sourceOffset+1)).join('').replace(/\s+/gu,' '));
  render(mobileTextHeight,190);
  render(pageLabel,(sourceOffset+1)+' / '+count);
  render(originalLabel,'返回正文');
}
function toggleOriginal(){
  if(sourceOffset>=0){setPage(0);return;}
  if(!anchors[page] || transcript || voiceThread || picker || head.calibrating){
    render(status,'仅会话正文可查看原文');return;
  }
  sourceOffset=0;originalPage(0);
}
function phonePage(delta:number){
  if(sourceOffset>=0)originalPage(delta);else setPage(delta);
}
function setPage(offset: number) {
  leaveOriginal();

  page = Math.max(0, Math.min(pages.length - 1, page + offset));
  const current=pages[page] || '暂无消息';
  // The Mac pads short summary rows for older clients with a fixed 20-column HUD.
  overviewRows=undefined;
  if(!readingPages[page] && current.startsWith('摘要 · ')){
    const chars=Array.from(current);
    overviewRows=[0,20,40].map(i=>chars.slice(i,i+20).join('').replace(/\u200b/gu,'').trimEnd());
  }
  render(display,overviewRows?overviewRows.filter(Boolean).join('\n'):current);
  const n=Array.from(current).length;
  render(mobileTextHeight,n>96?200:n>66?170:138);
  render(pageLabel,pages.length ? `${page + 1} / ${pages.length}` : '');
  drawGlass();
}

// A prompt comes only from the selected task's authenticated, structured read.
let latestPrompt:ChoicePrompt|undefined;
let picker:QuestionPages|undefined;
// Keep skips local to this app session, even if a refresh briefly omits a
// question or the wearer switches tasks. A new turn can reuse a question ID.
const skipped=new Set<string>();
function questionKey(prompt:ChoicePrompt){
  return JSON.stringify([threads[selection]?.id,prompt.turnId,prompt.id]);
}
function pendingNotice(){
  return latestPrompt && !skipped.has(questionKey(latestPrompt)) ? latestPrompt : undefined;
}
const promptButton=state('查看提问');
let noticeTimer:ReturnType<typeof timers.setTimeout>|undefined;
function timeReadOnly(menu:QuestionPages){
  timers.clearTimeout(noticeTimer);
  const ticket=timers.setTimeout(()=>{
    if(noticeTimer!==ticket || picker!==menu)return;
    closeQuestion(true);
  },8000);
  noticeTimer=ticket;
}
function drawQuestion(){
  if(!picker)return;
  leaveOriginal();
  const frame=picker.frame();
  setHeading(mode.multiHost ? destination()+' · '+frame.title : frame.title,true,frame.restricted);
  render(glassPage,frame.badge);
  render(bodySize,22);
  render(bodyHeight,30);render(thirdHeight,30);
  render(extraHeight,0);
  render(glassLine1,frame.restricted?privacyNote:frame.rows[0]);
  render(glassLine2,frame.restricted?'':frame.rows[1]);
  render(glassLine3,frame.restricted?'':frame.rows[2]);
  render(glassLine4,'');
  render(display,frame.rows.join('\n'));
  render(pageLabel,frame.badge);
  const browse=picker.browsable?'转动翻页':transcript?'草稿已保留':'转动切任务';
  const note=browse+' · 按下跳过 · 8秒收起';
  render(hint,note);
  render(status,transcript?'只读 · 收起后回到草稿':'只读 · 跳过后再按拨轮说话');
}
function closeQuestion(skip=false,rotated=false){
  if(!picker)return;
  timers.clearTimeout(noticeTimer);
  noticeTimer=undefined;
  // A trailing press when the notice goes away must not send a parked draft.
  if(!rotated)ignoreReturnClickUntil=Date.now()+400;
  if(skip){
    skipped.add(questionKey(picker.prompt));
    if(skipped.size>64)skipped.delete([...skipped][0]);
  }
  picker=undefined;
  head.review(false);
  setHeading(threads[selection]?.title || 'Codex iO');
  setPage(0);
  const info=taskCode==='input'?'已跳过 · 再按说话 · 确认后存入待发箱':'已跳过 · 再按说话 · 另发消息';
  feedback(transcript?confirmHint():skip?info:compact?'':defaultHint);
  render(promptButton,latestPrompt?'重看提问':'查看提问');
  armSleep();
}
function clearQuestion(){
  latestPrompt=undefined;
  closeQuestion();
  render(promptButton,'查看提问');
}
function voiceDraftFor(turn:string){
  return !!transcript && draft.get()===transcript && draftThread===threads[selection]?.id &&
    draftTurn===turn && !newSource && !uncertain;
}
function presentQuestion(ask?:ChoicePrompt,manual=false){
  if(!ask || ask.turnId!==latestTurn || taskCode==='approval' || !ask.questions?.length){
    clearQuestion();
    return;
  }
  if(picker && (picker.prompt.id!==ask.id || picker.prompt.turnId!==ask.turnId)){
    closeQuestion();
  }
  latestPrompt=ask;
  if(picker){drawQuestion();return;}
  render(promptButton,'重看提问');
  if(!lensOpacity.get()){
    if(manual)render(status,'请抬头或按下拨轮唤醒后查看提问');
    return;
  }
  if(!manual && !pendingNotice())return;
  const parked=voiceDraftFor(ask.turnId);
  if(parked)stopReview();
  if(voiceThread || voiceBusy || submitting || uncertain || (!parked && (transcript || draft.get().trim())) ||
    newSource || trial || head.calibrating || head.zeroing || learning || motionCheck.busy || !foreground()){
    if(manual)render(status,'请先打开眼镜小程序，处理草稿并结束当前操作');
    return;
  }
  if(deliveryTicket!==undefined){
    timers.clearTimeout(deliveryTicket);deliveryTicket=undefined;setDeliveryNotice('');render(sendHeight,0);
  }
  resetTaskDial();
  picker=new QuestionPages(ask);
  nodTarget=undefined;
  head.review(false);
  timeReadOnly(picker);
  render(promptButton,'跳过提问');
  hideBanner();
  armSleep();
  drawQuestion();
}
async function questionButton(){
  if(picker){closeQuestion(true);return;}
  if(!mode.questionMenu){render(status,'请连接支持显示提问的 Mac 桥接');return;}
  await refreshHistory();
  if(latestPrompt)presentQuestion(latestPrompt,true);
  else render(status,'当前任务没有提问');
}
let ignoreReturnClickUntil=0;
async function browseQuestion(action:number){
  const menu=picker;
  if(!menu || submitting)return;
  if(action===2){closeQuestion(true);return;}
  if(action!==0 && action!==1)return;
  if(menu.browsable){
    menu.move(action===0?-1:1);
    timeReadOnly(menu);
    drawQuestion();
  }else if(!transcript && !draft.get().trim() && !newSource && !uncertain && !voiceThread && !voiceBusy){
    closeQuestion(true,true);
    await wheelSelect(action);
  }
}

function drawGlass() {
  if(picker){drawQuestion();return;}
  const prompt=voiceThread && !compact?pendingNotice():undefined;
  const notice=voiceThread && !compact ? (prompt?'提问 · '+prompt.questions[0].title:incoming):'';
  if(liveLine || notice){
    const chars=Array.from(liveLine).slice(notice?-40:-60);
    if(notice)chars.unshift(...Array.from(lensCopy(notice)+' '.repeat(20)).slice(0,20));
    render(bodySize,22);render(bodyHeight,30);render(thirdHeight,30);render(extraHeight,0);
    render(glassLine1,chars.slice(0,20).join(''));render(glassLine2,chars.slice(20,40).join(''));
    render(glassLine3,chars.slice(40).join(''));render(glassLine4,'');
    render(glassPage,'识别中');
    return;
  }
  const angles = angleText.get();
  const hidden = compact && !transcript;
  const reading=readingPages[page];
  const layout=angles||transcript||hidden?bodyModes[0]:(reading?.layout??bodyMode);
  render(bodySize,layout.size);
  render(bodyHeight,layout.rows===2?45:layout.rows===4?23:30);
  render(thirdHeight,layout.rows===2?0:layout.rows===4?23:30);
  render(extraHeight,layout.rows===4?23:0);
  const chars=Array.from(pages[page] || '暂无消息');
  const restricted=anchors[page] && restrictedEntries[anchors[page].entry];
  const lines=angles?angles.split('\n'):hidden?[]:restricted?
    [transcript?'草稿已遮蔽':'内容已遮蔽','请在手机核对']:overviewRows??reading?.lines;
  const row=(i:number)=>lines?(lines[i]||''):chars.slice(i*layout.columns,(i+1)*layout.columns).join('');
  render(glassLine1,row(0));
  render(glassLine2,row(1));
  render(glassLine3,row(2));
  render(glassLine4,layout.rows===4?row(3):'');
  render(glassPage,angles ? (trial ? '试头控' : head.progress) : hidden ? '' : pages.length ? (page+1)+' / '+pages.length : '');
}

function toggleCompact() {
  compact = !compact;
  compactLabel.set(compact ? '显示正文' : '只看状态');
  drawGlass();
  if (!voiceThread && !transcript && !learning) render(hint,compact ? '' : defaultHint);
}

function showText(entries:string[],anchor?:{entry:number;offset:number}){
  shown=entries;
  restrictedEntries=[];
  readingPages.length=0;
  pages=[];
  anchors=[];
  page=0;
  entries.forEach((text,entry)=>{
    const legacy=text.startsWith('摘要 · ');
    if(transcript || legacy)restrictedEntries[entry]=lensSensitive(text);
    if(transcript || (legacy && !autoFont)){
      const chars=Array.from(text.replace(/\s+/gu,' ').trim());
      for(let offset=0;offset<chars.length;offset+=60){
        if(anchor?.entry===entry && offset<=anchor.offset)page=pages.length;
        anchors.push({entry,offset});
        pages.push(chars.slice(offset,offset+60).join(''));
        readingPages.push(undefined);
      }
      return;
    }
    let input=text;
    if(legacy){
      const chars=Array.from(text);
      input='摘要：'+[0,20,40].map(i=>chars.slice(i===0?5:i,i+20).join('').replace(/\u200b/gu,'').trim()).filter(Boolean).join('，');
    }
    const clean=cleanReading(input);
    if(!restrictedEntries[entry])restrictedEntries[entry]=restrictedReading(input,clean);
    for(const part of fitReading(clean,autoFont?undefined:bodyMode)){
      if(anchor?.entry===entry && part.start<=anchor.offset)page=pages.length;
      anchors.push({entry,offset:part.start});
      pages.push(part.lines.join(''));
      readingPages.push(part);
    }
  });
  setPage(0);
}

async function refreshHistory(background = false) {
  const thread = threads[selection];
  if (!thread || newSource || (background && fetching)) return;
  const version = ++reading;
  fetching = true;
  try {
    const history = await request<History>({op:'read',threadId:thread.id,...(mode.questionMenu?{choices:true}:{})});
    if (version !== reading || threads[selection]?.id !== thread.id) return;
    const recovered = taskCode === 'syncError';
    const previousCode = taskCode;
    const previousHint=busyHint(),oldProblem=deliveryIssue(),wasQueue=reviewQueue();
    const wasBlocked = !queueAvailable || queuePending || sent.has(thread.id);
    taskCode = history.task ?? history.status;
    queueAvailable = history.queueAvailable === true;
    queuePending = history.queuePending === true;
    latestTurn = history.latestTurnId;
    steerReady=history.steerReady!==false;
    if(mode.macOutbox)history.outbox?.forEach(entry=>deliveryState(thread.id,entry));
    // If another operation started after recording began, keep our own
    // transcript, bind to the selected thread and update the confirmation prompt.
    if(macDelivery() && running() && draftTurn===undefined && draftThread===thread.id &&
       !submitting && !uncertain && draft.get().trim()){
      draftTurn=latestTurn||null;
      void saveSpeech();
      if(reviewing)reviewDraft();
    }
    updatePermission();
    if(reviewing && (taskCode==='approval' || taskCode==='input'))holdDraft();
    if(reviewing && deliveryIssue()){
      stopReview();
      feedback(deliveryIssue());
    }
    sentReceipt(thread,history);
    const waiting = sent.get(thread.id);
    const active = ['running', 'inProgress', 'input', 'approval'].includes(taskCode);
    const queueHint = inOutbox(thread.id)?'现在正在排队 · '+destination(thread.id)+' 已接收':queuePending
      ? waiting && Date.now() - waiting.at > 60000 ? '已排队 · 请在电脑打开此会话' : '下一条已排队'
      : waiting ? '待同步 · 请在电脑核对' : '';
    const desktopPrompt=taskCode==='input' && !!history.prompt;
    showTask(desktopPrompt?'待 '+destination(thread.id)+' 处理':!active && (queuePending || waiting) ? (queuePending ? '已排队' : '待同步') : labels[taskCode] ?? labels.unknown, history.timing);
    if (mode.delivery === 'queue' && !picker && !history.prompt && !voiceThread && !transcript && !learning && !submitting && !uncertain && !blockedHint) {
      const normal=compact?'':busyHint() || defaultHint;
      if (queueHint || /已排队|待同步|正在提交|现在正在排队/u.test(hint.get()) ||
          hint.get()===previousHint || hint.get()===defaultHint || previousCode==='syncing') {
        render(hint,queueHint || normal);
        render(status,queueHint || taskPosition());
      }
    }
    if (blockedHint && (taskCode !== previousCode || (wasBlocked && queueAvailable && !waiting && !queuePending))) {
      const prompt = transcript && !uncertain ? confirmHint() : '请在手机确认草稿';
      if (hint.get() === blockedHint) render(hint,prompt);
      if (status.get() === blockedHint) render(status,prompt);
      blockedHint = '';
    }
    if (recovered) {
      if (status.get() === syncError) render(status,taskPosition());
      if (hint.get() === syncError) render(hint,compact ? '' : defaultHint);
      syncError = '';
    }
    const entries = history.messages.slice().reverse().map(message => `${message.role} · ${message.text}`);
    const changed = historyPages.length !== entries.length || entries.some((text, i) => text !== historyPages[i]);
    if(voiceThread && changed && entries.length && !newSource){
      const last=history.messages[history.messages.length-1];
      if(last && (last.role==='Codex' || last.role==='摘要'))incoming='回复 · '+cleanReading(lensCopy(last.text)).replace(/^摘要 · /u,'').replace(/[\s\u200b]+/gu,' ');
    }
    if (changed || !background || recovered) {
      historyPages = entries;
      if (!transcript) {
        const previous = background && page > 0 ? pages[page] : undefined;
        showText(entries);
        if (previous) setPage(pages.indexOf(previous));
      }
    }
    presentQuestion(history.prompt);
    if(voiceThread)drawGlass();
    if(transcript && !picker && !uncertain && !submitting && draft.get()===transcript &&
       (oldProblem!==deliveryIssue() || previousHint!==busyHint() || wasQueue!==reviewQueue()) && !newSource)feedback(confirmHint());
    if(canFollowUp() && !submitting && (taskCode!==previousCode || wasBlocked)){
      stopReview();feedback(followHint);
    }
    observeTurn(thread,history);
  } catch (error) {
    if (version !== reading) return;
    clearQuestion();
    holdDraft();
    taskCode = 'syncError';
    showTask('同步失败');
    if (!voiceThread && !transcript && !learning && !submitting && !uncertain) {
      syncError = error instanceof Error ? error.message : String(error);
      feedback(syncError);
    }
  } finally {
    if (version === reading) {
      fetching = false;
      if(syncDraftNod())feedback(confirmHint());
    }
  }
}

function updateTask() {
  if (uncertain && unconfirmed) void checkReceipt().catch(report);
  void refreshHistory(true).catch(report);
}

function canSwitch(leavingNew = false) {
  if(picker)return false;
  trackDraft();
  if (uncertain) { feedback('结果待核对，请先在电脑确认'); return false; }
  if (newSource && !leavingNew) { feedback('请先完成新建，或左转取消'); return false; }
  if (voiceThread || submitting || draft.get().trim() || learning) {
    feedback(learning ? '请先完成拨轮校准' : voiceThread || submitting ? '请先结束语音或等待提交完成'
      : transcript && !uncertain ? confirmHint() : '请先在手机确认或清空草稿');
    return false;
  }
  return true;
}

async function select(offset: number, fromWheel=false) {
  const previous=lastTaskTurn;
  resetTaskDial();
  if (!threads.length) return;
  if (selection < 0) {
    if (!canSwitch()) return;
    lostId = undefined;
    selection = offset > 0 ? 0 : threads.length - 1;
    await openSelected();
    return;
  }
  if (newSource) {
    if (!canSwitch(true)) return;
    // An empty slot can be left without submitting or cancelling an operation.
    if (offset > 0) selection = 0;
    newSource = undefined;
    await openSelected();
    return;
  }
  if (!canSwitch()) return;
  if (fromWheel && wheelJump>1) {
    // Decide on input, before reading history. Never wait for a second
    // event and never open or fetch intermediate conversations.
    const now=Date.now();
    lastTaskTurn={direction:offset,at:now};
    if(previous && previous.direction===offset && now>=previous.at && now-previous.at<=quickIntervalMs){
      const target=Math.max(0,Math.min(threads.length-1,selection+offset*wheelJump));
      if(target===selection){
        feedback(offset<0?'已到任务 01 · 停稳后左拨新建':'已经是最后一个任务');
        return;
      }
      offset=target-selection;
    }
  }
  if (selection === 0 && offset < 0) {
    resetTaskDial();
    beginNew();
    return;
  }
  if (selection + offset >= threads.length) {
    feedback('已经是最后一个任务');
    return;
  }
  selection += offset;
  await openSelected();
}

async function openSelected() {
  clearQuestion();
  steerReady = queuePending = queueAvailable = false;
  latestTurn = undefined;
  blockedHint = '';
  render(permission,mode.delivery === 'queue' ? '发送至当前任务 · 沿用原会话权限' : mode.delivery === 'direct' ? '旧版直发 · 只读' : '仅浏览 · 请升级电脑桥接');
  setHeading(threads[selection].title);
  setTaskHeader(threads[selection].id);
  render(status,taskPosition());
  render(hint,compact ? '' : defaultHint);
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

let listing:WebSocket|LocalWss|undefined;
let winRetryAt=0;
let winRetryDelay=10000;
function scheduleWinRetry(){
  winRetryDelay=10000;
  winRetryAt=Date.now()+winRetryDelay;
}
function taskListVisible(){
  return foreground() || appContext.isSceneVisible('phone');
}
function showHostAvailability(hasWin:boolean){
  if(mode.multiHost)render(desktopMode,(mode.shared?'桥接已共享':'独立服务')+
    (hasWin?' · Mac + Win · 提问只读':' · Win 暂无任务 · 自动重试中'));
}
function canRecoverWindows(){
  return mode.multiHost && !lostId && !threads.some(t=>isWindows(t.id)) &&
    (!threads.length || !!threads[selection]) && taskListVisible() &&
    !connecting && !changingPair && !submitting && !uncertain && !unconfirmed && !probing &&
    !newSource && !picker && !voiceThread && !voiceBusy && !reviewing &&
    !transcript && !draftThread && !draft.get().trim() && !learning && !trial &&
    !head.calibrating && !head.zeroing && !motionCheck.busy;
}
// An incomplete first list can leave an otherwise healthy Mac task selected.
// Recover only missing Windows rows. Do not reset Mac history, paging or dial state.
async function recoverWindows(){
  const channel=socket;
  if(!channel || channel.readyState!==WebSocket.OPEN || listing===channel ||
     Date.now()<winRetryAt || !canRecoverWindows())return;
  const version=listVersion, selected=threads[selection];
  listing=channel;
  winRetryDelay=Math.min(winRetryDelay*2,60000);
  winRetryAt=Date.now()+winRetryDelay;
  try{
    const rows=await request<Thread[]>({op:'list',multiHost:true,...(mode.winRecovery?{recoverWindows:true}:{})},true);
    if(socket!==channel || version!==listVersion || selected!==threads[selection] ||
       !canRecoverWindows() || !Array.isArray(rows))return;
    const remote=rows.filter(t=>typeof t?.id==='string' && isWindows(t.id));
    if(!remote.length)return;
    const oldPosition=position.get();
    threads=threads.concat(remote).sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0));
    selection=selected?threads.indexOf(selected):0;
    showHostAvailability(true);
    if(!selected){await openSelected();return;}
    render(position,taskPosition());
    if(status.get()===oldPosition)render(status,taskPosition());
    updatePermission();
  }finally{
    if(listing===channel)listing=undefined;
  }
}
async function reloadThreads(){
  const channel=socket;
  if(!channel || listing===channel)return;
  listing=channel;
  try{ await loadThreads(); }
  finally{if(listing===channel)listing=undefined;}
}
async function loadThreads() {
  if (threads[selection] && !canSwitch()) return;
  const version = ++listVersion;
  const result = await request<Thread[]>({ op: 'list', multiHost: true });
  if (version !== listVersion || (threads[selection] && !canSwitch())) return;
  resetTaskDial();
  const hasWin=result.some(t=>isWindows(t.id));
  if (hasWin) mode.multiHost=true;
  if(mode.multiHost && !hasWin)scheduleWinRetry();
  showHostAvailability(hasWin);
  const lockedId = unconfirmed?.threadId ?? newSource ?? draftThread;
  const selectedId = lockedId ?? threads[selection]?.id ?? lostId;
  lostId=undefined;
  ++reading;
  fetching = false;
  // Losing one computer must never silently retarget the next recording.
  if (selectedId && (mode.multiHost || isWindows(selectedId)) && !result.some(t=>t.id===selectedId)) {
    threads=result;
    selection=-1;
    lostId=selectedId;
    taskCode='offline';
    latestTurn=undefined;
    queuePending=queueAvailable=steerReady=false;
    clearQuestion();
    stopReview();
    setTaskHeader(selectedId,false);
    showTask(destination(selectedId)+' 任务未连接');
    setHeading(lockedId?'原任务未连接 · 草稿已保留':'原任务暂不在列表');
    render(permission,'请刷新，恢复后核对原会话');
    historyPages=[];
    showText([]);
    feedback(lockedId?'请刷新原任务 · 清空可退出':threads.length?'等待恢复 · 转动切换任务':'请稍候或在手机刷新');
    return;
  }
  if (lockedId && !result.some(item => item.id === lockedId)) {
    threads = [];
    setTaskHeader(lockedId,false);
    showTask('草稿待处理');
    feedback('原任务不在列表，请刷新或清空草稿');
    showText([]);
    return;
  }
  threads = result;
  for(const id of seenTurns.keys())if(!threads.some(t=>t.id===id))seenTurns.delete(id);
  for(const id of completionEvents)if(!threads.some(t=>t.id===id))completionEvents.delete(id);
  if (!threads.length) {
    setHeading('Codex iO');
    setTaskHeader();
    showTask('空闲');
    feedback(mode.multiHost?'Mac 和 Win 暂无任务 · 自动重试中':'没有找到本地会话');
    showText([]);
    return;
  }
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
  if (socket) { render(status,'当前连接尚未关闭，请先断开'); return; }
  cancelRetry();
  connecting = true;
  const attempt=connectionVersion;
  try {
    let code = pairing.get();
    if (source === 'scan') {
      render(status,'请扫描 Codex 电脑配对码');
      const result = await scanner.scan({ formats: ['qrCode'] }).catch(()=>{
        throw Error('相机未授权或扫码失败，请手动输入电脑配对码');
      });
      if (!result) { render(status,'已取消扫码'); return; }
      code = result.text;
    } else if (source === 'paste') {
      code = (await clipboard.read().catch(()=>{throw Error('剪贴板不可用，请手动输入电脑配对码');})) ?? '';
      if (!code.trim()) throw new Error('剪贴板里没有配对码');
    }
    const { url, certificateSha256, token } = parsePairingCode(code);
    if (attempt!==connectionVersion) return;
    macState.set('扫码识别 · '+url.slice(6,-6));
    render(status,'请在手机上确认配对');
    try { await authorizeMac({url,certificateSha256},attempt,true); }
    catch (error) {
      if(attempt===connectionVersion) {macState.set(grantError(error));render(status,grantError(error));}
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
  render(status,'正在连接电脑…');
  let current: WebSocket | LocalWss;
  const pin=knownMac(link);
  if(!privateEndpoint(url) || (!pin && (sessionGrant?.url!==url || sessionGrant.certificateSha256!==link.certificateSha256))){
    macState.set('请重新授权 Mac 地址或扫码配对');
    return;
  }
  try { current = pin?new LocalWss(pin):new WebSocket(url); }
  catch {sessionGrant=undefined;cancelRetry();macState.set('雷鸟未建立安全连接 · 请重扫或检查宿主版本');return;}
  socket = current;
  handshakeDue=Date.now()+handshakeMs;
  const watchdog=timers.setTimeout(()=>{
    if(current!==socket || !handshakeDue)return;
    endConnection?.();
    if(remembered)macState.set('连接超时 · 自动重试中，请检查私网');
  },handshakeMs);
  current.onopen = () => {
    if (current !== socket || version!==connectionVersion) return;
    void request<Mode & {device?:string}>(link.device ? {op:'pair',device:link.device} :
      {op:'pair',token:link.token,remember:true}).then(result => {
      if (current !== socket || version!==connectionVersion) return;
      timers.clearTimeout(watchdog);
      handshakeDue=0;
      retryNumber=0;
      const {device,...settings}=result??{};
      mode=settings;
      scheduleWinRetry();
      setSummary(summaryOn);
      render(desktopMode,mode.shared?'桥接已共享 · 提问只读':'独立服务 · 提问只读');
      // Both trust paths bind audio and saved drafts to this authenticated socket.
      const trusted=pin || (sessionGrant?.url===url &&
        sessionGrant.certificateSha256===link.certificateSha256 && privateEndpoint(url));
      audioPeer=trusted?current:undefined;
      audioCertificate=trusted?link.certificateSha256:undefined;
      phoneNavigate?.('paired');
      if(device && /^[a-zA-Z0-9_-]{43}$/.test(device)){
        remembered={url,certificateSha256:link.certificateSha256,device};
        link.token=undefined;
        macState.set('Mac 已连接 · 正在保存');
        void persist(remembered).then(()=>{
          if(version===connectionVersion)macState.set('已保存 · '+url.slice(6,-6)+' · 下次自动连接');
        }).catch(()=>{if(version===connectionVersion)macState.set('已连接 · 保存失败，退出后需重扫');});
      } else macState.set('已连接 · '+url.slice(6,-6)+(link.device?' · 自动重连':' · 仅本次有效'));
      showVoiceMode();
      pairing.set('');
      poll = timers.setInterval(()=>{
        if(current!==socket)return;
        if (lostId && !threads[selection] && taskListVisible()) void reloadThreads().catch(report);
        else {
          void recoverWindows().catch(()=>undefined);
          updateTask();
        }
        pollOther();
        showNextBanner();
      }, 5000);
      return loadSpeech(current).then(()=>{if(socket===current)return reloadThreads();});
    }).catch(e=>{
      if(current!==socket || version!==connectionVersion)return;
      if(handshakeDue)endConnection?.();
      report(e);
    });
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
    if(!changingPair && reply.threadId && reply.event){
      const id=reply.threadId;
      if(bannerEnabled && reply.event==='turn/completed' && threads.some(t=>t.id===id))completionEvents.add(id);
      if(id===threads[selection]?.id)updateTask();
      else if(reply.event==='turn/completed' || reply.event==='turn/started')checkOther(id);
    }
  };
  const finish = (event:{code:number;reason?:string}) => {
    if (socket !== current) return;
    timers.clearTimeout(watchdog);
    handshakeDue=0;
    endConnection=undefined;
    clearQuestion();
    socket = undefined;
    audioPeer=undefined;
    audioCertificate=undefined;
    resetBanners();
    if(remembered || (mode.multiHost && !changingPair)) lostId=threads[selection]?.id??lostId;
    timers.clearInterval(poll);
    poll = undefined;
    fetching = false;
    stopVoice();
    learning = undefined;
    trackDraft();
    ++listVersion;
    taskCode = 'offline';
    clearRotation();
    historyPages = [];
    showTask('Mac 未连接');
    const rejected=event.code===1008 && event.reason!=='pairing required';
    const resuming=!!remembered && !rejected;
    render(hint,resuming?'等待重新连接 Mac':'请在手机配对电脑');
    ++reading;
    for (const waiting of pending.values()) waiting.reject(new Error('电脑连接已断开'));
    pending.clear();
    threads = [];
    setTaskHeader();
    render(permission,'请先配对电脑');
    speechInfo.set('');
    mode = {};
    render(desktopMode,'连接后显示桌面共享状态');
    setHeading('Codex iO');
    showText([resuming?'连接中断 · 正在自动重连 Mac':'请在手机上配对电脑']);
    render(status,rejected ? '配对失效，请重新扫码' : '电脑连接已断开');
    if(rejected) {
      if(link.device && version===connectionVersion)void persist().catch(()=>undefined);
      cancelRetry();
      macState.set('配对失效 · 请重新扫码');
    } else if(remembered) {macState.set('重连中 · 如 Mac 已换 IP 请重新扫码');retry();}
  };
  current.onclose=finish;
  endConnection=()=>{
    if(current!==socket)return;
    finish({code:1006});
    try{current.close();}catch{/* Already detached from this channel. */}
  };
  current.onerror = () => {
    if(current!==socket)return;
    endConnection?.();
    if(remembered)macState.set('网络连接失败 · 自动重试中，请检查私网');
  };
}

function showNew() {
  resetTaskDial();
  ++reading;
  fetching = false;
  taskCode = 'new';
  clearQuestion();
  setTaskHeader(newSource);
  showTask('新建任务');
  setHeading('项目 · ' + threads[selection].projectLabel);
  render(title,taskPosition() + ' · 项目 · ' + threads[selection].projectLabel);
  render(permission,'新会话首轮只读 · 不复制历史');
  historyPages = ['待创建 · 按下说话，确认后新建任务'];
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
  if (op.op === 'create' && (!result.thread?.id || result.thread.id === op.threadId ||
      isWindows(result.thread.id)!==isWindows(op.threadId) || !result.turnId)) throw new Error('创建结果未知');
  if (op.op === 'steer' && (result.steered!==true || !op.before || result.turnId!==op.before)) throw new Error('提交结果未知');
  if (op.op === 'send' && result.mac){
    if(result.mac.operationId!==op.operationId ||
       !['queued','waiting','writing','steered','delivered','unknown','expired'].includes(result.mac.state))throw Error('提交结果未知');
  }else if(op.op==='send' && (!result.queued || !result.queuedSubmissionId))throw Error('提交结果未知');
  uncertain = false;
  unconfirmed = undefined;
  void forgetSpeech();
  transcript = '';
  if (draft.get().trim() === op.text) { draft.set(''); draftThread = undefined; draftTurn=undefined; }
  if (op.op === 'create' && result.thread) {
    newSource = undefined;
    ++listVersion;
    const created=result.thread;
    let sameHost=1;
    threads = [created, ...threads.filter(t => t.id !== created.id &&
      (isWindows(t.id)!==isWindows(created.id) || ++sameHost<=24))];
    selection = 0;
    deliveryPopup('发送成功 · 已新建会话');
    await openSelected();
    return;
  }
  if(op.op==='steer'){
    deliveryPopup('发送成功 · 已插话');
    feedback('已插话 · 已送达当前轮');
    showText(historyPages);
    await refreshHistory();
    return;
  }
  if(result.mac){
    showText(historyPages);
    feedback(destination(op.threadId)+' 已接收 · 等待投递');
    deliveryState(op.threadId,result.mac,true);
    await refreshHistory();
    return;
  }
  sent.set(op.threadId, op);
  queuePending = true;
  if (!['running', 'inProgress', 'approval', 'input'].includes(taskCode)) showTask('已排队');
  feedback('下一条已排队');
  deliveryPopup('现在正在排队');
  showText(historyPages);
  await refreshHistory();
}

async function submit() {
  if(removeOpen.get() || changingPair)return;
  stopReview();
  if (trial || submitting || voiceThread || learning || picker) return;
  trackDraft();
  const thread = threads[selection];
  const text = draft.get().trim();
  if (!thread || !text) { render(status,'请选择会话并输入消息'); return; }
  if (draftThread && thread.id !== draftThread) {
    feedback('草稿属于另一个会话，请切回后再发送');
    return;
  }
  if (uncertain) { feedback('先核对历史，清空后再重新输入'); return; }
  blockedHint = '';
  if (!mode.delivery) blockedHint = '仅可浏览，请升级电脑桥接';
  if (mode.delivery === 'direct' && (taskCode === 'running' || taskCode === 'inProgress')) blockedHint = '任务运行中，草稿已保留';
  // A previously running turn may finish during speech. Keep its id pinned.
  // Only a deliberate nod, dial or phone press can create the follow-up, never a timer.
  const follow=canFollowUp();
  const queueInstead=!!fallback();
  const steering=draftTurn!==undefined && !newSource && !follow && !queueInstead;
  if(mode.delivery==='queue' && !follow && !macDelivery())blockedHint=deliveryIssue();
  if (mode.delivery === 'queue' && !macDelivery() && !newSource && !steering && !blockedHint) {
    if (!queueAvailable) blockedHint = '桌面队列不可用，草稿已保留';
    if (queuePending || sent.has(thread.id)) blockedHint = '上一条排队中或待同步，草稿已保留';
  }
  if (newSource && (!mode.createAvailable || newSource !== thread.id || mode.delivery !== 'queue')) blockedHint = '当前项目不能新建，请取消';
  if (!macDelivery() && (taskCode === 'approval' || taskCode === 'input')) blockedHint = `${labels[taskCode]}，请在电脑处理，草稿已保留`;
  if (taskCode === 'syncing' || taskCode === 'syncError') blockedHint = '请等待任务状态同步后再发送';
  if (blockedHint) { feedback(blockedHint); deliveryPopup('未发送 · 草稿已保留'); return; }
  submitting = true;
  try {
    feedback(newSource ? '正在创建…' : steering?'正在插话…':'正在提交…');
    if (newSource) showTask('创建中');
    try {
      if (mode.delivery === 'queue') {
        const channel=socket, original=latestTurn;
        let kind:Operation['op']=newSource?'create':steering?'steer':'send';
        let busyQueue=queueInstead;
        const intact=()=>channel===socket && !!channel && channel.readyState===WebSocket.OPEN &&
          threads[selection]?.id===thread.id && draft.get().trim()===text && !uncertain;
        if(macDelivery()){
          const op:Operation={op:'send',operationId:crypto.randomUUID(),threadId:thread.id,text,before:original,at:Date.now()};
          const steerTurn=running() && !!draftTurn && draftTurn===original ? draftTurn:undefined;
          await saveSpeech(op);
          if(!intact()||picker||!macDelivery()){
            void saveSpeech();feedback('未发送 · 草稿已保留');return;
          }
          unconfirmed=op;
          const result=await request<Result>({op:'deliver',threadId:thread.id,text,confirmed:true,
            operationId:op.operationId,expectedTurnId:steerTurn});
          if(!result?.mac)throw Error('提交结果未知');
          await acknowledge(op,result);
          return;
        }
        for(;;){
          if(busyQueue){
            // Re-read immediately before using the ordinary queue. Never write
            // to a different turn or convert an unknown steer into a queue add.
            feedback('正在检查队列…');
            await refreshHistory();
            if(intact() && original===latestTurn && draftTurn===original && running() && !unavailable() && !pendingNotice() && !picker){
              // The writer became reachable while we were reviewing the draft.
              busyQueue=false;kind='steer';
            }else if(!intact() || original!==latestTurn || draftTurn!==original || !running() ||
               !queueAvailable || queuePending || sent.has(thread.id) || pendingNotice() || picker){
              feedback(canFollowUp()?followHint:'暂不能排队 · 草稿已保留');
              deliveryPopup('未排队 · 草稿已保留');return;
            }
          }
          const op:Operation={op:kind,operationId:crypto.randomUUID(),threadId:thread.id,text,
            before:kind==='steer'?draftTurn:original,at:Date.now()};
          await saveSpeech(op);
          if(!intact() || (busyQueue && (original!==latestTurn || !running() || pendingNotice() || picker ||
             !queueAvailable || queuePending || sent.has(thread.id)))){
            void saveSpeech();feedback('状态已变化 · 草稿已保留');deliveryPopup('未发送 · 草稿已保留');return;
          }
          unconfirmed=op;
          try{
            const result=await request<Result>({
              op:kind,operationId:op.operationId,threadId:thread.id,text,
              ...(kind==='steer'?{delivery:'steer',expectedTurnId:op.before}:{delivery:'queue',requireIdle:!busyQueue}),
              ...(follow?{expectedTurnId:op.before}:{}),
            });
            await acknowledge(op,result);return;
          }catch(error){
            if(kind==='steer' && error instanceof Error && error.message==='当前 Mac 无法向此任务插话，未排队，草稿已保留' &&
               intact() && !!original && latestTurn===original && draftTurn===original){
              unconfirmed=undefined;
              rejectedTurn={thread:thread.id,turn:original};
              void saveSpeech();kind='send';busyQueue=true;continue;
            }
            throw error;
          }
        }
      }
      await request({ op: 'send', threadId: thread.id, text });
    } catch (error) {
      if (mode.delivery==='queue' && !unconfirmed){
        feedback('未发送 · 草稿已保留');deliveryPopup('未发送 · 草稿已保留');return;
      }
      if (!socket || (error instanceof Error && /结果未知|超时|连接已断开/u.test(error.message))) {
        uncertain = true;
        transcript = '';
        if (threads[selection]?.id === thread.id) showText(historyPages);
        feedback('提交结果未知，请先核对会话历史');
        deliveryPopup('结果待核对 · 请勿重发');
        return;
      }
      unconfirmed = undefined;
      void saveSpeech();
      deliveryPopup('发送失败 · 草稿已保留');
      if (newSource) showTask('新会话');
      throw error;
    }
    transcript = '';
    if (draft.get().trim() === text) { draft.set(''); draftThread = undefined; draftTurn=undefined; }
    if (threads[selection]?.id === thread.id) {
      taskCode = 'running';
      showTask('运行中');
      deliveryPopup('发送成功');
      render(status,'消息已发送');
      render(hint,compact ? '' : defaultHint);
      showText(historyPages);
      await refreshHistory();
    }
  } finally { submitting = false; recordButton(); armSleep(); syncDraftNod(); }
}

let foregroundLens=false;
function foreground(){
  return lensMounted && foregroundLens && appContext.isSceneVisible('glasses');
}

function recordButton(){
  render(recordLabel,voiceThread?'结束':micPrompt?'确认录音':'说话');
}
function cancelRecording(){stopVoice();feedback('已取消录音');}
const limits=[5,10,15,20];
const limitColors=limits.map(n=>state(n===15?0x087661:0x203438));
let recordSeconds=20;
let quietSeconds=15;
const quietKey='continuousSilenceSeconds.v1';
const timeHeading=state('静音多久后停止');
const limitKey='singleRecordingLimit.v1';
let audioPeer:WebSocket|LocalWss|undefined;
let audioCertificate:string|undefined;
let useMac=true,engineLoaded=false;
const macColor=state(0x087661), hostColor=state(0x203438);
const limitNote=state('连续静音 15 秒后停止 · 说话时不计总时长');
const messagePlaceholder=state('输入消息，或用眼镜录音给 Mac 转写');
const liveInfo=state('眼镜收音，经私网传给已配对的 Mac 本地识别。');
function renderLimit(){
  const n=useMac?quietSeconds:recordSeconds;
  limitColors.forEach((c,i)=>render(c,limits[i]===n?0x087661:0x203438));
  render(timeHeading,useMac?'静音多久后停止':'单句最长录音时间');
  const note=useMac?'连续静音 '+n+' 秒才停 · 说话时不计总时长':'最长 '+n+' 秒 · 雷鸟单句可能提前结束';
  render(limitNote,(voiceThread?'下次生效 · ':'')+note);
}
function showVoiceMode(){
  render(messagePlaceholder,useMac?'输入消息，或用眼镜录音给 Mac 转写':'输入消息，或用雷鸟语音（可能联网）');
  render(macColor,useMac?0x087661:0x203438);
  render(hostColor,useMac?0x203438:0x087661);
  const note=useMac?'眼镜收音 · 音频经私网传给已配对的 Mac 本地转写，预览可能修订。':'雷鸟识别可能联网 · 仅向 Mac 发送文字，停顿可能提前结束。';
  render(liveInfo,note);
  render(speechInfo,note);
  renderLimit();
}
function chooseEngine(mac:boolean){
  settingWrites=settingWrites.then(async()=>{
    await loadVoiceSettings();
    if(voiceThread || submitting || transcript || draft.get().trim()){
      render(liveInfo,'请先结束录音并处理草稿');return;
    }
    cancelMicPrompt();useMac=mac;
    showVoiceMode();
    await storage.set('voiceEngine.v1',mac?'mac':'rayneo');
  }).catch(()=>render(liveInfo,'转写方式仅本次有效'));
}
async function inspectVoice(){
  const note=useMac?await checkGlassesMic():await checkSpeech();
  render(liveInfo,note);
  render(speechInfo,note);
}
const summaryKey='onePageSummary.v1';
let summaryOn=true;
const summaryLabel=state('单轮摘要 · 开');
const summaryColor=state(0x087661);
const summaryHelp=state('仅手机和眼镜发的消息附加一句简短的摘要要求。');
function setSummary(on:boolean){
  summaryOn=on;
  render(summaryLabel,on?'单轮摘要 · 开':'单轮摘要 · 关');
  render(summaryColor,on?0x087661:0x203438);
  render(summaryHelp,socket && socket.readyState===WebSocket.OPEN && !mode.summaryToggle?
    '当前桥接不支持摘要开关，请更新 Mac 桥接。':
    on?'仅手机和眼镜发的消息附加一句简短的摘要要求。':'不附加摘要要求，按原文发送。');
}
function toggleSummary(){
  settingWrites=settingWrites.then(async()=>{
    await loadVoiceSettings();
    if(submitting){render(summaryHelp,'提交中，请稍后修改。');return;}
    setSummary(!summaryOn);
    await storage.set(summaryKey,summaryOn);
  }).catch(()=>render(summaryHelp,'摘要设置仅本次生效，保存失败。'));
}
let loadedSettings:Promise<void>|undefined;
function loadVoiceSettings(){
  return loadedSettings??=Promise.all([
    storage.get<number|{jump:number}>(wheelStepKey).then(saved=>{
      if(typeof saved==='number' && stepOptions.includes(saved))applyWheelSteps(saved);
      else if(saved && typeof saved==='object' && jumpOptions.includes(saved.jump))applyWheelSteps(1,saved.jump);
    }).catch(()=>{applyWheelSteps(1);render(stepNote,'读取失败 · 本次逐个切换');}),
    storage.get<boolean>(summaryKey).then(on=>setSummary(on!==false))
      .catch(()=>{setSummary(false);render(summaryHelp,'设置读取失败，本次不附加摘要要求。');}),
    storage.get<string>('macAudioNotice.v1').then(v=>{if(!changingPair && typeof v==='string')macAudioNotice=v;}).catch(()=>undefined),
    storage.get<boolean>('rayAudioNotice.v1').then(v=>{rayAudioNotice=v===true;}).catch(()=>undefined),
    storage.get<string>('voiceEngine.v1').then(engine=>{
      useMac=engine!=='rayneo';
      showVoiceMode();
    }).catch(()=>{render(liveInfo,'读取失败 · 本次使用 Mac 本地转写');}),
    storage.get<number>(quietKey).then(n=>{
      if(typeof n==='number' && limits.includes(n))quietSeconds=n;
      renderLimit();
    }).catch(()=>render(limitNote,'读取失败 · 默认静音 15 秒后停止')),
    storage.get<number>(limitKey).then(n=>{
      if(typeof n==='number' && limits.includes(n))recordSeconds=n;
      renderLimit();
    }).catch(()=>render(limitNote,'读取失败 · 暂用 20 秒')),
    storage.get<boolean>('completionBanner.v1').then(on=>{
      if(typeof on==='boolean')setBannerEnabled(on);
    }).catch(()=>undefined),
  ]).then(()=>{engineLoaded=true;});
}
let settingWrites=Promise.resolve();
function chooseLimit(n:number){
  settingWrites=settingWrites.then(async()=>{
    await loadVoiceSettings();
    if(useMac)quietSeconds=n;else recordSeconds=n;
    renderLimit();
    await storage.set(useMac?quietKey:limitKey,n);
  }).catch(()=>render(limitNote,'录音时长未保存 · 本次有效'));
}
let mic:GlassesMic|undefined;
let finishLocal:(()=>void)|undefined;
let hardStop:ReturnType<typeof timers.setTimeout>|undefined;
let captureClock:ReturnType<typeof timers.setInterval>|undefined;
let previewTimer:ReturnType<typeof timers.setTimeout>|undefined;
let pendingLine='',liveLine='',incoming='';
let privatePreview=false;
const temporaryLine=state(''),temporaryHeight=state(0);
function previewLine(text:string){
  liveLine=privatePreview && text?privacyNote:text;
  render(temporaryLine,text?'识别中 · '+Array.from(text).slice(-50).join(''):'');
  render(temporaryHeight,text?76:0);
  drawGlass();
}
function endClock(){
  if(silenceNod){silenceNod=false;head.review(false);}
  timers.clearTimeout(hardStop);
  hardStop=undefined;
  timers.clearInterval(captureClock);
  captureClock=undefined;
  timers.clearTimeout(previewTimer);
  previewTimer=undefined;
  pendingLine='';
}
function releaseVoice(){
  endClock();
  mic=undefined;
  finishLocal=undefined;
  voiceThread=undefined;
  voiceBusy=false;
  incoming='';
  privatePreview=false;
  previewLine('');
  recordButton();
  renderLimit();
  armSleep();
}
function stopVoice(){
  cancelMicPrompt();
  stopReview();
  mic?.cancel();
  cancelSpeech();
  releaseVoice();
}

function discardDraft() {
  if (submitting || learning || picker) return;
  stopVoice();
  void forgetSpeech();
  draft.set('');
  draftThread = undefined;
  draftTurn=undefined;
  transcript = '';
  recordButton();
  uncertain = false;
  unconfirmed = undefined;
  blockedHint = '';
  if (newSource) {
    newSource = undefined;
    if (threads[selection]) { void openSelected().catch(report); return; }
  }
  showText(historyPages);
  render(status,'已清空草稿');
  render(hint,compact ? '' : defaultHint);
  if (!threads.length && socket?.readyState === WebSocket.OPEN) void reloadThreads().catch(report);
}

let macAudioNotice='',rayAudioNotice=false;
let noticeWrites=Promise.resolve();
type MicPrompt={mac:boolean;channel:typeof socket;thread:string;at:number;note:string};
let micPrompt:MicPrompt|undefined;
let micPromptTimer:ReturnType<typeof timers.setTimeout>|undefined;
function cancelMicPrompt(){
  if(!micPrompt)return;
  timers.clearTimeout(micPromptTimer);micPromptTimer=undefined;micPrompt=undefined;
  recordButton();
}
function audioNotice(thread:string,pressed:boolean){
  if(useMac?audioCertificate && macAudioNotice===audioCertificate:rayAudioNotice)return true;
  const p=micPrompt,now=Date.now();
  if(p && p.channel===socket && p.thread===thread && p.mac===useMac && now>=p.at && now-p.at<15000 && hint.get()===p.note){
    if(!pressed || now-p.at<350)return false;
    cancelMicPrompt();
    if(useMac){
      const cert=audioCertificate;
      if(!cert)return false;
      macAudioNotice=cert;
      noticeWrites=noticeWrites.then(()=>storage.set('macAudioNotice.v1',cert)).catch(()=>undefined);
    }else{
      rayAudioNotice=true;
      void storage.set('rayAudioNotice.v1',true).catch(()=>undefined);
    }
    return true;
  }
  cancelMicPrompt();
  const note=useMac?'眼镜音频传至 Mac · 再按录音 · 左转取消':'雷鸟转写可能联网 · 再按录音 · 左转取消';
  const prompt={mac:useMac,channel:socket,thread,at:now,note};
  micPrompt=prompt;
  render(recordLabel,'确认录音');feedback(note);
  micPromptTimer=timers.setTimeout(()=>{
    if(micPrompt!==prompt)return;
    cancelMicPrompt();if(hint.get()===note)feedback('未录音 · 按下说话');
  },15000);
  return false;
}
async function voice(pressed=true){
  if(removeOpen.get() || changingPair)return;
  resetTaskDial();
  if(!lensOpacity.get()){render(status,'请先抬头或按下拨轮唤醒');return;}
  if(voiceThread){if(!voiceBusy){if(mic)finishLocal?.();else finishSpeech();}return;}
  if(!engineLoaded)throw Error('正在读取录音设置，请稍候');
  if(picker || trial || voiceBusy || submitting || learning || head.calibrating || motionCheck.busy)return;
  const thread=threads[selection],channel=socket;
  if(useMac && (!channel || channel!==audioPeer))throw Error('请先连接原配对 Mac · 未录音');
  if(useMac && !mode.desktopSpeech)throw Error('Mac 本地转写不可用 · 未录音');
  if(uncertain)throw new Error('请先在电脑核对上次提交');
  if(!thread || !channel || channel.readyState!==WebSocket.OPEN || poll===undefined)throw new Error('请先配对电脑并选择会话');
  if(!foreground())throw new Error('请先在眼镜上打开小程序');
  if(draft.get().trim() || transcript)throw new Error('请先发送或清空当前草稿');
  if(!audioNotice(thread.id,pressed))return;
  stopReview();
  if(sourceOffset>=0)setPage(0);
  head.cancelZero();
  voiceThread=thread.id;
  voiceBusy=true;
  const turn=captureTurn();
  phoneNavigate?.('recording');
  feedback('正在打开眼镜麦克风…');
  const allowed=()=>foreground() && !!lensOpacity.get() && socket===channel &&
    channel.readyState===WebSocket.OPEN && thread.id===threads[selection]?.id && voiceThread===thread.id;
  const partial=(text:string)=>{
      if(!allowed() || voiceBusy || draft.get().trim())return;
      // A later partial can drop a sensitive prefix. Latch even a coalesced
      // revision, and cap presentation memory independently of the final ASR.
      privatePreview=privatePreview || text.length>1600 || lensSensitive(text,true);
      pendingLine=Array.from(text).slice(-120).join('');
      if(previewTimer!==undefined)return;
      // Coalesce revisions before updating the two screens. A partial
      // never enters the editable draft, storage, review or transport.
      const timer=timers.setTimeout(()=>{
        if(previewTimer!==timer)return;
        previewTimer=undefined;
        if(!allowed() || voiceBusy || draft.get().trim())return;
        previewLine(pendingLine);
        if(liveLine)render(liveInfo,useMac?'Mac · 正在显示临时识别结果':'雷鸟 · 本次已收到实时文字');
      },100);
      previewTimer=timer;
    };
  const done=(text:string)=>{
      const safe=allowed();
      releaseVoice();
      if(!safe)return;
      if(draft.get().trim()){feedback('已保留手机编辑内容');return;}
      if(!/[\p{L}\p{N}]/u.test(text)){feedback(explanation.silent);return;}
      if(text.length>1500){feedback('超过 1500 字，请分段说');return;}
      draftThread=thread.id;
      draftTurn=macDelivery() && turn===undefined?captureTurn():turn;
      transcript=text;
      draft.set(text);
      void saveSpeech();
      preview();
      const prompt=pendingNotice();
      if(prompt && voiceDraftFor(prompt.turnId)){
        presentQuestion(prompt);
        if(!picker)feedback(confirmHint());
        return;
      }
      reviewDraft();
    };
  if(useMac){
    const silence=quietSeconds*1000;
    const fail=(message:string)=>{
      if(mic!==session)return;
      stopVoice();
      feedback(message);
      render(speechInfo,message);
    };
    const session:GlassesMic=new GlassesMic(fields=>{
      // Never deliver audio to a replacement socket or another paired host.
      if(channel!==socket || audioPeer!==channel || (fields.action!=='cancel' &&
         (mic!==session || !allowed())))return Promise.reject(Error('原连接已失效'));
      return request(fields);
    },fail,line=>{if(mic===session)partial(line);});
    mic=session;
    const finish=async()=>{
      if(mic!==session || voiceBusy)return;
      if(!allowed()){stopVoice();return;}
      if(!session.heard){fail('没有听到说话，已停止');return;}
      voiceBusy=true;
      endClock();
      feedback('Mac 本地转写中 · 左转取消');
      try{
        const result=await session.finish();
        if(mic===session)done(result);
      }catch(error){fail(error instanceof Error && error.message.includes('1500')?'语音稿超过 1500 字，未发送':'录音未完成，请重试');}
    };
    finishLocal=()=>{void finish();};
    hardStop=timers.setTimeout(()=>fail('眼镜麦克风启动超时'),12000);
    try{
      await session.start();
      if(mic!==session)return;
      if(!allowed()){stopVoice();return;}
      timers.clearTimeout(hardStop);
      voiceBusy=false;
      recordButton();
      const start=Date.now();
      const tick=()=>{
        if(mic!==session || voiceBusy)return;
        if(!allowed()){stopVoice();return;}
        const elapsed=Math.max(0,Date.now()-start);
        const quiet=session.heard?session.quietMs:elapsed;
        if(quiet>=silence){void finish();return;}
        const arm=session.heard && quiet>=350 && canNod();
        if(arm!==silenceNod){silenceNod=arm;head.review(arm);}
        const left=Math.ceil((silence-quiet)/1000);
        if(!session.heard)feedback('请说话 · 等待 '+left+' 秒 · 左转取消');
        else if(quiet>=350)feedback('静音 '+left+' 秒后停 · '+(arm?'点头/按下结束':'可继续说')+' · 左转取消');
        else feedback('眼镜录音中'+(running() && unavailable()?(queueAvailable && !queuePending && !sent.has(thread.id)?' · 将排队':' · 先存草稿'):'')+' · 按下结束 · 左转取消');
      };
      captureClock=timers.setInterval(tick,100);
      tick();
    }catch(error){fail(error instanceof Error?error.message:'眼镜录音不可用');}
    return;
  }
  startSpeech(recordSeconds*1000,{
    allowed,
    ready:(limit,streaming)=>{
      voiceBusy=false;
      recordButton();
      render(liveInfo,capabilityText(streaming));
      const until=Date.now()+limit;
      const tick=()=>{
        const left=Math.max(0,Math.ceil((until-Date.now())/1000));
        feedback('请说话 · 录音中 '+left+' 秒后停止 · 按下结束 · 左转取消');
      };
      const timer=timers.setInterval(()=>{if(timer===captureClock)tick();},250);
      captureClock=timer;
      tick();
    },
    partial,
    finishing:()=>{endClock();voiceBusy=true;feedback('正在识别 · 左转取消');},
    failed:reason=>{
      releaseVoice();
      feedback(explanation[reason]);
      render(speechInfo,explanation[reason]);
    },
    done,
  });
}

function calibrate() {
  clearRotation();
  if (learning) { learning = undefined; lensFeedback('已取消校准'); return; }
  if (!threads.length) { lensFeedback('请先配对电脑'); return; }
  if (!canSwitch()) return;
  learning = [];
  lensFeedback('校准 1/3 · 向左转一格');
}

async function wheel(event: KeyEvent) {
  if(removeOpen.get()||changingPair)return;
  const key = (event.key || '').toLowerCase();
  const id = `${event.code}/${key}`;
  // Keep unknown vendor keys calibrated. Standard directions and presses
  // must mean the same thing in a task, in a draft and in the question UI.
  let action = wheelKeys.indexOf(id);
  const name=key.replace(/[ _-]/g,'');
  if(['ok','enter','confirm','select','center','dpadcenter','numpadenter'].includes(name))action=2;
  else if(['arrowleft','left','dpadleft'].includes(name))action=0;
  else if(['arrowright','right','dpadright'].includes(name))action=1;
  if(micPrompt && action!==2){
    cancelMicPrompt();feedback('已取消 · 未录音');return;
  }
  observeWheel(action);
  if(!lensOpacity.get() || motionCheck.busy || trial || learning || head.calibrating ||
     submitting || voiceThread || voiceBusy || transcript || picker?.browsable)resetTaskDial();
  // Recognize keys before waking. A sleeping press is consumed in full.
  if(!lensOpacity.get()){
    if(action===2){
      ignoreReturnClickUntil=Date.now()+350;
      interact();
      if(!transcript && !draft.get().trim() && !uncertain && !newSource && !picker)
        feedback('已唤醒 · 再按说话 · 转动切任务');
    }
    return;
  }
  interact();
  if(motionCheck.busy){feedback('传感器检测中');return;}
  if (head.zeroing) head.cancelZero();
  if (trial) {feedback('试头控 · 请在手机点结束试用');return;}
  if (learning) {
    if (learning.includes(id)) return;
    learning.push(id);
    if (learning.length === 1) lensFeedback('校准 2/3 · 向右转一格');
    else if (learning.length === 2) lensFeedback('校准 3/3 · 按下拨轮');
    else {
      wheelKeys = learning;
      learning = undefined;
      lensFeedback('已校准 · 转动切换任务 · 按下说话');
      await storage.set('wheel', wheelKeys);
    }
    return;
  }
  if (head.calibrating) {
    if(action===0)head.cancel();
    else if(action===2 && (head.turning || head.adjusting))head.retryStep();
    else if(action===1 && (head.turning || head.adjusting))head.skipStep();
    return;
  }
  if(action===2 && Date.now()<Math.max(ignoreReturnClickUntil,nodGuardUntil))return;
  if(picker){
    if(action<0){render(hint,'按键未识别 · 请在手机校准拨轮');return;}
    await browseQuestion(action);return;
  }
  if (action < 0) { feedback('按键未识别，请在手机点校准拨轮'); return; }
  if (!threads[selection]) {
    if (selection < 0 && lostId) {
      if(action===0 && ((newSource && !draft.get().trim()) || (transcript && draft.get()===transcript))) discardDraft();
      else if(action!==2 && threads.length) await wheelSelect(action);
      else feedback(destination(lostId)+' 任务未连接 · 请刷新');
    } else feedback(draftThread ? '原任务未连接，请在手机查看' : '请先配对电脑并选择会话');
    return;
  }
  if (submitting) return;
  if(voiceThread){
    if(action===0)cancelRecording();
    else if(action===2)await voice();
    return;
  }
  if (transcript) {
    if (draft.get().trim() !== transcript) { feedback('草稿已修改，请在手机确认或清空'); return; }
    if (action === 0) discardDraft();
    else if (action === 1) setPage(page===pages.length-1?-page:1);
    else await confirmLensDraft();
    return;
  }
  if (action === 2) await voice();
  else await wheelSelect(action);
}

function button(label: string | State<string>, width: number | State<number>, action: () => void | Promise<void>, primary = false): UI {
  return Button({ label }).style({
    width, height: 46, fontSize: 15, borderRadius: 12,
    backgroundColor: primary ? 0x087661 : label === '忘记配对' ? 0x49292f : 0x203438,
    textColor: label === '忘记配对' ? 0xffc8c4 : 0xf3fffc,
  }).onClick(() => {
    if(picker && label!==promptButton && label!=='断开'){
      render(status,'提问只读 · 请按拨轮或点「跳过提问」');return;
    }
    if (motionCheck.busy) {lensStatus('正在检测眼镜传感器');return;}
    if (trial && label !== trialLabel && label !== tiltLabel && label !== nodLabel) {lensStatus('试头控中 · 请先点结束试用');return;}
    if (head.calibrating && label!==learnLabel && label!==controlLabel && label!==trialLabel) {
      lensStatus('请先完成或取消校准');return;
    }
    if (head.zeroing && (label===trialLabel || label==='校准拨轮')) {
      lensStatus('请先完成或取消归零');return;
    }
    if ((label===learnLabel || label===zeroLabel) && (reviewing || draft.get() || voiceThread || voiceBusy)) {
      lensStatus('请先结束当前操作');return;
    }
    if (label !== sleepLabel && lensOpacity.get()) interact();
    if (reviewing && label!==originalLabel && label!==nodLabel && label !== '发送' && label !== '前页' && label !== '后页') holdDraft();
    void Promise.resolve().then(action).catch(report);
  });
}

const lensGreen=0x44ff66;
function line(str: string | State<string>, width: number | State<number>, height: number | State<number>, fontSize: number | State<number>, maxLines: number): UI {
  return Text({ str, maxLines }).style({
    width, height, fontSize, textColor:lensGreen, backgroundColor: Color.argb(0),
  });
}

export class GlassesScene extends UIScene {
  protected override onInputEvent(event: InputEvent): void {
    if (typeof IMUEvent !== 'undefined' && event instanceof IMUEvent) {if(motionCheck.busy)motionCheck.input(event);else head.input(event);return;}
    if (!(event instanceof KeyEvent) || event.repeat || !foreground()) return;
    void wheel(event).catch(report);
  }

  protected override buildContent(): UI {
    lensMounted = true;
    foregroundLens=appContext.isSceneVisible('glasses');
    void restoreMac();
    void loadVoiceSettings();
    void loadIdleTime();
    void loadBodySize();
    void loadGestures();
    if (appContext.isSceneVisible('glasses')) void resumeHead();
    const offVisibility = appContext.onSceneVisibilityChanged(event => {
      if(event.visible)resumeConnection();
      if (event.target === 'glasses' && event.visible) {
        foregroundLens=true;
        if(!head.calibrating && !head.enabled)void resumeHead();
      }
      if (event.target === 'glasses' && !event.visible) {
        foregroundLens=false;cancelMicPrompt();
        clearRotation();
        syncDraftNod();
        hideBanner();
        clearQuestion();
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
    return Stack({gravity:'topCenter'},[
      Column({}, [
      Row({}, [
        line(lensTaskLabel, 298, 44, 32, 1),
        line(position, 146, 44, 22, 1),
        Text({str:taskHost,maxLines:1,gravity:'centerEnd'}).style({
          width:64,height:44,fontSize:26,textColor:lensGreen,backgroundColor:clear,
        }),
      ]).style({ opacity:headerOpacity, width: 508, backgroundColor: clear }),
      Space(4),
      Row({}, [
        line(lensTitle, 395, 30, 22, 1),
        line(glassPage, 113, 30, 18, 1),
      ]).style({ width: 508, backgroundColor: clear }),
      Space(4),
      line(glassLine1, 508, bodyHeight, bodySize, 1),
      line(glassLine2, 508, bodyHeight, bodySize, 1),
      line(glassLine3, 508, thirdHeight, bodySize, 1),
      line(glassLine4, 508, extraHeight, bodySize, 1),
      Space(4),
      line(hint, 508, 26, 18, 1),
    ]).style({ opacity: lensOpacity, width: 540, height: 220, padding: { left: 16, right: 16, top: 8, bottom: 8 }, backgroundColor: clear }).onDispose(() => {
      offVisibility();
      clearRotation();
      timers.clearTimeout(deliveryTicket);deliveryTicket=undefined;
      render(sendHeight,0);setDeliveryNotice('');
      clearQuestion();
      resetBanners();
      lensMounted = false;
      foregroundLens=false;
      motionCheck.cancel();
      head.stop();
      stopVoice();
      armSleep();
      learning = undefined;
    }),
    Text({str:bannerText,maxLines:1,gravity:'centerStart'}).style({
      width:508,height:52,fontSize:24,textColor:lensGreen,backgroundColor:clear,
    }),
    Text({str:lensSendNotice,maxLines:1,gravity:'center'}).style({
      opacity:lensOpacity,width:504,height:sendHeight,fontSize:22,textColor:lensGreen,backgroundColor:clear,
    }),
    ]).style({width:540,height:220,backgroundColor:clear});
  }
}

const surface=0x0b1417;
const panel=0x152529;
const mint=0x83ebcb;
const dim=0xaec6c5;
const ink=0xf1faf8;
const tabSelected=0x126552;
const tabIdle=0x152529;
const angleHelp='数值越小越灵敏，点角度恢复自动值';

export class MobileScene extends UIScene {
  private readonly width = state(336);
  private readonly half = state(164);
  private readonly third = state(106);
  private readonly fourth = state(78);
  private readonly body = state(312);
  private readonly angleWidth = state(132);
  private readonly angleName = state(98);
  private readonly viewport = state(568);
  private readonly pairingField = textFieldController();
  private readonly messageField = textFieldController();
  private readonly chatScroll = scrollController();
  private readonly linkScroll = scrollController();
  private readonly lensScroll = scrollController();
  private readonly tabs = tabController({initialIndex:poll!==undefined?1:0});
  private readonly colors=[state(tabIdle),state(tabIdle),state(tabIdle)];
  private readonly angleNote=state(angleHelp);

  private lastW=-1;
  private lastH=-1;
  protected override onResize(size: Size): void {
    if(this.lastW===size.width && this.lastH===size.height)return;
    this.lastW=size.width;
    this.lastH=size.height;
    super.onResize(size);
    const w=Math.max(220,Math.floor(size.width)-24);
    this.width.set(w);
    render(phoneTaskWidth,w-58);
    fitPhoneTask();
    this.half.set(Math.floor((w-8)/2));
    this.third.set(Math.floor((w-16)/3));
    this.fourth.set(Math.floor((w-24)/4));
    this.body.set(w-24);
    const name=Math.max(62,Math.min(122,Math.floor(w*0.31)));
    this.angleName.set(name);
    this.angleWidth.set(w-name-110);
    this.viewport.set(Math.max(64,Math.floor(size.height)-62));
  }

  private highlight(active:number) {
    this.colors.forEach((color,i)=>color.set(i===active?tabSelected:tabIdle));
  }
  private navigate(index:number) {
    if(this.tabs.current()===index)return;
    closeRemoval();
    if(index!==1) {
      if(voiceBusy||voiceThread)render(status,'眼镜录音中 · 在会话页结束或按拨轮');
      holdDraft();
    }
    this.tabs.select(index);
    this.highlight(index);
  }
  private tab(label:string,index:number):UI {
    return Button({label}).style({
      width:this.third,height:44,fontSize:16,borderRadius:12,
      backgroundColor:this.colors[index],textColor:ink,
    }).onClick(()=>this.navigate(index));
  }
  private caption(str:string|State<string>,height=38,lines=2):UI {
    return Text({str,gravity:'centerStart',maxLines:lines}).style({
      width:this.width,height,fontSize:14,textColor:dim,
    });
  }
  private heading(str:string):UI {
    return Text({str,maxLines:1,gravity:'centerStart'}).style({
      width:this.width,height:36,fontSize:19,textColor:mint,
    });
  }
  private async edit(field: TextFieldController) {
    holdDraft();
    if(lensOpacity.get())interact();
    await field.focus();
    if (await field.showKeyboard() === 'unavailable') {
      render(status,'键盘不可用，可用扫码配对或语音输入');
    }
  }

  private input(field: TextFieldController): UI {
    const isCode = field === this.pairingField;
    return TextField({
      controller: field, bind: isCode ? pairing : draft,
      placeholder: isCode ? '手动输入电脑配对码' : messagePlaceholder,
      readOnly: false, softKeyboard: 'auto', obscureText: isCode, autoCorrect: false,
      multiline: !isCode, maxLines: isCode ? 1 : 3, maxLength: isCode ? 256 : 1500,
      imeAction: isCode ? 'done' : 'newline',
    }).style({
      width: this.width, height: isCode ? 50 : 84, padding: 10, focusable: true,
      fontSize: 16, backgroundColor: 0x1a2d31, borderRadius: 12,
      cursorColor: mint, textColor: ink, placeholderColor: dim,
    }).onClick(() => { void this.edit(field).catch(report); })
      .onEvent('textChange', () => { if (!isCode && draft.get()!==transcript){holdDraft();if(!uncertain && !submitting)void forgetSpeech();} if(lensOpacity.get())interact(); if (!isCode) {if(picker && draft.get().trim())closeQuestion(true);trackDraft();} })
      .onEvent('focusChange', event => {
        if (!(event.data as TextFocusChangeData)?.focused) return;
        holdDraft();
        if (isCode) this.linkScroll.scrollTo(318);
        else this.chatScroll.scrollToEnd();
      });
  }

  private connection():UI {
    return Scroll({axis:'vertical',controller:this.linkScroll},[
      Column({},[
        this.heading('连接 Mac'),
        this.caption(desktopMode,42,2),
        this.caption('扫码使用相机读取电脑配对码。点粘贴才读取剪贴板，也可在下方手动输入。',60,3),
        Text({str:macState,maxLines:3,gravity:'centerStart'}).style({
          width:this.width,height:84,padding:12,fontSize:16,textColor:ink,backgroundColor:panel,borderRadius:14,
        }),
        Space(10),button('扫码配对',this.width,()=>pairComputer('scan'),true),Space(8),
        Row({},[
          button('重连',this.half,()=>restoreMac(true)),Space(8),
          button('粘贴配对',this.half,()=>pairComputer('paste')),
        ]),
        this.caption(status,58,3),Space(12),
        this.heading('手动配对'),
        this.input(this.pairingField),Space(8),
        Row({},[
          button('输入配对码',this.half,()=>this.edit(this.pairingField)),Space(8),
          button('配对',this.half,()=>pairComputer('manual')),
        ]),
        Space(24),this.heading('管理连接'),
        this.caption('断开会保留配对。忘记后需要重新扫码。'),
        Row({},[button('断开',this.half,disconnect),Space(8),button('忘记配对',this.half,()=>askRemoval('device'))]),
        Space(8),this.caption('Codex iO（Mac 版）   ·   0.2.40',28,1),Space(24),
      ]).style({padding:{left:12,right:12,top:4,bottom:8}}),
    ]).style({width:Dimension.percent(1),height:this.viewport});
  }

  private chat():UI {
    return Scroll({axis:'vertical',controller:this.chatScroll},[
      Column({},[
        Row({},[
          Text({str:taskLabel,maxLines:1,gravity:'centerStart'}).style({
            width:phoneTaskWidth,height:44,fontSize:phoneTaskSize,textColor:mint,
          }),
          Text({str:taskHost,maxLines:1,gravity:'centerEnd'}).style({
            width:58,height:44,fontSize:22,textColor:mint,
          }),
        ]),
        Text({str:title,maxLines:2,gravity:'centerStart'}).style({
          width:this.width,height:50,fontSize:19,textColor:ink,
        }),
        Row({},[
          button('上个会话',this.third,()=>select(-1)),Space(8),
          button('下个会话',this.third,()=>select(1)),Space(8),
          button('新会话',this.third,beginNew),
        ]),Space(12),
        Column({},[
          Text({str:display,maxLines:9,gravity:'topStart'}).style({
            width:this.body,height:mobileTextHeight,fontSize:17,textColor:ink,
          }),
        ]).style({width:this.width,padding:12,backgroundColor:panel,borderRadius:14}),
        Space(8),
        Row({align:'center'},[
          button('前页',this.fourth,()=>phonePage(-1)),Space(8),
          Text({str:pageLabel,maxLines:1,gravity:'center'}).style({
            width:this.fourth,height:44,fontSize:14,textColor:dim,
          }),Space(8),button('后页',this.fourth,()=>phonePage(1)),Space(8),
          button('刷新',this.fourth,reloadThreads),
        ]),
        this.caption(status,60,3),
        Row({},[
          button(promptButton,this.half,questionButton),Space(8),
          button(originalLabel,this.half,toggleOriginal),
        ]),Space(8),
        Text({str:temporaryLine,maxLines:3,gravity:'centerStart'}).style({
          width:this.width,height:temporaryHeight,fontSize:16,textColor:mint,
        }),
        this.input(this.messageField),Space(8),
        Row({},[
          button('编辑',this.fourth,()=>this.edit(this.messageField)),Space(8),
          button(recordLabel,this.fourth,voice),Space(8),
          button('清空',this.fourth,()=>askRemoval('draft')),Space(8),
          button('发送',this.fourth,submit,true),
        ]),
        this.caption('确认后存入目标电脑，优先插话，队列忙时依次等待。未确认的语音稿保存在手机上。待发有效期 24 小时。',72,3),
        this.caption(permission,42),Space(6),
        button('待同步 · 已在电脑核对',this.width,verifiedOnDesktop),Space(24),
      ]).style({padding:{left:12,right:12,top:4,bottom:8}}),
    ]).style({width:Dimension.percent(1),height:this.viewport});
  }
  private async tune(dir?:Direction,delta=0) {
    if(voiceThread || voiceBusy || submitting || reviewing || head.calibrating || head.zeroing || motionCheck.busy || learning) {
      this.angleNote.set('请先结束录音、语音确认、校准或检测');return;
    }
    try {
      if(dir)await head.adjustAngle(dir,delta);
      else await head.resetAngles();
      refreshAngles();
      this.angleNote.set(dir ? (delta ? '已保存 · 点角度恢复自动值' : '已恢复此方向的自动角度') : '已恢复六个方向的自动角度');
    } catch(error) {this.angleNote.set(error instanceof Error?error.message:'保存失败，请重试');}
  }
  private angle(dir:Direction,name:string,action:string):UI {
    return Row({align:'center'},[
      Column({},[
        Text({str:name,maxLines:1}).style({width:this.angleName,height:23,fontSize:17,textColor:ink}),
        Text({str:action,maxLines:1}).style({width:this.angleName,height:20,fontSize:13,textColor:dim}),
      ]).style({width:this.angleName}),
      Button({label:'−'}).style({width:46,height:46,fontSize:22,borderRadius:12,backgroundColor:0x203438,textColor:ink})
        .onClick(()=>{void this.tune(dir,-1);}),Space(9),
      Text({str:angleLabels[dir],maxLines:1,gravity:'center'}).style({
        width:this.angleWidth,height:46,fontSize:14,textColor:mint,backgroundColor:panel,borderRadius:12,
      }).onClick(()=>{void this.tune(dir);}),Space(9),
      Button({label:'+'}).style({width:46,height:46,fontSize:22,borderRadius:12,backgroundColor:0x203438,textColor:ink})
        .onClick(()=>{void this.tune(dir,1);}),
    ]).style({width:this.width,height:56});
  }
  private jumpChoice(index:number):UI {
    const jump=jumpOptions[index];
    return Button({label:jump===1?'不加速':'跳 '+jump+' 个'}).style({
      width:this.fourth,height:46,fontSize:15,borderRadius:12,
      backgroundColor:jumpColors[index],textColor:ink,
    }).onClick(()=>chooseWheelSteps(1,jump));
  }
  private wheelChoice(index:number):UI {
    const n=stepOptions[index];
    return Button({label:n+' 格'}).style({
      width:this.fourth,height:46,fontSize:15,borderRadius:12,
      backgroundColor:stepColors[index],textColor:ink,
    }).onClick(()=>chooseWheelSteps(n));
  }
  private fontChoice(index:number):UI {
    const size=bodyModes[index].size;
    return Button({label:String(size)+' px'}).style({
      width:this.fourth,height:46,fontSize:15,borderRadius:12,
      backgroundColor:bodyColors[index],textColor:ink,
    }).onClick(()=>{void changeBodySize(size);});
  }
  private limitChoice(index:number):UI {
    const seconds=limits[index];
    return Button({label:seconds+' 秒'}).style({
      width:this.fourth,height:46,fontSize:15,borderRadius:12,
      backgroundColor:limitColors[index],textColor:ink,
    }).onClick(()=>chooseLimit(seconds));
  }
  private lens():UI {
    return Scroll({axis:'vertical',controller:this.lensScroll},[
      Column({},[
        this.heading('语音输入 · 0.2.40'),
        Row({},[
          Button({label:'Mac 本地'}).style({width:this.half,height:46,fontSize:15,borderRadius:12,backgroundColor:macColor,textColor:ink}).onClick(()=>chooseEngine(true)),
          Space(8),
          Button({label:'雷鸟识别'}).style({width:this.half,height:46,fontSize:15,borderRadius:12,backgroundColor:hostColor,textColor:ink}).onClick(()=>chooseEngine(false)),
        ]),Space(8),
        Text({str:timeHeading,maxLines:1,gravity:'centerStart'}).style({
          width:this.width,height:36,fontSize:17,textColor:mint,
        }),
        Row({},[
          this.limitChoice(0),Space(8),this.limitChoice(1),Space(8),this.limitChoice(2),Space(8),this.limitChoice(3),
        ]),
        this.caption(limitNote,44),
        button('检测语音',this.width,inspectVoice),
        this.caption(liveInfo,48),
        this.caption('静音时点头或按下结束录音。核对语音稿后，按拨轮、点头或在手机点发送。左转取消。',64,3),
        this.heading('回复显示'),
        Button({label:summaryLabel}).style({
          width:this.width,height:46,fontSize:15,borderRadius:12,
          backgroundColor:summaryColor,textColor:ink,
        }).onClick(toggleSummary),
        this.caption(summaryHelp,48,2),
        this.heading('任务提醒'),
        Button({label:bannerLabel}).style({
          width:this.width,height:46,fontSize:15,borderRadius:12,
          backgroundColor:bannerColor,textColor:ink,
        }).onClick(toggleBanner),
        this.caption(bannerNote,46),Space(6),
        this.heading('镜片正文字号'),
        Button({label:'自动字号 · 16–32 px'}).style({
          width:this.width,height:46,fontSize:16,borderRadius:12,backgroundColor:autoFontColor,textColor:ink,
        }).onClick(()=>{void changeBodySize(0);}),Space(8),
        Row({},[
          this.fontChoice(0),Space(8),this.fontChoice(1),Space(8),this.fontChoice(2),Space(8),this.fontChoice(3),
        ]),
        this.caption(fontNote,48,2),Space(8),
        this.heading('拨轮切换任务'),
        this.caption('快拨加速 · 同向间隔不超过 0.3 秒',32,1),
        Row({},[
          this.jumpChoice(0),Space(8),this.jumpChoice(1),Space(8),this.jumpChoice(2),Space(8),this.jumpChoice(3),
        ]),
        this.caption(stepNote,46,2),
        this.caption('固定格数 · 选择后关闭加速',32,1),
        Row({},[
          this.wheelChoice(0),Space(8),this.wheelChoice(1),Space(8),this.wheelChoice(2),Space(8),this.wheelChoice(3),
        ]),
        this.caption(wheelInfo,32,1),
        this.heading('头控与校准'),
        this.caption(headInfo,44),
        Text({str:angleText,maxLines:3,gravity:'centerStart'}).style({
          width:this.width,height:angleHeight,fontSize:16,textColor:mint,
        }),
        Row({},[
          button(learnLabel,this.third,setupHead,true),Space(8),
          button(trialLabel,this.third,testHead),Space(8),
          button(zeroLabel,this.third,zeroHead),
        ]),Space(8),
        Row({},[
          button(controlLabel,this.half,controlHead),Space(8),
          button('校准拨轮',this.half,calibrate),
        ]),Space(8),
        Row({},[
          button(nodLabel,this.half,()=>changeGesture(true)),Space(8),
          button(tiltLabel,this.half,()=>changeGesture(false)),
        ]),
        this.caption(lensNote,44,2),
        this.heading('触发角度'),
        this.caption(this.angleNote,36),
        this.angle('up','抬头','亮屏 / 熄屏'),
        this.angle('nod','低头','回正确认'),
        this.angle('left','左转','取消'),
        this.angle('right','右转','说话'),
        this.angle('previous','左歪','上个任务'),
        this.angle('next','右歪','下个任务'),
        Space(8),button('恢复全部自动角度',this.width,()=>this.tune()),
        this.caption(limitsLabel,60,3),Space(10),
        this.heading('镜片显示'),
        Row({},[
          button(sleepLabel,this.half,toggleSleep),Space(8),
          button(idleLabel,this.half,cycleIdleTime),
        ]),Space(8),
        button(compactLabel,this.width,toggleCompact),
        Space(20),this.heading('设备检测'),
        Row({},[
          button('检测传感器',this.half,checkMotion),Space(8),
          button('检测麦克风',this.half,inspectVoice),
        ]),
        this.caption(probeText,76,4),
        this.caption(speechInfo,56,3),Space(24),
      ]).style({padding:{left:12,right:12,top:4,bottom:8}}),
    ]).style({width:Dimension.percent(1),height:this.viewport});
  }
  protected override buildContent():UI {
    void loadVoiceSettings();
    void loadIdleTime();
    void loadBodySize();
    void loadGestures();
    void restoreMac();
    void head.loadAngles().then(refreshAngles).catch(()=>this.angleNote.set('读取失败，请重试'));
    this.highlight(this.tabs.current());
    const follow=(event:'paired'|'recording')=>{
      if(event==='recording'||this.tabs.current()===0)this.navigate(1);
    };
    phoneNavigate=follow;
    const offPhone=appContext.onSceneVisibilityChanged(event=>{
      if(event.target==='phone' && !event.visible)closeRemoval();
      if(!lensMounted && event.visible && event.target==='phone')resumeConnection();
    });
    return Stack({gravity:'topCenter'},[
      Column({},[
      Row({},[
        this.tab('会话',1),Space(8),this.tab('眼镜',2),Space(8),this.tab('连接',0),
      ]).style({height:62,padding:{left:12,right:12,top:9,bottom:9},backgroundColor:surface}),
      Tab({controller:this.tabs},[this.connection(),this.chat(),this.lens()]).style({
        width:Dimension.percent(1),height:this.viewport,
      }),
      ]).style({width:Dimension.percent(1),height:Dimension.percent(1),backgroundColor:surface}),
      Text({str:sendNotice,maxLines:1,gravity:'center'}).style({
        width:this.width,height:sendHeight,fontSize:16,textColor:ink,backgroundColor:0x125348,borderRadius:12,
      }),
    ]).style({width:Dimension.percent(1),height:Dimension.percent(1),backgroundColor:surface})
      .alert({bind:removeOpen,dismissOnOutside:false,inset:20,maskColor:0x99000000,
        content:Dialog({title:removeTitle,message:removeNote,actions:[
          {label:'取消',click:closeRemoval},{label:'确认删除',click:approveRemoval},
        ]}).design({}),
      })
      .onDispose(()=>{closeRemoval();offPhone();if(phoneNavigate===follow){phoneNavigate=undefined;}});
  }
}
