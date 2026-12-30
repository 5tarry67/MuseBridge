// One test turn on an existing, exclusive side chat. No QQ or SDK credentials.
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const bare = s => typeof s === 'string' ? s.replace(/^assistant-msg-/, '') : '';
const terminal = new Set(['completed', 'failed', 'errored', 'cancelled', 'canceled']);
const clean = s => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]/gu, '');
const active = new Set();

export async function observe({session, message, onUpdate = () => {},
  path = process.env.MUSEGADGET_SOCKET || '/run/musegadget/musegadget.sock',
  timeoutMs = 60000}) {
  if (typeof session !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(session) ||
      typeof message !== 'string' || !message.trim() || Buffer.byteLength(message)>65536)
    throw Error('invalid side chat or test message');
  if (active.has(session)) throw Error('side chat busy');
  active.add(session);
  try {
    return await new Promise((resolve, reject) => {
      const start = performance.now(), ms = () => Math.round(performance.now()-start);
      const times = {}, sockets = [], held = [], replies = new Map(), running = new Set();
      const seq = {row:0, live:0};
      let ids, opened = false, sent = false, closed = false, success = false;
      let size = 0, current = '', updates = 0, revisions = 0;
      const timer = setTimeout(() => finish('timeout'), timeoutMs);
      function finish(problem) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        for (const s of sockets) s.destroy();
        const stats = {times, updates, revisions, chars:[...current].length,
          explicitDisplay:[...replies.values()].every(v=>v.done && v.visible) && replies.size>0};
        if (problem) reject(Object.assign(Error(problem), {stats,
          delivery:ids ? 'acknowledged' : sent ? 'unknown' : 'not_sent'}));
        else resolve({...stats, candidate:current});
      }

      // Do not half-close the subscription. The daemon treats EOF as cancel.
      function channel(request, receive, sending=false) {
        const socket = net.createConnection({path});
        sockets.push(socket);
        let buf = '', got = false;
        socket.setEncoding('utf8');
        socket.on('connect', () => {
          if (closed) return;
          if (sending) { sent = true; times.submit = ms(); }
          socket.write(JSON.stringify(request)+'\n');
        });
        socket.on('data', chunk => {
          buf += chunk;
          try {
            let i;
            while (!closed && (i=buf.indexOf('\n'))>=0) {
              if (i>2**21) return finish('oversized frame');
              const line = buf.slice(0,i);
              buf = buf.slice(i+1);
              if (!line.trim()) continue;
              if (sending && got) return finish('unexpected second ACK');
              got = true;
              receive(JSON.parse(line));
            }
            if (buf.length>2**21) finish('oversized frame');
          } catch { finish('invalid event or callback failure'); }
        });
        socket.on('error', () => { if (!sending || !got) finish('socket error'); });
        socket.on('close', () => { if (!sending || !got) finish('socket closed'); });
      }

      function acknowledge(a) {
        const r = a?.response?.result ?? a?.response;
        if (!a?.ok || !r || (r.session_id && r.session_id!==session) || r.is_thread===false)
          return finish('missing or mismatched ACK');
        ids = new Set([r.message_id,r.reply_to_message_id].filter(x=>typeof x==='string' && x));
        if (!ids.size) { ids=undefined; return finish('no ACK id'); }
        times.ack = ms();
        for (const [e,t] of held) { if (!closed) route(e,t); }
        held.length = 0;
        check();
      }

      function check() {
        if (!closed && success && !running.size && current.trim() &&
            [...replies.values()].every(m=>m.done)) {
          times.candidate = ms();
          finish();
        }
      }
      function route(e,t) {
        const p = e.payload, name = e.event;
        const id = p.message_id || e.message_id || p.id, key = bare(id);
        const parent = p.reply_to_message_id || p.parent_message_id;
        if (name==='message.user') {
          opened = ids.has(id);
          return;
        }
        const linked = ids.has(parent) || replies.has(bare(parent));
        const known = replies.has(key);
        if (parent && !linked && !(known && bare(parent)===key)) return;
        if (name==='task.status') {
          const task = p.task_id;
          const tracked = task && running.has(task);
          if (terminal.has(p.status)) times.rawTerminal ??= t;
          if (!linked && !known && !tracked && !opened) return;
          if (p.status==='running' && task) {
            if (running.size>=64) return finish('task bound');
            running.add(task); success=false;
          }
          if (!terminal.has(p.status)) return;
          // Avoid an unlinked late completion settling a newer request.
          if (!tracked && !linked && !known) return;
          if (p.status!=='completed') return finish('unsuccessful task');
          running.delete(task);
          if (!running.size) { success=true; times.taskCompleted=t; }
          return;
        }
        if (!opened && !known && !linked) return;
        if (!key || (p.role && p.role!=='assistant') ||
            (p.recipient && p.recipient!=='final')) return;
        if (!['delta.message_start','delta.text_append','delta.message_done','message.assistant'].includes(name)) return;
        if (!known && replies.size>=32) return finish('reply bound');
        const m = replies.get(key) || {text:'',done:false,visible:false};
        replies.set(key,m);
        if (name==='delta.text_append' && !m.done && typeof p.text==='string')
          m.text += clean(p.text);
        if ((name==='delta.message_done' && !m.done) ||
            (name==='message.assistant' && p.display_text_ready!==false)) {
          if (name==='delta.message_done') times.deltaDone=t;
          else times.readyRow=t;
          // Never guess public text from a transcript or a tool payload.
          if (typeof p.display_text==='string') {
            m.text = clean(p.display_text);
            m.visible = true;
          } else {
            m.visible = false;
            m.text = '';
          }
          m.done = true;
          times.messageDone = t;
        }
        const next = [...replies.values()].map(v=>v.text).filter(Boolean).join('\n\n');
        if (Buffer.byteLength(next)>65536) return finish('text bound');
        if (current!==next) {
          if (!next.startsWith(current)) revisions++;
          current=next; updates++;
          if (next.trim()) times.firstText ??= t;
          if (/\S[。！？!?\n]/u.test(next)) times.firstSentence ??= t;
          times.lastText=t;
          onUpdate({snapshot:current, ms:t, provisional:true});
        }
        if ([...replies.values()].every(v=>v.done && v.visible)) times.publicRows=t;
      }
      channel({op:'subscribe_chat',session_id:session}, rec => {
        if (rec.type==='ready' && times.ready===undefined) {
          times.ready=ms();
          channel({message,session_id:session},acknowledge,true);
          return;
        }
        if (rec.type!=='chat_event' || times.ready===undefined) return finish('subscription failed');
        const e=rec.event, p=e?.payload;
        if (e?.type!=='event' || !p || (p.session_id && p.session_id!==session) ||
            (e.session_id && e.session_id!==session)) return;
        const lane=['message.user','message.assistant'].includes(e.event)?'row':'live';
        if (Number.isSafeInteger(e.seq)) {
          if (e.seq<=seq[lane]) return;
          seq[lane]=e.seq;
        }
        const lastEventMs=ms();
        if (!ids) {
          size+=Buffer.byteLength(JSON.stringify(e));
          if (held.length>=64 || size>65536) return finish('pre-ACK buffer full');
          held.push([e,lastEventMs]);
        } else { route(e,lastEventMs); check(); }
      });
    });
  } finally { active.delete(session); }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if (process.argv[2]!=='--send-test' || !process.env.MUSE_SESSION_ID) {
    console.error('Set MUSE_SESSION_ID and explicitly pass --send-test with test text on stdin');
    process.exitCode=2;
  } else {
    try {
      let message='';
      process.stdin.setEncoding('utf8');
      for await (const s of process.stdin) { message+=s; if (message.length>65536) throw Error('size'); }
      const {candidate,...stats}=await observe({session:process.env.MUSE_SESSION_ID,message:message.trim(),
        onUpdate:({ms,snapshot})=>console.log(JSON.stringify({ms,chars:[...snapshot].length}))});
      console.log(JSON.stringify(stats));
    } catch (e) {
      console.error(JSON.stringify({reason:e.delivery?e.message:'invalid test', delivery:e.delivery, ...e.stats}));
      process.exitCode=1;
    }
  }
}
