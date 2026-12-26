'use strict';

// Row 143 S2, S3: intake for picked or dropped audio and video. A clip is decoded
// once by the hidden media worker into 16 kHz mono PCM16 WAV and saved in the
// managed audio store; a video becomes eight JPEG stills plus, when it has one,
// its soundtrack as that WAV, saved as one group in the managed video store.
// Asynchronous on purpose: prepareAttachmentEntries stays synchronous and keeps
// rejecting audio and video (the flag-off and no-worker behaviour).

const fs = require('node:fs');
const path = require('node:path');
const {
  MAX_ATTACHMENTS,
  createRejectedEntry,
  isSensitiveAttachmentPath,
} = require('./attachment-service');
const { AUDIO_EXTENSION_TO_MIME, VIDEO_EXTENSION_TO_MIME } = require('./attachment-asset-store');
const { t } = require('./i18n-main');
const { MAX_AUDIO_SOURCE_BYTES, MAX_VIDEO_SOURCE_BYTES } = require('./main/media-worker-page');

const MEDIA_AUDIO_EXTENSIONS = new Set(AUDIO_EXTENSION_TO_MIME.keys());
const MEDIA_VIDEO_EXTENSIONS = new Set(VIDEO_EXTENSION_TO_MIME.keys());
// Must equal sidecar/ai/engines/media_input.py MAX_AUDIO_CLIPS and MAX_VIDEOS.
const MAX_AUDIO_CLIPS = 2;
const MAX_VIDEOS = 1;
const ASSET_KINDS = new Set(['image', 'audio', 'video']);

// `.webm` is both: it is tried as a video first, and as audio when it has no picture.
function mediaKindOf(filePath) {
  const extension = path.extname(String(filePath || '')).toLowerCase();
  if (MEDIA_VIDEO_EXTENSIONS.has(extension)) return 'video';
  return MEDIA_AUDIO_EXTENSIONS.has(extension) ? 'audio' : '';
}

function isMediaPath(filePath) {
  return Boolean(mediaKindOf(filePath));
}

function audioFailureReason(error) {
  const code = String(error?.code || '');
  if (code === 'decode_failed') return t('main.attachments.audioUndecodable', 'Jenny could not decode this audio file.');
  if (code === 'too_long') return t('main.attachments.audioTooLong', 'Audio is longer than 10 minutes.');
  if (code === 'too_short') return t('main.attachments.audioTooShort', 'Audio clip is too short to send.');
  return t('main.attachments.mediaWorkerUnavailable', "Audio can't be prepared right now. Try again.");
}

function videoFailureReason(error) {
  const code = String(error?.code || '');
  if (code === 'decode_failed' || code === 'no_video') {
    return t('main.attachments.videoUndecodable', 'Jenny could not decode this video. MP4 (H.264) and WebM work.');
  }
  if (code === 'too_long') return t('main.attachments.videoTooLong', 'Video is longer than 2 hours.');
  if (code === 'too_slow' || code === 'timeout') {
    return t('main.attachments.videoTooSlow', 'Jenny took too long to read this video. A shorter or smaller file may work.');
  }
  return t('main.attachments.videoWorkerUnavailable', "Video can't be prepared right now. Try again.");
}

// The checks before any decode: a credential path (or a link to one), a missing file or folder,
// and the source size cap. Returns { reject, sizeBytes } where reject is null when the file may go on.
function checkSource(absolutePath, { fsImpl, cap, tooLarge }) {
  const extension = path.extname(absolutePath).toLowerCase();
  const reject = (reason, code, extra = {}) => ({
    rejected: createRejectedEntry(absolutePath, reason, { extension, ...extra }), code, ...extra,
  });
  let realPath;
  try {
    // The native resolver expands a Windows 8.3 short name; an injected fs may offer only the plain one.
    realPath = (fsImpl.realpathSync.native || fsImpl.realpathSync)(absolutePath);
  } catch {
    realPath = absolutePath;
  }
  // The resolved target too: a link named song.mp3 must not reach a credential file.
  if (isSensitiveAttachmentPath(absolutePath) || isSensitiveAttachmentPath(realPath)) {
    return { reject: reject('Sensitive credential or browser-profile files cannot be attached.', 'sensitive') };
  }
  let stats;
  try {
    stats = fsImpl.statSync(absolutePath);
  } catch (error) {
    return { reject: reject(error.message || 'Attachment is unavailable.', 'stat_failed') };
  }
  if (!stats.isFile()) return { reject: reject('Only files can be attached.', 'not_file') };
  if (stats.size > cap) {
    return { reject: reject(tooLarge(Math.round(cap / (1024 * 1024))), 'too_large', { sizeBytes: stats.size }) };
  }
  return { reject: null, sizeBytes: stats.size };
}

function failed(absolutePath, reason, code, sizeBytes) {
  return {
    rejected: createRejectedEntry(absolutePath, reason, { extension: path.extname(absolutePath).toLowerCase(), sizeBytes }),
    code: String(code || 'worker_error').slice(0, 40), sizeBytes,
  };
}

async function prepareOneAudio(absolutePath, { getMediaWorker, assetStore, fsImpl }, checked = null) {
  const source = checked || checkSource(absolutePath, {
    fsImpl, cap: MAX_AUDIO_SOURCE_BYTES,
    tooLarge: (limit) => t('main.attachments.audioTooLarge', 'Audio file is larger than {limit} MB.', { limit }),
  });
  if (source.reject) return source.reject;
  const { sizeBytes } = source;
  let decoded;
  try {
    decoded = await getMediaWorker().decodeAudio(absolutePath);
  } catch (error) {
    return failed(absolutePath, audioFailureReason(error), error?.code, sizeBytes);
  }
  try {
    const entry = assetStore.saveAudioBuffer(decoded.wav, {
      displayName: path.basename(absolutePath),
      sourceKind: 'file',
      durationMs: decoded.durationMs,
    });
    return { accepted: entry, sizeBytes, durationMs: decoded.durationMs };
  } catch {
    return failed(absolutePath, audioFailureReason(null), 'store_failed', sizeBytes);
  }
}

function isAudioExtension(absolutePath) {
  return MEDIA_AUDIO_EXTENSIONS.has(path.extname(absolutePath).toLowerCase());
}

// A .webm the video path could not use may be a voice clip: it goes through the audio
// intake, under the clip cap. When that fails too, the video's own reason stands.
async function audioFallback(absolutePath, deps, source, videoFailure) {
  if (deps.counts.audio >= MAX_AUDIO_CLIPS) return { ...capRefusal(absolutePath, 'audio', deps.counts, () => true), kind: 'audio' };
  const audio = await prepareOneAudio(absolutePath, deps, source.sizeBytes <= MAX_AUDIO_SOURCE_BYTES ? source : null);
  if (!audio.accepted && videoFailure.code === 'decode_failed') return videoFailure;
  return { ...audio, kind: 'audio' };
}

async function prepareOneVideo(absolutePath, deps) {
  const source = checkSource(absolutePath, {
    fsImpl: deps.fsImpl, cap: MAX_VIDEO_SOURCE_BYTES,
    tooLarge: (limit) => t('main.attachments.videoTooLarge', 'Video file is larger than {limit} MB.', { limit }),
  });
  if (source.reject) return source.reject;
  const { sizeBytes } = source;
  let decoded;
  try {
    decoded = await deps.getMediaWorker().decodeVideo(absolutePath);
  } catch (error) {
    const videoFailure = failed(absolutePath, videoFailureReason(error), error?.code, sizeBytes);
    const fallsBack = error?.code === 'no_video' || error?.code === 'decode_failed';
    return fallsBack && isAudioExtension(absolutePath) ? audioFallback(absolutePath, deps, source, videoFailure) : videoFailure;
  }
  try {
    const entry = deps.assetStore.saveVideoDerivatives({
      stills: decoded.stills, wav: decoded.wav, displayName: path.basename(absolutePath),
      durationMs: decoded.durationMs, width: decoded.width, height: decoded.height,
    });
    return { accepted: entry, sizeBytes, durationMs: decoded.durationMs };
  } catch {
    return failed(absolutePath, videoFailureReason(null), 'store_failed', sizeBytes);
  }
}

// A refusal made before any decode: the per-message caps on clips, videos and attachments.
function capRefusal(absolutePath, kind, counts, admits) {
  const refuse = (reason, code) => ({
    rejected: createRejectedEntry(absolutePath, reason, { extension: path.extname(absolutePath).toLowerCase() }), code,
  });
  if (kind === 'video' && counts.video >= MAX_VIDEOS) {
    return refuse(t('main.attachments.videoLimit', 'One video per message.'), 'video_limit');
  }
  if (kind === 'audio' && counts.audio >= MAX_AUDIO_CLIPS) {
    return refuse(t('main.attachments.audioClipLimit', 'Up to {max} audio clips per message.', { max: MAX_AUDIO_CLIPS }), 'clip_limit');
  }
  if (!admits(absolutePath, counts.audio + counts.video)) {
    return refuse(`Attachment limit reached (${MAX_ATTACHMENTS} files max).`, 'attachment_limit');
  }
  return null;
}

// One path at a time: the media worker runs one job at a time. `admits(path, mediaAccepted)` says
// whether the attachment cap still has room for this path, so a file past it is never decoded.
// Logs carry the kind, size, duration and error code only, never a path, name or bytes.
async function prepareMediaEntries(paths, { getMediaWorker, assetStore, fsImpl = fs, log = null, admits = () => true } = {}) {
  const accepted = [];
  const rejected = [];
  const seen = new Set();
  const counts = { audio: 0, video: 0 };
  const deps = { getMediaWorker, assetStore: assetStore || null, fsImpl, counts };
  for (const rawPath of Array.isArray(paths) ? paths : []) {
    const absolutePath = path.resolve(String(rawPath || ''));
    if (!absolutePath || seen.has(absolutePath)) continue;
    seen.add(absolutePath);
    let kind = mediaKindOf(absolutePath) || 'audio';
    // A .webm past the video cap can still be a voice clip.
    if (kind === 'video' && counts.video >= MAX_VIDEOS && isAudioExtension(absolutePath)) kind = 'audio';
    const outcome = capRefusal(absolutePath, kind, counts, admits)
      || await (kind === 'video' ? prepareOneVideo(absolutePath, deps) : prepareOneAudio(absolutePath, deps));
    if (outcome.kind) kind = outcome.kind;
    if (outcome.accepted) {
      accepted.push({ ...outcome.accepted, path: absolutePath });
      counts[outcome.accepted.kind] += 1;
    } else {
      rejected.push(outcome.rejected);
    }
    if (typeof log === 'function') {
      log(outcome.accepted ? 'INFO' : 'WARN', 'attachments.media_intake', {
        kind, ok: Boolean(outcome.accepted), code: outcome.code || '',
        sizeBytes: outcome.sizeBytes ?? null, durationMs: outcome.durationMs ?? null,
      });
    }
  }
  return { accepted, rejected };
}

// Splits media paths from the rest, runs each through its own intake, and
// merges both lists back into the input order with eight entries at most. A
// media file is refused before its decode when the entries ahead of it already
// fill the cap; an over-cap entry from the sync path becomes a rejection and its
// freshly saved asset is deleted.
async function prepareMixedEntries(paths, { prepareSync, getMediaWorker, assetStore, fsImpl, log = null } = {}) {
  const list = Array.isArray(paths) ? paths : [];
  const mediaPaths = list.filter(isMediaPath);
  const restPaths = list.filter((filePath) => !isMediaPath(filePath));
  const synced = prepareSync(restPaths);
  const rank = new Map();
  list.forEach((filePath, index) => {
    const key = path.resolve(String(filePath || ''));
    if (!rank.has(key)) rank.set(key, index);
  });
  const rankOf = (filePath) => rank.get(path.resolve(String(filePath || ''))) ?? Infinity;
  const syncedAccepted = synced.accepted || [];
  // Media is decoded in input order, so every media entry accepted so far sits ahead of this one.
  const admits = (absolutePath, mediaAccepted) => mediaAccepted
    + syncedAccepted.filter((entry) => rankOf(entry.path) < rankOf(absolutePath)).length < MAX_ATTACHMENTS;
  const media = await prepareMediaEntries(mediaPaths, { getMediaWorker, assetStore, fsImpl, log, admits });
  const byInput = (a, b) => rankOf(a.path) - rankOf(b.path);
  const ordered = [...syncedAccepted, ...media.accepted].sort(byInput);
  const accepted = ordered.slice(0, MAX_ATTACHMENTS);
  const overCap = ordered.slice(MAX_ATTACHMENTS);
  const staleAssets = overCap.filter((entry) => ASSET_KINDS.has(entry.kind) && entry.assetPath).map((entry) => entry.assetPath);
  if (staleAssets.length) assetStore?.deleteAssets(staleAssets);
  const rejected = [
    ...(synced.rejected || []),
    ...media.rejected,
    ...overCap.map((entry) => createRejectedEntry(entry.path || entry.displayName, `Attachment limit reached (${MAX_ATTACHMENTS} files max).`)),
  ].sort(byInput);
  return { ...synced, accepted, rejected };
}

module.exports = {
  MAX_AUDIO_CLIPS,
  MAX_AUDIO_SOURCE_BYTES,
  MAX_VIDEOS,
  MAX_VIDEO_SOURCE_BYTES,
  MEDIA_AUDIO_EXTENSIONS,
  MEDIA_VIDEO_EXTENSIONS,
  isMediaPath,
  mediaKindOf,
  prepareMediaEntries,
  prepareMixedEntries,
};
