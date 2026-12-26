'use strict';

// new-test-file: renderer-team-project-side.js is a new module (row 223 Phase 2, spec C2, C4, C5, C7): a shared
// conversation's right-hand column with its tab strip (Work, Changes, Files, Thread), the reply counts and
// Reply in thread on rows and an approval's card, the thread panel wired to the conversation (its calls carry the
// conversation's ids), live counts from `team_conv_thread_changed`, Bring into chat into the message box, a reader's
// read-only threads, the remembered tab and the Board's column (no strip). Mounted alone over a fake store whose every
// call must pass main's own payload check. The panel's own cases are in tests/renderer-team-project-thread.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { JSDOM } = require('jsdom');

const { S1, P1, OTHER, DOT, MAYA, message, approval, snapshot, flush, openProjects } = require('./helpers/team-project-renderer-host');
const { mount, field } = require('./helpers/team-conversation-mount');
const { inventory } = require('./helpers/team-settings-harness');
const { createSide } = require('../renderer/team/renderer-team-project-side');

const T = '2026-11-12T10:40:00.000Z';
const ask = (id, content, turn, by = DOT) => message(id, 'user', content, { author: { kind: 'member', member_id: by }, turn_id: turn, timestamp: '2026-11-12T10:31:00.000Z' });
const said = (id, content, turn) => message(id, 'assistant', content, { kind: undefined, turn_id: turn, timestamp: '2026-11-12T10:31:05.000Z' });
const teamMsg = (id, content, by = MAYA) => message(id, 'user', content, { kind: 'team_message', author: { kind: 'member', member_id: by }, timestamp: '2026-11-12T10:30:00.000Z' });
const MESSAGES = [teamMsg('tm1', 'Should the loader cache?'), ask('u1', 'Check src/app.js', 'turn_1'), said('a1', 'It loads once.', 'turn_1')];
const summary = (root_id, root_kind, reply_count, last_reply_at = T) => ({ root_id, root_kind, reply_count, last_reply_at });
const opened = (over = {}) => ({ ok: true, snapshot: snapshot({ messages: MESSAGES, ...over }) });
const reply = (id, by, text, over = {}) => ({ id, author: { kind: 'member', member_id: by }, text, created_at: T, edited_at: null, edits: [], reactions: {}, deleted: null, ...over });
const R1 = 'thr_' + '0'.repeat(25) + '1';
const R2 = 'thr_' + '0'.repeat(25) + '2';
const threadAnswer = (rootId, kind, replies) => ({ ok: true, rev: 3, thread: { root_id: rootId, root_kind: kind, created_at: T, reply_count: replies.length, last_reply_at: T, replies } });

const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const key = (m, el, name) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const tab = (m, value) => m.q(`.team-col__tabs [data-value="${value}"]`);
const pane = (m, name) => m.q(`[data-col-pane="${name}"]`);
const shown = (m) => ['work', 'files', 'thread'].filter((name) => pane(m, name) && !pane(m, name).hidden);
const row = (m, attr, id) => [...m.root.querySelectorAll('[data-conv-region="log"] .team-msg')].find((el) => el.dataset[attr] === id);

test('the column\'s strip: Details opens Work; Changes is greyed with its reason; Files and Thread switch in place; Esc closes it and the focus goes back', async (t) => {
  const m = mount(t, { open: opened(), answers: { projectFiles: { ok: true, entries: [], next_cursor: null, total: 0, capped: false } } });
  await flush();
  assert.deepEqual([m.q('.team-turn-pop-host').hidden, m.q('.team-conv').hasAttribute('data-work')], [true, false], 'closed at open');
  const details = m.q('.team-steps__more[data-turn-id="turn_1"]');
  click(m, details);
  assert.deepEqual([shown(m), tab(m, 'work').getAttribute('aria-checked'), m.q('.team-conv').hasAttribute('data-work')], [['work'], 'true', true]);
  assert.deepEqual([tab(m, 'changes').disabled, tab(m, 'changes').getAttribute('title')], [true, 'This team’s host has no project files'], 'D1 A: greyed with its reason, never hidden');
  assert.deepEqual([tab(m, 'files').disabled, pane(m, 'changes').hidden], [true, true]);
  click(m, tab(m, 'thread'));
  assert.deepEqual(shown(m), ['thread']);
  assert.equal(pane(m, 'thread').textContent.trim(), 'No threads yet. Use Reply in thread on any message, turn, plan or approval.');
  click(m, tab(m, 'work'));
  assert.equal(m.q('[id$="teamTurnPop"]').dataset.turnId, 'turn_1', 'Work keeps its turn');
  key(m, m.q('[id$="teamTurnPop"] .team-turn-pop__scroll'), 'Escape');
  assert.deepEqual([m.q('.team-conv').hasAttribute('data-work'), m.window.document.activeElement === m.q('.team-steps__more[data-turn-id="turn_1"]')], [false, true], 'Esc closes; the focus goes back to Details');
});

test('reply counts on a teammate message and a Jenny turn; Reply in thread in a writer\'s toolbar; a count opens the thread in the column with the conversation\'s ids', async (t) => {
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 2), summary('turn_1', 'turn', 1)] }),
    answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes, once.'), reply(R2, MAYA, 'Agreed.')]) } });
  await flush();
  const link = row(m, 'messageId', 'tm1').querySelector('.team-thread-link');
  assert.match(link.textContent, /^2 replies, last /);
  assert.match(row(m, 'turnId', 'turn_1').querySelector('.team-thread-link').textContent, /^1 reply, last /, 'a turn by its turn_id');
  assert.equal(row(m, 'messageId', 'u1').querySelector('.team-thread-link'), null, 'no count without replies');
  assert.deepEqual([...row(m, 'messageId', 'u1').querySelectorAll('[data-project-action="thread-reply"]')].map((b) => [b.dataset.rootId, b.dataset.rootKind]), [['u1', 'message']], 'a prompt row offers a thread');
  click(m, link);
  await flush();
  assert.deepEqual(shown(m), ['thread']);
  assert.deepEqual(m.sent('conversationThreadRead'), [{ team_id: OTHER, session_id: S1, project_id: P1, root_id: 'tm1' }]);
  assert.equal(pane(m, 'thread').querySelector('.team-col-thread__on b').textContent, 'Thread on Maya’s message');
  assert.equal(pane(m, 'thread').querySelectorAll('.team-msg[data-message-id]').length, 2, 'the replies');
  assert.equal(m.q('[data-conv-region="log"]').textContent.includes('Agreed.'), false, 'replies never enter the main timeline');
});

test('Reply in thread on a turn starts a thread there; a post carries the root; the event updates the row\'s count live', async (t) => {
  const m = mount(t, { open: opened(), answers: { conversationThreadRead: { ok: true, rev: 0, thread: null }, conversationThreadPost: { ok: true, root_id: 'turn_1', reply_id: R1, reply_count: 1, rev: 1 } } });
  await flush();
  click(m, row(m, 'turnId', 'turn_1').querySelector('[data-project-action="thread-reply"]'));
  await flush();
  assert.equal(pane(m, 'thread').querySelector('.team-col-thread__on b').textContent, 'Thread on Jenny’s turn');
  const box = pane(m, 'thread').querySelector('.team-composer__input');
  assert.equal(m.window.document.activeElement, box, 'a new thread: the box takes the focus');
  box.value = 'Maybe cache it?';
  box.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  key(m, box, 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationThreadPost'), [{ team_id: OTHER, session_id: S1, project_id: P1, root_id: 'turn_1', root_kind: 'turn', text: 'Maybe cache it?' }]);
  assert.deepEqual(m.sent('conversationSend'), [], 'a thread reply never asks Jenny');
  m.event('team_conv_thread_changed', { root_id: 'turn_1', root_kind: 'turn', reply_count: 1, last_reply_at: T, rev: 1 });
  m.frame();
  assert.match(row(m, 'turnId', 'turn_1').querySelector('.team-thread-link').textContent, /^1 reply, last /);
});

test('Bring into chat (D3 A): the excerpt with names goes into the message box at its caret, the draft is kept, nothing is sent', async (t) => {
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 2)] }),
    answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes, once.'), reply(R2, MAYA, 'Agreed.\nShip it.')]) } });
  await flush();
  field(m).value = 'Build it.';
  field(m).setSelectionRange(9, 9);
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  click(m, pane(m, 'thread').querySelector('[data-thread-action="bring"]'));
  assert.equal(field(m).value, 'Build it.\n\nFrom the thread on Maya’s message "Should the loader cache?":\n> Dot: Yes, once.\n> Maya: Agreed.\n> Ship it.\n\n');
  assert.equal(m.window.document.activeElement, field(m), 'the box has the focus');
  assert.deepEqual([m.sent('conversationSend'), m.sent('conversationMessagePost')], [[], []], 'the member chooses Send or Ask Jenny');
});

test('a reader sees counts and opens threads read-only: no Reply in thread, no box, no bring-in', async (t) => {
  const m = mount(t, { role: 'reader', open: opened({ threads: [summary('tm1', 'message', 1)] }), answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes.')]) } });
  await flush();
  assert.equal(m.root.querySelector('[data-project-action="thread-reply"]'), null, 'no Reply in thread anywhere');
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  const panel = pane(m, 'thread');
  assert.deepEqual([panel.querySelector('.team-composer__input'), panel.querySelector('[data-thread-action="bring"]')], [null, null]);
  assert.equal(panel.querySelector('.team-col-thread__locked').textContent, 'You can read this thread. Only the project’s writers and admins can reply.');
  assert.equal(panel.querySelector('.team-col-thread__note').textContent, 'Jenny does not read threads.');
});

test('a waiting approval\'s card offers Reply in thread; R on a focused row starts that row\'s thread', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Write it', 'turn_1')], active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' },
    pending_approvals: [approval()] }) }, answers: { conversationThreadRead: { ok: true, rev: 0, thread: null } } });
  await flush();
  const foot = [...m.root.querySelectorAll('.team-plan-thread [data-project-action="thread-reply"]')].find((b) => b.dataset.rootKind === 'approval');
  assert.ok(foot, 'the card\'s foot has Reply in thread');
  click(m, foot);
  await flush();
  assert.equal(pane(m, 'thread').querySelector('.team-col-thread__on b').textContent, 'Thread on the approval');
  const prompt = row(m, 'messageId', 'u1');
  prompt.focus();
  key(m, prompt, 'r');
  await flush();
  assert.deepEqual(m.sent('conversationThreadRead').map((p) => p.root_id), [foot.dataset.rootId, 'u1']);
});

// Files in a conversation (the Files tab, its label, a chip from Jenny's work) is covered in tests/renderer-team-project-paths.test.js.
// Row 223 closeout (L73, D3 A): the Board's column has no strip, but it shows the reply links and Reply in thread, and a thread opens in
// the column in place of the chat, with "Back to chat" (and Esc) to return.
const BOARD = { id: () => 'board_1', hint: '', viewers: () => '' };
test('the Board\'s column has no strip; it shows reply links and Reply in thread, opens a thread in place of the chat, and Back to chat or Esc returns', async (t) => {
  const m = mount(t, { board: BOARD, open: opened({ threads: [summary('tm1', 'message', 2)] }),
    answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes, once.'), reply(R2, MAYA, 'Agreed.')]), conversationThreadPost: { ok: true, root_id: 'tm1', reply_id: 'r9', reply_count: 3, rev: 4 } } });
  await flush();
  assert.equal(m.q('.team-col__strip'), null, 'no strip');
  const link = row(m, 'messageId', 'tm1').querySelector('.team-thread-link');
  assert.match(link.textContent, /^2 replies, last /);
  assert.deepEqual([...row(m, 'messageId', 'u1').querySelectorAll('[data-project-action="thread-reply"]')].map((b) => b.dataset.rootId), ['u1'], 'the hover Reply in thread');
  click(m, link);
  await flush();
  assert.deepEqual([shown(m), m.q('.team-conv').hasAttribute('data-work')], [['thread'], true], 'the thread is in the column');
  assert.deepEqual(m.sent('conversationThreadRead'), [{ team_id: OTHER, session_id: S1, project_id: P1, root_id: 'tm1' }]);
  const panel = pane(m, 'thread');
  const back = panel.querySelector('.team-col-thread__back button');
  assert.deepEqual([back.textContent.trim(), back.getAttribute('title')], ['Back to chat', 'Back to the chat (Esc)']);
  assert.equal(panel.querySelector('.team-col-thread__on b').textContent, 'Thread on Maya’s message');
  assert.equal(panel.querySelector('.team-col-thread__note').textContent, 'Jenny does not read threads. Bring what you agree on into the chat.');
  assert.equal(panel.querySelectorAll('.team-msg[data-message-id]').length, 2, 'the replies');
  assert.deepEqual([!panel.querySelector('[data-thread-action="bring"]'), !panel.querySelector('.team-composer__input'), panel.querySelector('[data-thread-action="show"]')], [false, false, null], 'Bring into chat and the box, no Show in chat');
  const box = panel.querySelector('.team-composer__input');
  box.value = 'From the board';
  box.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  key(m, box, 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationThreadPost'), [{ team_id: OTHER, session_id: S1, project_id: P1, root_id: 'tm1', root_kind: 'message', text: 'From the board' }]);
  click(m, back);
  assert.deepEqual([shown(m), m.q('.team-conv').hasAttribute('data-work')], [[], false], 'Back to chat: the chat again');
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  assert.deepEqual(shown(m), ['thread']);
  key(m, pane(m, 'thread').querySelector('.team-composer__input'), 'Escape');
  assert.deepEqual([shown(m), m.q('.team-conv').hasAttribute('data-work')], [[], false], 'Esc, from the reply box too, returns to the chat');
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  click(m, pane(m, 'thread').querySelector('[data-thread-action="bring"]'));
  assert.deepEqual([shown(m), field(m).value.startsWith('From the thread on Maya’s message')], [[], true], 'Bring into chat puts the excerpt in the box and shows the chat');
  const again = mount(t, { board: BOARD, open: opened({ threads: [summary('tm1', 'message', 2)] }), keepSide: true });
  await flush();
  assert.equal(again.q('.team-conv').hasAttribute('data-work'), false, 'the Board’s column never restores a thread (that memory is the Team tab’s)');
});

test('the Board\'s column for a reader: reply links open a read-only thread, no Reply in thread', async (t) => {
  const m = mount(t, { role: 'reader', board: BOARD, open: opened({ threads: [summary('tm1', 'message', 1)] }), answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes.')]) } });
  await flush();
  assert.equal(m.root.querySelector('[data-project-action="thread-reply"]'), null);
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  const panel = pane(m, 'thread');
  assert.deepEqual([panel.querySelector('.team-composer__input'), panel.querySelector('.team-col-thread__back button').textContent.trim()], [null, 'Back to chat']);
  assert.equal(panel.querySelector('.team-col-thread__locked').textContent, 'You can read this thread. Only the project’s writers and admins can reply.');
});

// Row 223 closeout (L73, D1 A and D2 A): what this PC has read of each thread is a mark on its link, in the foot and in the list.
const FAR = '2099-01-01T00:00:00.000Z';
const marksModule = require('../renderer/team/renderer-team-thread-marks');
test('new replies: a thread with replies this PC has not opened says "N new" on its row; opening it clears the mark and shows the New line; a reply that lands while it is open is read at once', async (t) => {
  marksModule.reset();
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 2, FAR), summary('u1', 'message', 1, T)] }),
    answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, MAYA, 'one'), reply(R2, MAYA, 'two')]) } });
  await flush();
  const link = (id = 'tm1') => row(m, 'messageId', id).querySelector('.team-thread-link');
  assert.match(link().textContent, /^2 replies, 2 new, last /);
  assert.deepEqual([link().classList.contains('team-thread-link--new'), link().querySelector('.team-thread-link__new').textContent], [true, '2 new']);
  assert.equal(link('u1').classList.contains('team-thread-link--new'), false, 'a thread older than this PC’s first sight of the chat is not marked');
  click(m, link());
  await flush();
  assert.match(link().textContent, /^2 replies, last /, 'opening it clears the mark');
  assert.equal(link().classList.contains('team-thread-link--new'), false);
  assert.equal(pane(m, 'thread').querySelector('.team-thread__new-line').nextElementSibling.dataset.messageId, R1, 'the line above the first reply that was new');
  m.event('team_conv_thread_changed', { root_id: 'tm1', root_kind: 'message', reply_count: 3, last_reply_at: FAR, rev: 4 });
  m.frame();
  assert.match(link().textContent, /^3 replies, last /, 'a reply that lands while the thread is open is read at once');
  key(m, pane(m, 'thread').querySelector('[data-thread-action="show"]'), 'Escape');
  m.event('team_conv_thread_changed', { root_id: 'tm1', root_kind: 'message', reply_count: 4, last_reply_at: FAR, rev: 5 });
  m.frame();
  assert.match(link().textContent, /^4 replies, 1 new, last /, 'one that lands while it is closed is new');
  m.event('team_conv_thread_changed', { root_id: 'u1', root_kind: 'message', reply_count: 2, last_reply_at: FAR, rev: 1 });
  m.frame();
  click(m, tab(m, 'thread'));
  click(m, tab(m, 'thread'));
  const entry = (id) => pane(m, 'thread').querySelector(`[data-thread-action="open"][data-root-id="${id}"]`);
  assert.match(entry('u1').querySelector('.team-thread-link__new').textContent, /^1 new$/, 'the Thread list says it too');
  assert.equal(entry('tm1').querySelector('.team-thread-link__new'), null, 'a thread read on this PC is not marked there');
  marksModule.reset();
});

test('a plan\'s or approval\'s foot carries the mark and Reply in thread; footHtml(rootId, kind, true) shows only a thread that has replies (L74)', async (t) => {
  marksModule.reset();
  const m = bareSide(t);
  m.s.snapshot = { threads: [] };
  m.side.sync();
  assert.equal(m.side.footHtml('plan_1', 'plan', true), '', 'a decided approval without replies has no foot');
  assert.match(m.side.footHtml('plan_1', 'plan'), /Reply in thread/);
  m.side.changed({ root_id: 'plan_1', root_kind: 'plan', reply_count: 2, last_reply_at: FAR, rev: 1 });
  const foot = m.side.footHtml('plan_1', 'plan', true);
  assert.match(foot, /team-thread-link--new/);
  assert.match(foot, /2 replies, 2 new, last /);
  assert.match(foot, /data-root-kind="plan"/);
  marksModule.reset();
});

test('the column remembers its tab per conversation while the app runs: opening it again shows the same thread', async (t) => {
  const answers = { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes.')]) };
  const first = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1)] }), answers });
  await flush();
  click(first, row(first, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  first.restore();
  const again = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1)] }), answers, keepSide: true });
  await flush();
  assert.deepEqual([shown(again), again.q('.team-conv').hasAttribute('data-work')], [['thread'], true]);
  assert.equal(pane(again, 'thread').querySelector('.team-col-thread__on b').textContent, 'Thread on Maya’s message');
  assert.deepEqual(again.sent('conversationThreadRead').map((p) => p.root_id), ['tm1']);
  key(again, pane(again, 'thread').querySelector('[data-thread-action="show"]'), 'Escape');
  const third = mount(t, { open: opened(), keepSide: true });
  await flush();
  assert.equal(third.q('.team-conv').hasAttribute('data-work'), false, 'closed with Esc: nothing is remembered');
  // A thread opened from the Thread list is the one remembered.
  click(third, tab(third, 'thread'));
  third.event('team_conv_thread_changed', { root_id: 'tm1', root_kind: 'message', reply_count: 1, last_reply_at: T, rev: 1 });
  third.frame();
  click(third, pane(third, 'thread').querySelector('[data-thread-action="open"]'));
  await flush();
  third.restore();
  const fourth = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1)] }), answers, keepSide: true });
  await flush();
  assert.equal(pane(fourth, 'thread').querySelector('.team-col-thread__on b').textContent, 'Thread on Maya’s message', 'reopened on that thread, not the list');
});

test('a copy of the snapshot (a turn\'s end) keeps the counts a change event moved', async (t) => {
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1)], active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' } }) });
  await flush();
  m.event('team_conv_thread_changed', { root_id: 'tm1', root_kind: 'message', reply_count: 3, last_reply_at: T, rev: 4 });
  m.frame();
  assert.match(row(m, 'messageId', 'tm1').querySelector('.team-thread-link').textContent, /^3 replies, 2 new, last /, 'two replies this PC has not opened');
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'complete' } });
  m.frame();
  assert.match(row(m, 'messageId', 'tm1').querySelector('.team-thread-link').textContent, /^3 replies, 2 new, last /, 'not back to 1');
});

// ------------------------------------------------------------ Changes (row 223 Phase 6)

const SNAP = 'snap_' + '0'.repeat(25) + '6';
const CHANGE = { snapshot_id: SNAP, session_id: S1, session_title: 'Palette loader cleanup', source: 'edit_file', path: 'src/app.js', status: 'modified', prompter_member_id: MAYA, approver_member_id: DOT,
  rule: false, at: T, reverted: null, lines_added: 2, lines_removed: 1, revert: null };
const listed = (p) => (p.snapshot_id ? { ok: true, change: CHANGE, diff: { additions: 1, deletions: 0, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' a', '+b'] }] }, diff_reason: null }
  : { ok: true, changes: [CHANGE], more: false, total_bytes: 10 });

test('Changes is enabled when the host has project files: picking it opens the pane and reads this chat\'s changes; the host\'s push reads again; Esc goes back before it closes', async (t) => {
  const { h, push } = await openProjects({ answers: { conversationOpen: opened(), projectChangesList: listed } });
  t.after(() => h.restore());
  h.view.qa('[data-team-tab-action="conv-open"]')[0].click();
  await flush();
  click(h, h.view.q('.team-steps__more[data-turn-id="turn_1"]'));
  await flush();
  const strip = (name) => h.view.q(`.team-col__tabs [data-value="${name}"]`);
  const paneOf = (name) => h.view.q(`[data-col-pane="${name}"]`);
  assert.deepEqual([strip('changes').disabled, strip('changes').getAttribute('title')], [false, 'Files changed in this chat, and a way to put them back']);
  click(h, strip('changes'));
  await flush();
  assert.deepEqual([paneOf('changes').hidden, paneOf('work').hidden, strip('changes').getAttribute('aria-checked')], [false, true, 'true']);
  assert.deepEqual(h.sent('projectChangesList').map((c) => c.payload), [{ team_id: OTHER, project_id: P1, scope: 'session', session_id: S1 }]);
  assert.match(paneOf('changes').querySelector('.team-change__by').textContent, /^Edited · Maya asked · you allowed · /);
  push({ kind: 'changes_changed', project_id: P1, session_id: null });
  await flush();
  assert.equal(h.sent('projectChangesList').length, 2, 'the push read the list again');
  click(h, paneOf('changes').querySelector('[data-changes-action="open"]'));
  await flush();
  assert.ok(paneOf('changes').querySelector('.file-diff-body'));
  key(h, paneOf('changes').querySelector('[data-changes-action="back"]'), 'Escape');
  assert.deepEqual([paneOf('changes').hidden, paneOf('changes').querySelectorAll('[data-changes-action="open"]').length], [false, 1], 'Esc in a change goes back to the list');
  key(h, paneOf('changes').querySelector('[data-changes-action="open"]'), 'Escape');
  assert.equal(h.view.q('.team-conv').hasAttribute('data-work'), false, 'Esc in the list closes the column');
});

// The column alone: openChanges is the approval card's "Open in Changes" (a later slice) and the restored tab.
function bareSide(t, { filesOk = true, rawOk = true, turns = false, prepare = null, dir = '' } = {}) {
  const dom = new JSDOM('<!doctype html><body' + (dir ? ' dir="' + dir + '"' : '') + '><div class="team-conv"><div id="host"></div></div></body>', { pretendToBeVisual: true });
  if (prepare) prepare(dom.window);
  const saved = globalThis.inventory;
  globalThis.inventory = inventory();
  const calls = [];
  const host = dom.window.document.getElementById('host');
  const ch = { view: () => ({ turns: turns ? [{}] : [] }), invalidate() {}, popModel: () => null };
  const s = { snapshot: null, popTurn: '' };
  const threads = { call: async () => ({ ok: true }), me: () => DOT, mayWrite: () => true, online: () => true, nameOf: (id) => (id === MAYA ? 'Maya' : 'Dot'), timeText: () => '10:40', errorText: (e) => e.reason };
  let side = null;
  side = createSide({ s, ch, popper: () => ({ isOpen: () => false, close() {}, focus() {} }), host, root: host.parentElement, scroller: host, board: null, draw: () => side.paint(ch.view()), renders: {},
    memoryKey: 'bare:' + Math.random(), teamId: OTHER, projectId: P1, sessionId: S1, projectName: () => 'jenny-site', call: async (method, payload) => { calls.push({ method, payload }); return listed(payload); },
    listen: () => () => {}, filesOk: () => filesOk, rawOk: () => rawOk, field: () => null, redraw() {}, focusBox() {}, threads });
  t.after(() => { side.dispose(); if (saved === undefined) delete globalThis.inventory; else globalThis.inventory = saved; });
  side.paint(ch.view());
  return { side, host, calls, s, win: dom.window, pane: (name) => host.querySelector(`[data-col-pane="${name}"]`) };
}

test('openChanges opens the Changes tab at once: the project list, or one change; none while the host has no project files', async (t) => {
  const m = bareSide(t);
  assert.equal(m.side.openChanges({ scope: 'project' }), true);
  await flush();
  assert.deepEqual([m.pane('changes').hidden, m.host.hidden, m.host.querySelector('.team-col__tabs [data-value="changes"]').getAttribute('aria-checked')], [false, false, 'true']);
  assert.deepEqual(m.calls.map((c) => c.payload), [{ team_id: OTHER, project_id: P1, scope: 'project' }]);
  assert.equal(m.side.openChanges({ snapshotId: SNAP }), true);
  await flush();
  assert.deepEqual(m.calls[1].payload, { team_id: OTHER, project_id: P1, scope: 'project', snapshot_id: SNAP });
  const esc = () => { const event = new m.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); Object.defineProperty(event, 'target', { value: m.host }); return m.side.key(event); };
  assert.equal(esc(), true);
  assert.deepEqual([m.pane('changes').hidden, m.pane('changes').querySelectorAll('[data-changes-action="open"]').length], [false, 1], 'the first Esc: back to the list');
  assert.equal(esc(), true);
  assert.deepEqual([m.pane('changes').hidden, m.host.hidden], [true, true], 'the second Esc closes the column');
  const off = bareSide(t, { filesOk: false });
  assert.equal(off.side.openChanges({}), false);
  assert.deepEqual([off.host.hidden, off.calls], [true, []]);
});

// Row 271. An older host answers whole files to nobody: the tab is greyed with its reason, never hidden.
test('the Live tab is second and opens on Watch live; without whole-file reads it is greyed with its reason', async (t) => {
  const m = bareSide(t);
  assert.equal(m.side.mayWatch(), true);
  m.side.act('live-open', m.win.document.createElement('button'));
  await flush();
  const live = () => m.host.querySelector('.team-col__tabs [data-value="live"]');
  assert.deepEqual([m.pane('live').hidden, m.pane('work').hidden, live().getAttribute('aria-checked')], [false, true, 'true']);
  assert.deepEqual([...m.host.querySelectorAll('.team-col__tabs .inv-segmented-option')].map((b) => b.dataset.value), ['work', 'live', 'changes', 'files', 'thread']);
  const old = bareSide(t, { rawOk: false });
  assert.deepEqual([old.side.mayWatch(), old.side.openLive('')], [false, false]);
  old.side.openChanges({ scope: 'project' });
  const greyed = old.host.querySelector('.team-col__tabs [data-value="live"]');
  assert.deepEqual([greyed.disabled, greyed.title], [true, 'This team’s host needs an update before Jenny can show files live']);
  const none = bareSide(t, { filesOk: false });
  assert.equal(none.side.openLive('site/index.html'), false);
});

test('an approval card\'s Open in Changes opens the project list at that file', async (t) => {
  const m = bareSide(t);
  const link = m.win.document.createElement('a');
  link.dataset.changesPath = 'src/app.js';
  m.host.parentElement.append(link);
  m.side.act('changes-open', link);
  await flush();
  assert.deepEqual([m.pane('changes').hidden, m.calls.map((c) => c.payload)], [false, [{ team_id: OTHER, project_id: P1, scope: 'project' }]]);
});

// Row 223 Phase 7 (C13, F8): "Show in chat" lands like a link: scrolled to the middle, focused, tinted for 2.4 s.
test('Show in chat tints the row (data-jumped) for 2.4 s, focuses it, and moves the tint when another row is shown', async (t) => {
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1), summary('u1', 'message', 1)] }),
    answers: { conversationThreadRead: (p) => threadAnswer(p.root_id, 'message', [reply(R1, DOT, 'Yes.')]) } });
  await flush();
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  click(m, pane(m, 'thread').querySelector('[data-thread-action="show"]'));
  const first = row(m, 'messageId', 'tm1');
  assert.deepEqual([first.dataset.jumped, m.window.document.activeElement === first], ['true', true]);
  click(m, row(m, 'messageId', 'u1').querySelector('.team-thread-link'));
  await flush();
  click(m, pane(m, 'thread').querySelector('[data-thread-action="show"]'));
  assert.deepEqual([first.dataset.jumped, row(m, 'messageId', 'u1').dataset.jumped], [undefined, 'true'], 'one tint at a time');
  m.advance(2400);
  assert.equal(row(m, 'messageId', 'u1').dataset.jumped, undefined, 'the tint ends after 2.4 s');
});

// ------------------------------------------------------------------ S2 (Team UI audit): the strip reveals its active option
// JSDOM has no layout, so a stand-in gives the strip a width and each option a place; the strip's own scroll offset moves the
// options the way a browser does (left to right, and mirrored for right-to-left, where the offset runs from 0 to a negative).
const GAP = 104; // an option is 100 wide, 4 apart
function layout(win, { view = 324, count = 5 } = {}) {
  const state = { view };
  const place = (el) => {
    const tabs = el.closest('.team-col__tabs');
    const index = [...tabs.querySelectorAll('.inv-segmented-option')].indexOf(el);
    const rtl = Boolean(tabs.closest('[dir="rtl"]'));
    const left = rtl ? state.view - index * GAP - 100 - tabs.scrollLeft : index * GAP - tabs.scrollLeft;
    return { left, right: left + 100, top: 0, bottom: 20, width: 100, height: 20, x: left, y: 0 };
  };
  const proto = win.HTMLElement.prototype;
  const rect = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function () {
    if (this.classList.contains('team-col__tabs')) return { left: 0, right: state.view, top: 0, bottom: 20, width: state.view, height: 20, x: 0, y: 0 };
    return this.classList.contains('inv-segmented-option') && this.closest('.team-col__tabs') ? place(this) : rect.call(this);
  };
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return this.classList.contains('team-col__tabs') ? state.view : 0; } });
  Object.defineProperty(proto, 'scrollWidth', { configurable: true, get() { return this.classList.contains('team-col__tabs') ? count * GAP - 4 : 0; } });
  const watchers = [];
  win.ResizeObserver = class { constructor(fn) { watchers.push(fn); } observe() {} disconnect() {} };
  return { state, resize: (width) => { state.view = width; for (const fn of watchers) fn([]); } };
}
const tabsOf = (m) => m.host.querySelector('.team-col__tabs');
const optionOf = (m, value) => tabsOf(m).querySelector(`[data-value="${value}"]`);
const inView = (m, value) => { const box = tabsOf(m).getBoundingClientRect(); const at = optionOf(m, value).getBoundingClientRect(); return at.left >= box.left && at.right <= box.right; };
// What the inventory's arrow keys do after moving the focus: the group's change event with the new value.
const arrowTo = (m, value) => {
  const tabs = tabsOf(m);
  optionOf(m, value).focus({ preventScroll: true });
  tabs.dispatchEvent(new m.win.CustomEvent('inv-segmented-change', { bubbles: true, detail: { id: tabs.dataset.invSegmented, value } }));
};
const German = { 'team.column.work': 'Arbeitsschritte', 'team.column.live': 'Direktansicht', 'team.column.changes': 'Änderungen', 'team.column.files': 'Dateien', 'team.column.thread': 'Unterhaltungsfaden' };
function german(t) {
  const saved = globalThis.jennyI18n;
  globalThis.jennyI18n = { t: (key, text, params) => (German[key] || String(text).replace(/\{(\w+)\}/g, (all, name) => (params && name in params ? params[name] : all))) };
  const forget = () => { for (const name of ['side', 'side-strip']) delete require.cache[require.resolve(`../renderer/team/renderer-team-project-${name}`)]; };
  forget();
  t.after(() => { if (saved === undefined) delete globalThis.jennyI18n; else globalThis.jennyI18n = saved; forget(); });
  return require('../renderer/team/renderer-team-project-side');
}

test('S2: the strip brings the chosen option into view, through the arrow keys and a programmatic open, and keeps it there after a redraw', async (t) => {
  let stand;
  const m = bareSide(t, { turns: true, prepare: (win) => { stand = layout(win); } });
  assert.equal(optionOf(m, 'work').textContent.trim(), 'Work');
  assert.equal(tabsOf(m).scrollLeft, 0);
  assert.equal(m.side.openChanges({ scope: 'project' }), true, 'programmatic selection of the third option');
  await flush();
  assert.equal(inView(m, 'changes'), true);
  arrowTo(m, 'files');
  await flush();
  assert.equal(inView(m, 'files'), true, 'the arrow key\'s selection is revealed');
  arrowTo(m, 'thread');
  await flush();
  assert.deepEqual([optionOf(m, 'thread').getAttribute('aria-checked'), inView(m, 'thread')], ['true', true], 'the last option, 43 px past the edge, is shown whole');
  const was = tabsOf(m).scrollLeft;
  assert.ok(was > 0, 'it scrolled to it');
  arrowTo(m, 'files');
  await flush();
  assert.equal(tabsOf(m).scrollLeft, was, 'the strip is drawn again for the new choice and keeps where it was while the option is in view');
  assert.equal(stand.state.view, 324);
});

test('S2: the active option is brought back into view when the open strip is resized, and the page around the strip stays where it was', async (t) => {
  let stand;
  const m = bareSide(t, { turns: true, prepare: (win) => { stand = layout(win, { view: 544 }); } });
  m.side.openChanges({ scope: 'project' });
  await flush();
  arrowTo(m, 'thread');
  await flush();
  assert.equal(tabsOf(m).scrollLeft, 0, 'everything fits: no scrolling');
  stand.resize(150);
  assert.equal(inView(m, 'thread'), true, 'a resize of the open strip reveals the active option');
  stand.resize(544);
  assert.equal(inView(m, 'thread'), true);
  const outer = m.win.document.scrollingElement || m.win.document.documentElement;
  assert.equal(outer.scrollTop, 0, 'the page around the strip never moved');
});

test('S2: a scroll cue marks the edge that has more behind it, and clears when nothing is hidden', async (t) => {
  let stand;
  const m = bareSide(t, { turns: true, prepare: (win) => { stand = layout(win); } });
  m.side.openChanges({ scope: 'project' });
  await flush();
  const cue = () => [tabsOf(m).hasAttribute('data-more-left'), tabsOf(m).hasAttribute('data-more-right')];
  assert.deepEqual(cue(), [false, true], 'the first options are shown, more wait to the right');
  arrowTo(m, 'thread');
  await flush();
  assert.deepEqual(cue(), [true, false], 'at the far end the cue moves to the other side');
  tabsOf(m).scrollLeft = 60;
  tabsOf(m).dispatchEvent(new m.win.Event('scroll'));
  assert.deepEqual(cue(), [true, true], 'a scroll by hand updates it');
  stand.resize(544);
  assert.deepEqual(cue(), [false, false], 'wide enough: no cue');
});

test('S2: in a right-to-left strip the same options are revealed from the other end and the cue sits on the matching sides', async (t) => {
  const m = bareSide(t, { turns: true, dir: 'rtl', prepare: (win) => { layout(win); } });
  m.side.openChanges({ scope: 'project' });
  await flush();
  assert.equal(inView(m, 'changes'), true);
  arrowTo(m, 'thread');
  await flush();
  assert.deepEqual([inView(m, 'thread'), tabsOf(m).scrollLeft < 0], [true, true], 'right-to-left scrolls toward a negative offset');
  assert.deepEqual([tabsOf(m).hasAttribute('data-more-left'), tabsOf(m).hasAttribute('data-more-right')], [false, true], 'the hidden options are to the right now');
});

test('S2: with German labels the strip draws all five options and the last one is reachable', async (t) => {
  const side = german(t);
  const dom = new JSDOM('<!doctype html><body><div class="team-conv"><div id="host"></div></div></body>', { pretendToBeVisual: true });
  layout(dom.window);
  const saved = globalThis.inventory;
  globalThis.inventory = inventory();
  const host = dom.window.document.getElementById('host');
  const ch = { view: () => ({ turns: [{}] }), invalidate() {}, popModel: () => null };
  let made = null;
  made = side.createSide({ s: { snapshot: null, popTurn: '' }, ch, popper: () => ({ isOpen: () => false, close() {}, focus() {} }), host, root: host.parentElement, scroller: host, board: null,
    draw: () => made.paint(ch.view()), renders: {}, memoryKey: 'de:' + Math.random(), teamId: OTHER, projectId: P1, sessionId: S1, projectName: () => 'jenny-site', call: async () => ({ ok: true }),
    listen: () => () => {}, filesOk: () => true, field: () => null, redraw() {}, focusBox() {}, threads: { call: async () => ({ ok: true }), me: () => DOT, mayWrite: () => true, online: () => true, nameOf: () => 'Dot', timeText: () => '10:40', errorText: (e) => e.reason } });
  t.after(() => { made.dispose(); if (saved === undefined) delete globalThis.inventory; else globalThis.inventory = saved; });
  made.paint(ch.view());
  made.openChanges({ scope: 'project' });
  await flush();
  const tabs = () => host.querySelector('.team-col__tabs');
  assert.deepEqual([...tabs().querySelectorAll('.inv-segmented-option')].map((b) => b.textContent.trim()), ['Arbeitsschritte', 'Direktansicht', 'Änderungen', 'Dateien', 'Unterhaltungsfaden']);
  tabs().querySelector('[data-value="thread"]').focus({ preventScroll: true });
  tabs().dispatchEvent(new dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { id: tabs().dataset.invSegmented, value: 'thread' } }));
  await flush();
  const box = tabs().getBoundingClientRect();
  const at = tabs().querySelector('[data-value="thread"]').getBoundingClientRect();
  assert.deepEqual([at.left >= box.left, at.right <= box.right], [true, true]);
});

// ------------------------------------------------------------------ S3: the nested panes keep their own scroll
test('S3: opening a thread, switching tabs and closing the column leave the conversation\'s own scroll where it was', async (t) => {
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1)] }), answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Yes, once.')]),
    projectFiles: { ok: true, entries: [], next_cursor: null, total: 0, capped: false } } });
  await flush();
  const log = m.q('[data-conv-region="log"]');
  for (const [name, value] of [['scrollHeight', 2000], ['clientHeight', 500]]) Object.defineProperty(m.window.HTMLElement.prototype, name, { configurable: true, get() { return this === log ? value : 0; } });
  log.scrollTop = 600; // reading back history, well away from the end
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  assert.deepEqual(shown(m), ['thread']);
  assert.equal(log.scrollTop, 600, 'a thread opened in the column does not move the chat behind it');
  click(m, tab(m, 'work'));
  click(m, tab(m, 'thread'));
  m.event('team_conv_thread_changed', { root_id: 'tm1', root_kind: 'message', reply_count: 2, last_reply_at: T, rev: 4 });
  m.frame();
  assert.equal(log.scrollTop, 600, 'switching tabs and a live reply count leave it too');
  key(m, pane(m, 'thread'), 'Escape');
  assert.equal(m.q('.team-conv').hasAttribute('data-work'), false, 'closed');
  assert.equal(log.scrollTop, 600, 'closing the thread leaves it');
});

// The panes' own overflow is declared in the stylesheet; JSDOM has no layout, so the declared rules are read from the parsed cascade.
test('S3: the Files, Changes and thread panes scroll on their own and do not hand their scroll to the chat behind them', () => {
  const { loadCascade } = require('./helpers/css-cascade');
  const css = loadCascade();
  const panes = css.rulesMatching((rule) => rule.declarations.some(([prop, value]) => prop === 'overscroll-behavior' && value === 'contain'), { sheet: 'team-projects-side.css' });
  const named = panes.map((rule) => rule.selector).join(' | ');
  for (const pane of ['.team-preview__body', '.team-col-thread__scroll']) assert.match(named, new RegExp(pane.replace('.', '\\.')), pane + ' keeps its scroll: ' + named);
  for (const rule of panes) assert.ok(rule.declarations.some(([prop, value]) => /^overflow(-y)?$/.test(prop) && value === 'auto'), rule.selector + ' scrolls on its own');
});

test('UI-03: side column segmented tab strip stays mounted in place across tab clicks so the pill slide animation plays', async (t) => {
  const m = mount(t, { open: opened({ threads: [summary('tm1', 'message', 1)] }), filesSupported: true, answers: { conversationThreadRead: threadAnswer('tm1', 'message', [reply(R1, DOT, 'Hi')]),
    projectFiles: { ok: true, entries: [], next_cursor: null, total: 0, capped: false },
    projectChangesList: { ok: true, changes: [], more: false } } });
  await flush();
  click(m, row(m, 'messageId', 'tm1').querySelector('.team-thread-link'));
  await flush();
  const group = m.q('.team-col__tabs');
  assert.ok(group, 'side panel segmented switcher mounted');
  click(m, tab(m, 'work'));
  await flush();
  assert.equal(m.q('.team-col__tabs'), group, 'switching to Work keeps the exact same .inv-segmented DOM node');
  assert.equal(tab(m, 'work').getAttribute('aria-checked'), 'true');
  click(m, tab(m, 'thread'));
  await flush();
  assert.equal(m.q('.team-col__tabs'), group, 'switching back to Thread keeps the exact same .inv-segmented DOM node');
  assert.equal(tab(m, 'thread').getAttribute('aria-checked'), 'true');
  assert.ok(pane(m, 'thread').textContent.includes('Hi'), 'first click back to Thread preserves the open thread instead of resetting to the list');
  click(m, tab(m, 'thread'));
  await flush();
  assert.ok(pane(m, 'thread').querySelector('.team-col-thread__list'), 're-clicking the already-active Thread tab returns to the thread list');
});
