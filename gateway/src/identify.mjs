import { randomBytes } from 'node:crypto';
import { accessToken, API } from './qq-api.mjs';

export function matchOwner(packet, challenge) {
  const d = packet?.d;
  const uid = d?.author?.user_openid;
  if (packet?.op !== 0 || packet.t !== 'C2C_MESSAGE_CREATE' ||
      !challenge || d?.content?.trim?.() !== challenge ||
      d.group_id != null || d.group_openid != null || d.guild_id != null || d.channel_id != null ||
      d.author?.bot || d.author?.is_bot || d.attachments?.length || d.msg_elements?.length ||
      d.message_reference || typeof uid !== 'string' || !/^[\w-]{1,160}$/.test(uid)) return;
  return uid;
}

// One-shot local aid. Never trusts the first sender, writes settings or sends a reply.
export async function identify(qq) {
  if (!process.stdout.isTTY) throw Error('Use an interactive terminal for owner identification');
  const token = await accessToken(qq);
  const response = await fetch(API + '/gateway', {
    headers: {authorization:'QQBot ' + token}, redirect:'error', signal:AbortSignal.timeout(12000)
  });
  const {url} = await response.json();
  if (!response.ok || new URL(url).protocol !== 'wss:') throw Error('Gateway unavailable');
  const socket = new WebSocket(url);
  let heartbeat, seq=null, challenge;
  try {
    const owner = await new Promise((resolve,reject)=>{
      const timeout = setTimeout(()=>fail(),120000);
      function fail(){clearTimeout(timeout);reject(Error('Identification failed'));}
      socket.addEventListener('error',fail);
      socket.addEventListener('close',fail);
      socket.addEventListener('message',event=>{
        try {
          const p = JSON.parse(event.data);
          if (p.s != null) seq = p.s;
          if (p.op===10) {
            clearInterval(heartbeat);
            heartbeat=setInterval(()=>{
              if(socket.readyState===1)socket.send(JSON.stringify({op:1,d:seq}));
            },p.d.heartbeat_interval || 30000);
            socket.send(JSON.stringify({op:2,d:{token:'QQBot '+token,intents:1<<25,shard:[0,1]}}));
          } else if (p.op===0 && p.t==='READY' && !challenge) {
            challenge='bind-'+randomBytes(12).toString('hex');
            console.log('请在两分钟内用自己的 QQ 私聊机器人发送以下整行，勿转发');
            console.log(challenge);
          } else if (p.op===7 || p.op===9) fail();
          else {
            const uid=matchOwner(p,challenge);
            if(uid){clearTimeout(timeout);resolve(uid);}
          }
        } catch {fail();}
      });
    });
    console.log('QQ_ALLOWED_USER_OPENIDS='+owner);
  } finally {
    clearInterval(heartbeat);
    socket.close();
  }
}
