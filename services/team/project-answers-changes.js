'use strict';

// Row 223 Phase 6 on the member client: the closed answers of the Changes tab's three host operations, split out of
// project-answers.js to keep it under its size cap. Every record is closed (approval-answers.js `closed`): a key it
// does not name, a wrong type or an over-bound text refuses the whole answer, never trimmed. Text bounds count code
// points as the host does. The list answers one of two shapes, a page of changes or one change with its diff; the
// shapes may not mix (`answerShape`). No state.

const { SNAPSHOT_SOURCES } = require('../../server/team/collab-schemas-work');
const { isSessionId } = require('../../server/team/ids');
const { MAX_DIFF_HUNKS, MAX_DIFF_LINES, MAX_DIFF_LINE_CHARS } = require('../tools/structured-diff');
const { closed, iso, memberId, oneLine, plain } = require('./approval-answers');
const { count, flag, is, list, nullable, oneOf, optional } = require('./answer-rules');
const { isSnapshotId, isSha } = require('./ipc-methods-changes');

const MAX_PAGE = 100;
const LINE_MARKS = new Set([' ', '+', '-']);

const snapshotId = is(isSnapshotId);
const sessionId = is(isSessionId);

// One change as the Changes tab lists it (server/team/project-changes.js `itemOf`).
const CHANGE = closed({
  snapshot_id: snapshotId, session_id: nullable(sessionId), session_title: nullable(oneLine(1, 120)), source: oneOf(SNAPSHOT_SOURCES),
  path: plain(1, 1024), status: oneOf(['created', 'modified']), prompter_member_id: nullable(memberId),
  approver_member_id: nullable(memberId), rule: flag, at: iso, reverted: nullable(closed({ by: memberId, at: iso })),
  lines_added: nullable(count), lines_removed: nullable(count),
  revert: nullable(oneOf(['reverted', 'not_kept', 'newer', 'changed', 'cleared', 'pending'])),
});

// A diff line: a context, added or removed line, its first character the mark; at most the structured diff's line bound.
// Or the marker after a last line with no line break (services/execution/sandbox-change-review.js NO_NEWLINE_MARKER).
const NO_NEWLINE = '\\ No newline at end of file';
const diffLine = is((value) => typeof value === 'string' && (value === NO_NEWLINE || (value.length >= 1
  && value.length <= MAX_DIFF_LINE_CHARS + 1 && LINE_MARKS.has(value[0]))));
const HUNK = closed({ oldStart: count, oldLines: count, newStart: count, newLines: count, lines: list(diffLine, MAX_DIFF_LINES) });
const DIFF = closed({ additions: count, deletions: count, hunks: list(HUNK, MAX_DIFF_HUNKS) });
const DIFF_REASON = oneOf(['cleared', 'too_large', 'unknown', 'binary']);

/** The list answer's two shapes side by side: every key optional, `answerShape` holds that exactly one shape is whole. */
const LIST_SPEC = {
  changes: optional(list(CHANGE, MAX_PAGE)), more: optional(flag), total_bytes: optional(count),
  change: optional(CHANGE), diff: optional(nullable(DIFF)), diff_reason: optional(nullable(DIFF_REASON)),
};

/** Whether `checked` (a list answer through LIST_SPEC) is a whole page or a whole single change, and not both. */
function answerShape(checked) {
  const has = (key) => checked[key] !== undefined;
  if (has('changes')) return has('more') && has('total_bytes') && !has('change') && !has('diff') && !has('diff_reason');
  if (!has('change') || has('more') || has('total_bytes')) return false;
  return has('diff') && has('diff_reason') && (checked.diff === null) === (checked.diff_reason !== null);
}

/** Host operation -> the fields of its success answer (without `ok`). */
const CHANGES_ANSWERS = Object.freeze({
  'team.project.changes.list': LIST_SPEC,
  'team.project.changes.revert': { snapshot_id: nullable(snapshotId) },
  'team.project.files.write': { sha256: is(isSha), size: count, snapshot_id: nullable(snapshotId) },
});

module.exports = { CHANGES_ANSWERS, answerShape };
