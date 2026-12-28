import { sensors, timers, type IMUComponent, type IMULease, type IMUEvent, type SensorSubscription, type SensorAxes } from 'rapp';

const descriptions: Record<string,string> = {
  OK:'已收到眼镜三轴数据 · 权限可用',
  NO_DEVICE:'未找到眼镜 · 请在雷鸟 AI 重连',
  PERMISSION_DENIED:'传感器未获授权 · 请检查小程序权限',
  PERMISSION_NOT_GRANTED:'宿主未向本应用开放此接口',
  METHOD_NOT_FOUND:'雷鸟 AI 缺少此接口 · 请检查版本',
  UNAVAILABLE:'当前运动接口或后端不可用',
  NO_HANDLE:'普通接口未返回传感器',
  INTERRUPTED:'头控已中断 · 请重连后再检测',
  UNSUPPORTED:'当前宿主不支持此功能',
  INVALID_ARGUMENT:'宿主不接受当前采样参数',
  TARGET_UNAVAILABLE:'眼镜当前不可用 · 请检查连接',
  HOST_ERROR:'雷鸟 AI 执行失败',
  TIMEOUT:'宿主未响应 · 请保持前台后重试',
  NO_DATA:'已订阅但未收到眼镜数据',
  INVALID_DATA:'收到的数据没有有效三轴读数',
  HIDDEN:'请在前台打开眼镜界面',
  CANCELLED:'检测已取消',
  RESOURCE_LIMIT:'传感器资源被占用',
  TYPE_ERROR:'接口与当前宿主不兼容',
  UNKNOWN:'未识别的宿主错误',
};
export type Step = 'SCENE'|'API'|'IMU'|'OPEN'|'WATCH'|'DATA'|'STORE';
const steps = {SCENE:'镜片界面',API:'传感器接口',IMU:'原始运动',OPEN:'查询眼镜',WATCH:'订阅',DATA:'采样',STORE:'读取校准'};
export function codeOf(e:unknown) {
  const err=e as {code?:unknown;message?:unknown;name?:unknown};
  const detail = [err?.code,err?.message,err?.name,typeof e==='string'?e:''].join(' ').toUpperCase();
  return Object.keys(descriptions).sort((a,b)=>b.length-a.length).find(k=>k!=='OK' && detail.includes(k)) ||
    (/TYPEERROR/.test(detail)?'TYPE_ERROR':/NOTALLOWEDERROR|拒绝授权/.test(detail)?'PERMISSION_DENIED':'UNKNOWN');
}
export function explain(step:Step,code:string) {
  return code==='OK' ? descriptions.OK : steps[step]+' · '+code+' · '+descriptions[code];
}
export function usable(a?:SensorAxes) {
  return !!a && [a.x,a.y,a.z].every(Number.isFinite) && a.x*a.x+a.y*a.y+a.z*a.z>0;
}

type Frame = (a?:SensorAxes,gyro?:IMUComponent)=>void;
type Status = (step:Step,code:string)=>void;
function blocked(code:string) {
  return ['PERMISSION_DENIED','PERMISSION_NOT_GRANTED','CANCELLED','NO_DEVICE'].includes(code);
}

// Both the hardware check and the controller must select the same glasses stream.
export class GlassesMotion {
  private stopped=false;
  private lease?: IMULease;
  private sub?: SensorSubscription;
  private off?:()=>void;
  step:Step='API';
  raw='NOT_CHECKED';
  frame='';
  constructor(private receive:Frame,private fail:Status){}
  private releaseRaw() {
    try {this.off?.();}catch{/* disconnected */}
    this.off=undefined;
    const lease=this.lease;
    this.lease=undefined;
    try {void lease?.stop()?.catch(()=>undefined);}catch{/* disconnected */}
  }
  stop() {
    this.stopped=true;
    this.releaseRaw();
    try {this.sub?.cancel();}catch{/* disconnected */}
    this.sub=undefined;
  }
  input(event:IMUEvent) {
    if(this.stopped || !this.lease || event.streamId!==this.lease.streamId)return;
    this.receive(event.accelerometer,event.gyroscope);
  }
  private async openRaw() {
    this.step='IMU';
    const imu=sensors.imu;
    if(typeof imu?.capabilities!=='function' || typeof imu.start!=='function'){
      this.raw='METHOD_NOT_FOUND';return;
    }
    const caps=await imu.capabilities({target:'glasses'});
    if(this.stopped)return;
    if(!caps?.available || caps.source!=='physical'){
      this.raw=caps?.source==='simulated'?'SIMULATED':'UNAVAILABLE';return;
    }
    if(!caps.components?.includes('accelerometer')){this.raw='NO_ACCEL';return;}
    const frame=caps.coordinateFrames?.includes('device')?'device':
      caps.coordinateFrames?.includes('sensor')?'sensor':undefined;
    if(!frame){this.raw='NO_FRAME';return;}
    const hz=Math.min(caps.maxFrequencyHz,Math.max(25,caps.minFrequencyHz));
    const frequency=Number.isFinite(hz) && hz>0 ? {frequencyHz:hz} : {};
    const gyro=caps.components.includes('gyroscope');
    // Only retry a supported subset if the combined request is not supported.
    for(const withGyro of gyro?[true,false]:[false]) {
      if(this.stopped)return;
      let lease:IMULease;
      try {
        lease=await imu.start({target:'glasses',coordinateFrame:frame,...frequency,
          components:withGyro?['accelerometer','gyroscope']:['accelerometer']});
      } catch(e) {
        if(withGyro && ['UNAVAILABLE','INVALID_ARGUMENT','UNSUPPORTED'].includes(codeOf(e)))continue;
        throw e;
      }
      if(this.stopped || lease?.source!=='physical' || lease.target!=='glasses'){
        this.raw='UNAVAILABLE';await lease?.stop();return;
      }
      this.lease=lease;
      this.frame='imu:'+caps.mountingProfileId+(frame==='device'?'':':sensor');
      this.raw=(frame==='device'?'DEVICE_':'SENSOR_')+(withGyro?'AG':'A');
      if(typeof imu.onStopped==='function'){
        this.off=imu.onStopped(event=>{
          if(!this.stopped && this.lease===lease && event.streamId===lease.streamId)
            this.fail('IMU','INTERRUPTED');
        });
      }
      return;
    }
  }
  async open() {
    try {
      if(typeof sensors==='undefined' || !sensors){this.fail('API','METHOD_NOT_FOUND');return;}
      try {await this.openRaw();}
      catch(e) {
        if(this.stopped)return;
        this.releaseRaw();
        this.raw=codeOf(e);
        if(blocked(this.raw)) {this.fail('IMU',this.raw);return;}
      }
      if(this.stopped)return;
      if(!this.lease){
        this.step='OPEN';
        if(typeof sensors.deviceMotion!=='function'){this.fail(this.step,'METHOD_NOT_FOUND');return;}
        const motion=await sensors.deviceMotion({kind:'glasses'});
        if(this.stopped)return;
        if(!motion){this.fail(this.step,'NO_HANDLE');return;}
        this.step='WATCH';
        if(typeof motion.watch!=='function'){this.fail(this.step,'METHOD_NOT_FOUND');return;}
        this.frame='motion';
        const sub=await motion.watch(data=>{
          if(!this.stopped)this.receive(data?.acceleration);
        },250);
        if(this.stopped){sub.cancel();return;}
        this.sub=sub;
      }
      this.step='DATA';
    }catch(e){if(!this.stopped)this.fail(this.step,codeOf(e));}
  }
}

const rawLabels:Record<string,string>={
  DEVICE_A:'设备坐标 · 加速度', SENSOR_A:'传感器坐标 · 加速度',
  DEVICE_AG:'设备坐标 · 加速度和陀螺仪', SENSOR_AG:'传感器坐标 · 加速度和陀螺仪',
  NO_ACCEL:'未开放加速度',NO_FRAME:'未给坐标系',SIMULATED:'模拟数据，已忽略',
  UNAVAILABLE:'不可用',METHOD_NOT_FOUND:'无此接口',NOT_CHECKED:'未查询'
};
export function rawLabel(raw:string) {return 'IMU '+(rawLabels[raw]??raw);}

export class MotionCheck {
  private abort?:()=>void;
  private stream?:GlassesMotion;
  get busy(){return !!this.abort;}
  cancel(){this.abort?.();}
  input(e:IMUEvent){this.stream?.input(e);}
  async run(done:(stage:Step,code:string,raw:string,gyro:boolean)=>void) {
    if(this.busy)return;
    let timer:ReturnType<typeof timers.setTimeout>|undefined;
    let ended=false, frames=0, gyroFrames=0, seen=false;
    const finish=(step:Step,code:string)=>{
      if(ended)return;
      ended=true;
      this.abort=undefined;
      timers.clearTimeout(timer);
      stream.stop();
      this.stream=undefined;
      done(step,code,stream.raw,gyroFrames>=2);
    };
    const stream=new GlassesMotion((a,g)=>{
      if(ended)return;
      seen=true;
      if(g && g.accuracy!=='unreliable' && [g.x,g.y,g.z].every(Number.isFinite))gyroFrames++;
      if(usable(a))frames++;
      if(frames>=2 && (!stream.raw.endsWith('_AG') || gyroFrames>=2))finish('DATA','OK');
    },finish);
    this.stream=stream;
    this.abort=()=>finish(stream.step,'CANCELLED');
    timer=timers.setTimeout(()=>finish(stream.step,'TIMEOUT'),20000);
    await stream.open();
    if(ended)return;
    timers.clearTimeout(timer);
    timer=timers.setTimeout(()=>finish('DATA',frames>=2?'OK':!seen?'NO_DATA':frames===0?'INVALID_DATA':'TIMEOUT'),4500);
  }
}
