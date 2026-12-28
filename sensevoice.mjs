import {spawn} from 'node:child_process';
import {accessSync,constants} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export function createSenseVoice(dir = fileURLToPath(new URL('./sensevoice/',import.meta.url))) {
  const executable=join(dir,'recognize');
  const assets=['model.int8.onnx','tokens.txt','libonnxruntime.dylib','libsherpa-onnx-c-api.dylib'].map(name=>join(dir,name));
  let active, stopped=false;
  function check(signal) {
    signal?.throwIfAborted();
    if(stopped) throw Error('本地语音组件已停止');
    if(active) throw Error('本地语音还在处理中');
    try {
      accessSync(executable,constants.X_OK);
      for(const file of assets) accessSync(file,constants.R_OK);
    } catch { throw Error('Mac 本地语音组件或模型缺失'); }
  }
  async function convert(pcm,signal) {
    check(signal);
    if(!Buffer.isBuffer(pcm)||pcm.length===0||pcm.length%2||pcm.length>641280) throw Error('眼镜录音长度无效');
    return new Promise((resolve,reject)=>{
      const failed=()=>new Error('Mac 本地识别失败，请检查 SenseVoice 模型');
      const proc=spawn(executable,assets.slice(0,2),{
        stdio:['pipe','pipe','ignore'],cwd:dir,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'}
      });
      active=proc;
      let bytes=0, failure;
      const chunks=[];
      function stop(error) {failure??=error;proc.kill('SIGKILL');}
      const abort=()=>stop(signal.reason);
      signal?.addEventListener('abort',abort,{once:true});
      const timer=setTimeout(()=>stop(Error('本地语音识别超时')),30000);
      proc.once('error',()=>{failure=failed()});
      proc.stdin.on('error',()=>stop(failed()));
      proc.stdout.on('error',()=>stop(failed()));
      proc.stdout.on('data',chunk=>{
        bytes+=chunk.length;
        if(bytes>8192)stop(failed());else chunks.push(chunk);
      });
      proc.once('close',code=>{
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        if(active===proc)active=undefined;
        if(failure||code!==0||stopped)reject(failure??failed());
        else resolve(Buffer.concat(chunks).toString('utf8').replace(/<\|[^|<>]*\|>/g,'').trim());
        for(const chunk of chunks)chunk.fill(0);
      });
      proc.stdin.end(pcm);
    });
  }
  return {check,convert,close(){stopped=true;active?.kill('SIGKILL')}};
}
