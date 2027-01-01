import {setTimeout as sleep} from 'node:timers/promises';
import {dispatchClaim} from './gateway-state.mjs';

export {privateQueue} from './gateway-state.mjs';
export function eligible({scope,target,owner,content,attachments,quote}) {
  if (scope!=='private' || !owner || target!==owner || attachments.length || quote ||
      !content.trim() || content.length>1000) return false;
  return !/(^\s*\/|https?:|\x60{3}|工具|搜索|查询|查一下|查一查|查查|帮我查|上网|联网|浏览器|执行|运行|下载|上传|文件|备忘|提醒|定时|日程|日历|发给|转发|记住|记忆|终端|命令|写代码|脚本|服务器|打开|登录|密码|验证码|密钥|令牌|支付|下单|天气|新闻|search\b|tool\b|token\b|shell\b|github\b)/i.test(content);
}

// Only publish a full sentence confirmed in consecutive snapshots. Stop at any marker opener.
function candidate(stable) {
  if(dispatchClaim(stable))return '';
  const prefix=stable.split(/[\[【]/u,1)[0];
  if(/[\x00-\x08\x0b-\x1f\x7f<>{}\x60]|https?:|表情包|工具调用|正在调用|系统提示|私钥|验证码|访问令牌|(?:^|\s)(?:analysis|commentary|assistant to=|recipient|tool_calls?)\b/i.test(prefix)) return '';
  const end=Math.max(...['。','！','？','!','?','\n'].map(ch=>prefix.lastIndexOf(ch)));
  return end<0?'':prefix.slice(0,end+1).trimEnd();
}
export function dailyStream({api,token,source,log,observeLimit=()=>{},fetchFn=fetch,now=Date.now,pause=sleep}) {
  let cooldown=0;
  return async function run({scope,target,owner,id,sid,prompt,send,split,onDone,sticker,received,beforeReply,verify}) {
    if(scope!=='private' || !owner || owner!==target || !id || !sid || now()<cooldown) return false;
    const start=received??now();
    const elapsed=()=>now()-start;
    let index=0,stream='',packet='',last='',pending=null,lastStart=-Infinity,seq=2;
    let closed=false,changed=false,unknown=false,rejected=false,superseded=false,access;
    async function post(text,final) {
      if(!text.startsWith(packet) || index>=3 || !text) throw Error('invalid frame');
      if (!index && beforeReply) seq=await beforeReply();
      if (seq===null) {superseded=true;return;}
      const body={msg_id:id,msg_seq:seq,index,input_mode:'replace',input_state:final?10:1,
        content_type:'text',content_raw:text};
      if(index) body.stream_msg_id=stream;
      packet=text;
      lastStart=now();
      log('daily post',index,text.length,elapsed());
      const res=await fetchFn(api+'/v2/users/'+encodeURIComponent(target)+'/stream_messages',{
        method:'POST',headers:{authorization:'QQBot '+access,'content-type':'application/json'},
        body:JSON.stringify(body),signal:AbortSignal.timeout(8500),redirect:'error'
      });
      const data=await res.json().catch(()=>null);
      const code=Number(data?.err_code||data?.code||0);
      const match=typeof data?.id==='string' && !!data.id && (!index || stream===data.id);
      log('daily frame',index,res.status,Number.isSafeInteger(code)?code:-1,match?'id-ok':'no-match',elapsed());
      if(!res.ok || code!==0 || !match) {
        cooldown=now()+300000;
        if(!index && !data?.id && res.status<500 && ![408,429].includes(res.status) &&
           ([400,401,403,404,405,415,422].includes(res.status) ||
            [40007,22006,40034105,40034106].includes(code))) {
          rejected=true;
          return;
        }
        throw Error('unconfirmed');
      }
      stream=data.id;
      index++;
    }
    function update(raw) {
      if (closed || unknown || rejected || superseded || changed || !access) return;
      if(!raw || raw.length>1200 || !raw.startsWith(last)) {changed=true;return;}
      const previous=last;
      last=raw;
      if (pending || index>=2 || now()-lastStart<600) return;
      const text=candidate(previous);
      if(!text.startsWith(packet) || text.length<packet.length+5 || text.length>=raw.length) return;
      pending=post(text,false).catch(()=>{unknown=true;cooldown=now()+300000;})
        .finally(()=>{pending=null;});
    }
    Promise.resolve().then(()=>token()).then(t=>{access=t;}).catch(()=>{});
    let result;
    try {result=await source({sid,prompt},update,log,observeLimit);
      observeLimit(result?.text);}
    catch {result={};}
    closed=true;
    log('daily source-ended',elapsed());
    if(pending) await pending;
    if(!packet && result?.notSent) {log('daily cli-fallback');return false;}
    if(superseded) return true;
    if(unknown) {log('daily unknown',index);onDone(false);return true;}
    const raw=result?.text||'';
    const {text,tag}=split(verify?await verify(raw):raw);
    const full=text || (result?.text?'收到啦。':'主人，这次没有拿到完整回复，请稍后再试。');
    if(!index) {
      if (await send(full,2)===false) return true;
      if(text) sticker(tag,full,false);
      log('daily plain',rejected?'refused':text?'complete':'incomplete',elapsed());
      return true;
    }
    const exact=!!text && full.startsWith(packet);
    const final=exact?full:packet+'\n（后续内容发生变化或未确认，本次回复已停止。）';
    await pause(Math.max(0,600-(now()-lastStart)));
    try {
      await post(final,true);
    } catch {
      cooldown=now()+300000;
      log('daily unknown',index);
      onDone(false);
      return true;
    }
    log('daily finished',index,exact?'exact':'interrupted',elapsed());
    onDone(exact);
    if(exact) sticker(tag,full,true);
    return true;
  };
}
