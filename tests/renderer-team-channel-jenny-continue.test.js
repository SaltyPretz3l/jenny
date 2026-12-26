'use strict';

// new-test-file: the Continue in Project Chat flow end to end on the real Team tab (project store, channel, thread column and the project tab's
// own page handling). tests/renderer-team-channel-jenny.test.js (at its line cap) drives the module alone with a stubbed openConversation.

const test = require('node:test');
const assert = require('node:assert/strict');
const { openProjects, P1, DOT, OTHER, flush, listAnswer, conversation, project } = require('./helpers/team-project-renderer-host');
const { message, reply, rootMsg, msgId, threadAnswer, type } = require('./helpers/team-settings-harness');

const PROJECT_CHANNEL = 'chan_' + P1;
const ROOT = msgId(2);
const NEW_SESSION = 'sess_' + 'd'.repeat(32);
const notifyOf = () => require('../renderer/team/renderer-team-notify');

const asked = () => reply(4, { channel_id: PROJECT_CHANNEL, author: { kind: 'jenny', member_id: DOT }, text: 'It runs twice.',
  scope_note: { source: 'thread', messages: 2, project_files: false }, served_by: null });

async function openContinue(t) {
  const { h, push } = await openProjects({ answers: {
    chatHistory: (p) => ({ ok: true, messages: p.channel_id === PROJECT_CHANNEL ? [message(1, { channel_id: PROJECT_CHANNEL }), rootMsg({ channel_id: PROJECT_CHANNEL })] : [], has_more: false }),
    chatThread: () => threadAnswer({ root: rootMsg({ channel_id: PROJECT_CHANNEL }), replies: [reply(3, { channel_id: PROJECT_CHANNEL }), asked()] }),
    chatPromote: { ok: true, session_id: NEW_SESSION, message_id: msgId(5), reply_id: msgId(6) },
  } });
  t.after(h.restore);
  h.view.q(`[data-team-channel="${PROJECT_CHANNEL}"]`).click();
  await flush();
  h.view.q(`[data-team-region="timeline"] .team-msg[data-message-id="${ROOT}"]`).querySelector('.team-thread-link, [data-team-msg-action="reply"]').click();
  await flush();
  return { h, push };
}

async function createChat(h) {
  const thread = h.view.q('aside.team-thread');
  thread.querySelector('[data-jenny-act="promote"]').click();
  await flush();
  assert.equal(thread.querySelector('[data-jenny-field="title"]'), null, 'form is mounted in a modal, not inline');
  type(h, 'Palette loads twice', h.modal('[data-jenny-field="title"]'));
  h.modal('[data-step-modal-action="create"]').click();
  await flush();
  assert.equal(h.modal(), null, 'modal closes after promote');
}

test('Continue in Project Chat shows the new Project Chat at once, though the list does not hold it yet', async (t) => {
  const { h, push } = await openContinue(t);
  await createChat(h);
  assert.equal(h.sent('chatPromote').length, 1);
  assert.equal(notifyOf().shownFrame().channelId, 'conv:' + NEW_SESSION, 'the new Project Chat is open, not the channel');
  // The list arrives later and holds it: the chat stays open.
  push({ kind: 'projects', ...listAnswer({ conversations: [conversation(NEW_SESSION, P1, 'Palette loads twice')] }) });
  await flush();
  assert.equal(notifyOf().shownFrame().channelId, 'conv:' + NEW_SESSION);
});

test('when the list already holds the new Project Chat it opens the same way', async (t) => {
  const { h, push } = await openContinue(t);
  push({ kind: 'projects', ...listAnswer({ conversations: [conversation(NEW_SESSION, P1, 'Palette loads twice')] }) });
  await createChat(h);
  assert.equal(notifyOf().shownFrame().channelId, 'conv:' + NEW_SESSION);
});

test('a toast or link for a chat the list does not hold still says it is no longer here (only Continue and a new branch open a chat ahead of the list)', async (t) => {
  await openContinue(t);
  notifyOf().request({ kind: 'conversation', teamId: OTHER, sessionId: NEW_SESSION });
  await flush();
  assert.notEqual(notifyOf().shownFrame().channelId, 'conv:' + NEW_SESSION);
});

test('a branch just made opens although the list does not hold it yet; one of an unknown project still says it is gone', async (t) => {
  await openContinue(t);
  const branch = (projectId) => notifyOf().request({ kind: 'conversation', teamId: OTHER, sessionId: NEW_SESSION, projectId, fresh: true });
  branch('project_nowhere');
  await flush();
  assert.notEqual(notifyOf().shownFrame().channelId, 'conv:' + NEW_SESSION);
  branch(P1);
  await flush();
  assert.equal(notifyOf().shownFrame().channelId, 'conv:' + NEW_SESSION);
});

test('Continue in Project Chat modal closes when the thread is disposed or role drops to reader', async (t) => {
  const { h, push } = await openContinue(t);
  h.view.q('aside.team-thread [data-jenny-act="promote"]').click();
  await flush();
  assert.ok(h.modal('[role="dialog"][aria-modal="true"]'));
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'reader')] }) });
  await flush();
  assert.equal(h.modal(), null, 'auto-closed when writer role is lost');
  push({ kind: 'projects', ...listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }) });
  h.listeners.chat({ team_id: OTHER, type: 'channels' });
  await flush();
  h.view.q('aside.team-thread [data-jenny-act="promote"]').click();
  await flush();
  assert.ok(h.modal('[role="dialog"][aria-modal="true"]'));
  h.view.q('aside.team-thread [data-team-thread-action="close"]').click();
  await flush();
  assert.equal(h.modal(), null, 'closed when thread is disposed');
});
