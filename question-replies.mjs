import {createHash} from 'node:crypto';

const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const expired=()=>new Error('问题已回答或已变化，请刷新');
const unknown=()=>Object.assign(new Error('回答结果未知，请在电脑核对'),{uncertain:true});
const clean=s=>typeof s==='string' && s.trim() && s.length<=1024;
const ids=s=>typeof s==='string' && /^[a-zA-Z0-9_:.\-]{1,240}$/.test(s);
function check(questions){
  return Array.isArray(questions) && questions.length>0 && questions.length<=12 &&
    questions.every(q=>clean(q?.title) && Array.isArray(q.options) && q.options.length>0 &&
      q.options.length<=24 && q.options.every(clean) && new Set(q.options).size===q.options.length &&
      !q.isSecret) && Buffer.byteLength(JSON.stringify(questions))<=18*1024;
}

// The summary intentionally omits later steers. Read just enough of this turn
// to verify that the same structured prompt is still unanswered. Text that
// merely looks like a list, command or approval must never create a menu.
async function stillPending(writer,threadId,turnId,item){
  let cursor;
  for(let i=0;i<3;i++){
    const result=await writer.call('thread/items/list',{threadId,turnId,sortDirection:'desc',limit:36,
      deferImages:true,deferOutput:{commandExecution:true,mcpToolCall:true},...(cursor?{cursor}:{})});
    for(const entry of result.data){
      if(entry.turnId!==turnId)return false;
      const row=entry.item;
      if(row.type==='userMessage')return false;
      if(row.type==='agentMessage' && row.questions?.length)
        return row.id===item.id && JSON.stringify(row.questions)===JSON.stringify(item.questions);
    }
    cursor=result.nextCursor;
    if(!cursor)break;
  }
  return false;
}
function operationId(threadId,turnId,id) {
  const key=digest(['codex-io-choice-v1',threadId,turnId,id]);
  return [key.slice(0,8),key.slice(8,12),'4'+key.slice(13,16),'a'+key.slice(17,20),key.slice(20,32)].join('-');
}

export function questionReplies({writerFor,store,inspect,serialize}){
  async function find(threadId,state,writer){
    const {thread,turns,task}=state, turn=turns[0];
    if(!turn || !ids(turn.id) || turn.completedAt!=null || thread.id!==threadId ||
       !['running','input'].includes(task) || thread.status?.activeFlags?.includes('waitingOnApproval'))return;
    const local=thread.status?.type==='active' && turn.status==='inProgress';
    const detached=thread.status?.type==='notLoaded' && turn.status==='interrupted' && task==='input';
    if(!local && !detached)return;
    const rpc=local && writer.inputPrompt?.(threadId,turn.id);
    if(rpc && check(rpc.questions) && ids(rpc.id) && rpc.turnId===turn.id)return {menu:rpc,native:true};
    const item=turn.items?.findLast(it=>it.type==='agentMessage'||it.type==='userMessage');
    if(item?.type!=='agentMessage' || !ids(item.id) || !check(item.questions))return;
    if(!await stillPending(writer,threadId,turn.id,item))return;
    const questions=item.questions.map(q=>({title:q.title,options:q.options}));
    const id=digest([threadId,turn.id,item.id,questions]);
    const menu={id,turnId:turn.id,questions};
    // Putting an answer behind the waiting turn can never unblock it.
    if(detached)menu.blocked='桌面独立会话 · 请在 Mac 原提问作答';
    return {menu,callId:item.id};
  }
  async function prompt(threadId,state,writer){
    const current=await find(threadId,state,writer);
    if(!current || writer!==writerFor(threadId))return;
    const {menu}=current;
    const record=await store.lookup(operationId(threadId,menu.turnId,menu.id),threadId);
    if(record?.state==='done'){
      if(!record.result?.queued)return;
      // A pre-upgrade answer was queued. Never submit another copy.
      menu.blocked=state.queue?.queuePending?'答案在队列 · 请在 Mac 点引导':'旧答案待核对 · 请在 Mac 查看';
    }
    if(record?.state==='pending'||record?.state==='unknown')menu.blocked='提交待核对 · 请在电脑查看';
    return menu;
  }

  async function answer(request,isConnected,presented){
    const {threadId,questionId,expectedTurnId,choices,route}=request;
    if(!ids(questionId)||!ids(expectedTurnId)||questionId!==presented?.id||expectedTurnId!==presented.turnId||
       presented.blocked || route!=='direct' ||
       !Array.isArray(choices) || choices.length!==presented.questions.length ||
       !choices.every((n,i)=>Number.isInteger(n) && n>=0 && n<presented.questions[i].options.length))throw expired();
    const op=operationId(threadId,expectedTurnId,questionId);
    const result=await store.run(op,{threadId,kind:'steer',expectedTurnId,
      text:JSON.stringify({questionId,choices,route})},()=>serialize(threadId,async()=>{
      const writer=writerFor(threadId);
      const state=await inspect(threadId,1);
      const current=await find(threadId,state,writer);
      if(!current || current.menu.id!==questionId || current.menu.turnId!==expectedTurnId || current.menu.blocked ||
         writerFor(threadId)!==writer || !isConnected())throw expired();
      if(current.native){
        if(!await writer.answerInput(threadId,expectedTurnId,questionId,choices))throw expired();
        return {steered:true,turnId:expectedTurnId};
      }
      const answers=current.menu.questions.map((q,i)=>({
        questionItemId:JSON.stringify(['request_user_input_async',current.callId,i]),answer:q.options[choices[i]],
      }));
      // One user-confirmed answer to the original question. No formatting prompt.
      const text='<send_user_message_question_reply>\n'+JSON.stringify(answers).replaceAll('<','\\u003c').replaceAll('>','\\u003e')+'\n</send_user_message_question_reply>';
      const input=[{type:'text',text,text_elements:[]}];
      const params={threadId,clientUserMessageId:op,input};
      try {
        const reply=await writer.call('turn/steer',{...params,expectedTurnId});
        if(reply?.turnId!==expectedTurnId)throw unknown();
        return {steered:true,turnId:reply.turnId};
      } catch(error){
        if(/thread not found|thread not loaded|turn id mismatch|no active turn|has ended/i.test(error.message))throw expired();
        throw unknown();
      }
    }));
    if(!result.steered)throw expired();
    return {answered:true,questionId,queued:false};
  }
  return {prompt,answer};
}
