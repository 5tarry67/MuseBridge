import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SESSION_ID_RE = /^[a-zA-Z0-9-]{1,64}$/;
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Parse a simple KEY=VALUE .env file without overriding already-set environment variables.
 */
export function loadDotEnv(filePath = resolve(process.cwd(), '.env'), env = process.env) {
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/.test(key) || Object.hasOwn(env, key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`Invalid boolean value: ${value}`);
}

function parseIntInRange(value, fallback, min, max, name) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number.parseInt(String(value).trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseCsvSet(value) {
  if (!value) return new Set();
  return new Set(
    String(value)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  );
}

/**
 * Load and validate runtime configuration with fail-closed security defaults.
 */
export function loadConfig(env = process.env) {
  const appId = (env.QQ_APP_ID || '').trim();
  const appSecret = (env.QQ_APP_SECRET || '').trim();
  if (!appId) throw new Error('QQ_APP_ID is required');
  if (!appSecret) throw new Error('QQ_APP_SECRET is required');

  const allowedUserOpenIds = parseCsvSet(env.QQ_ALLOWED_USER_OPENIDS);
  if (allowedUserOpenIds.size === 0) {
    throw new Error('QQ_ALLOWED_USER_OPENIDS must contain at least one authorized owner OpenID');
  }

  const c2cSessionId = (env.MUSE_C2C_SESSION_ID || '').trim();
  if (!SESSION_ID_RE.test(c2cSessionId)) {
    throw new Error('MUSE_C2C_SESSION_ID must be a valid 1-64 char side-chat identifier (UUID recommended)');
  }

  const enableGroupChat = parseBool(env.ENABLE_GROUP_CHAT, false);
  const allowedGroupOpenIds = parseCsvSet(env.QQ_ALLOWED_GROUP_OPENIDS);
  const allowedGroupMemberOpenIds = parseCsvSet(env.QQ_ALLOWED_GROUP_MEMBER_OPENIDS);
  const groupSessionId = (env.MUSE_GROUP_SESSION_ID || '').trim();

  if (enableGroupChat) {
    if (allowedGroupOpenIds.size === 0) {
      throw new Error('QQ_ALLOWED_GROUP_OPENIDS is required when ENABLE_GROUP_CHAT=true');
    }
    if (!SESSION_ID_RE.test(groupSessionId)) {
      throw new Error('MUSE_GROUP_SESSION_ID is required when ENABLE_GROUP_CHAT=true');
    }
    if (groupSessionId === c2cSessionId) {
      throw new Error('MUSE_GROUP_SESSION_ID must be different from MUSE_C2C_SESSION_ID to isolate group context');
    }
  }

  const sandbox = parseBool(env.QQ_SANDBOX, false);
  const logLevel = (env.LOG_LEVEL || 'info').trim().toLowerCase();
  if (!Object.hasOwn(LOG_LEVELS, logLevel)) {
    throw new Error(`LOG_LEVEL must be one of: ${Object.keys(LOG_LEVELS).join(', ')}`);
  }

  return Object.freeze({
    qq: Object.freeze({
      appId,
      appSecret,
      sandbox,
      apiBaseUrl: sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com',
      tokenUrl: 'https://bots.qq.com/app/getAppAccessToken',
      allowedUserOpenIds,
      enableGroupChat,
      allowedGroupOpenIds,
      allowedGroupMemberOpenIds,
      enableTypingIndicator: parseBool(env.ENABLE_TYPING_INDICATOR, true),
      typingSeconds: parseIntInRange(env.TYPING_SECONDS, 30, 1, 60, 'TYPING_SECONDS'),
      enableImageInput: parseBool(env.ENABLE_IMAGE_INPUT, true),
      maxChunkChars: parseIntInRange(env.QQ_MAX_CHUNK_CHARS, 1200, 100, 4000, 'QQ_MAX_CHUNK_CHARS'),
      maxPassiveReplies: parseIntInRange(env.QQ_MAX_PASSIVE_REPLIES, 4, 1, 4, 'QQ_MAX_PASSIVE_REPLIES'),
      passiveWindowMs: 60 * 60 * 1000,
    }),
    muse: Object.freeze({
      cliBin: (env.MUSE_CLI_BIN || 'musegadget').trim(),
      c2cSessionId,
      groupSessionId: enableGroupChat ? groupSessionId : '',
      waitSeconds: parseIntInRange(env.MUSE_WAIT_SECONDS, 180, 1, 600, 'MUSE_WAIT_SECONDS'),
      socketPath: (env.MUSEGADGET_SOCKET || '').trim() || undefined,
    }),
    storage: Object.freeze({
      dataDir: resolve(env.DATA_DIR || './data'),
    }),
    logLevel,
  });
}

/**
 * Structured JSON logger that only emits operational metadata.
 * Callers must never pass raw secrets or private message bodies.
 */
export function createLogger(level = 'info', sink = console) {
  const threshold = LOG_LEVELS[level] ?? LOG_LEVELS.info;
  const emit = (lvl, event, fields = {}) => {
    if ((LOG_LEVELS[lvl] ?? 20) < threshold) return;
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      level: lvl,
      event,
      ...fields,
    });
    if (lvl === 'error') sink.error(entry);
    else if (lvl === 'warn') sink.warn(entry);
    else sink.log(entry);
  };
  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
