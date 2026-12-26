'use strict';

// What Jenny made in a chat, on a phone with Full control (row 277, G21): the documents, pictures and small pages kept
// in that chat's own scratch folder. Text goes in the answer; a picture or a page goes through the upload store, a page
// with headers of its own that let it run only apart from the phone page (remote-http-parts.js).
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const { cleanText } = require('./remote-snapshot-projector');
const { isPrivatePath, privateFile } = require('./remote-files-place');
const { createArtifactCommands } = require('../host/artifact-commands');

const ID_RE = /^[A-Za-z0-9_-]{1,512}$/;
const LIST_MAX = 100;
const PICTURES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);
const REFUSALS = Object.freeze({
  artifact_reference_not_found: ['not_found', 'artifact'],
  artifact_size_limit: ['payload_too_large', 'file_too_big'],
  artifact_changed_during_read: ['stale_approval', 'file_changed'],
});

function createRemoteArtifactsAdapter({
  backendService, sessionAccess, assets, commands = createArtifactCommands({ backend: backendService, configService: backendService?.configService }),
} = {}) {
  if (!backendService || !sessionAccess || !assets) throw new TypeError('the artifacts adapter needs the backend, session access and assets');

  // Newest first; one that was rewritten keeps its id and its newest name.
  async function list(_actor, params) {
    sessionAccess.requireVisible(params.session_id);
    const stored = await backendService.getSessionMessages(params.session_id);
    const rows = Array.isArray(stored?.data) ? stored.data : [];
    const found = new Map();
    for (let index = rows.length - 1; index >= 0 && found.size < LIST_MAX; index -= 1) {
      const made = rows[index]?.tool_result?.generated_artifacts;
      for (const item of Array.isArray(made) ? made : []) {
        const id = String(item?.artifact_id || '');
        if (!ID_RE.test(id) || found.has(id) || found.size >= LIST_MAX) continue;
        found.set(id, { artifact_id: id, title: cleanText(item.title, 200), file_name: cleanText(item.file_name, 200), kind: cleanText(item.artifact_kind, 32) });
      }
    }
    sessionAccess.requireVisible(params.session_id);
    return { artifacts: [...found.values()] };
  }

  function textOf(bytes) {
    if (bytes.length > REMOTE_LIMITS.FILE_READ_MAX_BYTES || bytes.includes(0)) return null;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }

  async function open(actor, params) {
    sessionAccess.requireVisible(params.session_id);
    const answer = await commands.read(params.session_id, params.artifact_id);
    sessionAccess.requireVisible(params.session_id);
    if (answer?.ok !== true) throw remoteError(...(REFUSALS[answer?.error?.reason || answer?.reason] || ['not_reachable', 'artifact']));
    const { bytes, artifact } = answer;
    if (isPrivatePath(artifact.file_name)) throw privateFile();
    const name = cleanText(artifact.file_name, 200);
    const mime = artifact.mime_type;
    const base = { artifact_id: params.artifact_id, title: cleanText(artifact.title, 200), file_name: name, size: bytes.length };
    // Asked again when the phone reads it: the chat may be locked by then (JB-512).
    const stillAllowed = () => sessionAccess.isVisible(params.session_id);
    const staged = (kind, options) => ({ ...base, kind, mime, ...assets.stage(actor, { bytes, name, mime, stillAllowed, ...options }) });
    // `as_file` is Save on the phone: the same bytes, never run or shown.
    if (params.as_file === true) return staged('file');
    if (mime === 'text/html') return staged('page', { page: true });
    if (PICTURES.has(mime)) return staged('image');
    const text = textOf(bytes);
    if (text === null) return { ...base, kind: 'other', mime };
    return { ...base, kind: mime === 'text/markdown' ? 'markdown' : 'text', language: cleanText(artifact.language, 32), text };
  }

  return Object.freeze({ handlers: Object.freeze({ 'artifacts.list': list, 'artifacts.open': open }) });
}

module.exports = { createRemoteArtifactsAdapter };
