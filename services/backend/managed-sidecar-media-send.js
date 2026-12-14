'use strict';

// The `chat.send` attachment entries for a turn's media (row 143): images, audio clips and a
// video's stills, in that order. Split from managed-sidecar-chat-helpers.js, which re-exports them.

function imageSendEntry(entry) {
  return {
    id: String(entry.id || '').trim(),
    kind: 'image',
    displayName: String(entry.displayName || '').trim(),
    mimeType: String(entry.mimeType || '').trim(),
    sizeBytes: Math.max(Number(entry.sizeBytes || 0), 0),
    width: Math.max(Number(entry.width || 0), 0),
    height: Math.max(Number(entry.height || 0), 0),
    assetPath: String(entry.assetPath || '').trim(),
    sourceKind: String(entry.sourceKind || 'file').trim() || 'file',
  };
}

// Audio carries no transcript text on the wire: the sidecar reads the managed WAV itself.
function audioSendEntry(entry) {
  return {
    id: String(entry.id || '').trim(),
    kind: 'audio',
    displayName: String(entry.displayName || '').trim(),
    mimeType: String(entry.mimeType || 'audio/wav').trim() || 'audio/wav',
    sizeBytes: Math.max(Number(entry.sizeBytes || 0), 0),
    durationMs: Math.max(Number(entry.durationMs || 0), 0),
    assetPath: String(entry.assetPath || '').trim(),
    sourceKind: String(entry.sourceKind || 'file').trim() || 'file',
  };
}

// Row 143 S3: a video goes as its stills only (R8: the soundtrack stays stored, never sent). The
// still paths are the ones the send-time check listed from the stored group, never the renderer's.
function videoSendEntry(entry) {
  return {
    id: String(entry.id || '').trim(),
    kind: 'video',
    displayName: String(entry.displayName || '').trim(),
    durationMs: Math.max(Number(entry.durationMs || 0), 0),
    sourceKind: String(entry.sourceKind || 'file').trim() || 'file',
    stills: (Array.isArray(entry.stillPaths) ? entry.stillPaths : [])
      .map((assetPath) => ({ assetPath: String(assetPath), mimeType: 'image/jpeg' })),
  };
}

function buildMediaAttachmentSendParams(imageAttachments, audioAttachments, videoAttachments = []) {
  const images = Array.isArray(imageAttachments) ? imageAttachments : [];
  const audio = Array.isArray(audioAttachments) ? audioAttachments : [];
  const videos = Array.isArray(videoAttachments) ? videoAttachments : [];
  if (!images.length && !audio.length && !videos.length) {
    return {};
  }
  return { attachments: [...images.map(imageSendEntry), ...audio.map(audioSendEntry), ...videos.map(videoSendEntry)] };
}

function buildImageAttachmentSendParams(imageAttachments) {
  return buildMediaAttachmentSendParams(imageAttachments, []);
}

module.exports = { buildImageAttachmentSendParams, buildMediaAttachmentSendParams };
