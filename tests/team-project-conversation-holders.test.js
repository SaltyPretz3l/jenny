'use strict';

// new-test-file: tests/team-project-conversations.test.js is at its 600-line cap. JB-004: Desktop's window and
// Remote Control's phones hold an open Team conversation apart, so one letting go never closes the other's.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createProjectConversations } = require('../services/team/project-conversations');
const { fakeTimers, projectTeam } = require('./helpers/team-project-client-host');

const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'sess_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const snapshot = (sessionId) => ({ ok: true, snapshot: { cursor: 1,
  session: { session_id: sessionId, title: 'T', revision: 'boot:1', plan_mode: false }, messages: [], message_count: 0,
  has_more: false, active_turn: null, pending_approvals: [], pending_questions: [] } });

function setup() {
  const timers = fakeTimers();
  const pushes = [];
  const manager = { command: async (operation, _params, { envelope = {} } = {}) => (operation === 'sessions.snapshot'
    ? snapshot(envelope.session_id) : { ok: true, viewing: true, viewers: [] }) };
  const conv = createProjectConversations({ manager, teamId: 'team_a', online: () => true, timers,
    push: (payload) => pushes.push(payload) });
  return { conv, timers, pushes };
}

const REMOTE = { holder: 'remote' };

test('a phone letting go keeps Desktop\'s open conversation, its view timer and its pushes', async () => {
  const { conv, timers, pushes } = setup();
  assert.equal((await conv.call('conversationOpen', { session_id: SESSION })).ok, true);
  assert.equal((await conv.call('conversationOpen', { session_id: SESSION }, REMOTE)).ok, true);
  assert.deepEqual(await conv.call('conversationClose', { session_id: SESSION }, REMOTE), { ok: true });
  assert.equal(conv.isOpen(SESSION), true);
  assert.equal(timers.size(), 1);
  assert.equal(pushes.some((p) => p.kind === 'closed'), false);
  assert.deepEqual(await conv.call('conversationClose', { session_id: SESSION }), { ok: true });
  assert.deepEqual([conv.isOpen(SESSION), timers.size()], [false, 0]);
  conv.stop();
});

test('Desktop letting go keeps a phone\'s open conversation', async () => {
  const { conv, timers } = setup();
  await conv.call('conversationOpen', { session_id: SESSION }, REMOTE);
  await conv.call('conversationOpen', { session_id: SESSION });
  await conv.call('conversationClose', { session_id: SESSION });
  assert.deepEqual([conv.isOpen(SESSION), timers.size()], [true, 1]);
  await conv.call('conversationClose', { session_id: SESSION }, REMOTE);
  assert.equal(conv.isOpen(SESSION), false);
  conv.stop();
});

test('a renderer reload (close-all) lets go of Desktop\'s conversations only', async () => {
  const { conv } = setup();
  await conv.call('conversationOpen', { session_id: SESSION });
  await conv.call('conversationOpen', { session_id: OTHER }, REMOTE);
  await conv.call('conversationOpen', { session_id: OTHER });
  assert.deepEqual(await conv.call('conversationCloseAll', {}), { ok: true });
  assert.equal(conv.isOpen(SESSION), false);
  assert.equal(conv.isOpen(OTHER), true, 'the phone still holds it');
  conv.stop();
});

test('a close from a holder that never opened it changes nothing; an unknown holder name counts as Desktop', async () => {
  const { conv } = setup();
  await conv.call('conversationOpen', { session_id: SESSION }, REMOTE);
  await conv.call('conversationClose', { session_id: SESSION }, { holder: 'something-else' });
  assert.equal(conv.isOpen(SESSION), true);
  await conv.call('conversationClose', { session_id: SESSION }, REMOTE);
  assert.equal(conv.isOpen(SESSION), false);
  conv.stop();
});

test('the Team service carries the remote holder through the project dispatch', async (t) => {
  const { writer, teamId, projectId } = await projectTeam(t);
  const made = await writer.call('conversationCreate', { team_id: teamId, project_id: projectId });
  const ids = { team_id: teamId, session_id: made.session.session_id };
  const service = writer.service;
  assert.ok((await service.handle('conversationOpen', ids)).ok);
  assert.ok((await service.handle('conversationOpen', ids, REMOTE)).ok);
  assert.ok((await service.handle('conversationClose', ids, REMOTE)).ok);
  assert.equal(service.projectResources().conversations, 1);
  assert.ok((await service.handle('conversationClose', ids)).ok);
  assert.equal(service.projectResources().conversations, 0);
});
