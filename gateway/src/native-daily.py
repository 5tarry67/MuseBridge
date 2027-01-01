"""One owner turn via the installed SDK and its local daemon. No contents in logs."""
import asyncio, contextlib, json, logging, re, sys, time
from musegadget import config, service
logging.disable(logging.CRITICAL)
start = time.monotonic()
def ms():
    return round(1000*(time.monotonic()-start))

def report(**fields):
    print(json.dumps(fields,separators=(',',':')),flush=True)

stats = {}
last = ""
early = True
failed = False
submitted = False

def quota_hint(payload):
    if not isinstance(payload,dict): return
    err = payload.get('error')
    info = err if isinstance(err,dict) else payload
    code = str(info.get('code') or payload.get('error_code') or '')[:80]
    if not re.search(r'quota|usage.limit|rate.limit|credit.limit|message.limit',code,re.I): return
    for field in ('reset_at','resets_at','reset_at_ms','retry_after','retry_after_seconds'):
        value = info.get(field,payload.get(field))
        if re.fullmatch(r'[0-9TZ:.+ -]{1,40}',str(value)):
            report(event='limit',hint='usage limit '+field+' '+str(value))
            break

class DailyTurn(service.MuseTurn):
    def feed(self,event):
        global last,early,failed
        result = super().feed(event)
        name=event.get("event","")
        p=event.get("payload") or {}
        if name=="task.status" and p.get("status") in ("failed","errored","cancelled","canceled"):
            failed=True
            quota_hint(p)
        if (name.startswith(("tool.", "command.")) or
            p.get("activity_code") in ("executing","researching","planning") or
            p.get("role") not in (None,"assistant") or
            p.get("recipient") not in (None,"","final") or
            p.get("channel") not in (None,"","final") or
            p.get("tool_calls") or p.get("tool_call_id") or len(self.replies)>1):
            early=False
        if not result or failed: return result
        text=service._reply_text(self)
        if text!=last:
            if not text.startswith(last):
                stats["revisions"]=stats.get("revisions",0)+1
                early=False
            if text: stats.setdefault("first",ms())
            stats["last"]=ms()
            stats["updates"]=stats.get("updates",0)+1
            last=text
            if early and len(text)<=1200 and name in ("delta.text_append","delta.message_done","message.assistant"):
                report(event="snapshot",text=text,at=ms())
        return result

service.MuseTurn=DailyTurn

@contextlib.asynccontextmanager
async def request(body):
    reader,writer=await asyncio.open_unix_connection(str(config.socket_path()),limit=2**21)
    try:
        writer.write((json.dumps(body)+'\n').encode())
        await writer.drain()
        yield reader
    finally:
        writer.close()
        with contextlib.suppress(OSError,asyncio.TimeoutError):
            await asyncio.wait_for(writer.wait_closed(),0.5)

class Local:
    async def subscribe_chat(self,sid,*,opened):
        async with request(dict(op='subscribe_chat',session_id=sid)) as reader:
            if json.loads(await reader.readline()).get('type')!='ready':
                raise ConnectionError('subscription unavailable')
            stats['ready']=ms()
            opened.set()
            while line:=await reader.readline():
                rec=json.loads(line)
                if rec.get('type')!='chat_event': raise ConnectionError('subscription ended')
                yield rec['event']

async def run():
    data=json.loads(sys.stdin.readline())
    sid=data['sid']
    message=data['prompt']
    if not isinstance(message,str) or not message.strip(): raise ValueError()
    if not re.fullmatch(r'[a-f0-9-]{36}',sid): raise ValueError()
    async def send():
        global submitted
        submitted=True
        stats['submit']=ms()
        async with request(dict(message=message,session_id=sid)) as reader:
            ack=json.loads(await reader.readline())
            response=ack.get('response') or {}
            result=response.get('result',response)
            if result.get('session_id',sid)!=sid or result.get('is_thread') is False:
                raise ValueError('wrong chat')
            stats['ack']=ms()
            return ack
    result=await service.send_and_wait(Local(),send,sid,180)
    if not result.get("ok"): quota_hint(result)
    answer=(result.get('reply') or '').strip()
    ok=bool(result.get('ok') and answer and not result.get('partial') and not failed)
    report(event='end',submitted=submitted,ok=ok,text=answer if ok else '',elapsed=ms(),chars=len(answer),**stats)
    return 0 if ok else 3

if __name__=='__main__':
    try:
        sys.exit(asyncio.run(run()))
    except Exception as e:
        report(event='error',submitted=submitted,reason=type(e).__name__,**stats)
        sys.exit(1)
