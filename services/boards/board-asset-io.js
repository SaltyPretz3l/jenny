'use strict';

// Pure picture byte validation and hashing shared by Desktop
// (`services/boards/board-assets.js`) and the Team host
// (`server/team/boards/board-host-assets.js`).

const crypto = require('node:crypto');
const { imageInfo } = require('./board-image-info');

function asUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function assetFileName(hash, ext) {
  return `${hash}.${ext}`;
}

/**
 * Validates raw picture bytes (size, optional expected SHA-256, content-sniffed
 * format/dimensions, and optional total pixel cap).
 */
function validateImageBytes(value, { maxBytes, maxPixels = null, expectedHash = null } = {}) {
  const bytes = asUint8Array(value);
  if (!bytes) return { ok: false, reason: 'invalid' };
  if (Number.isSafeInteger(maxBytes) && bytes.byteLength > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  let hash = null;
  if (expectedHash !== null) {
    hash = sha256Hex(bytes);
    if (hash !== expectedHash) {
      return { ok: false, reason: 'mismatch' };
    }
  }
  const info = imageInfo(bytes);
  if (!info.ok) return { ok: false, reason: info.reason };
  if (Number.isSafeInteger(maxPixels) && info.width * info.height > maxPixels) {
    return { ok: false, reason: 'dimensions' };
  }
  if (hash === null) hash = sha256Hex(bytes);
  return { ok: true, bytes, hash, info };
}

module.exports = {
  asUint8Array,
  assetFileName,
  sha256Hex,
  validateImageBytes,
};
