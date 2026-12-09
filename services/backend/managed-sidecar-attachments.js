const fs = require('fs');

const {
  MAX_IMAGE_SIZE_BYTES,
} = require('../attachment-service');
const {
  ensureSessionAttachmentAuthority,
} = require('../projects/session-attachment-authority');

const { MAX_AUDIO_WAV_BYTES: MAX_SEND_AUDIO_BYTES } = require('../main/media-worker-page');
// Must equal sidecar/ai/engines/media_input.py MAX_AUDIO_CLIPS.
const MAX_SEND_AUDIO_CLIPS = 2;

function resolveManagedAudioAssetPath(service, assetPath) {
  const store = service.attachmentAssetStore;
  const managedAssetPath = store && typeof store.resolveManagedAssetRealPath === 'function'
    ? store.resolveManagedAssetRealPath(assetPath, { kind: 'audio' }) : '';
  if (!managedAssetPath
    || (typeof store.isManagedAssetPath === 'function' && !store.isManagedAssetPath(assetPath))) {
    throw new Error('Audio attachments must come from the app-managed local asset store.');
  }
  return managedAssetPath;
}

function validateAudioAssetEntry(service, entry) {
  const assetPath = String(entry?.assetPath || '').trim();
  if (!assetPath) {
    throw new Error('Audio attachments require a local asset path.');
  }
  const managedAssetPath = resolveManagedAudioAssetPath(service, assetPath);
  let stats;
  try {
    stats = fs.statSync(managedAssetPath);
  } catch (error) {
    throw new Error('Audio attachment is unavailable.', { cause: error });
  }
  if (!stats.isFile()) {
    throw new Error('Audio attachment must reference a file.');
  }
  if (stats.size > MAX_SEND_AUDIO_BYTES) {
    throw new Error('Audio attachment exceeds the send limit.');
  }
  if (managedAssetPath !== assetPath) {
    entry.assetPath = managedAssetPath;
  }
}

function resolveManagedImageAssetPath(service, assetPath) {
  const store = service.attachmentAssetStore;
  if (!store || typeof store.resolveManagedAssetRealPath !== 'function') {
    throw new Error('Image attachments must come from the app-managed local asset store.');
  }
  const managedAssetPath = store.resolveManagedAssetRealPath(assetPath, { kind: 'image' });
  if (!managedAssetPath) {
    throw new Error('Image attachments must come from the app-managed local asset store.');
  }
  if (
    typeof store.isManagedAssetPath === 'function'
    && !store.isManagedAssetPath(assetPath)
  ) {
    throw new Error('Image attachments must come from the app-managed local asset store.');
  }
  return managedAssetPath;
}

function validateImageAssetEntry(service, entry) {
  const assetPath = String(entry?.assetPath || '').trim();
  if (!assetPath) {
    throw new Error('Image attachments require a local asset path.');
  }
  const managedAssetPath = resolveManagedImageAssetPath(service, assetPath);
  let stats;
  try {
    stats = fs.statSync(managedAssetPath);
  } catch (error) {
    throw new Error(`Image attachment is unavailable: ${assetPath}`, {
      cause: error,
    });
  }
  if (!stats.isFile()) {
    throw new Error(`Image attachment must reference a file: ${assetPath}`);
  }
  if (stats.size > MAX_IMAGE_SIZE_BYTES) {
    throw new Error('Image attachment exceeds the 10 MB limit.');
  }
  if (managedAssetPath !== assetPath) {
    entry.assetPath = managedAssetPath;
  }
}

// Images and audio clips are admitted as one batch: one authority admission, one
// new-session binding. An entry that is not `audio` is checked as an image, as before.
function validateAssetAttachmentsForManagedSend(service, attachments, sessionContext = {}) {
  const useDesktopAuthority = service?.hostMode !== 'server' && Boolean(service?.projectAuthority);
  const authority = useDesktopAuthority ? ensureSessionAttachmentAuthority(service) : null;
  if (useDesktopAuthority && !authority) {
    throw new Error('Image attachment authority is unavailable.');
  }
  const isAudio = (entry) => String(entry?.kind || '').trim().toLowerCase() === 'audio';
  if (attachments.filter(isAudio).length > MAX_SEND_AUDIO_CLIPS) {
    throw new Error(`Up to ${MAX_SEND_AUDIO_CLIPS} audio clips per message.`);
  }
  for (const entry of attachments) {
    if (isAudio(entry)) validateAudioAssetEntry(service, entry);
    else validateImageAssetEntry(service, entry);
  }
  return authority?.authorizeManagedSend(attachments, sessionContext) || null;
}

function validateImageAttachmentsForManagedSend(service, attachments, sessionContext = {}) {
  return validateAssetAttachmentsForManagedSend(service, attachments, sessionContext);
}

function createSessionWithImageAdmission(admission, createSession, rollbackCreatedSession) {
  let createdSession;
  try {
    createdSession = createSession();
    if (createdSession) admission?.finalizeCreatedSession(createdSession);
    else admission?.release();
    return createdSession;
  } catch (error) {
    admission?.release();
    if (createdSession && rollbackCreatedSession) rollbackCreatedSession(createdSession);
    throw error;
  }
}

module.exports = {
  MAX_SEND_AUDIO_BYTES,
  MAX_SEND_AUDIO_CLIPS,
  createSessionWithImageAdmission,
  validateAssetAttachmentsForManagedSend,
  validateImageAttachmentsForManagedSend,
};
