import test from 'node:test';
import assert from 'node:assert/strict';
import {createSenseVoice} from './sensevoice.mjs';
import {readFileSync} from 'node:fs';
const dir=process.env.SENSE_TEST_DIR;
test('本地识别组件缺失，直接提示，无其他识别回退',async()=>{
 const voice=createSenseVoice('/nonexistent/sensevoice');
 assert.throws(()=>voice.check(),/缺失/);
 await assert.rejects(voice.convert(Buffer.alloc(640)),/缺失/);
});
test('Mac 本地识别 · 取消、静音、异常长度、重复请求、中文内容与关闭',{skip:!dir},async()=>{
 const voice=createSenseVoice(dir);
 const audio=readFileSync(process.env.SENSE_TEST_PCM);
 await assert.rejects(voice.convert(Buffer.alloc(13)),/长度/);
 await assert.rejects(voice.convert(Buffer.alloc(641282)),/长度/);
 assert.equal(await voice.convert(Buffer.alloc(32000)),'');
 const ac=new AbortController();
 const pending=voice.convert(audio,ac.signal);
 assert.throws(()=>voice.check(),/处理中/);
 ac.abort();
 await assert.rejects(pending,/aborted/);
 assert.match(await voice.convert(audio),/检查.*任务.*状态/);
 voice.close();
 assert.throws(()=>voice.check(),/停止/);
});
