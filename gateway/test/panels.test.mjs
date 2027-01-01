import test from 'node:test';
import assert from 'node:assert/strict';
import {desired,ensurePanel,reconcile,upgradeOwnerPanel,ownerCommandHelp,matchesPreviousOwnerPanel} from '../src/panels.mjs';

function previousItems(){
  const items=desired('c2c',['owner']).panel.items;
  const command=(name,desc)=>({type:'command',name,desc});
  items.splice(3,0,command('/流式 状态','查看流式状态'),command('/流式 开','开启流式回复'),command('/流式 关','关闭流式回复'));
  items.splice(8,0,command('/合并 状态','查看连发合并状态'),command('/合并 开','开启连发合并'),command('/合并 关','关闭连发合并'));
  return items;
}
function legacyItems(n){
  const items=previousItems().slice(0,n);
  for(const [idx,name,desc] of [[2,'/ping','测试连接'],[7,'/calc','后接空格和算式'],[13,'/额度','查看模型额度重置时间']]){
    if(idx<n)items[idx]={type:'command',name,desc};
  }
  return items;
}

function fake(scope) {
  let record;
  const writes=[];
  const api=async(path,method='GET',data)=>{
    if(method==='GET') {
      if(path.startsWith('?')) return {is_end:true,records:record?[record]:undefined};
      assert.equal(path,'/p_test');
      return structuredClone(record);
    }
    writes.push(data);
    if(method==='POST') {
      assert.equal(path,'');
      assert.equal(data.scope,scope);
      record={panel_id:'p_test',...structuredClone(data)};
      return {panel_id:record.panel_id};
    }
    if(method==='PUT' && path==='/p_test'){
      assert.deepEqual(Object.keys(data),['panel']);
      record.panel=data.panel;
      return {version:2};
    }
    assert.equal(path,'/p_test/target');
    assert.equal(method,'PUT');
    assert.equal(scope,'group');
    record.group_openids=data.op==='del'?record.group_openids.filter(g=>!data.group_openids.includes(g))
      :record.group_openids.concat(data.group_openids);
    return {};
  };
  return {api,writes,record:()=>record};
}
test('eight private commands, one owner, no duplicate create',async()=>{
  const f=fake('c2c');
  for(let i=0;i<2;i++) await ensurePanel(f.api,'c2c',['owner'],true);
  assert.equal(f.writes.length,1);
  assert.equal(f.record().target_type,'specific');
  assert.equal(f.record().panel.items.length,8);
  assert.deepEqual(f.record().user_openids,['owner']);
  assert.throws(()=>desired('c2c',['owner','stranger']));
  await assert.rejects(ensurePanel(f.api,'c2c',['different'],true));
  await assert.rejects(reconcile(f.api,'p_test',['other']));
  assert.equal(f.writes.length,1);
});
test('upgrade only the known owner panel, verify, repeat and restore',async()=>{
  const f=fake('c2c');
  await ensurePanel(f.api,'c2c',['owner'],true);
  f.record().panel.items=previousItems();
  for(const i of f.record().panel.items)i.name=i.name.slice(1);
  await assert.rejects(upgradeOwnerPanel(f.api,['other']));
  assert(await upgradeOwnerPanel(f.api,['owner']));
  assert.deepEqual(f.record().panel.items,desired('c2c',['owner']).panel.items);
  assert.equal(await upgradeOwnerPanel(f.api,['owner']),false);
  assert(await upgradeOwnerPanel(f.api,['owner'],true));
  assert.deepEqual(f.record().panel.items,previousItems());
  assert.equal(await upgradeOwnerPanel(f.api,['owner'],true),false);
  f.record().panel.items[0].desc='custom';
  await assert.rejects(upgradeOwnerPanel(f.api,['owner']));
  assert.equal(f.writes.length,3);
});
test('group commands and membership are separate, remove before adding',async()=>{
  const f=fake('group');
  const id=await ensurePanel(f.api,'group',['A','B'],true);
  assert.deepEqual(f.record().panel.items.map(i=>i.name),['/ping','/群编号','/帮助']);
  await reconcile(f.api,id,['B','A']);
  assert.equal(f.writes.length,1);
  await reconcile(f.api,id,['B','C']);
  assert.deepEqual(f.writes.slice(1),[{op:'del',group_openids:['A']},{op:'add',group_openids:['C']}]);
  await reconcile(f.api,id,[]);
  assert.deepEqual(f.record().group_openids,[]);
  await reconcile(f.api,id,['A']);
  assert.deepEqual(f.record().group_openids,['A']);
});
for(const size of [8,11,14])test('restore original '+size+' commands when a successful write loses its response',async()=>{
  const f=fake('c2c');
  await ensurePanel(f.api,'c2c',['owner'],true);
  const original=legacyItems(size);
  f.record().panel.items=structuredClone(original);
  let lost=true;
  await assert.rejects(upgradeOwnerPanel(async(...args)=>{
    const value=await f.api(...args);
    if(args[1]==='PUT'&&lost){lost=false;throw Error('lost');}
    return value;
  },['owner']));
  assert.deepEqual(f.record().panel.items,original);
});
test('only merge and streaming leave the menu, all six commands remain in manual help',()=>{
  const items=desired('c2c',['owner']).panel.items;
  const manual=['合并','流式'].flatMap(mode=>['状态','开','关'].map(arg=>'/'+mode+' '+arg));
  assert.deepEqual(items,previousItems().filter(row=>!manual.includes(row.name)));
  const [buttons,typed]=ownerCommandHelp().split('\n也可直接输入\n');
  for(const name of manual){
    assert(!buttons.includes(name));
    assert.equal(typed.split('\n').filter(line=>line.startsWith(name+' ')).length,1);
  }
});
test('only supported shortcuts appear in the owner panel',()=>{
  const items=desired('c2c',['owner']).panel.items;
  assert(matchesPreviousOwnerPanel(previousItems()));
  assert(!matchesPreviousOwnerPanel(items));
  const names=items.map(i=>i.name);
  const help=ownerCommandHelp().split('\n').map(line=>line.split(' ')[0]);
  for(const name of ['/额度','/ping','/calc']){
    assert.equal(help.filter(k=>k===name).length,1);
    assert(names.includes(name));
  }
  assert(!names.some(n=>/^\/(派单|部署|回滚|更新日志)/u.test(n)));
  assert(!desired('group',['G']).panel.items.some(i=>i.name.startsWith('/派单')));
});
test('help and private shortcuts share one catalog and custom panels stay untouched',async()=>{
  const items=desired('c2c',['owner']).panel.items;
  assert.deepEqual(ownerCommandHelp().split('\n').slice(0,items.length),items.map(i=>i.name+' '+i.desc));
  const f=fake('c2c');
  await ensurePanel(f.api,'c2c',['owner'],true);
  f.record().panel.items.length=12;
  await assert.rejects(upgradeOwnerPanel(f.api,['owner']));
  assert.equal(f.writes.length,1);
});
test('QQ omits the slash on readback, descriptions still must match',async()=>{
  for (const scope of ['group','c2c']) {
    const f=fake(scope);
    await ensurePanel(f.api,scope,['A'],true);
    for(const it of f.record().panel.items) it.name=it.name.slice(1);
    await ensurePanel(f.api,scope,['A']);
    f.record().panel.items[0].desc='unexpected';
    await assert.rejects(ensurePanel(f.api,scope,['A']));
    assert.equal(f.writes.length,1);
  }
});
test('reject unsafe scope, incomplete reads, modified panel and invalid targets',async()=>{
  const f=fake('group');
  assert.throws(()=>desired('group',[]));
  assert.throws(()=>desired('group',['A','A']));
  assert.throws(()=>desired('other',['B']));
  await assert.rejects(ensurePanel(async()=>({is_end:false}),'group',['A'],true));
  await assert.rejects(ensurePanel(f.api,'group',['A']));
  const id=await ensurePanel(f.api,'group',['A'],true);
  f.record().target_type='all';
  await assert.rejects(reconcile(f.api,id,['B']));
  f.record().target_type='specific';
  f.record().panel.items[0].name='changed';
  await assert.rejects(reconcile(f.api,id,['B']));
  assert.equal(f.writes.length,1);
});
