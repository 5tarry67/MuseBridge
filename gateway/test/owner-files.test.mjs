import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, readdir, stat} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {tmpdir} from 'node:os';
import {hasAttachments,inlineOnly,ownerUpload,receiveFiles,MAX_BYTES} from '../src/owner-files.mjs';

const a={content_type:'file',filename:'../../..\\作业.txt',url:'qqbot.ugcimg.cn/test?fake=private-test'};
const d={author:{user_openid:'owner'},attachments:[a]};
const img={...a,content_type:'image/png',filename:'a.png'};
const c2c='C2C_MESSAGE_CREATE';
const run = async (t,data,fetcher=()=>new Response('你好')) => {
  const root=await mkdtemp(join(tmpdir(),'owner-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const events=[],replies=[],calls=[],requests=[];
  await receiveFiles(data,{root,record:e=>events.push(e),receipt:text=>replies.push(text),
    notify:args=>calls.push(args),request:(url,opts)=>{requests.push(url);return fetcher(url,opts);}});
  assert.doesNotMatch(JSON.stringify([replies,calls,events]),/private-test|ugcimg|fake=/);
  assert.equal(replies.length,1);
  return {events,replies,calls,requests,root};
};

test('identity comes from C2C author only',()=>{
  assert(ownerUpload(c2c,d,['owner']));
  for (const bad of [{group_openid:'g'},{author:{id:'owner'}},{author:{user_openid:'other'}},
    {author:{bot:true,user_openid:'owner'}},{channel_id:'c'}])
    assert(!ownerUpload(c2c,{...d,...bad},['owner']));
  assert(!ownerUpload('GROUP_AT_MESSAGE_CREATE',d,['owner']));
  assert(!ownerUpload(c2c,d,['owner','other']));
});
test('group route only permits pure, explicit inline images',()=>{
  assert(inlineOnly({attachments:[img]}));
  for (const x of [d,{attachments:[img,a]},{attachments:[{...img,content_type:'file'}]},
    {attachments:[{...img,filename:'x.pdf'}]},{attachments:[img],msg_elements:[d]},
    {msg_elements:[d]}, {attachments:{}}, {attachments:[null]}]){
    assert(hasAttachments(x));assert(!inlineOnly(x));
  }
});
test('clean paths, nested mirror deduplication, no overwrite, single receipt before notify',async t=>{
  const result=await run(t,{...d,msg_elements:[d,{attachments:[{...a,url:a.url+'2'}]}]});
  assert.deepEqual(result.events,['file_saved','file_saved','file_receipt','file_notified']);
  assert.equal(result.requests.length,2);
  const files=JSON.parse(result.calls[0].prompt.split('\n')[1]);
  assert.equal(files.length,2);
  assert.notEqual(files[0].path,files[1].path);
  for(const f of files){
    assert.match(relative(result.root,f.path),/^[\da-f-]{36}[/\\]作业\.txt$/);
    assert(result.replies[0].includes(f.path) && result.replies[0].includes('6 字节'));
    assert.equal(await readFile(f.path,'utf8'),'你好');
    if(process.platform!=='win32') assert.equal((await stat(f.path)).mode & 0o777,0o640);
  }
});
test('reject disallowed type, mismatched MIME, size and untrusted URLs before fetch',async t=>{
  for (const input of [{size:MAX_BYTES+1},{file_size:'99999999'},{filename:'x.exe'},
    {content_type:'application/pdf'},{content_type:'video/mp4'},{filename:'x.pdf?fake=private-test'},
    {url:'https://qq.com.example.org/a'},{url:'https://localhost/a'},{url:'https://a.qq.com:123/a'}]){
    const r=await run(t,{attachments:[{...a,...input}]});
    assert.equal(r.requests.length+r.calls.length,0);
    assert.deepEqual(await readdir(r.root),[]);
  }
});
test('validate each redirect, cap streamed and declared lengths, hide network errors',async t=>{
  for (const fetcher of [
    ()=>Response.redirect('https://127.0.0.1/'),
    ()=>new Response('abc',{headers:{'content-length':MAX_BYTES+1}}),
    ()=>new Response(new ReadableStream({start(c){c.enqueue(Buffer.alloc(MAX_BYTES));c.enqueue(Buffer.alloc(1));c.close();}})),
    ()=>new Response(Buffer.from([0,1,2])),
    ()=>{throw Error(a.url);}
  ]) {
    const r=await run(t,d,fetcher);
    assert.equal(r.requests.length,1);
    assert.equal(r.calls.length,0);
    assert.deepEqual(await readdir(r.root),[]);
  }
});
test('file signature checks and explicit image forwarding',async t=>{
  const png=Buffer.from('89504e470d0a1a0a0000','hex');
  const bad=await run(t,{attachments:[img]});
  assert.equal(bad.calls.length,0);
  const good=await run(t,{attachments:[img]},()=>new Response(png));
  assert(good.calls[0].image.endsWith('.png'));
  for(const [filename,data] of [['a.pdf','%PDF-1.7'],['a.py','print(1)'],['a.zip','PK\x03\x04'],['a.png',png]]){
    const r=await run(t,{attachments:[{...a,filename}]},()=>new Response(data));
    assert.equal(r.calls.length,1);
    assert.equal(r.calls[0].image,undefined);
  }
});
test('failure of receipt cannot suppress handoff, failed handoff is recorded',async t=>{
  const root=await mkdtemp(join(tmpdir(),'owner-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const events=[];
  await receiveFiles(d,{root,request:()=>new Response('ok'),record:e=>events.push(e),
    receipt(){throw Error(a.url);},notify(){throw Error(a.url);}});
  assert.deepEqual(events,['file_saved','file_receipt_failed','file_notify_failed']);
});
