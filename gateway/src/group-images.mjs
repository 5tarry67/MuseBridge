import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inlineOnly} from './owner-files.mjs';

const helper=fileURLToPath(new URL('./qq-image-grid.py',import.meta.url));
const limit=10*1024*1024;

// Inspect the whole envelope before routing. A single file invalidates a mixed group event.
export function groupImages(event) {
  const items=[], known=new Set();
  let nodes=0;
  function visit(d,depth) {
    if(!d || typeof d!=='object' || depth>8 || ++nodes>128) return false;
    const list=d.attachments??[];
    if(!Array.isArray(list) || (list.length && !inlineOnly({attachments:list}))) return false;
    for(const a of list) {
      const ref=a.url??a.download_url;
      if(typeof ref!=='string' || !ref) {items.push({missing:true,quoted:depth>0});continue;}
      if(known.has(ref)) {
        if(depth>0)items.find(x=>x.ref===ref).quoted=true;
        continue;
      }
      known.add(ref);
      items.push({ref,quoted:depth>0,size:a.size??a.file_size});
    }
    return d.msg_elements==null ||
      (Array.isArray(d.msg_elements) && d.msg_elements.every(e=>visit(e,depth+1)));
  }
  return visit(event,0)?items:null;
}
function trusted(raw) {
  if(raw.length>16384 || /[\s\\]/.test(raw)) throw Error('invalid image address');
  const u=new URL(/^[a-z]+:\/\//i.test(raw)?raw:'https://'+raw.replace(/^\/\//,''));
  if(u.protocol==='http:') u.protocol='https:';
  if(u.protocol!=='https:' || !/(^|\.)(qq\.com|qpic\.cn|qlogo\.cn|ugcimg\.cn|qq\.com\.cn)$/i.test(u.hostname)
     || u.username || u.password || u.port) throw Error('untrusted image address');
  return u;
}
async function fetchPicture(item,request,signal,report) {
  if(item.missing)return;
  if(Number(item.size)>limit) return report('oversize');
  let u=trusted(item.ref);
  for(let i=0;i<=2;i++) {
    const r=await request(u,{signal,redirect:'manual',credentials:'omit'});
    try {
      if([301,302,303,307,308].includes(r.status) && r.headers.get('location')) {
        u=trusted(new URL(r.headers.get('location'),u).href);
        continue;
      }
      if(r.status!==200||!r.body)return report(r.status===403?'forbidden':'http');
      if(Number(r.headers.get('content-length'))>limit)return report('oversize');
      const parts=[];
      let n=0;
      for await(const part of r.body) {
        n+=part.length;
        if(n>limit)return report('oversize');
        parts.push(part);
      }
      if(n) return Buffer.concat(parts,n);
    } finally { await r.body?.cancel?.().catch(()=>{}); }
  }
}

function render(dir,images) {
  return new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/python3',['-I',helper,dir],{timeout:12000,maxBuffer:1024},
      (err,out)=>{
        if(err || !/^[QR]{1,8}\n?$/.test(out)) return reject(Error('image conversion failed'));
        resolve(out.trim());
      });
    child.stdin.on('error',()=>reject(Error('image pipe unavailable')));
    for(const {bytes,quoted} of images) {
      child.stdin.write((quoted?'Q':'R')+bytes.length+'\n');
      child.stdin.write(bytes);
    }
    child.stdin.end();
  });
}

let active=0;
const queue=[];
async function acquire(report) {
  if(active<2){active++;return true;}
  if(queue.length>=8){report('busy');return false;}
  report('queued');
  return new Promise(resolve=>{
    const resume=()=>{clearTimeout(timeout);resolve(true);};
    const timeout=setTimeout(()=>{
      queue.splice(queue.indexOf(resume),1);
      report('busy');resolve(false);
    },12000);
    queue.push(resume);
  });
}
export async function prepareGroup(items,stateDir,allowed,request=fetch,metric=()=>{},convert=render) {
  const report=reason=>{metric('group_image_'+reason);};
  if(!items.length||!allowed()||!await acquire(report))return null;
  let dir;
  try {
    const signal=AbortSignal.timeout(18000);
    const unique=new Set(), images=[];
    // Reserve capacity for both sources, then keep current and quoted images together.
    if(items.some(x=>x.missing))report('missing_url');
    const current=items.filter(x=>!x.quoted&&!x.missing), quoted=items.filter(x=>x.quoted&&!x.missing);
    const chosen=current.slice(0,8-Math.min(4,quoted.length));
    chosen.push(...quoted.slice(0,8-chosen.length));
    if(chosen.length<current.length+quoted.length)report('truncated');
    let total=0;
    for(const item of chosen) {
      if(!allowed() || signal.aborted) break;
      const bytes=await fetchPicture(item,request,signal,report).catch(()=>{
        report(signal.aborted?'timeout':'fetch');return null;
      });
      if(!bytes) continue;
      const digest=createHash('sha256').update(bytes).digest('hex');
      if(unique.has(digest)){
        if(item.quoted)images.find(x=>x.digest===digest).quoted=true;
        continue;
      }
      if(total+bytes.length>32*1024*1024){report('oversize');continue;}
      total+=bytes.length;
      unique.add(digest);
      images.push({digest,bytes,quoted:item.quoted});
    }
    if(!images.length || !allowed()) return null;
    const parent=join(stateDir,'media');
    await mkdir(parent,{recursive:true,mode:0o700});
    dir=await mkdtemp(join(parent,'group-'));
    const order=await convert(dir,images);
    if(order.length<images.length)report('partial_decode');
    const layout=Array.from(order,(ch,i)=>(i+1)+(ch==='Q'?' 引用图':' 当前图')).join('，');
    return {path:join(dir,'image.jpg'),layout,quoted:order.includes('Q'),count:order.length,
      cleanup:()=>rm(dir,{recursive:true,force:true}).catch(()=>{})};
  } catch {
    report('decode');
    if(dir) await rm(dir,{recursive:true,force:true}).catch(()=>{});
    return null;
  } finally { if(queue.length)queue.shift()();else active--; }
}
