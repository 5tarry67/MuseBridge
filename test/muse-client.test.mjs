import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MuseClient } from '../src/muse/muse-client.mjs';

test('MuseClient passes safe argument array including -- and --image', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'musebridge-img-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const img = join(dir, 'sample.png');
  writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));

  let captured;
  const client = new MuseClient(
    { cliBin: 'musegadget', waitSeconds: 180 },
    {
      execFileImpl: async (bin, args) => {
        captured = { bin, args };
        return { stdout: '  Native reply from Muse  \n', stderr: '' };
      },
    }
  );

  const res = await client.sendMessage({
    sessionId: '11111111-1111-4111-8111-111111111111',
    text: '-flag-looking-prompt',
    imagePath: img,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reply, 'Native reply from Muse');
  assert.equal(captured.bin, 'musegadget');
  assert.deepEqual(captured.args, [
    'send-user-msg',
    '--session-id',
    '11111111-1111-4111-8111-111111111111',
    '--wait',
    '180',
    '--image',
    img,
    '--',
    '-flag-looking-prompt',
  ]);
});

test('MuseClient distinguishes exit code 3 (timeout/partial) from other errors', async () => {
  const client = new MuseClient(
    { cliBin: 'musegadget', waitSeconds: 60 },
    {
      execFileImpl: async () => {
        const err = new Error('timed out');
        err.code = 3;
        err.stdout = 'partial answer...';
        throw err;
      },
    }
  );

  const res = await client.sendMessage({
    sessionId: '11111111-1111-4111-8111-111111111111',
    text: 'hello',
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'timeout_or_partial');
  assert.equal(res.partial, true);
  assert.equal(res.reply, 'partial answer...');
});
