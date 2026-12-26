'use strict';

// Row 257 Wave 2 checkpoint 2F (plan D16): the owner turns a settled helper into an ordinary chat.
// Owner-only. The one caller is the desktop renderer's `subagentControl.openAsChat` IPC: no model tool, chat messaging,
// Remote Control route or hosted or team host reaches it, and a hosted or team host answers `disabled` here as well.
// Every check is made again from the stores at the moment of the write, never from what the renderer sent, and the
// checks and the write run in one synchronous step. The same session changes type in one store write, so its transcript,
// usage and title carry over; reports already recorded in the parent chat stay there. Nothing is logged but ids.

const { attemptOf, isHelperSession } = require('./session-type');
const { validId } = require('./subagent-background-helpers');
const { hasClosedKeys } = require('./subagent-control-helpers');
const { TERMINAL } = require('../session-runtime/terminal-retention-contract');

const OPEN_KEYS = new Set(['sessionId', 'helperSessionId']);
const MAX_WORK_PAGES = 8; // a helper has one turn; a longer history than this is not read, it refuses
const refuse = (reason) => ({ ok: false, reason });

// The helper session's runtime work summaries, or null when the runtime cannot answer in full.
function workOf(runtime, helperSessionId) {
  const works = [];
  let cursor = null;
  for (let page = 0; page < MAX_WORK_PAGES; page += 1) {
    const read = runtime.store.listSummaries({ sessionId: helperSessionId, limit: 100, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(read?.items)) return null;
    works.push(...read.items);
    cursor = read.next_cursor;
    if (!cursor) return works;
  }
  return null;
}

// True while anything may still run for the helper: unfinished work (queued, running, stopping, paused or needing
// attention), work the runtime still holds open (a live producer), or a turn the store still marks active.
function stillRunning(backendService, works, helperSessionId) {
  return works.some((work) => !TERMINAL.has(work?.status))
    || backendService.sessionRuntime.hasSessionWork?.(helperSessionId) === true
    || Boolean(backendService.sessionStore.peekActiveTurn?.(helperSessionId));
}

// The helper's project still exists and its root is the one the helper's work was bound to. A helper whose work record
// is gone (retention) is checked against its project only.
function projectAvailable(backendService, summary, works) {
  let current;
  try { current = backendService.projectAuthority.captureProject(summary.project_id); } catch { return false; }
  if (!current || current.project_id !== summary.project_id) return false;
  const store = backendService.sessionRuntime.store;
  const read = (workId) => { const found = typeof workId === 'string' ? store.get(workId) : null; return found?.session_id === summary.id ? found : null; };
  const bound = read(summary.helper_meta.helper_id) || read(works[0]?.work_id);
  // Wave 4: a helper bound to a worktree of the project ran with the worktree as its root.
  if (summary.helper_meta.write?.kind === 'worktree') {
    return !bound?.authority || (Boolean(current.root_id) && bound.authority.root_revision === current.root_revision);
  }
  return !bound?.authority || (bound.authority.root_id ?? null) === (current.root_id ?? null);
}

function createOpenAsChat({ backendService, log = () => {}, emit = () => {}, unavailable = () => false, now = Date.now } = {}) {
  // -> { ok: true, chatSessionId } (the helper's own session id) or { ok: false, reason }.
  return function openAsChat(raw) {
    if (unavailable() || backendService?.hostMode === 'server'
      || backendService?.featureFlags?.subagent_unified_runtime !== true) return refuse('disabled');
    if (!hasClosedKeys(raw, OPEN_KEYS) || !validId(raw.sessionId) || !validId(raw.helperSessionId)) return refuse('invalid');
    const { sessionId, helperSessionId } = raw;
    const store = backendService.sessionStore;
    let parent; let helper;
    try { parent = store.peekSessionSummary(sessionId); helper = store.peekSessionSummary(helperSessionId); } catch { return refuse('unavailable'); }
    // An unknown id, an ordinary chat and another chat's helper answer alike.
    if (!parent || isHelperSession(parent) || !isHelperSession(helper) || helper.helper_meta?.parent_session_id !== sessionId) return refuse('not_found');
    let summary;
    try {
      const works = workOf(backendService.sessionRuntime, helperSessionId);
      if (!works) return refuse('unavailable');
      if (stillRunning(backendService, works, helperSessionId)) return refuse('still_running');
      // A follow-up of this helper is being published: its next attempt names this session as its source (JB-313).
      if (backendService.sessionRuntime.children?.continuations?.has(attemptOf(helper)?.helperId)) return refuse('still_running');
      if (!projectAvailable(backendService, helper, works)) return refuse('project_unavailable');
      summary = store.promoteHelperToChat(helperSessionId, {
        promotedFrom: { helper_id: helper.helper_meta.helper_id, origin_session_id: sessionId, promoted_at: new Date(now()).toISOString() },
        lockdown: parent.lockdown === true,
        // A worktree that still holds edits (or was kept) goes with the chat; a settled one is gone.
        dropWorktree: Boolean(helper.helper_write_state?.outcome) && helper.helper_write_state.outcome !== 'kept',
      });
    } catch { summary = null; }
    if (!summary) {
      log('WARN', 'subagent.helper_open_as_chat_failed', { sessionId, helperSessionId });
      return refuse('unavailable');
    }
    log('INFO', 'subagent.helper_opened_as_chat', { sessionId, helperSessionId });
    try { backendService.emitSessionsChanged?.({ session_ids: [helperSessionId, sessionId] }); } catch { /* advisory */ }
    emit({ kind: 'helper_opened_as_chat', sessionId, helperSessionId });
    return { ok: true, chatSessionId: helperSessionId };
  };
}

module.exports = { createOpenAsChat };
