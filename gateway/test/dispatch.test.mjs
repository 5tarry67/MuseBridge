import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {pcDispatch,dispatchClaim,dispatchQuestion} from '../src/gateway-state.mjs';

const id='tsk_'+crypto.randomUUID();
const created='2027-01-01T06:00:00Z',now=Date.parse(created);
const task={task_id:id,created_at:created,status:'COMPLETED',project:'qq-bridge',mode:'read_only',
  tool:'codex',output:'private',stderr_excerpt:'private'};
const health={ok:true,policy:{busy:false,paused:false},config:{allowed_projects:['qq-bridge']}};
const cmd='/派单 codex qq-bridge 只读分析 foo --mode write';
function fixture(responses) {
  const calls=[],prompts=[];
  const dispatch=pcDispatch((file,args,options,cb)=>{
    calls.push({file,args,options});
    if(args[0]==='submit')prompts.push(readFileSync(args.at(-1),'utf8'));
    const r=responses.shift();
    if(typeof r==='function')return r(cb);
    cb(r?.ok?null:Error('private'),JSON.stringify(r),'private');
  },()=>now);
  return {dispatch,calls,prompts};
}
test('dispatch follow-ups are queries, not permission to retry',async()=>{
  const {dispatch,calls}=fixture([]);
  for(const q of ['待派吗？','请确认是不是派出去了','派出去了没？','排不出去单吗'])
    assert(dispatchQuestion(q),q);
  for(const q of ['你来派单','派单','如何处理待派？','/派单 agy qq-bridge 看看'])assert(!dispatchQuestion(q));
  for(const s of ['状态待派，现在派出去。','现在派 AGY 和 Codex。','已经派出去了',
    '测试 AGY 和 Codex 实时进程。','**已派单**','已 派','Codex 正在跑','派单成功']){
    assert(dispatchClaim(s),s);
    assert.match(await dispatch.verify(s,now),/没有可核实/);
  }
  assert.equal(await dispatch.verify('天气很好。',now),'天气很好。');
  assert.equal(calls.length,0);
});
test('a fabricated, different or old task is not a new receipt',async()=>{
  for(const t of [null,{...task,task_id:id+'a'},{...task,created_at:'2026-12-31T23:00:00Z'},
    {...task,tool:'private'},{...task,status:'private'}]){
    const {dispatch,calls}=fixture([{ok:true,task:t}]);
    assert.match(await dispatch.verify('已派出 '+id,now),/没有可核实/);
    assert.deepEqual(calls.map(x=>x.args),[['status','--task',id]]);
  }
});
test('only the Worker status is returned, never the model claim or raw tool output',async()=>{
  for(const [status,label] of [['TIMED_OUT','执行超时'],['FAILED','执行失败'],['PENDING_APPROVAL','尚未执行'],['RUNNING','执行中']]){
    const {dispatch}=fixture([{ok:true,task:{...task,status}}]);
    const result=await dispatch.verify('AGY 和 Codex 已完成 '+id+' private',now);
    assert(result.includes(label)&&result.includes(id));
    assert.doesNotMatch(result,/已完成|AGY|private/);
  }
});
test('owner read-only request is submitted exactly once, prompt stays out of argv, temporary file removed',async()=>{
  const {dispatch,calls,prompts}=fixture([health,{ok:true,task},health,{ok:true,task}]);
  const result=await dispatch.command(cmd);
  assert.match(result,/Codex · 已完成/);assert(result.includes(id));assert.doesNotMatch(result,/private/);
  assert.equal(calls.length,2);
  const {file,args,options}=calls[1];
  assert.equal(file,'/usr/local/bin/pc-bridge');assert.equal(options.shell,false);
  assert.deepEqual(args.slice(0,-1),['submit','--mode','read_only','--tool','codex','--project','qq-bridge','--prompt-file']);
  assert.deepEqual(prompts,['只读分析 foo --mode write']);assert(!existsSync(args.at(-1)));
  const state=await dispatch.command('/派单状态');
  assert.match(state,/当前没有任务/);assert.match(state,/上次核验的工单/);
});
test('preflight shows approved aliases only; no implicit project substitution or queuing',async()=>{
  const restricted={...health,config:{allowed_projects:['qq-bridge','test-repo','C:/private','bad\nword']}};
  const x=fixture([restricted,restricted,{...health,policy:{busy:true}},
    {...health,policy:{paused:true}},{...health,policy:{cooldown_remaining_sec:42}}]);
  const guide=await x.dispatch.guide();
  assert.match(guide,/qq-bridge、test-repo/);assert.doesNotMatch(guide,/private|word/);
  assert.match(await x.dispatch.command('/派单 agy sample-project 检查演示项目'),/sample-project 不在白名单，未提交/);
  assert.match(await x.dispatch.command(cmd),/其他任务，未提交/);
  assert.match(await x.dispatch.command(cmd),/暂停，未提交/);
  assert.match(await x.dispatch.command(cmd),/42 秒，未提交/);
  assert(x.calls.every(c=>c.args[0]==='health'));
});
test('status shows live worker state separately and never initiates a task',async()=>{
  const {dispatch,calls}=fixture([{ok:true,policy:{busy:true,active_task_id:id}},{ok:true,task:{...task,status:'RUNNING'}},
    {ok:true,policy:{busy:false,cooldown_remaining_sec:38}},{ok:true,task},{ok:true,task},null]);
  assert.match(await dispatch.status(),/Codex · 执行中/);
  assert.match(await dispatch.status(),/冷却剩余 38 秒/);
  assert.match(await dispatch.command('/派单状态 '+id),/已完成/);
  assert.match(await dispatch.status(),/状态未知/);
  assert(!calls.some(x=>x.args[0]==='submit'));
});
test('malformed, unauthorized, offline, busy, failed and ambiguous tasks never cause automatic retries',async()=>{
  const {dispatch,calls}=fixture([health,null]);
  for(const bad of ['/派单','/派单 sh qq-bridge task','/派单 codex ../etc task','/派单状态 --code'])await dispatch.command(bad);
  assert.equal(calls.length,0);
  assert.match(await dispatch.command('/派单 agy other task'),/白名单/);
  assert.match(await dispatch.command(cmd),/不可用/);
  for(const [r,re] of [[{code:'BUSY'},/未提交/],[{code:'COOLDOWN',details:{retry_after_sec:33}},/33 秒/],
    [{task:{...task,status:'FAILED'}},/执行失败/],[{task:{...task,mode:'write'}},/没有可核实/],
    [null,/没有可核实/],[(cb)=>cb({killed:true},'private'),/没有可核实/]]){
    const x=fixture([health,r]);
    assert.match(await x.dispatch.command(cmd),re);assert.equal(x.calls.length,2);
    assert(!existsSync(x.calls[1].args.at(-1)));
  }
});
test('concurrent dispatch is refused, a live status query still works',{timeout:3000},async()=>{
  const started=Promise.withResolvers();
  const x=fixture([health,cb=>started.resolve(cb),health]);
  const first=x.dispatch.command(cmd.replace('codex','agy'));
  const done=await started.promise;
  assert.match(await x.dispatch.command(cmd),/本条未提交/);
  assert.match(await x.dispatch.status(),/尚未拿到回执/);
  done(null,JSON.stringify({ok:true,task:{...task,tool:'agy'}}));
  assert.match(await first,/AGY · 已完成/);
  assert.equal(x.calls.filter(x=>x.args[0]==='submit').length,1);
});
