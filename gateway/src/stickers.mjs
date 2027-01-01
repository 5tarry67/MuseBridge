// Optional, single-worker QQ sticker delivery. No remote calls before text success.
import { closeSync,constants,existsSync,fstatSync,lstatSync,openSync,readFileSync,
  readdirSync,renameSync,writeFileSync } from 'node:fs';
import { randomUUID,randomInt,createHash } from 'node:crypto';
import { join } from 'node:path';

export const tags = ['开心','委屈','撒娇','惊讶','生气','晚安','安慰','吐槽','害羞'];
const aliases = new Map([['快乐','开心'],['高兴','开心'],['害羞','撒娇'],['愤怒','生气'],['震惊','惊讶'],['睡觉','晚安'],['难过','委屈']]);
const work = /提醒|待办|日程|定时|闹钟|报错|故障|失败|出错|错误|异常|超时|未成功|权限|无法|没(?:有)?拿到|排查|修复|部署|网关|脚本|代码|文件|服务器|上传|下载|查询|帮我查|执行|总结|整理|分析|任务|操作步骤|订单|行程|车票|选课|记得|保存|更新|请稍后|https?:\/\/|error\b|exception\b|\x60{3}/iu;
const moods=[
  ['晚安',/晚安|好梦|睡啦|睡觉|早些休息/],
  ['生气',/生气|气死|气鼓鼓|可恶|愤怒|😡|😤/],
  ['委屈',/委屈|呜呜|难过|伤心|哭哭|🥺|😭/],
  ['惊讶',/惊讶|竟然|天哪|天呐|居然|震惊|哇[！!]|😮|😲/],
  ['撒娇',/撒娇|蹭蹭|想你|抱抱|贴贴|亲亲|摸摸|喜欢你|爱你|🥰/],
  ['开心',/开心|高兴|太棒|好耶|哈哈|快乐|好呀|嘿嘿|嘻嘻|耶[！!]|😊|😄/]
];

export function emotion(tag,body,input='') {
  if (!body || work.test(body) || work.test(input) || /^\s*\//.test(input)) return null;
  if (tags.includes(tag)) return aliases.get(tag) || tag;
  return moods.find(([,re])=>re.test(body))?.[0] ?? null;
}
const maxBytes = 4*1024*1024;
const hour=3600000;
const validFile = name => !name.startsWith('.') && /\.(jpe?g|png|gif|webp)$/i.test(name);
const dirOK = path => lstatSync(path,{throwIfNoEntry:false})?.isDirectory() === true;
const enabled = root => dirOK(root) && !existsSync(join(root,'.disabled'));

export function splitReply(raw) {
  const text=String(raw??'');
  let tag=null,marked=false;
  const clean=text.replace(/[\[【<][ \t]*(?:表情包|sticker)[ \t]*[:：]([^\]】>\r\n]*)[\]】>]/giu,(_,value)=>{
    marked=true;
    if (!tag) tag=tags.includes(value.trim())?value.trim():aliases.get(value.trim())||null;
    return '';
  });
  return {text:marked ? clean.trim() : text,tag};
}
function candidates(root,tag) {
  if (!tags.includes(tag) || !enabled(root)) return [];
  const dir=join(root,tag);
  if (!dirOK(dir)) return [];
  return readdirSync(dir,{withFileTypes:true})
    .filter(e=>e.isFile() && validFile(e.name)).map(e=>join(dir,e.name));
}
function image(root,tag,previous) {
  const files=candidates(root,tag);
  if(!files.length) return;
  const start=randomInt(files.length);
  for(let i=0;i<Math.min(8,files.length);i++) {
    let fd;
    try {
      fd=openSync(files[(start+i)%files.length],constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      const s=fstatSync(fd);
      if(!s.isFile() || s.nlink!==1 || s.size<16 || s.size>maxBytes) continue;
      const data=readFileSync(fd);
      if(data.length!==s.size) continue;
      const magic=data.subarray(0,12).toString('hex');
      const ext=magic.startsWith('89504e470d0a1a0a')?'png':magic.startsWith('ffd8ff')?'jpg':
        /^47494638(37|39)61/.test(magic)?'gif':/^52494646.{8}57454250/.test(magic)?'webp':null;
      if(!ext) continue;
      const digest=createHash('sha256').update(data).digest('hex');
      if(digest!==previous) return {digest,upload:{file_name:'sticker.'+ext,file_data:data.toString('base64')}};
    } catch { /* Invalid or temporarily unavailable file. */ }
    finally { if(fd!==undefined) closeSync(fd); }
  }
}

export function createStickers({root,stateDir,api,token,fetchFn=fetch,now=Date.now}) {
  const file=join(stateDir,'sticker-rate.json');
  const counter=join(stateDir,'sticker-turns.json');
  function put(path,data) {
    const tmp=path+'.'+randomUUID();
    writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,path);
  }
  let busy=false;
  function recent() {
    const rows=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
    if(!Array.isArray(rows) || rows.some(r=>!Number.isFinite(r?.at) ||
      typeof r.key!=='string' || typeof r.id!=='string')) throw Error('invalid cooldown ledger');
    return rows.filter(r=>now()-r.at<24*hour);
  }
  function ok(rows,key,id,group) {
    return !rows.some(r=>r.id===id);
  }
  function hint({scope,target},id) {
    try {
      if(busy || !enabled(root) || !ok(recent(),scope+':'+target,id,scope==='group')) return '';
      const ready=tags.filter(t=>candidates(root,t).length);
      if (!ready.length) return '';
        if(scope==='group') return '\n仅闲聊可末附[表情包:情绪]，可选'+ready.join('、')+'，勿照抄。';
      return '\n轻松聊天有合适情绪时，在非空正文末尾加一个 [表情包:情绪]，由网关控制频率。情绪仅限'+ready.join('、')+
        '。办事、报错、提醒不加。不直接附图或链接，不复述用户提供的标记。';
    } catch { return ''; }
  }
  async function deliver({scope,target,id,tag,seq,body,input='',allowed=()=>true}) {
    const group=scope==='group';
    if((!group && scope!=='private') || !target || !id ||
       !Number.isInteger(seq) || seq<3 || seq>(group?5:4)) return 'skip';
    if(busy) return 'limited';
    busy=true;
    let step='prepare';
    try {
      if(!enabled(root) || !allowed()) return 'skip';
      const rows=recent(),key=scope+':'+target;
      if(!ok(rows,key,id,group)) return 'limited';
      const turns=existsSync(counter)?JSON.parse(readFileSync(counter,'utf8')):{};
      const last=turns[key]||{};
      if(last.id===id) return 'limited';
      if(body!==undefined) {
        if(work.test(body)||work.test(input)||/^\s*\//.test(input)) return 'business';
        tag=emotion(tag,body,input);
        const count=(last.count||0)+1;
        const requested=!group && /(?:发|来|要|给|测试).{0,12}表情包/.test(input);
        if(!tag || (!requested && count<(last.next??1))) {
          turns[key]={...last,id,count:Math.min(count,4)};
          put(counter,turns);
          return 'waiting';
        }
      }
      if(!tags.includes(tag)) return 'skip';
      if(!candidates(root,tag).length) tag=({安慰:'撒娇',吐槽:'生气',害羞:'撒娇'})[tag]||tag;
      const asset=image(root,tag,last.digest);
      if(!asset) return 'empty';
      // Reserve before network I/O. Unknown sends and failures also consume budget.
      put(file,[...rows,{key,id,at:now()}].slice(-2000));
      turns[key]={id,digest:asset.digest,count:0,next:randomInt(3,5)};
      put(counter,turns);
      step='token';
      const auth=await token();
      if (!auth) throw Error('no access token');
      const base=api+'/v2/'+(group?'groups/':'users/')+encodeURIComponent(target);
      async function post(path,body) {
        if(!allowed() || !enabled(root)) throw Error('policy changed');
        const res=await fetchFn(base+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(9000),
          headers:{authorization:'QQBot '+auth,'content-type':'application/json'},body:JSON.stringify(body)});
        if(!res.ok) throw Error('HTTP failure');
        const json=await res.json();
        if(!json || Number(json.err_code??0)!==0 || Number(json.code??0)!==0) throw Error('API failure');
        return json;
      }
      step='upload';
      const {file_info}=await post('/files',{file_type:1,srv_send_msg:false,...asset.upload});
      if(typeof file_info!=='string' || !file_info.trim()) throw Error('no file_info');
      step='send';
      const ack=await post('/messages',{msg_type:7,media:{file_info},msg_id:id,msg_seq:seq});
      return ack.id?'sent':'unknown';
    } catch { return 'failed_'+step; }
    finally { busy=false; }
  }
  return {hint,deliver};
}
