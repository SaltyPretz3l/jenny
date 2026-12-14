'use strict';

// new-test-file: row 223 Phase 7 (C1) adds one team host operation on a project conversation
// (server/team/conversation-lifecycle.js): its status (active, needs review, resolved) and its pin, kept on the session
// record as `team_status` / `team_pinned`. Through the real router on the team project fixture: P has Alice admin,
// Carl writer, Rae reader (a read-only team member); Q has Bob admin; the owner joined neither; Pia is pending.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');

const { validateCommand } = require('../../server/api-contract');
const { readTeamLifecycle, writeTeamLifecycle } = require('../../services/backend/session-team-lifecycle');
const { command, createFixture, createSession } = require('../helpers/command-router-fixture');
const { dataFrames } = require('./helpers/session-scope-fixture');
const { BOUNDED, assertNoNames, reasonOf, setup } = require('./helpers/team-approvals-fixture');
require('./helpers/no-disk-flush').stubForFile();

const STATUS = 'team.project.conversation.status';

function call(s, who, params = {}, { sessionId = s.sP, projectId = s.P, envelope = sessionId } = {}) {
  return s.send(who, STATUS, { project_id: projectId, session_id: sessionId, ...params }, { session_id: envelope });
}
const stored = (s, sessionId = s.sP) => readTeamLifecycle(s.h.backend.sessionStore, sessionId);
const kinds = (s) => s.entries(s.P).map((entry) => entry.kind);
const changes = (response) => dataFrames(response.frames).filter((frame) => frame.event_type === 'session_changed'
  && frame.reason === 'status');

test('a writer pins and marks a chat: the record keeps both, recency stays, the conversation hears a status change', BOUNDED, async (t) => {
  const s = await setup(t);
  const alice = s.h.attach('alice');
  const before = s.h.backend.sessionStore.peekSessionSummary(s.sP).updated_at;
  const pinned = await call(s, 'carl', { pinned: true });
  assert.equal(pinned.ok, true, JSON.stringify(pinned));
  assert.deepEqual([pinned.session_id, pinned.team_status, pinned.team_pinned], [s.sP, 'active', true]);
  const marked = await call(s, 'carl', { status: 'needs_review' });
  assert.deepEqual([marked.team_status, marked.team_pinned], ['needs_review', true]);
  assert.deepEqual(stored(s), { team_status: 'needs_review', team_pinned: true });
  assert.equal(s.h.backend.sessionStore.peekSessionSummary(s.sP).updated_at, before, 'recency is not bumped');
  assert.equal(changes(alice).length, 2);
  assert.equal(changes(alice)[0].session_id, s.sP);
  assert.deepEqual(kinds(s), [], 'a pin and a review mark are not audited');
  // The same values again: nothing is written and nobody is told.
  const again = await call(s, 'alice', { status: 'needs_review', pinned: true });
  assert.equal(again.ok, true);
  assert.equal(changes(alice).length, 2);
  // Unpinning and clearing the mark removes both fields from the record.
  assert.equal((await call(s, 'alice', { status: 'active', pinned: false })).ok, true);
  assert.deepEqual(stored(s), {});
  assert.deepEqual(stored(s, s.sP2), {}, 'another conversation is untouched');
});

test('resolving and reopening are audited with the member and the conversation, before the write', BOUNDED, async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, 'carl', { status: 'resolved' })).ok, true);
  assert.equal((await call(s, 'carl', { status: 'resolved' })).ok, true, 'a repeat changes nothing');
  assert.equal((await call(s, 'alice', { status: 'needs_review' })).ok, true);
  assert.equal((await call(s, 'alice', { status: 'resolved', pinned: true })).ok, true);
  assert.equal((await call(s, 'alice', { status: 'active' })).ok, true);
  const entries = s.entries(s.P);
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.session_id, entry.actor_member_id]), [
    ['conversation_resolved', s.sP, s.member('carl')], ['conversation_reopened', s.sP, s.member('alice')],
    ['conversation_resolved', s.sP, s.member('alice')], ['conversation_reopened', s.sP, s.member('alice')]]);
  assert.ok(entries.every((entry) => entry.detail === null && entry.tool_name === null));
  // An audit log that cannot be written: the status stays.
  const audit = s.h.approvals.audit();
  const append = audit.append;
  audit.append = () => ({ ok: false });
  t.after(() => { audit.append = append; });
  const refused = await call(s, 'carl', { status: 'resolved' });
  assert.equal(reasonOf(refused), 'team_audit_unavailable');
  assert.deepEqual(stored(s), { team_pinned: true });
});

test('the list rows and the snapshot carry the status and the pin when set', BOUNDED, async (t) => {
  const s = await setup(t);
  assert.equal((await call(s, 'carl', { status: 'resolved', pinned: true })).ok, true);
  const listed = (await s.send('rae', 'sessions.list', {})).sessions;
  const row = listed.find((session) => session.session_id === s.sP);
  assert.deepEqual([row.team_status, row.team_pinned], ['resolved', true]);
  const other = listed.find((session) => session.session_id === s.sP2);
  assert.equal(Object.hasOwn(other, 'team_status') || Object.hasOwn(other, 'team_pinned'), false);
  const session = (await s.look('rae', s.sP)).snapshot.session;
  assert.deepEqual([session.team_status, session.team_pinned], ['resolved', true]);
  const plain = (await s.look('rae', s.sP2)).snapshot.session;
  assert.equal(Object.hasOwn(plain, 'team_status') || Object.hasOwn(plain, 'team_pinned'), false);
});

test('a reader, a read-only member, a pending member, a revoked member and a member of another project are refused', BOUNDED, async (t) => {
  const s = await setup(t);
  for (const [who, reason] of [['rae', 'role_forbidden'], ['pia', 'member_pending'], ['bob', 'team_not_found']]) {
    assert.equal(reasonOf(await call(s, who, { pinned: true })), reason, who);
  }
  assert.equal((await s.send('alice', 'team.project.members.add', { project_id: s.P, member_id: s.member('bob'), role: 'reader' })).ok, true);
  assert.equal(reasonOf(await call(s, 'bob', { status: 'resolved' })), 'team_project_read_only', 'a project reader');
  const owner = s.h.seats.owner.member_id;
  assert.equal((await s.h.store.revokeMember({ actorMemberId: owner, memberId: s.member('carl') })).ok, true);
  assert.equal(reasonOf(await call(s, 'carl', { pinned: true })), 'member_revoked');
  assert.deepEqual(stored(s), {}, 'nothing was written');
  assert.deepEqual(kinds(s), []);
  // The owner joined neither project: the row has no owner-any.
  assert.equal(reasonOf(await call(s, 'owner', { pinned: true })), 'team_not_found');
  assert.equal((await call(s, 'alice', { status: 'needs_review' })).ok, true, 'a project admin');
});

test('a wrong project, a mismatched envelope and an unknown conversation read as not existing', BOUNDED, async (t) => {
  const s = await setup(t);
  assert.equal(reasonOf(await call(s, 'alice', { pinned: true }, { projectId: s.Q })), 'team_not_found');
  assert.equal(reasonOf(await call(s, 'alice', { pinned: true }, { envelope: s.sP2 })), 'team_not_found');
  assert.equal(reasonOf(await call(s, 'bob', { pinned: true }, { sessionId: s.sQ, projectId: s.P })), 'team_not_found');
  assert.deepEqual([stored(s), stored(s, s.sP2), stored(s, s.sQ)], [{}, {}, {}]);
});

test('the schema wants a status or a pin, of the closed values', () => {
  const base = { api_version: 1, operation: STATUS, request_id: 'request_1', client_id: 'client_1', boot_epoch: 'boot_1', session_id: 'session_1' };
  const verdict = (params) => validateCommand({ ...base, params: { project_id: 'project_a', session_id: 'session_1', ...params } }).ok;
  assert.equal(verdict({ pinned: true }), true);
  assert.equal(verdict({ status: 'resolved' }), true);
  assert.equal(verdict({ status: 'needs_review', pinned: false }), true);
  for (const bad of [{}, { status: 'done' }, { pinned: 'yes' }, { status: 'active', title: 'x' }, { status: null }]) {
    assert.equal(verdict(bad), false, JSON.stringify(bad));
  }
});

test('the store writer keeps only valid values and the generic update cannot write them', BOUNDED, async (t) => {
  const s = await setup(t);
  const store = s.h.backend.sessionStore;
  assert.equal(writeTeamLifecycle(store, s.sP, { team_status: 'resolved', team_pinned: true }), true);
  store.updateSession(s.sP, { team_status: 'active', team_pinned: false });
  assert.deepEqual(stored(s), { team_status: 'resolved', team_pinned: true });
  assert.equal(writeTeamLifecycle(store, s.sP, { team_status: 'done', team_pinned: 'yes' }), false);
  assert.equal(writeTeamLifecycle(store, 'session_missing', { team_pinned: true }), false);
  assert.deepEqual(stored(s), { team_status: 'resolved', team_pinned: true });
});

test('a single-owner host and a host with collaboration switched off do not answer the operation', BOUNDED, async (t) => {
  const f = createFixture();
  t.after(() => f.close());
  const sessionId = await createSession(f);
  const answer = await f.router.dispatch(command(f.a, STATUS,
    { project_id: 'project_x', session_id: sessionId, pinned: true }, { session_id: sessionId }), f.contextA);
  assert.equal(reasonOf(answer), 'unsupported_operation');
  const saved = process.env.JENNY_ENABLE_TEAM_COLLAB;
  process.env.JENNY_ENABLE_TEAM_COLLAB = '0';
  t.after(() => { if (saved === undefined) delete process.env.JENNY_ENABLE_TEAM_COLLAB; else process.env.JENNY_ENABLE_TEAM_COLLAB = saved; });
  const s = await setup(t);
  assert.equal(reasonOf(await call(s, 'alice', { pinned: true })), 'unsupported_operation');
  assert.deepEqual(stored(s), {});
});

test('no name, title or prompt is in an answer, an event, a log line or the audit file', BOUNDED, async (t) => {
  const s = await setup(t);
  const alice = s.h.attach('alice');
  assert.equal((await call(s, 'carl', { status: 'resolved', pinned: true })).ok, true);
  assert.equal((await call(s, 'carl', { status: 'active' })).ok, true);
  assertNoNames(JSON.stringify(s.answers), 'answers');
  assertNoNames(JSON.stringify(changes(alice)), 'events');
  assertNoNames(s.h.logText(), 'logs');
  assertNoNames(fs.readFileSync(s.h.approvals.audit().filePath, 'utf8'), 'audit file');
});
