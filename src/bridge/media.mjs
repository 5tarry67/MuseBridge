import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAX_MUSE_IMAGE_BYTES = 2 * 1024 * 1024;

function isSafeHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return false;
  }
  return true;
}

/**
 * Sniff image format by magic bytes (JPEG, PNG, GIF, WebP) as required by Muse Gadget SDK.
 */
export function detectImageExtension(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }
  // GIF: GIF87a / GIF89a
  const header6 = buf.subarray(0, 6).toString('ascii');
  if (header6 === 'GIF87a' || header6 === 'GIF89a') return '.gif';
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
}

/**
 * Pick the first supported image attachment from a QQ Bot event payload.
 */
export function findFirstImageAttachment(attachments) {
  if (!Array.isArray(attachments)) return null;
  for (const item of attachments) {
    if (!item || typeof item.url !== 'string') continue;
    const contentType = String(item.content_type || '').toLowerCase();
    if (!contentType || contentType.startsWith('image/')) {
      return item;
    }
  }
  return null;
}

/**
 * Download an image attachment with hard size cap (2 MiB) and magic-byte validation.
 * Returns { filePath, bytes, cleanup } or throws if invalid/oversized.
 */
export async function downloadImageAttachment(
  attachment,
  { fetchImpl = globalThis.fetch, maxBytes = MAX_MUSE_IMAGE_BYTES, timeoutMs = 15_000 } = {}
) {
  const url = attachment?.url?.startsWith('//') ? `https:${attachment.url}` : attachment?.url;
  if (!url || !isSafeHttpsUrl(url)) {
    throw new Error('Blocked unsafe or non-HTTPS attachment URL');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new Error(`Attachment download failed with HTTP ${res.status}`);
  }

  const declaredLen = Number.parseInt(res.headers?.get?.('content-length') || '', 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new Error(`Image exceeds ${maxBytes} byte limit`);
  }

  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);
  if (buf.length === 0 || buf.length > maxBytes) {
    throw new Error(`Image size out of range (${buf.length} bytes)`);
  }

  const ext = detectImageExtension(buf);
  if (!ext) {
    throw new Error('Unsupported image format (expected JPEG, PNG, GIF, or WebP)');
  }

  const dir = mkdtempSync(join(tmpdir(), 'musebridge-img-'));
  const filePath = join(dir, `inbound${ext}`);
  writeFileSync(filePath, buf, { mode: 0o600 });

  return {
    filePath,
    bytes: buf.length,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }
    },
  };
}
