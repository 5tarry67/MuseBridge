import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { join } from 'node:path';

const names = {white:'白名单',black:'黑名单',limited:'分群侧聊'};
const operations = new Map([['白名单','white'],['黑名单','black'],['隔离','limited'],['取消标记','limited']]);
const idOK = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id);
const noteOK = note => typeof note==='string' && [...note].length<=24 && !/[\p{Cc}\p{Cf}]/u.test(note);
const tips = '仅主人私聊可用\n/群列表 [页码]\n/群白名单 G1 允许群内长期上下文\n/群黑名单 G1 静默\n/群隔离 G1 取消标记，使用独立侧聊\n/群备注 G1 名称（用 - 清空）\n群内 @ 并发送 /群编号 可定位。分群侧聊只通过提示限制记忆和工具，不保证权限隔离。';
const time = t => new Date(t+8*3600000).toISOString().slice(5,19).replace('T',' ');

export function registry(stateDir,now=Date.now) {
  const binding=new Map();
  const ownerPath=join(stateDir,'owner-identity.json');
  const digest=s=>createHash('sha256').update(s).digest('hex');
  let linked=existsSync(ownerPath)?JSON.parse(readFileSync(ownerPath,'utf8')):null;
  function link(value){
    const tmp=ownerPath+'.'+randomUUID();
    writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,ownerPath);
    linked=value;
  }
  const path=join(stateDir,'qq-group-policy.json');
  const rows=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):[];
  if (!Array.isArray(rows) || rows.some(row => !row || !idOK(row.id) ||
        !Object.hasOwn(names,row.status) || !noteOK(row.note) ||
        !Number.isSafeInteger(row.rev) || row.rev<0 || !Number.isSafeInteger(row.tagged)) ||
        new Set(rows.map(r=>r.id)).size!==rows.length) throw Error('invalid group policy');
  const index=new Map(rows.map((r,i)=>[r.id,i]));
  function save(next) {
    const tmp=path+'.'+randomUUID();
    writeFileSync(tmp,JSON.stringify(next),{mode:0o600,flag:'wx',flush:true});
    renameSync(tmp,path);
  }
  function update(i,values) {
    const next=rows.slice();
    next[i]={...rows[i],...values};
    save(next);
    rows[i]=next[i];
  }
  function observe(id) {
    if(!idOK(id)) throw Error('invalid group');
    if(!index.has(id)) {
      const i=rows.length;
      update(i,{id,status:'limited',note:'',rev:0,tagged:0});
      index.set(id,i);
    }
    const i=index.get(id);
    return {label:'G'+(i+1),status:rows[i].status,rev:rows[i].rev};
  }
  function tag(id) {
    const g=observe(id);
    if(g.status!=='black') update(index.get(id),{tagged:Date.now()});
    return g.label;
  }
  function allowed(id,rev) {
    const row=rows[index.get(id)];
    return !!row && (row.status==='white' || row.status==='limited') && row.rev===rev;
  }
  function identity(id,author) {
    const row=rows[index.get(id)],member=author?.member_openid;
    if(row?.status==='white'&&idOK(member)&&!author.bot&&!author.is_bot){
      if(row.ownerMember===member)return '主人';
      if(!row.ownerMember&&!row.blockAuto&&linked&&idOK(author.union_openid)&&
         digest(author.union_openid)===linked.union)return '主人';
    }
    return ['owner','admin','administrator'].includes(author?.member_role)?'群管理员':'群成员';
  }
  function bind(id,author,text) {
    if(!/^\/认领(?:\s|$)/u.test(text))return null;
    const i=index.get(id), row=rows[i], member=author?.member_openid;
    const single=binding.get(id);
    if(!single||now()>=single.until||single.rev!==row?.rev||row.status!=='white'||
       !idOK(member)||text!=='/认领 '+single.nonce) return '绑定请求无效或已过期。';
    binding.delete(id);
    update(i,{ownerMember:member,blockAuto:false,rev:row.rev+1});
    return '本群的主人身份已绑定。';
  }
  function admin(text,author,owner) {
    const cmd=text.trim();
    if (!/^\/群/.test(cmd)) return null;
    if(cmd==='/群绑定 确认'||cmd==='/群解绑 全部'){
      if(!idOK(owner)||author?.user_openid!==owner||author.bot||author.is_bot)return '仅限主人私聊确认。';
      if(cmd==='/群解绑 全部'){
        link(null);binding.clear();
        const next=rows.map(r=>({...r,ownerMember:undefined,blockAuto:false,rev:r.rev+1}));
        save(next);next.forEach((r,i)=>{rows[i]=r;});
        return '已关闭自动识别并解除全部群绑定。';
      }
      if(!idOK(author.union_openid))return '本次 QQ 事件没有跨场景身份。已有绑定仍有效，其他白名单群请用 /群绑定 G1 完成一次认领。';
      const value={union:digest(author.union_openid)};
      if(linked&&value.union!==linked.union)return '跨场景身份变化，请先核实后解除旧绑定。';
      link(value);
      return '已确认主人身份。白名单群提供同一跨场景身份时可自动识别，群内回答所有人可见。';
    }
    const b=/^\/群(绑定|解绑)\s+[Gg]([1-9]\d{0,5})$/u.exec(cmd);
    if(b) {
      const i=Number(b[2])-1,row=rows[i];
      if(!row||row.status!=='white')return '只能绑定白名单群，请先看 /群列表。';
      binding.delete(row.id);
      if(b[1]==='解绑'){
        update(i,{ownerMember:undefined,blockAuto:true,rev:row.rev+1});
        return '已解除本群主人绑定。';
      }
      if(row.ownerMember)return '本群已绑定，如需更换请先解绑。';
      const nonce=randomBytes(8).toString('hex');
      binding.set(row.id,{nonce,until:now()+120000,rev:row.rev});
      return '请在两分钟内亲自到 G'+b[2]+' 群 @助手 并发送 /认领 '+nonce;
    }
    const list=/^\/群列表(?:\s+([1-9]\d{0,4}))?$/.exec(cmd);
    if(list) {
      const page=Number(list[1]||1), start=(page-1)*10;
      if (!rows.length) return '暂无群。';
      if (start>=rows.length) return '页码超出范围。';
      const lines=rows.slice(start,start+10).map((r,i)=>
        'G'+(start+i+1)+' · '+names[r.status]+' · '+(r.note||'未备注')+(r.tagged?' · 定位 '+time(r.tagged):''));
      return ['群列表 '+page+'/'+Math.ceil(rows.length/10)+'（北京时间）',...lines,'/群帮助 查看用法'].join('\n');
    }
    const m=/^\/群(白名单|黑名单|隔离|取消标记|备注)\s+[Gg]([1-9]\d{0,5})(?:\s+(.+))?$/u.exec(cmd);
    if (!m) return tips+'\n/群绑定 G1 或 /群解绑 G1 管理主人身份。\n/群绑定 确认 开启自动识别。/群解绑 全部 关闭并清除。';
    const i=Number(m[2])-1;
    if (!rows[i]) return '未找到该群，请检查 /群列表。';
    if (m[1]==='备注') {
      if (!m[3] || !noteOK(m[3])) return '请使用 1 至 24 个可见字符作为备注。';
      update(i,{note:m[3]==='-'?'':m[3]});
    } else {
      if (m[3]) return tips;
      const status=operations.get(m[1]);
      if (status!==rows[i].status) {
        binding.delete(rows[i].id);
        update(i,{status,rev:rows[i].rev+1,ownerMember:undefined,blockAuto:rows[i].blockAuto||rows[i].status==='white'});
      }
    }
    return 'G'+(i+1)+' · '+names[rows[i].status]+' · '+(rows[i].note||'未备注');
  }
  return {admin,observe,tag,allowed,identity,bind};
}
