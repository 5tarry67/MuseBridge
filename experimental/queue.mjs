// Reference implementation for one ordinary QQ text reply. No network calls.
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';

export function queue(db, session, now=Date.now) {
  if (!session) throw Error('side chat required');
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  const get=(sql,...args)=>db.prepare(sql).get(...args);
  const one=(sql,...args)=>{ if (run(sql,...args).changes!==1) throw Error('stale lease or state'); };
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try { const r=fn(); db.exec('COMMIT'); return r; }
    catch(e) { db.exec('ROLLBACK'); throw e; }
  };
  const ttl=90000;
  function move(b,from,to,extra={}) {
    const t=now();
    one(`UPDATE batch SET state=?, updated_ms=?, until_ms=?,
      muse_user_id=coalesce(?,muse_user_id),answer_ref=coalesce(?,answer_ref),
      reason=? WHERE id=? AND lease=? AND state=? AND until_ms>?`,
      to,t,t+ttl,extra.uid??null,extra.answer??null,extra.reason??null,b.id,b.lease,from,t);
  }
  function members(id,lease) {
    return {id,lease,items:db.prepare('SELECT * FROM inbox WHERE batch_id=? ORDER BY n').all(id)};
  }
  return {
    ingest(msgId,sourceMs,ref) {
      return run(`INSERT INTO inbox(msg_id,source_ms,received_ms,payload_ref)
        VALUES (?,?,?,?) ON CONFLICT(msg_id) DO NOTHING`,msgId,sourceMs,now(),ref).changes;
    },
    claim() {
      return tx(()=>{
        const t=now(),lease=randomUUID();
        const b=get("SELECT * FROM batch WHERE state NOT IN ('done','dead')");
        if (b) {
          if (b.session!==session) throw Error('wrong side chat');
          if (b.until_ms>t || b.state==='unknown') return null;
          if (['claimed','ready'].includes(b.state)) {
            one('UPDATE batch SET lease=?,until_ms=?,updated_ms=? WHERE id=?',lease,t+ttl,t,b.id);
            return {...members(b.id,lease),resume:b.state,answer:b.answer_ref};
          }
          one("UPDATE batch SET state='unknown',reason=?,updated_ms=? WHERE id=?",'expired:'+b.state,t,b.id);
          run("UPDATE outbox SET state='unknown',updated_ms=? WHERE batch_id=? AND state='sending'",t,b.id);
          return null;
        }
        const rows=db.prepare('SELECT * FROM inbox WHERE batch_id IS NULL ORDER BY n LIMIT 16').all();
        if (!rows.length) return null;
        const id=randomUUID(), last=rows.at(-1);
        one(`INSERT INTO batch(id,session,anchor,state,lease,until_ms,updated_ms)
            VALUES(?,?,?,'claimed',?,?,?)`,id,session,last.msg_id,lease,t+ttl,t);
        if (run('UPDATE inbox SET batch_id=? WHERE batch_id IS NULL AND n<=?',id,last.n).changes!==rows.length)
          throw Error('inconsistent cutoff');
        return {...members(id,lease),resume:'claimed'};
      });
    },
    renew(b) {
      const t=now();
      one(`UPDATE batch SET until_ms=? WHERE id=? AND lease=? AND until_ms>?
          AND state NOT IN ('unknown','dead','done')`,t+ttl,b.id,b.lease,t);
    },
    beforeMuse(b) {
      return tx(()=>{
        const row=get('SELECT source_ms FROM batch b JOIN inbox i ON b.anchor=i.msg_id WHERE b.id=?',b.id);
        if (now()>=row.source_ms+3600000-10000) {
          move(b,'claimed','dead',{reason:'reply window expired'});
          return false;
        }
        move(b,'claimed','submitting');
        return true;
      });
    },
    acknowledged(b,uid) {
      if (!uid) throw Error('missing Muse user message id');
      move(b,'submitting','waiting',{uid});
    },
    ready(b,answer) {
      if (!answer) throw Error('missing durable answer reference');
      move(b,'waiting','ready',{answer});
    },
    beforeQQ(b) {
      return tx(()=>{
        const row=get(`SELECT anchor,source_ms,answer_ref FROM batch b
          JOIN inbox i ON b.anchor=i.msg_id WHERE b.id=?`,b.id);
        if (now()>=row.source_ms+3600000-10000) {
          move(b,'ready','dead',{reason:'reply window expired'});
          return null;
        }
        move(b,'ready','sending');
        one(`INSERT INTO outbox(batch_id,anchor,msg_seq,kind,is_final,payload_ref,state,updated_ms)
          VALUES(?,?,2,'text',1,?,'sending',?)`,b.id,row.anchor,row.answer_ref,now());
        return {msg_id:row.anchor,msg_seq:2,answer:row.answer_ref};
      });
    },
    settle(b,remoteId) {
      if (!remoteId) throw Error('missing QQ confirmation');
      tx(()=>{
        move(b,'sending','done');
        one(`UPDATE outbox SET state='acked',remote_id=?,updated_ms=? WHERE batch_id=?
           AND kind='text' AND msg_seq=2 AND state='sending'`,remoteId,now(),b.id);
      });
    },
    uncertain(b,from) {
      if (!['submitting','waiting','sending'].includes(from)) throw Error('invalid phase');
      tx(()=>{
        move(b,from,'unknown',{reason:'uncertain:'+from});
        run("UPDATE outbox SET state='unknown',updated_ms=? WHERE batch_id=? AND state='sending'",now(),b.id);
      });
    }
  };
}
