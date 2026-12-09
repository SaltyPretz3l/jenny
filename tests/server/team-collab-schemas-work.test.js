'use strict';

// new-test-file: row 223 / 145's frozen validators for the snapshot manifest, the runner document, the shared queue
// entry and the parked-approval metadata (server/team/collab-schemas-work.js), a new surface; the brain, policy and
// thread validators are in team-collab-schemas.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const contract = require('../../server/team/collab-contract');
const { newCollabId } = require('../../server/team/collab-schemas');
const work = require('../../server/team/collab-schemas-work');

const { LIMITS } = contract;
const PROJECT = 'project_alpha';
const MEMBER = 'member_alice';
const OTHER = 'member_bob';
const T1 = '2026-12-07T10:00:00.000Z';
const T2 = '2026-12-07T11:00:00.000Z';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const id = (prefix, n) => newCollabId(prefix, 1_800_000_000_000 + n, () => Buffer.alloc(10, n));
const has = (result, ok) => assert.equal(result.ok, ok, JSON.stringify(result));

test('the closed lists are frozen', () => {
  assert.deepEqual([...work.SNAPSHOT_SOURCES], ['write_file', 'edit_file', 'inline_edit', 'synced_writeback',
    'git_checkout', 'git_revert', 'revert', 'upload']);
  assert.deepEqual([...work.RUNNER_STATUSES], ['succeeded', 'failed', 'timed_out', 'cancelled', 'output_limit', 'unavailable']);
  assert.ok(Object.isFrozen(work.SNAPSHOT_SOURCES) && Object.isFrozen(work.RUNNER_STATUSES));
});

// ---- snapshot manifest ----

const entry = (n = 1, extra = {}) => ({
  snapshot_id: id('snap_', n), session_id: 'sess_one', source: 'write_file', path: `src/file${n}.js`, existed: true,
  pre_sha256: SHA_A, post_sha256: SHA_B, size_bytes: 100, prompter_member_id: MEMBER, approver_member_id: OTHER,
  at: T1, reverted: null, kept: true, rule_seq: null, lines_added: null, lines_removed: null, ...extra,
});
const manifest = (entries = [entry(1), entry(2, { existed: false, pre_sha256: null, session_id: null, size_bytes: 0,
  reverted: { by: OTHER, at: T2 }, source: 'revert' })]) => ({
  schema_version: 1, project_id: PROJECT, total_bytes: entries.reduce((sum, e) => sum + e.size_bytes, 0), entries,
});

test('an empty and a filled snapshot manifest validate', () => {
  has(work.validateSnapshotManifest(work.emptySnapshotManifest(PROJECT), PROJECT), true);
  has(work.validateSnapshotManifest(manifest(), PROJECT), true);
  has(work.validateSnapshotManifest(manifest([entry(1, { post_sha256: null, prompter_member_id: null,
    approver_member_id: null })]), PROJECT), true);
  // Phase 6: a change whose earlier bytes were too large to keep, one a rule allowed, with its line counts.
  has(work.validateSnapshotManifest(manifest([entry(1, { kept: false, size_bytes: 0, rule_seq: 3, lines_added: 4,
    lines_removed: 0, source: 'upload' })]), PROJECT), true);
});

test('a snapshot manifest refuses its wrong version as schema and every shape rule', () => {
  assert.deepEqual(work.validateSnapshotManifest({ ...manifest(), schema_version: 2 }, PROJECT),
    { ok: false, reason: 'unsupported_schema', schema: true });
  const at = (mutate) => { const doc = manifest(); mutate(doc); return work.validateSnapshotManifest(doc, PROJECT); };
  for (const mutate of [
    (d) => { d.extra = 1; },
    (d) => { d.project_id = 'project_other'; },
    (d) => { d.total_bytes += 1; },
    (d) => { d.entries[0].extra = 1; },
    (d) => { d.entries[0].snapshot_id = 'snap_x'; },
    (d) => { d.entries[1].snapshot_id = d.entries[0].snapshot_id; },
    (d) => { d.entries[0].session_id = 'conv_1'; },
    (d) => { d.entries[0].source = 'rm_rf'; },
    (d) => { d.entries[0].path = '../x'; },
    (d) => { d.entries[0].path = '/abs/x'; },
    (d) => { d.entries[0].path = 'a//b'; },
    (d) => { d.entries[0].path = './a'; },
    (d) => { d.entries[0].path = '.git/config'; },
    (d) => { d.entries[0].path = 'GIT~1/x'; },
    (d) => { d.entries[0].path = ''; },
    (d) => { d.entries[0].existed = 'yes'; },
    (d) => { d.entries[0].pre_sha256 = null; },
    (d) => { d.entries[1].pre_sha256 = SHA_A; },
    (d) => { d.entries[0].pre_sha256 = 'A'.repeat(64); },
    (d) => { d.entries[0].post_sha256 = 'abc'; },
    (d) => { d.entries[0].size_bytes = -1; },
    (d) => { d.entries[0].size_bytes = 1.5; },
    (d) => { d.entries[0].prompter_member_id = 'alice'; },
    (d) => { d.entries[0].approver_member_id = undefined; },
    (d) => { d.entries[0].at = 'yesterday'; },
    (d) => { d.entries[1].reverted = { by: OTHER }; },
    (d) => { d.entries[1].reverted = { by: 'bob', at: T2 }; },
    (d) => { delete d.entries[0].kept; },
    (d) => { d.entries[0].kept = false; },
    (d) => { d.entries[1].kept = false; },
    (d) => { d.entries[1].size_bytes = 5; d.total_bytes += 5; },
    (d) => { d.entries[0].rule_seq = 0; },
    (d) => { d.entries[0].rule_seq = '3'; },
    (d) => { d.entries[0].lines_added = -1; },
    (d) => { d.entries[0].lines_removed = 1.5; },
  ]) assert.equal(at(mutate).ok, false, mutate.toString());
});

test('a snapshot manifest holds its byte cap, and the total must be the sum', () => {
  const cap = LIMITS.SNAPSHOTS_PER_PROJECT_MAX_BYTES;
  const filled = (...sizes) => manifest(sizes.map((size, n) => entry(n + 1, { size_bytes: size })));
  has(work.validateSnapshotManifest(filled(cap), PROJECT), true);
  has(work.validateSnapshotManifest(filled(cap - 1, 1), PROJECT), true);
  has(work.validateSnapshotManifest(filled(cap, 1), PROJECT), false);
  const doc = manifest();
  doc.total_bytes = cap + 1;
  doc.entries = [entry(1, { size_bytes: cap + 1 })];
  has(work.validateSnapshotManifest(doc, PROJECT), false);
});

test('a snapshot manifest holds its entry count cap', () => {
  const many = (count) => manifest(Array.from({ length: count }, (_, n) => entry(n + 1, { size_bytes: 1 })));
  has(work.validateSnapshotManifest(many(LIMITS.SNAPSHOT_ENTRIES_MAX), PROJECT), true);
  has(work.validateSnapshotManifest(many(LIMITS.SNAPSHOT_ENTRIES_MAX + 1), PROJECT), false);
});

// ---- runner ----

const preset = (n = 1, extra = {}) => ({ id: id('pre_', n), name: `Preset ${n}`, command: 'npm test', cwd: '',
  created_by: MEMBER, updated_at: T1, ...extra });
const run = (n = 1, extra = {}) => ({ runner_id: id('run_', n), preset_id: id('pre_', 1), command: 'npm test', actor: MEMBER,
  mode: 'copy', status: 'succeeded', exit_code: 0, duration_ms: 1200, changed_files: 2, skipped_protected: 1,
  output_tail: 'ok\n', at: T1, ...extra });
const runner = () => ({ ...work.emptyRunnerDoc(PROJECT), rev: 3, presets: [preset(1), preset(2, { cwd: 'packages/app' })],
  history: [run(1), run(2, { preset_id: null, status: 'timed_out', exit_code: null, mode: 'synced' })] });

test('an empty and a filled runner document validate', () => {
  has(work.validateRunnerDoc(work.emptyRunnerDoc(PROJECT), PROJECT), true);
  has(work.validateRunnerDoc(runner(), PROJECT), true);
  for (const status of work.RUNNER_STATUSES) {
    const doc = runner();
    doc.history[0].status = status;
    has(work.validateRunnerDoc(doc, PROJECT), true);
  }
});

test('a runner document refuses its wrong version as schema and every shape rule', () => {
  assert.deepEqual(work.validateRunnerDoc({ ...runner(), schema_version: 3 }, PROJECT),
    { ok: false, reason: 'unsupported_schema', schema: true });
  const at = (mutate) => { const doc = runner(); mutate(doc); return work.validateRunnerDoc(doc, PROJECT); };
  for (const mutate of [
    (d) => { d.extra = 1; },
    (d) => { d.project_id = 'project_other'; },
    (d) => { d.rev = -1; },
    (d) => { d.presets[0].extra = 1; },
    (d) => { d.presets[0].id = 'pre_x'; },
    (d) => { d.presets[1].id = d.presets[0].id; },
    (d) => { d.presets[0].name = ''; },
    (d) => { d.presets[0].name = 'a\nb'; },
    (d) => { d.presets[0].name = 'x'.repeat(61); },
    (d) => { d.presets[1].name = 'PRESET 1'; },
    (d) => { d.presets[0].command = ''; },
    (d) => { d.presets[0].command = 'a'.repeat(4001); },
    (d) => { d.presets[0].command = 'a\u0000b'; },
    (d) => { d.presets[0].command = 'lone\ud800'; },
    (d) => { d.presets[0].cwd = '../up'; },
    (d) => { d.presets[0].cwd = '/abs'; },
    (d) => { d.presets[0].cwd = '.hidden'; },
    (d) => { d.presets[0].created_by = 'alice'; },
    (d) => { d.presets[0].updated_at = 'now'; },
    (d) => { d.history[0].extra = 1; },
    (d) => { d.history[0].runner_id = 'run_x'; },
    (d) => { d.history[1].runner_id = d.history[0].runner_id; },
    (d) => { d.history[0].preset_id = 'preset_1'; },
    (d) => { d.history[0].command = ''; },
    (d) => { d.history[0].actor = 'alice'; },
    (d) => { d.history[0].mode = 'off'; },
    (d) => { d.history[0].status = 'weird'; },
    (d) => { d.history[0].exit_code = 1.5; },
    (d) => { d.history[0].exit_code = '0'; },
    (d) => { d.history[0].duration_ms = -1; },
    (d) => { d.history[0].changed_files = 1.5; },
    (d) => { d.history[0].skipped_protected = -1; },
    (d) => { d.history[0].output_tail = 5; },
    (d) => { d.history[0].output_tail = 'a'.repeat(16385); },
    (d) => { d.history[0].output_tail = 'lone\ud800'; },
    (d) => { d.history[0].at = 'now'; },
  ]) assert.equal(at(mutate).ok, false, mutate.toString());
});

test('a runner document holds its list, command and output bounds', () => {
  const at = (mutate) => { const doc = runner(); mutate(doc); return work.validateRunnerDoc(doc, PROJECT); };
  has(at((d) => { d.presets[0].command = 'a'.repeat(4000); }), true);
  has(at((d) => { d.presets[0].command = '\u{1F600}'.repeat(4000); }), true);
  has(at((d) => { d.presets[0].name = 'x'.repeat(60); }), true);
  has(at((d) => { d.history[0].output_tail = 'a'.repeat(16384); }), true);
  has(at((d) => { d.history[0].exit_code = -1; }), true);
  has(at((d) => { d.presets = Array.from({ length: LIMITS.RUNNER_PRESETS_MAX }, (_, n) => preset(n + 1)); }), true);
  has(at((d) => { d.presets = Array.from({ length: LIMITS.RUNNER_PRESETS_MAX + 1 }, (_, n) => preset(n + 1)); }), false);
  has(at((d) => { d.history = Array.from({ length: LIMITS.RUNNER_HISTORY_MAX }, (_, n) => run(n + 1)); }), true);
  has(at((d) => { d.history = Array.from({ length: LIMITS.RUNNER_HISTORY_MAX + 1 }, (_, n) => run(n + 1)); }), false);
});

// ---- queue entry ----

const queued = (extra = {}) => ({ queue_id: id('q_', 1), member_id: MEMBER, device_id: 'device_a1', prompt: 'Please add tests.', board_id: null,
  attachment_ids: [], created_at: T1, ...extra });

test('a queue entry validates and is closed', () => {
  has(work.validateQueueEntry(queued()), true);
  has(work.validateQueueEntry(queued({ board_id: 'board_1-a', attachment_ids: [`att_${'0'.repeat(26)}`, 'sessatt-1'] })), true);
  for (const patch of [{ extra: 1 }, { queue_id: 'q_x' }, { member_id: 'alice' }, { prompt: '' }, { prompt: '   ' },
    { prompt: 'x'.repeat(LIMITS.MESSAGE_MAX_CHARS + 1) }, { prompt: 'a\u0000' }, { board_id: '' }, { board_id: 'a b' },
    { board_id: 'x'.repeat(129) }, { attachment_ids: 'x' }, { attachment_ids: ['a b'] }, { attachment_ids: ['a', 'a'] },
    { attachment_ids: Array.from({ length: 9 }, (_, n) => `a${n}`) }, { created_at: 'now' }, { device_id: '' }, { device_id: 'a b' }]) {
    has(work.validateQueueEntry(queued(patch)), false);
  }
  has(work.validateQueueEntry(queued({ prompt: 'x'.repeat(LIMITS.MESSAGE_MAX_CHARS) })), true);
  has(work.validateQueueEntry(queued({ attachment_ids: Array.from({ length: 8 }, (_, n) => `a${n}`) })), true);
  const missing = queued();
  delete missing.board_id;
  has(work.validateQueueEntry(missing), false);
  has(work.validateQueueEntry(null), false);
  has(work.validateQueueEntry([]), false);
});

// ---- parked approval ----

const parked = (extra = {}) => ({ approval_id: 'appr-1_a', parked_id: 'parked_0d6f2c1e-1b2a-4c3d-9e8f-0a1b2c3d4e5f',
  session_id: 'sess_one', stream_id: 'stream_1', call_id: 'call:1', project_id: PROJECT,
  prompter_member_id: MEMBER, tool_name: 'write_file', target_path: 'docs/a.md', target_sha256: SHA_A, target_existed: true,
  requested_reviewer: null, review_mode: 'second_eyes', state: 'parked', decision: null, parked_at: T1, expires_at: T2,
  ...extra });
const decided = { verdict: 'allow', by: OTHER, at: T2, guidance_present: true };

test('parked-approval metadata validates in every state with the decision rule', () => {
  for (const state of contract.PARKED_APPROVAL_STATES) {
    const needsDecision = state === 'ready_waiting_gpu' || state === 'resumed';
    has(work.validateParkedApprovalMeta(parked({ state, decision: needsDecision ? decided : null })), true);
    has(work.validateParkedApprovalMeta(parked({ state, decision: needsDecision ? null : decided })), false);
  }
  has(work.validateParkedApprovalMeta(parked({ state: 'resumed', decision: { ...decided, verdict: 'deny', guidance_present: false } })), true);
  has(work.validateParkedApprovalMeta(parked({ state: 'live', parked_at: null })), true);
});

test('parked-approval metadata names its row 186 record and the card it was shown (Phase 5)', () => {
  has(work.validateParkedApprovalMeta(parked({ parked_id: 'pk_1' })), false);
  has(work.validateParkedApprovalMeta(parked({ stream_id: 'has space' })), false);
  has(work.validateParkedApprovalMeta(parked({ call_id: '' })), false);
  has(work.validateParkedApprovalMeta(parked({ approval_id: 'approval_sess_one_stream_1_call:1/x' })), true);
  const { call_id: _call, ...missing } = parked();
  has(work.validateParkedApprovalMeta(missing), false);
});

test('parked-approval metadata holds its target rules', () => {
  has(work.validateParkedApprovalMeta(parked({ target_path: null, target_sha256: null, target_existed: null })), true);
  has(work.validateParkedApprovalMeta(parked({ target_sha256: null, target_existed: false })), true);
  has(work.validateParkedApprovalMeta(parked({ target_path: null })), false);
  has(work.validateParkedApprovalMeta(parked({ target_path: null, target_sha256: null })), false);
  has(work.validateParkedApprovalMeta(parked({ target_path: null, target_sha256: null, target_existed: false })), false);
  has(work.validateParkedApprovalMeta(parked({ target_sha256: null })), false, 'an existing target needs its hash');
  has(work.validateParkedApprovalMeta(parked({ target_existed: false })), false, 'a new file has no hash');
  has(work.validateParkedApprovalMeta(parked({ target_existed: null })), false);
  has(work.validateParkedApprovalMeta(parked({ target_path: '../x' })), false);
  has(work.validateParkedApprovalMeta(parked({ target_path: '.env' })), false);
  has(work.validateParkedApprovalMeta(parked({ target_sha256: 'xyz' })), false);
});

test('parked-approval metadata is closed and holds its other field rules', () => {
  const reviewer = { member_id: OTHER, by: MEMBER, at: T1, note: 'Please look' };
  has(work.validateParkedApprovalMeta(parked({ requested_reviewer: reviewer })), true);
  has(work.validateParkedApprovalMeta(parked({ requested_reviewer: { ...reviewer, note: '' } })), true);
  has(work.validateParkedApprovalMeta(parked({ requested_reviewer: { ...reviewer, note: 'n'.repeat(LIMITS.ASK_NOTE_MAX_CHARS) } })), true);
  for (const patch of [
    { extra: 1 }, { approval_id: '' }, { approval_id: 'a b' }, { approval_id: 'a'.repeat(513) }, { session_id: 'conv' },
    { project_id: 'proj' }, { prompter_member_id: 'alice' }, { tool_name: '' }, { tool_name: 'Write-File' },
    { tool_name: 'a'.repeat(65) }, { review_mode: 'nobody' }, { state: 'done' }, { parked_at: 'x' },
    { expires_at: null }, { expires_at: 'x' },
    { requested_reviewer: { ...reviewer, note: 'a\nb' } },
    { requested_reviewer: { ...reviewer, note: 'n'.repeat(LIMITS.ASK_NOTE_MAX_CHARS + 1) } },
    { requested_reviewer: { ...reviewer, extra: 1 } },
    { requested_reviewer: { ...reviewer, member_id: 'bob' } },
    { requested_reviewer: { ...reviewer, at: 'x' } },
    { state: 'resumed', decision: { ...decided, verdict: 'maybe' } },
    { state: 'resumed', decision: { ...decided, guidance_present: 'yes' } },
    { state: 'resumed', decision: { ...decided, by: 'bob' } },
    { state: 'resumed', decision: { ...decided, extra: 1 } },
  ]) has(work.validateParkedApprovalMeta(parked(patch)), false);
  has(work.validateParkedApprovalMeta(null), false);
  assert.equal(work.validateParkedApprovalMeta(parked({ extra: 1 })).reason, 'shape_invalid');
});
