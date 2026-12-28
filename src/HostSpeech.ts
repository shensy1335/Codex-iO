import { speechRecognition, timers } from 'rapp';

type Problem = 'setup' | 'source' | 'permission' | 'busy' | 'silent' | 'transient' | 'stalled' | 'failed';
export const explanation: Record<Problem,string> = {
  setup:'请在雷鸟 DevTool → 语音输入配置语音服务',
  source:'眼镜麦克风不可用 · 请检查连接和雷鸟语音设置',
  permission:'请在雷鸟宿主中允许麦克风权限',
  busy:'语音识别忙，请稍后重试',
  silent:'没有听清，请再说一次',
  transient:'语音连接暂时中断 · 请稍后重试',
  stalled:'雷鸟语音未响应 · 录音暂停，请稍后重试',
  failed:'雷鸟识别失败 · 请检查网络和 DevTool 语音设置',
};
function classify(error:unknown): Problem {
  // Do not display or record provider messages, which can contain transcripts.
  const failure=error as {code?:unknown;data?:unknown};
  let data=failure?.data;
  if(typeof data==='string'){
    try {data=JSON.parse(data);} catch { /* Some hosts send a bare code. */ }
  }
  const code=String((data as {code?:string})?.code ?? (typeof data==='string'?data:undefined)
    ?? (typeof failure?.code==='string'?failure.code:error));
  if (/UNCONFIGURED|METHOD_NOT_FOUND|NOT_SUPPORTED|UNSUPPORTED/i.test(code)) return 'setup';
  if (/PERMISSION|DENIED|REVOKED|FORBIDDEN/i.test(code)) return 'permission';
  if (/SOURCE_UNAVAILABLE|GLASSES_DISCONNECTED|NOT_CONNECTED/i.test(code)) return 'source';
  if (/BUSY|NOT_READY/i.test(code)) return 'busy';
  if (/NO_SPEECH|NO_MATCH|SILENCE/i.test(code)) return 'silent';
  if (/NETWORK|TIME_?OUT|TIMED OUT|INTERRUPT|CANCEL|TEMPORAR|CONNECTION_(CLOSED|RESET|LOST)|ECONN|UNREACHABLE/i.test(code)) return 'transient';
  return 'failed';
}
async function inspect() {
  try {
    const caps = await speechRecognition.capabilities();
    if (!caps?.available) return {issue:'setup' as Problem};
    if (!caps.sources?.includes('glasses')) return {issue:'source' as Problem};
    return {streaming:caps.streaming,limit:caps.maxDurationMs > 0 ? Math.min(20000,caps.maxDurationMs) : 20000};
  } catch(error) {
    const reason=classify(error);
    return {issue:reason==='failed' ? 'setup' as Problem : reason};
  }
}
// Keep at most one outstanding capability query. A wedged native provider
// must not accumulate promises on each toggle, or lock out the rest of the UI.
let checking:Promise<string>|undefined;
let checkingTimedOut=false;
export function capabilityText(streaming:boolean|undefined){
  if(typeof speechRecognition.onResult!=='function')return '雷鸟 · 当前接口仅支持结束后出字';
  return streaming===true?'雷鸟 · 支持流式识别，等待中间稿':
    streaming===false?'雷鸟 · 当前服务只在录音结束后出字':'雷鸟 · 未声明流式能力，以实际返回为准';
}
export function checkSpeech():Promise<string>{
  if(checkingTimedOut)return Promise.resolve(explanation.stalled);
  if(checking)return checking;
  return checking=new Promise(resolve=>{
    const timer=timers.setTimeout(()=>{
      checkingTimedOut=true;
      resolve(explanation.stalled);
    },7000);
    void inspect().then(result=>{
      timers.clearTimeout(timer);
      checkingTimedOut=false;
      checking=undefined;
      resolve(result.issue ? explanation[result.issue] : capabilityText(result.streaming));
    });
  });
}

type Hooks = {
  allowed:()=>boolean;
  ready:(limit:number,streaming:boolean|undefined)=>void;
  partial:(text:string)=>void;
  finishing?:()=>void;
  done:(text:string)=>void;
  failed:(reason:Problem)=>void;
};
type Outcome = Problem | 'recording' | 'completed' | 'cancelled';
const rechecks=[150,300,600,1000,1500];
const priority=(value:Outcome)=>value==='recording'?0:value==='completed'?1:value==='cancelled'?2:
  value==='source' || value==='permission' || value==='setup'?4:3;

// Serialize native starts and cancellations, including a start that returns
// its id only after the scene has already gone away.
let gate:Promise<void> = Promise.resolve();
let outstanding=0;
function tracked(job:Promise<void>){
  outstanding++;
  return job.finally(()=>{outstanding--;});
}
let active:Capture|undefined;
async function abort(id:string) {
  try { await speechRecognition.cancel(id); } catch { /* Already terminal. */ }
}
export function cancelSpeech() { active?.close(); }
export function finishSpeech() { void active?.finish(); }
export function startSpeech(duration:number, hooks:Hooks) {
  if(active){hooks.failed('busy');return;}
  // One current native operation plus one hand-off. Never open a second mic.
  if(outstanding>=2){hooks.failed('stalled');return;}
  active=new Capture(duration,hooks);
  active.start();
}

class Capture {
  private id?:string;
  private ending=false;
  private recording=false;
  private cancelled=false;
  private probe?:ReturnType<typeof timers.setTimeout>;
  private timeout?:ReturnType<typeof timers.setTimeout>;
  private offState?:()=>void;
  private offError?:()=>void;
  private offActivity?:()=>void;
  private streaming?:boolean;
  private revisions=new Map<string,{revision:number;text:string}>();
  private earlyText=new Map<string,{sessionId:string;segmentId:string;revision:number;text:string}>();
  private publish(event:{sessionId:string;segmentId:string;revision:number;text:string}){
    if(this.id!==event.sessionId || !this.recording || this.cancelled || this.ending || !this.valid())return;
    const old=this.revisions.get(event.segmentId);
    if(old && old.revision>=event.revision)return;
    if(!old && this.revisions.size>=48)return;
    this.revisions.set(event.segmentId,{revision:event.revision,text:event.text.slice(0,1600)});
    const line=Array.from(this.revisions.values(),x=>x.text.trim()).join('').replace(/[\s\p{C}]+/gu,' ').trim();
    this.hooks.partial(Array.from(line).slice(-120).join(''));
  }
  private early=new Map<string,Outcome>();
  constructor(private duration:number,private hooks:Hooks){}
  private valid() {
    if(active!==this)return false;
    if(this.hooks.allowed())return true;
    this.fail('failed');
    return false;
  }
  private watch(ms:number, fn:()=>void){
    timers.clearTimeout(this.timeout);
    const ticket=timers.setTimeout(()=>{if(active===this && this.timeout===ticket)fn();},ms);
    this.timeout=ticket;
  }
  close(completed=false) {
    if(active!==this)return;
    active=undefined;
    timers.clearTimeout(this.probe);
    timers.clearTimeout(this.timeout);
    this.offState?.();
    this.offError?.();
    this.offActivity?.();
    this.earlyText.clear();
    this.revisions.clear();
    this.early.clear();
    if(this.id && !completed)gate=Promise.all([gate,tracked(abort(this.id))]).then(()=>undefined);
  }
  private fail(reason:Problem) {
    if(active!==this)return;
    this.close();
    this.hooks.failed(reason);
  }
  private event(id:string,outcome:Outcome) {
    if(active!==this || typeof id!=='string' || !id.trim())return;
    if(!this.id){
      const previous=this.early.get(id);
      if(previous && priority(previous)>=priority(outcome))return;
      if(this.early.size<16 || previous)this.early.set(id,outcome);
      return;
    }
    if(this.id!==id || !this.valid())return;
    if(outcome==='cancelled'){
      if(this.cancelled)return;
      // Some hosts report the cancellation before the reason (e.g. no speech).
      // During this grace period neither completion nor a late result can win.
      this.cancelled=true;
      timers.clearTimeout(this.probe);
      this.watch(180,()=>this.fail('transient'));
    } else if(outcome==='recording'){
      if(this.recording || this.cancelled || this.ending)return;
      this.recording=true;

      timers.clearTimeout(this.probe);
      this.watch(this.duration,()=>{void this.finish();});
      this.hooks.ready(this.duration,this.streaming);
      for(const item of this.earlyText.values())this.publish(item);
      this.earlyText.clear();
    } else if(outcome==='completed'){
      void this.finish();
    } else this.fail(outcome);
  }
  start() {
    this.watch(15000,()=>this.fail('stalled'));
    gate=tracked(gate.then(()=>this.open()).catch(error=>this.fail(classify(error))));
  }
  private async open(){
    if(!this.valid())return;
    const caps=await inspect();
    if(!this.valid())return;
    if(caps.issue){this.fail(caps.issue);return;}
    this.streaming=caps.streaming;
    this.duration=Math.min(this.duration,caps.limit??20000);
    if(typeof speechRecognition.onResult==='function'){
      this.offActivity=speechRecognition.onResult(event=>{
        if(active!==this || this.ending || this.cancelled || event.source!=='glasses' ||
          !event.sessionId || !event.segmentId || typeof event.text!=='string' ||
          !Number.isFinite(event.revision))return;
        if(this.recording){this.publish(event);return;}
        // The SDK can emit a result before start resolves. Never show it
        // before both the matching session id and recording are known.
        const key=JSON.stringify([event.sessionId,event.segmentId]);
        const old=this.earlyText.get(key);
        if(old?old.revision>=event.revision:this.earlyText.size>=16)return;
        this.earlyText.set(key,{sessionId:event.sessionId,segmentId:event.segmentId,
          revision:event.revision,text:event.text.slice(0,1600)});
      });
    }
    this.offState=speechRecognition.onState(event=>{
      if(event.source!==undefined && event.source!=='glasses')this.event(event.sessionId,'source');
      else if(event.state==='completed' || event.state==='recording' || event.state==='cancelled')
        this.event(event.sessionId,event.state);
    });
    this.offError=speechRecognition.onError(event=>this.event(event.sessionId,classify(event)));
    const session=await speechRecognition.start({source:'glasses',language:'zh-CN'});
    if(typeof session?.sessionId!=='string' || !session.sessionId.trim()){this.fail('source');return;}
    if(active!==this){await abort(session.sessionId);return;}
    this.id=session.sessionId;
    if(!this.valid())return;
    if(session.source!=='glasses'){this.fail('source');return;}
    let outcome=this.early.get(this.id);
    this.early.clear();
    const state=session.state;
    if((state==='recording' || state==='completed' || state==='cancelled') &&
       (!outcome || priority(state)>priority(outcome)))outcome=state;
    this.watch(8000,()=>this.fail('transient'));
    if(outcome)this.event(this.id,outcome);
    // Do not block the native start/cancel gate on a slow status query.
    if(active===this && !this.ending && !this.cancelled)void this.reconcile(0);
  }
  private async reconcile(attempt:number) {
    if(active!==this || !this.id || this.ending || this.cancelled)return;
    try {
      const status=await speechRecognition.status();
      if(active!==this || this.ending || this.cancelled)return;
      // Status can be idle, omit its id or still refer to the previous session.
      if(status?.sessionId===this.id){
        if(status.source!==undefined && status.source!=='glasses'){this.fail('source');return;}
        if(status.state==='recording' || status.state==='completed' || status.state==='cancelled'){
          this.event(this.id,status.state);
          return;
        }
      }
    } catch(error) {
      if(active!==this || this.ending || this.cancelled)return;
      const reason=classify(error);
      if(reason==='permission' || reason==='source' || reason==='setup'){this.fail(reason);return;}
    }
    if(!this.recording && attempt<rechecks.length){
      this.probe=timers.setTimeout(()=>{if(!this.recording)void this.reconcile(attempt+1);},rechecks[attempt]);
    }
  }
  async finish(){
    if(!this.id || this.ending || this.cancelled || !this.valid())return;
    this.ending=true;
    this.hooks.finishing?.();
    timers.clearTimeout(this.probe);
    this.watch(15000,()=>this.fail('stalled'));
    try{
      const result=await speechRecognition.finish(this.id);
      if(this.cancelled || !this.valid())return;
      if(result?.sessionId!==this.id || result.source!=='glasses'){
        this.fail('source');return;
      }
      const text=result.text?.trim();
      this.close(true);
      if(!text)this.hooks.failed('silent');
      else this.hooks.done(text);
    } catch(error){
      const reason=classify(error);
      if(!this.cancelled || !['failed','transient'].includes(reason))this.fail(reason);
    }
  }
}
