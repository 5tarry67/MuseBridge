import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createStickers,splitReply,tags} from '../src/stickers.mjs';
const mock=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(16)]);
function setup(t,withFile=true) {
  const root=mkdtempSync(join(tmpdir(),'qq-sticker-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for (const tag of tags) mkdirSync(join(root,tag));
  if(withFile) writeFileSync(join(root,'开心','test.png'),mock);
  const calls=[];
  const req={scope:'private',target:'owner',id:'trigger',tag:'开心',seq:3};
  let time=Date.now(), fault='',allowed=true;
  const cfg={root,stateDir:root,api:'https://invalid.example',token:async()=>'mock',now:()=>time,
    fetchFn:async (url,opts)=>{
      const data=JSON.parse(opts.body);
      calls.push({url,data});
      if(fault==='throw') throw Error();
      if(fault==='revoke') allowed=false;
      return {ok:fault!=='http',json:async()=>{
        if(fault==='api') return {err_code:123};
        if(fault==='empty') return {};
        if(url.endsWith('/files')) return {file_info:'ticket'};
        if(fault==='timeout') throw Error();
        return {id:'confirmed'};
      }};
    }};
  return {root,req,calls,engine:createStickers(cfg),restart:()=>createStickers(cfg),
    advance:ms=>time+=ms,fault:x=>fault=x,allowed:()=>allowed};
}
test('strip every tag, select only first supported, no path injection',()=>{
  assert.deepEqual(splitReply(' Hi\n '),{text:' Hi\n ',tag:null});
  assert.deepEqual(splitReply('正文\n[表情包:../x]【表情包：开心】[表情包:安慰]'),{text:'正文',tag:'开心'});
  assert.deepEqual(splitReply('正文[表情包:未知]'),{text:'正文',tag:null});
  assert.deepEqual(splitReply('[表情包:吐槽]'),{text:'',tag:'吐槽'});
});
for (const scope of ['private','group']) test('upload then passive reply '+scope,async t=>{
  const {engine,calls,req}=setup(t);
  assert.match(engine.hint(req,req.id),/开心/);
  assert.equal(await engine.deliver({...req,scope,seq:4}),'sent');
  const base='https://invalid.example/v2/'+(scope==='group'?'groups':'users')+'/owner';
  assert.deepEqual(calls,[{url:base+'/files',data:{file_data:mock.toString('base64'),file_name:'sticker.png',
    file_type:1,srv_send_msg:false}},{url:base+'/messages',data:{msg_type:7,media:{file_info:'ticket'},msg_id:'trigger',msg_seq:4}}]);
});
test('empty library, disabled and unsupported files never call QQ',async t=>{
  const {root,engine,calls,req}=setup(t,false);
  assert.equal(engine.hint(req,req.id),'');
  assert.equal(await engine.deliver(req),'empty');
  writeFileSync(join(root,'开心','not-photo.jpg'),'not an image');
  if(process.platform!=='win32') symlinkSync('not-photo.jpg',join(root,'开心','link.jpg'));
  assert.equal(await engine.deliver(req),'empty');
  writeFileSync(join(root,'开心','real.png'),mock);
  writeFileSync(join(root,'.disabled'),'');
  assert.equal(await engine.deliver(req),'skip');
  assert.equal(calls.length,0);
});
for (const fault of ['throw','http','api','empty','timeout','revoke']) test('no retry on '+fault,async t=>{
  const x=setup(t);x.fault(fault);
  assert.match(await x.engine.deliver({...x.req,allowed:x.allowed}),/^failed_/);
  assert.equal(await x.restart().deliver(x.req),'limited');
  assert.equal(x.calls.length,fault==='timeout'?2:1);
});
test('atomic reservations, restart dedup, independent conversations',async t=>{
  const x=setup(t), p=x.req;
  assert.equal(await x.engine.deliver({...p,seq:5}),'skip');
  assert.deepEqual(await Promise.all([x.engine.deliver(p),x.engine.deliver(p)]),['sent','limited']);
  const g={...p,scope:'group',id:'g'};
  assert.equal(await x.engine.deliver(g),'sent');
  assert.equal(await x.restart().deliver(p),'limited');
  assert.equal(await x.restart().deliver({...g,id:'new'}),'empty');
  assert.equal(x.calls.length,4);
});
test('markers, emotional fallback, 3–4 turns, no repeated asset, suppressed task replies',async t=>{
  const x=setup(t);
  writeFileSync(join(x.root,'开心','b.png'),Buffer.concat([mock,Buffer.from('b')]));
  assert.deepEqual(splitReply('哼！【表情包：生气】[sticker:开心]'),{text:'哼！',tag:'生气'});
  for(const body of ['帮你整理好了','你有一条提醒','下载失败了','服务器报错']){
    assert.equal(await x.engine.deliver({...x.req,id:body,body}),'business');
  }
  const sent=[];
  for(let i=0;i<25;i++) {
    const status=await x.restart().deliver({...x.req,id:'turn'+i,tag:null,body:'哈哈，真开心！'});
    if(status==='sent') sent.push(i);
  }
  assert(sent.length>=7);
  for(let i=1;i<sent.length;i++){
    assert([3,4].includes(sent[i]-sent[i-1]));
    assert.notEqual(x.calls[2*i].data.file_data,x.calls[2*i-2].data.file_data);
  }
  assert.equal(await x.restart().deliver({...x.req,id:'direct',input:'发个开心表情包',body:'好呀'}),'sent');
});
