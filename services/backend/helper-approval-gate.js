'use strict';

// Row 257 Wave 4: what is different about an approval card when a helper asked for it.
//
// Nobody watches a helper's own chat, so its card is stored for the owner at once (row 186), which frees the helper's
// turn and its model slot; a helper its parent turn waits for moves to the background first. A Deny refuses that one
// call and the helper goes on. A helper that edits the project folder itself (D8) asks on its first typed edit, in every
// run mode, and that Allow covers its later typed edits there. A delete, a move and anything else still ask each time.
// Anything missing, unknown or throwing means a person is asked.

const { helpersMayWrite } = require('./helper-worktree-service');
const { attachedParentSession } = require('../session-runtime/helper-root');
const { describeHolder } = require('./managed-sidecar-model-wait');
const { isHelperSession } = require('./session-type');
const { runningWorkForStream } = require('./parked-approval-gate');
const { getTrustedExecutionBinding } = require('./session-execution-authority');

// Rides the resolved event's approval_scope: answered by the owner's earlier Allow, not by a card.
const HELPER_EDIT_SCOPE = 'helper_edits';
const TYPED_EDITS = new Set(['write_file', 'edit_file']);
const SAFETY_MODES = new Set(['normal', 'strict']);
const HELPER_DENIED = 'The user did not allow this call, so it did not run. Do not ask for it again: go on without it, '
  + 'and say in your answer what you left out.';

function helperOf(service, sessionId) {
  try {
    const summary = service?.sessionStore?.peekSessionSummary?.(sessionId);
    return isHelperSession(summary) ? summary : null;
  } catch { return null; }
}

/** Which helper a stored card belongs to, so it is shown in the chat that helper works for; null for any other chat. */
function helperCardOwner(service, sessionId) {
  const summary = helperOf(service, sessionId);
  if (!summary?.helper_meta?.parent_session_id) return null;
  return { parent_session_id: summary.helper_meta.parent_session_id, title: describeHolder(service, sessionId).holderTitle,
    write: summary.helper_meta.write?.kind || '', branch: summary.helper_meta.write?.branch || '' };
}

/** What the model reads after the owner denied one call of this helper, or '' for any other chat. */
const helperDenyGuidance = (service, sessionId) => (helperOf(service, sessionId) ? HELPER_DENIED : '');

/** True when an earlier decision of the owner covers this typed edit, so no card is shown. */
function helperEditApproves(service, { toolName, sessionId, streamId, oneOffOnly = false, sensitive = false, controller = null } = {}) {
  if (!TYPED_EDITS.has(toolName) || oneOffOnly || sensitive || controller?.unattendedPauseRequested === true) return false;
  const summary = helperOf(service, sessionId);
  const write = summary?.helper_meta?.write;
  // JB-342: with "Let helpers edit files" turned off, a helper that is still running asks for each edit again.
  if (!write || !helpersMayWrite(service)) return false;
  try {
    if (!SAFETY_MODES.has(service.configService?.getChatUiState?.()?.safetyMode)) return false;
    if (write.kind === 'shared') return Boolean(summary.helper_write_state?.confirmed_at);
    // An Auto helper in its own worktree: only a turn resumed from a stored card asks for its edits again.
    return summary.run_mode === 'auto' && runningWorkForStream(service, streamId)?.input?.request?.approvalMode === 'auto_run';
  } catch { return false; }
}

const needsFolderConfirmation = (summary, toolName) => TYPED_EDITS.has(toolName)
  && summary?.helper_meta?.write?.kind === 'shared' && !summary.helper_write_state?.confirmed_at;

/** What the first edit's card adds to its reason: the folder, and what Allow covers. '' for any other card. */
function helperCardNote(service, { toolName, sessionId, executionAuthority } = {}) {
  if (!needsFolderConfirmation(helperOf(service, sessionId), toolName)) return '';
  const root = String(getTrustedExecutionBinding(executionAuthority)?.authority?.root_path || '');
  return `This helper edits the project folder itself${root ? ` (${root})` : ''}. Allow covers its other file edits there; deletes and moves still ask.`;
}

/** The owner allowed a call of this helper: the first typed edit in a shared folder confirms the folder. */
function noteHelperAllowed(service, { toolName, sessionId } = {}) {
  if (needsFolderConfirmation(helperOf(service, sessionId), toolName)) service.helperWorktrees?.confirmShared?.(sessionId);
}

/** Whether a helper's card is stored for the owner now. A helper its parent waits for is moved to the background first. */
function helperParksNow(service, { sessionId, streamId } = {}) {
  if (!helperOf(service, sessionId)) return false;
  try {
    const { children, scheduler, store } = service.sessionRuntime;
    const work = runningWorkForStream(service, streamId);
    if (!work) return false;
    if (!attachedParentSession({ store, scheduler, detached: (item) => children.isDetached(item) }, work)) return true;
    return children.detach(work.work_id).status === 'detached';
  } catch { return false; }
}

module.exports = { HELPER_EDIT_SCOPE, helperCardNote, helperCardOwner, helperDenyGuidance, helperEditApproves, helperParksNow, noteHelperAllowed };
