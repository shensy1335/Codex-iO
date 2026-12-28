import {EventEmitter} from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {createSpeechHandler} from './wetype-speech.mjs';
const conn=new EventEmitter();
const open={action:'start',sampleRate:16000},finish={action:'finish'},cancel={action:'cancel'};
const bytes=Buffer.alloc(7680,45);
const one=(sequence,frame=bytes,voiced=true)=>({action:'chunk',sequence,pcm:frame.toString('base64'),preview:true,voiced});
test('旧客户端不预览，完成时只转写一次',async()=>{
 let called=0;
 const run=createSpeechHandler({check(){},async convert(){called++;return '终稿'}});
 await run(open,conn);
 for(let i=0;i<16;i++)assert.deepEqual(await run({...one(i),preview:false},conn),{ok:true});
 assert.equal(called,0);assert.equal((await run(finish,conn)).text,'终稿');assert.equal(called,1);
});
test('不并发，确认帧不等预览，终稿独立重算，预览缓冲区清零',async()=>{
 const gate=Promise.withResolvers();let count=0,copy;
 const run=createSpeechHandler({check(){},async convert(pcm){
   if(++count===1){copy=pcm;return gate.promise}
   assert.equal(pcm.length,12*7680);return '整段';
 }});
 await run(open,conn);
 for(let i=0;i<12;i++)await run(one(i),conn);
 assert.equal(count,1);const result=run(finish,conn);
 gate.resolve('旧稿');assert.equal((await result).text,'整段');assert.equal(count,2);assert.ok(!copy.some(Boolean));
});
test('取消不串下一次，预览错误不阻止终稿，异连接无权取预览',async()=>{
 const gate=Promise.withResolvers();let n=0;
 const run=createSpeechHandler({check(){},async convert(){n++;if(n===1)return gate.promise;if(n===2)throw Error('unavailable');return '单独终稿'}});
 await run(open,conn);
 for(let i=0;i<4;i++)await run(one(i),conn);
 await run(cancel,conn);await run(open,conn);gate.resolve('上次的文字');
 for(let i=0;i<5;i++)assert.equal((await run(one(i),conn)).partial,undefined);
 await assert.rejects(run(one(5),new EventEmitter()));assert.equal((await run(finish,conn)).text,'单独终稿');
});
test('连续 72 秒逐字节比对，单窗不超过 18 秒，识别无重复无丢失',async()=>{
 const seen=[],sent=[];
 const run=createSpeechHandler({check(){},async convert(pcm){seen.push(Buffer.from(pcm));return ''+seen.length}});
 assert.deepEqual(await run({...open,continuous:true},conn),{ok:true,continuous:true});
 for(let i=0;i<300;i++){
  sent.push(Buffer.alloc(7680,i%251));await run({...one(i,sent.at(-1)),preview:false},conn);
 }
 assert.equal((await run(finish,conn)).text,seen.map((_,i)=>i+1).join(''));
 assert.ok(seen.length>=4&&seen.every(p=>p.length<=18*32000));
 assert.ok(Buffer.concat(sent).equals(Buffer.concat(seen)));
});
test('连续录音途中取消解码，不泄漏至下一次录音',async()=>{
 const gate=Promise.withResolvers();
 const run=createSpeechHandler({check(){},async convert(){return gate.promise}});
 await run({...open,continuous:true},conn);
 for(let i=0;i<74;i++)await run({...one(i),preview:false},conn);
 const ongoing=run({...one(74),preview:false},conn);
 await run(cancel,conn);await run({...open,continuous:true},conn);gate.resolve('前次');
 await assert.rejects(ongoing);await assert.rejects(run(finish,conn),/没听清/);
});
