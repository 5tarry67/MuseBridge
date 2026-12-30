const TOKEN_REFRESH_MARGIN_MS = 60_000;
const PASSIVE_WINDOW_MARGIN_MS = 10_000;

/**
 * Split reply text into bounded chunks without breaking surrogate pairs.
 * Prefers paragraph boundaries, then newlines, then sentence punctuation.
 */
export function splitTextIntoChunks(text, maxChars = 1200, maxChunks = 3) {
  const normalized = String(text ?? '').trim();
  if (!normalized) return [];
  const chars = [...normalized];
  if (chars.length <= maxChars) return [normalized];

  const chunks = [];
  let rest = normalized;

  while (rest.length > 0 && chunks.length < maxChunks) {
    const restChars = [...rest];
    if (restChars.length <= maxChars) {
      chunks.push(rest.trim());
      rest = '';
      break;
    }

    // If this is the final allowed chunk, reserve room for a truncation marker.
    if (chunks.length === maxChunks - 1) {
      const suffix = '…';
      const cut = restChars.slice(0, Math.max(1, maxChars - suffix.length)).join('').trimEnd();
      chunks.push(cut + suffix);
      rest = '';
      break;
    }

    const windowStr = restChars.slice(0, maxChars).join('');
    let splitAt = findPreferredBreak(windowStr, Math.floor(maxChars * 0.5));
    if (splitAt <= 0) splitAt = windowStr.length;

    chunks.push(rest.slice(0, splitAt).trimEnd());
    rest = rest.slice(splitAt).trimStart();
  }

  return chunks.filter(Boolean);
}

function findPreferredBreak(str, minIndex) {
  const candidates = [
    str.lastIndexOf('\n\n'),
    str.lastIndexOf('\n'),
    Math.max(
      str.lastIndexOf('。'),
      str.lastIndexOf('！'),
      str.lastIndexOf('？'),
      str.lastIndexOf('. '),
      str.lastIndexOf('! '),
      str.lastIndexOf('? ')
    ),
  ];
  for (const idx of candidates) {
    if (idx >= minIndex) return idx + 1;
  }
  return -1;
}

/**
 * Client for QQ Official Bot API v2 (OAuth2 AppAccessToken, Gateway, C2C & Group messages).
 */
export class QQApiClient {
  constructor(qqConfig, { fetchImpl = globalThis.fetch, now = Date.now, logger } = {}) {
    this.config = qqConfig;
    this.fetch = fetchImpl;
    this.now = now;
    this.logger = logger;
    this._token = null;
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;
  }

  async getAccessToken(forceRefresh = false) {
    if (!forceRefresh && this._token && this.now() < this._tokenExpiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return this._token;
    }
    if (this._tokenPromise) return this._tokenPromise;

    this._tokenPromise = (async () => {
      const res = await this.fetch(this.config.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: this.config.appId,
          clientSecret: this.config.appSecret,
        }),
      });
      if (!res.ok) {
        throw new Error(`QQ token request failed with HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!data?.access_token) {
        throw new Error('QQ token response missing access_token');
      }
      const expiresInSec = Number.parseInt(String(data.expires_in ?? '7200'), 10);
      this._token = data.access_token;
      this._tokenExpiresAt = this.now() + (Number.isFinite(expiresInSec) ? expiresInSec : 7200) * 1000;
      return this._token;
    })();

    try {
      return await this._tokenPromise;
    } finally {
      this._tokenPromise = null;
    }
  }

  async request(method, path, body, { retries = 1 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const token = await this.getAccessToken(attempt > 0);
      const res = await this.fetch(`${this.config.apiBaseUrl}${path}`, {
        method,
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      if (res.status === 401 && attempt < retries) {
        this._token = null;
        continue;
      }

      const raw = await res.text();
      let parsed = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = { raw };
      }

      if (res.ok) return parsed;

      lastError = Object.assign(
        new Error(`QQ API ${method} ${path} failed with HTTP ${res.status}`),
        { status: res.status, code: parsed?.code, body: parsed }
      );
      if (res.status >= 500 && attempt < retries) {
        continue;
      }
      throw lastError;
    }
    throw lastError;
  }

  async getGatewayUrl() {
    const data = await this.request('GET', '/gateway');
    if (!data?.url) throw new Error('QQ /gateway response missing url');
    return data.url;
  }

  /**
   * Send C2C typing indicator (msg_type = 6). Reserves msg_seq = 1 by default.
   */
  async sendTypingIndicator(userOpenId, msgId, { msgSeq = 1, inputSecond = this.config.typingSeconds } = {}) {
    return this.request('POST', `/v2/users/${encodeURIComponent(userOpenId)}/messages`, {
      msg_type: 6,
      input_notify: {
        input_type: 1,
        input_second: inputSecond,
      },
      msg_id: msgId,
      msg_seq: msgSeq,
    });
  }

  async sendC2CMessage(userOpenId, content, { msgId, msgSeq = 1 } = {}) {
    return this.request('POST', `/v2/users/${encodeURIComponent(userOpenId)}/messages`, {
      content,
      msg_type: 0,
      msg_id: msgId,
      msg_seq: msgSeq,
    });
  }

  async sendGroupMessage(groupOpenId, content, { msgId, msgSeq = 1 } = {}) {
    return this.request('POST', `/v2/groups/${encodeURIComponent(groupOpenId)}/messages`, {
      content,
      msg_type: 0,
      msg_id: msgId,
      msg_seq: msgSeq,
    });
  }

  /**
   * Split text and send within QQ passive reply budget (60 min window, max 4 replies total).
   * Deterministic msg_seq ensures network retries reuse the same seq rather than double-sending.
   */
  async sendChunkedReply({
    targetType,
    targetId,
    msgId,
    sourceMs,
    text,
    startSeq = 1,
  }) {
    const deadlineMs = sourceMs + this.config.passiveWindowMs - PASSIVE_WINDOW_MARGIN_MS;
    if (this.now() >= deadlineMs) {
      return { sent: 0, expired: true, results: [] };
    }

    const maxChunks = Math.max(1, this.config.maxPassiveReplies - (startSeq - 1));
    const chunks = splitTextIntoChunks(text, this.config.maxChunkChars, maxChunks);
    const results = [];

    for (let i = 0; i < chunks.length; i++) {
      if (this.now() >= deadlineMs) {
        return { sent: results.length, expired: true, results };
      }
      const msgSeq = startSeq + i;
      const response =
        targetType === 'group'
          ? await this.sendGroupMessage(targetId, chunks[i], { msgId, msgSeq })
          : await this.sendC2CMessage(targetId, chunks[i], { msgId, msgSeq });
      results.push({ msgSeq, id: response?.id ?? null });
    }

    return { sent: results.length, expired: false, results };
  }
}
