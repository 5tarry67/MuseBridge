export const API = "https://api.bot.qq.com";

const sessions = new WeakMap();
export async function accessToken(env, fetchFn = fetch) {
  const cache = sessions.get(env);
  if (cache?.expiresAt > Date.now() + 60000) return cache.token;
  if (cache?.pending) return (await cache.pending).token;
  const pending = refreshAccess(env, fetchFn);
  sessions.set(env,{pending});
  try {
    const updated = await pending;
    sessions.set(env,updated);
    return updated.token;
  } catch (error) {
    sessions.delete(env);
    throw error;
  }
}

async function refreshAccess(env, fetchFn) {
  const res = await fetchFn(`${API}/app/getAppAccessToken`, {
    signal:AbortSignal.timeout(10000), redirect:"error",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appId: env.QQ_APP_ID, clientSecret: env.QQ_APP_SECRET }),
  });
  const data = await res.json();
  if (!res.ok || !data?.access_token) throw new Error("getAppAccessToken failed");
  return { token: data.access_token, expiresAt: Date.now() + (data.expires_in || 7200) * 1000 };
}

export function chunkText(text, size = 1200, maxChunks = 4) {
  const chunks = [];
  let rest = String(text);
  while (rest.length > size && chunks.length < maxChunks - 1) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) cut = size;
    if (cut > 1 && /[\uD800-\uDBFF]/.test(rest[cut-1]) && /[\uDC00-\uDFFF]/.test(rest[cut])) cut--;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  chunks.push(rest);
  return chunks;
}

export async function sendInputNotify(env, userOpenid, msgId, fetchFn = fetch) {
  const token = await accessToken(env, fetchFn);
  const res = await fetchFn(`${API}/v2/users/${encodeURIComponent(userOpenid)}/messages`, {
    signal:AbortSignal.timeout(6000), redirect:"error",
    method: "POST",
    headers: { "content-type": "application/json", authorization: `QQBot ${token}` },
    body: JSON.stringify({ msg_type: 6, input_notify: { input_type: 1, input_second: 30 }, msg_id: msgId, msg_seq: 1 }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || Number(data?.err_code??0)!==0 || Number(data?.code??0)!==0) throw new Error("input_notify failed");
}

export async function sendC2C(env, userOpenid, content, msgId, fetchFn = fetch, seqStart = 1, {retry=true}={}) {
  const token = await accessToken(env, fetchFn);
  let seq = seqStart;
  for (const part of chunkText(content,1200,Math.min(4,6-seqStart))) {
    const body = { msg_type: 0, content: part };
    if (msgId) { body.msg_id = msgId; body.msg_seq = seq++; }
    for (let attempt=0; attempt<2; attempt++) {
      const res = await fetchFn(`${API}/v2/users/${encodeURIComponent(userOpenid)}/messages`, {
        signal:AbortSignal.timeout(12000), redirect:"error",
        method: "POST",
        headers: { "content-type": "application/json", authorization: `QQBot ${token}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      const rejected = Number(data?.err_code??0)!==0 || Number(data?.code??0)!==0;
      if (res.ok && data?.id && !rejected) break;
      if (!retry || attempt || res.status < 500 || rejected || data?.id) throw new Error("QQ delivery unconfirmed");
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}
