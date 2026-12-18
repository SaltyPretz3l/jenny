'use strict';

// The side-thread panel of a shared project conversation (row 223 Phase 2, C3): the reply counts, the bring-in excerpt and
// the panel built straight on a jsdom document with a faked host call.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const action = require('../renderer/inventory/action-button');
const thread = require('../renderer/team/renderer-team-project-thread');

globalThis.inventory = { actionButton: action.actionButton || action };

const DOT = 'member_dot';
const MAYA = 'member_maya';
const NAMES = { [DOT]: 'Dot', [MAYA]: 'Maya' };
const ROLES = { [DOT]: 'Writer', [MAYA]: 'Admin' };
const ROOT = 'm_root';
const flush = () => new Promise((resolve) => setImmediate(resolve));
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const reply = (id, member_id, text, over = {}) => ({ id, author: { kind: 'member', member_id }, text, created_at: '2026-12-07T10:0' + id.slice(-1) + ':00.000Z', edited_at: null, edits: [], reactions: {}, deleted: null, ...over });
const threadAnswer = (replies, rev = 5) => ({ ok: true, rev, thread: { root_id: ROOT, root_kind: 'message', created_at: '2026-12-07T10:00:00.000Z', reply_count: replies.length, last_reply_at: '2026-12-07T10:09:00.000Z', replies } });

function mount(over = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const calls = [];
  const answers = {};
  const state = { write: true, online: true, shown: [], brought: [] };
  const call = async (method, payload) => {
    calls.push([method, payload]);
    const a = answers[method];
    return typeof a === 'function' ? a(payload) : a;
  };
  const counts = thread.createThreadCounts();
  const roots = { [ROOT]: { what: 'Maya’s message', text: 'Should the footer move?\nMore words' } };
  const panel = thread.createThreadPanel({ host, doc, call, counts, me: () => DOT, mayWrite: () => state.write, online: () => state.online,
    nameOf: (id) => NAMES[id] || '', roleOf: (id) => ROLES[id] || '', timeText: () => '10:05', markdown: (t) => '<p>' + esc(t) + '</p>',
    errorText: (e) => 'Refused: ' + (e && e.reason), rootInfo: (id) => roots[id] || null, onShow: (id, kind) => state.shown.push([id, kind]),
    onBring: (text) => state.brought.push(text), createReactions: null, ...over });
  return { dom, doc, host, calls, answers, state, counts, panel, roots, window: dom.window };
}

test('open a thread: head, note, count, reply rows with the author tooltip, edited and deleted; Show in chat', async () => {
  const m = mount();
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Yes, **move** it'), reply('r2', DOT, 'Agreed', { edited_at: '2026-12-07T10:03:00.000Z' }),
    reply('r3', MAYA, '', { deleted: { by: MAYA, at: '2026-12-07T10:04:00.000Z' } })]);
  m.panel.open(ROOT, 'message');
  assert.equal(m.host.querySelector('.team-col-thread__on b').textContent, 'Thread on Maya’s message');
  assert.equal(m.host.querySelector('.team-col-thread__scroll').textContent.trim(), 'Loading replies…');
  await flush();
  assert.deepEqual(m.calls[0], ['conversationThreadRead', { root_id: ROOT }]);
  assert.equal(m.host.querySelector('.team-col-thread__note').textContent, 'Jenny does not read threads. Bring what you agree on into the chat.');
  const scroll = m.host.querySelector('.team-scroll.team-col-thread__scroll');
  assert.deepEqual([scroll.getAttribute('role'), scroll.getAttribute('aria-label')], ['log', 'Replies']);
  assert.equal(scroll.querySelector('.team-thread__count').textContent, '3 replies');
  const rows = [...scroll.querySelectorAll('.team-msg[data-message-id]')];
  assert.deepEqual(rows.map((r) => r.dataset.messageId), ['r1', 'r2', 'r3']);
  assert.equal(rows[0].querySelector('.team-msg__author').title, 'Maya · Admin');
  assert.equal(rows[0].querySelector('.team-msg__text strong'), null, 'markdown goes through o.markdown only');
  assert.ok(rows[1].querySelector('[data-team-msg-action="versions"]'), 'the edited button');
  assert.match(rows[2].querySelector('.team-msg__deleted').textContent, /deleted by ⁨?Maya/);
  m.host.querySelector('[data-thread-action="show"]').click();
  assert.deepEqual(m.state.shown, [[ROOT, 'message']]);
  m.panel.dispose();
});

// ------------------------------------------------------------ helpers for the flows below

function typeIn(m, el, value) { el.value = value; el.dispatchEvent(new m.window.Event('input', { bubbles: true })); }
function key(m, el, k, extra = {}) { const e = new m.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }); el.dispatchEvent(e); return e; }
function fakeMenu(t) {
  const shown = [];
  const saved = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => shown.push(opts), hide: () => { const last = shown[shown.length - 1]; if (last) last.onHide(); } };
  t.after(() => { if (saved === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = saved; });
  return shown;
}
function choose(shown, value) { const opts = shown[shown.length - 1]; opts.onHide(); opts.items.find((i) => i.value === value).action(); }
async function opened(replies, over = {}) {
  const m = mount(over);
  m.answers.conversationThreadRead = threadAnswer(replies);
  m.panel.open(ROOT, 'message');
  await flush();
  m.calls.length = 0;
  return m;
}
const reads = (m) => m.calls.filter(([method]) => method === 'conversationThreadRead').length;

// ------------------------------------------------------------ counts

test('createThreadCounts: set skips malformed entries; apply says whether it changed; list is newest first; sig follows counts', () => {
  const counts = thread.createThreadCounts();
  counts.set([{ root_id: 'a', root_kind: 'message', reply_count: 2, last_reply_at: '2026-12-07T10:00:00.000Z' }, { root_id: '', reply_count: 1 }, { root_id: 'b', reply_count: -1 },
    { root_id: 'c', reply_count: 1.5 }, null, { root_id: 'd', root_kind: 'plan', reply_count: 1, last_reply_at: '2026-12-07T11:00:00.000Z' }, { root_id: 'e', root_kind: 'turn', reply_count: 3, last_reply_at: null }]);
  assert.deepEqual(counts.list().map((t) => t.root_id), ['d', 'a', 'e'], 'newest last reply first, no time last');
  assert.deepEqual(counts.of('a'), { reply_count: 2, last_reply_at: '2026-12-07T10:00:00.000Z' });
  assert.equal(counts.of('b'), null);
  assert.equal(counts.apply({ root_id: 'a', root_kind: 'message', reply_count: 2, last_reply_at: '2026-12-07T10:00:00.000Z', rev: 9 }), false, 'nothing changed');
  assert.deepEqual(counts.of('a'), { reply_count: 2, last_reply_at: '2026-12-07T10:00:00.000Z' });
  assert.equal(counts.apply({ root_id: 'a', root_kind: 'message', reply_count: 3, last_reply_at: '2026-12-07T12:00:00.000Z' }), true);
  assert.equal(counts.of('a').reply_count, 3);
  assert.equal(counts.list()[0].root_id, 'a');
  assert.equal(counts.apply({ root_id: 'x', reply_count: 'one' }), false, 'a malformed event changes nothing');
});

// ------------------------------------------------------------ excerpt

test('excerpt: the header cuts the root at 80; every line quoted with the name first; deleted skipped; none gives empty', () => {
  const nameOf = (id) => ({ [DOT]: 'Dot‮', [MAYA]: 'Maya' }[id] || '');
  const text = thread.excerpt({ what: 'the plan', rootText: '\n' + 'x'.repeat(120) + '\nsecond', nameOf,
    replies: [reply('r1', MAYA, 'One\ntwo'), reply('r2', DOT, 'gone', { deleted: { by: DOT, at: 1 } }), reply('r3', DOT, 'Three'), reply('r4', 'member_left', 'Bye')] });
  const lines = text.split('\n');
  const quoted = lines[0].match(/^From the thread on the plan "(.*)":$/)[1];
  assert.deepEqual([[...quoted].length, quoted.endsWith('…')], [80, true]);
  assert.deepEqual(lines.slice(1), ['> Maya: One', '> two', '> Dot: Three', '> Former member: Bye', '', '']);
  assert.ok(text.endsWith('\n\n'));
  assert.equal(thread.excerpt({ what: 'the plan', rootText: 'x', replies: [reply('r1', MAYA, 'a', { deleted: { by: MAYA, at: 1 } })], nameOf }), '');
  assert.equal(thread.EXCERPT_MAX, 4000);
});

test('excerpt: over 4,000 characters the newest replies are kept, the cut line first after the header; a lone long reply is cut', () => {
  const nameOf = (id) => NAMES[id] || '';
  const replies = Array.from({ length: 12 }, (_, i) => reply('r' + i, i % 2 ? DOT : MAYA, 'reply ' + i + ' ' + 'y'.repeat(500)));
  const text = thread.excerpt({ what: 'Dot’s message', rootText: 'Root', replies, nameOf });
  assert.ok(text.length <= 4000, String(text.length));
  const lines = text.split('\n');
  assert.equal(lines[1], '> (earlier replies left out)');
  assert.match(lines[lines.length - 3], /^> Dot: reply 11 /, 'the newest is kept');
  assert.ok(!text.includes('reply 0 '), 'the oldest left out');
  const lone = thread.excerpt({ what: 'Dot’s message', rootText: 'Root', replies: [reply('r1', DOT, 'z'.repeat(5000))], nameOf });
  assert.ok(lone.length <= 4000 && lone.endsWith('…\n\n'));
  assert.ok(!lone.includes('earlier replies'), 'nothing was left out');
  const small = thread.excerpt({ what: 'x', rootText: 'Root', replies, nameOf, max: 300 });
  assert.ok(small.length <= 300 && small.split('\n')[1] === '> (earlier replies left out)' && small.includes('…'));
});

// ------------------------------------------------------------ post

test('post: Enter posts the trimmed text with the root, clears and re-reads; Shift+Enter does not; refusals keep the text', async () => {
  const m = await opened([reply('r1', MAYA, 'Hi')]);
  const box = () => m.host.querySelector('.team-composer__input');
  assert.deepEqual([box().getAttribute('placeholder'), box().getAttribute('aria-label')], ['Reply in thread', 'Reply in thread']);
  assert.equal(m.host.querySelector('.team-composer__hint').textContent, 'Enter replies · Shift+Enter adds a line');
  assert.equal(m.host.querySelector('[data-thread-action="reply"]').title, 'Reply (Enter)');
  typeIn(m, box(), '  Sounds good  ');
  key(m, box(), 'Enter', { shiftKey: true });
  assert.equal(m.calls.length, 0, 'Shift+Enter adds a line');
  m.answers.conversationThreadPost = { ok: true, root_id: ROOT, reply_id: 'r2', reply_count: 2, rev: 6 };
  key(m, box(), 'Enter');
  key(m, box(), 'Enter');
  assert.equal(m.host.querySelector('[data-thread-action="reply"]').getAttribute('aria-busy'), 'true');
  await flush();
  assert.deepEqual(m.calls[0], ['conversationThreadPost', { root_id: ROOT, root_kind: 'message', text: 'Sounds good' }]);
  assert.equal(m.calls.filter(([method]) => method === 'conversationThreadPost').length, 1, 'a second Enter while out does nothing');
  assert.equal(box().value, '');
  assert.equal(reads(m), 1, 're-read after the post');
  typeIn(m, box(), '   ');
  key(m, box(), 'Enter');
  assert.equal(m.calls.length, 2, 'blank text does nothing');
  m.answers.conversationThreadPost = { ok: false, error: { reason: 'team_thread_limit' } };
  typeIn(m, box(), 'More');
  m.host.querySelector('[data-thread-action="reply"]').click();
  await flush();
  assert.equal(m.host.querySelector('.team-composer__hint').textContent, 'This thread is full.');
  assert.equal(box().value, 'More');
  let release;
  m.answers.conversationThreadPost = () => new Promise((resolve) => { release = () => resolve({ ok: true, root_id: ROOT, reply_id: 'r3', reply_count: 3, rev: 7 }); });
  key(m, box(), 'Enter');
  typeIn(m, box(), 'also see X');
  release();
  await flush();
  assert.equal(box().value, 'also see X', 'words typed while the post was out stay');
  m.panel.dispose();
});

test('post: a new thread at the cap says the chat has too many threads; too long is refused here; offline disables the box', async () => {
  const m = mount();
  m.answers.conversationThreadRead = { ok: true, rev: 3, thread: null };
  m.panel.open(ROOT, 'message');
  const box = () => m.host.querySelector('.team-composer__input');
  assert.equal(m.doc.activeElement, box(), 'a new thread focuses the box');
  await flush();
  assert.equal(m.host.querySelector('.team-thread__count'), null, 'no count on a new thread');
  m.answers.conversationThreadPost = { ok: false, error: { reason: 'team_thread_limit' } };
  typeIn(m, box(), 'First');
  key(m, box(), 'Enter');
  await flush();
  assert.equal(m.host.querySelector('.team-composer__hint').textContent, 'This chat has too many threads.');
  assert.equal(box().value, 'First');
  m.answers.conversationThreadPost = { ok: false, error: { reason: 'team_thread_root_not_found' } };
  key(m, box(), 'Enter');
  await flush();
  assert.equal(m.host.querySelector('.team-composer__hint').textContent, 'Refused: team_thread_root_not_found', 'a gone root is errorText’s own sentence (the Team strings)');
  m.calls.length = 0;
  typeIn(m, box(), '😀'.repeat(16_001));
  key(m, box(), 'Enter');
  await flush();
  assert.equal(m.calls.length, 0, 'nothing sent');
  assert.equal(m.host.querySelector('.team-composer__hint').textContent, 'This reply is too long.');
  m.state.online = false;
  m.panel.refresh();
  assert.equal(box().disabled, true);
  assert.equal(box().title, 'Replies need the team online');
  const send = m.host.querySelector('[data-thread-action="reply"]');
  assert.deepEqual([send.disabled, send.title], [true, 'Replies need the team online']);
  m.panel.dispose();
});

test('post: an unsent reply is kept per thread while the panel lives', async () => {
  const m = await opened([reply('r1', MAYA, 'Hi')]);
  typeIn(m, m.host.querySelector('.team-composer__input'), 'Half a thought');
  m.roots.m_other = { what: 'the plan', text: 'Plan' };
  m.panel.open('m_other', 'plan');
  assert.equal(m.host.querySelector('.team-composer__input').value, '');
  m.panel.open(ROOT, 'message');
  assert.equal(m.host.querySelector('.team-composer__input').value, 'Half a thought');
  m.panel.dispose();
});

// ------------------------------------------------------------ edit and delete

test('edit own reply through More: Enter saves, a refusal keeps the box and its text; delete through the confirm; others get Copy/Bring without Edit/Delete', async (t) => {
  const shown = fakeMenu(t);
  const m = await opened([reply('r1', MAYA, 'Theirs'), reply('r2', DOT, 'Mine')]);
  const rowOf = (id) => m.host.querySelector('.team-msg[data-message-id="' + id + '"]');
  assert.ok(rowOf('r1').querySelector('[data-team-msg-action="more"]'), 'C9: another member’s reply also gets More');
  const more = rowOf('r2').querySelector('[data-team-msg-action="more"]');
  assert.equal(more.getAttribute('aria-label'), 'More actions');
  more.click();
  assert.deepEqual(shown[0].items.filter((i) => !i.separator).map((i) => i.label), ['Copy', 'Copy as Markdown', 'Copy with source', 'Bring into chat', 'Edit', 'Delete']);
  choose(shown, 'edit');
  const edit = () => rowOf('r2').querySelector('.team-edit__input');
  assert.deepEqual([edit().value, m.doc.querySelector('[data-step-modal]')], ['Mine', null], 'reply edit remains inline');
  assert.equal(m.doc.activeElement, edit());
  typeIn(m, edit(), 'Mine, fixed');
  m.answers.conversationThreadEdit = { ok: false, error: { reason: 'team_message_not_found' } };
  key(m, edit(), 'Enter');
  await flush();
  assert.deepEqual(m.calls[0], ['conversationThreadEdit', { root_id: ROOT, reply_id: 'r2', text: 'Mine, fixed' }]);
  assert.equal(rowOf('r2').querySelector('.team-edit__hint').textContent, 'Refused: team_message_not_found');
  assert.equal(edit().value, 'Mine, fixed', 'the box stays with its text');
  m.panel.refresh();
  assert.equal(edit().value, 'Mine, fixed', 'a redraw keeps the typed text');
  m.answers.conversationThreadEdit = { ok: true, root_id: ROOT, reply_id: 'r2', reply_count: 2, rev: 6 };
  key(m, edit(), 'Enter');
  await flush();
  assert.equal(edit(), null, 'saved: the edit closes');
  assert.ok(reads(m) >= 1, 're-read after the edit');
  rowOf('r2').querySelector('[data-team-msg-action="more"]').click();
  choose(shown, 'edit');
  let bubbled = false;
  m.doc.body.addEventListener('keydown', () => { bubbled = true; });
  const esc = key(m, edit(), 'Escape');
  assert.deepEqual([esc.defaultPrevented, bubbled], [true, false], 'Esc in the edit does not bubble');
  assert.equal(edit(), null, 'Esc ends the edit');
  rowOf('r2').dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 3, clientY: 4 }));
  assert.equal(shown[shown.length - 1].anchorX, 3, 'a right-click on your own reply opens the same menu');
  choose(shown, 'delete');
  const dialog = m.doc.querySelector('[data-step-modal] [role="dialog"][aria-modal="true"]');
  assert.ok(dialog && !rowOf('r2').querySelector('.team-confirm'), 'delete confirm opens in a modal on document.body');
  assert.match(dialog.textContent, /Delete this reply\? This cannot be undone\./);
  assert.equal(m.doc.activeElement, dialog.querySelector('[data-step-modal-action="cancel"]'));
  m.answers.conversationThreadDelete = { ok: true, root_id: ROOT, reply_id: 'r2', reply_count: 2, rev: 7 };
  dialog.querySelector('[data-step-modal-action="confirm"]').click(); await flush();
  assert.equal(m.doc.querySelector('[data-step-modal]'), null, 'confirm modal closes after delete');
  assert.deepEqual(m.calls.find(([method]) => method === 'conversationThreadDelete'), ['conversationThreadDelete', { root_id: ROOT, reply_id: 'r2' }]);
  const before = shown.length;
  rowOf('r1').dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(shown.length, before + 1, 'C9: a right-click on another member’s reply opens Copy/Bring menu');
  assert.deepEqual(shown[shown.length - 1].items.map((i) => i.value), ['copy', 'copy-markdown', 'copy-source', 'bring']);
  m.panel.dispose();
});

test('edited: the button toggles D3 B inline Markdown history, newest first, escaped', async () => {
  const m = await opened([reply('r1', MAYA, 'Now', { edited_at: '2026-12-07T10:05:00.000Z',
    edits: [{ text: 'First <b>draft</b>', edited_at: '2026-12-07T10:02:00.000Z' }, { text: 'Second', edited_at: '2026-12-07T10:04:00.000Z' }] })]);
  m.host.querySelector('[data-team-msg-action="versions"]').click();
  const hist = m.host.querySelector('.team-inline-hist');
  assert.equal(hist.querySelector('.team-inline-hist__head').textContent, 'Earlier versions (2)');
  assert.deepEqual([...hist.querySelectorAll('.team-ver__text')].map((s) => s.textContent), ['Second', 'First <b>draft</b>']);
  assert.equal(hist.querySelector('b'), null);
  assert.equal(m.calls.length, 0, 'nothing fetched');
  m.host.querySelector('[data-team-msg-action="versions"]').click();
  assert.equal(m.host.querySelector('.team-inline-hist'), null);
  m.panel.dispose();
});

// ------------------------------------------------------------ react

test('react (the real createReactions): chips and smiley from it; a chip press calls conversationThreadReact; one instance per open thread', async () => {
  const queue = require('../renderer/team/renderer-team-project-queue');
  const log = { made: [], disposed: 0 };
  const createReactions = (o) => {
    const real = queue.createReactions({ teamId: 'team_x', sessionId: 'sess_x', ...o });
    log.made.push(o);
    return { ...real, dispose() { log.disposed += 1; real.dispose(); } };
  };
  const m = await opened([reply('r1', MAYA, 'Hi', { reactions: { '👍': [MAYA] } })], { createReactions });
  const o = log.made[0];
  assert.equal(o.root, m.host);
  assert.equal(o.seq(), 5, 'the open thread’s rev');
  assert.deepEqual(o.ctx(), { me: DOT, canWrite: true, online: true, nameOf: o.ctx().nameOf });
  assert.deepEqual(o.messageOf('r1').reactions, { '👍': [MAYA] });
  const chip = m.host.querySelector('.team-reacts [data-team-msg-action="react"]');
  assert.deepEqual([chip.dataset.emoji, chip.getAttribute('aria-pressed'), chip.querySelector('.team-react__n').textContent], ['👍', 'false', '1'], 'the chip from #team’s marks');
  assert.ok(m.host.querySelector('.team-acts [data-team-msg-action="react-pick"]'), 'the smiley in the toolbar');
  m.answers.conversationThreadReact = { ok: true, root_id: ROOT, reply_id: 'r1', reply_count: 1, rev: 6 };
  chip.click();
  await flush();
  assert.deepEqual(m.calls, [['conversationThreadReact', { root_id: ROOT, reply_id: 'r1', key: '👍', on: true }]]);
  m.roots.m_other = { what: 'the plan', text: 'Plan' };
  m.panel.open('m_other', 'plan');
  assert.deepEqual([log.disposed, log.made.length], [1, 2], 'one instance per open thread');
  m.panel.dispose();
  assert.equal(log.disposed, 2);
});

// ------------------------------------------------------------ reader

test('reader: no box, no bring-in, no reaction smiley; More stays for Copy; the locked line and the reader note; a writer who becomes a reader loses the box', async (t) => {
  fakeMenu(t);
  const m = mount();
  m.state.write = false;
  m.answers.conversationThreadRead = threadAnswer([reply('r1', DOT, 'Mine')]);
  m.panel.open(ROOT, 'message');
  await flush();
  assert.equal(m.host.querySelector('.team-composer__input'), null);
  assert.equal(m.host.querySelector('[data-thread-action="bring"]'), null);
  assert.equal(m.host.querySelector('[data-team-msg-action="react-pick"]'), null);
  assert.ok(m.host.querySelector('.team-acts [data-team-msg-action="more"]'), 'C9: readers get More for Copy actions');
  assert.equal(m.host.querySelector('.team-col-thread__note').textContent, 'Jenny does not read threads.');
  const locked = m.host.querySelector('p.team-conv__locked.team-col-thread__locked');
  assert.deepEqual([locked.getAttribute('role'), locked.textContent], ['status', 'You can read this thread. Only the project’s writers and admins can reply.']);
  m.state.write = true;
  m.panel.refresh();
  assert.ok(m.host.querySelector('.team-composer__input'));
  m.state.write = false;
  m.panel.refresh();
  assert.equal(m.host.querySelector('.team-composer__input'), null, 'refresh() takes the box away at once');
  assert.equal(m.host.querySelector('.team-col-thread__bring'), null);
  m.panel.dispose();
});

// ------------------------------------------------------------ bring-in

test('bring-in hands the excerpt to onBring; disabled when every reply is deleted', async () => {
  const m = await opened([reply('r1', MAYA, 'Move it'), reply('r2', DOT, 'Yes')]);
  const bring = m.host.querySelector('[data-thread-action="bring"]');
  assert.deepEqual([bring.className, bring.title], ['btn btn--sm', 'Put these replies, with names, in your message box']);
  assert.equal(m.host.querySelector('.team-col-thread__hint').textContent, 'Adds the replies, with names, to your message');
  bring.click();
  assert.deepEqual(m.state.brought, ['From the thread on Maya’s message "Should the footer move?":\n> Maya: Move it\n> Dot: Yes\n\n']);
  const gone = await opened([reply('r1', MAYA, '', { deleted: { by: MAYA, at: 1 } })]);
  assert.equal(gone.host.querySelector('[data-thread-action="bring"]').disabled, true);
  m.panel.dispose();
  gone.panel.dispose();
});

// ------------------------------------------------------------ live updates, list, errors, dispose

test('changed: a newer rev on the open thread re-reads once; another root does not; the list view redraws from counts', async () => {
  const m = await opened([reply('r1', MAYA, 'Hi')]);
  let release;
  m.answers.conversationThreadRead = () => new Promise((resolve) => { release = () => resolve(threadAnswer([reply('r1', MAYA, 'Hi'), reply('r2', DOT, 'Yo')], 8)); });
  m.panel.changed({ root_id: 'm_other', rev: 99 });
  assert.equal(reads(m), 0, 'another root: no read');
  m.panel.changed({ root_id: ROOT, rev: 5 });
  assert.equal(reads(m), 0, 'not newer than drawn: no read');
  m.panel.changed({ root_id: ROOT, rev: 6 });
  m.panel.changed({ root_id: ROOT, rev: 7 });
  m.panel.changed({ root_id: ROOT, rev: 8 });
  assert.equal(reads(m), 1, 'one read in flight');
  release();
  await flush();
  assert.equal(reads(m), 2, 'events during the read re-read once after');
  release();
  await flush();
  assert.equal(reads(m), 2);
  assert.equal(m.host.querySelectorAll('.team-msg').length, 2);
  m.panel.list();
  assert.equal(m.panel.current(), null);
  assert.equal(m.host.querySelector('.team-col-thread').textContent, 'No threads yet. Use Reply in thread on any message, turn, plan or approval.');
  m.counts.apply({ root_id: ROOT, root_kind: 'message', reply_count: 2, last_reply_at: '2026-12-07T10:09:00.000Z', rev: 9 });
  m.panel.changed({ root_id: ROOT, rev: 9 });
  const entry = m.host.querySelector('[data-thread-action="open"]');
  assert.deepEqual([entry.dataset.rootId, entry.dataset.rootKind], [ROOT, 'message']);
  assert.equal(entry.querySelector('b').textContent, 'Thread on Maya’s message');
  assert.equal(entry.querySelector('.team-col-thread__excerpt').textContent, 'Should the footer move?');
  assert.match(entry.querySelector('.team-col-thread__when').textContent, /^2 replies, last /);
  entry.click();
  assert.deepEqual(m.panel.current(), { rootId: ROOT, rootKind: 'message' });
  m.panel.dispose();
});

test('a root no longer loaded reads "an earlier message" with no Show in chat; a failed read offers Try again', async () => {
  const m = mount();
  m.answers.conversationThreadRead = { ok: false, error: { reason: 'team_not_connected' } };
  m.panel.open('m_gone', 'message');
  await flush();
  assert.equal(m.host.querySelector('.team-col-thread__on b').textContent, 'Thread on an earlier message');
  assert.equal(m.host.querySelector('[data-thread-action="show"]'), null);
  assert.equal(m.host.querySelector('.team-thread__error').textContent, 'Refused: team_not_connected');
  m.answers.conversationThreadRead = { ok: true, rev: 2, thread: { root_id: 'm_gone', root_kind: 'message', reply_count: 1, replies: [reply('r1', MAYA, 'Still here')] } };
  m.host.querySelector('[data-thread-action="retry"]').click();
  await flush();
  assert.equal(m.host.querySelectorAll('.team-msg').length, 1);
  m.host.querySelector('[data-thread-action="bring"]').click();
  assert.match(m.state.brought[0], /^From the thread on an earlier message:\n> Maya: Still here/);
  m.panel.dispose();
});

test('host text is escaped; rows are one tab stop with arrow keys; focus() goes to the box', async () => {
  const hostile = '<img src=x onerror=alert(1)>"&';
  const m = await opened([reply('r1', MAYA, hostile), reply('r"2', DOT, 'b', { created_at: '2026-12-07T11:00:00.000Z' })],
    { nameOf: (id) => (id === MAYA ? hostile : 'Dot'), errorText: () => hostile });
  m.roots[ROOT].what = hostile;
  m.panel.refresh();
  assert.equal(m.host.querySelector('img'), null);
  assert.ok(m.host.querySelector('[data-message-id="r\\"2"]'), 'an id with a quote stays one attribute');
  const rows = [...m.host.querySelectorAll('.team-msg')];
  assert.deepEqual(rows.map((r) => r.tabIndex), [-1, 0]);
  rows[1].focus();
  key(m, rows[1], 'ArrowUp');
  assert.equal(m.doc.activeElement.dataset.messageId, 'r1');
  m.panel.focus();
  assert.equal(m.doc.activeElement, m.host.querySelector('.team-composer__input'));
  m.panel.dispose();
});

// ------------------------------------------------------------ new replies, the reply box (row 223 closeout, L73 and L16)

test('new replies: the opened thread shows one quiet "New" line above the first reply that was new when it was opened; none when nothing was, and your own reply never starts it', async () => {
  const summary = [{ root_id: ROOT, root_kind: 'message', reply_count: 3, last_reply_at: '2026-12-07T10:09:00.000Z' }];
  const replies = [reply('r1', MAYA, 'a'), reply('r2', MAYA, 'b'), reply('r3', DOT, 'mine')];
  const drawn = async (read, over = {}) => {
    const m = mount({ marks: { seen: () => read, fresh: () => 0 }, ...over });
    m.counts.set(summary);
    m.answers.conversationThreadRead = threadAnswer(replies);
    m.panel.open(ROOT, 'message');
    await flush();
    return m;
  };
  const m = await drawn(1);
  const lines = m.host.querySelectorAll('.team-thread__new-line');
  assert.deepEqual([lines.length, lines[0].textContent, lines[0].querySelector('span').textContent, lines[0].nextElementSibling.dataset.messageId], [1, 'New', 'New', 'r2']);
  m.answers.conversationThreadRead = threadAnswer([...replies, reply('r4', MAYA, 'while open')], 6);
  m.counts.set([{ ...summary[0], reply_count: 4 }]);
  m.panel.changed({ root_id: ROOT, rev: 6 });
  await flush();
  assert.equal(m.host.querySelectorAll('.team-msg').length, 4);
  assert.deepEqual([m.host.querySelectorAll('.team-thread__new-line').length, m.host.querySelector('.team-thread__new-line').nextElementSibling.dataset.messageId], [1, 'r2'], 'a reply that lands while it is open does not add a line');
  m.panel.dispose();
  const read = await drawn(3);
  assert.equal(read.host.querySelector('.team-thread__new-line'), null, 'everything was read: no line');
  read.panel.dispose();
  const own = await drawn(2);
  assert.equal(own.host.querySelector('.team-thread__new-line'), null, 'only your own reply is new: no line');
  own.panel.dispose();
});

test('the Thread list shows the new-reply mark on a thread with unread replies, in the link and on the entry; Show in chat needs onShow', async () => {
  const marks = { seen: () => 0, fresh: (id) => (id === ROOT ? 2 : 0) };
  const m = mount({ marks, onShow: null });
  m.roots.m_other = { what: 'the plan', text: 'Plan' };
  m.counts.set([{ root_id: ROOT, root_kind: 'message', reply_count: 3, last_reply_at: '2026-12-07T10:09:00.000Z' }, { root_id: 'm_other', root_kind: 'plan', reply_count: 1, last_reply_at: '2026-12-07T09:00:00.000Z' }]);
  m.panel.list();
  const entry = (id) => m.host.querySelector('[data-thread-action="open"][data-root-id="' + id + '"]');
  assert.equal(entry(ROOT).querySelector('.team-thread-link__new').textContent, '2 new');
  assert.match(entry(ROOT).querySelector('.team-col-thread__when').textContent, /^3 replies, 2 new, last /);
  assert.deepEqual([entry(ROOT).dataset.unread, entry(ROOT).classList.contains('team-col-thread__entry--new')], ['true', true]);
  assert.deepEqual([entry('m_other').querySelector('.team-thread-link__new'), entry('m_other').dataset.unread], [null, undefined], 'nothing new: as before');
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'a')]);
  entry(ROOT).click();
  assert.equal(m.host.querySelector('[data-thread-action="show"]'), null, 'no Show in chat where the chat is not beside the thread');
  m.panel.dispose();
});

test('L16: an IME composition under way in the reply box is not lost when a reply lands; the redraw waits for the composition to end', async () => {
  const m = await opened([reply('r1', MAYA, 'Hi')]);
  const box = () => m.host.querySelector('.team-composer__input');
  const was = box();
  was.focus();
  was.dispatchEvent(new m.window.CompositionEvent('compositionstart', { bubbles: true }));
  typeIn(m, was, 'に');
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Hi'), reply('r2', MAYA, 'A reply that lands')], 6);
  m.panel.changed({ root_id: ROOT, rev: 6 });
  await flush();
  assert.equal(reads(m), 1, 'the reply was read');
  assert.deepEqual([box() === was, was.isConnected, was.value, m.doc.activeElement === was], [true, true, 'に', true], 'the box is the same element, with its text and the focus');
  was.dispatchEvent(new m.window.CompositionEvent('compositionend', { bubbles: true, data: 'に' }));
  assert.equal(m.host.querySelectorAll('.team-msg').length, 2, 'the reply is drawn once the composition ends');
  assert.deepEqual([box().value, m.doc.activeElement === box()], ['に', true], 'the committed text and the focus survive the redraw');
  typeIn(m, box(), 'にほん');
  m.answers.conversationThreadPost = { ok: true, root_id: ROOT, reply_id: 'r3', reply_count: 3, rev: 7 };
  key(m, box(), 'Enter');
  await flush();
  assert.equal(m.calls.find(([method]) => method === 'conversationThreadPost')[1].text, 'にほん');
  m.panel.dispose();
});

test('@ in the reply box offers the conversation’s people (never Jenny) in the project box’s picker; a pick sends mentions with the reply; a reply’s own mentions go to o.markdown', async () => {
  const people = () => [{ id: 'jenny', name: 'Jenny' }, { id: MAYA, name: 'Maya' }, { id: DOT, name: 'Dot' }];
  const marked = [];
  const m = await opened([reply('r1', MAYA, 'Hi <@member_dot>', { mentions: [DOT] })], { people, markdown: (text, mentions) => { marked.push([text, mentions]); return '<p>' + esc(text) + '</p>'; } });
  assert.deepEqual(marked[0], ['Hi <@member_dot>', [DOT]], 'a reply’s mentions reach the renderer as a message row’s do');
  const box = () => m.host.querySelector('.team-composer__input');
  const options = () => [...m.host.querySelectorAll('.team-menu--files [role="option"]')].map((o) => o.textContent);
  box().focus();
  typeIn(m, box(), 'ask @');
  assert.deepEqual(options(), ['@Maya', '@Dot'], 'the people of the conversation, Jenny left out');
  typeIn(m, box(), 'ask @ma');
  assert.deepEqual(options(), ['@Maya']);
  key(m, box(), 'Enter');
  assert.equal(box().value, 'ask @Maya ', 'Enter picks, it does not reply');
  assert.equal(m.calls.length, 0);
  typeIn(m, box(), 'ask @Maya please, and @');
  // The conversation’s own picker swallows every click on an option inside its root: this one is heard first.
  const swallow = (event) => { if (event.target.closest('[data-team-pick]')) { event.stopPropagation(); event.preventDefault(); } };
  m.doc.body.addEventListener('click', swallow, true);
  m.host.querySelectorAll('.team-menu--files [role="option"]')[1].dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  m.doc.body.removeEventListener('click', swallow, true);
  assert.equal(box().value, 'ask @Maya please, and @Dot ', 'a click picks too');
  m.answers.conversationThreadPost = { ok: true, root_id: ROOT, reply_id: 'r2', reply_count: 2, rev: 6 };
  key(m, box(), 'Enter');
  await flush();
  assert.deepEqual(m.calls[0], ['conversationThreadPost', { root_id: ROOT, root_kind: 'message', text: 'ask <@member_maya> please, and <@member_dot>', mentions: [MAYA, DOT] }]);
  typeIn(m, box(), 'no mention here');
  key(m, box(), 'Enter');
  await flush();
  assert.deepEqual(m.calls.find((c, i) => i > 0 && c[0] === 'conversationThreadPost')[1], { root_id: ROOT, root_kind: 'message', text: 'no mention here' }, 'a reply with none carries no mentions key');
  m.panel.dispose();
});

test('dispose removes the listeners and ignores a late answer', async () => {
  const m = mount();
  let release;
  m.answers.conversationThreadRead = () => new Promise((resolve) => { release = () => resolve(threadAnswer([reply('r1', MAYA, 'Late')])); });
  m.panel.open(ROOT, 'message');
  m.panel.dispose();
  release();
  await flush();
  assert.equal(m.host.querySelector('.team-msg'), null, 'the late answer drew nothing');
  m.host.innerHTML = '<button data-thread-action="show"></button><textarea class="team-composer__input"></textarea>';
  m.host.querySelector('button').click();
  key(m, m.host.querySelector('textarea'), 'Enter');
  assert.deepEqual([m.state.shown.length, m.calls.length], [0, 1], 'no listener answers after dispose');
});

// S3 (Team UI audit): the reply log is its own scroller. Drawn again for the same thread it keeps its place (at the end it stays at
// the end, so a new reply shows); another thread, or the list and back, starts at the top and never inherits the last one's offset.
function stubLog(window, { height = 500, view = 100 } = {}) {
  for (const [name, value] of [['scrollHeight', height], ['clientHeight', view]]) {
    Object.defineProperty(window.HTMLElement.prototype, name, { configurable: true, get() { return this.classList.contains('team-col-thread__scroll') ? value : 0; } });
  }
}
test('S3: a redraw of the open thread keeps the reply log where it was, or at its end; another thread starts at the top', async () => {
  const m = mount();
  stubLog(m.window);
  m.roots.m_other = { what: 'Dot’s message', text: 'Another root' };
  m.answers.conversationThreadRead = (p) => (p.root_id === ROOT ? threadAnswer([reply('r1', MAYA, 'One'), reply('r2', DOT, 'Two'), reply('r3', MAYA, 'Three')])
    : { ...threadAnswer([reply('r4', MAYA, 'Four')]), thread: { ...threadAnswer([reply('r4', MAYA, 'Four')]).thread, root_id: 'm_other' } });
  m.panel.open(ROOT, 'message');
  await flush();
  const log = () => m.host.querySelector('.team-col-thread__scroll');
  log().scrollTop = 120; // reading earlier replies
  m.panel.refresh();
  assert.equal(log().scrollTop, 120, 'the same thread drawn again: the same place');
  log().scrollTop = 400; // the end (500 - 100)
  m.panel.refresh();
  assert.equal(log().scrollTop, 500, 'at the end it stays at the end, so the next reply shows');
  m.panel.open('m_other', 'message');
  await flush();
  assert.equal(log().scrollTop, 0, 'another thread starts at the top');
  m.panel.list();
  m.panel.open(ROOT, 'message');
  await flush();
  assert.equal(log().scrollTop, 0, 'closing to the list and back does not carry an offset over');
});

test('delete reply modal: blocks Escape while busy, shows refusal, and auto-closes on stale/list/dispose', async (t) => {
  const shown = fakeMenu(t);
  const m = await opened([reply('r1', MAYA, 'Hi'), reply('r2', DOT, 'Mine')]);
  const openDel = () => { m.host.querySelector('.team-msg[data-message-id="r2"] [data-team-msg-action="more"]').click(); choose(shown, 'delete'); };
  const dlg = (s) => m.doc.querySelector(s ? '[data-step-modal] ' + s : '[data-step-modal]');
  let release; m.answers.conversationThreadDelete = () => new Promise((resolve) => { release = resolve; });
  openDel(); dlg('[data-step-modal-action="confirm"]').click(); key(m, dlg('[role="dialog"]'), 'Escape');
  assert.ok(dlg(), 'Escape does not close while deleting');
  release({ ok: false, error: { reason: 'team_not_connected' } }); await flush();
  assert.equal(dlg('[role="alert"]').textContent, 'Refused: team_not_connected');
  m.answers.conversationThreadRead = threadAnswer([reply('r1', MAYA, 'Hi'), reply('r2', DOT, '', { deleted: { by: DOT, at: '2026-12-07T10:10:00.000Z' } })], 6);
  m.panel.changed({ root_id: ROOT, rev: 6 }); await flush();
  assert.equal(dlg(), null, 'auto-closes when deleted');
  m.answers.conversationThreadRead = threadAnswer([reply('r2', DOT, 'Again')], 7);
  m.panel.changed({ root_id: ROOT, rev: 7 }); await flush();
  openDel(); m.panel.list(); assert.equal(dlg(), null, 'list() closes');
  m.panel.open(ROOT, 'message'); await flush(); openDel(); m.panel.dispose(); assert.equal(dlg(), null, 'dispose() closes');
});
