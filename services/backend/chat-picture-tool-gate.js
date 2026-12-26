'use strict';

/* services/backend/chat-picture-tool-gate.js - which turns are offered `view_picture`.
 *
 * A picture is sent to the model only with the message it was attached to. On a later turn the model reads a note with
 * its name and id (chat-attachment-history-note.js) and may look again with `view_picture`; nothing is sent again by
 * itself (owner, 2026-12-23). The tool is offered only in a chat that holds an attached picture it can open, so every
 * other chat keeps its tool list as it was; the sidecar also hides it from a model that cannot see. A model that is not
 * on this computer is never offered it: a picture attached under a local model must not leave by itself. The engine is
 * known only after the turn's model is resolved, so that denial is a second pass (withPictureEngineGate), as for the
 * Live tab's look. Anything that cannot be read hides it (fail closed). */

const { IMAGE_ATTACHMENT_ID } = require('../attachment-asset-store');
const { isImageAttachment } = require('../attachment-metadata');
const { engineIsLocal } = require('./run-view-tool-gate');

const VIEW_PICTURE = 'view_picture';
// Electron's decoder reads only these; a GIF, WebP or BMP is seen with its own message and must be attached again.
const READABLE = new Set(['image/png', 'image/jpeg']);

// The pictures attached in this chat that can be opened again, newest first: [{ id, name }].
function chatPictures(service, sessionId) {
  try {
    const messages = service.sessionStore.peekSessionMessages(sessionId);
    const pictures = [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const attachments = messages[index]?.role === 'user' && Array.isArray(messages[index].attachments) ? messages[index].attachments : [];
      for (const entry of [...attachments].reverse()) {
        const id = String(entry?.id || '').trim();
        if (isImageAttachment(entry) && IMAGE_ATTACHMENT_ID.test(id) && READABLE.has(String(entry.mimeType || entry.mime_type || '').toLowerCase())) pictures.push({ id, name: String(entry.displayName || entry.display_name || '').trim() });
      }
    }
    return pictures;
  } catch (_error) {
    return [];
  }
}

function withPictureToolGate(service, { sessionId, session } = {}, toolPreferences) {
  if (service?.featureFlags?.tools_view_picture !== false && chatPictures(service, sessionId || session?.id).length) return toolPreferences;
  return withoutPictureTool(toolPreferences);
}

// The second pass, once the model is resolved. A turn that offers only a fixed list without the tool stays as it was.
function withPictureEngineGate(service, toolPreferences) {
  const enabled = Array.isArray(toolPreferences?.enabled_tools) ? toolPreferences.enabled_tools : [];
  if ((enabled.length && !enabled.includes(VIEW_PICTURE)) || engineIsLocal(service)) return toolPreferences;
  return withoutPictureTool(toolPreferences);
}

function withoutPictureTool(toolPreferences) {
  const base = toolPreferences && typeof toolPreferences === 'object' && !Array.isArray(toolPreferences) ? toolPreferences : {};
  const disabled = Array.isArray(base.disabled_tools) ? base.disabled_tools : [];
  if (disabled.includes(VIEW_PICTURE)) return toolPreferences;
  return { ...base, disabled_tools: [...disabled, VIEW_PICTURE].sort() };
}

module.exports = { VIEW_PICTURE, chatPictures, withPictureEngineGate, withPictureToolGate };
