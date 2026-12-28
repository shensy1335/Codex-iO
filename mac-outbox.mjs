import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync,lstatSync,unlinkSync,readdirSync} from 'node:fs';
import {join} from 'node:path';

const day=86400000;
const active=new Set(['waiting','writing','queued']);
const accepted=new Set([...active,'delivered','steered','unknown','expired']);
const receipt=r=>({operationId:r.id,state:r.state==='writing'?'writing':r.state,at:r.at});
const digest=(thread,text,turn)=>createHash('sha256').update(JSON.stringify([thread,text,turn??null])).digest('hex');

// One Mac bridge owns this directory. Persist the write boundary *before* a
// non-idempotent Codex RPC. Only waiting records can ever be sent by a worker.
export function openOutbox({directory,attempt,now=Date.now,every=3500}){
  mkdirSync(directory,{mode:0o700,recursive:true});
  const stat=lstatSync(directory);
  if(!stat.isDirectory() || (stat.mode&0o077) || stat.uid!==process.getuid())throw Error('待发目录权限不正确');
  const file=join(directory,'messages.json');
  for(const name of readdirSync(directory))if(/^\.write-[a-f0-9-]{36}$/.test(name))unlinkSync(join(directory,name));
  let rows=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
  const busy=new Map();
  let stopped=false,timer;
  function save(next){
    const temp=join(directory,'.write-'+randomUUID());
    try{
      writeFileSync(temp,JSON.stringify(next),{flag:'wx',mode:0o600,flush:true});
      renameSync(temp,file);
      rows=next;
    }finally{if(existsSync(temp))unlinkSync(temp);}
  }
  function change(id,state,extras={}){
    const old=rows.find(r=>r.id===id);
    if(!old)return;
    const updated={...old,state,...extras};
    if(state!=='waiting')delete updated.text;
    save(rows.map(r=>r===old?updated:r));
    return updated;
  }
  function prune(){
    const cutoff=now()-day;
    const next=rows.filter(r=>r.at>=cutoff-day || busy.has(r.thread)).map(r=>{
      if(r.at>=cutoff||busy.has(r.thread)||!active.has(r.state))return r;
      const {text,...rest}=r;
      return {...rest,state:r.state==='waiting'?'expired':'unknown'};
    });
    if(next.length!==rows.length || next.some((r,i)=>r!==rows[i]))save(next);
  }
  for(const r of rows){
    if(!accepted.has(r.state) || typeof r.thread!=='string' || !Number.isFinite(r.at) ||
      (r.state==='waiting' && (typeof r.text!=='string'||!r.text || r.key!==digest(r.thread,r.text,r.turn))))throw Error('待发记录损坏，已停止');
    if(r.state==='writing')change(r.id,'unknown');
  }
  prune();
  function accept(id,thread,text,turn,summary=true){
    const key=digest(thread,text,turn);
    const old=rows.find(r=>r.id===id);
    if(old){
      if(old.key!==key || old.thread!==thread)throw Error('重复操作与原任务不符');
      return receipt(old);
    }
    prune();
    if(stopped || rows.filter(r=>active.has(r.state)).length>=32)throw Error('Mac 待发箱暂不可用，草稿已保留');
    const record={id,thread,turn,text,key,summary,at:now(),state:'waiting'};
    save([...rows,record]);

    return receipt(record);
  }
  function drain(thread){
    if(stopped)return Promise.resolve();
    if(busy.has(thread))return busy.get(thread);
    const item=rows.find(r=>r.thread===thread && active.has(r.state));
    if(!item || item.state!=='waiting')return Promise.resolve();
    const run=Promise.resolve().then(async()=>{
      let writing=false;
      const start=()=>{
        if(stopped || item.at<now()-day)throw Error('待发任务已停止');
        if(!writing){change(item.id,'writing');writing=true;}
      };
      try{
        const result=await attempt(item,start,()=>!stopped);
        if(result?.rejected){
          change(item.id,'waiting',{text:item.text,queueOnly:true});
          return;
        }
        if(!writing)return;
        if(result?.steered && result.turnId===item.turn)change(item.id,'steered');
        else if(result?.queued && result.queuedSubmissionId)change(item.id,'queued');
        else change(item.id,'unknown');
      }catch{
        // Read errors and an unavailable queue are safe to retry. A write
        // followed by a lost response is never retried, including after reboot.
        if(writing)change(item.id,'unknown');
      }
    }).catch(()=>{}).finally(()=>busy.delete(thread));
    busy.set(thread,run);
    return run;
  }
  function observe(thread,turns){
    const item=rows.find(r=>r.thread===thread && r.state==='queued');
    if(!item)return;
    if(turns.some(t=>t.clientTurnId===item.id || t.items?.some(i=>i.type==='userMessage' && i.clientId===item.id)))
      change(item.id,'delivered');
  }
  async function cycle(){
    if(stopped)return;
    prune();
    for(const thread of new Set(rows.filter(r=>active.has(r.state)).map(r=>r.thread))){
      if(stopped)return;
      const first=rows.find(r=>r.thread===thread && active.has(r.state));
      if(first?.state==='queued'){
        // Check actual user items. An empty queue alone is not a receipt.
        try{observe(thread,await attempt(first));}catch{}
      }
      await drain(thread);
    }
  }
  return {
    accept,drain,observe,cycle,
    list(thread){return rows.filter(r=>r.thread===thread && (active.has(r.state) || r.at>now()-day)).slice(-64).map(receipt);},
    get(thread,id){const r=rows.find(x=>x.id===id&&x.thread===thread);return r && receipt(r);},
    start(){
      let checking=false;
      const pump=async()=>{if(!checking){checking=true;try{await cycle();}catch{}finally{checking=false;}}};
      timer=setInterval(pump,every);timer.unref();void pump();
    },
    async close(){stopped=true;clearInterval(timer);await Promise.allSettled([...busy.values()]);},
  };
}
