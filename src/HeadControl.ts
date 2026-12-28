import { GestureGuide, tuning, type Tuning, type GuideKind } from './GestureGuide';
import { GlassesMotion, codeOf, explain, usable, type Step } from './MotionCheck';
import { storage, timers, type IMUEvent, type IMUComponent, type SensorAxes } from 'rapp';

type Vec = number[];
export type Direction = 'up' | 'nod' | 'left' | 'right' | 'previous' | 'next';
type ManualAngles = Partial<Record<Direction,number>>;
const anglesKey='headAngles.v1';
// Keep the lower bounds above the neutral / release windows. Each axis
// must return to centre before the next motion can be armed.
const angleRanges:Record<Direction,[number,number,number]>={
  up:[9,35,1], nod:[5.5,18,0.5],
  left:[12,40,1], right:[12,40,1],
  previous:[5.5,24,0.5], next:[5.5,24,0.5],
};
type Profile = Tuning & { flat: Vec; up: Vec; left: number; frame: string };
const key = 'headProfile.v1';
const pausedKey='headPaused.v1';
const dot = (a: Vec, b: Vec) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross=(a:Vec,b:Vec)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const length = (v: Vec) => Math.sqrt(dot(v,v));
const normalize = (v: Vec) => { const n = length(v); return v.map(x => x/n); };
const vector = (a: SensorAxes) => [a.x,a.y,a.z];
const valid = (v?: Vec) => Array.isArray(v) && v.length === 3 && Math.abs(length(v)-1)<0.01;
const aligned = (a: Vec, b: Vec) => dot(a,b)>0.991;

const angle=(a:Vec,b:Vec)=>Math.acos(Math.max(-1,Math.min(1,dot(a,b))))*180/Math.PI;
const percent=(value:number,target:number)=>Math.max(0,Math.min(100,Math.floor(value*100/target)))+'%';

type Basis = {flat:Vec;up:Vec};
// Rotate the two calibration vectors together, preserving the user's pitch
// excursion and the sensor's roll polarity. Only near-level samples reach here.
function shiftedBasis(base:Basis,flat:Vec):Basis {
  const k=cross(base.flat,flat), a=cross(k,base.up), b=cross(k,a);
  const scale=1/(1+dot(base.flat,flat));
  return {flat,up:normalize(base.up.map((n,i)=>n+a[i]+scale*b[i]))};
}

export class HeadControl {
  private origin?:Basis;
  private priorOrigin?:Basis;
  private zeroTimer?:ReturnType<typeof timers.setTimeout>;
  private window?:{anchor:Vec;sum:Vec;count:number;start:number};
  get zeroing(){return this.zeroTimer!==undefined;}
  beginZero() {
    if(!this.profile || this.calibrating || this.trial || this.zeroing)return;
    this.review(false);
    this.yawAngle=this.raised=this.levelForUp=0;
    this.armed=false;
    const timer=timers.setTimeout(()=>{
      if(this.zeroTimer===timer)this.endZero('未能稳定归零 · 保留原零点，可重试');
    },10000);
    this.zeroTimer=timer;
    this.show('请自然平视，保持 1 秒\n等待稳定数据',true);
  }
  cancelZero() {
    if(this.zeroing)this.endZero('已取消归零 · 保留原零点');
  }
  private clearZero() {
    timers.clearTimeout(this.zeroTimer);
    this.zeroTimer=this.window=undefined;
  }
  private endZero(message:string,flat?:Vec) {
    this.clearZero();
    this.lastGyro=this.yawAngle=this.raised=this.levelForUp=0;
    this.review(false);
    if(flat && this.profile) {
      this.origin=shiftedBasis(this.profile,flat);
      this.rollZero=0;
      this.armed=this.tiltReady=true;
    }
    this.meter('');
    this.info(message);
  }
  private collectZero(v:Vec,n:number,now:number) {
    if(!this.profile)return;
    const offset=angle(v,this.profile.flat);
    if(offset>18 || Math.abs(n-9.81)>0.65 || (now-this.gyroAt<300 && this.speed>0.12)) {
      this.window=undefined;
      this.show(offset>18?'偏离平视 '+offset.toFixed(1)+'°\n请面向正前方':'请保持平视\n检测到晃动，等待稳定');
      return;
    }
    if(!this.window || angle(this.window.anchor,v)>1.3) {
      this.window={anchor:v,sum:[0,0,0],count:0,start:now};
    }
    const w=this.window;
    w.count++;
    for(let i=0;i<3;i++)w.sum[i]+=v[i];
    const held=now-w.start;
    if(held>=1000 && w.count>=4) {
      this.endZero('已归零 · 本次佩戴有效',normalize(w.sum));
    } else {
      this.show('自然平视 · '+percent(held,1000)+'\n保持 1 秒 · 偏移 '+offset.toFixed(1)+'°');
    }
  }

  private version = 0;
  private stream?:GlassesMotion;
  private watchdog?:ReturnType<typeof timers.setInterval>;
  private paintAt=0;
  private centerSince=0;
  private centered=false;
  private gyroAt=0;
  private speed=0;
  private yawAngle=0;
  private yawSign=0;
  private yawPeak=0;
  private measuringRight=false;
  private leftSign=0;
  private leftThreshold?:number;
  private trial=false;
  private profile?: Profile;
  private frame = '';
  private flat?: Vec;
  private up?: Vec;
  private stable?: Vec;
  private since = 0;
  private armed = false;
  private raised = 0;
  private levelForUp = 0;
  private nodOn=false;
  private reverse=false;
  private baseline?:number;
  private dipSamples=0;
  private tiltSide=0;
  private tiltSince=0;
  private levelSince=0;
  private tiltReady=false;
  private fine?:GestureGuide;
  private settings:Tuning={};
  private manual:ManualAngles={};
  private anglesLoading?:Promise<void>;
  private angleWrites=Promise.resolve();
  private rollZero=0;
  private levelAnchor=0;
  get adjusting(){return this.fine?.kind;}
  private get rightSetting(){
    const setting=this.settings.right;
    return setting?.reverse===this.reverse?setting:undefined;
  }
  private get leftSetting(){
    const setting=this.settings.leftTilt;
    return setting?.reverse===this.reverse?setting:undefined;
  }
  private get tiltReference(){return this.origin?undefined:this.rightSetting??this.leftSetting;}
  loadAngles():Promise<void> {
    return this.anglesLoading??=storage.get<ManualAngles>(anglesKey).then(saved=>{
      if(!saved || typeof saved!=='object')return;
      for(const dir of Object.keys(angleRanges) as Direction[]) {
        const n=saved[dir], [min,max,step]=angleRanges[dir];
        if(typeof n==='number' && n>=min && n<=max && Number.isInteger(n/step))this.manual[dir]=n;
      }
    }).catch(()=>{
      this.anglesLoading=undefined;
      throw Error('无法读取头控角度，请重试');
    });
  }
  private degrees(dir:Direction):number {
    const n=this.manual[dir];
    if(n!==undefined)return n;
    switch(dir){
      case 'up': {
        const p=this.profile;
        return p ? Math.asin(Math.max(0.19,Math.sin(angle(p.flat,p.up)*Math.PI/180)*0.60))*180/Math.PI : 11;
      }
      case 'nod':return this.settings.nod??7;
      case 'left':return this.settings.leftTurn??0.38*180/Math.PI;
      case 'right':return this.settings.rightTurn??0.38*180/Math.PI;
      case 'previous':return this.leftSetting?.threshold??12;
      case 'next':return this.rightSetting?.threshold??8;
    }
  }
  private rounded(dir:Direction){return Math.round(this.degrees(dir)*10)/10;}
  angleLabel(dir:Direction):string {
    return this.rounded(dir)+'°'+(this.manual[dir]===undefined?'':' · 手动');
  }
  adjustAngle(dir:Direction,delta:number):Promise<void> {
    return this.saveAngles(()=>{
      const next={...this.manual};
      if(delta===0)delete next[dir];
      else {
        // Start from the value visible to the wearer. A fractional
        // calibration rounds in the requested direction on the first tap.
        const [min,max,step]=angleRanges[dir], ticks=this.rounded(dir)/step;
        const target=(delta>0?Math.floor(ticks)+1:Math.ceil(ticks)-1)*step;
        next[dir]=Math.min(max,Math.max(min,target));
      }
      return next;
    });
  }
  resetAngles():Promise<void> {return this.saveAngles(()=>({}));}
  private saveAngles(change:()=>ManualAngles):Promise<void> {
    // Serialize rapid taps. Commit only after a durable write and do not
    // carry a half-finished movement across a threshold change.
    const writing=this.angleWrites.then(async()=>{
      await this.loadAngles();
      if(this.calibrating || (this.reviewAt && !this.trial))throw Error('请先结束校准或语音确认');
      const next=change();
      try {
        if(Object.keys(next).length)await storage.set(anglesKey,next);
        else await storage.remove(anglesKey);
      } catch { throw Error('角度保存失败，已保留原值'); }
      this.manual=next;
      this.resetNod();this.resetTilt();this.resetTurn();
      this.armed=false;
      this.raised=this.levelForUp=0;
    });
    this.angleWrites=writing.catch(()=>undefined);
    return writing;
  }
  get limits(){
    if(!this.profile || this.calibrating)return '';
    const yaw=this.yaw ?
      '左转 '+this.rounded('left')+'° · 右转 '+this.rounded('right')+'°' : '转脸未启用';
    return '抬头 '+this.degrees('up').toFixed(1)+'° · '+yaw+'\n左歪 '+this.rounded('previous')+
      '° · 右歪 '+this.rounded('next')+'° · 点头 '+this.rounded('nod')+'°';
  }
  private previous?: Profile;
  get canReuse(){return !!this.previous && !this.fine && !this.turning;}
  get progress(){
    if(this.zeroing)return '姿态归零';
    if(this.fine)return this.fine.kind==='leftTilt'?'5/7 左歪':this.fine.kind==='right'?'6/7 右歪':'7/7 点头';
    if(this.turning)return this.measuringRight?'4/7 右转脸':'3/7 左转脸';
    return this.flat?'2/7 抬头':'1/7 平视';
  }
  private startGuide(kind:GuideKind) {
    if(!this.profile || !this.calibrating)return;
    this.review(false);
    this.fine=new GestureGuide(kind,this.reverse,(text,force)=>this.show(text,force));
    this.guide(this.progress+' · '+this.fine.action+'再回正');
    const skipped=kind==='leftTilt' && !this.hasGyro && !this.previous;
    this.show((skipped?'无陀螺仪 · 已跳过转脸':'自然平视 · 保持半秒')+'\n准备'+this.fine.name,true);
  }
  retryStep() {
    if(!this.calibrating)return;
    if(this.fine){this.startGuide(this.fine.kind);return;}
    if(this.turning){this.recenter();return;}
    this.stable=undefined;
    this.since=0;
    this.show('重新测量 · '+this.progress,true);
  }
  reuseBase() {
    if(!this.calibrating || !this.canReuse || !this.previous)return;
    this.profile={...this.previous};
    this.startGuide('leftTilt');
  }
  cancel() {
    if(!this.calibrating)return;
    if(!this.previous){
      this.stop();
      this.info('请重新校准头控');
      this.prompt('已取消校准');
      return;
    }
    this.profile=this.previous;
    this.complete(false);
  }
  skipStep() {
    if(this.turning)this.advanceTurn();
    else if(this.fine)this.advance();
  }
  private advance(update?:Tuning) {
    if(!this.fine||!this.profile)return;
    if(update) {
      this.profile={...this.profile,...update};
      // Both directions share a resting posture. A one-sided remeasurement
      // updates the reference even when the opposite step is skipped.
      const ref=update.leftTilt??update.right;
      if(ref) {
        for(const side of ['leftTilt','right'] as const) {
          const setting=this.profile[side];
          if(setting?.reverse===ref.reverse)this.profile[side]={...setting,zero:ref.zero,pitch:ref.pitch};
        }
      }
    }
    if(this.fine.kind==='leftTilt')this.startGuide('right');
    else if(this.fine.kind==='right')this.startGuide('nod');
    else this.complete(true);
  }
  private complete(save:boolean) {
    const result=this.profile;
    if(!result)return;
    this.fine=this.previous=this.flat=this.up=this.stable=undefined;
    this.calibrating=this.trial=this.centered=false;
    timers.clearInterval(this.watchdog);
    this.watchdog=undefined;
    this.paintAt=this.centerSince=this.yawAngle=this.yawSign=this.speed=0;
    this.origin=save?undefined:this.priorOrigin;
    this.priorOrigin=undefined;
    this.settings=tuning(result);
    this.rollZero=this.tiltReference?.zero??0;
    this.review(false);this.armed=false;this.raised=this.levelForUp=0;
    this.ignoreUntil=Date.now()+500;
    this.meter('');
    this.describe();
    this.prompt(save?'已校准 · 可点试头控验证':'已取消校准 · 保留原设置');
    if(save)void storage.set(key,result).then(()=>{
      if(this.profile===result && this.paused)return this.savePause(false);
    }).catch(()=>{
      if(result===this.profile)this.prompt('保存失败 · 本次有效');
    });
  }
  private down = 0;
  private neutral = 0;
  private last = 0;
  private lastGyro = 0;
  private clock = -1;
  private turn = 0;
  private turnStart = 0;
  private peak = 0;
  private ignoreUntil = 0;
  private reviewAt = 0;
  private hasGyro = false;
  calibrating = false;
  get enabled() { return !!this.profile; }
  get yaw() { return this.enabled && !!this.profile?.left && this.hasGyro; }

  constructor(private info: (s:string)=>void, private prompt: (s:string)=>void,
              private perform:(action:Direction)=>void,private meter:(text:string)=>void) {}

  preview(active:boolean) {
    this.trial=active;
    this.yawAngle=0;
    this.review(active);
    this.meter(active?'试头控 · 请面向正前方':'');
  }

  review(start: boolean) {
    this.reviewAt = start ? Date.now() : 0;
    this.resetNod();this.resetTilt();
    this.resetTurn();
  }
  private resetTurn() {
    this.turn = this.turnStart = this.peak = 0;
  }
  stop() {
    this.version++;
    this.clearZero();
    this.origin=this.priorOrigin=undefined;
    timers.clearInterval(this.watchdog);
    this.watchdog=undefined;
    this.fine=this.previous=undefined;this.settings={};this.rollZero=0;
    this.measuringRight=false;this.leftSign=this.yawPeak=0;this.leftThreshold=undefined;
    this.trial=this.centered=false;
    this.paintAt=this.centerSince=this.gyroAt=this.yawAngle=this.yawSign=this.speed=0;
    this.stream?.stop();
    this.stream=undefined;
    this.profile = this.flat = this.up = this.stable = undefined;
    this.calibrating = this.hasGyro = this.armed = false;
    this.meter('');
    this.lastGyro = this.last = this.raised = this.levelForUp = this.ignoreUntil = 0;
    this.review(false);
  }
  private paused=false;
  private async savePause(paused:boolean){
    this.paused=paused;
    try {
      if(paused)await storage.set(pausedKey,true);
      else await storage.remove(pausedKey);
    } catch {this.prompt('开关状态仅本次有效 · 保存失败');}
  }
  disable() {
    this.stop();
    this.info('头控已关闭 · 已保留校准');
    return this.savePause(true);
  }
  private fail(message:string) {
    const active = this.calibrating;
    this.stop();
    this.info(message);
    if (active) this.prompt(message);
  }
  private guide(message:string) { this.info(message); this.prompt(message); }

  async start(learn=false,manual=false) {
    const previous=learn ? (this.calibrating ? this.previous : this.profile) : undefined;
    const priorOrigin=this.calibrating?this.priorOrigin:this.origin;
    this.stop();
    if(learn)this.priorOrigin=priorOrigin;
    const id = this.version;
    this.calibrating = learn;
    let step:Step='STORE';
    try {
      const [stored,paused] = await Promise.all([learn?null:storage.get<Profile>(key),storage.get<boolean>(pausedKey),this.loadAngles()]);
      if (id!==this.version)return;
      this.paused=paused===true;
      if(!learn && !manual && this.paused){this.info('头控已关闭 · 已保留校准');return;}
      if(!learn && !stored){
        this.info('暂无头控记录 · 开启后请完成校准');
        return 'missing';
      }
      const stream=new GlassesMotion((a,g)=>{
        if(id!==this.version)return;
        if(g)this.gyro(g);
        if(a && usable(a))this.sample(a);
        else if(a && this.zeroing)this.window=undefined;
      },(stage,code)=>{if(id===this.version)this.fail(explain(stage,code));});
      this.stream=stream;
      if (learn) {
        this.guide('请允许眼镜传感器 · 保持平视');
        this.show('正在连接眼镜运动传感器',true);
        const started=Date.now();
        this.watchdog=timers.setInterval(()=>{
          if(id!==this.version || !this.calibrating)return;
          const age=Date.now()-(this.last||started);
          if(age>3000)this.show(stream.step==='DATA'?'等待加速度数据 · 暂停计时\n检查眼镜连接，或取消后重试':'等待传感器授权或连接\n请查看手机提示',true);
          else if(this.turning && Date.now()-this.gyroAt>1500)this.show('陀螺仪暂无数据\n可在手机跳过本步',true);
        },1000);
      }
      await stream.open();
      if(id!==this.version)return;
      this.frame=stream.frame;
      if(previous && previous.frame===this.frame)this.previous=previous;
      step='DATA';
      if (learn) {this.guide('1/7 平视保持 1 秒');this.show('保持平视 · 等待第一帧数据',true);}
      else if (stored && stored.frame===this.frame && valid(stored.flat) && valid(stored.up) &&
               [0,-1,1].includes(stored.left) && dot(stored.flat,stored.up)<0.975 && dot(stored.flat,stored.up)>0.63) {
        this.profile = stored;
        this.settings=tuning(stored);
        this.rollZero=this.tiltReference?.zero??0;
        this.describe();
        if(manual && this.paused)await this.savePause(false);
      } else this.fail('眼镜传感器已变化 · 请重新校准');
    } catch (e) { if(id===this.version)this.fail(explain(step,codeOf(e))); }
  }
  private describe() {
    this.info(this.yaw ? '抬头亮灭屏 · 歪头切任务 · 右转脸说话 · 左转脸取消' :
      '抬头亮灭屏 · 歪头切任务 · 左右头控不可用，请用拨轮');
  }
  private advanceTurn(sign=0) {
    // Turn angles are integrated in the sensor frame. The first measured side
    // establishes its polarity. Only a matching opposite excursion can follow.
    const threshold=Math.min(32,Math.max(15,Math.round(this.yawPeak*7.5)/10));
    if(!this.measuringRight) {
      this.leftSign=sign;
      this.leftThreshold=sign?threshold:undefined;
      this.measuringRight=true;
      this.recenter();
    } else {
      this.finish(this.leftSign || -sign || this.previous?.left || 0,sign?threshold:undefined);
    }
  }
  private finish(left:number,rightThreshold?:number) {
    if(!this.flat || !this.up)return;
    // A fresh basis invalidates the old roll zero. Keep the user's thresholds on skip.
    const old=tuning(this.previous);
    this.profile={flat:this.flat,up:this.up,left,frame:this.frame};
    if(left) {
      const l=this.leftThreshold??old.leftTurn, r=rightThreshold??old.rightTurn;
      if(l!==undefined)this.profile.leftTurn=l;
      if(r!==undefined)this.profile.rightTurn=r;
    }
    if(old.nod!==undefined)this.profile.nod=old.nod;
    if(old.leftTilt?.reverse===this.reverse)this.profile.leftTilt={...old.leftTilt,zero:0,pitch:0};
    if(old.right && old.right.reverse===this.reverse)this.profile.right={...old.right,zero:0,pitch:0};
    this.startGuide('leftTilt');
  }
  private show(text:string,force=false) {
    const now=Date.now();
    if(!force && now>=this.paintAt && now-this.paintAt<180)return;
    this.paintAt=now;
    this.meter(text);
  }
  private learn(v:Vec, now:number) {
    if(this.up && this.flat) {
      const tilt=angle(this.flat,v);
      if(!this.centered) {
        if(tilt>8 || !this.gyroAt || now-this.gyroAt>500 || this.speed>0.24) this.centerSince=0;
        else if(!this.centerSince)this.centerSince=now;
        const held=this.centerSince ? now-this.centerSince : 0;
        if(held>=240) {
          this.centered=true;
          this.guide(this.progress+' · 按下重新归零');
          this.show('转头 0°  /  目标 20°\n保持平视，慢慢'+this.turnDirection,true);
        } else {
          this.show('偏离平视 '+Math.round(tilt)+'°  /  回到 8° 内\n'+
            (!this.gyroAt || now-this.gyroAt>500 ? '等待陀螺仪 · 可跳过本步' : '先面向正前方 · '+percent(held,240)));
        }
      } else if(now-this.gyroAt>600) {
        this.show('陀螺仪数据中断\n请回正 · 可跳过本步');
      }
      return;
    }
    const deg=this.flat ? angle(this.flat,v) : 0;
    const ready=!this.flat || (deg>=15 && deg<=40);
    if(!ready || !this.stable || dot(this.stable,v)<0.997) {
      this.stable=ready?v:undefined;
      this.since=now;
    }
    const elapsed=now-this.since;
    if(this.flat) {
      this.show('抬头 '+deg.toFixed(1)+'°  /  目标 15–40°\n'+
        (!ready ? (deg<15?'再抬高一点':'稍微低一点') : '保持稳定 · '+percent(elapsed,720)));
    } else {
      const drift=this.stable ? angle(this.stable,v) : 0;
      this.show('平视 · 晃动 '+drift.toFixed(1)+'°\n保持稳定 · '+percent(elapsed,720));
    }
    if(!ready || elapsed<720)return;
    if (!this.flat) {
      this.flat=v;
      this.stable=undefined;
      this.guide('2/7 正向抬头约 20° 保持 1 秒');
      this.show('抬头 0.0°  /  目标 15–40°\n慢慢抬头，保持稳定',true);
    } else {
      this.up=v;
      if (!this.hasGyro) this.finish(0);
      else this.recenter();
    }
  }

  get turning(){return this.calibrating && !this.fine && !!this.up;}
  private get turnDirection(){return this.measuringRight?'向右转脸':'向左转脸';}
  recenter() {
    if(!this.turning)return;
    this.centered=false;
    this.centerSince=0;
    this.yawAngle=0;
    this.yawSign=0;
    this.yawPeak=0;
    this.guide(this.progress+' · 回正后'+this.turnDirection+'再回正');
    this.show('请先回到平视位置\n静止片刻后开始测角',true);
  }

  // Calibrate from a slow relative rotation about gravity. The polarity is
  // unknown until the user performs the requested leftward excursion.
  private learnTurn(g:Vec,dt:number,now:number) {
    if(!this.centered || !this.flat)return;
    if(!(dt>0 && dt<=0.5) || now-this.last>700) {
      this.recenter();
      this.show('数据间断 · 仅重置转头角度\n面向正前方重新归零',true);
      return;
    }
    const rate=dot(g,this.flat);
    if(Math.abs(rate)>0.035 && Math.abs(rate)<=7) this.yawAngle+=rate*dt*180/Math.PI;
    const degrees=Math.abs(this.yawAngle);
    if(degrees>90) {
      this.recenter();
      this.show('转动过大 · 面向正前方\n按下拨轮重新归零',true);
      return;
    }
    if(this.measuringRight && this.leftSign && this.yawAngle*this.leftSign>5) {
      // Keep the original zero so returning from the wrong side cannot pass.
      this.show('方向相反 · 左转 '+degrees.toFixed(1)+'°\n请回正，再向右转脸');
      return;
    }
    this.yawPeak=Math.max(this.yawPeak,degrees);
    if(!this.yawSign && degrees>=19.95) {
      this.yawSign=Math.sign(this.yawAngle);
      this.guide(this.progress+' 已达标 · 慢慢转回正前方');
      this.show('转头 '+degrees.toFixed(1)+'°  /  已达标\n请回正至 8° 内',true);
    } else if(this.yawSign && degrees<=8) {
      this.advanceTurn(this.yawSign);
    } else {
      const sideways=this.speed>0.3 && Math.abs(rate)<this.speed*0.45;
      this.show('转头 '+degrees.toFixed(1)+'°  /  '+(this.yawSign?'回正至 8° 内':'目标 20°')+'\n'+
        (sideways?this.turnDirection+'，不要歪头':this.yawSign?'慢慢转回正前方':this.turnDirection+' · '+percent(degrees,20)));
    }
  }
  private resetNod() {
    this.down=this.neutral=this.dipSamples=0;
    this.baseline=undefined;
  }
  private resetTilt() {
    this.levelSince=this.tiltSince=this.tiltSide=0;
    this.tiltReady=false;
  }
  configure(nod:boolean,reverse:boolean) {
    this.nodOn=nod;
    this.reverse=reverse;
    this.rollZero=this.tiltReference?.zero??0;
    this.resetNod();
    this.resetTilt();
    if(this.profile)this.describe();
  }
  private detectNod(pitch:number,roll:number,now:number,delta:number) {
    if(!this.reviewAt || (!this.nodOn && !this.trial) || this.turnStart || now<this.ignoreUntil ||
        Math.abs(roll)>8 || Math.abs(pitch)>42) {this.resetNod();return;}
    // Measure the nod from the reading posture. Require a dip and a return.
    if(this.baseline===undefined) {
      if(Math.abs(pitch)<=18){this.baseline=pitch;this.neutral=now;}
      return;
    }
    const drop=this.baseline-pitch;
    const trigger=this.degrees('nod');
    if(this.down) {
      const age=now-this.down;
      if(age>1350 || drop< -7 || drop>34){this.resetNod();return;}
      if(drop>=Math.max(4,trigger*0.7))this.dipSamples++;
      if(drop<=Math.min(3,trigger*0.45)) {
        const ok=age>=80 && (this.dipSamples>=2 || delta>=180);
        this.resetNod();
        if(ok)this.perform('nod');
      }
      return;
    }
    if(Math.abs(drop)<2.5) {
      this.baseline+=0.12*(pitch-this.baseline);
    } else if(now-this.neutral<120 || drop<0) {
      this.resetNod();
    } else if(drop>=trigger-0.05 && now-this.reviewAt>=240) {
      this.down=now;this.dipSamples=1;
    }
  }
  private detectTilt(pitch:number,roll:number,now:number) {
    const setting=this.tiltReference;
    const relative=roll-this.rollZero;
    const magnitude=Math.abs(relative);
    const right=relative<0;
    const slope=Math.abs(pitch-(setting?.pitch??0));
    if(this.turnStart || now<this.ignoreUntil || (this.reviewAt && !this.trial) || slope>13) {
      this.resetTilt();return;
    }
    if(magnitude<4.5) {
      this.tiltSince=this.tiltSide=0;
      if(!this.levelSince || Math.abs(roll-this.levelAnchor)>1.2) {
        this.levelSince=now;this.levelAnchor=roll;
      }
      if(now-this.levelSince>=120)this.tiltReady=true;
      // A slow lean can stay near level for seconds. Never integrate its motion into zero.
      // Use the stationary window's anchor, not the latest moving frame.
      if(!this.origin && !setting && now-this.levelSince>=560 && Math.abs(roll-this.levelAnchor)<0.25 &&
          Math.abs(this.levelAnchor)<=4.1)this.rollZero=this.levelAnchor;
      return;
    }
    this.levelSince=0;
    if(!this.tiltReady)return;
    const side=Math.sign(relative);
    const threshold=this.degrees(right?'next':'previous');
    const hysteresis=this.tiltSide===side?1.2:0;
    if(magnitude<threshold-0.05-hysteresis || magnitude>38 ||
       magnitude<(right || this.leftSetting?slope:slope*1.45)) {
      this.tiltSince=this.tiltSide=0;
      return;
    }
    if(this.tiltSide!==side) {this.tiltSince=now;this.tiltSide=side;return;}
    if(now-this.tiltSince>=(right?200:300)) {
      this.resetTilt();
      this.perform(right?'next':'previous');
    }
  }
  private sample(a:SensorAxes) {
    const delta=Date.now()-this.last;
    const now=Date.now(), raw=vector(a), n=length(raw);
    const reliable=n>=7.8 && n<=11.8;
    if (now-this.last>(this.calibrating?700:420) || now<this.last || !reliable) {
      this.window=undefined;
      this.stable=undefined;this.fine?.reset();
      this.resetNod();this.resetTilt();this.raised=this.levelForUp=0;
      this.armed=false;
    }
    this.last=now;
    if (!reliable) {
      if(this.calibrating)this.show('加速度模长 '+n.toFixed(2)+' · 等待稳定\n请保持静止');
      return;
    }
    const v=normalize(raw);
    if(this.zeroing){this.collectZero(v,n,now);return;}
    if(this.calibrating && !this.fine){this.learn(v,now);return;}
    const p=this.profile;
    if(!p)return;
    const {flat,up}=this.origin??p;
    const c=dot(flat,v);
    const axis=normalize(up.map((x,i)=>x-flat[i]*dot(flat,up)));
    const pitch=dot(axis,v);
    const deg=Math.atan2(pitch,c)*180/Math.PI;
    // The plane spanned by level and raised gravity is the pitch plane.
    const polarity=(p.left || 1)*(this.reverse?-1:1);
    const roll=Math.atan2(dot(cross(axis,flat),v)*polarity,c)*180/Math.PI;
    if(this.fine) {
      const update=this.fine.sample(deg,roll,now);
      if(update)this.advance(update);
      return;
    }
    if(this.trial) {
      const lean=roll-this.rollZero;
      const turn=this.yaw ? '转头 '+(this.yawAngle*p.left>=0?'左':'右')+Math.abs(this.yawAngle).toFixed(1)+'°' : '转脸未启用';
      this.show((deg>=0?'抬头 ':'低头 ')+Math.abs(deg).toFixed(1)+'°  /  '+turn+'\n'+
        (lean>=0?'左歪 ':'右歪 ')+Math.abs(lean).toFixed(1)+'° / '+this.rounded(lean>=0?'previous':'next')+'° · 相对起始');
    }
    this.detectNod(deg,roll,now,delta);
    this.detectTilt(deg,roll,now);
    const straight=c>0.72 && Math.abs(pitch)>0.82*Math.sqrt(Math.max(0,1-c*c));
    if(aligned(flat,v)) {
      if(!this.levelForUp)this.levelForUp=now;
      if(now-this.levelForUp>=120)this.armed=true;
    } else this.levelForUp=0;
    const raisedEnough=this.manual.up===undefined ? pitch>Math.max(0.19,dot(up,axis)*0.60) : deg>=this.manual.up-0.05;
    if (this.armed && straight && raisedEnough) {
      if(!this.raised)this.raised=now;
      else if (now-this.raised>=230) {this.armed=false;this.perform('up');}
    } else this.raised=0;
  }
  input(event:IMUEvent) {
    this.stream?.input(event);
  }
  private gyro(g:IMUComponent) {
    if(this.fine)return;
    if(g && g.accuracy!=='unreliable' && vector(g).every(Number.isFinite) && Number.isFinite(g.timestampUs)) {
      const now=Date.now();
      this.gyroAt=now;
      this.speed=length(vector(g));
      if(!this.hasGyro){this.hasGyro=true;if(this.profile)this.describe();}
      const dt=(g.timestampUs-this.lastGyro)/1e6;
      const same=this.clock===g.clockId && this.lastGyro>0;
      const good=same && dt>0 && dt<0.16;
      this.clock=g.clockId;
      this.lastGyro=g.timestampUs;
      if(this.zeroing) {
        if(this.speed>0.12)this.window=undefined;
        return;
      }
      if(this.turning) {
        this.learnTurn(vector(g),same?dt:0,now);
        return;
      }
      if(this.trial && this.profile && good) {
        const rate=dot(vector(g),this.origin?.flat??this.profile.flat);
        if(Math.abs(rate)>0.035)this.yawAngle+=rate*dt*180/Math.PI;
      }
      if(!good)this.resetTurn();
      else if(this.profile?.left)this.rotation(vector(g),dt);
    }

  }
  private rotation(g:Vec,dt:number) {
    const now=Date.now(), flat=this.origin?.flat ?? this.profile?.flat ?? this.flat;
    if(!flat || now<this.ignoreUntil || now-this.last>350 || !Number.isFinite(length(g)))return;
    const rate=dot(g,flat);
    if(!this.turnStart) {
      if(Math.abs(rate)<0.85 || Math.abs(rate)<length(g)*0.8)return;
      this.turnStart=now;
      this.resetNod();this.resetTilt();
    }
    this.turn+=rate*dt;
    if(Math.abs(this.turn)>Math.abs(this.peak))this.peak=this.turn;
    const age=now-this.turnStart, amplitude=Math.abs(this.peak);
    if(age>1400 || amplitude>1.2 || Math.abs(rate)>7) {
      this.resetTurn();this.ignoreUntil=now+550;return;
    }
    // A deliberate left excursion cancels early. Right needs a return to centre.
    const left=this.profile?.left===Math.sign(this.peak);
    const threshold=this.degrees(left?'left':'right')*Math.PI/180;
    if(amplitude>=threshold && age>=100 && (left || (age>=260 && Math.abs(this.turn)<0.14))) {
      this.resetTurn();
      this.ignoreUntil=now+1100;
      this.perform(left?'left':'right');
    } else if(amplitude<threshold && Math.abs(this.turn)<0.06 && age>180)this.resetTurn();
  }
}
