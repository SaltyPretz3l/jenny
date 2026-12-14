'use strict';

// Row 143 S3: a video stored as a group of files in the managed `video/` folder, sharing one
// stem, `<stamp>_<12 hex>`: stills `_s01.jpg` to `_s16.jpg` in time order and an optional
// `_sound.wav`. The first still names the group everywhere an attachment has one asset path
// (receipts, release, retention); main lists the rest from disk, and delete and prune act on
// the whole group. The asset store calls these with itself and its own helpers (`kit`).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { MAX_STILL_BYTES: MAX_VIDEO_STILL_BYTES, VIDEO_STILL_MAX_EDGE: MAX_VIDEO_STILL_EDGE } = require('./main/media-worker-page');

// Must equal sidecar/ai/engines/media_input.py MAX_VIDEO_STILLS.
const MAX_VIDEO_STILLS = 16;
const VIDEO_PRIMARY_PATTERN = /^(\d+_[0-9a-f]{12})_s01\.jpg$/;

const VIDEO_EXTENSION_TO_MIME = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.mkv', 'video/x-matroska'],
]);

// A JPEG's frame size from its SOF header, without decoding it; null when no frame header
// is found. Main never decodes a still: a header claiming a huge frame is refused by size first,
// and the sidecar decodes each still again before it is sent.
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
function jpegDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (SOF_MARKERS.has(marker)) {
      if (offset + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function isVideoStill(buffer) {
  const size = jpegDimensions(buffer);
  return Boolean(size && size.width > 0 && size.height > 0
    && size.width <= MAX_VIDEO_STILL_EDGE && size.height <= MAX_VIDEO_STILL_EDGE);
}

// The decoded parts of one video. The stills and the WAV come from the sandboxed
// media worker and are untrusted: each still must be a JPEG whose header frame size is within
// the edge cap, under the size cap; the soundtrack must sniff as WAV. A failure removes every file this call wrote.
function saveVideoDerivatives(store, input, kit) {
  const videoDir = store.ensureKindDir('video');
  const stills = Array.isArray(input.stills) ? input.stills.map((still) => kit.toBuffer(still, 'Video still')) : [];
  if (!stills.length || stills.length > MAX_VIDEO_STILLS) throw new Error('Video stills are missing or too many.');
  for (const still of stills) {
    if (!still.length || still.length > MAX_VIDEO_STILL_BYTES || kit.imageMimeTypeFromBytes(still) !== 'image/jpeg'
      || !isVideoStill(still)) throw new Error('Attachment is not a supported video still.');
  }
  const wav = input.wav == null ? null : kit.toBuffer(input.wav, 'Audio');
  if (wav && (!wav.length || wav.length > kit.MAX_AUDIO_SIZE_BYTES || kit.audioMimeTypeFromBytes(wav) !== 'audio/wav')) {
    throw new Error('Attachment is not a supported audio clip.');
  }
  const stem = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
  const written = [];
  try {
    stills.forEach((still, index) => {
      const stillPath = path.join(videoDir, `${stem}_s${String(index + 1).padStart(2, '0')}.jpg`);
      written.push(stillPath);
      fs.writeFileSync(stillPath, still, { flag: 'wx' });
    });
    if (wav) {
      const soundPath = path.join(videoDir, `${stem}_sound.wav`);
      written.push(soundPath);
      fs.writeFileSync(soundPath, wav, { flag: 'wx' });
    }
  } catch (error) {
    // The last path may be a file another writer owns ('wx' failed on it): only ours go.
    const ours = error?.code === 'EEXIST' ? written.slice(0, -1) : written;
    for (const filePath of ours) {
      try { fs.unlinkSync(filePath); } catch (_cleanupError) { /* already gone */ }
    }
    throw error;
  }
  const displayName = kit.sanitizeDisplayName(input.displayName, 'Video');
  return {
    id: kit.createAttachmentId('video'),
    kind: 'video',
    displayName,
    mimeType: VIDEO_EXTENSION_TO_MIME.get(path.extname(displayName).toLowerCase()) || 'video/mp4',
    sizeBytes: stills.reduce((sum, still) => sum + still.length, wav ? wav.length : 0),
    durationMs: kit.normalizeDurationMs(input.durationMs),
    width: Math.max(Math.trunc(Number(input.width) || 0), 0),
    height: Math.max(Math.trunc(Number(input.height) || 0), 0),
    stillCount: stills.length,
    hasSound: Boolean(wav),
    assetPath: written[0],
    sourceKind: 'file',
  };
}

// The real paths of a stored video's stills (in order) and soundtrack, from its first still.
// Main derives these from disk; the renderer never names them. Every member must be a plain
// file whose real path is inside the video folder; a link anywhere in the group breaks it.
function resolveVideoGroup(store, primaryPath, kit) {
  const primaryReal = store.resolveManagedAssetRealPath(primaryPath, { kind: 'video' });
  const match = primaryReal ? VIDEO_PRIMARY_PATTERN.exec(path.basename(primaryReal)) : null;
  if (!match) return null;
  let rootReal;
  try {
    rootReal = kit.realpathExisting(store.getKindDir('video'));
  } catch (_error) {
    return null;
  }
  const member = (name) => {
    const candidate = path.join(rootReal, name);
    let stats;
    try {
      stats = fs.lstatSync(candidate);
    } catch (_error) {
      return '';
    }
    if (!stats.isFile() || stats.isSymbolicLink()) return null;
    const real = kit.realpathExisting(candidate);
    return path.dirname(real) === rootReal ? real : null;
  };
  // Stills run without a gap: a missing middle still breaks the group rather than shrinking it.
  const stills = [];
  let ended = false;
  for (let index = 1; index <= MAX_VIDEO_STILLS; index += 1) {
    const still = member(`${match[1]}_s${String(index).padStart(2, '0')}.jpg`);
    if (still === null || (still && ended)) return null;
    if (!still) ended = true;
    else stills.push(still);
  }
  const soundPath = member(`${match[1]}_sound.wav`);
  if (soundPath === null || stills[0] !== primaryReal) return null;
  return { stills, soundPath };
}

// A video's first still stands for its whole group: every member path, by name only.
function expandVideoGroup(store, assetPath, kit) {
  const match = VIDEO_PRIMARY_PATTERN.exec(path.basename(assetPath));
  if (!match || !store.rootDir || !kit.sameSegment(path.dirname(assetPath), store.getKindDir('video'))) return [assetPath];
  const dir = path.dirname(assetPath);
  const names = Array.from({ length: MAX_VIDEO_STILLS }, (_, index) => `${match[1]}_s${String(index + 1).padStart(2, '0')}.jpg`);
  return [...names, `${match[1]}_sound.wav`].map((name) => path.join(dir, name));
}

module.exports = {
  MAX_VIDEO_STILLS,
  VIDEO_EXTENSION_TO_MIME,
  expandVideoGroup,
  isVideoStill,
  jpegDimensions,
  resolveVideoGroup,
  saveVideoDerivatives,
};
