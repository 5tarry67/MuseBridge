import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// Keep released layouts immutable. Register every new owner shortcut in the
// menu and help together. At the cap append a new layout, not another button.
const ownerBatches = [
  [
    ['/help','查看全部功能'], ['/status','查看运行状态'], ['/ping','测试连接'],
    ['/流式 状态','查看流式状态'], ['/流式 开','开启流式回复'], ['/流式 关','关闭流式回复'],
    ['/群列表','管理群聊权限'], ['/calc','后接空格和算式']
  ],
  [
    ['/合并 状态','查看连发合并状态'], ['/合并 开','开启连发合并'], ['/合并 关','关闭连发合并']
  ],
  [
    ['/群绑定 确认','开启主人自动识别'], ['/表情测试 开心','测试开心表情包'], ['/额度','查看模型额度重置时间']
  ],
 ];
const versions=[];
for(const batch of ownerBatches)versions.push([...(versions.at(-1)??[]),...batch]);
const textOnly=[];
// Owner preference: keep these settings out of the panel, including status.
const manualSetting=([name])=>/^\/(?:合并|流式) (?:状态|开|关)$/u.test(name);
textOnly.push(...versions.at(-1).filter(manualSetting));
versions.push(versions.at(-1).filter(item=>!manualSetting(item)));
const commands = {
  c2c: versions.at(-1),
  group: [['/ping','看看助手在不在'], ['/群编号','查看当前群编号'], ['/帮助','查看群聊功能']]
};
export function ownerCommandHelp() {
  const describe=items=>items.map(([name,desc])=>name+' '+desc).join('\n');
  return describe(commands.c2c)+'\n也可直接输入\n'+describe(textOnly);
}
const panelItems=items=>items.map(([name,desc])=>({type:'command',name,desc}));
export function matchesPreviousOwnerPanel(items){
  return JSON.stringify(items)===JSON.stringify(panelItems(versions.at(-2)));
}
function check(ok,reason) { if(!ok) throw Error(reason); }
function ids(list) {
  check(Array.isArray(list) && list.every(s=>typeof s==='string' && /^[\w-]{1,160}$/.test(s))
    && new Set(list).size===list.length,'invalid targets');
  return list;
}
function field(scope) {
  check(scope==='c2c'||scope==='group','invalid scope');
  return scope==='c2c'?'user_openids':'group_openids';
}
export function desired(scope,targets) {
  const key=field(scope);
  const names=commands[scope].map(([name])=>name);
  check(names.length<=20&&new Set(names).size===names.length,'invalid command list');
  check(ids(targets).length>0 && targets.length<=20 && (scope!=='c2c'||targets.length===1),'target count');
  return {scope,target_type:'specific',[key]:targets,panel:{remark:'MuseBridge-'+scope+'-v1',
    items:panelItems(commands[scope])}};
}
export function whiteGroups(dir) {
  const rows=JSON.parse(readFileSync(join(dir,'qq-group-policy.json'),'utf8'));
  ids(rows.map(r=>r.id));
  check(rows.every(r=>['white','black','limited'].includes(r.status)),'invalid policy');
  return rows.filter(r=>r.status==='white').map(r=>r.id);
}
export function client(token,fetchFn=fetch) {
  return async (path,method='GET',body)=>{
    const res=await fetchFn('https://api.bot.qq.com/v2/panels'+path,{
      method,redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{authorization:'QQBot '+await token(),'content-type':'application/json'},
      body:body?JSON.stringify(body):undefined
    });
    const data=await res.json();
    const code=Number(data?.code||data?.err_code||0);
    check(res.ok && data && !code && Number.isFinite(code),'QQ '+res.status+' code '+code);
    return data;
  };
}
function panelPath(id) {
  check(typeof id==='string' && /^[\w.-]{1,180}$/.test(id) && !id.startsWith('.'),'invalid panel id');
  return '/'+encodeURIComponent(id);
}
function matchesPanel(p,scope,items) {
  return p?.remark==='MuseBridge-'+scope+'-v1' && Array.isArray(p.items) && p.items.length===items.length &&
    items.every(([name,desc],i)=>{
      const item=p.items[i];
      // QQ normalizes command names by stripping the first slash on readback.
      return item?.type==='command' && (item.name===name || item.name===name.slice(1)) &&
        item.desc===desc && !item.only_admin;
    });
}
function verifyPanel(record,scope,id,items=commands[scope]) {
  check(record.panel_id===id && record.scope===scope && record.target_type==='specific','wrong scope');
  check(matchesPanel(record.panel,scope,items),'different content');
  return ids(record[field(scope)]??[]);
}
function equal(a,b) { return a.length===b.length && a.every(id=>b.includes(id)); }
export async function upgradeOwnerPanel(api,targets,rollback=false) {
  const body=desired('c2c',targets);
  const list=await api('?scope=c2c&limit=50');
  check(list.is_end===true && list.records?.length===1,'ambiguous private panel');
  const id=list.records[0].panel_id, path=panelPath(id);
  const record=await api(path);
  const actual=versions.find(v=>matchesPanel(record.panel,'c2c',v));
  check(actual,'unknown panel version');
  check(equal(verifyPanel(record,'c2c',id,actual),targets),'different targets');
  const wanted=rollback?versions.at(-2):commands.c2c;
  if(rollback&&versions.indexOf(actual)<=versions.indexOf(wanted))return false;
  if(actual===wanted)return false;
  async function write(items){
    const panel={...body.panel,items:panelItems(items)};
    await api(path,'PUT',{panel});
    check(equal(verifyPanel(await api(path),'c2c',id,items),targets),'target check failed');
  }
  try {
    await write(wanted);
  } catch(err) {
    // On ambiguous delivery restore the exact starting layout only if the
    // panel still belongs to this owner and matches our attempted change.
    const current=await api(path);
    if(matchesPanel(current.panel,'c2c',wanted) &&
       equal(verifyPanel(current,'c2c',id,wanted),targets))await write(actual);
    throw err;
  }
  return true;
}
export async function ensurePanel(api,scope,targets,create=false) {
  const body=desired(scope,targets);
  const result=await api('?scope='+scope+'&limit=50');
  const rows=result.records??[];
  check(result.is_end===true && Array.isArray(rows) && rows.length<=1,'check existing panels');
  let id=rows[0]?.panel_id;
  if(rows.length===0) {
    check(create,'missing panel');
    id=(await api('','POST',body)).panel_id;
  }
  const current=verifyPanel(await api(panelPath(id)),scope,id);
  check(equal(current,targets),'different targets');
  return id;
}
export async function reconcile(api,id,targets) {
  const path=panelPath(id);
  ids(targets);
  const current=verifyPanel(await api(path),'group',id);
  if(equal(current,targets)) return;
  for(const [op,changes] of [['del',current.filter(t=>!targets.includes(t))],
                             ['add',targets.filter(t=>!current.includes(t))]]) {
    for(let i=0;i<changes.length;i+=20)
      await api(path+'/target','PUT',{op,group_openids:changes.slice(i,i+20)});
  }
  check(equal(verifyPanel(await api(path),'group',id),targets),'target check failed');
}
export function groupSync(dir,token,log) {
  let tail=Promise.resolve();
  return ()=>{
    tail=tail.then(async()=>{
      const id=readFileSync(join(dir,'group-panel.id'),'utf8').trim();
      await reconcile(client(token),id,whiteGroups(dir));
      log('panel synced');
    }).catch(()=>log('panel sync failed'));
    return tail;
  };
}
