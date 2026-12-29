'use strict';

// What a phone is told about a Team Project Chat message: that it was edited, and whose PC ran a finished reply.
// new-test-file: remote-team-proxy.test.js would pass 600 lines.

const assert = require('node:assert/strict');
const test = require('node:test');

const projection = require('../../services/remote/remote-team-projection');

const ctx = { names: new Map([['member_me', 'Me'], ['member_ana', 'Ana']]), me: 'member_me', role: 'writer', teamRole: 'member', sessionId: 'sess_1', projectId: 'project_p' };
const row = (id, role, extra = {}) => ({ id, role, content: `text ${id}`, turn_id: 't1', timestamp: '', ...extra });
const read = (messages, extra = {}) => projection.projectSnapshot({ messages, ...extra }, ctx).messages;

test('an edited prompt or teammate message is marked; a deleted or malformed mark is not', () => {
  const rows = read([
    row('u1', 'user', { prompt_edited_at: '2026-12-25T10:00:00Z' }),
    row('u2', 'user', { prompt_edited_at: 5 }),
    row('a1', 'assistant', { prompt_edited_at: '2026-12-25T10:00:00Z' }),
    row('m1', 'user', { kind: 'team_message', edited_at: '2026-12-25T10:00:00Z' }),
    row('m2', 'user', { kind: 'team_message', edited_at: '2026-12-25T10:00:00Z', deleted: { by: 'member_ana' } }),
  ]);
  assert.deepEqual(rows.map((r) => r.edited), [true, undefined, undefined, true, undefined]);
});

test('a side-thread reply keeps its edited mark', () => {
  const reply = (id, edited) => ({ id, author: { member_id: 'member_ana' }, text: 'x', edited_at: edited });
  const view = projection.threadView({ root_id: 'u1', replies: [reply('r1', '2026-12-25T10:00:00Z'), reply('r2', null), reply('r3', 7)] }, ctx.names);
  assert.deepEqual(view.replies.map((r) => r.edited), [true, undefined, undefined]);
});

test('the last reply of a finished turn says who ran it, by name and never by member id', () => {
  const ran = (member) => read([row('u1', 'user'), row('a1', 'assistant', { served_by: member }), row('a2', 'assistant', { served_by: member })]).map((r) => r.ran_on);
  assert.deepEqual(ran('member_ana'), [undefined, undefined, { name: 'Ana', mine: false }]);
  assert.deepEqual(ran('member_me')[2], { name: 'Me', mine: true });
  assert.deepEqual(ran('member_gone')[2], { name: '', mine: false });
  for (const bad of ['<img>', 7, null, undefined]) assert.deepEqual(ran(bad), [undefined, undefined, undefined], String(bad));
});

test('a turn that is still running says nothing yet', () => {
  const messages = [row('a1', 'assistant', { served_by: 'member_ana' })];
  assert.equal(read(messages, { active_turn: { turn_id: 't1', status: 'running' } })[0].ran_on, undefined);
  assert.deepEqual(read(messages, { active_turn: { turn_id: 't1', status: 'complete' } })[0].ran_on, { name: 'Ana', mine: false });
});
