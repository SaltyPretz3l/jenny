'use strict';

/* services/backend/helper-merge-tool-gate.js - which turns are offered `propose_helper_merge` (row 286 slice C).
 *
 * The tool puts a Merge card in the chat for a writing helper's edits. A turn has it where a helper may write, or where
 * one of the chat's helpers has edits that wait: never a helper itself, a Plan or read-only chat, a chat in lockdown, a
 * hosted app, or a turn sent from a paired phone. The tool checks again when it is called (the phone apart: the sidecar enforces the denied list), and only the owner's click
 * merges. Anything that cannot be read hides it (fail closed). */

const { isSessionOfflineLockdownActive } = require('./session-lockdown-gate');
const { isHelperSession } = require('./session-type');

const PROPOSE_HELPER_MERGE = 'propose_helper_merge';
const READ_ONLY_MODES = new Set(['plan', 'propose']);

function mergeProposalsOffered(service, { sessionId, session, remoteDevice = false } = {}) {
  try {
    if (remoteDevice || service.hostMode === 'server' || service.featureFlags?.subagent_merge_proposals !== true) return false;
    if (!session || isHelperSession(session) || session.plan_mode === true || READ_ONLY_MODES.has(session.run_mode)) return false;
    if (isSessionOfflineLockdownActive(service.featureFlags, session)) return false;
    if (service.helperWorktrees.offered()) return true;
    return require('../chat-proposal-helper-merge').waitingHelpers(service, sessionId || session.id).length > 0;
  } catch (_error) {
    return false;
  }
}

function withHelperMergeGate(service, target, toolPreferences) {
  if (mergeProposalsOffered(service, target)) return toolPreferences;
  const base = toolPreferences && typeof toolPreferences === 'object' && !Array.isArray(toolPreferences) ? toolPreferences : {};
  const disabled = Array.isArray(base.disabled_tools) ? base.disabled_tools : [];
  if (disabled.includes(PROPOSE_HELPER_MERGE)) return toolPreferences;
  return { ...base, disabled_tools: [...disabled, PROPOSE_HELPER_MERGE].sort() };
}

module.exports = { mergeProposalsOffered, withHelperMergeGate };
