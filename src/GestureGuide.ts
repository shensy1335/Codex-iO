export type GuideKind='leftTilt'|'right'|'nod';
export type TiltSetting={zero:number; pitch:number; reverse:boolean; threshold:number};
export type Tuning={leftTilt?:TiltSetting; right?:TiltSetting; nod?:number; leftTurn?:number; rightTurn?:number};
const within=(v:number,min:number,max:number)=>Number.isFinite(v)&&v>=min&&v<=max;
export function tuning(profile?:Tuning):Tuning {
  const tilt=(t?:TiltSetting)=>t && within(t.zero,-10,10) && within(t.pitch,-15,15) &&
    typeof t.reverse==='boolean' && within(t.threshold,5.5,10) ? t : undefined;
  const turn=(v?:number)=>v!==undefined && within(v,15,32)?v:undefined;
  const nod=profile?.nod;
  return {
    leftTilt:tilt(profile?.leftTilt), right:tilt(profile?.right),
    leftTurn:turn(profile?.leftTurn), rightTurn:turn(profile?.rightTurn),
    nod:nod!==undefined && within(nod,5.5,12) ? nod : undefined,
  };
}

// Capture a stable reference, a comfortable excursion, then a deliberate return.
// Changing direction or losing frames discards the in-progress hold, never the saved values.
export class GestureGuide {
  private step=1;
  private start=0;
  private anchor=0;
  private other=0;
  private level=0;
  private straight=0;
  private peak=0;
  private frames=0;
  private sum=0;
  private sumOther=0;
  get name(){return this.kind==='nod'?'点头':this.kind==='right'?'右歪':'左歪';}
  get action(){return this.kind==='nod'?'自然低头':this.kind==='right'?'右耳靠向右肩':'左耳靠向左肩';}
  constructor(readonly kind:GuideKind, private reverse:boolean,
              private show:(text:string,force?:boolean)=>void) {}
  reset(){this.start=this.frames=this.sum=this.sumOther=0;}
  private stable(value:number,other:number,now:number,target:number){
    if(!this.start || Math.abs(value-this.anchor)>1.6 || Math.abs(other-this.other)>2.5) {
      this.reset();this.start=now;this.anchor=value;this.other=other;
    }
    this.frames++;this.sum+=value;this.sumOther+=other;
    return Math.min(100,Math.floor((now-this.start)*100/target));
  }
  sample(pitch:number,roll:number,now:number):Tuning|undefined {
    const tilt=this.kind!=='nod', axis=tilt?roll:pitch, other=tilt?pitch:roll;
    const action=this.action;
    if(this.step===1) {
      if(Math.abs(roll)>10 || Math.abs(pitch)>15) {
        this.reset();this.show('面向正前方\n请回到自然平视姿势');return;
      }
      const progress=this.stable(axis,other,now,520);
      this.show('自然平视 · '+progress+'%\n'+this.name+'起点 '+axis.toFixed(1)+'°');
      if(progress===100) {
        this.level=this.sum/this.frames;this.straight=this.sumOther/this.frames;
        this.step=2;this.reset();this.show(action+(tilt?'\n慢慢歪到舒服的位置，停稳':'\n到舒服的位置稍停'),true);
      }
      return;
    }
    const delta=this.kind==='leftTilt'?axis-this.level:this.level-axis, drift=Math.abs(other-this.straight);
    const live=(tilt?this.name+' ':'低头 ')+delta.toFixed(1)+'°';
    if(this.step===2) {
      let hint='';
      if(delta< -4)hint=tilt?'方向相反 · 请检查歪头方向':'请低头，不要抬头';
      else if(delta<5.95)hint='再多一点 · 至少 6°';
      else if(delta>28)hint='幅度太大 · 放松一点';
      else if(drift>(tilt?Math.min(delta,10):6) || (!tilt && Math.abs(roll)>8))
        hint=tilt?'头别低，'+action:'请直着点头，不要歪头';
      if(hint){this.reset();this.show(live+'\n'+hint);return;}
      const progress=this.stable(delta,other,now,tilt?320:160);
      // During a slow excursion the first few frames above 6° are not the held pose.
      // Don't accept a window with a consistent outward drift as the final angle.
      if(tilt && progress===100 && Math.abs(delta-this.anchor)>0.3 &&
         Math.abs(this.sum/this.frames-this.anchor)>0.14) {
        this.reset();this.show(live+'\n到舒服的位置停稳');return;
      }
      this.show(live+'\n保持 · '+progress+'%');
      if(progress===100) {
        this.peak=this.sum/this.frames;
        this.step=3;this.reset();this.show('请慢慢回正\n已测 '+this.peak.toFixed(1)+'°',true);
      }
      return;
    }
    if(Math.abs(delta)>3 || drift>5){
      this.reset();this.show('请回正 · '+live+'\n回到起点 3° 内');return;
    }
    const progress=this.stable(delta,other,now,160);
    this.show('回正 · '+progress+'%\n已测 '+this.peak.toFixed(1)+'°');
    if(progress<100)return;
    const threshold=Math.max(5.5,Math.min(tilt?10:12,Math.round(this.peak*7.5)/10));
    if(!tilt)return {nod:threshold};
    const setting={zero:this.level,pitch:this.straight,reverse:this.reverse,threshold};
    return this.kind==='leftTilt'?{leftTilt:setting}:{right:setting};
  }
}
