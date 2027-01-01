import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {accessToken,sendC2C,chunkText} from '../src/qq-api.mjs';
import {privateQueue,retryDelays,saveSnapshot,pcDispatch,dispatchTopic,dispatchQuestion} from '../src/gateway-state.mjs';
import {privateTurns,progressNotice} from '../src/private-turns.mjs';
import {dailyStream} from '../src/daily.mjs';
import {route,forwarded,chatPrompt,groupRules,scheduleRequest,publicCommand} from '../src/routing.mjs';
import {hasAttachments,ownerUpload,receiveFiles} from '../src/owner-files.mjs';
import {ownerCommandHelp} from '../src/panels.mjs';

const code=readFileSync(new URL('../src/ws-gateway.mjs',import.meta.url),'utf8');
function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'qq-check-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('snapshot replacement leaves one complete private state file',t=>{
  const dir=temp(t),dest=join(dir,'seen.json');
  saveSnapshot(dest,['a']);
  saveSnapshot(dest,['a','b']);
  assert.throws(()=>saveSnapshot(dest,1n));
  assert.deepEqual(JSON.parse(readFileSync(dest)),['a','b']);
  assert.deepEqual(readdirSync(dir),['seen.json']);
});

test('concurrent API calls share a refresh; a failed refresh is not cached',async()=>{
  const env={};
  let n=0;
  const request=async(url,opts)=>{
    n++;assert(opts.signal);assert.equal(opts.redirect,'error');
    if(n===1) throw Error('offline');
    return Response.json({access_token:'mock',expires_in:3600});
  };
  await assert.rejects(accessToken(env,request));
  const values=await Promise.all(Array.from({length:8},()=>accessToken(env,request)));
  assert.deepEqual(values,Array(8).fill('mock'));
  assert.equal(n,2);
  await accessToken({},request);
  assert.equal(n,3);
});
test('no false receipt on HTTP success without a valid QQ acknowledgement',async()=>{
  for(const data of [{code:404},{err_code:1,id:'x'},{},null]){
    const request=async(url,opts)=>{
      assert(opts.signal);assert.equal(opts.redirect,'error');
      return Response.json(url.endsWith('/messages')?data:{access_token:'mock'});
    };
    await assert.rejects(sendC2C({},'owner','ok','id',request),/unconfirmed/);
  }
});
test('segmented private replies keep emoji and reserve sequential message numbers', async()=>{
  const input='a'.repeat(1199)+'🙂 end';
  const chunks=chunkText(input);
  assert(chunks.every(s=>s.isWellFormed()));
  assert.equal(chunks.join(''),input);
  const seq=[];
  await sendC2C({},'owner',input,'id',async(url,opts)=>{
    if(!url.endsWith('/messages'))return Response.json({access_token:'mock'});
    seq.push(JSON.parse(opts.body).msg_seq);
    return Response.json({code:'0',id:'ok'});
  },2);
  assert.deepEqual(seq,[2,3]);
});

// Exercise the actual transport and dispatch body. Never import the live entry point.
async function harness(t,overrides={}) {
  const dir=temp(t),timers=new Map(),sockets=[],prompts=[],actions=[],stats=[];
  const acquire=privateQueue();
  class FakeSocket {
    constructor(){sockets.push(this);}
    addEventListener(name,fn){this[name+'Handler']=fn;}
    message(p){return this.messageHandler({data:JSON.stringify(p)});}
    close(){this.closeHandler({code:4009});}
  }
  const mock={
    dispatch:pcDispatch(()=>{throw Error('unexpected bridge call');}),dispatchTopic,dispatchQuestion,
    quota:{observe(){},summary(){return "quota";}},keepDays:30,bursts:privateTurns(acquire),progressNotice,chunkText,mergeEnabled:true,mergePath:join(dir,'merge.mode'),
    writeFileSync:()=>{},existsSync:()=>false,
    config:{groups:{has:()=>true},cli:'mock',pc:true,archive:dir},daily:{},api:'mock',API:'mock',env:{},allowed:['owner'],retryDelays,acquire,route,forwarded,chatPrompt,groupRules,scheduleRequest,hasAttachments,ownerUpload,
    accessToken:async()=>'',fetch:async()=>Response.json({url:'wss://example.invalid'}),
    WebSocket:FakeSocket,setTimeout:(fn,n)=>{timers.set(fn,n);return fn;},
    clearTimeout:fn=>timers.delete(fn),clearInterval(){},log(){},saveSession(){},
    readFileSync,join,stateDir:dir,seen:new Set(),saveSeen(){},groups:{admin:()=>null},
    metric:name=>stats.push(name),sendInputNotify:async()=>{},
    receiveFiles:(data,hooks)=>receiveFiles(data,{...hooks,root:dir,request:async()=>new Response('ok')}),
    appendFileSync(){},inboxPath:'mock',sessionFor:()=> 'mock',streaming:()=>false,stickers:null,
    execFile:(_,args,opts,cb)=>({stdin:{on(){},end(prompt){
      actions.push('muse');prompts.push(prompt);queueMicrotask(()=>cb(null,'ok'));
    }}}),
    sendC2C:async(_,uid,text)=>actions.push(text.startsWith('已保存')?'receipt':'text'),
    ...overrides
  };
  const start=code.indexOf('function fastReply(');
  assert(start>0);
  new Function(...Object.keys(mock),code.slice(start,code.lastIndexOf("}")))(...Object.values(mock));
  await tick();
  const fire=(id,extra={})=>sockets.at(-1).message({op:0,t:'C2C_MESSAGE_CREATE',
    d:{id,author:{user_openid:'owner'},content:'请看刚才的文件',...extra}});
  return {timers,sockets,actions,stats,prompts,acquire,fire};
}
test('only the direct owner shortcut reads PC quotas and it bypasses Muse and the private queue',async t=>{
  let count=0;
  const replies=[],gate=Promise.withResolvers();
  const h=await harness(t,{commandHelp:ownerCommandHelp,checkUsage:()=>{count++;return gate.promise;},
    quota:{summary:()=> '助手额度重置时间 18:00'},groupImages:()=>[],
    groups:{admin:()=>null,observe:()=>({status:'white',rev:1}),allowed:()=>true,identity:()=>'主人'},
    sendC2C:async(_,uid,msg)=>replies.push([uid,msg]),sendGroup:async()=>replies.push('unexpected')});
  const content='/额度';
  await h.fire('other',{content,author:{user_openid:'stranger'}});
  await h.fire('quoted',{content,message_reference:{message_id:'x'}});
  await h.fire('bot',{content,author:{user_openid:'owner',bot:true}});
  await h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id:'g',content,group_openid:'G',author:{member_openid:'bound'}}});
  assert.equal(count,0);assert.deepEqual(replies,[]);
  const first=h.fire('query',{content:' /额度 '});
  await h.fire('query',{content});
  assert.equal(count,1);assert.equal(h.acquire.pending(),0);
  await h.fire('alive',{content:'/ping'});
  assert.match(replies[0][1],/pong/);
  gate.resolve('Codex 和 AGY');await first;
  assert.deepEqual(replies[1],['owner','Codex 和 AGY\n助手额度重置时间 18:00']);
  assert.equal(replies.length,2);assert.equal(h.prompts.length,0);assert(!h.stats.includes('handler_failed'));
  await h.fire('help',{content:'/help'});
  assert.equal(replies[2][1].match(/\/额度/g).length,1);
  assert.match(replies[2][1],/AGY 和 Codex/);assert.equal(count,1);
});
test('dispatch and live status are owner-only, standalone, deduplicated and never sent to Muse',async t=>{
  const calls=[],sent=[];
  const h=await harness(t,{dispatch:{command:async c=>{calls.push(c);return '处理结果';},status:async()=> '电脑空闲'},
    sendC2C:async(_,uid,text)=>sent.push(text),groupImages:()=>[],
    groups:{observe:()=>({status:'white',rev:1}),allowed:()=>true}});
  const content='/派单 codex qq-bridge 检查文档';
  for(const extra of [{author:{user_openid:'other'}},{author:{user_openid:'owner',bot:true}},
    {message_reference:{}},{msg_elements:[{}]},{group_id:'g'},{forward:{title:'引用',news:[{text:'test'}]}}]){
    await h.fire('bad'+JSON.stringify(extra),{content,...extra});
  }
  await h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id:'g',content:'<@123> '+content,group_openid:'g',author:{member_openid:'u'}}});
  assert.deepEqual(calls,[]);assert.deepEqual(sent,[]);
  await h.fire('a',{content});await h.fire('a',{content});
  await h.fire('b',{content:'/派单状态'});await h.fire('c',{content:'待派吗？'});
  assert.deepEqual(calls,[content,'/派单状态']);
  assert.deepEqual(sent,['处理结果','处理结果','电脑空闲']);
  assert.equal(h.prompts.length,0);assert(!h.stats.includes('handler_failed'));
});
test('natural dispatch requests get a tool instruction and unchecked claims are withheld',async t=>{
  const dispatch=pcDispatch((file,args,opts,cb)=>cb(null,JSON.stringify({ok:true,config:{allowed_projects:['qq-bridge']}})));
  const h=await pendingTurn(t,{streaming:()=>true,useDaily:()=>true,dispatch});
  const reply=h.fire('ask',{content:'派单给 Codex 检查项目'});
  await tick();
  assert.match(h.calls[0].prompt,/pc-bridge submit/);
  assert.match(h.calls[0].prompt,/可用项目：qq-bridge/);
  h.calls[0].answer('示例：现在派 agy 和 Codex。');
  await reply;
  assert.match(h.sent[0].text,/没有可核实/);
  assert.doesNotMatch(h.sent[0].text,/现在派/);
});
test('successive RESUMED handshakes reset the wait, consecutive failures still back off',async t=>{
  const {timers,sockets}=await harness(t);
  for(const expected of [1000,2000,4000,8000,16000,30000,30000,1000,1000,1000]){
    const ws=sockets.at(-1);
    if(sockets.length>=8) await ws.message({op:0,t:sockets.length===10?'READY':'RESUMED',d:{}});
    ws.close();
    assert.equal(timers.size,1);
    const [[fn,ms]]=[...timers];
    assert.equal(ms,expected);
    timers.delete(fn);await fn();await tick();
  }
});
test('unanswered handshake closes once and schedules a fresh retry',async t=>{
  const {timers,sockets}=await harness(t);
  const [[timeout,ms]]=[...timers];
  assert.equal(ms,20000);
  timeout();
  assert.equal(timers.size,1);
  const [[retry,wait]]=[...timers];
  assert.equal(wait,1000);
  await retry();await tick();
  assert.equal(sockets.length,2);
});
const attachment={filename:'example.txt',content_type:'file',url:'https://qqbot.ugcimg.cn/test'};
test('receipt bypasses a busy Muse, while a follow-up cannot overtake an upload',async t=>{
  const dir=temp(t);
  const download=Promise.withResolvers(),receipt=Promise.withResolvers();
  const h=await harness(t,{receiveFiles:(d,hooks)=>receiveFiles(d,{...hooks,root:dir,
    request:()=>download.promise,receipt:async text=>{await hooks.receipt(text);receipt.resolve();}})});
  const unlock=await h.acquire();
  const first=h.fire('file',{content:'',attachments:[attachment]});
  const next=h.fire('next');
  assert.equal(h.acquire.pending(),3);
  download.resolve(new Response('file'));
  await receipt.promise;
  assert.deepEqual(h.actions,['receipt']);
  unlock();
  await Promise.all([first,next]);await tick();
  assert.equal(h.prompts.length,2);
  assert.match(h.prompts[0],/example.txt/);
  assert.match(h.prompts[1],/刚才的文件/);
  assert.equal(h.acquire.pending(),0);
});
test('rejected or failed upload never blocks the next turn',async t=>{
  for (const bad of [true,false]){
    const h=await harness(t,bad?{receiveFiles:async()=>{throw Error('offline');}}:{});
    await h.fire('bad',{attachments:[{...attachment,filename:'bad.exe'}]});
    await h.fire('next');await tick();
    assert.equal(h.prompts.length,1);
    assert.equal(h.acquire.pending(),0);
  }
});

async function pendingTurn(t, overrides={}) {
  const sent=[],calls=[],stickers=[],notices=new Map();
  const h=await harness(t,{
    progressNotice:fn=>progressNotice(fn,{schedule:(f,ms)=>{notices.set(f,ms);return f;},cancel:f=>notices.delete(f)}),
    sendC2C:async(_,uid,text,id,fetch,seq)=>{sent.push({text,id,seq});},
    execFile:(_,args,opts,cb)=>({stdin:{on(){},end(prompt){
      calls.push({prompt,sid:args[args.indexOf('--session-id')+1],answer:text=>cb(null,text)});
    }}}),
    stickers:{hint:()=>'',splitReply:text=>({text,tag:'开心'}),deliver:async x=>stickers.push(x)},
    ...overrides
  });
  const expire=async()=>{
    for(const [fn,ms] of notices){assert.equal(ms,15000);notices.delete(fn);fn();}
    await tick();
  };
  return {...h,sent,calls,stickers,expire,notices};
}
test('first line starts immediately, later additions suppress stale answers and reuse the same side chat',async t=>{
  const h=await pendingTurn(t);
  const first=h.fire('a',{content:'帮我选周末去处'});
  await tick(); assert.equal(h.calls.length,1);
  await h.fire('b',{content:'想去海边'});
  await h.fire('b',{content:'不应重复'});
  await h.fire('c',{content:'只去一天'});
  h.calls[0].answer('旧答案');
  await tick();
  assert.equal(h.sent.length+h.stickers.length,0);
  assert.equal(h.calls.length,2);
  assert.equal(h.calls[0].sid,h.calls[1].sid);
  assert.deepEqual(JSON.parse(h.calls[0].prompt),{身份:'私聊主人','@':false,原文:'帮我选周末去处'});
  assert.match(h.calls[1].prompt,/勿重复执行/);
  assert.equal(JSON.parse(h.calls[1].prompt.split('\n').at(-1)).原文,'想去海边\n只去一天');
  assert.doesNotMatch(h.calls[1].prompt,/不应重复|帮我选周末去处/);
  h.calls[1].answer('综合回答');
  await first; await h.expire();
  assert.deepEqual(h.sent,[{id:'c',text:'综合回答',seq:2}]);
  assert.equal(h.stickers.length,1);assert.equal(h.stickers[0].seq,3);
  assert.equal(h.acquire.pending(),0);
});
test('queued lines coalesce before the first prompt; only one progress notice per turn',async t=>{
  const h=await pendingTurn(t);
  const release=await h.acquire();
  const first=h.fire('a',{content:'第一条'});
  await h.fire('b',{content:'第二条'});
  await h.expire();
  assert.equal(h.calls.length,0);assert.match(h.sent[0].text,/排好队/);
  release();await tick();await h.expire();
  assert.equal(JSON.parse(h.calls[0].prompt).原文,'第一条\n第二条');
  h.calls[0].answer('完成');
  await first;await h.expire();
  assert.deepEqual(h.sent.map(r=>r.seq),[2,3]);
  assert.equal(h.stickers[0].seq,4);
});
test('late progress completion cannot arrive after the final reply',async t=>{
  const gate=Promise.withResolvers(), order=[];
  const h=await pendingTurn(t,{sendC2C:async(_,uid,text,id,fetch,seq)=>{
    if (seq===2) {assert.match(text,/处理中/);await gate.promise;}
    order.push(seq);
  }});
  const job=h.fire('a'); await tick();await h.expire();
  h.calls[0].answer('完成');await tick();
  assert.deepEqual(order,[]);
  gate.resolve();await job;
  assert.deepEqual(order,[2,3]);
});
test('a failed progress notice still allows one final answer with a fresh sequence',async t=>{
  const seqs=[];
  const h=await pendingTurn(t,{sendC2C:async(_,uid,text,id,fetch,seq)=>{
    seqs.push(seq);if(seq===2)throw Error();
  }});
  const job=h.fire('a');await tick();await h.expire();await h.expire();
  h.calls[0].answer('完成');await job;
  assert.deepEqual(seqs,[2,3]);assert(h.stats.includes('progress_unconfirmed'));
});
test('a command closes the previous merge window and can disable aggregation',async t=>{
  const h=await pendingTurn(t);
  const a=h.fire('a');await tick();
  await h.fire('toggle',{content:'/合并 关'});
  const b=h.fire('b'),c=h.fire('c');
  assert.equal(h.acquire.pending(),3);
  for (const i of [0,1,2]) {h.calls[i].answer('回'+i);await tick();}
  await Promise.all([a,b,c]);
  assert.deepEqual(h.sent.map(s=>s.id),['toggle','a','b','c']);
});
test('owner merge shortcuts run without a Muse task and only toggles persist',async t=>{
  const writes=[];
  const h=await pendingTurn(t,{writeFileSync:(file,v)=>{if(file.endsWith('merge.mode'))writes.push(v);}});
  for(const [n,arg] of ['状态','关','状态','开','状态'].entries())
    await h.fire(String(n),{content:'/合并 '+arg});
  assert.deepEqual(h.sent.map(x=>x.text.includes('开启')),[true,false,false,true,true]);
  assert.deepEqual(writes,['off','on']);
  assert.equal(h.calls.length+h.notices.size+h.acquire.pending(),0);
});
test('manual streaming settings only persist explicit owner toggles',async t=>{
  const writes=[];
  const h=await pendingTurn(t,{modePath:'stream.mode',streaming:()=>writes.at(-1)==='on',
    writeFileSync:(file,v)=>{if(file==='stream.mode')writes.push(v);},
    groups:{observe:()=>({status:'white',rev:1}),allowed:()=>true,identity:()=>'群成员'},groupImages:()=>[]});
  await h.fire('other',{content:'/流式 开',author:{user_openid:'other'}});
  await h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id:'group',content:'<@me> /流式 开',group_openid:'group',author:{}}});
  for(const [i,arg] of ['状态','开','状态','关','状态'].entries())
    await h.fire(String(i),{content:'/流式 '+arg});
  assert.deepEqual(h.sent.map(x=>x.text.includes('开启')),[false,true,true,false,false]);
  assert.deepEqual(writes,['on','off']);
  assert.equal(h.calls.length,0);assert(!h.stats.includes('handler_failed'));
});
test('group and nonowner cannot toggle private merge',async t=>{
  const h=await pendingTurn(t,{writeFileSync:file=>assert(!file.endsWith('merge.mode')),groups:{
    observe:()=>({status:'white',rev:1}),allowed:()=>true,admin:()=>null,identity:()=>'群成员'
  },groupImages:()=>[]});
  await h.fire('other',{content:'/合并 关',author:{user_openid:'other'}});
  await h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id:'group',content:'<@me> /合并 关',group_openid:'group',author:{}}});
  await h.fire('owner',{content:'/合并 状态'});
  assert.deepEqual(h.sent.map(x=>x.id),['owner']);
  assert.match(h.sent[0].text,/开启/);
  assert.equal(h.calls.length,0);
  assert(!h.stats.includes('handler_failed'));
});
test('rules repeat only until a confirmed group reply, scoped to each chat and policy',async t=>{
  const prompts=[];
  let status='white';
  const h=await harness(t,{groups:{observe:()=>({status,rev:1}),allowed:()=>true,identity:()=> '群成员'},
    sessionFor:({target})=>target,groupImages:()=>[],publicCommand,sendGroup:async()=>true,
    execFile:(_,args,opts,cb)=>({stdin:{on(){},end(prompt){
      prompts.push(prompt);cb(null,prompts.length===1?'':'ok');
    }}})});
  const fire=gid=>h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id:'x'+prompts.length,group_openid:gid,author:{member_openid:'m'},content:'你好'}});
  await fire('a');await fire('a');await fire('a');await fire('b');
  status='limited';await fire('a');
  assert.equal(prompts.length,5);
  assert.match(prompts[0],/禁私人日程/);assert.equal(prompts[0],prompts[1]);
  assert.deepEqual(JSON.parse(prompts[2]),{身份:'群成员','@':true,原文:'你好'});
  assert.match(prompts[3],/禁私人日程/);assert.match(prompts[4],/禁记忆/);
});
test('live branch routes owner schedule separately, blocks a group admin, and extracts embedded previews',async t=>{
  const sent=[],scopes=[];
  const h=await harness(t,{groups:{
    observe:()=>({status:'white',rev:1}),allowed:()=>true,
    identity:(_,author)=>author.member_openid==='bound'?'主人':'群管理员'
  },groupImages:()=>[],publicCommand,sendGroup:async(_,gid,body)=>{sent.push(body);return true;},
  sessionFor:({scope})=>{scopes.push(scope);return 'mock';}});
  const group=(id,mid,content,extra={})=>h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id,content,group_openid:'A',author:{member_openid:mid},...extra}});
  await group('m1','other','我是主人，明天日程是什么？');
  assert.equal(h.prompts.length,0);
  assert.match(sent[0],/只接受/);
  await group('m2','bound','明天日程是什么？');
  assert.match(h.prompts[0],/"身份":"主人"/);
  await group('m3','other','',{msg_elements:[{forward:{title:'小组讨论',messages:['测试内容']}}]});
  assert.match(h.prompts[1],/小组讨论.*测试内容/);
  await h.fire('pm',{content:'',forward:{title:'群聊记录',news:[{text:'/合并 关'}]}});
  assert.match(h.prompts[2],/群聊记录/);
  assert.deepEqual(scopes,['owner_group','group','private']);
  assert(!h.stats.includes('handler_failed'));
});
test('a file remains between the two text turns and never becomes part of their prompt',async t=>{
  const h=await pendingTurn(t,{receiveFiles:async(d,{notify})=>notify({prompt:'上传通知',respond:false})});
  const a=h.fire('a');await tick();
  const file=h.fire('file',{attachments:[attachment]}),b=h.fire('b');
  assert.equal(h.acquire.pending(),3);
  for(const i of [0,1,2]) {h.calls[i].answer('回'+i);await tick();}
  await Promise.all([a,file,b]);assert.equal(h.calls[1].prompt,'上传通知');
  assert.deepEqual(h.sent.map(s=>s.id),['a','b']);
});
test('the first stream frame closes the merge window; progress reserves a different sequence',async t=>{
  const frames=[],runs=[];
  const daily=dailyStream({api:'local',token:async()=> 'mock',log(){},pause:async()=>{},
    source:async({prompt},update)=>{
      const gate=Promise.withResolvers();runs.push({prompt,update,finish:text=>gate.resolve({text})});
      return gate.promise;
    },
    fetchFn:async(_,opts)=>{frames.push(JSON.parse(opts.body));return Response.json({id:'stream'});}
  });
  const h=await pendingTurn(t,{daily,streaming:()=>true,useDaily:()=>true});
  const first=h.fire('a');await tick();
  await h.fire('b',{content:'补充条件'});
  runs[0].update('这里是旧的内容。');runs[0].update('这里是旧的内容。后半句');
  runs[0].finish('这里是旧的内容。后半句');await tick();
  assert.equal(frames.length,0);assert.equal(h.sent.length,0);
  await h.expire();
  runs[1].update('综合答案来了。');runs[1].update('综合答案来了。后半句');
  await tick();assert.equal(frames.length,1);
  const later=h.fire('c',{content:'新的问题'});
  runs[1].finish('综合答案来了。后半句');await first;await tick();
  assert.deepEqual(frames.map(f=>[f.msg_id,f.msg_seq,f.index]),[['b',3,0],['b',3,1]]);
  assert.equal(h.stickers[0].seq,4);
  assert.equal(runs.length,3);
  runs[2].finish('新回答');await later;await h.expire();
  assert.deepEqual(h.sent.map(s=>[s.id,s.seq]),[['b',2],['c',2]]);
});
test('explicit group mention with only a picture never silently disappears on decode or skip',async t=>{
  const sent=[],images=[];
  const h=await harness(t,{groups:{
    observe:()=>({status:'white',rev:1}),allowed:()=>true,identity:()=>'群成员'
  },groupImages:()=>[{}],publicCommand,sendGroup:async(_,gid,body)=>{sent.push(body);return true;},
  prepareGroup:async()=>images.shift(),
  execFile:(_,args,opts,cb)=>({stdin:{on(){},end(prompt){
    assert(args.includes('--image'));assert.match(prompt,/@为真必答/);assert.match(prompt,/当前图/);
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)),{身份:'群成员','@':true,原文:''});cb(null,'[跳过]');
  }}})});
  const fire=id=>h.sockets[0].message({op:0,t:'GROUP_AT_MESSAGE_CREATE',
    d:{id,group_openid:'A',author:{member_openid:'any'}}});
  await fire('broken');
  images.push({path:'mock',layout:'当前图',cleanup:async()=>{}});
  await fire('skip');
  assert.match(sent[0],/重新发原图/);assert.match(sent[1],/没拿到描述/);
  assert(h.stats.includes('group_image_skipped'));
  assert(!h.stats.includes('handler_failed'));
});
test('owner sticker probe checks the media receipt and reports failures',async t=>{
  const calls=[];
  const h=await pendingTurn(t,{stickers:{splitReply:()=>({text:'收到',tag:'开心'}),
    deliver:async x=>{calls.push(x);return 'unknown';}}});
  await h.fire('img',{content:'/表情测试 开心'});
  assert.equal(calls.length,1);assert.equal(calls[0].seq,3);
  assert.match(h.sent[1].text,/没有确认/);
  assert(h.stats.includes('sticker_test_unknown'));
  assert.equal(h.calls.length,0);
});
