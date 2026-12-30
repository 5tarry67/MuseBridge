// QQ Official Bot WebSocket gateway (OpCode 0/1/2/6/7/9/10/11) with persisted Resume.

export const INTENT_GROUP_AND_C2C = 1 << 25;

export const OP = Object.freeze({
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
});

export class QQWebSocketGateway {
  constructor({
    qqApi,
    store,
    onEvent,
    logger,
    intents = INTENT_GROUP_AND_C2C,
    WebSocketImpl = globalThis.WebSocket,
    minBackoffMs = 2000,
    maxBackoffMs = 60_000,
  }) {
    this.qqApi = qqApi;
    this.store = store;
    this.onEvent = onEvent;
    this.logger = logger;
    this.intents = intents;
    this.WebSocketImpl = WebSocketImpl;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;

    const saved = store.loadWsState();
    this.sessionId = saved.sessionId;
    this.lastSeq = saved.seq;
    this.connected = false;
    this.stopped = false;
    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.awaitingAck = false;
    this.backoffMs = minBackoffMs;
  }

  getStatus() {
    return {
      connected: this.connected,
      hasSession: Boolean(this.sessionId),
      lastSeq: this.lastSeq,
    };
  }

  async start() {
    this.stopped = false;
    await this._connect();
  }

  stop() {
    this.stopped = true;
    this._clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'shutdown');
      } catch {
        // Ignore close errors during shutdown.
      }
      this.ws = null;
    }
    this.connected = false;
  }

  async _connect() {
    if (this.stopped) return;
    this._clearTimers();

    let gatewayUrl;
    let token;
    try {
      token = await this.qqApi.getAccessToken();
      gatewayUrl = await this.qqApi.getGatewayUrl();
    } catch (err) {
      this.logger?.error('ws.bootstrap_failed', { error: err.message });
      this._scheduleReconnect();
      return;
    }

    this.logger?.info('ws.connecting', { resume: Boolean(this.sessionId && this.lastSeq !== null) });
    const ws = new this.WebSocketImpl(gatewayUrl);
    this.ws = ws;

    ws.addEventListener('message', (event) => {
      this._handleRawMessage(event.data, token).catch((err) => {
        this.logger?.error('ws.message_error', { error: err.message });
      });
    });

    ws.addEventListener('error', () => {
      this.logger?.warn('ws.socket_error');
    });

    ws.addEventListener('close', (event) => {
      this.connected = false;
      this._clearHeartbeat();
      this.logger?.warn('ws.closed', { code: event.code, reason: event.reason || '' });
      if (!this.stopped) {
        this._scheduleReconnect();
      }
    });
  }

  async _handleRawMessage(rawData, token) {
    const text = typeof rawData === 'string' ? rawData : Buffer.from(rawData).toString('utf8');
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      this.logger?.warn('ws.invalid_json');
      return;
    }

    if (Number.isSafeInteger(payload.s)) {
      this.lastSeq = payload.s;
      if (this.sessionId) {
        this.store.saveWsState({ sessionId: this.sessionId, seq: this.lastSeq });
      }
    }

    switch (payload.op) {
      case OP.HELLO: {
        const intervalMs = payload.d?.heartbeat_interval ?? 41_250;
        this._startHeartbeat(intervalMs);
        if (this.sessionId && Number.isSafeInteger(this.lastSeq)) {
          this._send({
            op: OP.RESUME,
            d: {
              token: `QQBot ${token}`,
              session_id: this.sessionId,
              seq: this.lastSeq,
            },
          });
        } else {
          this._send({
            op: OP.IDENTIFY,
            d: {
              token: `QQBot ${token}`,
              intents: this.intents,
              shard: [0, 1],
            },
          });
        }
        break;
      }

      case OP.HEARTBEAT_ACK: {
        this.awaitingAck = false;
        break;
      }

      case OP.RECONNECT: {
        this.logger?.info('ws.server_requested_reconnect');
        try {
          this.ws?.close(4000, 'reconnect');
        } catch {
          // Ignore close errors.
        }
        break;
      }

      case OP.INVALID_SESSION: {
        const resumable = Boolean(payload.d);
        this.logger?.warn('ws.invalid_session', { resumable });
        if (!resumable) {
          this.sessionId = null;
          this.lastSeq = null;
          this.store.clearWsState();
        }
        try {
          this.ws?.close(4009, 'invalid session');
        } catch {
          // Ignore close errors.
        }
        break;
      }

      case OP.DISPATCH: {
        const eventType = payload.t;
        if (eventType === 'READY') {
          this.sessionId = payload.d?.session_id || null;
          this.connected = true;
          this.backoffMs = this.minBackoffMs;
          this.store.saveWsState({ sessionId: this.sessionId, seq: this.lastSeq });
          this.logger?.info('ws.ready', { hasSession: Boolean(this.sessionId) });
          return;
        }
        if (eventType === 'RESUMED') {
          this.connected = true;
          this.backoffMs = this.minBackoffMs;
          this.logger?.info('ws.resumed', { seq: this.lastSeq });
          return;
        }
        await this.onEvent(eventType, payload.d, payload.s);
        break;
      }

      default:
        break;
    }
  }

  _startHeartbeat(intervalMs) {
    this._clearHeartbeat();
    this.awaitingAck = false;
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return;
      if (this.awaitingAck) {
        this.logger?.warn('ws.heartbeat_ack_timeout');
        try {
          this.ws.close(4008, 'heartbeat timeout');
        } catch {
          // Ignore close errors.
        }
        return;
      }
      this.awaitingAck = true;
      this._send({ op: OP.HEARTBEAT, d: this.lastSeq });
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const jitter = Math.floor(Math.random() * 500);
    const delay = Math.min(this.backoffMs, this.maxBackoffMs) + jitter;
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    this.logger?.info('ws.reconnect_scheduled', { delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  _clearHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  _clearTimers() {
    this._clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
