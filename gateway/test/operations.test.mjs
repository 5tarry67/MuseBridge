import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,existsSync,readFileSync,utimesSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {cleanOwnerFiles} from '../src/owner-files.mjs';
import {quotaLedger,quotaReset,bridgeQuota,usageSummary} from '../src/gateway-state.mjs';
import {groupImages,prepareGroup} from '../src/group-images.mjs';

function directory(t){
  const d=mkdtempSync(join(tmpdir(),'review-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));return d;
}
test('cleanup limits deletion to old single files in gateway UUID folders',async t=>{
  const dir=directory(t);
  const old=new Date(Date.now()-31*86400000);
  function archive(name=randomUUID(),stamp=old,multi=false){
    const d=join(dir,name);mkdirSync(d);
    const f=join(d,'note.txt');writeFileSync(f,'ok');utimesSync(f,stamp,stamp);
    if(multi)writeFileSync(join(d,'extra'),'ok');
    utimesSync(d,old,old);return f;
  }
  const expired=archive(),fresh=archive(randomUUID(),new Date()),manual=archive('manual'),multiple=archive(randomUUID(),old,true);
  if(process.platform!=='win32'){
    const d=join(dir,randomUUID());mkdirSync(d);
    symlinkSync(manual,join(d,'link'));utimesSync(d,old,old);
  }
  assert.deepEqual(await cleanOwnerFiles(dir),{removed:1,bytes:2,errors:0});
  assert(!existsSync(expired));assert([manual,fresh,multiple].every(existsSync));
  assert.equal((await cleanOwnerFiles(dir)).removed,0);
});
test('only explicit future quota resets persist; private response text is discarded',t=>{
  const file=join(directory(t),'quota.json');
  let now=Date.parse('2026-12-31T11:00:00Z');
  const clock=()=>now,store=quotaLedger(file,clock);
  assert.equal(quotaReset('usage limit reset_at 2026-12-31T13:00:00Z',now),now+7200000);
  assert.equal(quotaReset('usage limit retry_after 60',now),now+60000);
  assert.equal(quotaReset('usage limit resets_at '+(now/1000+3600),now),now+3600000);
  assert.equal(quotaReset('额度已达上限，北京时间 00:10 重置',now),now+18600000);
  assert.equal(quotaReset('普通对话 北京时间 22:00',now),null);
  assert.equal(quotaReset('quota exceeded',now),null);
  store.observe('usage limit reached. resets at 2026-12-31T20:00:00+08:00 unrelated data');
  assert.match(quotaLedger(file,clock).summary(),/20:00/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file,'utf8'))),['at','reset']);
  now+=3600000;assert.match(store.summary(),/暂无/);
  assert.equal(store.summary(''),'');
});
const checked='2027-01-01T04:00:00Z',now=Date.parse(checked);
function sample(){
  return {ok:true,usage:{checked_at:checked,codex:{observed_at:'2027-01-01T03:58:00.123Z',
    recent_limit_message:'private',rate_limits:{limit_id:'codex',
      secondary_window:{window_minutes:300,used_percent:75,resets_at_iso:'2027-01-01T09:00:00Z'},
      primary_window:{window_minutes:10080,used_percent:15,resets_at_iso:'2027-01-08T04:00:00.000Z'}}},
    agy:{ok:true,data:{response:'private',command:{data:{groups:[
      {name:'Gemini Models',buckets:[
        {window:'weekly',remaining_fraction:0.654321,reset_time:'2027-01-03T08:00:00.123456Z'},
        {window:'5h',remaining_fraction:0,reset_time:'2027-01-01T17:00:00+08:00'}]},
      {name:'Claude and GPT models',buckets:[{window:'weekly',remaining_fraction:1}]},
      {name:'private',buckets:[{window:'weekly',remaining_fraction:0.5}]}
    ]}}}}}};
}
test('usage shows remaining by window, distinguishes the Codex snapshot, and omits raw metadata',()=>{
  const text=usageSummary(sample(),now);
  assert.match(text,/Codex · 快照 01-01 11:58\n5 小时 25% · 重置 01-01 17:00\n每周 85% · 重置 01-08 12:00/);
  assert.match(text,/AGY · Gemini\n5 小时 0% · 重置 01-01 17:00\n每周 65.43% · 重置 01-03 16:00/);
  assert.match(text,/AGY · Claude \/ GPT\n每周 100% · 重置 未提供/);
  assert.match(text,/查询于 01-01 12:00/);
  assert.doesNotMatch(text,/private/);
});
test('missing, invalid and expired values cannot look like live balances; either tool can fail alone',()=>{
  const r=sample(),limits=r.usage.codex.rate_limits;
  r.usage.agy.ok=false;
  limits.secondary_window.resets_at_iso=checked;
  limits.primary_window.used_percent=null;
  let text=usageSummary(r,now);
  assert.match(text,/已到重置时间/);assert.match(text,/每周 未知/);assert.match(text,/AGY · 暂时无法查询/);
  assert.doesNotMatch(text,/%/);
  r.usage.agy.ok=true;r.usage.codex=null;
  const bucket=r.usage.agy.data.command.data.groups[0].buckets[0];
  bucket.remaining_fraction=3;bucket.reset_time='private';
  text=usageSummary(r,now);
  assert.match(text,/暂无用量快照/);assert.match(text,/每周 未知 · 重置 未提供/);
  assert.doesNotMatch(text,/private|300%/);
  assert.match(usageSummary({ok:false,error:'private'}),/PC Bridge/);
});
test('one fixed read per concurrent batch; offline, timeout, spawn and parse failures stay private',async()=>{
  const calls=[];
  const query=bridgeQuota((file,args,opts,finish)=>calls.push({file,args,opts,finish}));
  const a=query(),b=query();
  assert.equal(calls.length,1);assert.equal(calls[0].file,'/usr/local/bin/pc-bridge');
  assert.deepEqual(calls[0].args,['usage']);assert.equal(calls[0].opts.shell,false);
  assert.equal(calls[0].opts.timeout,30000);
  calls[0].finish(null,JSON.stringify(sample()));
  assert.match(await a,/Gemini/);assert.equal(await a,await b);
  for(const err of [null,Error('private')]){
    const next=query();calls.at(-1).finish(err,'private','private');
    const reply=await next;assert.match(reply,/PC Bridge/);assert.doesNotMatch(reply,/private/);
  }
  assert.equal(calls.length,3);
  assert.match(await bridgeQuota(()=>{throw Error('private');})(),/PC Bridge/);
});
const img={content_type:'image/png',url:'https://qqbot.ugcimg.cn/1'};
test('quoted duplicate retains attribution, file or mixed attachment stays blocked',()=>{
  const event={attachments:[img],msg_elements:[{attachments:[img]}]};
  assert.equal(groupImages(event).length,1);assert(groupImages(event)[0].quoted);
  event.msg_elements[0].attachments.push({...img,content_type:'file',filename:'a.png'});
  assert.equal(groupImages(event),null);
});
test('parallel third image queues, then completes and cleans up',async t=>{
  const dir=directory(t),start=Promise.withResolvers(),events=[];
  let n=0;
  const run=()=>prepareGroup(groupImages({attachments:[img]}),dir,()=>true,async()=>{
    n++;await start.promise;return new Response('image');
  },v=>events.push(v),async()=> 'R');
  const three=[run(),run(),run()];
  await Promise.resolve();assert.equal(n,2);assert(events.includes('group_image_queued'));
  start.resolve();
  for(const x of await Promise.all(three)){assert.equal(x.count,1);await x.cleanup();}
  assert.equal(n,3);
});
test('image failures expose only static reason codes, never a signed address',async t=>{
  const dir=directory(t),events=[];
  const items=groupImages({attachments:[{...img,url:img.url+'?sig=hidden'},{...img,url:''}]});
  assert.equal(await prepareGroup(items,dir,()=>true,async()=>new Response('',{status:403}),v=>events.push(v)),null);
  assert.deepEqual(events,['group_image_missing_url','group_image_forbidden']);
});
