import { execFile as defaultExecFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(defaultExecFile);
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9-]{1,64}$/;

/**
 * Wrapper around the official `musegadget send-user-msg` CLI.
 * Uses `execFile` with an argument array (never shell interpolation) and
 * distinguishes clean completion (exit 0) from timeout/partial (exit 3).
 */
export class MuseClient {
  constructor(museConfig, { execFileImpl = execFileAsync, logger } = {}) {
    this.config = museConfig;
    this.execFile = execFileImpl;
    this.logger = logger;
  }

  async sendMessage({ sessionId, text, imagePath = null, waitSeconds = this.config.waitSeconds }) {
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new Error('Invalid Muse side-chat sessionId');
    }

    const promptText = String(text ?? '').trim() || (imagePath ? '请看一下这张图片。' : '');
    if (!promptText) {
      throw new Error('Cannot send empty message to Muse');
    }

    const args = [
      'send-user-msg',
      '--session-id',
      sessionId,
      '--wait',
      String(waitSeconds),
    ];

    if (imagePath) {
      const stat = statSync(imagePath);
      if (stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
        throw new Error(`Image size must be between 1 and ${MAX_IMAGE_BYTES} bytes`);
      }
      args.push('--image', imagePath);
    }

    // Use `--` so user text starting with `-` is never interpreted as a CLI flag.
    args.push('--', promptText);

    const env = { ...process.env };
    if (this.config.socketPath) {
      env.MUSEGADGET_SOCKET = this.config.socketPath;
    }

    const startedAt = Date.now();
    try {
      const { stdout } = await this.execFile(this.config.cliBin, args, {
        env,
        timeout: (waitSeconds + 15) * 1000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      const reply = String(stdout ?? '').trim();
      const durationMs = Date.now() - startedAt;
      if (!reply) {
        return {
          ok: false,
          status: 'empty_reply',
          partial: false,
          reply: '',
          durationMs,
        };
      }
      return {
        ok: true,
        status: 'completed',
        partial: false,
        reply,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const exitCode = typeof err?.code === 'number' ? err.code : null;
      const partialReply = String(err?.stdout ?? '').trim();

      // Official SDK convention: exit code 3 means timeout or Muse was still answering.
      // Do NOT auto-retry blindly because Muse may have already accepted/executed the turn.
      if (exitCode === 3) {
        this.logger?.warn('muse.timeout_or_partial', {
          durationMs,
          partialChars: [...partialReply].length,
        });
        return {
          ok: false,
          status: 'timeout_or_partial',
          partial: true,
          reply: partialReply,
          durationMs,
        };
      }

      this.logger?.error('muse.cli_failed', {
        exitCode,
        killed: Boolean(err?.killed),
        durationMs,
      });
      return {
        ok: false,
        status: err?.killed ? 'process_timeout' : 'cli_error',
        partial: false,
        reply: '',
        durationMs,
        error: err?.message || 'musegadget execution failed',
      };
    }
  }
}
