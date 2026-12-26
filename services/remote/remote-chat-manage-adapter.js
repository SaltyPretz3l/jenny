'use strict';

// Naming, filing and deleting a personal chat from a phone with Full control (row 277, G6 and G10). BackendService
// stays the owner of every chat: each command is the call Desktop's own chat menu makes, followed by the "these chats
// changed" push, since Desktop's window otherwise learns only of its own changes.
//
// Desktop's Undo of a delete lives in its window, before the delete is sent. Here the wait is on the PC, so it holds
// when the phone goes to sleep: the chat is hidden from every phone at once, and is deleted when the wait ends, unless
// it was used meanwhile or Remote Control stopped. Whatever is unsure keeps the chat.
const { remoteError, isRemoteError } = require('./remote-errors');
const { projectSessionRow, cleanText } = require('./remote-snapshot-projector');
const { MIB } = require('./remote-limits');
const { NO_AUTHORITY, WIDENS_AUTO } = require('./remote-authority');
const { isBusyOrUnknown } = require('./remote-session-access');
const { forkSessionWithArtifacts } = require('../backend/session-branching');
const { exportSession } = require('../backend/session-export-import');

const UNDO_MS = 6000;
const EXPORT_MAX_BYTES = 16 * MIB;
const FILE_NAME_MAX = 60;

function createRemoteChatManageAdapter({
  backendService, sessionAccess,
  // Runs a change that hides a chat, so every phone hears that the chat is gone.
  hideAround = (_sessionId, change) => change(),
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
  // Test seams: the two calls that are functions of their own rather than the backend's.
  fork = forkSessionWithArtifacts, exportChat = exportSession,
} = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the chat adapter needs the backend and session access');
  const deleting = new Map(); // session id -> timer

  const changed = (sessionId) => backendService.emitSessionsChanged?.({ session_ids: [sessionId] });
  const isPrimary = (summary) => summary.session_role === 'primary';

  function row(summary) {
    const projected = projectSessionRow(summary, { isRunning: busy(summary.id) });
    if (!projected) throw remoteError('not_reachable', 'backend');
    return { session: projected };
  }

  const busy = (sessionId) => isBusyOrUnknown(backendService, sessionId, now());

  async function ask(run) {
    try { return await run(); } catch (err) {
      if (isRemoteError(err)) throw err;
      throw remoteError('not_reachable', 'backend');
    }
  }

  async function rename(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    const title = cleanText(params.title, 120).replace(/\s+/g, ' ').trim();
    if (!title) throw remoteError('invalid_request', 'bad_params');
    const answer = await ask(() => backendService.renameSession(id, title));
    if (!answer?.data) throw remoteError('not_reachable', 'backend');
    changed(id);
    return row(sessionAccess.requireVisible(id));
  }

  async function setMeta(sessionId, meta) {
    const updated = await ask(() => backendService.setSessionMeta(sessionId, meta));
    if (!updated || updated.ok === false) throw remoteError('not_reachable', 'backend');
    changed(sessionId);
  }

  async function pin(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    await setMeta(id, { pinned: params.on });
    return row(sessionAccess.requireVisible(id));
  }

  async function archive(_actor, params) {
    const summary = params.on ? sessionAccess.requireVisible(params.session_id) : sessionAccess.requirePersonal(params.session_id);
    if (params.on && isPrimary(summary)) throw remoteError('invalid_request', 'primary_chat');
    await setMeta(summary.id, { archived_at: params.on ? new Date(now()).toISOString() : null });
    return { archived: params.on };
  }

  function keep(sessionId) {
    clearTimer(deleting.get(sessionId));
    deleting.delete(sessionId);
    sessionAccess.stay(sessionId);
    changed(sessionId);
  }

  // What the delete itself would refuse a few seconds later, when nobody is looking any more.
  function isWaiting(sessionId) {
    try {
      return Boolean(backendService.sessionStore.getSession(sessionId)?.pending_question_batch)
        || backendService.sessionRuntime?.hasSessionWork?.(sessionId) === true;
    } catch { return true; }
  }

  function remove(_actor, params) {
    const summary = sessionAccess.requirePersonal(params.session_id);
    if (isPrimary(summary)) throw remoteError('invalid_request', 'primary_chat');
    if (busy(summary.id)) throw remoteError('session_busy');
    if (isWaiting(summary.id)) throw remoteError('session_busy', 'waiting');
    const { id, updated_at: expectedUpdatedAt } = summary;
    const timer = setTimer(() => { void finish(id, expectedUpdatedAt); }, UNDO_MS);
    timer?.unref?.();
    deleting.set(id, timer);
    hideAround(id, () => sessionAccess.leave(id));
    return { undo_ms: UNDO_MS };
  }

  // Only while it is as idle as when it was deleted: a chat written to since then is wanted.
  async function finish(sessionId, expectedUpdatedAt) {
    deleting.delete(sessionId);
    let result = null;
    try { result = await backendService.deleteSession(sessionId, { onlyIfIdle: true, expectedUpdatedAt }); } catch { /* kept */ }
    sessionAccess.stay(sessionId);
    if (result?.deleted !== true) {
      backendService._emitServiceLog?.('WARN', 'remote.chat.delete_refused', { sessionId, reason: String(result?.reason || 'failed').slice(0, 64) });
    }
    changed(sessionId);
  }

  function undoRemove(_actor, params) {
    if (!deleting.has(params.session_id)) throw remoteError('not_found');
    keep(params.session_id);
    return { kept: true };
  }

  async function move(_actor, params, { authority = NO_AUTHORITY } = {}) {
    const { id, run_mode: runMode } = sessionAccess.requireVisible(params.session_id);
    if (runMode === 'auto') authority.demand(WIDENS_AUTO);
    const projects = backendService.projectApplicationService;
    if (typeof projects?.assignSessionProject !== 'function') throw remoteError('not_reachable', 'backend');
    const answer = await ask(() => projects.assignSessionProject({ project_id: params.project_id, session_id: id }));
    if (answer?.ok !== true) {
      if (answer?.error?.reason === 'session_busy') throw remoteError('session_busy');
      throw remoteError('invalid_request', 'cannot_move');
    }
    changed(id);
    return row(sessionAccess.requireVisible(id));
  }

  async function branch(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    if (busy(id)) throw remoteError('session_busy');
    const made = await ask(() => fork(backendService.sessionStore, id, params.message_id, { artifactService: backendService.artifactService }));
    if (!made?.id) throw remoteError('invalid_request', 'cannot_branch');
    changed(made.id);
    return row(sessionAccess.requireVisible(made.id));
  }

  async function copyOf(_actor, params) {
    const { id, title } = sessionAccess.requireVisible(params.session_id);
    const text = await ask(() => exportChat(backendService.sessionStore, id, backendService.attachmentAssetStore, {
      includeMemory: backendService.featureFlags?.memory_v2_enabled === true, service: backendService,
    }));
    if (typeof text !== 'string') throw remoteError('not_reachable', 'backend');
    if (Buffer.byteLength(text, 'utf8') > EXPORT_MAX_BYTES) throw remoteError('payload_too_large', 'chat_too_big');
    // The chat may have been locked down while it was read.
    sessionAccess.requireVisible(id);
    const name = cleanText(title, FILE_NAME_MAX).replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '');
    return { file_name: `${name || 'Jenny chat'}.json`, text };
  }

  // Remote Control stops: every chat that waits is kept.
  function dispose() {
    for (const sessionId of [...deleting.keys()]) keep(sessionId);
  }

  const handlers = Object.freeze({
    'chats.rename': rename,
    'chats.pin': pin,
    'chats.archive': archive,
    'chats.delete': remove,
    'chats.delete_undo': undoRemove,
    'chats.move': move,
    'chats.branch': branch,
    'chats.export': copyOf,
  });
  return Object.freeze({ handlers, dispose });
}

module.exports = { createRemoteChatManageAdapter, UNDO_MS };
