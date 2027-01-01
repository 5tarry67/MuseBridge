import {randomUUID} from 'node:crypto';
import {readFileSync, renameSync, unlinkSync, writeFileSync, mkdtempSync, rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

// Only publish a complete snapshot. A failed write must leave the last good file intact.
export function saveSnapshot(path, data) {
  const tmp = path + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data), {flag:'wx', mode:0o600});
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function privateQueue() {
  let tail = Promise.resolve(), pending = 0;
  async function acquire() {
    const before = tail;
    let resolve;
    tail = new Promise(done => { resolve = done; });
    pending++;
    await before;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pending--;
      resolve();
    };
  }
  acquire.pending = () => pending;
  return acquire;
}

export function retryDelays() {
  let delay = 1000;
  return {
    connected() { delay = 1000; },
    next() {
      const wait = delay;
      delay = Math.min(delay * 2, 30000);
      return wait;
    },
  };
}

// Parse only an explicit limit and a future reset, never persist source content.
export function quotaReset(value,now=Date.now()){
  if(typeof value!=='string')return null;
  const text=value.slice(0,4096);
  if(!/(?:usage|rate|message|plan|credit|model)[ _-]*limit|quota[ _-]*(?:exceeded|exhausted)|(?:额度|用量|次数|配额).{0,12}(?:上限|用完|耗尽|不足)|已达.{0,8}上限/i.test(text))return null;
  const valid=t=>Number.isSafeInteger(t)&&t>now&&t<=now+90*86400000?t:null;
  const epoch=/(?:resets?_at(?:_ms)?|重置时间)["'\s:=：]+(\d{10}|\d{13})\b/i.exec(text);
  if(epoch)return valid(Number(epoch[1])*(epoch[1].length===10?1000:1));
  const relative=/(?:retry_after(?:_seconds)?|try again in|resets? in|请等待)["'\s:=：]*(\d{1,7})\s*(seconds?|minutes?|hours?|秒|分钟|小时|[smh])?(?![\da-z])/i.exec(text);
  if(relative&&(relative[2]||/retry_after/.test(relative[0]))){
    const unit=relative[2]||'s';
    return valid(now+Number(relative[1])*1000*(/^(h|小时)/i.test(unit)?3600:/^(m|分钟)/i.test(unit)?60:1));
  }
  const iso=/(?:resets?(?:_at| at)?|try again at|重置|恢复)[^0-9\n]{0,20}(\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)\s*(Z|[+-]\d\d:?\d\d|UTC|北京时间)/i.exec(text);
  if(iso)return valid(Date.parse(iso[1].replace(' ','T')+(/UTC/i.test(iso[2])?'Z':iso[2]==='北京时间'?'+08:00':iso[2])));
  const cn=/(?:北京时间|UTC\+8)\s*(?:(\d{4})[年/-])?(?:(\d{1,2})[月/-](\d{1,2})日?\s*)?(\d{1,2}):(\d\d)/i.exec(text);
  if(cn&&+cn[4]<24&&+cn[5]<60){
    const bj=new Date(now+28800000);
    const time=Date.UTC(cn[1]||bj.getUTCFullYear(),cn[2]?Number(cn[2])-1:bj.getUTCMonth(),
      cn[3]||bj.getUTCDate(),+cn[4]-8,+cn[5]);
    return valid(!cn[2]&&time<=now?time+86400000:time);
  }
  return null;
}
export function quotaLedger(path,now=Date.now) {
  let reset=0;
  try {const d=JSON.parse(readFileSync(path,'utf8'));if(Number.isSafeInteger(d.reset))reset=d.reset;}catch{}
  return {
    observe(text){
      const at=now(),next=quotaReset(text,at);
      if(!next||next===reset)return;
      try {saveSnapshot(path,{at,reset:next});reset=next;}catch{}
    },
    summary(empty='暂无有效的额度重置时间。'){
      return reset>now()?'助手额度重置时间 '+new Date(reset+28800000).toISOString().slice(0,16).replace('T',' ')+'（北京时间）。':
        empty;
    }
  };
}

// Only fixed labels, finite percentages and normalized dates may leave the
// bridge. Never relay CLI output, account identifiers or error text to QQ.
const unavailable='暂时查不到电脑额度，请检查电脑和 PC Bridge 是否在线。';
function instant(value) {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value))return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)&&ms>0&&ms<4e12?ms:null;
}
const beijing=ms=>ms?new Date(ms+28800000).toISOString().slice(5,16).replace('T',' '):'未提供';
function windowLine(label,remaining,reset,now) {
  if(reset && reset<=now)return label+' 已到重置时间，待刷新';
  const amount=Number.isFinite(remaining)&&remaining>=0&&remaining<=100
    ? Number(remaining.toFixed(2))+'%' : '未知';
  return label+' '+amount+' · 重置 '+beijing(reset);
}

export function usageSummary(result,now=Date.now()) {
  if(result?.ok!==true || !result.usage)return unavailable;
  const {codex,agy,checked_at}=result.usage;
  const lines=['剩余额度（北京时间）'];
  const limits=codex?.rate_limits;
  const windows=[limits?.primary_window,limits?.secondary_window];
  const stamp=instant(codex?.observed_at);
  if(limits && (limits.limit_id==null || limits.limit_id==='codex') && windows.some(Boolean)) {
    lines.push('Codex · 快照 '+beijing(stamp));
    for(const [minutes,label] of [[300,'5 小时'],[10080,'每周']]) {
      const w=windows.find(x=>x?.window_minutes===minutes);
      if(!w)continue;
      const left=Number.isFinite(w.used_percent)?100-w.used_percent:null;
      lines.push(windowLine(label,left,instant(w.resets_at_iso),now));
    }
    if(lines.length===2)lines.push('未识别额度周期');
  } else lines.push('Codex · 暂无用量快照');

  const groups=agy?.ok===true && agy.data?.command?.data?.groups;
  const known=[['Gemini Models','Gemini'],['Claude and GPT models','Claude / GPT']];
  const start=lines.length;
  if(Array.isArray(groups))for(const [name,title] of known) {
    const buckets=groups.find(g=>g?.name===name)?.buckets;
    if(!Array.isArray(buckets))continue;
    const rows=[];
    for(const [key,label] of [['5h','5 小时'],['weekly','每周']]) {
      const w=buckets.find(x=>x?.window===key);
      if(!w)continue;
      const left=Number.isFinite(w.remaining_fraction)?w.remaining_fraction*100:null;
      rows.push(windowLine(label,left,instant(w.reset_time),now));
    }
    if(rows.length)lines.push('AGY · '+title,...rows);
  }
  if(lines.length===start)lines.push('AGY · 暂时无法查询');
  if(instant(checked_at))lines.push('查询于 '+beijing(instant(checked_at)));
  return lines.join('\n');
}

// Share concurrent reads only. A new request after completion always refreshes.
export function bridgeQuota(run) {
  let pending;
  return ()=>{
    pending??=new Promise(resolve=>{
      run('/usr/local/bin/pc-bridge',['usage'],{timeout:30000,maxBuffer:256*1024,encoding:'utf8',shell:false},
        (err,stdout)=>{
          try {resolve(err?unavailable:usageSummary(JSON.parse(stdout)));}
          catch {resolve(unavailable);}
        });
    }).catch(()=>unavailable).finally(()=>{pending=null;});
    return pending;
  };
}

// PC Bridge is authoritative. A process, health check or deployment ID does
// not prove that a coding task was accepted.
const taskId=/^tsk_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const states={
  RUNNING:'执行中',COMPLETED:'已完成',FAILED:'执行失败',TIMED_OUT:'执行超时',
  ABORTED_BY_PAUSE:'已中止',PENDING_APPROVAL:'待审批，尚未执行',QUEUED_INTERNAL:'已接收，等待执行'
};
const errors={
  BUSY:'电脑正在执行其他任务',COOLDOWN:'电脑处于冷却期',RATE_LIMIT_HOURLY:'已达每小时派单上限',
  RATE_LIMIT_DAILY:'已达每日派单上限',BRIDGE_PAUSED:'桥接已暂停',PATH_NOT_ALLOWED:'项目不在白名单',
  OUTBOUND_FORBIDDEN:'操作被外发策略拦截',INVALID_PROMPT:'任务描述无效'
};
const unknown='没有可核实的派单回执。请查 /派单状态，避免重复提交。';
const help='只读派单格式：/派单 codex qq-bridge 任务说明\n工具可用 agy 或 codex，项目填写白名单别名。一次仅执行一单。';
const aliases=h=>Array.isArray(h?.config?.allowed_projects)?
  h.config.allowed_projects.filter(v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(v)):[];
const projects=h=>'可用项目：'+(aliases(h).slice(0,12).join('、')||'未获取');
export const dispatchTopic=text=>/派单|派发|待派|派出|派给|派了|派\s*(?:给|个)?\s*(?:agy|codex)|pc-bridge|tsk_|(?:agy|codex|反重力).{0,15}(?:进程|任务|运行|执行|开工)|(?:交给|调用|让|安排).{0,10}(?:codex|agy)/iu.test(text);
export function dispatchClaim(text){
  const s=text.normalize('NFKC').replace(/[\p{Cf}\s*]/gu,'');
  return /tsk_|待派|已派|派好了|派出去了|派单中|派单成功|(?:已|刚|马上|立刻|现在|正在|确定|成功|重新|开始|这就).{0,14}(?:派单|派发|派出|派给|派了|派agy|派codex|下发|提交.{0,6}(?:工单|任务))|派(?:单|发|出|给|了).{0,10}(?:成功|完成|去了|去啦|了|agy|codex)/iu.test(s)
    || /(?:agy|codex|反重力|电脑任务).{0,24}(?:执行中|已启动|已接单|已完成|实时进程|已跑|正在|在跑|开工|运行中|已提交|已开跑|已收到|已接到|跑起来)|(?:已启动|已交给|已调用|正在跑|已安排|已让|正在让|已提交给).{0,10}(?:agy|codex)/iu.test(s);
}
export function dispatchQuestion(text){
  const s=text.replace(/[\s，,。！？?!]/gu,'');
  if(/^(?:现在)?(?:是不是|是)?[派排]不出去单(?:吗|吧)?$/u.test(s))return true;
  return s.length<=60 && /(?:吗|没|呢|吧|进度|状态|是否|是不是|确认|确定|有没有)/u.test(s)
    && /^(?:你|再|请|帮我|确定|确认|一下|看看|现在|还|是否|是|不|真的|到底|已经|有|没)*(?:待派|派单|派出|派了|派发)(?:出去|去|成功|了|没有|没|吗|吧|呢|状态|进度)*$/u.test(s);
}

export function pcDispatch(run,now=Date.now){
  let lastId=null,submitting=false;
  async function call(args,timeout=10000) {
    try {
      return await new Promise(resolve=>{
        run('/usr/local/bin/pc-bridge',args,{timeout,maxBuffer:1024*1024,encoding:'utf8',shell:false},
          (err,out)=>{
            try {
              if(err?.killed || err?.signal)return resolve(null);
              // CLI exits nonzero on policy rejections and failed tasks too.
              resolve(JSON.parse(out));
            } catch {resolve(null);}
          });
      });
    } catch {return null;}
  }
  function receipt(t,id,since=0) {
    if(!taskId.test(id)||t?.task_id!==id||!['agy','codex'].includes(t.tool)||
       !Object.hasOwn(states,t.status))return null;
    const created=instant(t.created_at);
    if(!created || created<since || created>now()+5000)return null;
    const label=t.tool==='agy'?'AGY':'Codex';
    return label+' · '+states[t.status]+' · 创建于 '+beijing(created)+'（北京时间）\n'+id;
  }
  async function lookup(id,since=0) {
    if(!taskId.test(id))return null;
    const r=await call(['status','--task',id]);
    return r?.ok===true?receipt(r.task,id,since):null;
  }
  async function guide(){
    const h=await call(['health']);
    if(!h?.ok || h.policy?.paused)return 'PC Bridge 不可用，本次不要派单，说明无法确认。';
    return projects(h)+'。仅明确要求派单才用已连接的 Gadget 的 pc-bridge submit，返回真实 tsk_ 工单号。项目未授权不得换目录，缺参数先问。一次一单，写入等审批。查进度只用 health/status，不重派，不凭进程猜。';
  }
  async function status(id) {
    if(id)return await lookup(id) || '未查到该工单，或电脑不可达。';
    const health=await call(['health']),p=health?.policy;
    if(!health?.ok||typeof p?.busy!=='boolean')return '无法连接 PC Bridge，派单状态未知。';
    const lines=[p.paused?'PC Bridge 已暂停。':p.busy?'电脑正在执行任务。':'电脑在线，当前没有任务在执行。'];
    if(p.busy){
      const active=await lookup(p.active_task_id);
      if(active)lastId=p.active_task_id;
      lines.push(active||'当前工单号未核实。');
    }else{
      if(submitting)lines.push('已请求只读派单，尚未拿到回执。');
      if(lastId){
        const last=await lookup(lastId);
        if(last)lines.push('上次核验的工单\n'+last);
      }
      if(Number.isSafeInteger(p.cooldown_remaining_sec)&&p.cooldown_remaining_sec>0)
        lines.push('冷却剩余 '+p.cooldown_remaining_sec+' 秒。');
    }
    lines.push(projects(health));
    return lines.join('\n');
  }
  async function verify(text,since) {
    if(!dispatchClaim(text))return text;
    const ids=[...new Set(text.match(/\btsk_[a-f0-9-]{36}\b/g))];
    const confirmed=[];
    for(const id of ids.slice(0,2)) {
      const line=await lookup(id,since);
      if(line){lastId=id;confirmed.push(line);}
    }
    if(confirmed.length)return 'PC Bridge 仅核实以下工单\n'+confirmed.join('\n');
    return unknown+'\n'+help;
  }
  async function command(text) {
    const query=/^\/派单状态(?:\s+(\S+))?$/.exec(text);
    if(query)return status(query[1]);
    const m=/^\/派单\s+(agy|codex)\s+([a-z0-9][a-z0-9_.-]{0,63})\s+([\s\S]{1,16000})$/i.exec(text);
    if(!m || !m[3].trim())return help;
    if(submitting)return '当前派单尚未返回，本条未提交。请查 /派单状态。';
    submitting=true;
    let dir,file;
    try {
      const tool=m[1].toLowerCase(),project=m[2];
      const health=await call(['health']);
      if(!health?.ok)return 'PC Bridge 不可用，未提交。';
      if(!aliases(health).includes(project))return '项目 '+project+' 不在白名单，未提交。\n'+projects(health);
      if(health.policy?.paused)return '桥接已暂停，未提交。';
      if(health.policy?.busy)return '电脑正在执行其他任务，未提交。请查 /派单状态。';
      const wait=health.policy?.cooldown_remaining_sec;
      if(Number.isSafeInteger(wait)&&wait>0)return '电脑仍需冷却 '+wait+' 秒，未提交。';
      // Keep the prompt out of argv, diagnostics and the gateway inbox.
      dir=mkdtempSync(join(tmpdir(),'qq-dispatch-'));
      file=join(dir,'request');
      writeFileSync(file,m[3],{flag:'wx',mode:0o600});
      const since=now()-1000;
      const r=await call(['submit','--mode','read_only','--tool',tool,'--project',project,'--prompt-file',file],220000);
      if(Object.hasOwn(errors,r?.code)){
        const wait=r.details?.retry_after_sec;
        return errors[r.code]+'，未提交。'+(Number.isSafeInteger(wait)&&wait>0?'请至少等待 '+wait+' 秒。':'');
      }
      const t=r?.task;
      if(t?.tool!==tool||t.project!==project||t.mode!=='read_only')return unknown;
      const line=receipt(t,t.task_id,since);
      if(!line)return unknown;
      lastId=t.task_id;
      return 'PC Bridge 只读任务\n'+line;
    }catch{return unknown;}
    finally{
      submitting=false;
      if(file)try{unlinkSync(file);}catch{}
      if(dir)try{rmdirSync(dir);}catch{}
    }
  }
  return {status,verify,command,guide};
}
