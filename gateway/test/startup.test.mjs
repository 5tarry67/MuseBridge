import { matchOwner } from '../src/identify.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import cp from 'node:child_process';
import { setImmediate as tick } from 'node:timers/promises';
import { settings } from '../src/config.mjs';

const minimal = {QQ_APP_ID:'demo',QQ_APP_SECRET:'mock',QQ_ALLOWED_USER_OPENIDS:'owner'};
test('requires a single owner and defaults to private chat without PC access',()=>{
  assert.equal(settings(minimal).groups.size,0);
  assert.equal(settings(minimal).pc,false);
  assert.throws(()=>settings({...minimal,QQ_APP_SECRET:''}));
  for(const owner of ['','a,b','*','x y'])
    assert.throws(()=>settings({...minimal,QQ_ALLOWED_USER_OPENIDS:owner}));
  assert.throws(()=>settings({...minimal,QQ_ALLOWED_GROUP_OPENIDS:'*'}));
  assert.throws(()=>settings({...minimal,ENABLE_PC_BRIDGE:'yes'}));
});

test('cold start from a blank data directory handles text, file and owner commands offline',{timeout:12000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'muse-config-'));
  const config=join(dir,'demo.env');
  const oldConfig=process.env.MUSEBRIDGE_CONFIG,oldMask=process.umask();
  const oldFetch=globalThis.fetch,oldSocket=globalThis.WebSocket;
  t.after(()=>{
    t.mock.restoreAll();syncBuiltinESMExports();
    globalThis.fetch=oldFetch;globalThis.WebSocket=oldSocket;
    if(oldConfig===undefined)delete process.env.MUSEBRIDGE_CONFIG;
    else process.env.MUSEBRIDGE_CONFIG=oldConfig;
    process.umask(oldMask);
    rmSync(dir,{recursive:true,force:true});
  });
  writeFileSync(config,Object.entries({...minimal,MUSE_CLI_BIN:'fake-cli',GATEWAY_DATA_DIR:dir.replaceAll("\\","/")})
    .map(([key,value])=>key+'='+JSON.stringify(value)).join('\n'),{mode:0o600});
  process.env.MUSEBRIDGE_CONFIG=config;
  const delivered=[],prompts=[],events=[];
  let socket,downloads=0;
  globalThis.WebSocket=class {
    constructor(){socket=this;}
    addEventListener(type,fn){this[type]=fn;}
    emit(t,d){return this.message({data:JSON.stringify({op:0,t,d})});}
  };
  globalThis.fetch=async (url,options)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/getAppAccessToken'))return Response.json({access_token:'mock'});
    if(path==='/gateway')return Response.json({url:'wss://example.invalid'});
    if(path==='/demo.txt'){downloads++;return new Response('hello');}
    assert.equal(path,'/v2/users/owner/messages');
    const body=JSON.parse(options.body);
    if(body.msg_type===0)delivered.push(body.content);
    return Response.json({id:'ack'});
  };
  t.mock.method(cp,'spawnSync',(bin,args)=>{
    assert.equal(bin,'fake-cli');assert.deepEqual(args,['send-user-msg','--help']);
    return {status:0};
  });
  t.mock.method(cp,'execFile',(bin,args,opts,callback)=>{
    assert.equal(bin,'fake-cli');
    assert.equal(args[0],'send-user-msg');assert.equal(args.at(-1),'-');
    return {stdin:{on(){},end(prompt){prompts.push(prompt);callback(null,'mock reply');}}};
  });
  syncBuiltinESMExports();
  t.mock.method(console,'log',(...args)=>events.push(args.join(' ')));
  await import('../start.mjs');
  await tick();
  assert(socket);
  await socket.emit('READY',{session_id:'demo'});
  const upload=[{filename:'../demo.txt',content_type:'file',url:'https://qqbot.ugcimg.cn/demo.txt?sig=fixture'}];
  const dm=(id,content,attachments=[],user_openid='owner')=>socket.emit('C2C_MESSAGE_CREATE',
    {id,content,author:{user_openid},attachments});
  await socket.emit('GROUP_AT_MESSAGE_CREATE',{id:'group',group_openid:'g',content:'hello',author:{}});
  await dm('other','',upload,'stranger');
  await dm('not-owner','/ping',[],'stranger');
  assert.equal(downloads,0);assert.deepEqual(delivered,[]);assert.deepEqual(prompts,[]);
  await dm('ping','/ping');assert.match(delivered.at(-1),/pong/);
  await dm('task','/派单');assert.match(delivered.at(-1),/未开启/);
  await dm('mode','/流式 开');assert.match(delivered.at(-1),/未就绪/);
  await dm('hello','demo question');assert.equal(delivered.at(-1),'mock reply');
  await dm('hello','duplicate');assert.equal(prompts.length,1);
  await dm('file','',upload);assert.match(delivered.at(-1),/已保存.*demo\.txt/);
  const archive=join(dir,'owner-files');
  assert.equal(readFileSync(join(archive,readdirSync(archive)[0],'demo.txt'),'utf8'),'hello');
  assert.equal(downloads,1);assert.equal(prompts.length,2);
  assert.doesNotMatch(JSON.stringify({prompts,events,delivered}),/sig=fixture/);
  assert.doesNotMatch(JSON.stringify(events),/demo question/);
});

test('setup challenge accepts only an exact plain private message',()=>{
  const packet={op:0,t:'C2C_MESSAGE_CREATE',d:{content:'bind-demo',author:{user_openid:'demo'}}};
  assert.equal(matchOwner(packet,'bind-demo'),'demo');
  assert.equal(matchOwner(packet,'other'),undefined);
  assert.equal(matchOwner(packet,undefined),undefined);
  assert.equal(matchOwner({...packet,t:'GROUP_AT_MESSAGE_CREATE'},'bind-demo'),undefined);
  for(const extra of [{group_openid:'g'},{message_reference:{}},{attachments:[{}]},
    {author:{user_openid:'demo',bot:true}}])
    assert.equal(matchOwner({...packet,d:{...packet.d,...extra}},'bind-demo'),undefined);
});
