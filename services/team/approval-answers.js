'use strict';

// Row 223 Phase 5 on the member client: the answer rules of the collaborative approvals, split out of
// project-answers.js to keep it under its size cap. Three parts:
//   - the parked approvals (an approval that waits durably) and the review mode of a conversation snapshot;
//   - the reviewer a member asked to look at an approval;
//   - the four review fields of the project settings, and the one-line note of an ask.
// Row 223 Phase 6 adds the `collision` record of a pending or parked approval; its `closed` and text rules are shared with
// project-answers-changes.js.
// Every record here is closed: a key it does not name, a wrong type or an over-bound text refuses the whole answer
// (answer-rules.js `fields` would drop an unknown key; `closed` refuses it). Text bounds count code points, as the
// host does, and never spread a string past twice its bound. No state.

const { isId, isSessionId } = require('../../server/team/ids');
const { isPlainObject } = require('../../server/team/member-schema');
const { EXECUTION_MODES, LIMITS, REVIEW_MODES } = require('../../server/team/collab-contract');
const { SNAPSHOT_SOURCES } = require('../../server/team/collab-schemas-work');
const { validateProtectedPath } = require('../../server/team/protected-paths');
const { isCarriedNames } = require('../../server/team/path-segments');
const { isIso } = require('../host/team-chat-schema');
const { BAD, boundedText, count, fields, flag, is, list, nullable, oneOf, optional, record } = require('./answer-rules');

const CONTROL = /\p{Cc}/u;
const LINE_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const PARKED_ID = /^parked_[A-Za-z0-9_-]{1,120}$/u;
const WORD_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_PARKED = 32;

const memberId = is((value) => isId('member', value));
const iso = is(isIso);
const sessionId = is(isSessionId);
const within = (value, max) => value.length <= max * 2 && [...value].length <= max;
const wellFormed = (value) => typeof value.isWellFormed !== 'function' || value.isWellFormed();
// One line of text (no control character, no line or paragraph separator), `min` to `max` code points.
const oneLine = (min, max) => is((value) => typeof value === 'string' && wellFormed(value) && !LINE_CONTROL.test(value)
  && within(value, max) && [...value].length >= min);
// Text with no control character (a summary, a tool name, a path), up to `max` code points.
const plain = (min, max) => is((value) => typeof value === 'string' && wellFormed(value) && !CONTROL.test(value)
  && within(value, max) && [...value].length >= min);
const wordId = is((value) => typeof value === 'string' && WORD_ID.test(value));
const closed = (spec) => (value) => (isPlainObject(value) && Object.keys(value).every((key) => Object.hasOwn(spec, key)) ? fields(value, spec) : BAD);

// The teammate an approval was handed to (server/team/collab-schemas-work.js isReviewer): who, by whom, when, a note.
const REVIEWER = closed({ member_id: memberId, by: memberId, at: iso, note: oneLine(0, LIMITS.ASK_NOTE_MAX_CHARS) });
// Row 223 Phase 6: a waiting write's file another conversation (or Files) changed lately, or another conversation also waits on
// (server/team/project-changes-track.js `collisionFor`). `edited.session_id` is null for an edit made in Files.
const COLLISION = closed({
  path: plain(1, 1024),
  edited: nullable(closed({ session_id: nullable(sessionId), title: nullable(oneLine(1, 120)), source: oneOf(SNAPSHOT_SOURCES),
    prompter_member_id: nullable(memberId), approver_member_id: nullable(memberId), rule: flag, at: iso })),
  pending: nullable(closed({ session_id: sessionId, title: nullable(oneLine(1, 120)) })),
});
// What a parked approval decided so far: null until someone answers.
const DECISION = closed({ verdict: oneOf(['allow', 'deny']), by: memberId, at: iso });
// An approval that waits durably, or whose Allow waits for a team GPU. `decision_revision` is the parked record's id.
const PARKED = closed({
  approval_id: plain(0, 512), decision_revision: is((value) => typeof value === 'string' && PARKED_ID.test(value)),
  stream_id: wordId, call_id: plain(0, 128), tool_name: plain(0, 128), summary: plain(0, 240),
  prompter_member_id: nullable(memberId), requested_reviewer: nullable(REVIEWER), protected_path: nullable(plain(1, 512)),
  state: oneOf(['parked', 'ready_waiting_gpu']), decision: nullable(DECISION), parked_at: iso, expires_at: iso,
  target_path: nullable(plain(1, 1024)), collision: optional(nullable(COLLISION)),
});
const REVIEW = closed({ mode: oneOf(REVIEW_MODES), sole_writer: flag });

/** The snapshot keys this phase adds: `parked_approvals` (default []) and `review` (default null). */
const SNAPSHOT_SPEC = { parked_approvals: optional(list(PARKED, MAX_PARKED)), review: optional(nullable(REVIEW)) };
const withSnapshotDefaults = (checked) => ({ ...checked, parked_approvals: checked.parked_approvals ?? [], review: checked.review ?? null });

// Row 145 E1: what a command approval's card shows besides the command: the folder it runs in (relative to the project; '' or '.' is
// the top folder), the project's mode, the time limit in seconds and the project's protected paths. Closed, as the records above.
const relativeFolder = is((value) => typeof value === 'string' && value.length <= 400 && wellFormed(value) && !CONTROL.test(value)
  && !/^([/\\]|[A-Za-z]:)/u.test(value) && !value.split(/[/\\]/u).includes('..'));
const EXEC = closed({ cwd: relativeFolder, mode: oneOf(['copy', 'synced']),
  limit_seconds: is((value) => Number.isSafeInteger(value) && value >= 1 && value <= 120), protected_paths: list(plain(1, 200), 32) });

/** The keys a pending approval gains. */
const PENDING_SPEC = { requested_reviewer: optional(nullable(REVIEWER)), protected_path: optional(nullable(plain(1, 512))),
  collision: optional(nullable(COLLISION)), exec: optional(EXEC) };

// A project's saved protected paths: at most 32, each a valid protected path (protected-paths.js).
const protectedPaths = list(is((value) => typeof value === 'string' && validateProtectedPath(value).ok), LIMITS.PROTECTED_PATHS_MAX);
// Row 145 E1: a project's command mode and its dependency report (what `team.project.env.prepare` answers and the settings carry).
// The reason is a closed-looking word, never text; a host older than E1 sends neither (`withExecutionDefaults`).
const REASON_WORD = is((value) => typeof value === 'string' && /^[a-z_]{0,100}$/u.test(value));
const DEPS_STATES = Object.freeze(['none', 'running', 'ready', 'stale', 'failed']);
const DEPS = record({ state: oneOf(DEPS_STATES), prepared_at: nullable(count), prepared_by: nullable(boundedText(200)), reason: nullable(REASON_WORD) });
const NO_DEPS = Object.freeze({ state: 'none', prepared_at: null, prepared_by: null, reason: null });
const withExecutionDefaults = (checked) => ({ ...checked, execution_mode: checked.execution_mode ?? 'off', deps: checked.deps ?? { ...NO_DEPS } });

/** The review fields of the project settings document, and (row 145 E1) its command mode and dependency report. */
const SETTINGS_SPEC = {
  review_mode: oneOf(REVIEW_MODES), protected_paths: protectedPaths,
  approval_ttl_ms: is((value) => Number.isSafeInteger(value) && value >= LIMITS.APPROVAL_TTL_MIN_MS && value <= LIMITS.APPROVAL_TTL_MAX_MS),
  default_model: nullable(oneLine(1, 200)),
  carried_names: optional(is(isCarriedNames)), // row 225 wave 4; an older host has none
  execution_mode: optional(oneOf(EXECUTION_MODES)), deps: optional(DEPS), // row 145 E1; an older host has none
};

/** The `teammate_asked` event's two new keys. */
const ASKED_SPEC = { note: optional(oneLine(0, LIMITS.ASK_NOTE_MAX_CHARS)), tagged: optional(is((value) => value === true)) };

module.exports = { ASKED_SPEC, DEPS, DEPS_STATES, PENDING_SPEC, SETTINGS_SPEC, SNAPSHOT_SPEC, closed, iso, memberId, oneLine, plain,
  withExecutionDefaults, withSnapshotDefaults };
