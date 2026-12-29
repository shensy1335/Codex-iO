import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {render} from './report.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root,'manifest.json')));
const version = manifest.version.split('+')[0];
const name = 'Codex-iO-Mac-' + version + '.rpk';
const args = process.argv.slice(2);
if (args.some(a => !['--quick'].includes(a))) throw Error('支持 --quick');
const quick = args.includes('--quick');
const output = join(root,'build','qa');
mkdirSync(output,{recursive:true});
const reportDir = mkdtempSync(join(output,'run-'));
const scratch = mkdtempSync(join(tmpdir(),'io-qa-'));
const env = {HOME:scratch, TMPDIR:scratch, PATH:process.env.PATH, MAC_RELEASE:'1', LANG:'en_US.UTF-8'};
const report = {version:manifest.version, start:new Date().toISOString(), quick, groups:[]};
const input = process.env.QA_RPK && resolve(process.env.QA_RPK);
const cli = process.env.CODEX_IO_TEST_BIN || process.env.PATH.split(':').map(d=>join(d,'codex')).find(existsSync);
const model = resolve(process.env.SENSE_TEST_DIR || join(root,'sensevoice'));
const sample = resolve(process.env.SENSE_TEST_PCM || join(root,'qa/local/sample.pcm'));
const staged = join(scratch,'build',name);
const sdk = Object.keys(JSON.parse(readFileSync(join(root,'package.json'))).devDependencies).find(k=>k.endsWith('-pack'));
const sdkBin = join(root,'node_modules',sdk,'packer','cli.mjs');
const exec = (cmd, argv, encoding='utf8') => {
  const child = spawnSync(cmd,argv,{cwd:scratch,env,timeout:120000,encoding,maxBuffer:16*1024*1024});
  if (child.status !== 0) {
    const log = join(reportDir,'failure-'+report.groups.length+'.log');
    writeFileSync(log,[child.error?.message,child.stdout,child.stderr].join('\n'),{mode:0o600});
    throw Error('执行失败，详见 '+basename(log));
  }
  return child.stdout;
};
function stage(title, fn) {
  const g = {title,cases:[]};
  report.groups.push(g);
  console.log('正在检查 '+title);
  try {
    fn(g);
    g.status = g.cases.some(t=>t.status==='fail') ? 'fail' : g.cases.some(t=>t.status==='skip') ? 'skip' : 'pass';
  } catch(e) {
    g.status='fail';
    g.note=e.message.replaceAll(root,'').replaceAll(scratch,'临时目录');
  }
  console.log(g.status, title, g.cases.length, g.note||'');
  return g.status==='pass';
}
function missing(title,note) {
  report.groups.push({title,status:'skip',note,cases:[]});
}
function suite(title,files,extra={}) {
  stage(title,g=>{
    const proc = spawnSync(process.execPath,['--test','--test-reporter=./qa/reporter.mjs',...files],{
      cwd:scratch,env:{...env,...extra},timeout:180000,encoding:'utf8',maxBuffer:16*1024*1024
    });
    for(const line of proc.stdout.trim().split('\n').filter(Boolean)) g.cases.push(JSON.parse(line));
    if(proc.status!==0 || !g.cases.length || files.some(file=>!g.cases.some(c=>c.file===file)) ||
       (extra.QA_SPEECH_FIXTURES && !g.cases.some(c=>c.name.includes('实包音频')))){
      const log=join(reportDir,'failure-'+report.groups.length+'.log');
      writeFileSync(log,(proc.error?.message||'')+proc.stderr,{mode:0o600});
      throw Error('检查失败，请查看用例明细和 '+basename(log));
    }
  });
}
try {
  for (const f of readdirSync(root)) {
    if (/\.mjs$/.test(f) || ['src','res','tsconfig.json','manifest.json','package.json','package-lock.json'].includes(f))
      cpSync(join(root,f),join(scratch,f),{recursive:true});
  }
  mkdirSync(join(scratch,'qa'));
  copyFileSync(join(root,'qa/reporter.mjs'),join(scratch,'qa/reporter.mjs'));
  symlinkSync(join(root,'node_modules'),join(scratch,'node_modules'));
  const build = stage('通用版构建与安装包校验',()=>{
    if(manifest.networkHosts?.length) throw Error('通用版要求扫码授权地址');
    exec(process.execPath,['mac-rpk.mjs']);
    const files = archive=>exec('/usr/bin/unzip',['-Z1',archive]).trim().split('\n').sort();
    if(input) {
      const list=files(input);
      if(JSON.stringify(list)!==JSON.stringify(files(staged))) throw Error('附件清单与构建产物不符');
      for(const file of list) {
        if(file === 'META-INF/rpk-signature.json') continue;
        const bytes = archive=>exec('/usr/bin/unzip',['-p',archive,file], 'buffer');
        if(!bytes(input).equals(bytes(staged))) throw Error('附件与本次构建不符 '+file);
      }
      copyFileSync(input,staged);
    }
    const signature=JSON.parse(exec(process.execPath,[sdkBin,'verify',staged,'--json']));
    if(!signature.ok || !signature.cryptographicallyValid || signature.identity.version!==manifest.version ||
       signature.identity.appId!==manifest.package) throw Error('签名、版本或应用身份异常');
    report.sha256=createHash('sha256').update(readFileSync(staged)).digest('hex');
    report.artifact=input?'指定安装包':'临时构建';
  });
  const files=readdirSync(scratch).filter(f=>f.endsWith('.test.mjs'));
  const declared=JSON.parse(readFileSync(join(root,'package.json'))).scripts['test:logic'].split(' ').filter(f=>f.endsWith('.test.mjs'));
  if(declared.some(f=>!files.includes(f))) throw Error('缺少已声明的自动化文件');
  const isolated=files.filter(f=>f.endsWith('-isolated.test.mjs')).concat('idle-isolated.mjs');
  suite('桥接、配对、权限、语音与队列',files.filter(f=>!isolated.includes(f)&&!['ui.test.mjs','sensevoice.test.mjs'].includes(f)));
  const fixtures=resolve(process.env.QA_SPEECH_FIXTURES || join(root,'qa/local'));
  const speechReady=existsSync(join(model,'recognize')) && ['first.pcm','last.pcm'].every(f=>existsSync(join(fixtures,f)));
  if(build) suite('签名小程序与模拟手机、镜片、WSS',['ui.test.mjs'],
    !quick && speechReady ? {QA_SPEECH_FIXTURES:fixtures,SENSE_TEST_DIR:model} : {});
  else missing('小程序界面','构建或验包失败');
  if(quick || !speechReady) missing('长停顿实包识别',quick?'快速模式':'需要本地模型和两段合成语音');
  if(!quick && existsSync(sample) && existsSync(join(model,'recognize')))
    suite('Mac 本地中文识别',['sensevoice.test.mjs'],{SENSE_TEST_DIR:model,SENSE_TEST_PCM:sample});
  else {
    suite('语音组件缺失保护',['sensevoice.test.mjs']);
    missing('中文音频识别',quick?'快速模式':'需要本地模型和合成测试音频');
  }
  if(!quick && cli && existsSync(cli)) suite('隔离 Codex 进程与模拟桌面队列',isolated,{CODEX_IO_TEST_BIN:resolve(cli)});
  else missing('隔离 Codex 会话',quick?'快速模式':'缺少 Codex CLI');

} catch(error) {
  report.groups.push({title:'测试环境',status:'fail',cases:[],note:error.code||'检查项目依赖'});
} finally {
  rmSync(scratch,{recursive:true,force:true});
  report.end=new Date().toISOString();
  report.status=['fail','skip'].find(status=>report.groups.some(g=>g.status===status))||'pass';
  writeFileSync(join(reportDir,'results.json'),JSON.stringify(report,null,2));
  writeFileSync(join(reportDir,'index.html'),render(report));
  console.log(report.status,join(reportDir,'index.html'));
  process.exitCode={pass:0,fail:1,skip:2}[report.status];
}
