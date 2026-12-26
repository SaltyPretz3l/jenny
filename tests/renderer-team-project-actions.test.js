'use strict';

// new-test-file: renderer/team/renderer-team-project-actions.js, a new module (row 175 items 5, 6, 9, 11 placement, F13,
// F18; D7, D8): the message menu on a project conversation's rows (right-click, the Menu key, Shift+F10), Regenerate with
// its confirm, Edit and resend in the row, Branch, Ask a teammate (the head and an approval card), host receipts placed
// under their turn; row 223: Reply in #channel, a teammate message's edit, delete and reactions. The conversation mounted alone.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, S1, S2, OTHER, DOT, MAYA, LENA, message, approval, snapshot, members } = require('./helpers/team-project-renderer-host');
const { flush } = require('./helpers/team-settings-harness');
const { mount } = require('./helpers/team-conversation-mount');

// The inventory menu, faked: what each show() was handed.
function fakeMenu(t) {
  const shown = [];
  const saved = globalThis.inventoryContextMenu;
  // As the real one: a new menu hides the one before (its onHide runs).
  const hideLast = () => { const last = shown[shown.length - 1]; if (last && !last.hidden && last.onHide) { last.hidden = true; last.onHide(); } };
  globalThis.inventoryContextMenu = { show: (opts) => { hideLast(); shown.push(opts); }, hide: hideLast };
  t.after(() => { if (saved === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = saved; });
  return shown;
}
const mine = (id = 'm1', who = DOT) => message(id, 'user', 'Why twice?', { author: { kind: 'member', member_id: who } });
const withMessages = (list, over = {}) => ({ ok: true, snapshot: snapshot({ messages: list, ...over }) });
const values = (opts) => opts.items.map((i) => (i.separator ? '-' : i.value));
const item = (opts, value) => opts.items.find((i) => i.value === value);
const rowOf = (m, attr, id) => [...m.root.querySelectorAll('.team-msg')].find((el) => el.dataset[attr] === id);
function rightClick(m, el) { el.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 })); }
function key(m, el, k, extra = {}) { el.focus(); el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })); }
const toast = (m) => [...m.root.querySelectorAll('.team-copied')].map((el) => el.textContent).join(' ');
const modal = (m, s) => { const el = m.window.document.querySelector('[data-step-modal]'); return s ? (el ? el.querySelector(s) : null) : el; };

test('message menu on a conversation row: right-click, the Menu key and Shift+F10 open it with the items; a reader gets them greyed with reasons', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'It reads it once in **load**.')]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm1').querySelector('.team-msg__text'));
  assert.equal(shown.length, 1, 'a right-click on a prompt row opens the menu');
  assert.deepEqual(values(shown[0]), ['reply-project', 'reply-thread', 'save-decision', 'make-ticket', '-', 'copy', 'copy-markdown', 'work', 'copy-link', 'copy-source', '-', 'pin-board', 'branch', 'regenerate', 'edit'], 'Save as decision follows Reply in thread (Phase 4); Pin to board… opens the last group (Phase 7)');
  assert.equal(item(shown[0], 'branch').disabled, undefined, 'a writer may branch');
  assert.match(item(shown[0], 'regenerate').description, /who asked, or a project admin/, 'not the author: greyed with its reason');
  assert.match(item(shown[0], 'edit').description, /who asked can edit/);
  assert.equal(shown[0].items.filter((i) => i.disabled && !i.description).length, 0, 'every greyed item says why');
  const closeMenu = () => globalThis.inventoryContextMenu.hide();
  closeMenu();
  key(m, rowOf(m, 'turnId', 'after:m1'), 'ContextMenu');
  closeMenu();
  key(m, rowOf(m, 'turnId', 'after:m1'), 'F10', { shiftKey: true });
  closeMenu();
  assert.equal(shown.length, 3, 'the Menu key and Shift+F10 on a focused row');
  assert.deepEqual(values(shown[1]), values(shown[0]).filter((v) => v !== 'reply-thread'), 'Jenny’s row offers the same, its turn’s prompt being the latest (a turn with no saved turn_id holds no thread)');
  key(m, rowOf(m, 'turnId', 'after:m1'), 'F10');
  assert.equal(shown.length, 3, 'F10 alone opens nothing');

  const reader = mount(t, { role: 'reader', open: withMessages([mine('m1', DOT), message('m2', 'assistant', 'ok')]) });
  await flush();
  rightClick(reader, rowOf(reader, 'messageId', 'm1'));
  const menu = shown[3];
  for (const value of ['branch', 'regenerate', 'edit']) assert.match(item(menu, value).description, /Only writers and admins/, value + ' greyed for a reader');
  assert.equal(item(menu, 'copy').disabled, undefined, 'a reader may copy');
  assert.equal(item(menu, 'reply-project').disabled, undefined, 'a reader may reply in the channel');
  assert.equal(item(menu, 'reply-thread'), undefined, 'a reader starts no side-thread (row 223 Phase 2)');
});

test('copy, copy as Markdown, copy link and copy with source write the clipboard; Show Jenny’s work opens the popover', async (t) => {
  const shown = fakeMenu(t);
  const wrote = [];
  const m = mount(t, { clipboard: { writeText: async (text) => { wrote.push(text); } }, open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'It reads it once in **load**.')]) });
  await flush();
  rightClick(m, rowOf(m, 'turnId', 'after:m1'));
  for (const value of ['copy', 'copy-markdown', 'copy-link', 'copy-source']) { item(shown[0], value).action(); await flush(); }
  assert.deepEqual(wrote.slice(0, 2), ['It reads it once in load.', 'It reads it once in **load**.']);
  assert.equal(wrote[2], 'jenny-team:' + OTHER + '/conv/' + S1 + '/m2', 'a conversation link to the saved answer');
  assert.match(wrote[3], /^> \*\*Jenny\*\*, jenny-site, 2026-11-12\n> It reads it once in \*\*load\*\*\.$/);
  assert.match(toast(m), /Copied with source/);
  item(shown[0], 'work').action();
  assert.ok(m.q('[id$="teamTurnPop"]'), 'the turn’s popover opened');
});

test('Regenerate on the latest prompt: the confirm names the replaced answer, then projectRegenerate and no seat to take (row 223 C4)', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { answers: { projectRegenerate: { ok: true, session_id: S1, stream_id: 'stream_9', revision: 'r2' } },
    open: withMessages([mine('m0'), message('a0', 'assistant', 'first'), mine('m1'), message('m2', 'assistant', 'second')]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm0'));
  assert.equal(item(shown[0], 'regenerate'), undefined, 'an earlier prompt offers no redo');
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[1], 'regenerate').action();
  const panel = modal(m, '[role="dialog"][aria-modal="true"]');
  assert.ok(panel && m.window.document.body.contains(panel) && !m.q('[data-conv-act-panel], .team-set-confirm, .team-confirm'));
  assert.match(panel.textContent, /The current answer is replaced\. Branch from here first to keep it\./);
  assert.ok(modal(m, '[data-step-modal-action="branch"]'), 'Branch first is offered');
  assert.equal(m.sent('projectRegenerate').length, 0, 'nothing sent before the confirm');
  modal(m, '[data-step-modal-action="confirm"]').click();
  await flush(); assert.equal(modal(m), null, 'the confirm modal goes');
  assert.deepEqual(m.sent('projectRegenerate'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'm1' }]);
  assert.equal(m.calls.some((c) => c.method === 'conversationControl'), false, 'no driver seat to take');
});

test('a refused regenerate says why in the confirm and takes no lease', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { answers: { projectRegenerate: { ok: false, error: { reason: 'disk_pressure' } } }, open: withMessages([mine('m1'), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[0], 'regenerate').action();
  modal(m, '[data-step-modal-action="confirm"]').click();
  await flush();
  assert.ok(modal(m, '[role="status"]').textContent.length > 0, 'the refusal’s sentence');
  assert.equal(m.sent('conversationControl').length, 0);
});

test('Edit and resend: only for the author; the edited text is sent, capped as the message box caps it; Esc cancels', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { answers: { projectEditResend: { ok: true, session_id: S1, revision: 'r2' } }, open: withMessages([mine('m1'), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[0], 'edit').action();
  const field = m.q('[data-conv-act-panel="edit"] textarea');
  assert.deepEqual([field.value, modal(m)], ['Why twice?', null], 'Edit and resend stays inline');
  assert.equal(field.maxLength, require('../renderer/team/renderer-team-project-box').PROMPT_MAX, 'the box’s own limit, not a smaller one');
  key(m, field, 'Escape');
  assert.equal(m.q('[data-conv-act-panel]'), null, 'Esc closes the editor');
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[1], 'edit').action();
  const again = m.q('[data-conv-act-panel="edit"] textarea');
  again.value = 'Why three times?';
  again.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [mine('m1'), message('m2', 'assistant', 'x, redrawn')] }) });
  assert.equal(m.q('[data-conv-act-panel="edit"] textarea').value, 'Why three times?', 'a redraw keeps the editor and its text');
  m.q('[data-conv-act="edit-save"]').click();
  await flush();
  assert.deepEqual(m.sent('projectEditResend'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'm1', prompt: 'Why three times?' }]);
  assert.equal(m.calls.some((c) => c.method === 'conversationControl'), false, 'no driver seat to take');

  const other = mount(t, { open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(other, rowOf(other, 'messageId', 'm1'));
  assert.equal(item(shown[2], 'edit').disabled, true, 'another member’s question cannot be edited');
});

test('Edit and resend sends a question longer than 32,000 characters up to the box’s limit, and says too long past it', async (t) => {
  const shown = fakeMenu(t);
  const { PROMPT_MAX } = require('../renderer/team/renderer-team-project-box');
  const m = mount(t, { answers: { projectEditResend: { ok: true, session_id: S1, revision: 'r2' } }, open: withMessages([mine('m1'), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[0], 'edit').action();
  const field = m.q('[data-conv-act-panel="edit"] textarea');
  field.value = 'q'.repeat(PROMPT_MAX + 1);
  field.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  m.q('[data-conv-act="edit-save"]').click();
  await flush();
  assert.equal(m.sent('projectEditResend').length, 0, 'one past the limit is not sent');
  assert.match(m.q('[data-conv-act-panel="edit"] [role="status"]').textContent, /too long/);
  const again = m.q('[data-conv-act-panel="edit"] textarea');
  again.value = 'q'.repeat(PROMPT_MAX);
  again.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  m.q('[data-conv-act="edit-save"]').click();
  await flush();
  assert.deepEqual(m.sent('projectEditResend').map((p) => p.prompt.length), [PROMPT_MAX], 'the whole limit goes');
});

test('Branch from here opens the new conversation', async (t) => {
  const shown = fakeMenu(t);
  const asked = [];
  const saved = globalThis.rendererTeamNotify;
  globalThis.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  t.after(() => { if (saved === undefined) delete globalThis.rendererTeamNotify; else globalThis.rendererTeamNotify = saved; });
  const m = mount(t, { answers: { projectBranch: { ok: true, session_id: S2, revision: 'r1' } }, open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(m, rowOf(m, 'turnId', 'after:m1'));
  item(shown[0], 'branch').action();
  await flush();
  assert.deepEqual(m.sent('projectBranch'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'm2' }]);
  assert.deepEqual(asked, [{ kind: 'conversation', teamId: OTHER, sessionId: S2, projectId: P1, fresh: true }]);
});

test('Branch from here in Board stays there: onOpenConversation returning true skips the Team tab hand-off (H23.4)', async (t) => {
  const shown = fakeMenu(t);
  const asked = [];
  const saved = globalThis.rendererTeamNotify;
  globalThis.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  t.after(() => { if (saved === undefined) delete globalThis.rendererTeamNotify; else globalThis.rendererTeamNotify = saved; });
  const opened = [];
  let result = true;
  const m = mount(t, { board: { onOpenConversation: (id) => { opened.push(id); return result; } }, answers: { projectBranch: { ok: true, session_id: S2, revision: 'r1' } }, open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(m, rowOf(m, 'turnId', 'after:m1'));
  item(shown[0], 'branch').action();
  await flush();
  assert.deepEqual(opened, [S2], 'Board is asked to open the branch');
  assert.deepEqual(asked, [], 'it opened there, so the Team tab is not asked');
  result = false;
  item(shown[0], 'branch').action();
  await flush();
  assert.equal(asked.length, 1, 'Board declined: the Team tab hand-off is the fallthrough');
});

test('Ask a teammate from an approval card offers the project’s writers and admins but you, then asks through the form with approval_id; the head asks at once and offers everyone', async (t) => {
  const shown = fakeMenu(t);
  const m = mount(t, { answers: { projectMembers: members([[DOT, 'writer'], [MAYA, 'reader'], [LENA, 'admin']]), projectAskTeammate: { ok: true } },
    open: withMessages([mine('m1'), message('m2', 'assistant', 'x')], { pending_approvals: [approval()] }) });
  await flush();
  const button = m.q('.tool-approval-block [data-conv-act="ask"]');
  assert.ok(button, 'the card has Ask a teammate');
  button.click();
  await flush();
  assert.deepEqual(m.sent('projectMembers'), [{ team_id: OTHER, project_id: P1 }]);
  assert.deepEqual(shown[0].items.map((i) => i.label), ['⁨Lena⁩'], 'a reader cannot answer an approval, yourself does not count; names isolated (row 223 Phase 5: the form is tests/renderer-team-approval-review.test.js)');
  shown[0].items[0].action();
  await flush();
  assert.equal(m.sent('projectAskTeammate').length, 0, 'the pick opens the ask form and sends nothing');
  modal(m, '[data-step-modal-action="send"]').click();
  await flush();
  assert.deepEqual(m.sent('projectAskTeammate'), [{ team_id: OTHER, project_id: P1, session_id: S1, member_id: LENA, approval_id: 'appr_1', tag_approval: true }]);
  assert.match(toast(m), /Asked Lena/);
  assert.equal(m.sent('conversationDecide').length, 0, 'the card’s own buttons were not pressed');
  m.q('.team-head [data-conv-act="ask"]').click();
  await flush();
  shown[1].items[1].action();
  await flush();
  assert.deepEqual(m.sent('projectAskTeammate')[1], { team_id: OTHER, project_id: P1, session_id: S1, member_id: LENA }, 'from the head: no approval');
});

test('row 223 C9-C10: a teammate message is #team\'s row; its author edits and deletes it, a writer reacts; a prompt row says asked Jenny', async (t) => {
  const shown = fakeMenu(t);
  const team = (id, who, over = {}) => message(id, 'user', 'Ship it <@' + MAYA + '>', { kind: 'team_message', author: { kind: 'member', member_id: who }, mentions: [MAYA], reactions: {}, edits: [], ...over });
  const m = mount(t, { answers: { projectMembers: members([[DOT, 'writer'], [MAYA, 'admin']]) },
    open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'ok'), team('tm1', DOT, { reactions: { '👍': [MAYA] }, edited_at: '2026-11-12T10:40:00.000Z' }), team('tm2', MAYA),
      team('tm3', MAYA, { content: '', deleted: { by: MAYA, at: '2026-11-12T10:41:00.000Z' } })]) });
  await flush();
  const prompt = rowOf(m, 'messageId', 'm1');
  assert.equal(prompt.querySelector('.team-msg__role').textContent, 'asked Jenny');
  assert.equal(prompt.querySelector('.team-msg__author').title, 'Maya · Admin', 'the name\'s tooltip has the project role');
  const own = rowOf(m, 'messageId', 'tm1');
  assert.deepEqual([own.dataset.teamMessage, own.querySelector('.team-msg__role')], ['true', null], 'a teammate message carries no tag');
  assert.match(own.querySelector('.team-msg__text').textContent, /Ship it @Maya/);
  assert.ok(own.querySelector('.team-msg__edited[data-team-msg-action="versions"]'), '"edited"');
  const chip = [...own.querySelectorAll('.team-react')].find((el) => el.dataset.emoji === '👍');
  assert.deepEqual([chip.getAttribute('aria-pressed'), chip.title], ['false', 'Maya reacted with 👍']);
  assert.ok(own.querySelector('.team-acts [data-team-msg-action="react-pick"]'), 'the toolbar\'s smiley');
  assert.equal(rowOf(m, 'messageId', 'tm3').querySelector('.team-msg__deleted').textContent, 'Message deleted by ⁨Maya⁩', 'a deleted message keeps its place');
  chip.click();
  await flush();
  assert.deepEqual(m.sent('conversationMessageReact'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'tm1', key: '👍', on: true }]);

  rightClick(m, rowOf(m, 'messageId', 'tm1').querySelector('.team-msg__text'));
  assert.deepEqual(values(shown[0]).slice(0, 10), ['reply-project', 'reply-thread', 'save-decision', 'make-ticket', '-', 'send-to-jenny', 'react', 'message-edit', 'message-delete', '-'], 'a writer may start a side-thread (row 223 Phase 2) and send a teammate message to Jenny (row 259 F13)');
  item(shown[0], 'message-edit').action();
  const field = m.q('[data-conv-act-panel="message-edit"] textarea');
  assert.deepEqual([field.value, modal(m)], ['Ship it <@' + MAYA + '>', null], 'message edit stays inline');
  field.value = 'Ship it today';
  field.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  key(m, field, 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationMessageEdit'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'tm1', text: 'Ship it today' }]);
  assert.equal(m.q('[data-conv-act-panel]'), null, 'saved: the editor goes');
  rightClick(m, rowOf(m, 'messageId', 'tm1'));
  item(shown[1], 'message-delete').action();
  const confirm = modal(m, '[role="dialog"][aria-modal="true"]');
  assert.ok(confirm && !m.q('[data-conv-act-panel], .team-set-confirm, .team-confirm'));
  assert.match(confirm.textContent, /Delete this message for everyone\? Its place says it was deleted\./, 'the destructive action says what it does');
  assert.equal(m.sent('conversationMessageDelete').length, 0, 'nothing before the confirm');
  modal(m, '[data-step-modal-action="confirm"]').click(); await flush(); assert.equal(modal(m), null);
  assert.deepEqual(m.sent('conversationMessageDelete'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'tm1' }]);

  rightClick(m, rowOf(m, 'messageId', 'tm2'));
  for (const value of ['message-edit', 'message-delete']) assert.equal(item(shown[2], value).description, 'Only the person who wrote this message can change it.', value);
  assert.equal(item(shown[2], 'react').disabled, undefined, 'any writer reacts');
  rightClick(m, rowOf(m, 'messageId', 'tm3'));
  assert.equal(item(shown[3], 'message-edit'), undefined, 'a deleted message offers no edit');
});

test('row 223 C10: Reply in #channel comes first for a reader too and opens the project\'s channel with this conversation\'s link in the box', async (t) => {
  const shown = fakeMenu(t);
  const asked = [];
  const saved = globalThis.rendererTeamNotify;
  globalThis.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  t.after(() => { if (saved === undefined) delete globalThis.rendererTeamNotify; else globalThis.rendererTeamNotify = saved; });
  const m = mount(t, { role: 'reader', open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'ok')]) });
  await flush();
  const slot = m.window.document.createElement('div');
  slot.setAttribute('data-team-region', 'composer');
  m.window.document.body.append(slot);
  const restored = [];
  slot.addEventListener('team-restore', (event) => restored.push(event.detail.text));
  rightClick(m, rowOf(m, 'turnId', 'after:m1'));
  const reply = shown[0].items[0];
  assert.deepEqual([reply.value, reply.label, reply.disabled, shown[0].items[3].separator], ['reply-project', 'Reply in #⁨jenny-site⁩', undefined, true]); // a reader's Save as decision and Make a ticket (greyed) come before it
  reply.action();
  assert.deepEqual(asked, [{ kind: 'open', teamId: OTHER, channelId: 'chan_' + P1 }]);
  assert.deepEqual(restored, ['jenny-team:' + OTHER + '/conv/' + S1 + '/m2 '], 'the reference names the conversation (and its saved answer)');
  assert.equal(m.calls.some((c) => c.method === 'conversationControl' || c.method === 'projectHandDriver'), false);
});

test('receipts with call_id: an allowed one and an answered one are notes on their steps; the client’s copy of the same decision is not drawn twice', async (t) => {
  const tool = (id, turn) => message(id, 'assistant', '', { kind: 'tool_use', turn_id: turn, tool_call: { call_id: 'call_' + id, tool_name: 'edit_file', input_json: id === 't1' ? '{"path":"src/<a>.js"}' : '{}', status: 'complete' } });
  const receipt = (over) => ({ seq: 1, session_id: S1, outcome: 'allowed', tool_name: 'edit_file', approver_member_id: MAYA, prompter_member_id: DOT, decided_at: '2026-11-12T10:32:00.000Z', ...over });
  const m = mount(t, { open: withMessages([mine('m1', DOT), tool('t1', 'turn_1'), message('a1', 'assistant', 'one', { turn_id: 'turn_1' }),
    mine('m3', DOT), tool('t3', 'turn_3'), message('a3', 'assistant', 'two', { turn_id: 'turn_3' })].map((x, i) => (x.role === 'user' ? { ...x, turn_id: i < 3 ? 'turn_1' : 'turn_3' } : x)),
  { receipts: [receipt({ call_id: 'call_t1', approval_id: 'approval_x_s_call_t1' }), receipt({ seq: 2, outcome: 'answered', call_id: 'call_t3', approver_member_id: LENA })] }) });
  await flush();
  const under = (turn) => rowOf(m, 'turnId', turn).querySelector('.team-conv__receipts');
  const head = rowOf(m, 'turnId', 'turn_1').querySelector('.team-steps__head');
  assert.match(head.querySelector('.team-steps__counts').textContent, /· 1 approved$/, 'folded, the heading counts the approval');
  assert.equal(under('turn_1'), null, 'no receipt line under the turn: the answer is on its step');
  head.click();
  await flush();
  const note = rowOf(m, 'turnId', 'turn_1').querySelector('.team-step .tool-call-status-cluster .tool-call-approval-note');
  assert.match(note.textContent, /Allowed by Maya · .+/, 'the note names who allowed and when, on the step line');
  assert.equal(note.getAttribute('data-approval-decision'), 'allowed');
  assert.equal(rowOf(m, 'turnId', 'turn_1').querySelector('.team-steps__head .team-steps__counts'), null, 'open, the heading drops the approval count');
  assert.equal(rowOf(m, 'turnId', 'turn_1').querySelector('.team-step .team-step__path').children.length, 0, 'the path is text');
  // An answered question is a note on its step too: no line under its turn, and the folded heading counts no approval.
  const third = rowOf(m, 'turnId', 'turn_3');
  assert.equal(under('turn_3'), null);
  assert.equal(third.querySelector('.team-steps__head .team-steps__counts'), null);
  third.querySelector('.team-steps__head').click();
  await flush();
  assert.match(rowOf(m, 'turnId', 'turn_3').querySelector('.team-step .tool-call-approval-note[data-team-answered]').textContent, /Answered by Lena · .+/);
  m.event('decision_changed', { stream_id: 's', approval_id: 'approval_x_s_call_t1', approver_member_id: MAYA, approved: true });
  assert.equal(m.q('[data-conv-region="live"] .team-conv__receipts'), null, 'the decision placed under its turn is not repeated below');
  m.event('decision_changed', { stream_id: 's', approval_id: 'approval_other', approver_member_id: MAYA, approved: false });
  assert.match(m.q('[data-conv-region="live"] .team-conv__receipts').textContent, /Maya denied this/, 'one with nothing to place stays below');
});

test('T5: Esc and Cancel do nothing while Regenerate or Edit is out, a refusal is then said in the panel, and a busy host says to wait', async (t) => {
  const shown = fakeMenu(t);
  let release;
  const held = () => new Promise((resolve) => { release = resolve; });
  const m = mount(t, { answers: { projectRegenerate: held, projectBranch: held }, open: withMessages([mine('m1'), message('m2', 'assistant', 'x')]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[0], 'regenerate').action();
  modal(m, '[data-step-modal-action="confirm"]').click();
  assert.equal(modal(m, '[data-step-modal-action="cancel"]').disabled, true, 'Cancel is greyed while the call is out');
  key(m, modal(m, '[role="dialog"]'), 'Escape'); modal(m, '[data-step-modal-action="cancel"]').click();
  assert.ok(modal(m), 'the modal stays');
  release({ ok: false, error: { reason: 'disk_pressure' } }); await flush();
  assert.ok(modal(m, '[role="status"]').textContent.length > 0, 'the refusal is not dropped');
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  item(shown[1], 'branch').action();
  modal(m, '[data-step-modal-action="confirm"]').click();
  assert.match(modal(m, '[role="status"]').textContent, /Wait for the last action to finish\./);
  assert.equal(m.sent('projectRegenerate').length, 1, 'nothing more was sent');
});

// ---- row 223 Phase 7 (C14): Pin to board… on a Project Chat row (renderer/team/renderer-team-pin.js; its list and refusals: tests/renderer-team-pin.test.js)

const BOARD = 'board_00000000-0000-0000-0000-000000000001';
const CARD = '11111111-1111-1111-1111-111111111111';
const pinAnswers = { boardList: { ok: true, boards: [{ id: BOARD, name: 'Launch plan', rev: 1, created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', created_by: null }] }, boardCardAdd: { ok: true, rev: 3, card_id: CARD } };
const strip = (text) => String(text).replace(/[⁨⁩]/g, '');

test('Pin to board… on a prompt, Jenny’s reply and a teammate’s message: enabled for a writer, the list is the project’s boards, the call carries the conversation source, the toast opens the board', async (t) => {
  const shown = fakeMenu(t);
  const asked = [];
  globalThis.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  t.after(() => { delete globalThis.rendererTeamNotify; });
  const team = message('m3', 'user', 'Use tokens.css', { kind: 'team_message', author: { kind: 'member', member_id: MAYA }, mentions: [], reactions: {}, edits: [], deleted: null });
  const m = mount(t, { answers: pinAnswers, open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'It reads it once in **load**.'), team]) });
  await flush();
  for (const [attr, id, source] of [['messageId', 'm1', 'm1'], ['turnId', 'after:m1', 'm2'], ['messageId', 'm3', 'm3']]) {
    rightClick(m, rowOf(m, attr, id));
    const entry = item(shown.at(-1), 'pin-board');
    assert.equal(entry.label, 'Pin to board…', id);
    assert.equal(entry.disabled, undefined, id);
    entry.action();
    await flush();
    assert.deepEqual([...m.root.querySelectorAll('.team-menu--refs [role="option"] .team-row__name')].map((el) => el.textContent), ['Launch plan', 'New board…'], id);
    m.q('[data-pin-board]').click();
    await flush();
    assert.deepEqual(m.sent('boardCardAdd').at(-1), { team_id: OTHER, project_id: P1, board_id: BOARD, source: { kind: 'conversation', session_id: S1, message_id: source } }, id);
    assert.equal(strip(toast(m)).includes('Pinned to Launch plan.'), true);
  }
  m.q('.team-copied [data-pin-open]').click();
  assert.deepEqual(asked, [{ kind: 'board', teamId: OTHER, projectId: P1, boardId: BOARD, cardId: CARD }]);
});

test('Pin to board… is greyed with its reason for a reader and while the team is offline, and a deleted message has none', async (t) => {
  const shown = fakeMenu(t);
  const gone = message('m4', 'user', '', { kind: 'team_message', author: { kind: 'member', member_id: MAYA }, mentions: [], reactions: {}, edits: [], deleted: { at: 'x' } });
  const reader = mount(t, { role: 'reader', answers: pinAnswers, open: withMessages([mine('m1', DOT), message('m2', 'assistant', 'ok'), gone]) });
  await flush();
  rightClick(reader, rowOf(reader, 'messageId', 'm1'));
  const grey = item(shown.at(-1), 'pin-board');
  assert.equal(grey.disabled, true, 'listed, not hidden');
  assert.equal(strip(grey.description), 'Only writers can add to jenny-site’s boards.');
  grey.action();
  await flush();
  assert.equal(reader.q('.team-menu--refs'), null);
  assert.equal(reader.sent('boardList').length, 0);
  rightClick(reader, rowOf(reader, 'messageId', 'm4'));
  assert.equal(item(shown.at(-1), 'pin-board'), undefined, 'not on a deleted message');
  const offline = mount(t, { teamState: 'offline', answers: pinAnswers, open: withMessages([mine('m1', DOT), message('m2', 'assistant', 'ok')]) });
  await flush();
  rightClick(offline, rowOf(offline, 'messageId', 'm1'));
  assert.equal(item(shown.at(-1), 'pin-board').description, 'Available when the team is online.');
});

// ---- row 259 Wave 2A: D1 A More (⋯), D2 A selection/link/code menu, F13 Send to Jenny, D3 B inline Markdown (edited), C2 + IME

test('row 259 D1 A: trailing More (⋯) button on every non-deleted row opens the row menu anchored on the button and restores focus', async (t) => {
  const shown = fakeMenu(t);
  const team = message('tm1', 'user', 'Heads up', { kind: 'team_message', author: { kind: 'member', member_id: DOT }, mentions: [], reactions: {}, edits: [] });
  const gone = message('tm2', 'user', '', { kind: 'team_message', author: { kind: 'member', member_id: MAYA }, mentions: [], reactions: {}, edits: [], deleted: { by: MAYA, at: '2026-11-12T10:41:00.000Z' } });
  const m = mount(t, { open: withMessages([mine('m1', MAYA), message('m2', 'assistant', 'Done.'), team, gone]) });
  await flush();
  for (const [attr, id] of [['messageId', 'm1'], ['turnId', 'after:m1'], ['messageId', 'tm1']]) {
    const row = rowOf(m, attr, id);
    const btn = row.querySelector('.team-acts [data-project-action="row-menu"]');
    assert.ok(btn, 'More button on ' + id);
    assert.equal(row.querySelector('.team-acts').lastElementChild, btn, 'More button is trailing');
    assert.deepEqual([btn.getAttribute('aria-haspopup'), btn.getAttribute('aria-expanded'), btn.getAttribute('aria-label')], ['menu', 'false', 'More actions']);
    btn.click();
    assert.equal(btn.getAttribute('aria-expanded'), 'true', 'expanded while open');
    assert.equal(shown.at(-1).anchorEl, btn);
    assert.equal(shown.at(-1).restoreFocusTo, btn);
    globalThis.inventoryContextMenu.hide();
    assert.equal(btn.getAttribute('aria-expanded'), 'false', 'collapsed on hide');
  }
  assert.equal(rowOf(m, 'messageId', 'tm2').querySelector('[data-project-action="row-menu"]'), null, 'deleted row has no More button');
});

test('row 259 D2 A: selection, link and code-block right-click open selection-first menu with Message actions submenu; editable fields stay native', async (t) => {
  const shown = fakeMenu(t);
  const wrote = [];
  const docHtml = 'Read [Docs](https://example.com/docs)\n\n```js\nconst x = 1;\n```';
  const m = mount(t, { clipboard: { writeText: async (text) => { wrote.push(text); } }, open: withMessages([mine('m1', MAYA), message('m2', 'assistant', docHtml)]) });
  await flush();
  const doc = m.window.document;
  const turn = rowOf(m, 'turnId', 'after:m1');
  const fire = (el) => { const ev = new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 12, clientY: 18 }); el.dispatchEvent(ev); return ev; };

  // 1. Highlighted selection: Copy, Copy with source (selected text only), Pin selection, separator, Message actions submenu.
  doc.getSelection = () => ({ isCollapsed: false, toString: () => 'Docs' });
  const selEv = fire(turn.querySelector('.team-msg__text'));
  assert.equal(selEv.defaultPrevented, true);
  assert.deepEqual(values(shown.at(-1)), ['copy', 'copy-with-source', 'pin-selection', '-', 'row-actions']);
  assert.ok(item(shown.at(-1), 'row-actions').items.some((i) => i.value === 'branch'), 'submenu carries full row actions');
  item(shown.at(-1), 'copy').action();
  item(shown.at(-1), 'copy-with-source').action();
  await flush();
  assert.equal(wrote[0], 'Docs');
  assert.match(wrote[1], /^> \*\*Jenny\*\*, jenny-site, 2026-11-12\n> Docs$/);

  // 2. Link & code block with empty selection.
  doc.getSelection = () => ({ isCollapsed: true, toString: () => '' });
  const linkEv = fire(turn.querySelector('a[href]'));
  assert.equal(linkEv.defaultPrevented, true);
  assert.deepEqual(values(shown.at(-1)), ['copy-link', 'open-link', '-', 'row-actions']);
  const codeEv = fire(turn.querySelector('pre code'));
  assert.equal(codeEv.defaultPrevented, true);
  assert.deepEqual(values(shown.at(-1)), ['copy-code', '-', 'row-actions']);
  item(shown.at(-1), 'copy-code').action();
  await flush();
  assert.match(wrote[2], /const x = 1;/);

  // 3. Reader gets no Pin selection to board…; editable textarea inside inline edit is skipped.
  const reader = mount(t, { role: 'reader', open: withMessages([mine('m1', DOT), message('m2', 'assistant', 'Read me')]) });
  await flush();
  reader.window.document.getSelection = () => ({ isCollapsed: false, toString: () => 'Read me' });
  const rEv = new reader.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6 });
  rowOf(reader, 'turnId', 'after:m1').querySelector('.team-msg__text').dispatchEvent(rEv);
  assert.equal(rEv.defaultPrevented, true);
  assert.deepEqual(values(shown.at(-1)), ['copy', 'copy-with-source', '-', 'row-actions'], 'reader omits Pin selection');

  const editRow = rowOf(m, 'messageId', 'm1');
  rightClick(m, editRow);
  const beforeCount = shown.length;
  const tmEdit = mount(t, { open: withMessages([message('tm1', 'user', 'Draft', { kind: 'team_message', author: { kind: 'member', member_id: DOT }, mentions: [], reactions: {}, edits: [] })]) });
  await flush();
  rightClick(tmEdit, rowOf(tmEdit, 'messageId', 'tm1'));
  item(shown.at(-1), 'message-edit').action();
  const ta = tmEdit.q('[data-conv-act-panel="message-edit"] textarea');
  assert.equal(ta.getAttribute('spellcheck'), 'true', 'C2: inline edit textarea enables spellcheck');
  const taEv = new tmEdit.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 4, clientY: 4 });
  ta.dispatchEvent(taEv);
  assert.equal(taEv.defaultPrevented, false, 'editable textarea leaves contextmenu for text-field handler');
  assert.ok(beforeCount > 0);
});

test('row 259 F13: Send to Jenny on live team_message shows SPARK_ICON, calls conversationMessageAskJenny, and greys with reason for readers/offline/no-GPU', async (t) => {
  const shown = fakeMenu(t);
  const { SPARK_ICON } = require('../renderer/team/renderer-team-context-fallback');
  const team = (id, who, over = {}) => message(id, 'user', 'Check the build', { kind: 'team_message', author: { kind: 'member', member_id: who }, mentions: [], reactions: {}, edits: [], ...over });
  let queued = false;
  const m = mount(t, { answers: { conversationMessageAskJenny: () => (queued ? { ok: true, queued: true, queue_id: 'q_' + '1'.repeat(26), position: 1, revision: 'r3' } : { ok: true, turn_id: 'turn_9', revision: 'r2', removed: true }) },
    open: withMessages([mine('m1', DOT), message('m2', 'assistant', 'ok'), team('tm1', DOT), team('tm2', MAYA, { content: '', deleted: { by: MAYA, at: '2026-11-12T10:41:00.000Z' } })]) });
  await flush();
  rightClick(m, rowOf(m, 'messageId', 'm1'));
  assert.equal(item(shown.at(-1), 'send-to-jenny'), undefined, 'omitted on prompt row');
  rightClick(m, rowOf(m, 'turnId', 'after:m1'));
  assert.equal(item(shown.at(-1), 'send-to-jenny'), undefined, 'omitted on Jenny turn');
  rightClick(m, rowOf(m, 'messageId', 'tm2'));
  assert.equal(item(shown.at(-1), 'send-to-jenny'), undefined, 'omitted on deleted team_message');

  rightClick(m, rowOf(m, 'messageId', 'tm1'));
  const entry = item(shown.at(-1), 'send-to-jenny');
  assert.deepEqual([entry.label, entry.iconHtml, entry.disabled], ['Send to Jenny', SPARK_ICON, undefined]);
  entry.action();
  await flush();
  assert.deepEqual(m.sent('conversationMessageAskJenny'), [{ team_id: OTHER, project_id: P1, session_id: S1, message_id: 'tm1' }]);
  queued = true;
  entry.action();
  await flush();
  assert.equal(m.sent('conversationMessageAskJenny').length, 2, 'queued path dispatches cleanly too');

  const reader = mount(t, { role: 'reader', open: withMessages([team('tm1', DOT)]) });
  await flush();
  rightClick(reader, rowOf(reader, 'messageId', 'tm1'));
  assert.equal(item(shown.at(-1), 'send-to-jenny').disabled, true);
  assert.match(item(shown.at(-1), 'send-to-jenny').description, /Only writers and admins/);

  const offline = mount(t, { teamState: 'offline', open: withMessages([team('tm1', DOT)]) });
  await flush();
  rightClick(offline, rowOf(offline, 'messageId', 'tm1'));
  assert.equal(item(shown.at(-1), 'send-to-jenny').disabled, true);
  assert.match(item(shown.at(-1), 'send-to-jenny').description, /when the team is online/);

  const noGpu = mount(t, { gpus: { nodes: [] }, open: withMessages([team('tm1', DOT)]) });
  await flush();
  rightClick(noGpu, rowOf(noGpu, 'messageId', 'tm1'));
  assert.equal(item(shown.at(-1), 'send-to-jenny').disabled, true);
  assert.match(item(shown.at(-1), 'send-to-jenny').description, /Nobody is sharing a GPU/);
});

test('row 259 D3 B: clicking (edited) toggles inline Markdown .team-inline-hist under the message body with aria-expanded', async (t) => {
  const shown = fakeMenu(t);
  const team = message('tm1', 'user', 'Final copy', { kind: 'team_message', author: { kind: 'member', member_id: DOT }, mentions: [], reactions: {},
    edited_at: '2026-11-12T10:42:00.000Z', edits: [
      { text: 'First **bold** draft <img src=x onerror=1>', edited_at: '2026-11-12T10:35:00.000Z' },
      { text: 'Second `code` draft', edited_at: '2026-11-12T10:40:00.000Z' },
    ] });
  const m = mount(t, { open: withMessages([team]) });
  await flush();
  const btn = () => rowOf(m, 'messageId', 'tm1').querySelector('[data-team-msg-action="versions"]');
  assert.equal(btn().getAttribute('aria-expanded'), 'false');
  assert.equal(rowOf(m, 'messageId', 'tm1').querySelector('.team-inline-hist'), null);

  btn().click();
  assert.equal(shown.length, 0, 'does not open a disabled context menu');
  assert.equal(btn().getAttribute('aria-expanded'), 'true');
  const hist = rowOf(m, 'messageId', 'tm1').querySelector('.team-msg__text + .team-inline-hist');
  assert.ok(hist, 'inline history renders directly under .team-msg__text');
  assert.equal(hist.querySelector('.team-inline-hist__head').textContent, 'Earlier versions (2)');
  const vers = [...hist.querySelectorAll('.team-ver')];
  assert.equal(vers.length, 2);
  assert.ok(vers[0].querySelector('.team-ver__when').textContent.length > 0);
  assert.equal(vers[0].querySelector('.team-ver__text code').textContent, 'code', 'newest edit first, rendered as Markdown');
  assert.equal(vers[1].querySelector('.team-ver__text strong').textContent, 'bold', 'older edit rendered as Markdown');
  assert.equal(hist.querySelector('img'), null, 'raw HTML escaped in history');

  btn().click();
  assert.equal(btn().getAttribute('aria-expanded'), 'false');
  assert.equal(rowOf(m, 'messageId', 'tm1').querySelector('.team-inline-hist'), null, 'second click collapses');
});

test('row 259 C2 + IME: composer image-paste attr, spellcheck on decision body/queue edit, and keyCode 229 Enter guard', async (t) => {
  const m = mount(t, { open: withMessages([message('tm1', 'user', 'Hi', { kind: 'team_message', author: { kind: 'member', member_id: DOT }, mentions: [], reactions: {}, edits: [] })]) });
  await flush();
  const boxField = m.q('[id$="teamConversationInput"]');
  assert.equal(boxField.getAttribute('data-composer-image-paste'), 'true');
  assert.equal(boxField.getAttribute('spellcheck'), 'true');
  boxField.value = 'IME text';
  boxField.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  const ime = new m.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  Object.defineProperty(ime, 'keyCode', { value: 229 });
  boxField.dispatchEvent(ime);
  await flush();
  assert.equal(m.sent('conversationMessagePost').length, 0, 'keyCode 229 Enter does not submit composer');

  const queueMod = require('../renderer/team/renderer-team-project-queue');
  const qHtml = queueMod.nextUpHtml({ queue: [{ queue_id: 'q1', member_id: DOT, prompt: 'Ask', position: 1 }], me: DOT, admin: false, nameOf: () => 'Dot', editing: { id: 'q1', value: 'Ask', busy: false, note: '' }, busy: new Set() });
  assert.match(qHtml, /spellcheck="true"/, 'queue edit textarea has spellcheck="true"');
  const shown = fakeMenu(t);
  rightClick(m, rowOf(m, 'messageId', 'tm1'));
  item(shown.at(-1), 'save-decision').action();
  assert.equal(modal(m, '[data-decision-field="body"]').getAttribute('spellcheck'), 'true', 'decision body textarea has spellcheck="true"');
});

test('Regenerate Branch first and stale Delete/Regenerate auto-close', async (t) => {
  const shown = fakeMenu(t);
  const team = message('tm1', 'user', 'Note', { kind: 'team_message', author: { kind: 'member', member_id: DOT }, mentions: [], reactions: {}, edits: [] });
  const m = mount(t, { answers: { projectBranch: { ok: true, session_id: S2, revision: 'r1' } }, open: withMessages([mine('m1'), message('m2', 'assistant', 'x'), team]) });
  const open = (id, act) => { rightClick(m, rowOf(m, 'messageId', id)); item(shown.at(-1), act).action(); };
  await flush();
  open('m1', 'regenerate'); modal(m, '[data-step-modal-action="branch"]').click(); await flush();
  assert.equal(modal(m), null); assert.equal(m.sent('projectBranch')[0].message_id, 'm2');
  open('tm1', 'message-delete');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [mine('m1'), message('m2', 'assistant', 'x'), { ...team, content: '', deleted: { by: DOT, at: 'x' } }] }) });
  assert.equal(modal(m), null, 'deleted message auto-closes');
  open('m1', 'regenerate');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [mine('m1'), message('m2', 'assistant', 'x'), mine('m3')] }) });
  assert.equal(modal(m), null, 'newer prompt auto-closes');
  open('m3', 'regenerate'); m.conv.dispose(); assert.equal(modal(m), null, 'dispose closes');
});
