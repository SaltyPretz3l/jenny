'use strict';

// new-test-file: row 223 Phase 7 (C2) adds the read check on a posted message's links (server/team/ref-access.js) and
// refs schema 2 on the wire (boards, decisions, a conversation's message). The check is a new surface: it is asked on a
// channel post (the chat commands fixture, the real authorizer) and on a Project Chat message (the team project
// fixture: P has Alice admin, Carl writer; Q has Bob admin).

const assert = require('node:assert/strict');
const test = require('node:test');

const { validParams } = require('../../server/api-contract');
const { REF_ROWS, refRefusal, refsReadable } = require('../../server/team/ref-access');
const chatSchema = require('../../services/host/team-chat-schema');
const fields = require('../../services/backend/team-message-fields');
const { createTeamChatCommandsFixture } = require('./helpers/team-chat-commands-fixture');
const { BOUNDED, reasonOf, setup } = require('./helpers/team-approvals-fixture');

const MSG = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const BOARD = 'board_00000000-0000-4000-8000-000000000001';
const CARD = '00000000-0000-4000-8000-000000000002';
const DECISION = 'dec_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const P = 'project_p';

test('each kind asks its own read row; an unknown kind and a check that throws are not readable', () => {
  const asked = [];
  const can = (action, resource) => { asked.push([action, resource.kind, resource.id]); return true; };
  const refs = [{ kind: 'conversation', session_id: 'sess_a', message_id: 'm1' }, { kind: 'message', channel_id: 'chan_team', message_id: MSG },
    { kind: 'file', project_id: P, path: 'a.js', line: null }, { kind: 'board', project_id: P, board_id: BOARD, card_id: CARD },
    { kind: 'decision', project_id: P, decision_id: DECISION }];
  assert.equal(refsReadable(refs, can), true);
  assert.deepEqual(asked, [['session.read', 'session', 'sess_a'], ['chat.read', 'channel', 'chan_team'], ['project.files.read', 'project', P],
    ['board.read', 'project', P], ['project.brain.read', 'project', P]]);
  assert.deepEqual(Object.keys(REF_ROWS).sort(), ['board', 'conversation', 'decision', 'file', 'message']);
  assert.equal(refsReadable(undefined, can), true);
  assert.equal(refsReadable([], () => false), true);
  assert.equal(refsReadable([{ kind: 'toString' }], can), false);
  assert.equal(refsReadable([refs[0]], () => { throw new Error('x'); }), false);
  assert.equal(refsReadable([refs[0], refs[3]], (action) => action !== 'board.read'), false, 'one unreadable ref fails all');
  assert.equal(refRefusal(refs, can), null);
  assert.equal(refRefusal([refs[4]], () => false, 'request_9').error.reason, 'team_chat_ref_invalid');
});

test('refs schema 2: the wire, the channel store and the session store agree on every shape; older refs stay valid', () => {
  assert.deepEqual([chatSchema.REFS_SCHEMA_VERSION, fields.REFS_SCHEMA_VERSION], [2, 2]);
  const wire = (ref) => validParams('team.chat.post', { channel_id: 'chan_team', text: 'x', refs: [ref] })
    && validParams('team.project.message.post', { project_id: P, session_id: 'sess_a', text: 'x', refs: [ref] });
  const stored = (ref) => fields.applyTeamMessageRule({ id: 'm', role: 'user', kind: fields.TEAM_MESSAGE_KIND, content: 'x',
    author: { kind: 'member', member_id: 'member_a' }, refs: [ref] }).refs;
  const good = [
    { kind: 'conversation', session_id: 'sess_a' }, { kind: 'conversation', session_id: 'sess_a', message_id: 'message_1' },
    { kind: 'file', project_id: P, path: 'src/a.js', line: 14 }, { kind: 'message', channel_id: 'chan_team', message_id: MSG },
    { kind: 'board', project_id: P, board_id: BOARD }, { kind: 'board', project_id: P, board_id: BOARD, card_id: CARD },
    { kind: 'decision', project_id: P, decision_id: DECISION },
  ];
  for (const ref of good) {
    assert.equal(wire(ref), true, JSON.stringify(ref));
    assert.equal(chatSchema.isRef(ref), true, JSON.stringify(ref));
    assert.deepEqual(stored(ref), [ref], JSON.stringify(ref));
    assert.deepEqual(chatSchema.normalizeRefs([Object.fromEntries(Object.entries(ref).reverse())]), [ref], 'a fixed key order');
  }
  const bad = [
    { kind: 'conversation', session_id: 'sess_a', message_id: 'bad id' }, { kind: 'conversation', session_id: 'sess_a', message_id: '' },
    { kind: 'board', project_id: P, board_id: 'board_1' }, { kind: 'board', project_id: P, board_id: BOARD, card_id: 'card' },
    { kind: 'board', project_id: 'p', board_id: BOARD }, { kind: 'board', board_id: BOARD }, { kind: 'board', project_id: P, board_id: BOARD, name: 'x' },
    { kind: 'decision', project_id: P, decision_id: 'dec_1' }, { kind: 'decision', project_id: P }, { kind: 'decision', project_id: P, decision_id: DECISION, title: 'x' },
    { kind: 'card', project_id: P, board_id: BOARD },
  ];
  for (const ref of bad) {
    assert.equal(wire(ref), false, JSON.stringify(ref));
    assert.equal(chatSchema.isRef(ref), false, JSON.stringify(ref));
    assert.deepEqual(stored(ref), [], JSON.stringify(ref));
  }
  assert.equal(validParams('team.chat.post', { channel_id: 'chan_team', text: 'x', refs: Array(9).fill(good[0]) }), false);
});

test('a channel post links only what its poster can read; a refused post stores nothing', BOUNDED, async (t) => {
  const f = await createTeamChatCommandsFixture(t);
  const { alice, bob, owner } = f.seats;
  await f.addToProject(P, 'alice');
  const post = (seat, refs, channelId = 'chan_team') => f.send(seat, 'team.chat.post', { channel_id: channelId, text: 'see this', refs });
  const root = await f.post(alice, 'first');
  const inTeam = [{ kind: 'message', channel_id: 'chan_team', message_id: root.message_id }];
  assert.equal((await post(bob, inTeam)).ok, true);
  const projectRefs = [{ kind: 'board', project_id: P, board_id: BOARD }, { kind: 'decision', project_id: P, decision_id: DECISION },
    { kind: 'file', project_id: P, path: 'notes/a.md', line: null }, { kind: 'message', channel_id: `chan_${P}`, message_id: MSG }];
  for (const ref of projectRefs) {
    assert.equal(f.reasonOf(await post(bob, [ref])), 'team_chat_ref_invalid', `bob is not in the project: ${ref.kind}`);
    assert.equal(f.reasonOf(await post(bob, [...inTeam, ref])), 'team_chat_ref_invalid', 'one unreadable ref refuses the post');
    assert.equal((await post(alice, [ref])).ok, true, `alice is: ${ref.kind}`);
    assert.equal((await post(owner, [ref])).ok, true, `the project's admin: ${ref.kind}`);
  }
  // A direct conversation Bob is not in.
  const dm = await f.send(alice, 'team.chat.dm_open', { member_ids: [owner.member_id] });
  assert.equal(dm.ok, true, JSON.stringify(dm));
  const said = await f.send(alice, 'team.chat.post', { channel_id: dm.channel_id, text: 'private' });
  const dmRef = [{ kind: 'message', channel_id: dm.channel_id, message_id: said.message_id }];
  assert.equal(f.reasonOf(await post(bob, dmRef)), 'team_chat_ref_invalid');
  assert.equal((await post(alice, dmRef)).ok, true);
  const history = await f.send(bob, 'team.chat.history', { channel_id: 'chan_team', limit: 50 });
  assert.equal(history.messages.filter((message) => message.author.member_id === bob.member_id).length, 1, 'only the allowed post was stored');
  assert.equal(JSON.stringify(f.fx.logs ?? []).includes('notes/a.md'), false, 'a ref never reaches a log');
});

test('a Project Chat message keeps its links; one the poster cannot read refuses the message', BOUNDED, async (t) => {
  const s = await setup(t);
  const post = (who, refs, sessionId = s.sP, projectId = s.P) => s.send(who, 'team.project.message.post',
    { project_id: projectId, session_id: sessionId, text: 'see this', refs }, { session_id: sessionId });
  const own = [{ message_id: 'message_1', session_id: s.sP2, kind: 'conversation' }, { kind: 'board', project_id: s.P, board_id: BOARD },
    { kind: 'decision', project_id: s.P, decision_id: DECISION }, { kind: 'file', project_id: s.P, path: 'a.js', line: 3 }];
  const posted = await post('carl', own);
  assert.equal(posted.ok, true, JSON.stringify(posted));
  const row = (await s.look('alice', s.sP)).snapshot.messages.find((entry) => entry.id === posted.message_id);
  assert.deepEqual(row.refs, [{ kind: 'conversation', session_id: s.sP2, message_id: 'message_1' }, ...own.slice(1)]);
  for (const ref of [{ kind: 'conversation', session_id: s.sQ }, { kind: 'board', project_id: s.Q, board_id: BOARD },
    { kind: 'decision', project_id: s.Q, decision_id: DECISION }, { kind: 'file', project_id: s.Q, path: 'a.js', line: null }]) {
    assert.equal(reasonOf(await post('carl', [own[0], ref])), 'team_chat_ref_invalid', ref.kind);
  }
  assert.equal((await post('bob', [{ kind: 'conversation', session_id: s.sP }], s.sQ, s.Q)).ok, false, 'another project\'s chat');
  const rows = (await s.look('alice', s.sP)).snapshot.messages.filter((entry) => entry.kind === 'team_message');
  assert.equal(rows.length, 1, 'a refused message wrote nothing');
  const plain = await s.send('carl', 'team.project.message.post', { project_id: s.P, session_id: s.sP, text: 'no links' }, { session_id: s.sP });
  assert.deepEqual((await s.look('alice', s.sP)).snapshot.messages.find((entry) => entry.id === plain.message_id).refs, []);
});
