import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { JsonlStore } from '../src/storage/jsonl-store.mjs';
import { BridgeRouter } from '../src/bridge/router.mjs';
import { OP, QQWebSocketGateway } from '../src/qq/ws-gateway.mjs';
import { detectImageExtension, downloadImageAttachment } from '../src/bridge/media.mjs';

test('media.mjs blocks SSRF URLs and validates PNG magic bytes', async () => {
  await assert.rejects(
    downloadImageAttachment({ url: 'http://169.254.169.254/latest/meta-data/' }),
    /Blocked unsafe/
  );
  await assert.rejects(
    downloadImageAttachment({ url: 'https://127.0.0.1/secret.png' }),
    /Blocked unsafe/
  );

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
  assert.equal(detectImageExtension(pngBytes), '.png');
  assert.equal(detectImageExtension(Buffer.from('not an image at all')), null);

  const downloaded = await downloadImageAttachment(
    { url: 'https://cdn.example.com/pic.png' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(pngBytes.length) }),
        arrayBuffer: async () => pngBytes,
      }),
    }
  );
  assert.ok(downloaded.filePath.endsWith('.png'));
  downloaded.cleanup();
});

test('BridgeRouter enforces allowlists, dedup, quick commands, and per-session routing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'musebridge-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = loadConfig({
    QQ_APP_ID: 'app-1',
    QQ_APP_SECRET: 'sec-1',
    QQ_ALLOWED_USER_OPENIDS: 'owner-1',
    MUSE_C2C_SESSION_ID: '11111111-1111-4111-8111-111111111111',
    ENABLE_GROUP_CHAT: 'true',
    QQ_ALLOWED_GROUP_OPENIDS: 'grp-1',
    MUSE_GROUP_SESSION_ID: '22222222-2222-4222-8222-222222222222',
    DATA_DIR: dir,
  });

  const sentReplies = [];
  const typingCalls = [];
  const museCalls = [];

  const qqApi = {
    async sendTypingIndicator(user, msgId, opts) {
      typingCalls.push({ user, msgId, ...opts });
    },
    async sendChunkedReply(payload) {
      sentReplies.push(payload);
      return { sent: 1, expired: false, results: [{ msgSeq: payload.startSeq, id: 'r-1' }] };
    },
  };

  const museClient = {
    async sendMessage(req) {
      museCalls.push(req);
      return { ok: true, status: 'completed', partial: false, reply: `Muse(${req.sessionId}): ok`, durationMs: 120 };
    },
  };

  const store = new JsonlStore(dir);
  const router = new BridgeRouter({
    config,
    qqApi,
    museClient,
    store,
    getGatewayStatus: () => ({ connected: true }),
  });

  // Unauthorized C2C user is rejected
  const unauth = await router.handleEvent('C2C_MESSAGE_CREATE', {
    id: 'm-unauth',
    content: 'hi',
    author: { user_openid: 'stranger' },
  });
  assert.equal(unauth.status, 'unauthorized');
  assert.equal(museCalls.length, 0);

  // Quick command /ping does not wake Muse
  const ping = await router.handleEvent('C2C_MESSAGE_CREATE', {
    id: 'm-ping',
    content: '/ping',
    author: { user_openid: 'owner-1' },
  });
  assert.equal(ping.status, 'quick_reply');
  assert.equal(museCalls.length, 0);
  assert.match(sentReplies[0].text, /pong/);

  // Normal C2C message triggers typing (seq=1) + Muse C2C session + reply (seq=2)
  const c2c = await router.handleEvent('C2C_MESSAGE_CREATE', {
    id: 'm-c2c-1',
    content: 'hello muse',
    author: { user_openid: 'owner-1' },
  });
  assert.equal(c2c.status, 'replied');
  assert.equal(typingCalls.length, 1);
  assert.equal(museCalls[0].sessionId, config.muse.c2cSessionId);
  assert.equal(sentReplies[1].startSeq, 2);

  // Duplicate msg_id is skipped
  const dup = await router.handleEvent('C2C_MESSAGE_CREATE', {
    id: 'm-c2c-1',
    content: 'hello muse',
    author: { user_openid: 'owner-1' },
  });
  assert.equal(dup.status, 'duplicate');
  assert.equal(museCalls.length, 1);

  // Allowed group message routes to isolated group side chat (no C2C typing)
  const grp = await router.handleEvent('GROUP_AT_MESSAGE_CREATE', {
    id: 'm-grp-1',
    content: 'hello from group',
    group_openid: 'grp-1',
    author: { member_openid: 'member-1' },
  });
  assert.equal(grp.status, 'replied');
  assert.equal(museCalls[1].sessionId, config.muse.groupSessionId);
  assert.equal(sentReplies[2].targetType, 'group');
  assert.equal(sentReplies[2].startSeq, 1);
});

test('QQWebSocketGateway performs Identify, persists session, and uses Resume on reconnect', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'musebridge-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sockets = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }

  const store = new JsonlStore(dir);
  const events = [];
  const gateway = new QQWebSocketGateway({
    qqApi: {
      getAccessToken: async () => 'tok-test',
      getGatewayUrl: async () => 'wss://fake.qq.example/ws',
    },
    store,
    WebSocketImpl: FakeWebSocket,
    onEvent: async (type, d) => events.push({ type, id: d.id }),
  });

  await gateway.start();
  const ws1 = sockets[0];
  ws1.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 60_000 } }) }));
  assert.equal(ws1.sent[0].op, OP.IDENTIFY);

  ws1.dispatchEvent(
    new MessageEvent('message', {
      data: JSON.stringify({ op: OP.DISPATCH, t: 'READY', s: 1, d: { session_id: 'sid-99' } }),
    })
  );
  ws1.dispatchEvent(
    new MessageEvent('message', {
      data: JSON.stringify({ op: OP.DISPATCH, t: 'C2C_MESSAGE_CREATE', s: 2, d: { id: 'ev-1' } }),
    })
  );
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(events.length, 1);
  assert.deepEqual(store.loadWsState(), { sessionId: 'sid-99', seq: 2 });
  gateway.stop();

  // New gateway instance reloads state and sends OP.RESUME
  const gateway2 = new QQWebSocketGateway({
    qqApi: {
      getAccessToken: async () => 'tok-test',
      getGatewayUrl: async () => 'wss://fake.qq.example/ws',
    },
    store: new JsonlStore(dir),
    WebSocketImpl: FakeWebSocket,
    onEvent: async () => {},
  });
  await gateway2.start();
  const ws2 = sockets[1];
  ws2.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: OP.HELLO, d: { heartbeat_interval: 60_000 } }) }));
  assert.equal(ws2.sent[0].op, OP.RESUME);
  assert.equal(ws2.sent[0].d.session_id, 'sid-99');
  assert.equal(ws2.sent[0].d.seq, 2);
  gateway2.stop();
});
