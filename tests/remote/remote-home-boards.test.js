'use strict';

// new-test-file: memory, Home, the calendar, usage and the owner's boards from a phone (row 277, Wave 5, G24), over the
// real settings, calendar and board services.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const { createBoardProposals } = require('../../services/boards/board-proposals');
const { createBoardService } = require('../../services/boards/board-service');
const { createBoardStore } = require('../../services/boards/board-store');
const { CalendarService } = require('../../services/calendar-service');
const { createRemoteAssets } = require('../../services/remote/remote-assets');
const { createRemoteBoardsAdapter } = require('../../services/remote/remote-boards-adapter');
const { validateParams } = require('../../services/remote/remote-contracts');
const { createRemoteHomeAdapter } = require('../../services/remote/remote-home-adapter');
const { createRemoteMemoryAdapter } = require('../../services/remote/remote-memory-adapter');
const { createSessionAccess } = require('../../services/remote/remote-session-access');
const { ShellConfigService } = require('../../services/shell-config-service');
const { cleanupTrackedResources, createTrackedTempDir } = require('../helpers/resource-cleanup');
const { PHONE } = require('./helpers/remote-code-world');

test.afterEach(async () => cleanupTrackedResources());

// A chat phones may see, one that is locked down, and `gone`, which is no longer there.
const CHATS = new Map([
  ['s_open', { id: 's_open', title: 'Open', project_id: 'project_alpha' }],
  ['s_locked', { id: 's_locked', title: 'Locked', project_id: 'project_alpha', lockdown: true }],
]);

function world(extra = {}) {
  const backendService = {
    featureFlags: {},
    sessionStore: { getSessionSummary: (id) => CHATS.get(id) || null, listSessions: () => [...CHATS.values()] },
    projectService: { list: () => [{ id: 'project_alpha', name: 'Alpha' }], get: (id) => (id === 'project_alpha' ? { id, name: 'Alpha' } : null) },
    ...extra,
  };
  const sessionAccess = createSessionAccess({ backendService });
  const assets = createRemoteAssets({ backendService, isVisibleSession: (id) => sessionAccess.isVisible(id) });
  // Through the closed schema first, as the router does it.
  const via = (handlers) => async (operation, params = {}) => {
    try { validateParams(operation, params); return await handlers[operation](PHONE, params, {}); } catch (err) {
      if (!err.reason) throw err;
      return `${err.reason}/${err.detail}`;
    }
  };
  return { backendService, sessionAccess, assets, via };
}

/* ---- memory ---- */

function memoryWorld() {
  const state = {
    rows: [
      { id: 1, project_id: 'project_alpha', session_id: 's_open', lesson_text: 'Likes tea', lesson_kind: 'preference', revision: 3, updated_at: '2026-12-01', always_on: false, content_fingerprint: 'x' },
      { id: 2, project_id: 'project_alpha', session_id: 's_locked', lesson_text: 'SECRET', lesson_kind: 'fact', revision: 1 },
      { id: 3, project_id: 'project_general', session_id: 'gone', lesson_text: 'From a deleted chat', lesson_kind: 'fact', revision: 1, protected: true },
    ],
    waiting: [
      { session_id: 's_open', content_fingerprint: `sha256:${'a'.repeat(64)}`, project_id: 'project_alpha', lesson_text: 'Works on Fridays', lesson_kind: 'fact' },
      { session_id: 's_locked', content_fingerprint: `sha256:${'b'.repeat(64)}`, project_id: 'project_alpha', lesson_text: 'SECRET TOO', lesson_kind: 'fact' },
    ],
    calls: [], answer: null,
  };
  const call = (name, done) => async (...args) => { state.calls.push([name, ...args]); return state.answer || { [done]: true, operation_id: 'change_1' }; };
  const w = world({
    getMemoryStatus: async () => ({ available: state.available !== false }),
    listApprovedMemories: async () => ({ memories: state.rows }), listPendingMemories: async () => ({ candidates: state.waiting }),
    updateApprovedMemory: call('update', 'updated'), deleteApprovedMemory: call('delete', 'deleted'), undoApprovedMemoryChange: call('undo', 'undone'),
    acceptPendingMemory: call('accept', 'accepted'), deletePendingMemory: call('dismiss', 'deleted'),
  });
  return { state, run: w.via(createRemoteMemoryAdapter(w).handlers) };
}

test('memories of a locked-down chat are not there: not listed, not changed, not decided', async () => {
  const { state, run } = memoryWorld();
  const list = await run('memory.list');
  assert.deepEqual(list.memories.map((row) => [row.memory_id, row.text, row.project_name]), [[1, 'Likes tea', 'Alpha'], [3, 'From a deleted chat', '']]);
  assert.deepEqual(list.waiting.map((row) => row.text), ['Works on Fridays']);
  assert.equal(JSON.stringify(list).includes('SECRET'), false);
  const hidden = { memory_id: 2, project_id: 'project_alpha', revision: 1 };
  assert.equal(await run('memory.update', { ...hidden, text: 'x' }), 'not_found/null');
  assert.equal(await run('memory.forget', hidden), 'not_found/null');
  assert.equal(await run('memory.decide', { session_id: 's_locked', fingerprint: `sha256:${'b'.repeat(64)}`, project_id: 'project_alpha', keep: true }), 'not_found/null');
  assert.deepEqual(state.calls, []);
});

test('a chat that cannot be read hides what came from it', async () => {
  const w = world({});
  assert.deepEqual(['s_open', 's_locked', 's_gone'].map((id) => w.sessionAccess.isHidden(id)), [false, true, false]);
  w.backendService.sessionStore.getSessionSummary = () => { throw new Error('disk'); };
  assert.equal(w.sessionAccess.isHidden('s_locked'), true);
});

test('a memory is changed, forgotten, undone and decided on the revision the phone saw', async () => {
  const { state, run } = memoryWorld();
  const at = { memory_id: 1, project_id: 'project_alpha', revision: 3 };
  assert.deepEqual(await run('memory.update', { ...at, text: 'Likes coffee' }), { done: true, change_id: 'change_1' });
  await run('memory.update', { ...at, always_on: true });
  await run('memory.forget', at);
  await run('memory.undo', { change_id: 'change_1', project_id: 'project_alpha' });
  const waiting = { session_id: 's_open', fingerprint: `sha256:${'a'.repeat(64)}`, project_id: 'project_alpha' };
  await run('memory.decide', { ...waiting, keep: true });
  await run('memory.decide', { ...waiting, keep: false });
  assert.deepEqual(state.calls, [
    ['update', 1, { lesson_text: 'Likes coffee' }, 'project_alpha', { expectedRevision: 3 }],
    ['update', 1, { always_on: true }, 'project_alpha', { expectedRevision: 3 }],
    ['delete', 1, 'project_alpha', { expectedRevision: 3 }],
    ['undo', 'change_1', 'project_alpha'],
    ['accept', 's_open', `sha256:${'a'.repeat(64)}`, 'project_alpha'], ['dismiss', 's_open', `sha256:${'a'.repeat(64)}`, 'project_alpha'],
  ]);
  assert.equal(await run('memory.update', at), 'invalid_request/bad_params', 'nothing to change');
  state.answer = { updated: false, status: 'conflict' };
  assert.equal(await run('memory.update', { ...at, text: 'x' }), 'stale_approval/memory_changed');
  state.answer = { deleted: false, status: 'refused', reason: 'protected' };
  assert.equal(await run('memory.forget', at), 'invalid_request/memory_protected');
  state.available = false;
  assert.deepEqual(await run('memory.list'), { available: false, memories: [], waiting: [] });
});

/* ---- Home, the calendar, usage ---- */

function homeWorld({ usageHistory = null } = {}) {
  const configService = new ShellConfigService({ userDataPath: createTrackedTempDir('jenny-remote-home-') });
  const feeds = new EventEmitter();
  feeds.getHomeConfig = () => ({});
  let value;
  const calendar = new CalendarService({ configService: feeds, store: { read: (empty) => (value === undefined ? empty : value), writeImmediate: (next) => { value = next; } } });
  const w = world({ configService, usageHistory });
  return { configService, calendar, run: w.via(createRemoteHomeAdapter({ ...w, appServices: { getCalendar: () => calendar } }).handlers) };
}

test('open loops: added, edited, put off, done, opened again and deleted; one of a locked-down chat is not there', async () => {
  const { configService, run } = homeWorld();
  configService.upsertFollowUp({ label: 'SECRET loop', sessionId: 's_locked' });
  const added = await run('home.loop_add', { label: 'Call the bank', details: 'About\nthe card' });
  assert.deepEqual(added.loops.map((row) => [row.label, row.details, row.state]), [['Call the bank', 'About the card', 'open']]);
  const loop_id = added.loops[0].loop_id;
  assert.equal((await run('home.loop_edit', { loop_id, label: 'Call the bank today' })).loops[0].details, 'About the card', 'the details stay');
  const later = (await run('home.loop_move', { loop_id, to: 'tomorrow' })).loops[0];
  assert.equal(later.state, 'later');
  assert.ok(later.until);
  assert.equal((await run('home.loop_move', { loop_id, to: 'done' })).loops[0].state, 'done');
  assert.equal(await run('home.loop_move', { loop_id, to: 'tomorrow' }), 'invalid_request/loop_done');
  assert.equal((await run('home.loop_move', { loop_id, to: 'open' })).loops[0].state, 'open');
  const hidden = configService.getState().followUps.find((row) => row.label === 'SECRET loop').id;
  assert.equal(await run('home.loop_delete', { loop_id: hidden }), 'not_found/null');
  assert.deepEqual((await run('home.loop_delete', { loop_id })).loops, []);
});

test('a scratchpad note typed on the PC meanwhile is not written over', async () => {
  const { configService, run } = homeWorld();
  configService.updateHomeConfig({ scratchpad: { notes: [{ id: 'n1', title: 'List', text: 'milk' }, { id: 'n2', title: 'Other', text: 'keep' }] } });
  const saved = await run('home.note_save', { note_id: 'n1', was: 'milk', text: 'milk, eggs' });
  assert.deepEqual(saved.notes.map((note) => [note.note_id, note.text]), [['n1', 'milk, eggs'], ['n2', 'keep']]);
  assert.equal(await run('home.note_save', { note_id: 'n1', was: 'milk', text: 'bread' }), 'stale_approval/note_changed');
  assert.equal(await run('home.note_save', { note_id: 'n9', was: '', text: 'x' }), 'not_found/null');
});

test('the calendar: an event is made, one time of a repeating one is changed, and it is deleted', async () => {
  const { calendar, run } = homeWorld();
  assert.deepEqual(await run('calendar.create', { title: 'Standup', start: '2026-12-21T09:00', end: '2026-12-21T09:15', repeats: 'daily', notes: 'Bring\ncoffee' }), { saved: true });
  const week = { start: '2026-12-21', end: '2026-12-23' };
  const before = await run('calendar.list', week);
  assert.deepEqual(before.events.map((row) => [row.title, row.start, row.repeats, row.first_start]).slice(0, 2),
    [['Standup', '2026-12-21T09:00', 'daily', '2026-12-21T09:00'], ['Standup', '2026-12-22T09:00', 'daily', '2026-12-21T09:00']]);
  const event_id = before.events[0].event_id;
  const seen_at = before.events[0].changed_at;
  assert.equal(await run('calendar.update', { event_id, seen_at: 'older', title: 'x', start: '2026-12-21T09:00' }), 'stale_approval/event_changed');
  await run('calendar.update', { event_id, seen_at, title: 'Late standup', start: '2026-12-22T10:00', end: '2026-12-22T10:15', only: '2026-12-22T09:00' });
  const after = (await run('calendar.list', week)).events.map((row) => [row.title, row.start, row.notes]);
  assert.ok(after.some((row) => row[0] === 'Late standup' && row[1] === '2026-12-22T10:00' && row[2] === 'Bring\ncoffee'), JSON.stringify(after));
  assert.ok(after.some((row) => row[0] === 'Standup' && row[1] === '2026-12-21T09:00'));
  assert.equal(await run('calendar.create', { title: 'x', start: '2026-02-31T09:00' }), 'invalid_request/bad_event');
  assert.equal(await run('calendar.list', { start: '2026-12-23', end: '2026-12-21' }), 'invalid_request/bad_params');
  assert.equal(await run('calendar.delete', { event_id: 'event_gone' }), 'not_found/null');
  await run('calendar.delete', { event_id });
  assert.deepEqual(calendar.getState().events.map((event) => event.title), ['Late standup']);
});

test('usage is totals and model names, and an empty history is not an error', async () => {
  const empty = await homeWorld().run('usage.stats');
  assert.deepEqual(Object.keys(empty.ranges), ['1d', '7d', '30d', 'all']);
  assert.equal(empty.ranges.all.turns, 0);
});

/* ---- the owner's boards ---- */

function boardWorld() {
  const userDataPath = createTrackedTempDir('jenny-remote-boards-');
  const service = createBoardService({ store: createBoardStore({ userDataPath }), makeId: () => crypto.randomUUID(), isEnabled: () => true, projectExists: () => true });
  const proposals = createBoardProposals({ service, store: createBoardStore({ userDataPath }), makeId: () => crypto.randomUUID(), getFiles: () => null });
  const pictures = new Map();
  const w = world({ getBoardService: () => service, boardProposals: proposals, boardPictures: { read: async (asset) => pictures.get(asset) || { ok: false } } });
  return { ...w, service, proposals, pictures, run: w.via(createRemoteBoardsAdapter(w).handlers) };
}

test('a board: made, a note added, edited, moved and removed on the revisions the phone saw, and undone', async () => {
  const { run } = boardWorld();
  const { board: { board_id } } = await run('boards.create', { project_id: 'project_alpha', name: 'Plan' });
  assert.deepEqual((await run('boards.list', { project_id: 'project_alpha' })).boards.map((row) => row.name), ['Plan']);
  const added = await run('boards.change', { board_id, action: 'add_note', text: 'First\nline' });
  const card = added.board.cards[0];
  assert.deepEqual([card.kind, card.text, added.can_undo], ['note', 'First\nline', true]);
  const edited = (await run('boards.change', { board_id, action: 'edit_note', card_id: card.card_id, content_rev: card.content_rev, text: 'Second' })).board.cards[0];
  assert.equal(edited.text, 'Second');
  assert.equal(await run('boards.change', { board_id, action: 'edit_note', card_id: card.card_id, content_rev: card.content_rev, text: 'Third' }), 'stale_approval/card_changed');
  const moved = (await run('boards.change', { board_id, action: 'move', card_id: card.card_id, geo_rev: edited.geo_rev, x: 400, y: -20 })).board.cards[0];
  assert.deepEqual([moved.x, moved.y], [400, -20]);
  assert.deepEqual((await run('boards.change', { board_id, action: 'remove', card_id: card.card_id, content_rev: moved.content_rev })).board.cards, []);
  assert.equal((await run('boards.undo', { board_id })).board.cards.length, 1);
  await run('boards.rename', { board_id, name: 'Plan B' });
  assert.ok((await run('boards.delete', { board_id })).restorable_until);
  assert.equal(await run('boards.get', { board_id }), 'not_found/null');
  assert.deepEqual(await run('boards.restore', { board_id }), { restored: true });
  assert.equal((await run('boards.get', { board_id })).board.name, 'Plan B');
  assert.equal(await run('boards.list', { project_id: 'project_none' }), 'not_found/null');
});

test('a card of a chat phones may not see says only that it is one, and a proposal from that chat is not shown', async () => {
  const { service, proposals, run } = boardWorld();
  const { board } = await service.create({ projectId: 'project_alpha', name: 'Plan' });
  const chat = (n, session_id, title) => ({ op: 'card.add', card: { id: `00000000-0000-4000-8000-00000000000${n}`, kind: 'chat', data: { session_id, title, excerpt: title } } });
  const applied = await service.apply({ boardId: board.id, batch: { batch_id: 'seed', board_id: board.id, ops: [chat(1, 's_open', 'Open chat'), chat(2, 's_locked', 'SECRET chat')] } });
  assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 200));
  const text = ['```board', 'note From Jenny', '```'].join('\n');
  for (const [sessionId, messageId] of [['s_open', 'm1'], ['s_locked', 'm2']]) {
    assert.equal((await proposals.record({ boardId: board.id, sessionId, messageId, text, sentWhole: [] })).ok, true);
  }
  const seen = await run('boards.get', { board_id: board.id });
  assert.equal(JSON.stringify(seen).includes('SECRET'), false);
  assert.equal(seen.board.cards.filter((card) => card.hidden).length, 1);
  assert.equal(seen.proposals.length, 1);
  const { proposal_id } = seen.proposals[0];
  const hidden = (await proposals.list({ boardId: board.id })).proposals.map((row) => row.id).find((id) => id !== proposal_id);
  assert.equal(await run('boards.decide', { board_id: board.id, proposal_id: hidden, accept: true }), 'stale_approval/proposal_changed');
  const after = await run('boards.decide', { board_id: board.id, proposal_id, accept: true });
  assert.deepEqual([after.proposals.length, after.board.cards.filter((card) => card.kind === 'note').map((card) => card.text)], [0, ['From Jenny']]);
  // Nor by its name in a change someone else's chat proposed.
  const cards = Object.values((await service.get({ boardId: board.id })).board.cards);
  const alias = (title) => cards.find((card) => card.data.title === title).alias;
  const naming = ['```board', `remove ${alias('SECRET chat')}`, `remove ${alias('Open chat')}`, `${alias('Open chat')} -> ${alias('SECRET chat')}`, '```'].join('\n');
  assert.equal((await proposals.record({ boardId: board.id, sessionId: 's_open', messageId: 'm3', text: naming, sentWhole: [] })).ok, true);
  const named = await run('boards.get', { board_id: board.id });
  assert.equal(JSON.stringify(named).includes('SECRET'), false);
  assert.deepEqual(named.proposals.flatMap((proposal) => proposal.changes).filter((change) => change.type !== 'note').map((change) => [change.type, change.summary]).sort(),
    [['connect', { from: 'Open chat' }], ['remove', {}], ['remove', { label: 'Open chat' }]]);
});

test('only a picture that is on the board is handed to the phone; boards that are off say so', async () => {
  const { service, pictures, assets, backendService, run } = boardWorld();
  const [on, off] = ['a'.repeat(64), 'b'.repeat(64)];
  for (const asset of [on, off]) pictures.set(asset, { ok: true, bytes: Buffer.from('png'), mime: 'image/png' });
  const { board } = await service.create({ projectId: 'project_alpha', name: 'Plan' });
  const applied = await service.apply({ boardId: board.id, batch: { batch_id: 'seed', board_id: board.id, ops: [
    { op: 'card.add', card: { id: '00000000-0000-4000-8000-000000000001', kind: 'image', data: { asset: on, width: 10, height: 10, alt: 'Sketch' } } }] } });
  assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 200));
  const { asset_id } = await run('boards.picture', { board_id: board.id, picture: on });
  assert.equal((await assets.read(PHONE, asset_id)).mime, 'image/png');
  assert.equal(await run('boards.picture', { board_id: board.id, picture: off }), 'not_found/picture');
  backendService.getBoardService = () => null;
  assert.equal(await run('boards.list', { project_id: 'project_alpha' }), 'invalid_request/boards_off');
});
