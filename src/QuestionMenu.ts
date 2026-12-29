import { lensSensitive } from './LensPrivacy';

export type ChoicePrompt = {
  id: string;
  turnId: string;
  questions: {title: string; options: string[]}[];
};

type Page = {title:string;rows:string[];restricted:boolean};
const clean=(s:string)=>s.replace(/\s+/gu,' ').trim();

// The UI only owns a page index. No selected answer or response payload.
export class QuestionPages {
  private pages:Page[]=[];
  private index=0;

  constructor(readonly prompt:ChoicePrompt) {
    const lines=(s:string)=>{
      const chars=Array.from(s),rows:string[]=[];
      for(let i=0;i<chars.length;i+=20)rows.push(chars.slice(i,i+20).join(''));
      return rows;
    };
    const append=(title:string,rows:string[],restricted=false)=>{
      for(let i=0;i<rows.length;i+=3){
        const page=rows.slice(i,i+3);
        while(page.length<3)page.push('');
        this.pages.push({title,rows:page,restricted});
      }
    };
    prompt.questions.forEach((q,i)=>{
      const restricted=lensSensitive(q.title)||q.options.some(item=>lensSensitive(item));
      const title=clean(q.title)||'请在电脑查看问题';
      const chars=Array.from(title);
      const header=chars.length>16?chars.slice(0,15).join('')+'…':title;
      const rows:string[]=[];
      q.options.forEach((label,j)=>rows.push(...lines((j+1)+'. '+(clean(label)||'请在电脑查看选项'))));
      append(header,rows,restricted);
      if(!rows.length || chars.length>16)append('问题 '+(i+1)+'/'+prompt.questions.length,lines(title),restricted);
    });
    if(!this.pages.length)append('提问',['请在电脑查看问题']);
  }

  get browsable(){return this.pages.length>1;}
  move(delta:number){
    this.index=(this.index+delta+this.pages.length)%this.pages.length;
  }
  frame(){
    return {...this.pages[this.index],badge:this.browsable?'只读'+(this.index+1)+'/'+this.pages.length:'只读'};
  }
}
