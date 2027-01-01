import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {privateQueue,eligible,dailyStream} from '../src/daily.mjs';
import {dailyReady,launchDenied} from '../src/daily-runner.mjs';
test('health check requires a real runner parse result and never supplies a chat',()=>{
  let python,path;
  const probe=(status,submitted)=>dailyReady((file,args,options)=>{
    assert.equal(file,'python3');
    assert.equal(options.input,'');
    assert.equal(args[0],'-I');
    python=file;path=args[1];
    return {status,stdout:JSON.stringify({event:'error',reason:'JSONDecodeError',submitted})};
  });
  assert(probe(1,false));
  assert(!probe(1,true));assert(!probe(2,false));assert(!dailyReady(()=>({status:1,stdout:''})));
  const denied=python+": can't open file '"+path+"': [Errno 13] Permission denied\n";
  assert(launchDenied(2,denied));
  assert(!launchDenied(1,denied));assert(!launchDenied(2,'Permission denied'));
  assert(!launchDenied(2,denied+'more output'));
});
const meta={scope:'private',target:'owner',owner:'owner',id:'m',sid:'s',prompt:'secret prompt',
  content:'今天好累啊',attachments:[],quote:''};
const a='今天辛苦啦。',b=a+'先歇一歇吧。',c=b+'明天再继续。';
function setup(generate,problem=''){
  const frames=[],plain=[],tags=[],logs=[],done=[];
  let time=0;
  const run=dailyStream({api:'https://invalid.example',token:async()=>'mock',log:(...args)=>logs.push(args),
    now:()=>time,pause:async ms=>{time+=ms;},
    source:async (input,update)=>{await tick();return generate(update,async()=>{await tick();time+=601;});},
    fetchFn:async(url,opt)=>{
      const frame=JSON.parse(opt.body);frames.push(frame);
      if(problem==='lost') throw Error();
      if(problem==='reject') return {ok:false,status:403,json:async()=>({code:40034105})};
      return {ok:true,status:200,json:async()=>({id:problem==='changed' && frame.index?'new':'id'})};
    }});
  const go=verify=>run({...meta,verify,send:(...args)=>plain.push(args),onDone:ok=>done.push(ok),
    sticker:(...args)=>tags.push(args),
    split:text=>({text:text.split('[表情包')[0],tag:text.includes('[表情包:安慰]')?'安慰':null})});
  return {go,frames,plain,tags,logs,done};
}
test('owner chat only',()=>{
  assert(eligible(meta));
  for(const override of [{scope:'group'},{target:'other'},{content:'帮我查一下天气'},{content:'设置提醒'},
   {content:'写代码'},{quote:'quote'},{attachments:[{}]},{content:'/ping'}]) assert(!eligible({...meta,...override}));
});
test('serial queue without cross-turn overlap',async()=>{
  const lock=privateQueue(),release=await lock();let got=false;
  const second=lock().then(unlock=>{got=true;unlock()});
  await tick();assert(!got);release();await second;assert(got);
});
test('sentence confirmed, same bubble with typing seq reserved, no marker fragments',async()=>{
  const x=setup(async(u,advance)=>{
    u(a);u(b);await advance();u(b+'[表情');u(b+'[表情包:安慰]');return {text:b+'[表情包:安慰]'};
  });
  await x.go();
  assert.deepEqual(x.frames.map(f=>f.index),[0,1,2]);
  assert.equal(x.frames[0].content_raw,a);
  assert(x.frames.every(f=>f.msg_seq===2 && f.msg_id==='m' && !f.content_raw.includes('[')));
  assert.equal(x.frames.at(-1).content_raw,b);
  assert.equal(x.frames.at(-1).input_state,10);
  assert.equal(x.frames.at(-1).stream_msg_id,'id');
  assert.deepEqual(x.tags,[['安慰',b,true]]);
  assert.deepEqual(x.done,[true]);assert(!JSON.stringify(x.logs).includes('辛苦'));
});
test('short text returns immediately via normal path',async()=>{
  const x=setup(u=>{u('晚安');return {text:'晚安'}});await x.go();
  assert.deepEqual(x.plain,[['晚安',2]]);assert.equal(x.frames.length,0);
});
test('a dispatch claim cannot escape in a draft before verification',async()=>{
  const claim='示例任务现在派出去，AGY 和 Codex 执行中。';
  const x=setup(async(u,advance)=>{
    u(claim);u(claim+'请稍等。');await advance();return {text:claim};
  });
  await x.go(async()=> '无有效回执');
  assert.equal(x.frames.length,0);assert.deepEqual(x.plain,[['无有效回执',2]]);
});
test('tool-looking drafts are not sent',async()=>{
  const x=setup(u=>{u('正在调用工具。');u('正在调用工具。请等待。');return {text:c}});
  await x.go();assert.equal(x.frames.length,0);assert.equal(x.plain[0][0],c);
});
test('known pre-submit failure allows CLI, unknown result never invokes second path',async()=>{
  assert.equal(await setup(()=>({notSent:true})).go(),false);
  const x=setup(()=>{throw Error()});assert.equal(await x.go(),true);assert.equal(x.plain.length,1);
});
test('a revised unpublished answer is sent once with final text',async()=>{
  const x=setup(u=>{u(a);u('另一段。');return {text:'最终答案'}});
  await x.go();assert.deepEqual(x.plain,[['最终答案',2]]);assert.equal(x.frames.length,0);
});
test('prefix conflict closes the same bubble, no full resend',async()=>{
  const x=setup(u=>{u(a);u(b);return {text:'新的答案'}});await x.go();
  assert.deepEqual(x.done,[false]);assert.equal(x.plain.length,0);
  assert(x.frames.at(-1).content_raw.startsWith(a));assert.equal(x.frames.at(-1).input_state,10);
});
for(const p of ['lost','changed','reject'])test(p+' response and automatic cooldown',async()=>{
  const x=setup(u=>{u(a);u(b);return {text:c}},p);
  assert.equal(await x.go(),true);
  assert.equal(x.plain.length,p==='reject'?1:0);
  assert.equal(await x.go(),false);
  assert.equal(x.frames.length,p==='changed'?2:1);
});
