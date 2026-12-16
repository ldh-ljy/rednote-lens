// 发送给模型的材料不包含用户 ID、昵称或原帖访问 token。
export function housingSources(note) {
  const sources=[{id:'post',kind:'post',text:`${note.title}\n${note.content}`.slice(0,16000),label:'标题与正文'}];
  const comments=note.comments ?? [], byId=new Map(comments.map(c=>[c.id,c]));
  let remaining=16000;
  // 优先保留作者补充及其问答上下文，再提供其他评论作背景。
  for(const c of [...comments].sort((a,b)=>Number(b.isAuthor===true)-Number(a.isAuthor===true))){
    const body=String(c.content ?? '').slice(0,2000);
    if(!body.trim() || remaining<=0) continue;
    const parent=c.parentId?byId.get(c.parentId):null;
    const context=parent?String(parent.content).slice(0,1000):'';
    const text=(context?`上文评论：${context}\n`:'')+`${c.isAuthor===true?'作者回复':'评论'}：${body}`;
    if(text.length>remaining)continue;
    remaining-=text.length;
    sources.push({id:`comment:${c.id}`,kind:c.isAuthor===true?'author-comment':'reader-comment',text,body,context,label:c.isAuthor===true?'作者评论补充':'读者评论（仅线索）',commentId:c.id,parentId:c.parentId??null,publishedAt:c.publishedAt??null});
  }
  return sources;
}
