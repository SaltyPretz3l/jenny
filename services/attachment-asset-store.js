const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isChildPath } = require('./backend/path-utils');
const videoGroup = require('./attachment-video-group');
const { MAX_IMAGE_PIXELS, imageHeaderSize } = require('./image-pixel-guard');

// Matches MAX_IMAGE_SIZE_BYTES in attachment-service.js (cannot import due to circular dependency).
// Sits at the MAX_FRAME_BYTES ceiling in services/backend/sidecar-client.js; a near-cap
// image plus chat.send JSON overhead can exceed transport. See
// docs/operations/resource-budgets.md § "Attachment caps" for the alignment.
const MAX_IMAGE_SIZE_BYTES = 10_000_000;
const MAX_AUDIO_SIZE_BYTES = 25_000_000;

const IMAGE_DIRECTORY = 'images';
const AUDIO_DIRECTORY = 'audio';
const VIDEO_DIRECTORY = 'video';
const KIND_DIRECTORIES = Object.freeze([IMAGE_DIRECTORY, AUDIO_DIRECTORY, VIDEO_DIRECTORY]);
const KIND_TO_DIRECTORY = Object.freeze({ image: IMAGE_DIRECTORY, audio: AUDIO_DIRECTORY, video: VIDEO_DIRECTORY });
const DEFAULT_ORPHAN_ASSET_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FAILED_CODES = 8;
const MAX_FAILED_CODE_LENGTH = 32;

const IMAGE_EXTENSION_TO_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
]);

const MIME_TO_IMAGE_EXTENSION = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
  ['image/bmp', '.bmp'],
]);

const AUDIO_EXTENSION_TO_MIME = new Map([
  ['.webm', 'audio/webm'],
  ['.wav', 'audio/wav'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.flac', 'audio/flac'],
]);

const MIME_TO_AUDIO_EXTENSION = new Map([
  ['audio/webm', '.webm'],
  ['audio/wav', '.wav'],
  ['audio/wave', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/mp4', '.m4a'],
  ['audio/x-m4a', '.m4a'],
  ['audio/ogg', '.ogg'],
  ['audio/opus', '.opus'],
  ['audio/flac', '.flac'],
]);

// The id createAttachmentId('image') mints; image_generate accepts it as an edit source.
const IMAGE_ATTACHMENT_ID = /^image_[a-zA-Z0-9_-]{1,200}$/;

function createAttachmentId(prefix = 'attachment') {
  if (typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function normalizeMimeType(value) {
  return String(value || '').trim().toLowerCase();
}

function sanitizeDisplayName(value, fallbackBaseName = 'Attachment') {
  const normalized = String(value || '').trim();
  if (!normalized) {
    return fallbackBaseName;
  }
  const cleaned = [...normalized]
    .map((character) => {
      const codePoint = character.codePointAt(0) || 0;
      if ('<>:"/\\|?*'.includes(character) || codePoint < 32) {
        return '_';
      }
      return character;
    })
    .join('')
    .trim();
  return cleaned || fallbackBaseName;
}

function inferMimeTypeFromPath(filePath) {
  const extension = path.extname(String(filePath || '')).toLowerCase();
  return IMAGE_EXTENSION_TO_MIME.get(extension) || AUDIO_EXTENSION_TO_MIME.get(extension) || '';
}

function imageMimeTypeFromBytes(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  const prefix = buffer.subarray(0, 6).toString('ascii');
  if (prefix === 'GIF87a' || prefix === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp';
  throw new Error('Attachment is not a supported image.');
}

// The size comes from the header and nothing is decoded in this process (JB-361). `anySize`: a restored chat keeps a
// picture larger than a new one may be.
function checkedImageSize(buffer, mimeType, { anySize }) {
  const size = imageHeaderSize(buffer);
  const cutPng = mimeType === 'image/png' && !buffer.includes('IEND');
  if (!size || cutPng) throw new Error('Attachment is not a supported image file.');
  if (!anySize && size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new Error(`Image is larger than ${MAX_IMAGE_PIXELS / 1_000_000} megapixels. Make it smaller, then attach it again.`);
  }
  return size;
}

// ISO base-media major brands that carry audio; AVIF/HEIF images share the
// `ftyp` box and must not pass as audio/mp4.
const MP4_AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'mp41', 'mp42', 'isom', 'iso2',
  'iso5', 'iso6', 'dash', 'qt  ', '3gp4', 'F4A ', 'F4B ']);

function audioMimeTypeFromBytes(buffer) {
  const prefix = buffer.subarray(0, 4).toString('latin1');
  if (prefix === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WAVE') return 'audio/wav';
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'audio/webm';
  if (prefix === 'OggS') return 'audio/ogg';
  if (buffer.subarray(0, 3).toString('latin1') === 'ID3'
    || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (buffer.subarray(4, 8).toString('latin1') === 'ftyp'
    && MP4_AUDIO_BRANDS.has(buffer.subarray(8, 12).toString('latin1'))) return 'audio/mp4';
  if (prefix === 'fLaC') return 'audio/flac';
  throw new Error('Attachment is not a supported audio clip.');
}

function readImportedBytes(filePath, maxBytes, label) {
  const readPath = realpathExisting(filePath);
  const before = fs.statSync(readPath);
  // Non-blocking: a named pipe put here after the check must not hold the main thread (JB-366).
  const descriptor = fs.openSync(readPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino
      || realpathExisting(filePath) !== readPath) throw new Error('Attachment changed while reading.');
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let used = 0;
    while (used < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, used, buffer.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = fs.statSync(filePath);
    if (after.dev !== opened.dev || after.ino !== opened.ino
      || realpathExisting(filePath) !== readPath) throw new Error('Attachment changed while reading.');
    if (used > maxBytes) throw new Error(`${label} buffer exceeds the ${maxBytes} byte limit.`);
    return buffer.subarray(0, used);
  } finally {
    fs.closeSync(descriptor);
  }
}

function inferImageExtension({ mimeType, displayName }) {
  const normalizedMimeType = normalizeMimeType(mimeType);
  const fromMime = MIME_TO_IMAGE_EXTENSION.get(normalizedMimeType);
  if (fromMime) {
    return fromMime;
  }
  const fromName = path.extname(String(displayName || '')).toLowerCase();
  if (IMAGE_EXTENSION_TO_MIME.has(fromName)) {
    return fromName;
  }
  return '.png';
}

function inferAudioExtension({ mimeType, displayName }) {
  const normalizedMimeType = normalizeMimeType(mimeType);
  const fromMime = MIME_TO_AUDIO_EXTENSION.get(normalizedMimeType);
  if (fromMime) {
    return fromMime;
  }
  const fromName = path.extname(String(displayName || '')).toLowerCase();
  if (AUDIO_EXTENSION_TO_MIME.has(fromName)) {
    return fromName;
  }
  return '.webm';
}

function toBuffer(bytes, label = 'Attachment') {
  if (Buffer.isBuffer(bytes)) {
    return bytes;
  }
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes);
  }
  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(bytes);
  }
  if (Array.isArray(bytes)) {
    return Buffer.from(bytes);
  }
  throw new Error(`${label} bytes must be a Buffer, Uint8Array, ArrayBuffer, or byte array.`);
}

function normalizeDurationMs(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return Math.max(Math.trunc(parsed), 0);
}

function isLexicalChild(root, filePath) {
  const rel = path.relative(root, filePath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sameSegment(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function buildReservedAssetPath(kindDir, extension) {
  return path.join(
    kindDir,
    `${Date.now()}_${crypto.randomBytes(6).toString('hex')}${extension}`
  );
}

function normalizeRootDir(rootDir) {
  const token = String(rootDir || '').trim();
  if (!token) {
    return '';
  }
  return path.resolve(token);
}

function realpathExisting(targetPath) {
  return fs.realpathSync.native
    ? fs.realpathSync.native(targetPath)
    : fs.realpathSync(targetPath);
}

function resolveRealPathForNewPath(targetPath) {
  let current = path.resolve(String(targetPath || ''));
  const trailing = [];
  while (current && current !== path.dirname(current)) {
    try {
      const real = realpathExisting(current);
      return trailing.reduceRight((rebuilt, segment) => path.join(rebuilt, segment), real);
    } catch (_error) {
      trailing.push(path.basename(current));
      current = path.dirname(current);
    }
  }
  return path.resolve(String(targetPath || ''));
}

// The store's own helpers the video-group module uses (it cannot require this module back).
const VIDEO_KIT = Object.freeze({
  MAX_AUDIO_SIZE_BYTES, audioMimeTypeFromBytes, createAttachmentId, imageMimeTypeFromBytes,
  normalizeDurationMs, realpathExisting, sameSegment, sanitizeDisplayName, toBuffer,
});

class AttachmentAssetStore {
  constructor({ rootDir }) {
    this.rootDir = normalizeRootDir(rootDir);
  }

  ensureRootDir() {
    if (!this.rootDir) {
      throw new Error('Attachment asset root directory is not configured.');
    }
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  ensureKindDir(kind) {
    this.ensureRootDir();
    const directoryName = KIND_TO_DIRECTORY[kind] || IMAGE_DIRECTORY;
    const kindDir = path.join(this.rootDir, directoryName);
    fs.mkdirSync(kindDir, { recursive: true });
    return kindDir;
  }

  // Conversations keep the absolute asset path of the profile they were written
  // in (row 216). A saved `<old root>\<root name>\<images|audio>\<file>` maps to
  // the same file under the current root; anything else comes back resolved and
  // unchanged. The realpath containment checks below still decide.
  normalizeAssetPath(rawPath) {
    const raw = String(rawPath || '');
    if (!raw) return '';
    const resolved = path.resolve(raw);
    // Lexical on purpose: no realpath per call (the startup sweep runs this for
    // every asset). The realpath containment checks still decide.
    if (!this.rootDir || isLexicalChild(this.rootDir, resolved)) return resolved;
    if (!path.isAbsolute(raw) || raw.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')) return resolved;
    const kindDir = path.dirname(resolved);
    const kindName = KIND_DIRECTORIES.find((name) => sameSegment(name, path.basename(kindDir)));
    if (!kindName || !sameSegment(path.basename(this.rootDir), path.basename(path.dirname(kindDir)))) return resolved;
    return path.join(this.rootDir, kindName, path.basename(resolved));
  }

  isManagedAssetPath(filePath) {
    return Boolean(this.rootDir) && Boolean(filePath) && isChildPath(this.rootDir, this.normalizeAssetPath(filePath));
  }

  getKindDir(kind) {
    if (!this.rootDir) {
      return '';
    }
    const directoryName = KIND_TO_DIRECTORY[kind] || '';
    return directoryName ? path.join(this.rootDir, directoryName) : this.rootDir;
  }

  resolveManagedAssetRealPath(filePath, options = {}) {
    const kindRoot = this.getKindDir(options.kind);
    if (!kindRoot || !filePath) {
      return '';
    }
    try {
      const rootRealPath = realpathExisting(kindRoot);
      const assetRealPath = realpathExisting(this.normalizeAssetPath(filePath));
      return isChildPath(rootRealPath, assetRealPath) ? assetRealPath : '';
    } catch (_error) {
      return '';
    }
  }

  resolveManagedAssetPathForWrite(filePath, options = {}) {
    const kindRoot = this.getKindDir(options.kind);
    const assetPath = path.resolve(String(filePath || ''));
    if (!kindRoot || !assetPath) {
      return '';
    }
    try {
      const rootRealPath = realpathExisting(kindRoot);
      const assetRealPath = resolveRealPathForNewPath(assetPath);
      return isChildPath(rootRealPath, assetRealPath) ? assetPath : '';
    } catch (_error) {
      return '';
    }
  }

  resolveSafePath(filePath) {
    return this.resolveManagedAssetRealPath(filePath);
  }

  saveImportedImage(filePath, options = {}) {
    const absolutePath = path.resolve(String(filePath || ''));
    const buffer = readImportedBytes(absolutePath, MAX_IMAGE_SIZE_BYTES, 'Image');
    const displayName = options.displayName || path.basename(absolutePath);
    const mimeType = options.mimeType || inferMimeTypeFromPath(absolutePath);
    return this.saveImageBuffer(buffer, {
      displayName,
      mimeType,
      sourceKind: options.sourceKind || 'file',
    });
  }

  saveImportedAudio(filePath, options = {}) {
    const absolutePath = path.resolve(String(filePath || ''));
    const buffer = readImportedBytes(absolutePath, MAX_AUDIO_SIZE_BYTES, 'Audio');
    const displayName = options.displayName || path.basename(absolutePath);
    const mimeType = options.mimeType || inferMimeTypeFromPath(absolutePath);
    return this.saveAudioBuffer(buffer, {
      displayName,
      mimeType,
      sourceKind: options.sourceKind || 'file',
      durationMs: options.durationMs,
      transcriptText: options.transcriptText,
      transcriptStatus: options.transcriptStatus,
      transcriptLanguage: options.transcriptLanguage,
    });
  }

  saveImageBuffer(bytes, options = {}) {
    return this.saveImageBufferSync(bytes, options);
  }

  saveImageBufferSync(bytes, options = {}) {
    const imageDir = this.ensureKindDir('image');
    const buffer = toBuffer(bytes, 'Image');
    if (!buffer.length) {
      throw new Error('Image bytes are empty.');
    }
    if (buffer.length > MAX_IMAGE_SIZE_BYTES) {
      throw new Error(
        `Image buffer exceeds the ${MAX_IMAGE_SIZE_BYTES} byte limit (received ${buffer.length} bytes).`
      );
    }
    const displayName = sanitizeDisplayName(options.displayName, 'Image');
    const mimeType = imageMimeTypeFromBytes(buffer);
    const extension = inferImageExtension({
      mimeType,
      displayName,
    });
    const assetPath = path.join(
      imageDir,
      `${Date.now()}_${crypto.randomBytes(6).toString('hex')}${extension}`
    );
    const dimensions = checkedImageSize(buffer, mimeType, { anySize: options.restoring === true });
    fs.writeFileSync(assetPath, buffer);
    return {
      id: createAttachmentId('image'),
      kind: 'image',
      displayName,
      mimeType,
      sizeBytes: buffer.length,
      width: dimensions.width,
      height: dimensions.height,
      assetPath,
      sourceKind: String(options.sourceKind || 'clipboard').trim() || 'clipboard',
    };
  }

  saveAudioBuffer(bytes, options = {}) {
    return this.saveAudioBufferSync(bytes, options);
  }

  saveAudioBufferSync(bytes, options = {}) {
    const audioDir = this.ensureKindDir('audio');
    const buffer = toBuffer(bytes, 'Audio');
    if (!buffer.length) {
      throw new Error('Audio bytes are empty.');
    }
    if (buffer.length > MAX_AUDIO_SIZE_BYTES) {
      throw new Error(
        `Audio buffer exceeds the ${MAX_AUDIO_SIZE_BYTES} byte limit (received ${buffer.length} bytes).`
      );
    }
    const mimeType = audioMimeTypeFromBytes(buffer);
    const displayName = sanitizeDisplayName(options.displayName, 'Voice Clip');
    const extension = inferAudioExtension({
      mimeType,
      displayName,
    });
    const assetPath = buildReservedAssetPath(audioDir, extension);
    fs.writeFileSync(assetPath, buffer);
    const transcriptText = String(options.transcriptText || '').trim();
    const transcriptStatus = String(options.transcriptStatus || '').trim().toLowerCase() || 'pending';
    const transcriptLanguage = String(options.transcriptLanguage || '').trim().toLowerCase();
    return {
      id: createAttachmentId('audio'),
      kind: 'audio',
      displayName,
      mimeType,
      sizeBytes: buffer.length,
      durationMs: normalizeDurationMs(options.durationMs),
      assetPath,
      sourceKind: String(options.sourceKind || 'microphone').trim() || 'microphone',
      transcriptText,
      transcriptStatus,
      transcriptLanguage,
    };
  }

  // Row 143 S3: a video's stored group (services/attachment-video-group.js).
  saveVideoDerivatives(input = {}) {
    return videoGroup.saveVideoDerivatives(this, input, VIDEO_KIT);
  }

  resolveVideoGroup(primaryPath) {
    return videoGroup.resolveVideoGroup(this, primaryPath, VIDEO_KIT);
  }

  _expandVideoGroup(assetPath) {
    return videoGroup.expandVideoGroup(this, assetPath, VIDEO_KIT);
  }

  deleteAssets(assetPaths) {
    const deletedPaths = [];
    const failedCodes = new Set();
    let failedCount = 0;
    const expanded = (Array.isArray(assetPaths) ? assetPaths : [])
      .flatMap((rawPath) => this._expandVideoGroup(this.normalizeAssetPath(rawPath)));
    for (const rawPath of expanded) {
      // Deletes the file under the current root that an old-root path names.
      const assetPath = this.normalizeAssetPath(rawPath);
      if (!assetPath || !this.isManagedAssetPath(assetPath)) {
        continue;
      }
      try {
        fs.unlinkSync(assetPath);
        deletedPaths.push(assetPath);
      } catch (error) {
        // An already-absent file is the goal state, not a failure.
        if (error?.code === 'ENOENT') continue;
        failedCount += 1;
        if (failedCodes.size < MAX_FAILED_CODES) {
          failedCodes.add(String(error?.code || 'UNKNOWN').slice(0, MAX_FAILED_CODE_LENGTH));
        }
      }
    }
    return {
      deletedCount: deletedPaths.length,
      deletedPaths,
      failedCount,
      failedCodes: [...failedCodes],
    };
  }

  pruneAssetPaths(candidateAssetPaths, referencedAssetPaths) {
    // Both lists are normalized: a reference saved under an older profile root
    // still protects its file (row 216). A reference outside the root protects
    // nothing and costs nothing; each candidate costs one realpath against the
    // root's realpath, read once per sweep.
    const referenced = new Set(
      (Array.isArray(referencedAssetPaths) ? referencedAssetPaths : [])
        .flatMap((value) => this._expandVideoGroup(this.normalizeAssetPath(value)))
    );
    let rootRealPath = '';
    try {
      rootRealPath = this.rootDir ? realpathExisting(this.rootDir) : '';
    } catch (_error) {
      return this.deleteAssets([]);
    }
    const removable = (Array.isArray(candidateAssetPaths) ? candidateAssetPaths : [])
      .map((value) => this.normalizeAssetPath(value))
      .filter((value) => value && !referenced.has(value)
        && isLexicalChild(rootRealPath, resolveRealPathForNewPath(value)));
    return this.deleteAssets(removable);
  }

  listManagedAssetPaths(options = {}) {
    if (!this.rootDir) {
      return [];
    }
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const minAgeMs = Math.max(Number(options.minAgeMs ?? DEFAULT_ORPHAN_ASSET_MIN_AGE_MS), 0);
    const assetPaths = [];
    for (const kindDirName of KIND_DIRECTORIES) {
      const kindDir = path.join(this.rootDir, kindDirName);
      let entries;
      try {
        entries = fs.readdirSync(kindDir, { withFileTypes: true });
      } catch (_error) {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const assetPath = path.join(kindDir, entry.name);
        let stats;
        try {
          stats = fs.statSync(assetPath);
        } catch (_error) {
          continue;
        }
        if (minAgeMs > 0 && nowMs - stats.mtimeMs < minAgeMs) {
          continue;
        }
        assetPaths.push(assetPath);
      }
    }
    return assetPaths;
  }

  pruneUnreferencedAssets(referencedAssetPaths, options = {}) {
    const candidates = this.listManagedAssetPaths(options);
    return this.pruneAssetPaths(candidates, referencedAssetPaths);
  }
}

module.exports = {
  AttachmentAssetStore,
  AUDIO_EXTENSION_TO_MIME,
  DEFAULT_ORPHAN_ASSET_MIN_AGE_MS,
  IMAGE_ATTACHMENT_ID,
  IMAGE_EXTENSION_TO_MIME,
  MAX_AUDIO_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
  MIME_TO_AUDIO_EXTENSION,
  MIME_TO_IMAGE_EXTENSION,
  VIDEO_EXTENSION_TO_MIME: videoGroup.VIDEO_EXTENSION_TO_MIME,
  createAttachmentId,
  imageMimeTypeFromBytes,
  inferMimeTypeFromPath,
  normalizeRootDir,
};
