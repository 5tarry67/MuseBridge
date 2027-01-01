import { accessSync, constants, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultConfig = fileURLToPath(new URL('../.env', import.meta.url));
const id = /^[A-Za-z0-9_-]{1,160}$/;

export function settings(env) {
  for (const key of ['QQ_APP_ID','QQ_APP_SECRET','QQ_ALLOWED_USER_OPENIDS']) {
    if (!env[key]?.trim()) throw Error('Missing ' + key);
  }
  const owner = env.QQ_ALLOWED_USER_OPENIDS;
  if (!id.test(owner)) throw Error('Set exactly one owner OpenID');
  const groups = env.QQ_ALLOWED_GROUP_OPENIDS?.trim()
    ? env.QQ_ALLOWED_GROUP_OPENIDS.split(',').map(item => item.trim()) : [];
  if (!groups.every(g => id.test(g))) throw Error('Invalid group allowlist');
  if (!['true','false',undefined].includes(env.ENABLE_PC_BRIDGE))
    throw Error('ENABLE_PC_BRIDGE must be true or false');
  const base = resolve(env.GATEWAY_DATA_DIR || './data/gateway');
  return {
    owner, groups: new Set(groups), cli: env.MUSE_CLI_BIN || 'musegadget',
    python: env.MUSE_PYTHON || '', pc: env.ENABLE_PC_BRIDGE === 'true',
    stateDir: join(base,'state'), archive: join(base,'owner-files'), stickers: join(base,'stickers'),
    qq: { QQ_APP_ID: env.QQ_APP_ID, QQ_APP_SECRET: env.QQ_APP_SECRET }
  };
}

export function readFileSettings(path = process.env.MUSEBRIDGE_CONFIG || defaultConfig) {
  let file;
  try { file = lstatSync(path); } catch { throw Error('Missing gateway/.env or MUSEBRIDGE_CONFIG'); }
  if (!file.isFile() || (process.platform !== 'win32' && (file.mode & 0o077)))
    throw Error('Use a regular config file with mode 600');
  let env;
  try { env = parseEnv(readFileSync(path,'utf8')); } catch { throw Error('Cannot load gateway config'); }
  return env;
}

export function readSettings(path) {
  return settings(readFileSettings(path));
}

export function prepare(settings) {
  for (const dir of [settings.stateDir, settings.archive, settings.stickers]) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    if (!lstatSync(dir).isDirectory()) throw Error('Invalid gateway data directory');
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
  }
}
