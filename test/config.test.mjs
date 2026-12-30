import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadDotEnv } from '../src/config.mjs';

const baseEnv = {
  QQ_APP_ID: 'app-123',
  QQ_APP_SECRET: 'secret-xyz',
  QQ_ALLOWED_USER_OPENIDS: 'owner-openid-1',
  MUSE_C2C_SESSION_ID: '11111111-1111-4111-8111-111111111111',
};

test('loadConfig enforces fail-closed defaults', () => {
  const cfg = loadConfig(baseEnv);
  assert.equal(cfg.qq.enableGroupChat, false);
  assert.equal(cfg.qq.enableTypingIndicator, true);
  assert.equal(cfg.qq.enableImageInput, true);
  assert.equal(cfg.muse.waitSeconds, 180);
  assert.ok(cfg.qq.allowedUserOpenIds.has('owner-openid-1'));
});

test('loadConfig rejects missing credentials or allowlist', () => {
  assert.throws(() => loadConfig({ ...baseEnv, QQ_APP_ID: '' }), /QQ_APP_ID/);
  assert.throws(() => loadConfig({ ...baseEnv, QQ_APP_SECRET: '' }), /QQ_APP_SECRET/);
  assert.throws(() => loadConfig({ ...baseEnv, QQ_ALLOWED_USER_OPENIDS: '' }), /QQ_ALLOWED_USER_OPENIDS/);
  assert.throws(() => loadConfig({ ...baseEnv, MUSE_C2C_SESSION_ID: 'bad session!' }), /MUSE_C2C_SESSION_ID/);
});

test('loadConfig enforces isolated side chat when group chat is opted in', () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, ENABLE_GROUP_CHAT: 'true' }),
    /QQ_ALLOWED_GROUP_OPENIDS/
  );
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv,
        ENABLE_GROUP_CHAT: 'true',
        QQ_ALLOWED_GROUP_OPENIDS: 'group-1',
        MUSE_GROUP_SESSION_ID: baseEnv.MUSE_C2C_SESSION_ID,
      }),
    /must be different/
  );
  const cfg = loadConfig({
    ...baseEnv,
    ENABLE_GROUP_CHAT: 'true',
    QQ_ALLOWED_GROUP_OPENIDS: 'group-1',
    MUSE_GROUP_SESSION_ID: '22222222-2222-4222-8222-222222222222',
  });
  assert.equal(cfg.qq.enableGroupChat, true);
  assert.ok(cfg.qq.allowedGroupOpenIds.has('group-1'));
  assert.equal(cfg.muse.groupSessionId, '22222222-2222-4222-8222-222222222222');
});

test('loadDotEnv loads keys without overriding existing env values', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'musebridge-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, '.env');
  writeFileSync(envFile, '# comment\nFOO="bar"\nEXISTING=from_file\n');
  const targetEnv = { EXISTING: 'from_process' };
  loadDotEnv(envFile, targetEnv);
  assert.equal(targetEnv.FOO, 'bar');
  assert.equal(targetEnv.EXISTING, 'from_process');
});
