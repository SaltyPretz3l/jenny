'use strict';

// Row 257 checkpoint 1E: a chat's background helpers, listed and stopped by the owner.
// Pure reads of the helper sessions (the type, not the listing, marks a helper) and the runtime's
// durable work; the control service owns the stop capability, the owner-stop record and the bridge.
// Titles are untrusted model output: they are cleaned and clipped here and shown only as text.

const { helperSummaries, helpersOf } = require('./helper-session-list');
const { describeHolder } = require('./managed-sidecar-model-wait');
const { isHelperSession } = require('./session-type');
const { TERMINAL } = require('../session-runtime/terminal-retention-contract');
const { stopReasonOf } = require('../session-runtime/helper-root');

const MAX_LIST = 64;
const MAX_STOP = 64;
const MAX_NAMED = 1024; // helpers named by a project delete
const MAX_ID_CHARS = 256;
// eslint-disable-next-line no-control-regex -- a session id carries no control character.
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS
    && value === value.trim() && !CONTROL_CHAR_RE.test(value);
}

// The unfinished runtime work of a helper session (a helper has exactly one turn), or null. An
// unknown id, an ordinary chat and a finished helper all read as nothing to stop.
function liveHelperWork(backendService, helperSessionId) {
  if (!isHelperSession(backendService?.sessionStore?.peekSessionSummary?.(helperSessionId))) return null;
  const page = backendService?.sessionRuntime?.store?.listSummaries?.({ sessionId: helperSessionId, limit: 100 });
  const live = (Array.isArray(page?.items) ? page.items : []).find((item) => item && !TERMINAL.has(item.status));
  return typeof live?.work_id === 'string' ? live : null;
}

// True when the runtime ended or is ending the helper's work on an owner Stop (the Stop sent through the
// delegate call leaves no record in the control service). Only a cancelled or unfinished work can say so,
// so a finished helper costs no record read.
function stoppedByOwnerInRuntime(backendService, helperSessionId) {
  try {
    const store = backendService.sessionRuntime.store;
    const page = store.listSummaries({ sessionId: helperSessionId, limit: 100 });
    return (Array.isArray(page?.items) ? page.items : []).some((item) => (item?.status === 'cancelled' || !TERMINAL.has(item?.status))
      && stopReasonOf(store.get(item.work_id)) === 'owner_stopped');
  } catch { return false; }
}

// The open runtime work by session, read once: -> Map, or null when the runtime has more open work than one page
// (the caller then reads each helper on its own).
function openWorkBySession(backendService) {
  try {
    const page = backendService.sessionRuntime.store.listRunSummaries({ limit: 100 });
    if (page?.truncated !== false) return null;
    const open = new Map();
    for (const item of page.items || []) if (typeof item?.work_id === 'string' && !open.has(item.session_id)) open.set(item.session_id, item);
    return open;
  } catch { return null; }
}

// Cancels a helper's live work as the owner's Stop. The stop is recorded first, so the helper's report cannot wake
// its parent even if it lands at once, and forgotten when the runtime refuses or throws (nothing was stopped).
// -> { status: 'stopped' | 'stopping' } or { status: 'refused', reason }; rethrows the runtime's error.
function cancelOwnerStopped(backendService, helperSessionId, workId, { recordOwnerStop, forgetOwnerStop }) {
  recordOwnerStop(helperSessionId);
  let result;
  try {
    result = backendService.sessionRuntime.cancel(workId, { reason: 'owner_stopped' });
  } catch (error) {
    forgetOwnerStop(helperSessionId);
    throw error;
  }
  if (result?.status === 'rejected') {
    forgetOwnerStop(helperSessionId);
    return { status: 'refused', reason: String(result.reason || 'rejected').slice(0, 64) };
  }
  return { status: result?.status === 'cancelled' ? 'stopped' : 'stopping' };
}

// The live work's record when it runs in the background (its parent no longer waits on it), else null. A
// foreground helper belongs to its parent's turn: Stop on that turn or on the helper itself ends it, never bulk Stop.
function backgroundRecord(backendService, live) {
  try {
    const runtime = backendService.sessionRuntime;
    const record = runtime.store.get?.(live.work_id);
    return record && runtime.children?.isDetached?.(record) === true ? record : null;
  } catch { return null; }
}

function stateOf(record, live) {
  if (record.control_request?.kind === 'cancel') return 'stopping';
  return ['pending', 'paused'].includes(live.status) ? 'queued' : 'running';
}

// The delegate call a helper came from, as `call|ordinal`, so a chat's own rows can be matched; '' for one the owner started.
function callKeyOf(record) {
  const call = record.input?.request?.runtimeHelper;
  const id = typeof call?.tool_call_id === 'string' ? call.tool_call_id : '';
  return id && Number.isSafeInteger(call.ordinal) ? `${id.slice(0, MAX_ID_CHARS)}|${call.ordinal}` : '';
}

function createBackgroundHelpers({ backendService, stopEnabled = () => false, recordOwnerStop = () => {},
  forgetOwnerStop = () => {}, log = () => {} } = {}) {
  const liveOf = (open, summary) => (open ? open.get(summary.id) || null : liveHelperWork(backendService, summary.id));

  // The chat's background helpers that still have live work, newest first.
  function list({ sessionId } = {}) {
    if (!validId(sessionId)) return { ok: false, reason: 'invalid' };
    const helpers = [];
    const open = openWorkBySession(backendService);
    for (const summary of helpersOf(backendService?.sessionStore, sessionId)) {
      if (helpers.length >= MAX_LIST) break;
      const live = liveOf(open, summary);
      const record = live ? backgroundRecord(backendService, live) : null;
      if (!record) continue;
      helpers.push({ helperSessionId: summary.id, title: describeHolder(backendService, summary.id).holderTitle,
        state: stateOf(record, live), callKey: callKeyOf(record) });
    }
    return { ok: true, helpers };
  }

  function stopOne(sessionId, helperSessionId) {
    const summary = backendService?.sessionStore?.peekSessionSummary?.(helperSessionId);
    if (!isHelperSession(summary) || summary.helper_meta?.parent_session_id !== sessionId) {
      return { helperSessionId, outcome: 'refused', reason: 'not_found' };
    }
    try {
      const live = liveHelperWork(backendService, helperSessionId);
      if (!live) return { helperSessionId, outcome: 'already_finished' };
      if (!backgroundRecord(backendService, live)) return { helperSessionId, outcome: 'refused', reason: 'not_background' };
      const result = cancelOwnerStopped(backendService, helperSessionId, live.work_id, { recordOwnerStop, forgetOwnerStop });
      return result.status === 'refused' ? { helperSessionId, outcome: 'refused', reason: result.reason }
        : { helperSessionId, outcome: result.status };
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.code) ? error.code : 'error';
      log('WARN', 'subagent.background_stop_failed', { helperSessionId, code });
      return { helperSessionId, outcome: 'refused', reason: 'unavailable' };
    }
  }

  // One outcome per id. The capability is checked before any helper is touched.
  function stop({ sessionId, helperSessionIds } = {}) {
    if (!validId(sessionId) || !Array.isArray(helperSessionIds) || helperSessionIds.length < 1
      || helperSessionIds.length > MAX_STOP || !helperSessionIds.every(validId)
      || new Set(helperSessionIds).size !== helperSessionIds.length) return { ok: false, reason: 'invalid' };
    if (!stopEnabled()) {
      return { ok: true, outcomes: helperSessionIds.map((helperSessionId) => ({ helperSessionId, outcome: 'refused', reason: 'disabled' })) };
    }
    return { ok: true, outcomes: helperSessionIds.map((helperSessionId) => stopOne(sessionId, helperSessionId)) };
  }

  // The live work of every helper of a project, cancelled with `reason`. -> how many were asked to stop.
  // The project's helpers, or exactly the named ones (at most MAX_NAMED).
  function cancelForProject(projectId, reason, helperSessionIds = null) {
    const named = Array.isArray(helperSessionIds) ? new Set(helperSessionIds.filter(validId).slice(0, MAX_NAMED)) : null;
    if (named && !named.size) return 0;
    let count = 0;
    const open = openWorkBySession(backendService);
    for (const summary of helperSummaries(backendService?.sessionStore)) {
      if (typeof summary?.id !== 'string' || (named ? !named.has(summary.id) : summary.project_id !== projectId)) continue;
      try {
        const live = liveOf(open, summary);
        if (!live) continue;
        const result = backendService.sessionRuntime.cancel(live.work_id, { reason });
        if (result?.status !== 'rejected') count += 1;
      } catch (error) {
        log('WARN', 'subagent.project_cancel_failed', { code: typeof error?.code === 'string' ? error.code.slice(0, 64) : 'error' });
      }
    }
    return count;
  }

  return { list, stop, cancelForProject };
}

module.exports = { MAX_LIST, MAX_STOP, cancelOwnerStopped, createBackgroundHelpers, liveHelperWork,
  openWorkBySession, stoppedByOwnerInRuntime, validId };
