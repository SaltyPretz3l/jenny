'use strict';

// new-test-file: private bookmarks on Team messages, a new surface: the store on this PC (services/team/team-bookmarks.js), its
// payload checks, its route through the team service and the entry in both message menus (renderer-team-bookmarks.js). The
// Bookmarks tab's side is in tests/renderer-message-bookmarks.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { MAX_BOOKMARKS, createTeamBookmarks } = require('../services/team/team-bookmarks');
const { validatePayload } = require('../services/team/ipc-methods');
const { createTeamService } = require('../services/team/team-service');
const { clientFilePath, saveClientFile } = require('../services/team/client-file');
const { createMemorySecureStore, tempProfile } = require('./helpers/team-client-host');
const { fakeManagers, savedRecord } = require('./helpers/team-force-local-world');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const OTHER_TEAM = 'team_CCCCCCCCCCCCCCCCCCCCCC';
const MSG = 'msg_' + '0'.repeat(25) + '1';
const msg = (n) => 'msg_' + String(n).padStart(26, '0');
const AT = '2026-12-20T10:00:00.000Z';
const channelTarget = (n = 1, over = {}) => ({ channel_id: 'chan_team', seq: n, message_id: msg(n), root_id: null, ...over });
const chatTarget = { session_id: 'sess_abc', message_id: 'm2' };
const markPayload = (target, over = {}) => ({ team_id: TEAM, target, on: true, excerpt: 'Hello.', place: 'Studio · #team', message_at: AT, ...over });

function world(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-bookmarks-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  fs.mkdirSync(path.join(userData, 'team', TEAM), { recursive: true });
  const logs = [];
  const make = () => createTeamBookmarks({ userDataPath: userData, log: (...args) => logs.push(args) });
  const file = path.join(userData, 'team', TEAM, 'bookmarks.json');
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { userData, make, file, onDisk, logs };
}

test('marked at once, idempotent, renamed only when a name is given, removed; a new store (restart) reads it', (t) => {
  const w = world(t);
  const store = w.make();
  assert.deepEqual(store.set(markPayload(channelTarget())), { ok: true });
  assert.deepEqual(w.onDisk(), { schema_version: 1, bookmarks: [{ target: channelTarget(), name: '', excerpt: 'Hello.', place: 'Studio · #team', message_at: AT, created_at: w.onDisk().bookmarks[0].created_at }] });
  const first = w.onDisk();
  assert.deepEqual(store.set(markPayload(channelTarget(), { excerpt: 'Other.' })), { ok: true });
  assert.deepEqual(w.onDisk(), first, 'marking again changes nothing');
  store.set({ team_id: TEAM, target: channelTarget(), on: true, name: 'Rates' });
  assert.equal(w.make().list([TEAM]).bookmarks[0].name, 'Rates');
  assert.equal(w.make().list([TEAM]).bookmarks[0].team_id, TEAM);
  store.set({ team_id: TEAM, target: chatTarget, on: true, excerpt: 'Chat one', created_at: '2026-12-01T10:00:00.000Z' });
  assert.equal(w.onDisk().bookmarks[1].created_at, '2026-12-01T10:00:00.000Z', 'Undo puts it back with its old time');
  store.set({ team_id: TEAM, target: channelTarget(), on: false });
  store.set({ team_id: TEAM, target: chatTarget, on: false });
  assert.deepEqual(w.make().list([TEAM]), { ok: true, bookmarks: [] });
});

test('the 201st is refused as full, and one already marked may still be renamed', (t) => {
  const w = world(t);
  const store = w.make();
  for (let n = 1; n <= MAX_BOOKMARKS; n += 1) assert.equal(store.set(markPayload(channelTarget(n))).ok, true);
  assert.equal(MAX_BOOKMARKS, 200);
  const refused = store.set(markPayload(channelTarget(201)));
  assert.deepEqual([refused.ok, refused.error.reason], [false, 'full']);
  assert.equal(store.set({ team_id: TEAM, target: channelTarget(3), on: true, name: 'kept' }).ok, true);
  assert.equal(w.onDisk().bookmarks.length, 200);
});

test('a damaged file reads as empty and is replaced; a newer schema is left alone and refuses writes; logs hold no text', (t) => {
  const w = world(t);
  fs.writeFileSync(w.file, '{ not json');
  const store = w.make();
  assert.deepEqual(store.list([TEAM]).bookmarks, []);
  assert.equal(store.set(markPayload(channelTarget(), { excerpt: 'a private sentence' })).ok, true);
  assert.equal(w.onDisk().bookmarks.length, 1);
  const kept = fs.readFileSync(w.file, 'utf8');
  t.mock.method(fs, 'openSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  assert.equal(store.set(markPayload(channelTarget(2))).ok, false, 'a file that cannot be read just now is not replaced');
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(w.file, 'utf8'), kept);
  const newer = JSON.stringify({ schema_version: 2, bookmarks: [] });
  fs.writeFileSync(w.file, newer);
  const refused = w.make().set(markPayload(channelTarget()));
  assert.equal(refused.ok, false);
  assert.equal(fs.readFileSync(w.file, 'utf8'), newer);
  for (const entry of w.logs) assert.ok(!JSON.stringify(entry).includes('private'));
});

test('a team with no directory is never given one back, and a bad entry in the file is dropped', (t) => {
  const w = world(t);
  const store = w.make();
  assert.equal(store.set({ ...markPayload(channelTarget()), team_id: OTHER_TEAM }).ok, false);
  assert.equal(fs.existsSync(path.join(w.userData, 'team', OTHER_TEAM)), false);
  store.set(markPayload(channelTarget()));
  const kept = w.onDisk();
  kept.bookmarks.push({ ...kept.bookmarks[0], target: channelTarget(2), extra: 1 }, { ...kept.bookmarks[0], target: { ...channelTarget(3), seq: 0 } });
  fs.writeFileSync(w.file, JSON.stringify(kept));
  assert.equal(w.make().list([TEAM]).bookmarks.length, 1);
});

test('payloads are closed: an extra field, a bad id, a long or ill-formed text are refused', () => {
  const ok = markPayload(channelTarget());
  assert.equal(validatePayload('bookmarksList', {}).ok, true);
  assert.equal(validatePayload('bookmarkSet', ok).ok, true);
  assert.equal(validatePayload('bookmarkSet', markPayload(chatTarget)).ok, true);
  assert.equal(validatePayload('bookmarkSet', markPayload(channelTarget(2, { root_id: MSG, channel_id: 'chan_project_project_a' }))).ok, true);
  assert.equal(validatePayload('bookmarkSet', { team_id: TEAM, target: chatTarget, on: false }).ok, true);
  const bad = [
    ['bookmarksList', { team_id: TEAM }], ['bookmarkSet', { ...ok, extra: 1 }], ['bookmarkSet', { ...ok, team_id: '..' }],
    ['bookmarkSet', markPayload({ ...channelTarget(), extra: 1 })], ['bookmarkSet', markPayload({ ...chatTarget, seq: 1 })],
    ['bookmarkSet', markPayload(channelTarget(1, { message_id: '../x' }))], ['bookmarkSet', markPayload(channelTarget(1, { channel_id: 'nope' }))],
    ['bookmarkSet', markPayload(channelTarget(1, { seq: 0 }))], ['bookmarkSet', markPayload(channelTarget(1, { root_id: undefined }))],
    ['bookmarkSet', markPayload({ session_id: 'x', message_id: 'm' })], ['bookmarkSet', markPayload({ session_id: 'sess_a', message_id: 'a/b' })],
    ['bookmarkSet', { ...ok, name: 'n'.repeat(81) }], ['bookmarkSet', { ...ok, excerpt: 'e'.repeat(81) }], ['bookmarkSet', { ...ok, place: 'p'.repeat(201) }],
    ['bookmarkSet', { ...ok, excerpt: '\uD800' }], ['bookmarkSet', { ...ok, message_at: 'yesterday' }], ['bookmarkSet', { ...ok, on: 'yes' }],
  ];
  for (const [method, payload] of bad) assert.equal(validatePayload(method, payload).ok, false, method + ' ' + JSON.stringify(payload).slice(0, 80));
});

function serviceOver(t, records) {
  const userDataPath = tempProfile(t, 'jenny-team-bookmarks-');
  const secureStore = createMemorySecureStore();
  for (const record of records) {
    assert.equal(saveClientFile(userDataPath, record).ok, true);
    secureStore.values.set(`team_device_key:${record.team_id}`, 'seed');
  }
  const managers = fakeManagers();
  const logs = [];
  const service = createTeamService({ userDataPath, getSecureStore: () => secureStore, createManager: managers.createManager,
    spawnChild: () => { throw new Error('no child expected'); }, now: () => 1_000_000, log: (...args) => logs.push(args) });
  t.after(() => service.stopAll().catch(() => {}));
  return { userDataPath, service, managers, logs };
}

test('through the service: offline set and list over the teams this PC belongs to; leaving, removing and revocation forget', async (t) => {
  const [a, b, c] = [savedRecord(), savedRecord(), savedRecord()];
  const w = serviceOver(t, [a, b, c]);
  const set = (record, text) => w.service.handle('bookmarkSet', { team_id: record.team_id, target: channelTarget(), on: true, excerpt: text });
  const listed = async () => (await w.service.handle('bookmarksList', {})).bookmarks.map((x) => x.excerpt).sort();
  for (const [record, text] of [[a, 'alpha words'], [b, 'beta words'], [c, 'gamma words']]) assert.deepEqual(await set(record, text), { ok: true });
  assert.deepEqual(await listed(), ['alpha words', 'beta words', 'gamma words'], 'before any connection');
  assert.equal((await w.service.handle('bookmarkSet', { team_id: TEAM, target: channelTarget(), on: true })).error.reason, 'team_not_found');
  await w.service.startExisting();
  const managerOf = (record) => w.managers.made.find((m) => m.teamId === record.team_id);
  const revoked = managerOf(c);
  const read = revoked.snapshot;
  revoked.snapshot = () => ({ ...read(), state: 'revoked' });
  assert.deepEqual(await listed(), ['alpha words', 'beta words'], 'a revoked team is left out');
  assert.equal((await set(c, 'again')).error.reason, 'team_not_found');
  assert.deepEqual(await w.service.handle('leave', { team_id: a.team_id }), { ok: true });
  assert.deepEqual(await w.service.handle('removeTeam', { team_id: b.team_id }), { ok: true });
  assert.deepEqual(await listed(), []);
  assert.equal(saveClientFile(w.userDataPath, a).ok, true, 'the same team joined again');
  assert.deepEqual(await listed(), []);
  for (const entry of w.logs) assert.ok(!JSON.stringify(entry).includes('words'), 'never a text in a log');
});

test('being removed (revoked) deletes the file, at the change and at the next start', async (t) => {
  const record = savedRecord();
  const w = serviceOver(t, [record]);
  const file = path.join(path.dirname(clientFilePath(w.userDataPath, record.team_id)), 'bookmarks.json');
  await w.service.handle('bookmarkSet', { team_id: record.team_id, target: channelTarget(), on: true });
  assert.equal(fs.existsSync(file), true);
  assert.equal(saveClientFile(w.userDataPath, { ...record, state_seen: 'revoked' }).ok, true);
  await w.service.startExisting();
  assert.equal(fs.existsSync(file), false);
});

// ---- the menus

const { flush, DOT, OTHER, CHAN, message, msgId, menu, menuLabels, openChat, openThreadChat, channelRow, openThreadFrom, reply, rootMsg, threadOf, memberTeam } = require('./helpers/team-settings-harness');
const { mount } = require('./helpers/team-conversation-mount');
const { snapshot, S1, MAYA, message: chatMessage } = require('./helpers/team-project-renderer-host');

const item = (h, label) => [...menu(h).querySelectorAll('.inv-context-menu-item')].find((el) => el.textContent.trim() === label);
const openMore = (row) => row.querySelector('[data-team-msg-action="more"]').click();
const sent = (h, method) => h.calls.filter((c) => c.method === method).map((c) => c.payload);
const toastText = (h) => [...h.window.document.querySelectorAll('.team-copied')].map((el) => el.textContent).join(' ');
const bookmarkModule = () => require('../renderer/team/renderer-team-bookmarks');

test('a channel message: Bookmark sends its first sentence and place, the entry turns to Remove bookmark, full is said', async (t) => {
  let answer = { ok: true };
  const { h } = await openChat({ messages: [message(1, { text: '<img src=x> First one. Second one.', author: { kind: 'member', member_id: DOT } })], answers: { bookmarksList: { ok: true, bookmarks: [] }, bookmarkSet: () => answer } });
  t.after(h.restore);
  openMore(channelRow(h, 1));
  assert.ok(menuLabels(h).includes('Bookmark'));
  item(h, 'Bookmark').click();
  await flush();
  const [payload] = sent(h, 'bookmarkSet');
  assert.equal(validatePayload('bookmarkSet', payload).ok, true);
  assert.deepEqual(payload.target, { channel_id: CHAN, seq: 1, message_id: msgId(1), root_id: null });
  assert.equal(payload.excerpt, '<img src=x> First one.');
  assert.match(payload.place, / · #team$/);
  assert.equal(payload.on, true);
  assert.match(toastText(h), /Bookmarked\. Find it in Chats, under Bookmarks\./);
  openMore(channelRow(h, 1));
  assert.ok(menuLabels(h).includes('Remove bookmark'));
  item(h, 'Remove bookmark').click();
  await flush();
  assert.deepEqual(sent(h, 'bookmarkSet')[1], { team_id: OTHER, target: payload.target, on: false });
  assert.match(toastText(h), /Bookmark removed\./);
  answer = { ok: false, error: { reason: 'full' } };
  openMore(channelRow(h, 1));
  item(h, 'Bookmark').click();
  await flush();
  assert.match(toastText(h), /This team already has 200 bookmarks\. Remove one first\./);
});

test('a read-only member offline has the entry; a deleted message does not', async (t) => {
  const gone = message(2, { text: '', deleted: { by: DOT, at: AT } });
  const { h } = await openChat({ messages: [message(1), gone], teams: [memberTeam({ role: 'read_only' })] });
  t.after(h.restore);
  h.listeners.state({ teams: [memberTeam({ role: 'read_only', state: 'offline' })] });
  await flush();
  openMore(channelRow(h, 1));
  assert.ok(menuLabels(h).includes('Bookmark'));
  openMore(channelRow(h, 2));
  assert.ok(!menuLabels(h).includes('Bookmark'));
});

test('a thread reply carries its root', async (t) => {
  const { h } = await openThreadChat({ answers: { chatThread: { ok: true, root: rootMsg(), replies: [reply(3)], has_more: false }, bookmarkSet: { ok: true } } });
  t.after(h.restore);
  await openThreadFrom(h);
  const row = threadOf(h).querySelector(`.team-msg[data-message-id="${msgId(3)}"]`);
  openMore(row);
  item(h, 'Bookmark').click();
  await flush();
  assert.deepEqual(sent(h, 'bookmarkSet')[0].target, { channel_id: CHAN, seq: 3, message_id: msgId(3), root_id: msgId(2) });
});

test('no bookmarkSet on the bridge: no entry', () => {
  const api = bookmarkModule();
  assert.equal(api.menuItem({ jennyShell: { team: {} } }, TEAM, { target: chatTarget }, () => {}), null);
});

test('a Project Chat row: Bookmark sends the conversation target with the team and title; a deleted one has none', async (t) => {
  const shown = [];
  const saved = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => shown.push(opts), hide: () => {} };
  t.after(() => { if (saved === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = saved; });
  const mine = chatMessage('m1', 'user', 'Why twice? Tell me.', { author: { kind: 'member', member_id: MAYA } });
  const gone = chatMessage('m3', 'user', '', { kind: 'team_message', author: { kind: 'member', member_id: MAYA }, mentions: [], reactions: {}, edits: [], deleted: { at: 'x' } });
  const teamStore = require('../renderer/team/renderer-team-store').getTeamStore();
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [mine, chatMessage('m2', 'assistant', 'It reads it once.'), gone] }) } });
  teamStore.snapshot().teams = [{ team_id: OTHER, team_name: 'Dot lab' }];
  t.after(() => { teamStore.snapshot().teams = []; });
  const calls = [];
  m.window.jennyShell = { team: { bookmarksList: async () => ({ ok: true, bookmarks: [] }), bookmarkSet: async (payload) => { calls.push(payload); return { ok: true }; } } };
  await flush();
  const rowOf = (id) => [...m.root.querySelectorAll('.team-msg')].find((el) => el.dataset.messageId === id || el.dataset.turnId === id);
  const open = (el) => { el.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })); return shown.at(-1).items; };
  const entry = (el) => open(el).find((i) => i.value === 'bookmark');
  assert.equal(entry(rowOf('m3')), undefined, 'not on a deleted message');
  assert.equal(entry(rowOf('m1')).label, 'Bookmark');
  entry(rowOf('m1')).action();
  await flush();
  assert.deepEqual(calls[0].target, { session_id: S1, message_id: 'm1' });
  assert.equal(calls[0].excerpt, 'Why twice?');
  assert.equal(calls[0].place, 'Dot lab · Palette loader cleanup');
  assert.equal(validatePayload('bookmarkSet', calls[0]).ok, true);
  assert.equal(entry(rowOf('m1')).label, 'Remove bookmark');
  entry(rowOf('after:m1')).action();
  await flush();
  assert.deepEqual(calls[1].target, { session_id: S1, message_id: 'm2' }, 'Jenny’s row bookmarks its saved answer');
});
