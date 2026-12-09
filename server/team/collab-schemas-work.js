'use strict';

// Frozen shapes of the work stores of rows 223 and 145 (TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.5, 3.6;
// TEAM_SHARED_EXECUTION_2026-12-07.md 2, 3): the project snapshot manifest behind the Changes tab, the Project Runner
// document (presets and bounded history), an entry of the shared conversation queue and the metadata of a parked
// approval. Pure functions in the style and with the helpers of collab-schemas.js: closed records, `{ ok, reason,
// schema }` results, code-point bounds, no disk, no clock, no logging.
//
// A snapshot manifest holds hashes and sizes only; the pre-change bytes live in the snapshot store beside it. A
// runner command is stored as typed (it runs only in the offline worker); its output tail is untrusted text kept
// for display.

const { isIso, isMessageText, LIMITS: CHAT_LIMITS } = require('../../services/host/team-chat-schema');
const { LIMITS, PARKED_APPROVAL_STATES, REVIEW_MODES, SCHEMA_VERSIONS } = require('./collab-contract');
const {
  checkVersion, closed, fail, isCollabId, isDigest, isLabel, isMemberId, isNullOrIso, isNullOrMember, isProjectId,
  isProjectRelativePath, isSessionId, isToken, verdict,
} = require('./collab-schemas');
const { isCount } = require('./member-schema');

// Phase 6 added `upload`: a single-file upload that replaced a file keeps the file it replaced.
const SNAPSHOT_SOURCES = Object.freeze(['write_file', 'edit_file', 'inline_edit', 'synced_writeback', 'git_checkout',
  'git_revert', 'revert', 'upload']);
const RUNNER_STATUSES = Object.freeze(['succeeded', 'failed', 'timed_out', 'cancelled', 'output_limit', 'unavailable']);
const RUNNER_MODES = Object.freeze(['copy', 'synced']);
const APPROVAL_VERDICTS = Object.freeze(['allow', 'deny']);
const PRESET_NAME_MAX_CHARS = 60;
const COMMAND_MAX_CHARS = 4000;
const OUTPUT_TAIL_MAX_CHARS = 16384;
const TOOL_NAME = /^[a-z0-9_]{1,64}$/u;

const KEYS = Object.freeze({
  snapshots: ['schema_version', 'project_id', 'total_bytes', 'entries'],
  // Phase 6 added `kept` (the store holds what a revert needs), `rule_seq` (the Always-allowed rule that allowed it) and
  // the change's line counts (null when either side is not text or too large to compare).
  snapshot: ['snapshot_id', 'session_id', 'source', 'path', 'existed', 'pre_sha256', 'post_sha256', 'size_bytes',
    'prompter_member_id', 'approver_member_id', 'at', 'reverted', 'kept', 'rule_seq', 'lines_added', 'lines_removed'],
  reverted: ['by', 'at'],
  runner: ['schema_version', 'project_id', 'rev', 'presets', 'history'],
  preset: ['id', 'name', 'command', 'cwd', 'created_by', 'updated_at'],
  run: ['runner_id', 'preset_id', 'command', 'actor', 'mode', 'status', 'exit_code', 'duration_ms', 'changed_files',
    'skipped_protected', 'output_tail', 'at'],
  queue: ['queue_id', 'member_id', 'device_id', 'prompt', 'board_id', 'attachment_ids', 'created_at'],
  // Phase 5 added `parked_id` (row 186's record of the same wait, and the decision revision a member answers it with),
  // `stream_id` and `call_id` (the card's own ids, so an answer names the call it was shown).
  parked: ['approval_id', 'parked_id', 'session_id', 'stream_id', 'call_id', 'project_id', 'prompter_member_id',
    'tool_name', 'target_path', 'target_sha256', 'target_existed', 'requested_reviewer', 'review_mode', 'state',
    'decision', 'parked_at', 'expires_at'],
  reviewer: ['member_id', 'by', 'at', 'note'],
  decision: ['verdict', 'by', 'at', 'guidance_present'],
});

const isNullOrDigest = (value) => value === null || isDigest(value);
// The backend's approval id (`approval_<session>_<stream>_<call>`) and call id are printable words; row 186's parked id.
const isApprovalId = (value) => typeof value === 'string' && /^[!-~]{1,512}$/u.test(value);
const isCallId = (value) => typeof value === 'string' && /^[!-~]{1,128}$/u.test(value);
const isParkedId = (value) => typeof value === 'string' && /^parked_[A-Za-z0-9_-]{1,120}$/u.test(value);

// ---- snapshot manifest ----

function isReverted(value) {
  return value === null || (closed(value, KEYS.reverted) && isMemberId(value.by) && isIso(value.at));
}

const isNullOrCount = (value) => value === null || isCount(value);
const isRuleSeq = (value) => value === null || (Number.isSafeInteger(value) && value > 0);

// `pre_sha256` is null exactly when the file did not exist before the change; `post_sha256` null means the change
// deleted it. A change whose earlier bytes were not kept (too large) holds no bytes; one that created its file keeps
// nothing and can still be reverted (the file is removed).
function isSnapshotEntry(item) {
  return closed(item, KEYS.snapshot) && isCollabId('snap_', item.snapshot_id)
    && (item.session_id === null || isSessionId(item.session_id)) && SNAPSHOT_SOURCES.includes(item.source)
    && isProjectRelativePath(item.path) && typeof item.existed === 'boolean'
    && isNullOrDigest(item.pre_sha256) && (item.pre_sha256 === null) === !item.existed && isNullOrDigest(item.post_sha256)
    && isCount(item.size_bytes) && isNullOrMember(item.prompter_member_id) && isNullOrMember(item.approver_member_id)
    && isIso(item.at) && isReverted(item.reverted) && typeof item.kept === 'boolean' && (item.kept || item.size_bytes === 0)
    && (item.existed || (item.kept && item.size_bytes === 0)) && isRuleSeq(item.rule_seq)
    && isNullOrCount(item.lines_added) && isNullOrCount(item.lines_removed);
}

function emptySnapshotManifest(projectId) {
  return { schema_version: SCHEMA_VERSIONS.project_snapshots, project_id: projectId, total_bytes: 0, entries: [] };
}

// The manifest of one project (STORE_DIRS.project_snapshots): the total is the sum of the entries' sizes and stays
// within SNAPSHOTS_PER_PROJECT_MAX_BYTES.
function validateSnapshotManifest(doc, projectId) {
  const head = checkVersion(doc, SCHEMA_VERSIONS.project_snapshots);
  if (head) return head;
  if (!closed(doc, KEYS.snapshots) || !isProjectId(projectId) || doc.project_id !== projectId || !Array.isArray(doc.entries)
    || doc.entries.length > LIMITS.SNAPSHOT_ENTRIES_MAX) {
    return fail('shape_invalid');
  }
  if (!doc.entries.every(isSnapshotEntry) || new Set(doc.entries.map((item) => item.snapshot_id)).size !== doc.entries.length) {
    return fail('shape_invalid');
  }
  const sum = doc.entries.reduce((total, item) => total + item.size_bytes, 0);
  return verdict(isCount(doc.total_bytes) && doc.total_bytes === sum && doc.total_bytes <= LIMITS.SNAPSHOTS_PER_PROJECT_MAX_BYTES);
}

// ---- runner ----

const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();

// A command: 1 to 4000 code points, well-formed, no NUL. Newlines and tabs are the command's own business.
function isCommand(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= COMMAND_MAX_CHARS * 2 && wellFormed(value)
    && !value.includes('\u0000') && [...value].length <= COMMAND_MAX_CHARS;
}

const isCwd = (value) => value === '' || isProjectRelativePath(value);

function isPreset(item) {
  return closed(item, KEYS.preset) && isCollabId('pre_', item.id) && isLabel(item.name, 1, PRESET_NAME_MAX_CHARS)
    && isCommand(item.command) && isCwd(item.cwd) && isMemberId(item.created_by) && isIso(item.updated_at);
}

function isTail(value) {
  return typeof value === 'string' && value.length <= OUTPUT_TAIL_MAX_CHARS * 2 && wellFormed(value)
    && [...value].length <= OUTPUT_TAIL_MAX_CHARS;
}

function isRun(item) {
  return closed(item, KEYS.run) && isCollabId('run_', item.runner_id) && (item.preset_id === null || isCollabId('pre_', item.preset_id))
    && isCommand(item.command) && isMemberId(item.actor) && RUNNER_MODES.includes(item.mode)
    && RUNNER_STATUSES.includes(item.status) && (item.exit_code === null || Number.isSafeInteger(item.exit_code))
    && isCount(item.duration_ms) && isCount(item.changed_files) && isCount(item.skipped_protected) && isTail(item.output_tail)
    && isIso(item.at);
}

function emptyRunnerDoc(projectId) {
  return { schema_version: SCHEMA_VERSIONS.project_runner, project_id: projectId, rev: 0, presets: [], history: [] };
}

// The runner of one project (STORE_DIRS.project_runner): at most RUNNER_PRESETS_MAX presets with names unique
// ignoring case, and the last RUNNER_HISTORY_MAX runs.
function validateRunnerDoc(doc, projectId) {
  const head = checkVersion(doc, SCHEMA_VERSIONS.project_runner);
  if (head) return head;
  if (!closed(doc, KEYS.runner) || !isProjectId(projectId) || doc.project_id !== projectId || !isCount(doc.rev)) {
    return fail('shape_invalid');
  }
  const { presets, history } = doc;
  if (!Array.isArray(presets) || presets.length > LIMITS.RUNNER_PRESETS_MAX) return fail('shape_invalid');
  if (!Array.isArray(history) || history.length > LIMITS.RUNNER_HISTORY_MAX) return fail('shape_invalid');
  if (!presets.every(isPreset) || !history.every(isRun)) return fail('shape_invalid');
  const names = presets.map((item) => item.name.toLowerCase());
  return verdict(new Set(names).size === names.length && new Set(presets.map((item) => item.id)).size === presets.length
    && new Set(history.map((item) => item.runner_id)).size === history.length);
}

// ---- queue entry ----

// One queued prompt of a shared conversation: an attachment id is a chat attachment (`att_`) or a session
// attachment, and both fit the token rule.
function validateQueueEntry(entry) {
  if (!closed(entry, KEYS.queue)) return fail('shape_invalid');
  const ids = entry.attachment_ids;
  return verdict(isCollabId('q_', entry.queue_id) && isMemberId(entry.member_id) && isToken(entry.device_id)
    && isMessageText(entry.prompt)
    && [...entry.prompt].length <= LIMITS.MESSAGE_MAX_CHARS && (entry.board_id === null || isToken(entry.board_id))
    && Array.isArray(ids) && ids.length <= CHAT_LIMITS.ATTACHMENTS_MAX && ids.every(isToken) && new Set(ids).size === ids.length
    && isIso(entry.created_at));
}

// ---- parked approval ----

function isReviewer(value) {
  return value === null || (closed(value, KEYS.reviewer) && isMemberId(value.member_id) && isMemberId(value.by)
    && isIso(value.at) && isLabel(value.note, 0, LIMITS.ASK_NOTE_MAX_CHARS));
}

function isDecision(value) {
  return closed(value, KEYS.decision) && APPROVAL_VERDICTS.includes(value.verdict) && isMemberId(value.by)
    && isIso(value.at) && typeof value.guidance_present === 'boolean';
}

// A target is a file the approval would write or edit: `target_existed` and the hash follow whether it was there
// when the approval was asked. A call with no file has no path, no hash and no existed flag.
function isTarget(meta) {
  if (meta.target_path === null) return meta.target_sha256 === null && meta.target_existed === null;
  if (!isProjectRelativePath(meta.target_path) || typeof meta.target_existed !== 'boolean') return false;
  return meta.target_existed ? isDigest(meta.target_sha256) : meta.target_sha256 === null;
}

// The metadata a parked approval keeps (row 223 3.5): enough to rebind a decision to the same call and to check the
// target has not changed. `decision` is set exactly when the answer is waiting for a GPU or has been resumed.
function validateParkedApprovalMeta(meta) {
  if (!closed(meta, KEYS.parked)) return fail('shape_invalid');
  const answered = meta.state === 'ready_waiting_gpu' || meta.state === 'resumed';
  return verdict(isApprovalId(meta.approval_id) && isParkedId(meta.parked_id) && isSessionId(meta.session_id)
    && isToken(meta.stream_id) && isCallId(meta.call_id) && isProjectId(meta.project_id)
    && isMemberId(meta.prompter_member_id) && typeof meta.tool_name === 'string' && TOOL_NAME.test(meta.tool_name)
    && isTarget(meta) && isReviewer(meta.requested_reviewer) && REVIEW_MODES.includes(meta.review_mode)
    && PARKED_APPROVAL_STATES.includes(meta.state) && (meta.decision === null ? !answered : answered && isDecision(meta.decision))
    && isNullOrIso(meta.parked_at) && isIso(meta.expires_at));
}

module.exports = {
  RUNNER_STATUSES,
  SNAPSHOT_SOURCES,
  emptyRunnerDoc,
  emptySnapshotManifest,
  validateParkedApprovalMeta,
  validateQueueEntry,
  validateRunnerDoc,
  validateSnapshotManifest,
};
