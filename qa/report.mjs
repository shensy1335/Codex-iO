const checks = [
  '小米雷鸟 AI 扫码授权一次，退出后从眼镜重开，检查会话自动恢复。',
  '打开键盘、切换三页、滚动到底，锁屏后重新进入，确认草稿可编辑。',
  '首次录音先核对音频去向。左转取消应不开麦。切换 Mac 和雷鸟语音后分别检查。拒绝麦克风后仍能手输。',
  '选 Mac 模式并设置静音 15 秒。用眼镜录入测试句，停顿 12 秒继续，再静音 15 秒。核对整稿，等待 30 秒应不会自行发送。',
  '使用虚构验证码检查镜片遮蔽，核对手机原文。清空草稿时先取消，再确认删除。',
  '仅在测试设备上验证忘记配对。取消后应能重连，确认后应区分已删除本机记录与电脑撤销回执。',
  '录音中按拨轮结束，检查终稿。左转取消，确认桌面没有收到草稿。',
  '熄屏后右转、转拨轮，保持黑屏。单击只唤醒。另测抬头唤醒。',
  '校准后依次测六向动作和回正。保持左右歪头，每次只切一个任务。',
  '手机切换字体，镜片查看长网页、表格、短回复和翻页，检查末行是否完整。',
  '在专用测试会话收到只读提问，拨轮跳过，检查录音和草稿。桌面核对未选答案。',
  '仅在空白测试会话确认发送无敏感测试句，核对任务、投递状态、重复确认和提交次数。',
  '用测试会话断网再恢复，核对草稿归属、队列和回执。检查预览、正文和完成提示。'
];
const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const label = {pass:'通过',fail:'失败',skip:'未完成'};
export function render(report){
  const cases=report.groups.flatMap(g=>g.cases);
  const count=status=>cases.filter(t=>t.status===status).length;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Codex iO · 测试记录</title>
<style>
body{max-width:860px;margin:32px auto;padding:0 18px;font:16px/1.6 system-ui;color:#193436;background:#f4f8f7}
section,details{background:white;padding:14px 20px;border-radius:12px;margin:14px 0;overflow-wrap:anywhere}
h1,h2,p{margin:6px 0} h2{font-size:19px} b{color:#09644f} summary{font-weight:600;cursor:pointer}
li{padding:5px 0} .fail{color:#aa2b26}.skip{color:#885105} small{color:#4b686a} select,button{font:inherit;padding:5px 9px}
label{display:block;margin:13px 0} button{cursor:pointer} @media print{button{display:none}}
</style>
<h1>Codex iO · ${esc(report.version)}</h1>
<small>${esc(new Date(report.start).toLocaleString('zh-CN'))} · ${report.quick?'快速检查':'完整自动化'} · ${Math.round((Date.parse(report.end)-Date.parse(report.start))/1000)} 秒</small>
<section><h2 class="${report.status}">自动化${label[report.status]}</h2>
通过 ${count('pass')} 项　失败 ${count('fail')} 项　跳过 ${count('skip')} 项
${report.sha256?'<p><small>'+esc(report.artifact)+' SHA-256 '+esc(report.sha256)+'</small></p>':''}

${report.privateSha256?'<p><small>个人版 SHA-256 '+esc(report.privateSha256)+'</small></p>':''}
</section>
${report.groups.map(g=>`<details ${g.status==='pass'?'':'open'}><summary class="${g.status}">${esc(g.title)} · ${label[g.status]} ${g.cases.length||''}</summary>
${g.note?esc(g.note):''}<ol>${g.cases.map(t=>`<li class="${t.status}">${label[t.status]}　${esc(t.name)} <small>${esc(t.file||'')} ${t.line||''} · ${t.ms} ms</small></li>`).join('')}</ol></details>`).join('')}
<section><h2>眼镜与手机实测</h2>
<p>请使用测试会话。选择结果后打印保存 PDF，重新打开页面会清空选择。</p>
${checks.map(c=>`<label><select><option>未测</option><option>通过</option><option>失败</option><option>受阻</option></select>　${c}</label>`).join('')}
<p id="progress"></p><button onclick="window.print()">打印或保存 PDF</button></section>
<script>
const fields=[...document.querySelectorAll('select')];
function update(){
 document.querySelector('#progress').textContent=['未测','通过','失败','受阻'].map((s,i)=>s+' '+fields.filter(f=>f.selectedIndex===i).length).join('　');
}
document.onchange=update;
update();
</script></html>`;
}
