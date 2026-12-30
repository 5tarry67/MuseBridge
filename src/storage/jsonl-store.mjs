import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const DEFAULT_MAX_SEEN = 10_000;

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmpPath, filePath);
}

/**
 * Production-aligned local persistence backed by JSONL inbox + bounded dedup state
 * + WebSocket Resume cursor. Uses 0700/0600 permissions for local isolation.
 */
export class JsonlStore {
  constructor(dataDir, { maxSeen = DEFAULT_MAX_SEEN } = {}) {
    this.dataDir = dataDir;
    this.maxSeen = maxSeen;
    this.inboxPath = join(dataDir, 'inbox.jsonl');
    this.dedupPath = join(dataDir, 'seen-ids.json');
    this.wsStatePath = join(dataDir, 'ws-state.json');

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dataDir, 0o700);
    } catch {
      // Ignore chmod errors on filesystems that do not support POSIX modes.
    }

    this.seenOrder = [];
    this.seenSet = new Set();
    this._loadSeen();
  }

  _loadSeen() {
    if (!existsSync(this.dedupPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.dedupPath, 'utf8'));
      if (Array.isArray(parsed.ids)) {
        for (const id of parsed.ids.slice(-this.maxSeen)) {
          if (typeof id === 'string' && !this.seenSet.has(id)) {
            this.seenSet.add(id);
            this.seenOrder.push(id);
          }
        }
      }
    } catch {
      // Start fresh if the dedup file is unreadable rather than crashing on boot.
    }
  }

  hasSeen(key) {
    return this.seenSet.has(key);
  }

  /**
   * Mark an event key as seen and persist the bounded dedup ring.
   * Returns true if this key is new, false if it was already seen.
   */
  markSeen(key) {
    if (this.seenSet.has(key)) return false;
    this.seenSet.add(key);
    this.seenOrder.push(key);
    while (this.seenOrder.length > this.maxSeen) {
      const oldest = this.seenOrder.shift();
      this.seenSet.delete(oldest);
    }
    writeJsonAtomic(this.dedupPath, { ids: this.seenOrder });
    return true;
  }

  /**
   * Append an inbound/outbound metadata record to inbox.jsonl.
   * Callers should avoid writing secrets or raw credentials.
   */
  appendInbox(record) {
    const line = JSON.stringify({
      recorded_at: new Date().toISOString(),
      ...record,
    }) + '\n';
    appendFileSync(this.inboxPath, line, { encoding: 'utf8', mode: 0o600 });
  }

  loadWsState() {
    if (!existsSync(this.wsStatePath)) return { sessionId: null, seq: null };
    try {
      const parsed = JSON.parse(readFileSync(this.wsStatePath, 'utf8'));
      return {
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
        seq: Number.isSafeInteger(parsed.seq) ? parsed.seq : null,
      };
    } catch {
      return { sessionId: null, seq: null };
    }
  }

  saveWsState({ sessionId, seq }) {
    writeJsonAtomic(this.wsStatePath, {
      sessionId: sessionId || null,
      seq: Number.isSafeInteger(seq) ? seq : null,
      updatedAt: new Date().toISOString(),
    });
  }

  clearWsState() {
    this.saveWsState({ sessionId: null, seq: null });
  }
}
