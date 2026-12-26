'use strict';

// new-test-file: tests/server/team-project-audit.test.js is at its 600-line cap. Row 223 Phase 5: the review policy and
// approval target kinds, and the optional guidance count on a decided approval (server/team/project-audit.js). Row 223
// Phase 6: a revert and an inline save, the actor and a byte count only.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createFixture } = require('./helpers/team-store-fixture');
const { PROJECT_AUDIT_FILE, PROJECT_AUDIT_KIND_RULES, ProjectAudit } = require('../../server/team/project-audit');

const P = 'project_p1';
const SESSION = 'sess_1800000000000_aaaaaaaaaaaa';
const ACTOR = 'member_actorXXXXXXXXXXXXXX';
const PROMPTER = 'member_prompterXXXXXXXXXXX';

const POLICY = Object.freeze({ rev: 3, second_eyes: 1, protected_paths: 2, approval_ttl_minutes: 90, default_model: 0, carried: 0 });
const policyEntry = (overrides = {}) => ({ kind: 'review_policy_changed', project_id: P, session_id: null, actor_member_id: ACTOR,
  prompter_member_id: null, tool_name: null, decision: null, detail: { ...POLICY }, ...overrides });
const targetEntry = (overrides = {}) => ({ kind: 'approval_target_changed', project_id: P, session_id: SESSION,
  actor_member_id: ACTOR, prompter_member_id: PROMPTER, tool_name: 'write_file', decision: null, detail: null, ...overrides });
const decidedEntry = (overrides = {}) => ({ kind: 'approval_decided', project_id: P, session_id: SESSION, actor_member_id: ACTOR,
  prompter_member_id: PROMPTER, tool_name: 'write_file', decision: 'denied', detail: null, ...overrides });

function openAudit(t) {
  const fx = createFixture(t);
  const file = path.join(fx.dir, PROJECT_AUDIT_FILE);
  return { audit: new ProjectAudit({ filePath: file, clock: fx.clock, logger: fx.logger }), file };
}
const readAll = (audit) => audit.read({ projectId: P, limit: 100 }).entries;

test('review_policy_changed: the actor and six numbers, no conversation, tool or decision', (t) => {
  const { audit } = openAudit(t);
  assert.deepEqual(audit.append(policyEntry()), { ok: true, seq: 1 });
  assert.deepEqual(readAll(audit)[0].detail, POLICY);
  assert.deepEqual(readAll(audit)[0].kind, 'review_policy_changed');
  const broken = [{ session_id: SESSION }, { prompter_member_id: PROMPTER }, { tool_name: 'write_file' }, { decision: 'approved' },
    { board_id: 'board_1' }, { actor_member_id: null }, { detail: null }, { detail: { ...POLICY, extra: 1 } },
    { detail: { rev: 1, second_eyes: 1, protected_paths: 2, approval_ttl_minutes: 90 } },
    { detail: { ...POLICY, default_model: 'qwen' } }, { detail: { ...POLICY, protected_paths: -1 } },
    { detail: { ...POLICY, approval_ttl_minutes: 1.5 } }, { approval_id: 'a:b:c' }, { call_id: 'call_1' }, { plan_decision: 'accepted' }];
  for (const overrides of broken) {
    assert.throws(() => audit.append(policyEntry(overrides)), TypeError, JSON.stringify(overrides));
  }
  assert.equal(readAll(audit).length, 1, 'refused entries write nothing');
});

test('approval_target_changed: a decided-approval shape with no decision, optional ids, no detail', (t) => {
  const { audit } = openAudit(t);
  assert.deepEqual(audit.append(targetEntry()), { ok: true, seq: 1 });
  assert.deepEqual(audit.append(targetEntry({ approval_id: 'sess:stream:call_1', call_id: 'call_1' })), { ok: true, seq: 2 });
  assert.deepEqual(audit.append(targetEntry({ approval_id: 'sess:stream:call_1' })), { ok: true, seq: 3 });
  const [first, second] = readAll(audit);
  assert.deepEqual([first.approval_id, first.call_id, first.decision, first.detail], [null, null, null, null]);
  assert.deepEqual([second.approval_id, second.call_id], ['sess:stream:call_1', 'call_1']);
  const broken = [{ session_id: null }, { actor_member_id: null }, { prompter_member_id: null }, { tool_name: null },
    { tool_name: 'Write File' }, { decision: 'approved' }, { board_id: 'board_1' }, { detail: { ref_seq: 1 } },
    { detail: { guidance_chars: 3 } }, { approval_id: 'has space' }, { call_id: '' }, { plan_decision: 'accepted' }];
  for (const overrides of broken) {
    assert.throws(() => audit.append(targetEntry(overrides)), TypeError, JSON.stringify(overrides));
  }
  assert.equal(readAll(audit).length, 3);
});

test('approval_decided may carry a guidance length and still reads back; every other detail on it is refused', (t) => {
  const { audit } = openAudit(t);
  assert.deepEqual(audit.append(decidedEntry()), { ok: true, seq: 1 });
  assert.deepEqual(audit.append(decidedEntry({ detail: { guidance_chars: 120 } })), { ok: true, seq: 2 });
  assert.deepEqual(audit.append(decidedEntry({ detail: { guidance_chars: 800 }, approval_id: 'a:b:c', call_id: 'c' })),
    { ok: true, seq: 3 });
  assert.deepEqual(readAll(audit).map((entry) => entry.detail), [null, { guidance_chars: 120 }, { guidance_chars: 800 }]);
  const broken = [{ detail: { guidance_chars: 0 } }, { detail: { guidance_chars: -1 } }, { detail: { guidance_chars: 1.5 } },
    { detail: { guidance_chars: '5' } }, { detail: { guidance_chars: 5, extra: 1 } }, { detail: {} }, { detail: { ref_seq: 1 } },
    { detail: { guidance_chars: Number.MAX_SAFE_INTEGER + 1 } }, { detail: { guidance_text: 'no' } }];
  for (const overrides of broken) {
    assert.throws(() => audit.append(decidedEntry(overrides)), TypeError, JSON.stringify(overrides));
  }
  assert.equal(readAll(audit).length, 3);
});

test('approval_not_applied and the other kinds keep their exact detail rule', (t) => {
  const { audit } = openAudit(t);
  audit.append(decidedEntry());
  const notApplied = (detail) => ({ ...decidedEntry({ detail }), kind: 'approval_not_applied' });
  assert.deepEqual(audit.append(notApplied({ ref_seq: 1 })), { ok: true, seq: 2 });
  for (const detail of [null, { guidance_chars: 4 }, { ref_seq: 1, guidance_chars: 4 }]) {
    assert.throws(() => audit.append(notApplied(detail)), TypeError, JSON.stringify(detail));
  }
  const expired = { kind: 'approval_expired', project_id: P, session_id: SESSION, actor_member_id: null,
    prompter_member_id: PROMPTER, tool_name: 'edit_file', decision: null, detail: null };
  assert.throws(() => audit.append({ ...expired, detail: { guidance_chars: 4 } }), TypeError);
  assert.equal(PROJECT_AUDIT_KIND_RULES.approval_not_applied.detail_optional, undefined);
  assert.equal(PROJECT_AUDIT_KIND_RULES.approval_decided.detail_optional, true);
});

test('a file written with the new kinds is read again by a new store', (t) => {
  const fx = createFixture(t);
  const file = path.join(fx.dir, PROJECT_AUDIT_FILE);
  const first = new ProjectAudit({ filePath: file, clock: fx.clock, logger: fx.logger });
  first.append(policyEntry());
  first.append(targetEntry());
  first.append(decidedEntry({ detail: { guidance_chars: 9 } }));
  const again = new ProjectAudit({ filePath: file, clock: fx.clock, logger: fx.logger });
  assert.deepEqual(again.read({ projectId: P }).entries.map((entry) => entry.kind),
    ['review_policy_changed', 'approval_target_changed', 'approval_decided']);
  assert.deepEqual(again.append(policyEntry()), { ok: true, seq: 4 });
});

test('file_reverted and file_edited_inline: the actor and a byte count, nothing else', (t) => {
  const { audit } = openAudit(t);
  for (const kind of ['file_reverted', 'file_edited_inline']) {
    const entry = (overrides = {}) => ({ kind, project_id: P, session_id: null, actor_member_id: ACTOR, prompter_member_id: null,
      tool_name: null, decision: null, detail: { bytes: 12 }, ...overrides });
    assert.equal(audit.append(entry()).ok, true, kind);
    const broken = [{ session_id: SESSION }, { actor_member_id: null }, { prompter_member_id: PROMPTER }, { tool_name: 'write_file' },
      { decision: 'approved' }, { detail: null }, { detail: { bytes: 1, path: 'a.txt' } }, { detail: { bytes: -1 } }];
    for (const overrides of broken) assert.throws(() => audit.append(entry(overrides)), TypeError, `${kind} ${JSON.stringify(overrides)}`);
  }
  assert.deepEqual(readAll(audit).map((item) => [item.kind, item.detail.bytes]), [['file_reverted', 12], ['file_edited_inline', 12]]);
  assert.deepEqual(Object.keys(PROJECT_AUDIT_KIND_RULES.file_reverted.detail), ['0']);
});

// Row 145 E1 (schema 5): a project's execution mode and a dependency prepare's start and finish, numbers only.
const execEntry = (kind, detail, overrides = {}) => ({ kind, project_id: P, session_id: null, actor_member_id: ACTOR,
  prompter_member_id: null, tool_name: null, decision: null, detail, ...overrides });

test('execution_mode_changed and env_prepare_started/finished: the actor and bounded numbers, nothing else', (t) => {
  const { audit } = openAudit(t);
  for (const mode of [0, 1, 2]) assert.equal(audit.append(execEntry('execution_mode_changed', { mode })).ok, true, String(mode));
  assert.equal(audit.append(execEntry('env_prepare_started', null)).ok, true);
  assert.equal(audit.append(execEntry('env_prepare_finished', { ok: 1, duration_ms: 42_000, manifests: 2 })).ok, true);
  assert.equal(audit.append(execEntry('env_prepare_finished', { ok: 0, duration_ms: 0, manifests: 0 })).ok, true);
  const broken = [['execution_mode_changed', { mode: 3 }], ['execution_mode_changed', { mode: 'copy' }], ['execution_mode_changed', null],
    ['execution_mode_changed', { mode: 1, rev: 2 }], ['env_prepare_started', { manifests: 1 }], ['env_prepare_finished', null],
    ['env_prepare_finished', { ok: 2, duration_ms: 1, manifests: 1 }], ['env_prepare_finished', { ok: 1, duration_ms: -1, manifests: 1 }],
    ['env_prepare_finished', { ok: 1, duration_ms: 1, manifests: 1, command: 1 }]];
  for (const [kind, detail] of broken) assert.throws(() => audit.append(execEntry(kind, detail)), TypeError, `${kind} ${JSON.stringify(detail)}`);
  for (const overrides of [{ actor_member_id: null }, { session_id: SESSION }, { tool_name: 'run_command' }, { prompter_member_id: PROMPTER }]) {
    assert.throws(() => audit.append(execEntry('env_prepare_started', null, overrides)), TypeError, JSON.stringify(overrides));
  }
  assert.deepEqual(readAll(audit).map((entry) => entry.kind), ['execution_mode_changed', 'execution_mode_changed', 'execution_mode_changed',
    'env_prepare_started', 'env_prepare_finished', 'env_prepare_finished']);
});

// Row 272 (schema 6): a ticket deleted, restored, or a suggestion of Jenny's accepted. The number only.
test('ticket kinds: the actor and the ticket number; an accepted suggestion also names its prompter', (t) => {
  const { audit } = openAudit(t);
  for (const kind of ['ticket_deleted', 'ticket_restored']) {
    assert.equal(audit.append(execEntry(kind, { ticket: 14 })).ok, true, kind);
    for (const overrides of [{ actor_member_id: null }, { session_id: SESSION }, { prompter_member_id: PROMPTER }]) {
      assert.throws(() => audit.append(execEntry(kind, { ticket: 14 }, overrides)), TypeError, `${kind} ${JSON.stringify(overrides)}`);
    }
    for (const detail of [null, { ticket: 'Login' }, { ticket: 1, title: 1 }]) assert.throws(() => audit.append(execEntry(kind, detail)), TypeError);
  }
  const accepted = (overrides) => audit.append(execEntry('ticket_suggestion_accepted', { ticket: 14 }, overrides));
  assert.equal(accepted({ prompter_member_id: PROMPTER, session_id: SESSION }).ok, true);
  assert.equal(accepted({ prompter_member_id: PROMPTER }).ok, true, 'from a channel: no conversation');
  assert.throws(() => accepted({}), TypeError);
});

test('an older file opens and is written as schema 7; a file holding a kind newer than its schema is refused and kept', (t) => {
  const { audit, file } = openAudit(t);
  audit.append(policyEntry());
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...doc, schema_version: 4 }));
  const older = new ProjectAudit({ filePath: file });
  assert.deepEqual(older.read({ projectId: P }).entries.map((entry) => entry.kind), ['review_policy_changed']);
  assert.deepEqual(older.append(execEntry('execution_mode_changed', { mode: 1 })), { ok: true, seq: 2 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schema_version, 7);
  const bytes = JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), schema_version: 4 });
  fs.writeFileSync(file, bytes);
  const refused = new ProjectAudit({ filePath: file });
  assert.equal(refused.append(policyEntry()).ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  // Schema 5 (row 145): what it holds stays, and a ticket kind is not one of its.
  fs.writeFileSync(file, bytes.replace('"schema_version":4', '"schema_version":5'));
  assert.deepEqual(new ProjectAudit({ filePath: file }).append(execEntry('ticket_deleted', { ticket: 1 })), { ok: true, seq: 3 });
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), schema_version: 5 }));
  assert.equal(new ProjectAudit({ filePath: file }).append(policyEntry()).ok, false);
  // Schema 6: the same for a question a member dismissed (JB-594).
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), schema_version: 6 }));
  assert.deepEqual(new ProjectAudit({ filePath: file }).append(execEntry('question_declined', null, { session_id: SESSION, call_id: 'call_1' })), { ok: true, seq: 4 });
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), schema_version: 6 }));
  assert.equal(new ProjectAudit({ filePath: file }).append(policyEntry()).ok, false);
});