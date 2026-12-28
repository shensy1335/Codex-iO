// A separate text block preserves the confirmed input, operation key and title.
// The request is a formatting preference for this reply, never a persistent rule.
const start='【Codex iO 单轮显示】';
const legacy = start+'仅本次最终回复先写一行“【摘要】结论｜关键依据｜下一步”，三段分别不超过15、20、20个字，含标点。保留关键数值、单位、否定和未验证项。不要编造，无需行动可省略第三段。空一行再给完整答复。若要求严格输出格式，优先遵守原要求。后续未附本提示的消息恢复正常。';

// Keep the marker for older history readers and the shared steer lookup.
// 16 px holds 112 code points including "Codex · 【摘要】". At 22 px the
// first 48 are visible. Preserve the rest for the next page without ellipses.
const previous = start+'仅本次最终回复，先写一段可独立读懂的中文速读，以“【摘要】”开头。标记后最多100字，含标点和空格。首句不超过48字，写清对象和直接答案或实际进度。再用完整短句补足关键原因、数据和限制，有下一步就写清谁做什么。保留影响判断的数字、单位、否定、前提和未验证项。复杂问题优先讲清最重要的两三点，简单问题不用凑字。不用竖线、标题式短语或空泛的“已优化、待验证”。不编造。空一行后给完整答复。严格输出格式优先。下一轮未附提示则恢复正常。';
export const preference=start+'仅本次先写【摘要】中文100字内，保留关键数值和限制，空行后详答。严格格式优先。';
const formats=[preference,previous,legacy];

export function codexInput(text,onePage=false) {
  const blocks=[{type:'text',text,text_elements:[]}];
  if(onePage)blocks.push({type:'text',text:'\n\n'+preference,text_elements:[]});
  return blocks;
}

function original(text) {
  const s=text.trimEnd();
  const format=formats.find(x=>s.endsWith(x));
  return format ? {text:s.slice(0,-format.length).trimEnd(),expanded:format!==legacy} : undefined;
}

// The server may shorten a thread preview in the middle of the format hint.
export function titleWithoutHint(title) {
  const pos=title.lastIndexOf(start);
  if(pos>0 && formats.some(x=>x.startsWith(title.slice(pos).trimEnd())))return title.slice(0,pos).trimEnd();
  return title;
}

export function limit(text,n) {
  if(text.length<=n)return text;
  return text.slice(0,/[\uD800-\uDBFF]/u.test(text[n-1]) ? n-1:n);
}

const length=text=>Array.from(text).length;
function page(parts) {
  // 0.2.14 prepends "摘要 · " (five code points), flattens whitespace
  // and feeds 20 code points to each Text. U+200B only aligns this display
  // copy. A visible word boundary keeps the phone version readable too.
  const widths=[15,20,20];
  if(!parts.length||parts.length>3||parts.some(s=>!s))return;
  if(parts.some((s,i)=>length(s)>widths[i])){
    const flow=parts.join('｜');
    return length(flow)<=55 ? flow : undefined;
  }
  return parts.map((s,i)=>{
    const spare=widths[i]-length(s);
    if(!spare || i===parts.length-1)return s;
    return s+' '+'\u200b'.repeat(spare-1);
  }).join('');
}

export function splitReply(text,expanded=false) {
  // Interpret only a marked, complete first paragraph. No clipping a
  // qualifier, changing a measurement, or guessing an unmarked conclusion.
  const raw=text.trimStart();
  const boundary=/\r?\n[ \t]*\r?\n/u.exec(raw);
  if(!boundary||boundary.index>260)return;
  const header=raw.slice(0,boundary.index).replace(/\*\*/gu,'').trim();
  const body=raw.slice(boundary.index+boundary[0].length).trimStart();
  if(!body.trim()||!header.startsWith('【摘要】'))return;
  const note=header.slice('【摘要】'.length).replace(/^[：: ]+/u,'').trim();
  // For prose use normal Codex layout, not the hard-wired 3 x 20 summary
  // widget. Trim no characters to fit: a long answer naturally wraps.
  if(expanded && note && !/[|｜]/u.test(note)){
    return {summary:'【摘要】'+note.replace(/\s+/gu,' '),body,flow:true};
  }
  const parts=note
    .split(/(?:[|｜]|\r?\n)/u).map(s=>s.replace(/\s+/gu,' ').trim());
  const summary=page(parts);
  if(summary)return {summary,body};
}

// Preserve the original eight logical entries. The rApp reverses the wire
// order and paginates each message separately, so the summary appears first.
export function visibleMessages(turns,onePage=false) {
  const groups=[];
  for(const turn of turns.toReversed()){
    let requested;
    const last=turn.items.findLast(i=>i.type==='agentMessage'||i.type==='userMessage');
    for(const item of turn.items){
      if(item.type==='userMessage'){
        const text=item.content.filter(p=>p.type==='text').map(p=>p.text).join('\n');
        const clean=onePage?original(text):undefined;
        requested=clean;
        if((clean?.text??text).trim())groups.push([{role:'你',text:limit(clean?.text??text,1000)}]);
      }else if(item.type==='agentMessage'){
        const questions=item.questions?.map(q=>q.title).join(' ')||'';
        const text=[questions,item.text].filter(Boolean).join(' ');
        if(!text.trim())continue;
        const final=item.phase==='final_answer'||(item.phase==null&&turn.status==='completed');
        const result=requested && final && item===last && !item.questions?.length && turn.status==='completed'
          ? splitReply(text,requested.expanded):undefined;
        const body=result?.body??text;
        const more=' …后文请在 Mac 查看';
        const detail=result?.flow && body.length>2400
          ? limit(body,2400-more.length)+more : limit(body,2400);
        const group=[{role:'Codex',text:detail}];
        if(result)group.push({role:result.flow?'Codex':'摘要',text:result.summary});
        groups.push(group);
      }
    }
  }
  return groups.slice(-8).flat();
}

// Recent Codex versions put steer blocks in metadata, not in the compact
// item list. Prefer those blocks; only request expanded items for incomplete data.
export function withSteers(turn) {
  const metadata=turn.metadata;
  if(!Array.isArray(metadata?.data)||metadata.nextCursor)return;
  const groups=new Map();
  for(const entry of metadata.data){
    const r=entry.record;
    if(r?.type==='steerInlineImage')return;
    if(r?.type!=='steer')continue;
    if(entry.turnId!==turn.id||!entry.sourceItemId||!Number.isSafeInteger(entry.firstSeenOrdinal)||
       !Number.isSafeInteger(r.contentIndex)||!r.input)return;
    const group=groups.get(entry.sourceItemId)??{ordinal:entry.firstSeenOrdinal,parts:[]};
    if(group.ordinal!==entry.firstSeenOrdinal)return;
    group.parts.push(r);
    groups.set(entry.sourceItemId,group);
  }
  if(!groups.size)return turn;
  const final=turn.items.at(-1);
  if(final?.type!=='agentMessage'||turn.items.filter(i=>i.type==='userMessage').length!==1)return;
  const inserted=[];
  for(const {parts} of [...groups.values()].sort((a,b)=>a.ordinal-b.ordinal)){
    parts.sort((a,b)=>a.contentIndex-b.contentIndex);
    if(parts.some((p,i)=>p.contentIndex!==i))return;
    inserted.push({type:'userMessage',clientId:parts[0].clientId,content:parts.map(p=>p.input)});
  }
  return {...turn,items:[...turn.items.slice(0,-1),...inserted,final]};
}
