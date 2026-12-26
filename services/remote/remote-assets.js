'use strict';

// Uploads from a paired device for Remote Control (row 229). They wait in
// memory, bound to the device that sent them and the chat they were sent for,
// until one send or steer takes them; this module writes nothing to disk
// itself. Images (and the one audio shape the model path accepts) are handed
// to the desktop's own attachment store and import receipts at send time, so
// the turn is authorized for that chat exactly as a desktop paste would be.
//
// The type is decided by the bytes, never by the client's MIME or file name:
// a phone is untrusted, and an SVG or HTML page dressed as a photo is refused.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError, isRemoteError } = require('./remote-errors');
const { MAX_IMAGE_SIZE_BYTES, MAX_AUDIO_SIZE_BYTES } = require('../attachment-asset-store');
const { MAX_SEND_AUDIO_BYTES, MAX_SEND_AUDIO_CLIPS } = require('../backend/managed-sidecar-attachments');
const { MEDIA_SAMPLE_RATE, MIN_AUDIO_MS, MAX_AUDIO_SECONDS } = require('../main/media-worker-page');
const { ensureSessionAttachmentAuthority } = require('../projects/session-attachment-authority');

// `raw` is any file on its way into a project (remote-files-edit-adapter.js) or into a team's channel
// (remote-team-files.js); a message to Jenny never takes one.
const KINDS = new Set(['image', 'audio', 'file', 'raw']);
const PROJECT_FILE_SCOPE = 'project_file';
const TEAM_FILE_SCOPE = 'team_file';
// The team's own limit for a file in a post.
const TEAM_FILE_MAX_BYTES = 4 * 1024 * 1024;
const CAPS = Object.freeze({
  image: Math.min(REMOTE_LIMITS.UPLOAD_IMAGE_MAX_BYTES, MAX_IMAGE_SIZE_BYTES),
  audio: Math.min(REMOTE_LIMITS.UPLOAD_AUDIO_MAX_BYTES, MAX_AUDIO_SIZE_BYTES),
  file: REMOTE_LIMITS.UPLOAD_FILE_MAX_BYTES,
  raw: REMOTE_LIMITS.FILE_CARRY_MAX_BYTES,
});
const FILE_EXTENSIONS = new Set(['.txt', '.md', '.json', '.csv', '.log', '.yaml', '.yml', '.xml', '.html', '.css',
  '.js', '.ts', '.py', '.rs', '.go', '.java', '.c', '.h', '.cpp', '.sh', '.ps1', '.toml', '.ini', '.sql']);
const INLINE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const UPLOADS_IN_FLIGHT_PER_DEVICE = 2;
// ISO base-media brands that carry audio; AVIF/HEIF images share the ftyp box and stay out.
const MP4_AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'mp41', 'mp42', 'isom', 'iso2', 'iso5', 'iso6', 'dash',
  'qt  ', '3gp4', 'F4A ', 'F4B ']);
const FILE_TEXT_MAX = 12_000;
const FILES_TEXT_MAX = 40_000;
const NAME_EXTENSION_MAX = 12;
const DEFAULT_NAME = 'upload';

// How large one upload may be, or undefined for a kind there is not.
function capOf({ kind, scope }) {
  if (kind === 'raw' && scope === TEAM_FILE_SCOPE) return TEAM_FILE_MAX_BYTES;
  return KINDS.has(kind) ? CAPS[kind] : undefined;
}

function ascii(bytes, start, end) {
  return bytes.subarray(start, end).toString('latin1');
}

function imageMime(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const gif = ascii(bytes, 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function audioMime(bytes) {
  const head = ascii(bytes, 0, 4);
  if (head === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') return 'audio/wav';
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'audio/webm';
  if (head === 'OggS') return 'audio/ogg';
  if (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && bytes.length > 1 && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (ascii(bytes, 4, 8) === 'ftyp' && MP4_AUDIO_BRANDS.has(ascii(bytes, 8, 12))) return 'audio/mp4';
  return null;
}

function decodeText(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// The model path takes exactly one audio shape: a 16 kHz mono PCM16 WAV, as the
// desktop media worker writes it. Anything else needs that worker's decoder.
function sendableWavDurationMs(bytes) {
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WAVE' || bytes.length > MAX_SEND_AUDIO_BYTES) return null;
  let format = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > bytes.length) return null;
    if (id === 'fmt ' && size >= 16) {
      format = { tag: bytes.readUInt16LE(body), channels: bytes.readUInt16LE(body + 2),
        rate: bytes.readUInt32LE(body + 4), bits: bytes.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!format || format.tag !== 1 || format.channels !== 1 || format.rate !== MEDIA_SAMPLE_RATE || format.bits !== 16) return null;
      const ms = Math.floor((size / (MEDIA_SAMPLE_RATE * 2)) * 1000);
      return ms >= MIN_AUDIO_MS && ms <= MAX_AUDIO_SECONDS * 1000 ? ms : null;
    }
    offset = body + size + (size % 2);
  }
  return null;
}

// A bounded base name: no folders, no control or format characters, and the
// extension kept when a long name is cut.
function cleanName(value) {
  const raw = String(value == null ? '' : value);
  const base = raw.split(/[\\/]/).pop().replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
  if (!base || /^\.+$/.test(base)) return DEFAULT_NAME;
  const max = REMOTE_LIMITS.UPLOAD_NAME_MAX;
  const chars = Array.from(base);
  if (chars.length <= max) return base;
  const extension = path.extname(base);
  const keep = extension && Array.from(extension).length <= NAME_EXTENSION_MAX ? Array.from(extension) : [];
  return chars.slice(0, max - keep.length).join('') + keep.join('');
}

function fence(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) || []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

function cutChars(text, max) {
  const chars = Array.from(text);
  return chars.length <= max ? { text, cut: false } : { text: chars.slice(0, max).join(''), cut: true };
}

function createRemoteAssets({
  backendService,
  now = Date.now,
  randomBytes = crypto.randomBytes,
  isVisibleSession = () => false,
  // Whether this phone may still be handed a file of this PC: every staged file comes from a command that needs Full control.
  mayReadStaged = (actor) => actor?.secure_context === true,
  isFilesEnabled = () => true,
  // The desktop's import-receipt owner for a chat; injectable so tests need no real store on disk.
  getAttachmentAuthority = ensureSessionAttachmentAuthority,
  // Waiting uploads of all devices together; injectable so a test needs no 64 MiB.
  maxPendingBytes = REMOTE_LIMITS.UPLOAD_PENDING_MAX_BYTES,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!backendService) throw new TypeError('remote assets need the backend service');
  const assets = new Map();
  // JB-012: bodies still being read: the bytes they hold in all, and how many each device has open.
  let reservedTotal = 0;
  let disposals = 0; // a release from before a dispose gives nothing back
  const inFlight = new Map();
  let sweepTimer = null;

  function clearSweepTimer() {
    if (sweepTimer !== null) {
      clearTimer(sweepTimer);
      sweepTimer = null;
    }
  }

  function scheduleSweep() {
    clearSweepTimer();
    if (assets.size === 0) return;
    let earliest = Infinity;
    for (const entry of assets.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    const delay = Math.max(1, earliest - now());
    sweepTimer = setTimer(() => {
      sweepTimer = null;
      sweep();
      scheduleSweep();
    }, delay);
    sweepTimer?.unref?.();
  }

  function sweep() {
    const at = now();
    for (const [id, entry] of assets) {
      if (entry.expiresAt <= at) assets.delete(id);
    }
    if (assets.size === 0) clearSweepTimer();
  }

  function countFor(deviceId) {
    let count = 0;
    for (const entry of assets.values()) if (entry.deviceId === deviceId) count += 1;
    return count;
  }

  function pendingBytes() {
    let total = 0;
    for (const entry of assets.values()) total += entry.bytes.length;
    return total;
  }

  // Duration of a clip the model path can take, or null: nothing is sendable while media attachments are off.
  function sendableAudioMs(bytes) {
    return backendService.featureFlags?.media_attachments === true ? sendableWavDurationMs(bytes) : null;
  }

  function sniff(kind, name, bytes) {
    if (kind === 'raw') return { mime: 'application/octet-stream' };
    if (kind === 'image') {
      const mime = imageMime(bytes);
      return mime ? { mime } : null;
    }
    if (kind === 'audio') {
      const mime = audioMime(bytes);
      return mime ? { mime } : null;
    }
    if (!FILE_EXTENSIONS.has(path.extname(name).toLowerCase())) return null;
    const text = decodeText(bytes);
    return text === null ? null : { mime: 'text/plain; charset=utf-8', text };
  }

  // Everything the request headers settle, so the server can refuse before it
  // reads a body byte (R5.2). `size` is the declared body length when known.
  function precheck(actor, meta, { size } = {}) {
    sweep();
    const deviceId = actor?.device_id;
    if (typeof deviceId !== 'string' || !deviceId) throw remoteError('unauthorized');
    const { kind, scope, targetId } = meta && typeof meta === 'object' ? meta : {};
    if (!KINDS.has(kind)) throw remoteError('invalid_request', 'bad_params');
    if (kind === 'raw') {
      if ((scope !== PROJECT_FILE_SCOPE && scope !== TEAM_FILE_SCOPE) || targetId) throw remoteError('invalid_request', 'bad_params');
    } else if (scope !== 'personal') throw remoteError('team_unavailable');
    else if (typeof targetId !== 'string' || !targetId || isVisibleSession(targetId) !== true) throw remoteError('not_found');
    if (countFor(deviceId) >= REMOTE_LIMITS.ASSETS_PER_DEVICE) throw remoteError('rate_limited', 'too_many_uploads');
    if (Number.isFinite(size) && (size > capOf({ kind, scope }) || pendingBytes() + size > maxPendingBytes)) {
      throw remoteError('payload_too_large');
    }
  }

  // Holds a body's declared length (or the whole cap of such an upload when none is declared)
  // against the waiting-uploads cap while it is read, two bodies per device at
  // most. Returns the release, which gives the bytes back once.
  function reserve(deviceId, meta, declaredBytes) {
    if (typeof deviceId !== 'string' || !deviceId) throw remoteError('unauthorized');
    const cap = capOf(meta);
    if (cap === undefined) throw remoteError('invalid_request', 'bad_params');
    const bytes = Number.isSafeInteger(declaredBytes) && declaredBytes >= 0 ? declaredBytes : cap;
    const open = inFlight.get(deviceId) || 0;
    if (open >= UPLOADS_IN_FLIGHT_PER_DEVICE) throw remoteError('rate_limited', 'too_many_uploads');
    if (pendingBytes() + reservedTotal + bytes > maxPendingBytes) throw remoteError('payload_too_large');
    inFlight.set(deviceId, open + 1);
    reservedTotal += bytes;
    const generation = disposals;
    let released = false;
    return () => {
      if (released || generation !== disposals) return;
      released = true;
      reservedTotal -= bytes;
      const left = (inFlight.get(deviceId) || 1) - 1;
      if (left > 0) inFlight.set(deviceId, left); else inFlight.delete(deviceId);
    };
  }

  function upload(actor, meta, bytes) {
    precheck(actor, meta);
    const deviceId = actor.device_id;
    const { kind, name, targetId } = meta;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw remoteError('invalid_request', 'empty_upload');
    if (bytes.length > capOf(meta) || pendingBytes() + bytes.length > maxPendingBytes) throw remoteError('payload_too_large');
    const cleaned = cleanName(name);
    const sniffed = sniff(kind, cleaned, bytes);
    if (!sniffed) throw remoteError('invalid_request', 'bad_file_type');
    // The same test take() applies: audio the send path would refuse is never held in memory.
    if (kind === 'audio' && !sendableAudioMs(bytes)) throw remoteError('invalid_request', 'audio_unavailable');
    const assetId = `rasset_${randomBytes(16).toString('hex')}`;
    assets.set(assetId, Object.freeze({
      id: assetId,
      deviceId,
      targetId,
      kind,
      scope: meta.scope,
      name: cleaned,
      mime: sniffed.mime,
      text: sniffed.text,
      bytes: Buffer.from(bytes),
      // The files of one post wait for each other.
      expiresAt: now() + (kind === 'raw' && meta.scope === PROJECT_FILE_SCOPE ? REMOTE_LIMITS.FILE_CARRY_TTL_MS : REMOTE_LIMITS.ASSET_TTL_MS),
    }));
    scheduleSweep();
    return { asset_id: assetId, kind, name: cleaned, size: bytes.length };
  }

  function owned(actor, assetId) {
    const entry = typeof assetId === 'string' ? assets.get(assetId) : null;
    if (!entry || entry.deviceId !== actor?.device_id || entry.expiresAt <= now()) return null;
    return entry;
  }

  // A file of this PC on its way to one phone: read once, and gone soon if it is not. `stillAllowed` is asked at the
  // read, for what only the caller knows (the chat it came from may be locked by then).
  function stage(actor, { bytes, name, mime, page = false, stillAllowed = () => true }) {
    sweep();
    const deviceId = actor?.device_id;
    if (typeof deviceId !== 'string' || !deviceId) throw remoteError('unauthorized');
    if (countFor(deviceId) >= REMOTE_LIMITS.ASSETS_PER_DEVICE || pendingBytes() + reservedTotal + bytes.length > maxPendingBytes) {
      throw remoteError('rate_limited', 'too_many_uploads');
    }
    const assetId = `rasset_${randomBytes(16).toString('hex')}`;
    assets.set(assetId, Object.freeze({
      id: assetId, deviceId, targetId: '', kind: 'staged', name: cleanName(name), mime, page, bytes, expiresAt: now() + REMOTE_LIMITS.FILE_CARRY_TTL_MS,
      stillAllowed, filesOn: filesOn(),
    }));
    scheduleSweep();
    return { asset_id: assetId };
  }

  // An uploaded file, for the one use it was sent for (`scope`); `done` drops it once it is written.
  function carried(actor, assetId, scope) {
    sweep();
    const entry = owned(actor, assetId);
    if (entry?.kind !== 'raw' || entry.scope !== scope) throw remoteError('not_found', 'upload');
    return { bytes: entry.bytes, name: entry.name, done: () => { assets.delete(assetId); } };
  }

  // Lets go of an upload of this phone, whatever became of it.
  function drop(actor, assetId) {
    if (owned(actor, assetId)) assets.delete(assetId);
  }

  function appendFiles(files) {
    let text = '';
    let left = FILES_TEXT_MAX;
    for (const entry of files) {
      const { text: body, cut } = cutChars(entry.text, Math.min(FILE_TEXT_MAX, left));
      left -= Array.from(body).length;
      const marker = fence(body);
      text += `\n\nAttached file: ${entry.name}\n${marker}\n${body}${cut ? '\n[cut]' : ''}\n${marker}`;
    }
    return text;
  }

  function storeMedia(media, sessionId) {
    if (!media.length) return [];
    const store = backendService.attachmentAssetStore;
    const saved = [];
    try {
      const authority = getAttachmentAuthority(backendService);
      if (!store || !authority) throw remoteError('not_reachable', 'attachments');
      // Captured before the save, as the desktop import does, so a chat that changes meanwhile is refused.
      const scope = authority.captureImportScope(sessionId);
      for (const entry of media) {
        saved.push(entry.kind === 'image'
          ? store.saveImageBuffer(entry.bytes, { displayName: entry.name, sourceKind: 'clipboard' })
          : store.saveAudioBuffer(entry.bytes, { displayName: entry.name, sourceKind: 'file', durationMs: entry.durationMs }));
      }
      authority.registerImportedAssets(scope, saved);
      return saved;
    } catch (err) {
      const paths = saved.map((entry) => entry?.assetPath).filter((value) => typeof value === 'string' && value);
      try { if (paths.length) store.deleteAssets(paths); } catch { /* the startup orphan sweep removes it */ }
      if (isRemoteError(err)) throw err;
      throw remoteError('not_reachable', 'attachments');
    }
  }

  async function take(actor, assetIds, sessionId, { imagesOnly = false } = {}) {
    sweep();
    const ids = Array.isArray(assetIds) ? assetIds : [];
    if (new Set(ids).size !== ids.length || ids.length > REMOTE_LIMITS.ATTACHMENTS_PER_SEND) {
      throw remoteError('invalid_request', 'bad_params');
    }
    const entries = ids.map((id) => owned(actor, id));
    if (entries.some((entry) => !entry || entry.targetId !== sessionId)) throw remoteError('not_found');
    if (imagesOnly && entries.some((entry) => entry.kind !== 'image')) throw remoteError('invalid_request', 'steer_images_only');
    const audio = entries.filter((entry) => entry.kind === 'audio');
    if (audio.length > MAX_SEND_AUDIO_CLIPS) throw remoteError('invalid_request', 'too_many_audio');
    const durations = new Map();
    for (const entry of audio) {
      // A clip the send path would silently leave out is refused here instead.
      const ms = sendableAudioMs(entry.bytes);
      if (ms === null) throw remoteError('invalid_request', 'audio_unavailable');
      durations.set(entry.id, ms);
    }
    // Single use: from here the uploads are gone whether or not the send succeeds.
    for (const entry of entries) assets.delete(entry.id);
    scheduleSweep();
    const media = entries.filter((entry) => entry.kind !== 'file')
      .map((entry) => ({ kind: entry.kind, name: entry.name, bytes: entry.bytes, durationMs: durations.get(entry.id) }));
    const attachments = storeMedia(media, sessionId);
    return { attachments, appendedText: appendFiles(entries.filter((entry) => entry.kind === 'file')) };
  }

  // Removes what `take` saved to the desktop's attachment store when the turn it
  // was taken for did not start (R5.2). Only paths from those saved entries are
  // named, and the store itself refuses anything outside its managed root.
  function release(attachments) {
    const store = backendService.attachmentAssetStore;
    const paths = (Array.isArray(attachments) ? attachments : [])
      .map((entry) => entry?.assetPath)
      .filter((value) => typeof value === 'string' && value);
    if (!paths.length || !store) return 0;
    try { store.deleteAssets(paths); } catch { /* the startup orphan sweep removes it */ }
    return paths.length;
  }

  // A switch that cannot be read counts as off.
  function filesOn() {
    try { return isFilesEnabled() === true; } catch { return false; }
  }

  // JB-512: asked again at the read, and refused on any doubt.
  function mayStillRead(actor, entry, context) {
    try {
      return mayReadStaged(actor, context) === true && (!entry.filesOn || filesOn()) && entry.stillAllowed() === true;
    } catch {
      return false;
    }
  }

  // JB-512: what a phone that lost a right still has waiting. An upload being read is given back by its own release.
  function dropWhere(matches) {
    for (const [id, entry] of assets) if (matches(entry)) assets.delete(id);
    scheduleSweep();
  }
  const dropDevice = (deviceId) => dropWhere((entry) => entry.deviceId === deviceId);
  const dropStaged = () => dropWhere((entry) => entry.kind === 'staged');
  const clear = () => dropWhere(() => true);

  function read(actor, assetId, context = {}) {
    sweep();
    const entry = owned(actor, assetId);
    if (!entry) throw remoteError('not_found');
    if (entry.kind === 'staged') {
      assets.delete(assetId);
      if (!mayStillRead(actor, entry, context)) throw remoteError('not_found');
      return { bytes: entry.bytes, mime: entry.mime, inline: INLINE_MIMES.has(entry.mime), page: entry.page };
    }
    return { bytes: Buffer.from(entry.bytes), mime: entry.mime, inline: INLINE_MIMES.has(entry.mime) };
  }

  // Reads a persisted image attachment that belongs to a visible personal session.
  // Enforces session visibility, transcript membership, managed-root realpath containment, and magic bytes.
  async function readSessionImage(_actor, sessionId, attachmentId) {
    if (typeof sessionId !== 'string' || !sessionId || typeof attachmentId !== 'string' || !attachmentId) {
      throw remoteError('not_found');
    }
    if (isVisibleSession(sessionId) !== true) throw remoteError('not_found');
    const store = backendService.attachmentAssetStore;
    if (!store || typeof store.resolveManagedAssetRealPath !== 'function'
      || typeof backendService.getSessionMessages !== 'function') {
      throw remoteError('not_found');
    }
    let stored;
    try { stored = await backendService.getSessionMessages(sessionId); } catch { throw remoteError('not_found'); }
    if (isVisibleSession(sessionId) !== true) throw remoteError('not_found');
    const rows = Array.isArray(stored?.data) ? stored.data : [];
    let assetPath = '';
    for (let index = rows.length - 1; index >= 0 && !assetPath; index -= 1) {
      const list = Array.isArray(rows[index]?.attachments) ? rows[index].attachments : [];
      for (const item of list) {
        if (item && item.kind === 'image' && item.id === attachmentId && typeof item.assetPath === 'string' && item.assetPath) {
          assetPath = item.assetPath;
          break;
        }
      }
    }
    if (!assetPath) throw remoteError('not_found');
    const realPath = store.resolveManagedAssetRealPath(assetPath, { kind: 'image' });
    if (!realPath) throw remoteError('not_found');
    let bytes;
    try {
      const stat = fs.lstatSync(realPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > CAPS.image) throw remoteError('not_found');
      bytes = fs.readFileSync(realPath);
    } catch (err) {
      if (isRemoteError(err)) throw err;
      throw remoteError('not_found');
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > CAPS.image) throw remoteError('not_found');
    const mime = imageMime(bytes);
    if (!mime || !INLINE_MIMES.has(mime)) throw remoteError('not_found');
    return { bytes, mime, inline: true };
  }

  function dispose() {
    clearSweepTimer();
    assets.clear();
    inFlight.clear();
    reservedTotal = 0;
    disposals += 1;
  }

  function size() {
    return assets.size;
  }

  return Object.freeze({
    precheck, reserve, upload, stage, carried, drop, take, release, read, readSessionImage, sweep, dropDevice, dropStaged, clear, dispose, size,
  });
}

module.exports = { createRemoteAssets, imageMimeOf: imageMime, capOf, PROJECT_FILE_SCOPE, TEAM_FILE_SCOPE };
