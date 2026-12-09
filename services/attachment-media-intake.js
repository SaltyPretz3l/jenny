'use strict';

// Row 143 S2: intake for picked or dropped audio. A clip is decoded once by the
// hidden media worker into 16 kHz mono PCM16 WAV and saved in the managed audio
// store. Asynchronous on purpose: prepareAttachmentEntries stays synchronous
// and keeps rejecting audio (the flag-off and no-worker behaviour).

const fs = require('node:fs');
const path = require('node:path');
const {
  MAX_ATTACHMENTS,
  createRejectedEntry,
  isSensitiveAttachmentPath,
} = require('./attachment-service');
const { AUDIO_EXTENSION_TO_MIME } = require('./attachment-asset-store');
const { t } = require('./i18n-main');
const { MAX_AUDIO_SOURCE_BYTES } = require('./main/media-worker-page');

const MEDIA_AUDIO_EXTENSIONS = new Set(AUDIO_EXTENSION_TO_MIME.keys());
// Must equal sidecar/ai/engines/media_input.py MAX_AUDIO_CLIPS.
const MAX_AUDIO_CLIPS = 2;
const ASSET_KINDS = new Set(['image', 'audio']);

function isMediaPath(filePath) {
  return MEDIA_AUDIO_EXTENSIONS.has(path.extname(String(filePath || '')).toLowerCase());
}

function workerFailureReason(error) {
  const code = String(error?.code || '');
  if (code === 'decode_failed') return t('main.attachments.audioUndecodable', 'Jenny could not decode this audio file.');
  if (code === 'too_long') return t('main.attachments.audioTooLong', 'Audio is longer than 10 minutes.');
  if (code === 'too_short') return t('main.attachments.audioTooShort', 'Audio clip is too short to send.');
  return t('main.attachments.mediaWorkerUnavailable', "Audio can't be prepared right now. Try again.");
}

async function prepareOneAudio(absolutePath, { getMediaWorker, assetStore, fsImpl }) {
  const extension = path.extname(absolutePath).toLowerCase();
  const reject = (reason, extra = {}) => ({ rejected: createRejectedEntry(absolutePath, reason, { extension, ...extra }) });
  let realPath;
  try {
    realPath = fsImpl.realpathSync(absolutePath);
  } catch {
    realPath = absolutePath;
  }
  // The resolved target too: a link named song.mp3 must not reach a credential file.
  if (isSensitiveAttachmentPath(absolutePath) || isSensitiveAttachmentPath(realPath)) {
    return { ...reject('Sensitive credential or browser-profile files cannot be attached.'), code: 'sensitive' };
  }
  let stats;
  try {
    stats = fsImpl.statSync(absolutePath);
  } catch (error) {
    return { ...reject(error.message || 'Attachment is unavailable.'), code: 'stat_failed' };
  }
  if (!stats.isFile()) return { ...reject('Only files can be attached.'), code: 'not_file' };
  const sizeBytes = stats.size;
  if (sizeBytes > MAX_AUDIO_SOURCE_BYTES) {
    return {
      ...reject(t('main.attachments.audioTooLarge', 'Audio file is larger than {limit} MB.', {
        limit: Math.round(MAX_AUDIO_SOURCE_BYTES / (1024 * 1024)),
      }), { sizeBytes }),
      code: 'too_large', sizeBytes,
    };
  }
  let decoded;
  try {
    decoded = await getMediaWorker().decodeAudio(absolutePath);
  } catch (error) {
    return { ...reject(workerFailureReason(error), { sizeBytes }), code: String(error?.code || 'worker_error').slice(0, 40), sizeBytes };
  }
  try {
    const entry = assetStore.saveAudioBuffer(decoded.wav, {
      displayName: path.basename(absolutePath),
      sourceKind: 'file',
      durationMs: decoded.durationMs,
    });
    return { accepted: entry, sizeBytes, durationMs: decoded.durationMs };
  } catch {
    return {
      ...reject(t('main.attachments.mediaWorkerUnavailable', "Audio can't be prepared right now. Try again."), { sizeBytes }),
      code: 'store_failed', sizeBytes,
    };
  }
}

// One path at a time: the media worker runs one job at a time. Logs carry the
// kind, size, duration and error code only, never a path, name or bytes.
async function prepareMediaEntries(paths, { getMediaWorker, assetStore, fsImpl = fs, log = null } = {}) {
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const rawPath of Array.isArray(paths) ? paths : []) {
    const absolutePath = path.resolve(String(rawPath || ''));
    if (!absolutePath || seen.has(absolutePath)) continue;
    seen.add(absolutePath);
    // The sidecar takes two clips a message: a third is refused here, before any decode.
    const outcome = accepted.length >= MAX_AUDIO_CLIPS
      ? {
        rejected: createRejectedEntry(absolutePath, t('main.attachments.audioClipLimit',
          'Up to {max} audio clips per message.', { max: MAX_AUDIO_CLIPS }), {
          extension: path.extname(absolutePath).toLowerCase(),
        }),
        code: 'clip_limit',
      }
      : await prepareOneAudio(absolutePath, { getMediaWorker, assetStore: assetStore || null, fsImpl });
    if (outcome.accepted) accepted.push({ ...outcome.accepted, path: absolutePath });
    else rejected.push(outcome.rejected);
    if (typeof log === 'function') {
      log(outcome.accepted ? 'INFO' : 'WARN', 'attachments.media_intake', {
        kind: 'audio', ok: Boolean(outcome.accepted), code: outcome.code || '',
        sizeBytes: outcome.sizeBytes ?? null, durationMs: outcome.durationMs ?? null,
      });
    }
  }
  return { accepted, rejected };
}

// Splits media paths from the rest, runs each through its own intake, and
// merges both lists back into the input order with eight entries at most.
// An over-cap entry becomes a rejection and its freshly saved asset is deleted.
async function prepareMixedEntries(paths, { prepareSync, getMediaWorker, assetStore, fsImpl, log = null } = {}) {
  const list = Array.isArray(paths) ? paths : [];
  const mediaPaths = list.filter(isMediaPath);
  const restPaths = list.filter((filePath) => !isMediaPath(filePath));
  const synced = prepareSync(restPaths);
  const media = await prepareMediaEntries(mediaPaths, { getMediaWorker, assetStore, fsImpl, log });
  const rank = new Map();
  list.forEach((filePath, index) => {
    const key = path.resolve(String(filePath || ''));
    if (!rank.has(key)) rank.set(key, index);
  });
  const byInput = (a, b) => (rank.get(path.resolve(String(a.path || ''))) ?? Infinity)
    - (rank.get(path.resolve(String(b.path || ''))) ?? Infinity);
  const ordered = [...(synced.accepted || []), ...media.accepted].sort(byInput);
  const accepted = ordered.slice(0, MAX_ATTACHMENTS);
  const overCap = ordered.slice(MAX_ATTACHMENTS);
  const staleAssets = overCap.filter((entry) => ASSET_KINDS.has(entry.kind) && entry.assetPath).map((entry) => entry.assetPath);
  if (staleAssets.length) assetStore?.deleteAssets(staleAssets);
  const rejected = [
    ...(synced.rejected || []),
    ...media.rejected,
    ...overCap.map((entry) => createRejectedEntry(entry.path || entry.displayName, 'Attachment limit reached (8 files max).')),
  ].sort(byInput);
  return { ...synced, accepted, rejected };
}

module.exports = {
  MAX_AUDIO_CLIPS,
  MAX_AUDIO_SOURCE_BYTES,
  MEDIA_AUDIO_EXTENSIONS,
  isMediaPath,
  prepareMediaEntries,
  prepareMixedEntries,
};
