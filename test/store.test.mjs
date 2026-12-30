import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlStore } from '../src/storage/jsonl-store.mjs';

test('JsonlStore persists dedup ring, JSONL inbox, and WS resume state across restarts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'musebridge-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = new JsonlStore(dir, { maxSeen: 3 });
  assert.equal(first.markSeen('app:m1'), true);
  assert.equal(first.markSeen('app:m1'), false);
  assert.equal(first.markSeen('app:m2'), true);
  assert.equal(first.markSeen('app:m3'), true);
  assert.equal(first.markSeen('app:m4'), true);

  first.appendInbox({ msg_id: 'm1', chars: 5 });
  first.saveWsState({ sessionId: 'sess-abc', seq: 42 });

  const reloaded = new JsonlStore(dir, { maxSeen: 3 });
  assert.equal(reloaded.hasSeen('app:m1'), false); // evicted by bounded ring
  assert.equal(reloaded.hasSeen('app:m2'), true);
  assert.equal(reloaded.hasSeen('app:m4'), true);
  assert.deepEqual(reloaded.loadWsState(), { sessionId: 'sess-abc', seq: 42 });

  reloaded.clearWsState();
  assert.deepEqual(reloaded.loadWsState(), { sessionId: null, seq: null });

  const lines = readFileSync(join(dir, 'inbox.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).msg_id, 'm1');
});
