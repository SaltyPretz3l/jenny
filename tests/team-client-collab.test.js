'use strict';

// new-test-file: row 223 Phase 3 on the member client (@Jenny in channels, project sub-channels, Continue in Project
// Chat, the milestone pulse setting): the two chat methods, the live Jenny stream frame, project_sub overview rows,
// the project settings methods and the settings_changed push. No existing client test file covers these surfaces, and
// the two largest (team-ipc-contract, team-project-ipc) are at the line cap.
//
// Payloads run through the real validator; the chat methods run through the real chat client behind the fake manager
// of tests/helpers/team-chat-fake-host.js with scripted host answers; the settings answers and push run through
// project-answers.js and the real team projects client over a fake manager.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createChatCache } = require('../services/team/chat-cache');
const { validatePayload } = require('../services/team/ipc-methods');
const { projectAnswer, checkedRuleEvent } = require('../services/team/project-answers');
const { PROJECT_REASONS } = require('../services/team/project-reasons');
const { createTeamProjects } = require('../services/team/team-projects');
const { ME, OTHER, setupChatClient, settleChats } = require('./helpers/team-chat-fake-host');

const TEAM = 'team_fakeTeam000000000';
const PROJECT = 'project_alpha';
const PSUB = 'chan_psub_project_alpha_abcdefghijklmnop';
const PROJECT_CHANNEL = 'chan_project_project_alpha';
const ROOT = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const REPLY = 'msg_01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SESSION = 'sess_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const AT = '2026-12-07T10:00:00.000Z';

const turn = () => new Promise((resolve) => { setImmediate(resolve); });
const refused = (answer, reason = 'team_chat_answer_invalid') => answer.ok === false && answer.error.reason === reason;
const ok = (method, payload) => validatePayload(method, payload);

// ----------------------------------------------------------------------------- payloads

test('chatPsubCreate payload: a project id, a name and an optional topic, closed', () => {
  const good = { team_id: TEAM, project_id: PROJECT, name: 'ideas' };
  assert.deepEqual(ok('chatPsubCreate', good), { ok: true, value: good });
  assert.equal(ok('chatPsubCreate', { ...good, topic: '' }).ok, true);
  assert.equal(ok('chatPsubCreate', { ...good, topic: 'x'.repeat(1000) }).ok, true);
  const bad = [
    { team_id: TEAM, name: 'ideas' }, { ...good, project_id: 'chan_c_abcdefghijklmnop' }, { ...good, project_id: 'project_general' },
    { ...good, name: '' }, { ...good, name: 'x'.repeat(161) }, { ...good, name: 7 }, { ...good, topic: 'x'.repeat(1001) },
    { ...good, topic: null }, { ...good, extra: 1 }, { ...good, team_id: 'nope' }, { ...good, name: 'a\ud800' }, null, [], 'text',
  ];
  for (const payload of bad) assert.equal(ok('chatPsubCreate', payload).ok, false, JSON.stringify(payload));
});

test('chatPromote payload: a project or sub-channel, a root, a project, a title of 1 to 200 and a note of 1 to 500', () => {
  const good = { team_id: TEAM, channel_id: PSUB, root_id: ROOT, project_id: PROJECT, title: 'Rename the sidebar', note: 'Moved to a project chat.' };
  assert.deepEqual(ok('chatPromote', good), { ok: true, value: good });
  assert.equal(ok('chatPromote', { ...good, channel_id: PROJECT_CHANNEL }).ok, true);
  assert.equal(ok('chatPromote', { ...good, title: 'x'.repeat(200), note: 'y'.repeat(500) }).ok, true);
  const bad = [
    { ...good, channel_id: 'chan_team' }, { ...good, channel_id: 'chan_c_abcdefghijklmnop' }, { ...good, channel_id: `chan_dm_${'a'.repeat(64)}` },
    { ...good, channel_id: '../etc' }, { ...good, root_id: 'msg_1' }, { ...good, project_id: 'chan_team' }, { ...good, title: '' },
    { ...good, title: 'x'.repeat(201) }, { ...good, title: 'line\nbreak' }, { ...good, title: 'bell\u0007' }, { ...good, note: '' },
    { ...good, note: 'y'.repeat(501) }, { ...good, note: 5 }, { ...good, extra: true },
  ];
  for (const key of ['channel_id', 'root_id', 'project_id', 'title', 'note']) {
    const { [key]: _gone, ...rest } = good;
    bad.push(rest);
  }
  for (const payload of bad) assert.equal(ok('chatPromote', payload).ok, false, JSON.stringify(payload));
});

test('projectSettingsGet and projectSettingsSet payloads: the pulse is closed, a subset of the four events, no repeats', () => {
  const get = { team_id: TEAM, project_id: PROJECT };
  assert.deepEqual(ok('projectSettingsGet', get), { ok: true, value: get });
  assert.equal(ok('projectSettingsGet', { ...get, extra: 1 }).ok, false);
  assert.equal(ok('projectSettingsGet', { team_id: TEAM }).ok, false);
  const set = { team_id: TEAM, project_id: PROJECT, expected_rev: 0, pulse: { enabled: true, events: ['plan', 'upload'] } };
  assert.deepEqual(ok('projectSettingsSet', set), { ok: true, value: set });
  assert.equal(ok('projectSettingsSet', { ...set, pulse: { enabled: false, events: [] } }).ok, true);
  assert.equal(ok('projectSettingsSet', { ...set, pulse: { enabled: true, events: ['plan', 'upload', 'conversation', 'approval'] } }).ok, true);
  const bad = [
    { ...set, pulse: { enabled: true, events: ['plan', 'plan'] } }, { ...set, pulse: { enabled: true, events: ['deploy'] } },
    { ...set, pulse: { enabled: true, events: ['plan', 'upload', 'conversation', 'approval', 'plan'] } },
    { ...set, pulse: { enabled: 'yes', events: [] } }, { ...set, pulse: { enabled: true } }, { ...set, pulse: { events: [] } },
    { ...set, pulse: { enabled: true, events: 'plan' } }, { ...set, pulse: { enabled: true, events: [], extra: 1 } },
    { ...set, pulse: null }, { ...set, pulse: [] }, { ...set, expected_rev: -1 }, { ...set, expected_rev: 1.5 },
    { ...set, project_id: 'x' }, { ...set, review_mode: 'everyone' }, // row 223 Phase 5 widened the set (tests/team-client-approvals.test.js)
  ];
  const { pulse: _pulse, ...noPulse } = set;
  bad.push(noPulse);
  for (const payload of bad) assert.equal(ok('projectSettingsSet', payload).ok, false, JSON.stringify(payload));
});

// ----------------------------------------------------------------------------- the two chat methods

const baseRow = (channelId, kind, extra = {}) => ({ channel_id: channelId, kind, archived: false, rev: 4, last_seq: 2, floor_seq: 1,
  last_read_seq: 2, notify: 'mentions', unread: 0, unread_capped: false, mention: false, threads: [], reads: [], pin_count: 0, ...extra });
const FIELDS = () => ({ name: 'ideas', topic: 'Half-baked things', created_by: OTHER.member_id, archived_by: null,
  changes: [{ kind: 'created', by: OTHER.member_id, at: AT, seq_after: 0 }] });
const subRow = (extra = {}, channelId = PSUB) => baseRow(channelId, 'project_sub', { ...FIELDS(), project_id: PROJECT,
  audience: [ME.member_id, OTHER.member_id], ...extra });

const overviewWith = (rows) => async ({ operation, dispatch }) => {
  if (operation !== 'team.chat.overview') return null;
  const answer = await dispatch();
  return { ...answer, channels: [...answer.channels, ...rows] };
};

async function ready(t, rows = []) {
  const s = await setupChatClient(t, { prefix: 'jenny-team-collab-' });
  if (rows.length > 0) s.manager.hook = overviewWith(rows);
  assert.equal((await s.call('chatOverview')).ok, true);
  await settleChats(s.chats, s.teamId, s.timers);
  return s;
}
async function settledCall(s, method, payload) {
  const pending = s.call(method, payload);
  await settleChats(s.chats, s.teamId, s.timers);
  return pending;
}
const overviewCalls = (s) => s.sent('team.chat.overview').length;
const listedRow = (s, channelId) => s.chats.cacheOf(s.teamId).channels.find((row) => row.channel_id === channelId);

test('chatPsubCreate sends the host operation unchanged, answers the checked result and waits for the new row', async (t) => {
  const s = await ready(t);
  const answer = { ok: true, channel_id: PSUB, rev: 1, leak: 'x' };
  s.manager.hook = async ({ operation, dispatch }) => {
    if (operation === 'team.chat.psub_create') return answer;
    return operation === 'team.chat.overview' ? overviewWith([subRow()])({ operation, dispatch }) : null;
  };
  const payload = { project_id: PROJECT, name: 'ideas', topic: 'Half-baked things' };
  const result = await settledCall(s, 'chatPsubCreate', payload);
  assert.deepEqual(result, { ok: true, channel_id: PSUB, rev: 1 });
  assert.deepEqual(s.sent('team.chat.psub_create').map((call) => call.params), [payload]);
  const row = listedRow(s, PSUB);
  assert.ok(row, 'the row was cached before the answer');
  assert.deepEqual([row.project_id, row.name, row.topic, row.audience], [PROJECT, 'ideas', 'Half-baked things', [ME.member_id, OTHER.member_id]]);
});

test('chatPsubCreate: a hostile answer is refused; a host refusal passes through and asks no resync', async (t) => {
  const s = await ready(t);
  const hostile = [
    { ok: true, channel_id: 'chan_c_abcdefghijklmnop', rev: 1 }, { ok: true, channel_id: PROJECT_CHANNEL, rev: 1 },
    { ok: true, channel_id: 'chan_psub_project_other_abcdefghijklmnop', rev: 1 }, { ok: true, channel_id: '../etc', rev: 1 },
    { ok: true, rev: 1 }, { ok: true, channel_id: PSUB }, { ok: true, channel_id: PSUB, rev: 'x' }, { ok: true, channel_id: PSUB, rev: -1 },
    { ok: true, channel_id: [PSUB], rev: 1 },
  ];
  for (const answer of hostile) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.psub_create' ? answer : null);
    const result = await settledCall(s, 'chatPsubCreate', { project_id: PROJECT, name: 'ideas' });
    assert.ok(refused(result), JSON.stringify(answer));
    assert.equal(Object.hasOwn(result, 'channel_id'), false);
  }
  const before = overviewCalls(s);
  const cap = { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_psub_cap', secret: 'leak' } };
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.psub_create' ? cap : null);
  assert.deepEqual(await settledCall(s, 'chatPsubCreate', { project_id: PROJECT, name: 'ideas' }),
    { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_psub_cap' } });
  assert.equal(overviewCalls(s), before, 'no resync after a refusal');
});

const PROMOTE = { channel_id: PSUB, root_id: ROOT, project_id: PROJECT, title: 'Rename the sidebar', note: 'Moved to a project chat.' };

test('chatPromote sends the host operation unchanged and answers exactly the four checked fields', async (t) => {
  const s = await ready(t, [subRow()]);
  for (const reply of [REPLY, null]) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.promote_to_conversation'
      ? { ok: true, session_id: SESSION, message_id: 'msg_1733500000000_a1b2c3d4', reply_id: reply, extra: 'dropped' } : null);
    assert.deepEqual(await s.call('chatPromote', PROMOTE), { ok: true, session_id: SESSION, message_id: 'msg_1733500000000_a1b2c3d4', reply_id: reply });
  }
  assert.deepEqual(s.sent('team.chat.promote_to_conversation').map((call) => call.params), [PROMOTE, PROMOTE]);
});

test('chatPromote: a hostile answer is refused and a host refusal keeps only its code and reason', async (t) => {
  const s = await ready(t, [subRow()]);
  const good = { ok: true, session_id: SESSION, message_id: 'msg_1733500000000_a1b2c3d4', reply_id: null };
  const hostile = [
    { ...good, session_id: undefined }, { ...good, session_id: 'chan_team' }, { ...good, session_id: '../x' }, { ...good, session_id: 7 },
    { ...good, message_id: undefined }, { ...good, message_id: '' }, { ...good, message_id: 'has space' }, { ...good, message_id: 'm'.repeat(257) },
    { ...good, reply_id: undefined }, { ...good, reply_id: 'msg_1' }, { ...good, reply_id: 5 }, { ...good, reply_id: false },
  ];
  for (const answer of hostile) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.promote_to_conversation' ? answer : null);
    assert.ok(refused(await s.call('chatPromote', PROMOTE)), JSON.stringify(answer));
  }
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.promote_to_conversation'
    ? { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_promote_root_invalid', secret: 'leak' } } : null);
  assert.deepEqual(await s.call('chatPromote', PROMOTE), { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_promote_root_invalid' } });
});

test('the two methods answer not connected, not found and invalid without a host call when they cannot run', async (t) => {
  const s = await ready(t);
  assert.equal((await s.call('chatPromote', { ...PROMOTE, root_id: 'nope' })).error.reason, 'team_request_invalid');
  assert.equal((await s.call('chatPsubCreate', { project_id: 'nope', name: 'x' })).error.reason, 'team_request_invalid');
  assert.equal(s.sent('team.chat.promote_to_conversation').length + s.sent('team.chat.psub_create').length, 0);
  s.manager.setState('offline');
  assert.equal((await s.call('chatPromote', PROMOTE)).error.reason, 'team_not_connected');
  assert.equal((await s.call('chatPsubCreate', { project_id: PROJECT, name: 'x' })).error.reason, 'team_not_connected');
});

// ----------------------------------------------------------------------------- the Jenny stream frame

const FRAME = () => ({ channel_id: 'chan_team', root_id: ROOT, ask_id: REPLY, state: 'writing', text: 'Looking at the thread', position: null,
  served_by: OTHER.member_id, reason: null, message_id: null });

test('a good jenny stream frame is pushed as type jenny_stream with exactly its eight fields, and never cached', async (t) => {
  const s = await ready(t);
  s.pushes.length = 0;
  s.event('team_chat_jenny_stream', FRAME());
  await s.chats.idle(s.teamId);
  assert.deepEqual(s.ofType('jenny_stream'), [{ team_id: s.teamId, type: 'jenny_stream', ...FRAME() }]);
  const states = [{ state: 'waiting', text: null, served_by: null, position: 2 }, { state: 'reading', text: null },
    { state: 'done', message_id: REPLY, text: null }, { state: 'failed', reason: 'team_jenny_busy', text: null, served_by: null },
    { state: 'writing', text: '\u{1F600}'.repeat(16000) }];
  for (const extra of states) s.event('team_chat_jenny_stream', { ...FRAME(), ...extra });
  await s.chats.idle(s.teamId);
  assert.equal(s.ofType('jenny_stream').length, 1 + states.length);
  assert.equal(s.ofType('jenny_stream').at(-1).text.length, 32000, 'a text counts its code points, 16000 here');
  assert.equal(JSON.stringify(s.chats.cacheOf(s.teamId)).includes('Looking at the thread'), false, 'nothing of it is cached');
});

// L74 item 10: the host sends a writing frame as what was added (`at`, `add`), never the whole text again.
const DELTA = (extra) => ({ ...FRAME(), text: null, at: null, add: null, ...extra });

test('delta frames are put together here: the renderer gets the whole text so far in the nine-field frame', async (t) => {
  const s = await ready(t);
  s.pushes.length = 0;
  const frames = [DELTA({ state: 'reading' }), DELTA({ at: 0, add: 'One. ' }), DELTA({ at: 5, add: 'Two.' }),
    // A new model request after a tool round: a state frame, then the text starts again at 0.
    DELTA({ state: 'reading' }), DELTA({ at: 0, add: 'Again' }),
    // A frame that does not continue what is held (one was missed) is dropped, and so is what follows it, until the text
    // starts again at 0 or a state frame arrives.
    DELTA({ at: 9, add: '!' }), DELTA({ at: 10, add: '?' }), DELTA({ at: 0, add: 'Whole' }), DELTA({ at: 5, add: ' text' }),
    DELTA({ state: 'done', message_id: REPLY })];
  for (const frame of frames) s.event('team_chat_jenny_stream', frame);
  await s.chats.idle(s.teamId);
  const pushed = s.ofType('jenny_stream');
  assert.deepEqual(pushed.map((p) => [p.state, p.text]), [['reading', null], ['writing', 'One. '], ['writing', 'One. Two.'], ['reading', null],
    ['writing', 'Again'], ['writing', 'Whole'], ['writing', 'Whole text'], ['done', null]]);
  for (const p of pushed) assert.deepEqual(Object.keys(p).sort(), Object.keys({ team_id: 1, type: 1, ...FRAME() }).sort());
  // Another thread's text is its own.
  s.event('team_chat_jenny_stream', DELTA({ at: 0, add: 'a' }));
  s.event('team_chat_jenny_stream', DELTA({ channel_id: PSUB, at: 0, add: 'b' }));
  s.event('team_chat_jenny_stream', DELTA({ at: 1, add: 'c' }));
  await s.chats.idle(s.teamId);
  assert.equal(s.ofType('jenny_stream').at(-1).text, 'ac');
  // Malformed deltas are dropped: half a pair, a bad count, text beside a delta, a delta on a state frame.
  const before = s.ofType('jenny_stream').length;
  for (const bad of [{ at: 2 }, { add: 'x' }, { at: -1, add: 'x' }, { at: 1.5, add: 'x' }, { at: 2, add: 5 }, { at: 2, add: 'x', text: 'ac' },
    { state: 'reading', at: 0, add: 'x' }, { at: 2, add: 'x'.repeat(16001) }]) s.event('team_chat_jenny_stream', DELTA(bad));
  await s.chats.idle(s.teamId);
  assert.equal(s.ofType('jenny_stream').length, before);
});

test('a jenny stream frame that fails any check is dropped', async (t) => {
  const s = await ready(t);
  s.pushes.length = 0;
  const bad = [
    { state: 'thinking' }, { state: null }, { text: 'x'.repeat(16001) }, { text: 5 }, { text: 'a\ud800' }, { position: 0 }, { position: 1.5 },
    { position: '2' }, { served_by: 'someone' }, { reason: 'Not A Word' }, { reason: 5 }, { message_id: 'msg_1' }, { message_id: 7 },
    { channel_id: '../etc' }, { channel_id: 'chan_project_project_unlisted' }, { root_id: 'msg_1' }, { root_id: null }, { ask_id: 'x' },
    { ask_id: undefined }, { extra: 'field' }, { channel_id: undefined }, { state: undefined },
  ];
  for (const change of bad) s.event('team_chat_jenny_stream', { ...FRAME(), ...change });
  s.event('team_chat_jenny_stream', null);
  await s.chats.idle(s.teamId);
  assert.deepEqual(s.ofType('jenny_stream'), []);
  assert.equal(overviewCalls(s), 1, 'a bad live frame asks no resync');
});

test('a jenny stream frame during a resync, or before the cache is loaded, is dropped and never buffered', async (t) => {
  const s = await setupChatClient(t, { prefix: 'jenny-team-collab-' });
  let release = null;
  s.manager.hook = async ({ operation, dispatch }) => (operation === 'team.chat.overview' && !release
    ? new Promise((resolve) => { release = () => resolve(dispatch()); }) : null);
  const opened = s.call('chatOverview');
  for (let n = 0; n < 50 && release === null; n += 1) await turn();
  assert.ok(release, 'the first overview is held');
  for (let n = 0; n < 1001; n += 1) s.event('team_chat_jenny_stream', FRAME());
  await turn();
  await turn();
  release();
  assert.equal((await opened).ok, true);
  await settleChats(s.chats, s.teamId, s.timers);
  assert.deepEqual(s.ofType('jenny_stream'), [], 'nothing pushed after the resync');
  assert.equal(overviewCalls(s), 1, 'the frames did not overflow the buffer into a second resync');
});

// ----------------------------------------------------------------------------- project_sub rows

const loaded = (rows) => {
  const cache = createChatCache({ memberId: ME.member_id });
  assert.equal(cache.setOverview(rows), true);
  return cache;
};

test('a project_sub row keeps project id, name, topic, creator, archiver, changes and audience, as its own copy', () => {
  const cache = loaded([baseRow('chan_team', 'team'), subRow()]);
  const row = cache.channel(PSUB);
  assert.deepEqual([row.kind, row.project_id, row.name, row.topic, row.created_by, row.archived_by, row.audience],
    ['project_sub', PROJECT, 'ideas', 'Half-baked things', OTHER.member_id, null, [ME.member_id, OTHER.member_id]]);
  assert.deepEqual(row.changes, FIELDS().changes);
  const copy = cache.channelList().find((entry) => entry.channel_id === PSUB);
  copy.changes.push({});
  copy.audience.push('x');
  assert.deepEqual(cache.channel(PSUB).changes, FIELDS().changes);
  assert.equal(cache.channel(PSUB).audience.length, 2);
  const team = cache.channelList().find((entry) => entry.channel_id === 'chan_team');
  assert.equal(Object.hasOwn(team, 'project_id'), false, 'only a sub-channel names a project');
});

test('a project_sub row whose project id is missing, different or its fields wrong is not listed; a bad audience is just not kept', () => {
  const bad = [{ project_id: 'project_other' }, { project_id: undefined }, { project_id: 5 }, { project_id: PSUB }, { name: '' }, { name: 'x'.repeat(41) },
    { topic: 'x'.repeat(251) }, { created_by: 'x' }, { changes: [{ kind: 'nope' }] }];
  for (const change of bad) {
    const row = subRow();
    Object.assign(row, change);
    assert.equal(loaded([baseRow('chan_team', 'team'), row]).channel(PSUB), null, JSON.stringify(change));
  }
  for (const audience of [[OTHER.member_id], [OTHER.member_id, ME.member_id], [ME.member_id, ME.member_id], [], 'all', undefined]) {
    const row = loaded([subRow({ audience })]).channel(PSUB);
    assert.ok(row, 'the row stays');
    assert.equal(Object.hasOwn(row, 'audience'), false, JSON.stringify(audience));
  }
});

test('a project_sub updated, archived and unarchived event applies like a custom channel row and never asks a resync', () => {
  const cache = loaded([subRow()]);
  const event = (reason, rev, extra = {}) => ({ event_type: 'team_chat_channel', channel_id: PSUB, reason, channel_rev: rev, ...extra });
  assert.deepEqual(cache.applyChannel(event('updated', 5, { name: 'ideas2', topic: '', created_by: OTHER.member_id, archived_by: null,
    changes: [...FIELDS().changes, { kind: 'renamed', by: OTHER.member_id, at: AT, seq_after: 1, from: 'ideas', to: 'ideas2' }] })),
  { status: 'applied', reload: false });
  assert.deepEqual([cache.channel(PSUB).name, cache.channel(PSUB).topic, cache.channel(PSUB).rev, cache.channel(PSUB).project_id],
    ['ideas2', '', 5, PROJECT]);
  assert.equal(cache.applyChannel(event('archived', 6, { archived_by: OTHER.member_id })).status, 'applied');
  assert.deepEqual([cache.channel(PSUB).archived, cache.channel(PSUB).archived_by], [true, OTHER.member_id]);
  assert.equal(cache.applyChannel(event('unarchived', 7, { archived_by: null })).status, 'applied');
  assert.equal(cache.channel(PSUB).archived, false);
  assert.equal(cache.applyChannel(event('updated', 9, { name: 'later' })).status, 'gap', 'a skipped revision is still a gap');
  assert.equal(cache.applyChannel(event('updated', 8, { name: '' })).status, 'gap', 'a wrong field is still a gap');
});

test('through the client, a project_sub updated event reaches the renderer without a second overview', async (t) => {
  const s = await ready(t, [subRow()]);
  const before = overviewCalls(s);
  s.pushes.length = 0;
  s.event('team_chat_channel', { channel_id: PSUB, reason: 'updated', channel_rev: 5, name: 'renamed', topic: 'New topic',
    created_by: OTHER.member_id, archived_by: null, changes: FIELDS().changes });
  await s.chats.idle(s.teamId);
  await settleChats(s.chats, s.teamId, s.timers);
  assert.equal(overviewCalls(s), before, 'no resync');
  const pushed = s.ofType('channels').at(-1);
  assert.equal(pushed.partial, true);
  const row = pushed.channels.find((entry) => entry.channel_id === PSUB);
  assert.deepEqual([row.name, row.topic, row.project_id], ['renamed', 'New topic', PROJECT]);
});

// ----------------------------------------------------------------------------- project settings

const HOST_SETTINGS = (extra = {}) => ({ project_id: PROJECT, rev: 3, review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: 600000,
  default_model: null, pulse: { enabled: true, events: ['plan', 'upload'] }, execution_mode: 'off', updated_by: ME.member_id,
  updated_at: AT, ...extra });
// Row 223 Phase 5: the answer also carries the review mode, protected paths, approval wait and default model. Row 145 E1: and the
// checked command mode and dependency report, with `off` and no report when an older host sends neither.
const FIVE = (extra = {}) => ({ project_id: PROJECT, rev: 3, review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: 600000,
  default_model: null, pulse: { enabled: true, events: ['plan', 'upload'] }, execution_mode: 'off',
  deps: { state: 'none', prepared_at: null, prepared_by: null, reason: null }, updated_by: ME.member_id, updated_at: AT, ...extra });

test('the settings answers pass only the five checked fields, for the project asked, for get and set alike', () => {
  for (const operation of ['team.project.settings.get', 'team.project.settings.set']) {
    assert.deepEqual(projectAnswer(operation, { ok: true, settings: HOST_SETTINGS(), leak: 1 }, { project_id: PROJECT }),
      { ok: true, settings: FIVE() });
    const fresh = projectAnswer(operation, { ok: true, settings: HOST_SETTINGS({ rev: 0, updated_by: null, updated_at: null,
      pulse: { enabled: false, events: [] } }) }, { project_id: PROJECT });
    assert.deepEqual(fresh.settings, FIVE({ rev: 0, updated_by: null, updated_at: null, pulse: { enabled: false, events: [] } }));
  }
});

test('a settings answer that fails any check is refused as an invalid answer', () => {
  const asked = { project_id: PROJECT };
  const bad = [
    { project_id: 'project_other' }, { project_id: 'x' }, { project_id: undefined }, { rev: -1 }, { rev: 'x' }, { rev: undefined },
    { pulse: { enabled: true, events: ['deploy'] } }, { pulse: { enabled: true, events: ['plan', 'plan'] } }, { pulse: { enabled: 'yes', events: [] } },
    { pulse: { enabled: true } }, { pulse: null }, { pulse: undefined }, { pulse: { enabled: true, events: 'plan' } },
    { pulse: { enabled: true, events: ['plan', 'upload', 'conversation', 'approval', 'plan'] } },
    { updated_by: 'someone' }, { updated_by: undefined }, { updated_at: 'yesterday' }, { updated_at: undefined }, { updated_at: 5 },
    { execution_mode: 'host' }, { deps: { state: 'mystery', prepared_at: null, prepared_by: null, reason: null } },
    { deps: { state: 'failed', prepared_at: null, prepared_by: null, reason: 'Free text!' } }, { deps: 'ready' },
  ];
  for (const change of bad) {
    const answer = projectAnswer('team.project.settings.get', { ok: true, settings: HOST_SETTINGS(change) }, asked);
    assert.ok(refused(answer, 'team_answer_invalid'), JSON.stringify(change));
  }
  assert.ok(refused(projectAnswer('team.project.settings.get', { ok: true }, asked), 'team_answer_invalid'));
  assert.ok(refused(projectAnswer('team.project.settings.set', { ok: true, settings: 'x' }, asked), 'team_answer_invalid'));
  assert.deepEqual(projectAnswer('team.project.settings.set', { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_settings_conflict', x: 1 } }, asked),
    { ok: false, error: { code: 'CMP-HOST-0001', reason: 'team_settings_conflict' } });
});

const SETTINGS_REASONS = ['team_settings_conflict', 'team_settings_unavailable', 'team_settings_write_failed'];

function fakeProjects(answer) {
  let handler = () => {};
  const sent = [];
  const manager = { snapshot: () => ({ state: 'online', member_state: 'active', role: 'member' }),
    onEvent: (fn) => { handler = fn; return () => {}; },
    command: async (operation, params) => { sent.push({ operation, params }); return answer(operation, params); } };
  const pushes = [];
  const logs = [];
  const timers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} };
  const projects = createTeamProjects({ push: (p) => pushes.push(p), log: (level, event, fields) => logs.push({ level, event, fields }), timers });
  projects.connectionChanged(TEAM, manager);
  return { projects, pushes, logs, sent, fire: (event) => handler(event) };
}

test('projectSettingsGet and projectSettingsSet send their host operation with the host params and answer five fields', async () => {
  const f = fakeProjects((operation) => (operation.startsWith('team.project.settings.') ? { ok: true, settings: HOST_SETTINGS() } : { ok: true }));
  const get = await f.projects.call('projectSettingsGet', { team_id: TEAM, project_id: PROJECT });
  assert.deepEqual(get, { ok: true, settings: FIVE() });
  const pulse = { enabled: true, events: ['plan', 'upload'] };
  const set = await f.projects.call('projectSettingsSet', { team_id: TEAM, project_id: PROJECT, expected_rev: 2, pulse });
  assert.deepEqual(set, { ok: true, settings: FIVE() });
  assert.deepEqual(f.sent.filter((one) => one.operation.startsWith('team.project.settings.')), [
    { operation: 'team.project.settings.get', params: { project_id: PROJECT } },
    { operation: 'team.project.settings.set', params: { project_id: PROJECT, expected_rev: 2, pulse } },
  ]);
  await f.projects.stopAll();
});

test('a settings answer for another project, or a bad pulse event, reaches the renderer as an invalid answer; a refusal as its reason', async () => {
  let answer = { ok: true, settings: HOST_SETTINGS({ project_id: 'project_other' }) };
  const f = fakeProjects((operation) => (operation.startsWith('team.project.settings.') ? answer : { ok: true }));
  const ask = () => f.projects.call('projectSettingsGet', { team_id: TEAM, project_id: PROJECT });
  assert.ok(refused(await ask(), 'team_answer_invalid'));
  answer = { ok: true, settings: HOST_SETTINGS({ pulse: { enabled: true, events: ['plan', 'launch'] } }) };
  assert.ok(refused(await ask(), 'team_answer_invalid'));
  answer = { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_settings_unavailable' } };
  assert.deepEqual(await ask(), { ok: false, error: { code: 'CMP-HOST-0003', reason: 'team_settings_unavailable' } });
  await f.projects.stopAll();
});

test('team_project_settings_changed is pushed as kind settings_changed with its project and revision only', async () => {
  const f = fakeProjects(() => ({ ok: true }));
  f.fire({ event_type: 'team_project_settings_changed', project_id: PROJECT, rev: 4, extra: 'dropped', cursor: 9 });
  f.fire({ event_type: 'team_project_settings_changed', project_id: 'nope', rev: 4 });
  f.fire({ event_type: 'team_project_settings_changed', project_id: PROJECT, rev: -1 });
  f.fire({ event_type: 'team_project_settings_changed', project_id: PROJECT });
  await turn();
  assert.deepEqual(f.pushes, [{ team_id: TEAM, kind: 'settings_changed', project_id: PROJECT, rev: 4 }]);
  assert.equal(f.logs.filter((line) => line.event === 'team.projects.event_refused').length, 3);
  assert.deepEqual(checkedRuleEvent('team_project_settings_changed', { project_id: PROJECT, rev: 0 }),
    { kind: 'settings_changed', project_id: PROJECT, rev: 0 });
  await f.projects.stopAll();
});

test('the project client\'s closed reason list holds the three settings reasons', () => {
  for (const reason of SETTINGS_REASONS) assert.ok(PROJECT_REASONS.includes(reason), reason);
});

// Live gate run 2026-12-08 (P3-4): each "A plan is accepted" milestone line raised the member's channel row to unread with badge 1. A pulse is one
// quiet line: it never counts (the host's overview recount skips system rows the same way).
test('a milestone pulse record in a live event never raises the unread count or the mention; the next message still does', () => {
  const pulse = (seq, over = {}) => ({ id: 'msg_' + String(seq).padStart(26, '0'), channel_id: 'chan_team', seq, rev: seq, author: { kind: 'system', member_id: OTHER.member_id },
    created_at: AT, edited_at: null, text: 'A plan was accepted.', thread_root_id: null, reply_count: 0, last_reply_at: null, mentions: [], refs: [], attachments: [], edits: [], reactions: {},
    pinned: null, deleted: null, served_by: null, pulse: { event: 'plan', count: null }, ...over });
  const cache = loaded([baseRow('chan_team', 'team', { rev: 4, last_seq: 2, last_read_seq: 2 })]);
  const applied = cache.applyMessage({ channel_id: 'chan_team', channel_rev: 5, message: pulse(3) });
  assert.equal(applied.status, 'applied');
  assert.deepEqual([cache.channel('chan_team').unread, cache.channel('chan_team').mention, cache.channel('chan_team').last_seq], [0, false, 3], 'the pulse is seen, not unread');
  cache.applyMessage({ channel_id: 'chan_team', channel_rev: 6, message: pulse(4, { mentions: [ME.member_id] }) });
  assert.deepEqual([cache.channel('chan_team').unread, cache.channel('chan_team').mention], [0, false], 'not even a mention');
  const { pulse: _quiet, ...member } = pulse(5, { author: { kind: 'member', member_id: OTHER.member_id }, text: 'hello' });
  cache.applyMessage({ channel_id: 'chan_team', channel_rev: 7, message: member });
  assert.equal(cache.channel('chan_team').unread, 1, 'a member’s message still counts');
});

// ----------------------------------------------------------------------------- row 226: a channel's Jenny settings

const JENNY = (extra = {}) => ({ model: null, reasoning_effort: null, read_files: true, ...extra });
const ENTRY = (extra = {}) => ({ by: OTHER.member_id, at: AT, read_files: false, ...extra });

test('chatJennyPrefs payload: a channel and at least one of a model (or null), an effort (or null) and the file switch, closed', () => {
  const base = { team_id: TEAM, channel_id: 'chan_team' };
  for (const good of [{ model: 'qwen4:35b' }, { model: null }, { reasoning_effort: 'high' }, { reasoning_effort: null },
    { reasoning_effort: 'default' }, { read_files: false }, { model: 'm', reasoning_effort: 'low', read_files: true }]) {
    assert.deepEqual(ok('chatJennyPrefs', { ...base, ...good }), { ok: true, value: { ...base, ...good } }, JSON.stringify(good));
  }
  for (const bad of [{}, { model: '' }, { model: 'team-pool' }, { model: ' padded' }, { model: 'x'.repeat(257) }, { model: 7 },
    { reasoning_effort: 'max' }, { read_files: 'no' }, { read_files: false, extra: 1 }, { read_files: false, channel_id: '../x' }]) {
    assert.equal(ok('chatJennyPrefs', { ...base, ...bad }).ok, false, JSON.stringify(bad));
  }
});

test('chatJennyPrefs sends its host operation unchanged and answers only the checked settings; a bad answer is refused', async (t) => {
  const s = await ready(t);
  s.manager.hook = async ({ operation }) => (operation === 'team.chat.jenny_prefs' ? { ok: true, rev: 6, jenny: JENNY({ read_files: false }), leak: 'x' } : null);
  assert.deepEqual(await s.call('chatJennyPrefs', { channel_id: 'chan_team', read_files: false }), { ok: true, rev: 6, jenny: JENNY({ read_files: false }) });
  assert.deepEqual(s.sent('team.chat.jenny_prefs').map((call) => call.params), [{ channel_id: 'chan_team', read_files: false }]);
  for (const bad of [{ ok: true, rev: 6 }, { ok: true, rev: -1, jenny: JENNY() }, { ok: true, rev: 6, jenny: { ...JENNY(), extra: 1 } },
    { ok: true, rev: 6, jenny: JENNY({ reasoning_effort: 'max' }) }]) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.jenny_prefs' ? bad : null);
    assert.ok(refused(await s.call('chatJennyPrefs', { channel_id: 'chan_team', read_files: false })), JSON.stringify(bad));
  }
});

test('a row keeps its Jenny settings and log from the overview as its own copy; a malformed or absent one keeps neither', () => {
  const cache = loaded([baseRow('chan_team', 'team', { ...FIELDS(), name: 'team', created_by: null, changes: [], jenny: JENNY({ model: 'm' }), jenny_log: [ENTRY()] }),
    subRow({ jenny: JENNY({ reasoning_effort: 'xhigh' }), jenny_log: [] })]);
  const team = cache.channelList().find((entry) => entry.channel_id === 'chan_team');
  assert.deepEqual([team.jenny, team.jenny_log], [JENNY({ model: 'm' }), [ENTRY()]]);
  team.jenny_log.push({});
  assert.equal(cache.channel('chan_team').jenny_log.length, 1, 'the renderer gets a copy');
  const sub = cache.channel(PSUB);
  assert.ok(sub, 'a malformed setting does not drop the row');
  assert.deepEqual([Object.hasOwn(sub, 'jenny'), Object.hasOwn(sub, 'jenny_log')], [false, false]);
});

test('a jenny event replaces the settings and appends its entry once; an older one changes nothing; a malformed one or a skipped revision is a gap', () => {
  const cache = loaded([subRow({ jenny: JENNY(), jenny_log: [] })]);
  const event = (rev, extra = {}) => ({ event_type: 'team_chat_channel', channel_id: PSUB, reason: 'jenny', channel_rev: rev, jenny: JENNY({ read_files: false }), entry: ENTRY(), ...extra });
  assert.deepEqual(cache.applyChannel(event(5)), { status: 'applied', reload: false });
  assert.deepEqual([cache.channel(PSUB).rev, cache.channel(PSUB).jenny, cache.channel(PSUB).jenny_log], [5, JENNY({ read_files: false }), [ENTRY()]]);
  assert.equal(cache.applyChannel(event(5)).status, 'applied');
  assert.equal(cache.channel(PSUB).jenny_log.length, 1, 'the same entry is not added twice');
  assert.equal(cache.applyChannel(event(4, { jenny: JENNY({ model: 'old' }), entry: ENTRY({ model: 'old', read_files: undefined }) })).status, 'gap',
    'a malformed entry is a gap');
  assert.equal(cache.applyChannel(event(4, { jenny: JENNY({ model: 'old' }), entry: ENTRY({ at: '2026-12-07T09:00:00.000Z' }) })).status, 'applied');
  assert.equal(cache.channel(PSUB).jenny.model, null, 'an older event never replaces a later one');
  assert.equal(cache.applyChannel(event(6, { jenny: { model: null } })).status, 'gap');
  assert.equal(cache.applyChannel(event(9)).status, 'gap', 'a skipped revision is a gap');
});

test('through the client, a jenny event reaches the renderer\'s channel row without a second overview', async (t) => {
  const s = await ready(t, [subRow({ jenny: JENNY(), jenny_log: [] })]);
  const before = overviewCalls(s);
  s.pushes.length = 0;
  s.event('team_chat_channel', { channel_id: PSUB, reason: 'jenny', channel_rev: 5, jenny: JENNY({ model: 'qwen4:35b' }), entry: { by: OTHER.member_id, at: AT, model: 'qwen4:35b' } });
  await s.chats.idle(s.teamId);
  await settleChats(s.chats, s.teamId, s.timers);
  const row = s.ofType('channels').at(-1)?.channels.find((entry) => entry.channel_id === PSUB);
  assert.ok(row, 'the row was pushed');
  assert.deepEqual([row.jenny, row.jenny_log], [JENNY({ model: 'qwen4:35b' }), [{ by: OTHER.member_id, at: AT, model: 'qwen4:35b' }]]);
  assert.equal(overviewCalls(s), before, 'no resync');
});

// ----------------------------------------------------------------------------- row 226: a channel's daily brief

const BRIEF_SETTINGS = { expected_rev: 0, on: true, time: '09:00', days: 'weekdays', covers: { channels: true, chats: null, decisions: false, projects: [] },
  model: null, runs_on: null, first_idle: false };
const BRIEF = { channel_id: 'chan_team', rev: 1, on: true, time: '09:00', days: 'weekdays', covers: BRIEF_SETTINGS.covers, model: null, runs_on: null,
  first_idle: false, set_by: OTHER.member_id, set_at: AT, last_run_at: null, last_result: null, paused: false };

test('chatBrief payloads: get and run a channel only; set every setting in the host\'s shape, closed', () => {
  const base = { team_id: TEAM, channel_id: 'chan_team' };
  assert.deepEqual(ok('chatBriefSet', { ...base, ...BRIEF_SETTINGS }), { ok: true, value: { ...base, ...BRIEF_SETTINGS } });
  for (const method of ['chatBriefGet', 'chatBriefRun']) {
    assert.equal(ok(method, base).ok, true, method);
    assert.equal(ok(method, { ...base, extra: 1 }).ok, false, method);
  }
  for (const bad of [{ time: '9:00' }, { days: 'weekends' }, { expected_rev: -1 }, { on: 'yes' }, { model: '' }, { extra: 1 },
    { covers: { ...BRIEF_SETTINGS.covers, chats: 'some' } }, { covers: { ...BRIEF_SETTINGS.covers, extra: 1 } }, { first_idle: undefined }]) {
    assert.equal(ok('chatBriefSet', { ...base, ...BRIEF_SETTINGS, ...bad }).ok, false, JSON.stringify(bad));
  }
});

test('chatBrief calls send their host operations and answer only the checked brief and project rows; a bad answer is refused', async (t) => {
  const s = await ready(t);
  const option = { project_id: 'project_alpha', name: 'Alpha', channel_id: 'chan_project_alpha', coverable: true, missing: 0, total: 2 };
  s.manager.hook = async ({ operation }) => ({ 'team.chat.brief_get': { ok: true, brief: BRIEF, next_at: AT, projects: [option], leak: 1 },
    'team.chat.brief_set': { ok: true, brief: BRIEF }, 'team.chat.brief_run': { ok: true } })[operation] ?? null;
  assert.deepEqual(await s.call('chatBriefGet', { channel_id: 'chan_team' }), { ok: true, brief: BRIEF, next_at: AT, projects: [option] });
  assert.deepEqual(await s.call('chatBriefSet', { channel_id: 'chan_team', ...BRIEF_SETTINGS }), { ok: true, brief: BRIEF, next_at: null });
  assert.deepEqual(await s.call('chatBriefRun', { channel_id: 'chan_team' }), { ok: true });
  assert.deepEqual(s.sent('team.chat.brief_set').map((call) => call.params), [{ channel_id: 'chan_team', ...BRIEF_SETTINGS }]);
  for (const bad of [{ ok: true, brief: { ...BRIEF, channel_id: 'chan_other' }, projects: [] }, { ok: true, brief: { ...BRIEF, rev: 0 }, projects: [] },
    { ok: true, brief: null, projects: [{ ...option, missing: -1 }] }, { ok: true, brief: null }]) {
    s.manager.hook = async ({ operation }) => (operation === 'team.chat.brief_get' ? bad : null);
    assert.ok(refused(await s.call('chatBriefGet', { channel_id: 'chan_team' })), JSON.stringify(bad));
  }
});
