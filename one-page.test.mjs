import test from 'node:test';
import assert from 'node:assert/strict';
import {preference,codexInput,splitReply,visibleMessages,withSteers,titleWithoutHint} from './one-page.mjs';
const legacyPreference='【Codex iO 单轮显示】仅本次最终回复先写一行“【摘要】结论｜关键依据｜下一步”，三段分别不超过15、20、20个字，含标点。保留关键数值、单位、否定和未验证项。不要编造，无需行动可省略第三段。空一行再给完整答复。若要求严格输出格式，优先遵守原要求。后续未附本提示的消息恢复正常。';
const legacyRequest={type:'userMessage',content:[{type:'text',text:'旧问题'},{type:'text',text:'\n\n'+legacyPreference}]};
const request=(ios=true)=>({type:'userMessage',content:codexInput('测试',ios)});
const answer={type:'agentMessage',text:'【摘要】尚未通过｜没有测得 1.5 V｜请重新检查\n\n这是完整的回复。',phase:'final_answer'};
const history=(items,status='completed')=>visibleMessages([{items,status}],true);
test('速读提示和 1500 字原文各一块，重读无残留',()=>{
 const text='甲'.repeat(1500),x=codexInput(text,true);
 assert.equal(x.length,2);assert.equal(x[0].text,text);assert.ok(x[1].text.includes(preference));
 assert.equal(codexInput(text).length,1);
 assert.equal(history([{type:'userMessage',content:x}])[0].text,'甲'.repeat(1000));
 assert.equal(titleWithoutHint('原问题\n'+preference.slice(0,60)),'原问题');
 assert.equal(titleWithoutHint('其他内容'),'其他内容');
});
test('答案开头有标记才拆页，不截负号、单位、条件或问题',()=>{
 for(const text of ['只有原文','【摘要】A｜B','【摘要】甲||乙\n\n详情','【摘要】'+ '甲'.repeat(56)+'不通过\n\n详细信息']){
  assert.equal(splitReply(text),undefined);
  assert.equal(history([legacyRequest,{...answer,text}]).at(-1).text,text);
 }
 const messages=history([request(),answer]);
 assert.equal(messages[1].text,'这是完整的回复。');
 assert.equal(messages[2].role,'摘要');
 assert.equal(messages[2].text.replace(/[\u200b ]/gu,''),'尚未通过没有测得1.5V请重新检查');
});
test('不覆盖桌面消息、已中断、进度、待答内容或下一轮',()=>{
 const raw=[request(false),answer];
 assert.equal(history(raw).at(-1).text,answer.text);
 assert.equal(history([request(),request(false),answer]).at(-1).text,answer.text);
 for(const status of ['inProgress','interrupted','failed'])assert.equal(history([request(),answer],status).at(-1).role,'Codex');
 assert.equal(history([request(),{...answer,phase:'commentary'}]).at(-1).role,'Codex');
 assert.equal(history([request(),{...answer,questions:[{title:'请确认'}]}]).at(-1).role,'Codex');
 assert.equal(visibleMessages([{items:raw,status:'completed'},{items:[request(),answer],status:'completed'}],true).at(-1).role,'Codex');
});
test('插话元数据顺序和部分结果检测',()=>{
 const data=codexInput('补充',true).map((input,contentIndex)=>({sourceItemId:'x',turnId:'t',firstSeenOrdinal:4,record:{type:'steer',input,contentIndex}}));
 const turn={id:'t',status:'completed',items:[request(false),answer],metadata:{data:data.toReversed()}};
 assert.equal(visibleMessages([withSteers(turn)],true).at(-1).role,'摘要');
 assert.equal(withSteers({...turn,metadata:{data,nextCursor:'p'}}),undefined);
 assert.equal(withSteers({...turn,metadata:{data:[data[1]]}}),undefined);
});
test('前八条原消息均保留，摘要另计，防止 UTF-16 末位截断',()=>{
 const turns=Array.from({length:4},()=>({status:'completed',items:[request(),answer]}));
 const m=visibleMessages(turns,true);assert.equal(m.length,12);
 assert.equal(m.filter(x=>x.role==='Codex').length,4);
 assert.equal(history([{...answer,text:'甲'.repeat(2399)+'🌙'}])[0].text.length,2399);
});
test('扩展摘要 · 旧版三行仍可重读，新旧提示均从历史和标题移除',()=>{
 assert.equal(history([legacyRequest,answer])[0].text,'旧问题');
 assert.equal(history([legacyRequest,answer]).at(-1).role,'摘要');
 for(const x of [preference,legacyPreference])assert.equal(titleWithoutHint('原文\n'+x.slice(0,70)),'原文');
 assert.ok(preference.includes('100字'));assert.ok(!preference.includes('15、20'));
});
test('扩展摘要 · 第55字后的否定、单位、未验证项和超过100字的内容均能重读',()=>{
 for(const n of [55,56,90,100,105]){
  const note='【摘要】'+'甲'.repeat(n)+'不通过，未验证 -1.5 V。';
  const text=note+'\n\n完整说明。';
  const result=history([request(),{...answer,text}]);
  assert.equal(result.at(-1).text,note);assert.equal(result.at(-2).text,'完整说明。');
  assert.equal(history([request(false),{...answer,text}]).at(-1).text,text);
  assert.equal(history([request(),{...answer,text}],'inProgress').at(-1).text,text);
 }
});
test('扩展摘要 · 无完整正文时不强拆，超长正文标明需回电脑查看',()=>{
 const note='【摘要】测试没有通过。';
 assert.equal(history([request(),{...answer,text:note}]).at(-1).text,note);
 const body=history([request(),{...answer,text:note+'\n\n'+'🌙'.repeat(1300)}]).at(-2).text;
 assert.ok(body.length<=2400);assert.match(body,/后文请在 Mac 查看$/u);assert.ok(body.isWellFormed());
});

test('短提示保留旧扩展摘要识别，关闭后只有原文',()=>{
 const old='【Codex iO 单轮显示】'+'仅本次最终回复，先写一段可独立读懂的中文速读，以“【摘要】”开头。标记后最多100字，含标点和空格。首句不超过48字，写清对象和直接答案或实际进度。再用完整短句补足关键原因、数据和限制，有下一步就写清谁做什么。保留影响判断的数字、单位、否定、前提和未验证项。复杂问题优先讲清最重要的两三点，简单问题不用凑字。不用竖线、标题式短语或空泛的“已优化、待验证”。不编造。空一行后给完整答复。严格输出格式优先。下一轮未附提示则恢复正常。';
 assert.ok(Array.from(preference).length<60);
 assert.deepEqual(codexInput('你好',false).map(i=>i.text),['你好']);
 for(const prompt of [old,preference]){
  const item={type:'userMessage',content:[{type:'text',text:'旧问题'},{type:'text',text:'\n\n'+prompt}]};
  const result=history([item,{...answer,text:'【摘要】'+'述'.repeat(90)+'\n\n正文'}]);
  assert.equal(result[0].text,'旧问题');
  assert.equal(result.at(-1).text,'【摘要】'+'述'.repeat(90));
 }
});
