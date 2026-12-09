'use strict';

// Row 223 Phase 5 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.5): how a team project reviews Jenny's changes. Built
// once by team-collab-host.js over the project settings (`policyOf`, project-settings.js). It owns:
// - the review checks on an Allow (`check`): Second Eyes (`review_mode: 'second_eyes'`) refuses the prompter's own
//   Allow of a write (team_second_eyes_self_approval, or team_second_eyes_single_writer while the project has one
//   writer: it stays enforced, never a silent fallback), and an "Always" on a protected path is refused
//   (team_protected_path). A Deny is never refused here.
// - the backend port `teamReview` (services/backend/team-rule-gate.js): under Second Eyes, for a protected path and
//   while the policy cannot be read, no "Always allowed" rule answers an approval; a person is asked. `pausedReason`
//   is what the rules list shows (team-project-rules.js `paused: 'second_eyes'`).
// - who was asked to review a waiting approval (`tag`, `reviewerOf`): in memory while the approval is live, carried into
//   the parked record when it waits durably (team-parked.js).
// - Deny with guidance: the guidance's bounds and the text Jenny reads, labelled with the reviewer's name.
// Synchronous and never throws: any failure reads as the fail-closed answer. Logs carry ids and reason words only.

const { hostFailure } = require('../api-contract');
const { isRuleTool, ruleTarget, writePath } = require('./project-rules-match');
const { protectedVerdict } = require('./protected-paths');
const { LINE_CONTROL, askNoteValid, guidanceValid, safeLabel } = require('./review-text');

const SECOND_EYES = 'second_eyes';
// The changes Second Eyes covers: Jenny's writes, and row 145's commands when they land.
const SECOND_EYES_TOOLS = new Set(['edit_file', 'write_file', 'run_command']);
const REVIEWERS_MAX = 256;
const PATH_LABEL_MAX = 512;
const NAME_MAX = 80;

// The one path value of a write call as the rules read it (project-rules-match.js), or null: a call whose path keys
// differ, or whose path is not text, names no path here, and a protected-path check with no path is protected.
function pathValue(input) {
  const value = writePath(input);
  return typeof value === 'string' ? value : null;
}

/**
 * settings: { policyOf(projectId) } (project-settings.js). writersOf(projectId): the active writers and admins.
 * projectOf(sessionId): the conversation's team project, null for none, undefined when unknown (approvals.projectOf).
 * nameOf(memberId): a display name or null. backend(): the backend, lazily (project roots). platform: path forms.
 */
function createApprovalReview({ settings, writersOf, projectOf, nameOf = () => null, backend = () => null, clock = Date.now,
  platform = process.platform }) {
  if (typeof settings?.policyOf !== 'function' || typeof writersOf !== 'function' || typeof projectOf !== 'function') {
    throw new TypeError('createApprovalReview requires settings, writersOf and projectOf.');
  }
  const requested = new Map();
  const attempt = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

  // `policyOf` never throws and always answers the whole record (`ok: false` with the defaults when unreadable), and
  // `writersOf` answers a count: neither needs a guard here.
  const policy = (projectId) => settings.policyOf(projectId);
  const writers = (projectId) => writersOf(projectId);

  // The root a target is read against: none with project files on (relative paths only), else the project's own.
  function rootOf(projectId) {
    const host = attempt(backend, null);
    if (attempt(() => Boolean(host?.hostRootBoundary), true)) return null;
    return attempt(() => host?.projectService?.get?.(projectId)?.root_path ?? null, null);
  }

  /** The protected path a write call reaches (as the admin typed it, or the call's own path when it has no target). */
  function protectedPathOf(projectId, toolName, input, held = null) {
    if (!isRuleTool(toolName)) return null;
    const read = held || policy(projectId); // read only for a write call
    if (!Array.isArray(read.protected_paths) || read.protected_paths.length === 0) return null;
    const value = pathValue(input);
    const verdict = attempt(() => protectedVerdict(read.protected_paths, value ?? '', { root: rootOf(projectId), platform }),
      { protected: true });
    if (!verdict.protected) return null;
    return safeLabel(verdict.path ?? value ?? '?', PATH_LABEL_MAX).trim() || '?';
  }

  /** The project-relative target of a write call ('a/b.txt'), or null when the matcher cannot compare it. */
  function targetPathOf(projectId, toolName, input) {
    const segments = attempt(() => ruleTarget(toolName, input, { root: rootOf(projectId), platform }), null);
    return Array.isArray(segments) && segments.length > 0 ? segments.join('/') : null;
  }

  /**
   * The review refusal of an answer, or null. `memberId` answers; `prompter` started the turn; `always` is the
   * approval.resolve extra. Second Eyes stays enforced with one writer (the banner says how to change it).
   */
  function check({ projectId, memberId, prompter, toolName, input, approved, always }) {
    if (approved !== true || typeof projectId !== 'string') return null;
    const read = policy(projectId);
    // A policy that cannot be read is taken as the strictest: no self-approval of a write, no Always on a write.
    if (read.ok !== true && ((SECOND_EYES_TOOLS.has(toolName) && prompter && memberId === prompter) || (always !== undefined && isRuleTool(toolName)))) {
      return hostFailure('unavailable', 'team_settings_unavailable');
    }
    if (read.review_mode === SECOND_EYES && SECOND_EYES_TOOLS.has(toolName) && prompter && memberId === prompter) {
      return hostFailure('forbidden', writers(projectId) < 2 ? 'team_second_eyes_single_writer' : 'team_second_eyes_self_approval');
    }
    if (always !== undefined && protectedPathOf(projectId, toolName, input, read)) return hostFailure('conflict', 'team_protected_path');
    return null;
  }

  // The backend port: true when no rule may answer this call (Second Eyes, a protected path, an unreadable policy).
  function blocksRule({ sessionId, toolName, input } = {}) {
    const projectId = attempt(() => projectOf(sessionId), undefined);
    if (typeof projectId !== 'string') return projectId === undefined;
    const read = policy(projectId);
    if (read.ok !== true || read.review_mode === SECOND_EYES) return true;
    return protectedPathOf(projectId, toolName, input, read) !== null;
  }

  const pausedReason = (projectId) => (policy(projectId).review_mode === SECOND_EYES ? SECOND_EYES : null);

  /** The review part of a conversation snapshot: { mode, sole_writer }, or null for a conversation in no project. */
  function reviewOf(projectId, held = null) {
    if (typeof projectId !== 'string') return null;
    const read = held || policy(projectId);
    const strict = read.ok !== true || read.review_mode === SECOND_EYES; // an unreadable policy shows as the strictest
    return { mode: strict ? SECOND_EYES : 'any_writer', sole_writer: writers(projectId) < 2 };
  }

  /** Records who was asked to review a waiting approval; the latest ask wins. */
  function tag({ approvalId, sessionId, memberId, by, note }) {
    requested.delete(approvalId);
    requested.set(approvalId, { sessionId, reviewer: { member_id: memberId, by, at: new Date(clock()).toISOString(), note } });
    while (requested.size > REVIEWERS_MAX) requested.delete(requested.keys().next().value);
  }
  const reviewerOf = (approvalId, sessionId) => {
    const held = requested.get(approvalId);
    return held && held.sessionId === sessionId ? { ...held.reviewer } : null;
  };
  const untag = (approvalId) => { requested.delete(approvalId); };

  /** What Jenny reads for a Deny with guidance: who denied it, as a plain label, then their words. */
  function guidanceText(memberId, guidance) {
    const name = String(attempt(() => nameOf(memberId), null) || 'A teammate').replace(LINE_CONTROL, ' ').slice(0, NAME_MAX);
    return `${name} (a member of this team) denied this tool call and asked you to do this instead:\n${guidance}`;
  }

  /** Hands the backend its port; answers the function that takes it back. */
  function attach(host) {
    const port = Object.freeze({ blocksRule, pausedReason });
    host.teamReview = port;
    return () => { if (host.teamReview === port) delete host.teamReview; };
  }

  return Object.freeze({ check, blocksRule, pausedReason, reviewOf, protectedPathOf, targetPathOf, policy, tag, reviewerOf,
    untag, guidanceText, attach });
}

module.exports = { askNoteValid, createApprovalReview, guidanceValid, safeLabel };
