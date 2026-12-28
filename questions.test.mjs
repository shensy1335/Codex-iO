// Real loopback WSS with a synthetic App Server, synthetic prompts and in-memory receipts only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs/promises';
import WebSocket from 'ws';
import { createBridgeServer } from './bridge-server.mjs';

const threadId='qa-a', turnId='turn-A', itemId='call_qa';
const questions=[
  {title:'选择通道',options:['电压','电流','<原文> “转义”\n第二行']},
  {title:'选择频率',options:['10 Hz','20 Hz']},
];
const item=()=>({type:'agentMessage',id:itemId,text:'',questions:structuredClone(questions),delivery:'async'});
const read={op:'read',threadId,choices:true};
const answer=(menu,choices=[2,0])=>({op:'answer',threadId,questionId:menu.id,expectedTurnId:menu.turnId,choices,route:menu.queued?'queue':'direct'});
function verifyInput(params) {
  assert.equal(params.threadId,threadId);
  assert.match(params.clientUserMessageId,/^[a-f0-9-]{36}$/);
  assert.equal(params.input.length,1);
  const [{type,text,text_elements}]=params.input;
  assert.equal(type,'text');
  assert.deepEqual(text_elements,[]);
  const match=/^<send_user_message_question_reply>\n([^<>]+)\n<\/send_user_message_question_reply>$/u.exec(text);
  assert.ok(match,'one structured question reply without additional text or raw markup');
  assert.deepEqual(JSON.parse(match[1]),questions.map((q,i)=>({
    questionItemId:JSON.stringify(['request_user_input_async',itemId,i]),answer:q.options[i?0:2],
  })));
}

async function fixture(t) {
  const fake={
    status:{type:'active',activeFlags:[]}, turn:{id:turnId,status:'inProgress',completedAt:null,items:[item()]},
    queue:[], writes:[], native:undefined, remoteItems:undefined,
    inputPrompt(tid,id){if(tid===threadId && id===turnId)return this.native;},
    async answerInput(...args){this.writes.push(['native',args]);return this.acceptNative??true;},
    async call(method,params){
      switch(method){
        case 'thread/list':return {data:[{id:threadId,name:'模拟甲'},{id:'qa-b',name:'模拟乙'}]};
        case 'thread/read':return {thread:{id:params.threadId,status:this.status,path:this.path}};
        case 'thread/turns/list':return {data:[this.turn]};
        case 'thread/queue/list':
          if(this.queueUnavailable)throw Error('unavailable');
          return {data:this.queue};
        case 'thread/items/list':
          if(this.noItems)throw Error('not available');
          assert.equal(params.sortDirection,'desc');
          return {data:(this.remoteItems??this.turn.items.toReversed()).map(row=>({turnId:this.turn.id,item:row}))};
        case 'thread/queue/add':
        case 'turn/steer':
          this.writes.push([method,params]);
          await this.beforeReceipt?.();
          if(this.error)throw this.error;
          if(this.mismatch)return {turnId:'wrong',queuedSubmission:{id:'x',clientUserMessageId:'wrong'}};
          return method==='thread/queue/add'?{queuedSubmission:{id:'q-1',clientUserMessageId:params.clientUserMessageId}}:{turnId:params.expectedTurnId};
        default:throw Error('unexpected method '+method);
      }
    },
  };
  const server=await createBridgeServer(fake,{delivery:'queue',onePage:true});
  assert.match(server.url,/^wss:\/\/127\.0\.0\.1:\d+\/codex$/);
  const clients=[];
  t.after(async()=>{for(const s of clients)s.terminate();await server.close();});
  async function connect(){
    const ws=new WebSocket(server.url,{ca:server.certificate,handshakeTimeout:3000});
    clients.push(ws);
    await once(ws,'open');
    let seq=0;
    async function rpc(body){
      const id=++seq;
      const pending=once(ws,'message',{signal:AbortSignal.timeout(3500)});
      ws.send(JSON.stringify({...body,id}));
      const response=JSON.parse((await pending)[0]);
      assert.equal(response.id,id);
      return response;
    }
    assert.equal((await rpc({op:'pair',token:server.token})).result.questionMenu,true);
    assert.equal((await rpc({op:'list'})).result.length,2);
    return rpc;
  }
  return {fake,connect,req:await connect()};
}
const prompt=async req=>(await req(read)).result.prompt;
const rejected=async (req,body)=>assert.ok((await req(body)).error,'invalid response must be rejected');

test('眼镜问答 · 多题原文精确投递，不附摘要提示，重复确认幂等',async t=>{
  const {req,fake}=await fixture(t);
  const menu=await prompt(req);
  assert.deepEqual(menu.questions,questions);
  const body={...answer(menu),text:'来自客户端的伪造选项',answer:'ignored'};
  const reply=await req(body);
  assert.deepEqual(reply.result,{answered:true,questionId:menu.id,queued:false});
  assert.equal(fake.writes[0][0],'turn/steer');
  assert.equal(fake.writes[0][1].expectedTurnId,turnId);
  verifyInput(fake.writes[0][1]);
  assert.deepEqual((await req(body)).result,reply.result);
  await rejected(req,answer(menu,[1,0]));
  assert.equal(await prompt(req),undefined);
  assert.equal(fake.writes.length,1);
});

test('眼镜问答 · 未获取选项的客户端、跨会话、换轮次或非法索引不能投递',async t=>{
  const {req,fake,connect}=await fixture(t);
  const other=await connect(), menu=await prompt(req), body=answer(menu);
  await rejected(other,body);
  assert.equal((await other({...read,choices:false})).result.prompt,undefined);
  await rejected(other,body);
  for(const choices of [[],[0],[0,1,0],[-1,1],[3,0],[0,2],[0.5,1],[0,'0'],[0,null],null,{}]){
    await rejected(req,{...body,choices});
  }
  for(const change of [{threadId:'qa-b'},{threadId:'not-listed'},{expectedTurnId:'old'},{questionId:'bad'},{route:'queue'}]){
    await rejected(req,{...body,...change});
  }
  await req({op:'list'});
  await rejected(req,body);
  assert.deepEqual(fake.writes,[]);
});

test('眼镜问答 · 未选择前已答、改题、轮次结束、转审批或查不到原题均拒绝',async t=>{
  const {req,fake}=await fixture(t);
  const body=answer(await prompt(req));
  fake.remoteItems=[{type:'userMessage',content:[]},item()];
  await rejected(req,body);
  fake.remoteItems=undefined;
  fake.turn.items[0].questions[0].options.reverse();
  await rejected(req,body);
  fake.turn.items=[item()];
  fake.status.activeFlags=['waitingOnApproval'];
  await rejected(req,body);
  fake.status.activeFlags=[];
  fake.turn.completedAt=Date.now();
  await rejected(req,body);
  fake.turn.completedAt=null;
  fake.noItems=true;
  await rejected(req,body);
  fake.noItems=false;
  fake.turn.id='new-turn';
  await rejected(req,body);
  assert.deepEqual(fake.writes,[]);
});

test('眼镜问答 · 审批、口令、自由输入、重复选项及纯文字均不生成可操作菜单',async t=>{
  const {req,fake}=await fixture(t);
  fake.status.activeFlags=['waitingOnApproval','waitingOnUserInput'];
  fake.native={id:'native',turnId,questions};
  assert.equal(await prompt(req),undefined);
  fake.native=undefined;
  fake.status.activeFlags=[];
  for(const qs of [null,[],[{title:'代码',options:null}],[{...questions[0],isSecret:true}],
    [{title:'无选项',options:[]}],[{title:'选',options:['a','a']}]]){
    fake.turn.items=[{...item(),questions:qs,text:'请选择 1. 接受 2. 拒绝'}];
    assert.equal(await prompt(req),undefined);
  }
  assert.deepEqual(fake.writes,[]);
});

test('眼镜问答 · 两台设备并发按下同一组选择只触发一次投递',{timeout:7000},async t=>{
  const {req,fake,connect}=await fixture(t);
  const second=await connect(), firstMenu=await prompt(req), secondMenu=await prompt(second);
  assert.equal(firstMenu.id,secondMenu.id);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  fake.beforeReceipt=()=>{entered.resolve();return release.promise;};
  const first=req(answer(firstMenu));
  await entered.promise;
  const concurrent=second(answer(secondMenu));
  await new Promise(resolve=>setTimeout(resolve,25));
  release.resolve();
  const [a,b]=await Promise.all([first,concurrent]);
  assert.equal(a.result.answered,true);
  assert.deepEqual(b.result,a.result);
  assert.equal(fake.writes.length,1);
});

test('眼镜问答 · 原生请求只交由原连接回答，禁止回退到插话或排队',async t=>{
  const {req,fake}=await fixture(t);
  fake.turn.items=[];
  fake.status.activeFlags=['waitingOnUserInput'];
  fake.native={id:'native-1',turnId,questions};
  const menu=await prompt(req);
  assert.deepEqual(menu,fake.native);
  assert.equal((await req(answer(menu))).result.answered,true);
  assert.deepEqual(fake.writes,[['native',[threadId,turnId,'native-1',[2,0]]]]);
  fake.native={id:'native-2',turnId,questions};
  const stale=answer(await prompt(req));
  fake.native=undefined;
  await rejected(req,stale);
  assert.equal(fake.writes.length,1);
});

// Model the lifecycle tail read by task-status.mjs in memory. No personal file
// is opened and nothing is written to disk.
function detached(t,fake){
  fake.status={type:'notLoaded'};
  fake.turn.status='interrupted';
  fake.path='memory-only.jsonl';
  const bytes=Buffer.from(['task_started','item_completed'].map(type=>JSON.stringify({
    type:'event_msg',timestamp:new Date().toISOString(),payload:{type,turn_id:turnId,item:item()},
  })).join('\n'));
  const mock=t.mock.method(fs,'open',async (path,flags)=>{
    assert.equal(path,fake.path); assert.equal(flags,'r');
    return {stat:async()=>({size:bytes.length,mtimeMs:Date.now()}),close:async()=>{},
      read:async out=>({bytesRead:bytes.copy(out)})};
  });
  syncBuiltinESMExports();
  t.after(()=>{ mock.mock.restore(); syncBuiltinESMExports(); });
}

test('眼镜问答 · 独立进程不将选择题答案排到等待回答的轮次之后',async t=>{
  const {req,fake}=await fixture(t);detached(t,fake);
  for(const rows of [[],[{id:'another'}]]){
    fake.queue=rows;
    const menu=await prompt(req);assert.match(menu.blocked,/Mac 原提问/);
    for(const route of ['queue','direct'])await rejected(req,{...answer(menu),route});
  }
  assert.deepEqual(fake.writes,[]);
});
test('眼镜问答 · 提交途中换为独立进程，不允许改投队列',async t=>{
  const {req,fake}=await fixture(t);const body=answer(await prompt(req));
  detached(t,fake);await rejected(req,body);assert.deepEqual(fake.writes,[]);
});
test('眼镜问答 · 插话回执未知，重试或重连均不可重复提交',async t=>{
  const {req,fake,connect}=await fixture(t);
  fake.error=Error('lost acknowledgement');
  const body=answer(await prompt(req));
  const reply=await req(body);
  assert.equal(reply.uncertain,true);
  await rejected(req,body);
  const fresh=await connect();
  assert.ok((await prompt(fresh)).blocked);
  await rejected(fresh,body);
  assert.equal(fake.writes.length,1);
});

for (const lost of [false,true]) test('眼镜问答 · 原生 RPC 只交付原标签和原请求 ID，'+(lost?'断管不重发':'成功不重发'),async t=>{
  const {createInputRequests}=await import('./request-input.mjs');
  const {req,fake}=await fixture(t);
  const pipe=[];
  const registry=createInputRequests((body,done)=>{
    pipe.push(JSON.parse(JSON.stringify(body)));
    done?.(lost?Error('mock broken pipe'):undefined);
  });
  t.after(()=>registry.close());
  fake.inputPrompt=registry.inputPrompt;
  fake.answerInput=registry.answerInput;
  fake.turn.items=[];
  fake.status.activeFlags=['waitingOnUserInput'];
  const request={method:'item/tool/requestUserInput',id:991,params:{
    threadId,turnId,itemId,isBlocking:true,questions:[
      {id:'first',isSecret:false,header:'输入',question:'请选通道',options:[{label:'电流',description:'模拟电流'},{label:'电压',description:'模拟电压'}]},
      {id:'second',isSecret:false,header:'时钟',question:'请选择',options:[{label:'内部',description:'内部时钟'},{label:'外部',description:'外部时钟'}]},
    ],
  }};
  assert.equal(registry.accept({...request,method:'item/commandExecution/requestApproval'}),false);
  assert.equal(registry.accept(request),true);
  const menu=await prompt(req);
  assert.match(menu.questions[0].options[1],/模拟电压/);
  const body=answer(menu,[1,0]);
  const response=await req(body);
  if(lost)assert.equal(response.uncertain,true);
  else assert.equal(response.result.answered,true);
  await req(body);
  assert.deepEqual(pipe,[{id:991,result:{answers:{first:{answers:['电压']},second:{answers:['内部']}}}}]);
  assert.deepEqual(fake.writes,[]);
  assert.equal(await prompt(req),undefined);
});
