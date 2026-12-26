'use strict';

// A picture's size, read from its header before anything decodes it (JB-361). Electron's nativeImage decodes in the main
// process: a small file can declare billions of pixels, which would freeze Jenny. Nothing here decodes.

const fs = require('node:fs');
const { imageInfo } = require('./boards/board-image-info');

// The largest picture a model turn takes (sidecar/ai/engines/vision_input.py MAX_VISION_PIXELS;
// tests/attachment-image-cap-parity.test.js).
const MAX_IMAGE_PIXELS = 40_000_000;
const BMP_HEADER_BYTES = 26;
const BMP_CORE_HEADER = 12; // the oldest BMP header, with 16-bit sizes

function bmpSize(bytes) {
  if (bytes.length < BMP_HEADER_BYTES || bytes.toString('latin1', 0, 2) !== 'BM') return null;
  const [width, height] = bytes.readUInt32LE(14) === BMP_CORE_HEADER
    ? [bytes.readUInt16LE(18), bytes.readUInt16LE(20)]
    : [bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22))]; // a negative height: rows run top down
  return width > 0 && height > 0 ? { width, height } : null;
}

/** { width, height } of a PNG, JPEG, WebP, GIF or BMP, or null when the header does not say. */
function imageHeaderSize(bytes) {
  const info = imageInfo(bytes);
  return info.ok ? { width: info.width, height: info.height } : bmpSize(bytes);
}

/** True when the header names a size that is safe to decode in the main process. */
function isSafeToDecode(bytes) {
  const size = imageHeaderSize(bytes);
  return Boolean(size) && size.width * size.height <= MAX_IMAGE_PIXELS;
}

/** `isSafeToDecode` for a file; false when it cannot be read. */
async function isFileSafeToDecode(filePath, fsImpl = fs) {
  try {
    return isSafeToDecode(await fsImpl.promises.readFile(filePath));
  } catch (_error) {
    return false;
  }
}

module.exports = { MAX_IMAGE_PIXELS, imageHeaderSize, isFileSafeToDecode, isSafeToDecode };
