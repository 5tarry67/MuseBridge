import { downloadImageAttachment, findFirstImageAttachment } from './media.mjs';

function parseTimestampMs(rawTimestamp, fallbackNow) {
  if (!rawTimestamp) return fallbackNow;
  const parsed = Date.parse(rawTimestamp);
  return Number.isFinite(parsed) ? parsed : fallbackNow;
}

/**
 * Orchestrates inbound QQ events -> allowlist & dedup -> quick commands or
 * per-session serialized Muse Gadget SDK turns -> QQ replies.
 */
export class BridgeRouter {
  constructor({
    config,
    qqApi,
    museClient,
    store,
    logger,
    getGatewayStatus = () => ({ connected: false }),
    downloadImage = downloadImageAttachment,
    now = Date.now,
  }) {
    this.config = config;
    this.qqApi = qqApi;
    this.museClient = museClient;
    this.store = store;
    this.logger = logger;
    this.getGatewayStatus = getGatewayStatus;
    this.downloadImage = downloadImage;
    this.now = now;

    this.startedAt = now();
    this.sessionChains = new Map();
    this.stats = {
      received: 0,
      deduped: 0,
      rejected: 0,
      quickReplies: 0,
      museSuccess: 0,
      museTimeoutOrPartial: 0,
      museErrors: 0,
    };
  }

  /**
   * Handle a QQ WebSocket dispatch event. Returns a promise that resolves once
   * the event has been rejected, deduped, or processed in its session queue.
   */
  async handleEvent(eventType, data) {
    if (eventType !== 'C2C_MESSAGE_CREATE' && eventType !== 'GROUP_AT_MESSAGE_CREATE') {
      return { status: 'ignored_event' };
    }

    const msgId = data?.id;
    if (!msgId || typeof msgId !== 'string') {
      return { status: 'missing_msg_id' };
    }

    const isGroup = eventType === 'GROUP_AT_MESSAGE_CREATE';
    const userOpenId = data?.author?.user_openid || data?.author?.member_openid || '';
    const groupOpenId = isGroup ? data?.group_openid || '' : '';

    // 1. Strict fail-closed access control
    if (isGroup) {
      if (!this.config.qq.enableGroupChat) {
        this.stats.rejected++;
        this.logger?.debug('router.group_disabled');
        return { status: 'group_disabled' };
      }
      if (!this.config.qq.allowedGroupOpenIds.has(groupOpenId)) {
        this.stats.rejected++;
        this.logger?.warn('router.unauthorized_group');
        return { status: 'unauthorized' };
      }
      if (
        this.config.qq.allowedGroupMemberOpenIds.size > 0 &&
        !this.config.qq.allowedGroupMemberOpenIds.has(userOpenId)
      ) {
        this.stats.rejected++;
        this.logger?.warn('router.unauthorized_group_member');
        return { status: 'unauthorized' };
      }
    } else if (!this.config.qq.allowedUserOpenIds.has(userOpenId)) {
      this.stats.rejected++;
      this.logger?.warn('router.unauthorized_user');
      return { status: 'unauthorized' };
    }

    // 2. Persistent deduplication by AppID + Event Message ID
    const dedupKey = `${this.config.qq.appId}:${msgId}`;
    if (!this.store.markSeen(dedupKey)) {
      this.stats.deduped++;
      this.logger?.debug('router.duplicate_skipped', { eventType });
      return { status: 'duplicate' };
    }

    this.stats.received++;
    const sourceMs = parseTimestampMs(data?.timestamp, this.now());
    const content = String(data?.content ?? '').trim();
    const targetType = isGroup ? 'group' : 'c2c';
    const targetId = isGroup ? groupOpenId : userOpenId;
    const sessionId = isGroup ? this.config.muse.groupSessionId : this.config.muse.c2cSessionId;
    const imageAttachment = this.config.qq.enableImageInput
      ? findFirstImageAttachment(data?.attachments)
      : null;

    // 3. Persist metadata-only record in inbox.jsonl (no raw secrets or full private chat)
    this.store.appendInbox({
      event_type: eventType,
      msg_id: msgId,
      source_ms: sourceMs,
      chars: [...content].length,
      has_image: Boolean(imageAttachment),
    });

    // 4. Built-in gateway quick commands (never wake Muse)
    const quickReply = this._handleQuickCommand(content);
    if (quickReply !== null) {
      this.stats.quickReplies++;
      await this.qqApi.sendChunkedReply({
        targetType,
        targetId,
        msgId,
        sourceMs,
        text: quickReply,
        startSeq: 1,
      });
      return { status: 'quick_reply' };
    }

    if (!content && !imageAttachment) {
      return { status: 'empty_message' };
    }

    // 5. Serialize turns per Muse side chat to prevent cross-talk
    return this._enqueueForSession(sessionId, () =>
      this._processMuseTurn({
        targetType,
        targetId,
        msgId,
        sourceMs,
        sessionId,
        content,
        imageAttachment,
      })
    );
  }

  _enqueueForSession(sessionId, taskFn) {
    const prev = this.sessionChains.get(sessionId) || Promise.resolve();
    const next = prev.catch(() => {}).then(taskFn);
    this.sessionChains.set(sessionId, next);
    next.finally(() => {
      if (this.sessionChains.get(sessionId) === next) {
        this.sessionChains.delete(sessionId);
      }
    });
    return next;
  }

  _handleQuickCommand(content) {
    const cmd = content.toLowerCase();
    if (cmd === '/ping') {
      return 'pong (MuseBridge gateway is online)';
    }
    if (cmd === '/help') {
      return [
        'MuseBridge commands:',
        '/ping - check gateway reachability',
        '/status - show gateway uptime and counters',
        '/help - show this message',
        'Any other message is forwarded to your dedicated Muse side chat.',
      ].join('\n');
    }
    if (cmd === '/status') {
      const ws = this.getGatewayStatus();
      const uptimeSec = Math.floor((this.now() - this.startedAt) / 1000);
      return [
        `Gateway: ${ws.connected ? 'connected' : 'reconnecting'}`,
        `Uptime: ${uptimeSec}s`,
        `Received: ${this.stats.received} (deduped: ${this.stats.deduped})`,
        `Muse turns: ok=${this.stats.museSuccess}, timeout=${this.stats.museTimeoutOrPartial}, err=${this.stats.museErrors}`,
      ].join('\n');
    }
    return null;
  }

  async _processMuseTurn({
    targetType,
    targetId,
    msgId,
    sourceMs,
    sessionId,
    content,
    imageAttachment,
  }) {
    let startSeq = 1;

    // Best-effort typing indicator for C2C chat (reserves msg_seq = 1 when accepted).
    if (targetType === 'c2c' && this.config.qq.enableTypingIndicator) {
      try {
        await this.qqApi.sendTypingIndicator(targetId, msgId, {
          msgSeq: 1,
          inputSecond: this.config.qq.typingSeconds,
        });
        startSeq = 2;
      } catch (err) {
        this.logger?.warn('qq.typing_failed', { error: err.message });
      }
    }

    let downloaded = null;
    try {
      if (imageAttachment) {
        try {
          downloaded = await this.downloadImage(imageAttachment);
        } catch (err) {
          this.logger?.warn('media.download_failed', { error: err.message });
          if (!content) {
            await this.qqApi.sendChunkedReply({
              targetType,
              targetId,
              msgId,
              sourceMs,
              text: '图片下载失败或超出 2 MiB / 格式限制，请重新发送 JPEG、PNG、GIF 或 WebP 图片。',
              startSeq,
            });
            return { status: 'media_failed' };
          }
        }
      }

      const result = await this.museClient.sendMessage({
        sessionId,
        text: content,
        imagePath: downloaded?.filePath || null,
      });

      if (result.ok) {
        this.stats.museSuccess++;
        const sent = await this.qqApi.sendChunkedReply({
          targetType,
          targetId,
          msgId,
          sourceMs,
          text: result.reply,
          startSeq,
        });
        this.logger?.info('turn.completed', {
          targetType,
          durationMs: result.durationMs,
          replyChunks: sent.sent,
          expired: sent.expired,
        });
        return { status: 'replied', chunks: sent.sent, expired: sent.expired };
      }

      if (result.status === 'timeout_or_partial') {
        this.stats.museTimeoutOrPartial++;
        await this.qqApi.sendChunkedReply({
          targetType,
          targetId,
          msgId,
          sourceMs,
          text: 'Muse 仍在处理或响应超时，为避免重复执行未自动重试，请在 Muse App 侧聊确认结果。',
          startSeq,
        });
        return { status: 'muse_timeout' };
      }

      this.stats.museErrors++;
      await this.qqApi.sendChunkedReply({
        targetType,
        targetId,
        msgId,
        sourceMs,
        text: 'Muse 通道暂时不可用，请稍后重试或检查本机 musegadget 守护进程状态。',
        startSeq,
      });
      return { status: 'muse_error' };
    } finally {
      downloaded?.cleanup();
    }
  }
}
