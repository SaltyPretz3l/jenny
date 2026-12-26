'use strict';

const { isAudioAttachment, isImageAttachment, isTextAttachment, isVideoAttachment } = require('../attachment-service');
const {
  createSessionWithImageAdmission,
  validateAssetAttachmentsForManagedSend,
} = require('./managed-sidecar-attachments');
const { shouldApplyAutomaticSessionTitle } = require('./interactive-session-utils');
// The renderer auto-title's rule, so a tab and the stored title agree.
const { normalizeRequestApplicationTurn } = require('./application-turns');
const { deriveSessionTitleFromMessage } = require('../../shared/string-utils');
const { createSessionId, getLocalISODate, localIsoDateFromTimestamp } = require('./electron-session-store');

function getSessionSummary(store, sessionId) {
  if (typeof store?.getSessionSummary === 'function') {
    return store.getSessionSummary(sessionId);
  }
  return store?.getSession?.(sessionId) || null;
}

function prepareManagedSession(service, {
  sessionId, prompt, visiblePrompt, attachments, normalizedInteractiveResponse, normalizedPreferences, applicationTurn,
} = {}) {
  const requestedSessionId = String(sessionId || '').trim();
  const resolvedSessionId = requestedSessionId || createSessionId();
  const transcriptPrompt = String(typeof visiblePrompt === 'string' ? visiblePrompt : prompt).trim();
  const normalizedAttachments = Array.isArray(attachments) ? attachments : [];
  const imageAttachments = normalizedAttachments.filter(entry => isImageAttachment(entry));
  // Row 143: only a clip the audio intake made (a picked file decoded to WAV) is sent, and only with
  // the flag on; a historical voice clip or a flag-off entry is left out, as before audio existed.
  const audioAttachments = service.featureFlags?.media_attachments === true
    ? normalizedAttachments.filter(entry => isAudioAttachment(entry)
      && entry.sourceKind === 'file' && entry.mimeType === 'audio/wav')
    : [];
  // Row 143 S3: a video goes only with the flag on; the send-time check lists its stills from disk.
  // Flag off, it is refused rather than kept: an unchecked entry must never be persisted, since
  // deleting the message later acts on its whole group.
  const videoAttachments = normalizedAttachments.filter(entry => isVideoAttachment(entry));
  if (videoAttachments.length && service.featureFlags?.media_attachments !== true) {
    throw new Error('Video attachments are turned off.');
  }
  const textAttachments = normalizedAttachments.filter(entry => isTextAttachment(entry));
  const assetAttachments = [...imageAttachments, ...audioAttachments, ...videoAttachments];
  if (assetAttachments.length
    && typeof service.attachmentAssetStore?.resolveManagedAssetRealPath !== 'function') {
    throw new Error('Image attachments must come from the app-managed local asset store.');
  }
  const existingSession = requestedSessionId
    ? getSessionSummary(service.sessionStore, resolvedSessionId) : null;
  const sessionStartDate = String(existingSession?.session_start_date
    || localIsoDateFromTimestamp(existingSession?.created_at) || getLocalISODate()).trim();
  // A turn Jenny started (a helper's report, a scheduled check) is no first question to name the chat after.
  const automaticTitleCandidate = normalizedInteractiveResponse || normalizeRequestApplicationTurn(applicationTurn)
    ? '' : deriveSessionTitleFromMessage(transcriptPrompt);
  const exchangeTitle = requestedSessionId
    && shouldApplyAutomaticSessionTitle(existingSession && {
      ...existingSession, messages: service.sessionStore?.peekSession?.(resolvedSessionId)?.messages,
    }, automaticTitleCandidate)
    ? automaticTitleCandidate : '';
  const imageAdmission = assetAttachments.length ? validateAssetAttachmentsForManagedSend(
    service, assetAttachments, { requestedSessionId, resolvedSessionId }
  ) : null;
  if (!requestedSessionId) {
    const created = createSessionWithImageAdmission(imageAdmission, () => service.sessionStore.createSessionWithId(
      resolvedSessionId,
      { title: automaticTitleCandidate || 'New Chat', preferences: {
        ...normalizedPreferences, session_start_date: sessionStartDate,
      } }
    ));
    if (!created) throw new Error('Chat could not start: session storage rejected the write.');
  }
  return {
    audioAttachments, videoAttachments, automaticTitleCandidate, exchangeTitle, existingSession, imageAttachments,
    normalizedAttachments, requestedSessionId, resolvedSessionId, sessionStartDate,
    textAttachments, transcriptPrompt,
  };
}

// Title at send (owner gate 2026-09-20): the prompt already names a fresh
// "New Chat", and waiting for the terminal left it untitled through a long
// turn. The renderer's post-send summary refresh reads this before the turn
// streams. The terminal apply stays as the durable fallback; it checks the
// title is still the default, so it is a no-op after this.
async function applySessionTitleAtSend(service, sessionId, title) {
  if (!title || typeof service?.renameSession !== 'function') return;
  try {
    await service.renameSession(sessionId, title);
  } catch (error) {
    service._emitServiceLog?.('WARN', 'chat.session_title_update_failed', {
      sessionId,
      reason: 'send',
      title: String(title || ''),
      message: String(error?.message || error),
    });
  }
}

module.exports = { applySessionTitleAtSend, prepareManagedSession };
