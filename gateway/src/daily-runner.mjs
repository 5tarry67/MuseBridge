import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';

const path=fileURLToPath(new URL('native-daily.py',import.meta.url));
const args=['-I',path];

// EOF exercises Python, script permissions and SDK imports without
// opening a chat or submitting anything. The expected parse failure is local.
export function dailyReady(run=spawnSync,python='python3') {
  try {
    const result=run(python,args,{input:'',encoding:'utf8',timeout:5000,
      stdio:['pipe','pipe','ignore'],maxBuffer:4096});
    if(result.status!==1)return false;
    const r=JSON.parse(result.stdout);
    return r.event==='error' && r.submitted===false && r.reason==='JSONDecodeError';
  } catch {return false;}
}

export function launchDenied(code,stderr,python='python3') {
  return code===2 && stderr.trim()===python+": can't open file '"+path+"': [Errno 13] Permission denied";
}

export async function dailySource({sid,prompt,python='python3'},onUpdate,log,observeLimit=()=>{}) {
  const proc=spawn(python,args,{stdio:['pipe','pipe','pipe'],timeout:198000});
  let diagnostic='';
  proc.stderr.on('data',chunk=>{if(diagnostic.length<512)diagnostic+=chunk.toString().slice(0,512);});
  const exit=new Promise(resolve=>{
    proc.once('error',()=>resolve('spawn-error'));
    proc.once('close',code=>resolve(code));
  });
  const lines=createInterface({input:proc.stdout});
  proc.stdin.on('error',()=>{});
  proc.stdin.end(JSON.stringify({sid,prompt})+'\n');
  let final,broken=false,output=false;
  for await (const line of lines) {
    output=true;
    try {
      const r=JSON.parse(line);
      if(r.event==='limit')observeLimit(r.hint);
      else if(r.event==='snapshot' && typeof r.text==='string' && !final) onUpdate(r.text);
      else if((r.event==='end' || r.event==='error') && !final) final=r;
      else broken=true;
    } catch {broken=true;}
  }
  const code=await exit;
  if(!output && launchDenied(code,diagnostic,python)) {
    log('daily script unreadable');
    return {notSent:true};
  }
  if (code==='spawn-error' || (!broken && final?.submitted===false)) return {notSent:true};
  if (final) log('daily native',...[final.first,final.last,final.elapsed,final.updates,final.revisions??0]
    .map(v=>Number.isSafeInteger(v)?v:-1));
  if (code===0 && !broken && final?.ok===true && typeof final.text==='string') return {text:final.text};
  return {};
}
