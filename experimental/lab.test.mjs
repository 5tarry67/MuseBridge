import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {queue} from './queue.mjs';
import {observe} from './observe.mjs';

const session='lab-test';
function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let time=1_000_000;
  const q=queue(db,session,()=>time);
  const status=()=>db.prepare('SELECT state FROM queue_status ORDER BY n').all().map(r=>r.state);
  const tick=(n=91000)=>time+=n;
  q.ingest('a',time,'ref-a');
  return {db,q,status,tick,time};
}

test('dedup, frozen cutoff, one owner, atomic settlement',t=>{
  const {q,status,time}=setup(t);
  assert.equal(q.ingest('a',time,'again'),0);
  q.ingest('b',time,'ref-b');
  const b=q.claim();
  q.ingest('c',time,'ref-c');
  assert.equal(q.claim(),null);
  q.beforeMuse(b);
  q.acknowledged(b,'u');
  q.ready(b,'answer');
  assert.deepEqual(q.beforeQQ(b),{msg_id:'b',msg_seq:2,answer:'answer'});
  assert.throws(()=>q.beforeQQ(b));
  assert.throws(()=>q.settle(b,''));
  assert.deepEqual(status(),['sending','sending','pending']);
  q.settle(b,'ok');
  assert.deepEqual(status(),['done','done','pending']);
  assert.equal(q.claim().items[0].msg_id,'c');
});
test('stale lease blocked, ready recovery never calls Muse twice',t=>{
  const {q,tick}=setup(t);
  const old=q.claim(); tick();
  const b=q.claim();
  assert.throws(()=>q.beforeMuse(old));
  q.beforeMuse(b); q.acknowledged(b,'u'); q.ready(b,'r'); tick();
  const again=q.claim();
  assert.equal(again.resume,'ready');
  assert.throws(()=>q.beforeMuse(again));
  q.beforeQQ(again); q.uncertain(again,'sending');
  assert.equal(q.claim(),null);
});
for (const phase of ['submitting','waiting','sending']) test('crash in '+phase+' goes to unknown',t=>{
  const {q,tick,status}=setup(t);
  const b=q.claim(); q.beforeMuse(b);
  if (phase!=='submitting') q.acknowledged(b,'u');
  if (phase==='sending') { q.ready(b,'r'); q.beforeQQ(b); }
  tick();
  assert.equal(q.claim(),null);
  assert.deepEqual(status(),['unknown']);
  assert.throws(()=>q.settle(b,'late'));
});
test('expired anchor never sent',t=>{
  const {q,tick,status}=setup(t);
  tick(3600000);
  assert.equal(q.beforeMuse(q.claim()),false);
  assert.deepEqual(status(),['dead']);
});
test('anchor expires during Muse turn',t=>{
  const {q,tick,status}=setup(t);
  tick(3580000);
  const b=q.claim(); q.beforeMuse(b); q.acknowledged(b,'u'); q.ready(b,'r');
  tick(12000);
  assert.equal(q.beforeQQ(b),null); assert.deepEqual(status(),['dead']);
});
test('two SQLite connections, then restart with uncertain QQ delivery',t=>{
  const dir=mkdtempSync(join(tmpdir(),'muse-qq-test-'));
  const file=join(dir,'lab.sqlite');
  const handles=new Set();
  t.after(()=>{ for(const db of handles) db.close(); rmSync(dir,{recursive:true}); });
  let time=1000000;
  const open=()=>{
    const db=new DatabaseSync(file); handles.add(db);
    return queue(db,session,()=>time);
  };
  const first=open(), second=open();
  first.ingest('a',time,'ref');
  const b=first.claim();
  assert.equal(second.claim(),null);
  first.beforeMuse(b); first.acknowledged(b,'m'); first.ready(b,'r'); first.beforeQQ(b);
  for (const db of handles) db.close();
  handles.clear();
  time+=92000;
  const third=open();
  assert.equal(third.claim(),null);
  assert.equal([...handles][0].prepare('SELECT state FROM outbox').get().state,'unknown');
});

const line=x=>JSON.stringify(x)+'\n';
const event=(name,seq,p)=>line({type:'chat_event',event:{type:'event',event:name,seq,
  payload:{session_id:session,...p}}});
async function fake(t,mode) {
  const name='muse-'+randomUUID();
  const path=process.platform==='win32'?'\\\\.\\pipe\\'+name:'/tmp/'+name+'.sock';
  let sub,sends=0;
  const sockets=new Set();
  const server=net.createServer(s=>{
    sockets.add(s);
    s.on('error',()=>{});
    let buffer='';
    s.on('data',data=>{
      buffer+=data.toString();
      if (!buffer.includes('\n')) return;
      const req=JSON.parse(buffer);
      assert.equal(req.session_id,session);
      if (req.op==='subscribe_chat') {
        sub=s;
        if (mode==='noReady') return s.end(line({type:'error'}));
        s.write('{"type":"rea'); setImmediate(()=>s.write('dy"}\n')); return;
      }
      assert.ok(sub);
      assert.equal(req.wait,undefined);
      assert.equal(req.message,'test');
      assert.equal(++sends,1);
      if (mode==='lost') return s.end();
      const p={message_id:'reply',parent_message_id:'u'};
      const early=event('agent.status',90,{})+event('message.user',1,{id:'u'})+
        event('delta.text_append',91,{...p,text:'错',session_id:'another'})+
        event('delta.text_append',92,{message_id:'foreign',parent_message_id:'other',text:'错'})+
        event('delta.text_append',93,{...p,text:'草稿'})+
        event('delta.text_append',93,{...p,text:'重复'})+
        event('delta.text_append',94,{...p,recipient:'commentary',text:'隐藏'});
      const bytes=Buffer.from(early), i=bytes.indexOf(Buffer.from('草'))+1;
      sub.write(bytes.subarray(0,i));
      sub.write(bytes.subarray(i));
      setTimeout(()=>{
        s.end(line({ok:true,response:{result:{session_id:session,is_thread:true,message_id:'u'}}}));
        const status=mode==='failed'?'failed':'completed';
        const last=event('message.assistant',2,{...p,message_id:'assistant-msg-reply',
          display_text:mode==='clear'?'':'答复'})+
          event('delta.message_done',95,{...p,display_text:'过期'})+
          event('task.status',96,{parent_message_id:'u',status});
        sub.write(last);
        if(mode==='clear') sub.end();
      },15);
    });
  });
  server.listen(path);
  await once(server,'listening');
  t.after(()=>{ for(const s of sockets)s.destroy(); server.close(); });
  return {path,session,message:'test',timeoutMs:2000};
}
test('pre-ACK, split UTF8, separate seq, correction and duplicate filters',async t=>{
  const opts=await fake(t,'ok'), changes=[];
  const r=await observe({...opts,onUpdate:x=>changes.push(x.snapshot)});
  assert.deepEqual(changes,['草稿','答复']);
  assert.equal(r.revisions,1); assert.equal(r.candidate,'答复');
});
for (const [mode,delivery] of Object.entries({noReady:'not_sent',lost:'unknown',failed:'acknowledged',clear:'acknowledged'}))
  test('fail closed: '+mode,async t=>{
    const opts=await fake(t,mode);
    await assert.rejects(observe(opts),{delivery});
  });
