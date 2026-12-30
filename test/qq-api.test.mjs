import test from 'node:test';
import assert from 'node:assert/strict';
import { QQApiClient, splitTextIntoChunks } from '../src/qq/qq-api.mjs';

test('splitTextIntoChunks respects boundaries, unicode codepoints, and maxChunks', () => {
  const text = '第一段内容。'.repeat(30) + '\n\n' + '第二段内容！'.repeat(30);
  const chunks = splitTextIntoChunks(text, 200, 3);
  assert.ok(chunks.length >= 2 && chunks.length <= 3);
  for (const c of chunks) {
    assert.ok([...c].length <= 200);
  }

  // Truncation marker when exceeding budget
  const huge = '😀'.repeat(500);
  const bounded = splitTextIntoChunks(huge, 100, 2);
  assert.equal(bounded.length, 2);
  assert.ok(bounded[1].endsWith('…'));
  assert.ok([...bounded[1]].length <= 100);
});

test('QQApiClient caches token, sends typing & chunked replies with deterministic seq', async () => {
  const calls = [];
  let tokenCount = 0;
  let nowMs = 1_000_000;

  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes('getAppAccessToken')) {
      tokenCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: `tok-${tokenCount}`, expires_in: '7200' }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: `remote-${calls.length}` }),
    };
  };

  const api = new QQApiClient(
    {
      appId: 'app-1',
      appSecret: 'sec-1',
      apiBaseUrl: 'https://api.sgroup.qq.com',
      tokenUrl: 'https://bots.qq.com/app/getAppAccessToken',
      typingSeconds: 30,
      maxChunkChars: 10,
      maxPassiveReplies: 4,
      passiveWindowMs: 3_600_000,
    },
    { fetchImpl, now: () => nowMs }
  );

  await api.sendTypingIndicator('user-1', 'msg-1', { msgSeq: 1 });
  const res = await api.sendChunkedReply({
    targetType: 'c2c',
    targetId: 'user-1',
    msgId: 'msg-1',
    sourceMs: nowMs,
    text: '1234567890abcdefghij',
    startSeq: 2,
  });

  assert.equal(tokenCount, 1);
  assert.equal(res.expired, false);
  assert.equal(res.sent, 2);
  assert.deepEqual(
    res.results.map((r) => r.msgSeq),
    [2, 3]
  );

  // Expired passive window should refuse to send
  nowMs += 3_600_000;
  const expired = await api.sendChunkedReply({
    targetType: 'c2c',
    targetId: 'user-1',
    msgId: 'msg-1',
    sourceMs: 1_000_000,
    text: 'too late',
    startSeq: 2,
  });
  assert.equal(expired.expired, true);
  assert.equal(expired.sent, 0);
});
