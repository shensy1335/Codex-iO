export type Layout={size:number;columns:number;rows:number};
export type ReadingPage={layout:Layout;lines:string[];start:number;end:number};
export const fixed:Layout[]=[
  {size:22,columns:20,rows:3},{size:20,columns:22,rows:3},
  {size:18,columns:24,rows:4},{size:16,columns:28,rows:4},
];
const automatic:Layout[]=[{size:32,columns:14,rows:2},{size:26,columns:18,rows:2},...fixed];

// Presentation copy only. Never run this over an editable draft, a question
// option or any data destined for the bridge.
function domain(url:string){
  const name=url.replace(/^(?:https?:\/\/|www\.)/iu,'').split(/[/?#]/u,1)[0]
    .split('@').pop()?.replace(/^www\./iu,'') || '';
  return name && Array.from(name).length<=36 ? name : '网页';
}
function simplify(line:string) {
  const row=line.trim();
  if(/^(?:[-_=*─━—·•]{3,}|\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?)$/u.test(row))return '';
  let s=row.replace(/\ue200(?:cite|image_group|entity|navlist)\ue202[^\ue201\n]*\ue201/gu,'')
    .replace(/^#{1,6}\s+/u,'').replace(/^>\s+/u,'').replace(/^[-*+]\s+(?!\d)/u,'')
    .replace(/!?\[([^\]\n]*)\]\((?:https?:\/\/|sandbox:|file:|\/|\.\/)[^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/giu,
      (_all:string,label:string)=>label.trim()||'链接')
    .replace(/<(https?:\/\/[^<>\s]+)>/giu,(_all:string,url:string)=>domain(url))
    .replace(/(?:https?:\/\/|www\.)[^\s\u3000-\u9fff，。！？：；、“”‘’（）【】<>\x60|]+/giu,(url:string)=>{
      const end=url.match(/[.,;:!?\])]+$/u)?.[0]||'';
      return domain(url.slice(0,url.length-end.length))+end;
    })
    .replace(/\*\*([^*]+)\*\*/gu,'$1').replace(/__([^_]+)__/gu,'$1')
    .replace(/\x60([^\x60]+)\x60/gu,'$1')
    .replace(/(?:\s+|^)(?:[-_=*─━—]{3,}|[|｜]{3,})(?=\s|$)/gu,' ')
    .replace(/\s*｜\s*/gu,'，').replace(/(?:^\s*，|，\s*$)/gu,'');
  if(/^\|[^|].+\|$/u.test(row) && !row.includes('||')){
    s=s.replace(/^\||\|$/gu,'').split('|').map(v=>v.trim()).filter(Boolean).join('，');
  }else if(!row.includes('||') && /[\u3400-\u9fff]/u.test(row) && !row.includes('\x60')){
    s=s.replace(/\s+\|\s+/gu,'，');
  }
  return s.trim();
}
export function cleanReading(text:string){
  const prefix=text.match(/^(?:Codex|你|摘要) · /u)?.[0]||'';
  const body=text.slice(prefix.length);
  let code=false;
  const lines:string[]=[];
  for(const line of body.split(/\r?\n/u)){
    if(/^\s*(?:\x60{3}|~~~)/u.test(line)){code=!code;continue;}
    const clean=code?line.trim():simplify(line);
    if(clean)lines.push(clean);
  }
  const content=lines.join(' ').replace(/\s+/gu,' ').trim();
  if(!content)return prefix+'（见原文）';
  if(prefix==='Codex · ' && content.startsWith('【摘要】'))return '摘要：'+content.slice(4).trimStart();
  return prefix+content;
}
// Avoid breaking numbers, their common units, short identifiers and closing
// punctuation. If there is no useful break, wrap rather than lose a character.
const closing=/^[，。！？、：；）】」》％,.!?:;%)]$/u;
const opening=/^[（【「《(]$/u;
function safeBreak(chars:string[],from:number,until:number){
  if(until>=chars.length)return until;
  let i=until;
  const window=chars.slice(from,until+20).join('');
  const token=/[+−-]?\d+(?:\.\d+)?(?:\s?(?:[kMGmunpμµ]?(?:Hz|V|A|W|F|Ω|H|s|B|bps|Pa|m)|°C|℃|°|%|％|秒|毫秒|分钟|小时|字|px))?|[A-Za-z][A-Za-z0-9_.-]*/gu;
  let m;
  while((m=token.exec(window))){
    const a=from+Array.from(window.slice(0,m.index)).length;
    if(a>=until)break;
    const end=a+Array.from(m[0]).length;
    const stops=end===until && closing.test(chars[until]);
    if(a>from && (end>until || stops) && end-a<=until-from && (a-from>=(until-from)*0.45 || /^[-+−0-9]/u.test(m[0]))){
      i=a;break;
    }
  }
  while(i>from+1 && (closing.test(chars[i]) || opening.test(chars[i-1]) || /[\u0300-\u036f\ufe0f\u200d]/u.test(chars[i]) || chars[i-1]==='\u200d'))i--;
  return i;
}
function wrap(chars:string[],start:number,layout:Layout):ReadingPage{
  const lines:string[]=[];
  let pos=start;
  while(lines.length<layout.rows && pos<chars.length){
    let end=safeBreak(chars,pos,Math.min(pos+layout.columns,chars.length));
    // Short replies: avoid leaving only a digit or a punctuation mark alone.
    if(layout.rows===2 && !lines.length && chars.length>end && chars.length-end<5){
      const target=pos+Math.ceil((chars.length-pos)/2);
      const split=safeBreak(chars,pos,target);
      if(chars.length-split<=layout.columns && !closing.test(chars[split]) &&
         !/^[a-zA-Z0-9]$/u.test(chars[split-1]))end=split;
    }
    lines.push(chars.slice(pos,end).join(''));
    pos=end;
  }
  return {layout,lines,start,end:pos};
}
export function fitReading(text:string,manual?:Layout):ReadingPage[]{
  const chars=Array.from(text),out:ReadingPage[]=[];
  for(let pos=0;pos<chars.length;){
    const options=manual?[manual]:automatic;
    let best:ReadingPage|undefined;
    for(const layout of options){
      if(layout!==options[options.length-1] && layout.columns*layout.rows<chars.length-pos)continue;
      best=wrap(chars,pos,layout);
      if(best.end===chars.length)break;
    }
    if(!best || best.end<=pos)break;
    out.push(best);
    pos=best.end;
  }
  return out;
}
