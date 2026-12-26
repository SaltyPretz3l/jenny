'use strict';

// new-test-file: a shared conversation drawn by the Team tab (row 123 slice 3-10, picks_3-10.md "Shared conversation",
// "The message box by state", "Approval card", "Always allowed"): open from a snapshot, a streamed turn coalesced per
// frame, tool lines, a resync snapshot, close; author lines; a typed draft that survives every redraw; row 223: the box
// (Enter posts, Ctrl+Enter and Ask Jenny ask), Stop for the prompter or an admin, Next up, typing and the GPU wait; the
// approval card by role with receipts, a lost race and a withdrawal; the asker's outcome line; caps at the edge and one
// past; hostile text; nothing left behind. A new surface.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, S1, OTHER, DOT, MAYA, LENA, message, approval, snapshot, openProjects, region, flush, rulesAnswer, request, listAnswer, project } = require('./helpers/team-project-renderer-host');
const { heldAnswers, memberTeam } = require('./helpers/team-settings-harness');

const { NAMES, MINUTE, mount, box, field, type } = require('./helpers/team-conversation-mount');

test('open from the snapshot: #team rows through the markdown path, one Jenny row per turn, names as #team (Former member); close on dispose', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ has_more: true, messages: [
    message('m1', 'user', 'Why twice?', { author: { kind: 'member', member_id: MAYA } }), message('m2', 'assistant', 'It reads it once in **load**.'),
    message('m3', 'user', 'Make the change', { author: { kind: 'member', member_id: DOT } }), message('m4', 'user', 'Old note', { author: { kind: 'member', member_id: 'member_gone' } }),
    message('m5', 'user', 'Before schema 27') ] }) } });
  await flush();
  assert.deepEqual(m.sent('conversationOpen'), [{ team_id: OTHER, session_id: S1 }]);
  const authors = [...m.root.querySelectorAll('.team-msg__author')].map((el) => el.textContent);
  assert.deepEqual(authors, ['Maya', 'Jenny', 'Dot', 'Former member', 'Former member'], 'a gone member and a message with no author read Former member');
  assert.ok(m.q('.team-msg[data-turn-id="after:m1"] .team-msg__text strong'), 'markdown rendered in Jenny\'s row');
  assert.equal(m.root.querySelectorAll('.team-day').length, 1, 'one day divider');
  assert.equal(m.q('.chat-timeline, .chat-sprite-layer, [data-live="true"], .reasoning-row-block'), null, 'no row 169 look');
  assert.equal(m.q('[data-project-action="earlier"]').textContent, 'Show earlier messages', 'the snapshot has more: the older page is one click away');
  assert.equal(m.q('.team-head__project-link').textContent, 'jenny-site', 'the project only, no driver words (row 223 C11)');
  m.restore();
  await flush();
  assert.deepEqual(m.sent('conversationClose'), [{ team_id: OTHER, session_id: S1 }]);
});

test('fix list M4c: closing before the open answered still sends the close, and again once an open lands after it', async (t) => {
  const m = mount(t, { hold: true });
  m.conv.dispose();
  await flush();
  assert.deepEqual(m.sent('conversationClose'), [{ team_id: OTHER, session_id: S1 }], 'the close goes at once');
  m.held.shift()();
  await flush();
  assert.equal(m.sent('conversationClose').length, 2, 'an open that landed after the close is closed too');
});

test('a streamed turn: one paint per frame, the tool on the live line (no line in the log); the reply stays until its snapshot lands; same-team pushes repaint nothing', async (t) => {
  const m = mount(t);
  await flush();
  const logBefore = m.renders.log;
  const liveRow = () => m.q('[data-conv-region="live"] .team-msg');
  const chip = () => liveRow().querySelector('.team-live-line__label').textContent;
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'started' } });
  for (const piece of ['Hel', 'lo ', 'there']) m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'delta', content: piece } });
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'tool_use', call_id: 'c1', tool_name: 'edit_file' } });
  assert.equal(m.frames.size, 1, 'one frame asked for five events');
  const liveBefore = m.renders.live;
  m.frame();
  assert.equal(m.renders.live, liveBefore + 1, 'painted once');
  assert.match(liveRow().querySelector('.team-msg__lead-in--before').textContent, /Hello there/);
  assert.equal(chip(), 'edit_file');
  assert.doesNotMatch(m.text('[data-conv-region="log"]'), /edit_file/, 'a tool draws no line in the log');
  m.advance(200);
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'delta', aggregate: 'Hello there, done' } });
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'tool_result', call_id: 'c1', tool_name: 'edit_file', status: 'ok' } });
  m.frame();
  assert.equal(chip(), 'Writing…');
  type(m, 'half a thought');
  const counts = { ...m.renders };
  m.conv.push({ kind: 'viewers', session_id: S1, viewers: [DOT] });
  m.conv.update({ type: 'transfer', team_id: OTHER });
  m.conv.update({ type: 'projects', team_id: OTHER });
  m.conv.update({ type: 'activity', team_id: OTHER });
  assert.deepEqual({ log: m.renders.log, live: m.renders.live, box: m.renders.box }, { log: counts.log, live: counts.live, box: counts.box }, 'nothing repainted');
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'complete' } });
  m.frame();
  assert.match(liveRow().textContent, /Hello there, done/, 'the reply stays at the end');
  assert.deepEqual([liveRow().querySelector('.team-live-line'), /^Thought for \d+s$/.test(liveRow().querySelector('.team-turn-state').textContent)], [null, true], 'done: no live line, the finished words');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [message('m9', 'assistant', 'Hello there, done')] }) });
  assert.equal(liveRow(), null, 'the snapshot holds it now');
  assert.match(m.text('[data-conv-region="log"]'), /Hello there, done/);
  assert.equal(m.q('[data-conv-region="log"] [data-message-id="m1"]'), null, 'a resync snapshot replaces the state');
  assert.ok(m.renders.log > logBefore);
});

test('the live reply: parsed again at most every 100 ms, at most 256 KB drawn; kept message HTML; pinned to the bottom unless scrolled up', async (t) => {
  const m = mount(t);
  await flush();
  const scroller = m.q('.team-conv__scroll');
  let height = 1000;
  Object.defineProperty(scroller, 'scrollHeight', { get: () => height, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 200, configurable: true });
  m.event('chat_stream', { stream_id: 's', event: { type: 'started' } });
  m.event('chat_stream', { stream_id: 's', event: { type: 'delta', content: 'a' } });
  m.frame();
  const parsed = m.renders.live;
  m.event('chat_stream', { stream_id: 's', event: { type: 'delta', content: 'b' } });
  m.frame();
  assert.equal(m.renders.live, parsed, 'fast-lane pure text delta does not rebuild regions.live');
  assert.equal(m.timers.size, 2, 'the live line\'s next second and the 32 ms fast-lane timer');
  m.advance(100);
  m.frame();
  assert.equal(m.renders.live, parsed, 'fast-lane patches .team-msg__text in place without incrementing renders.live');
  const words = () => m.q('[data-conv-region="live"] .team-msg__text').textContent;
  assert.match(words(), /ab/);
  assert.equal(scroller.scrollTop, height, 'pinned to the bottom');
  scroller.scrollTop = 100;
  scroller.dispatchEvent(new m.window.Event('scroll'));
  height = 2000;
  m.advance(100);
  m.event('chat_stream', { stream_id: 's', event: { type: 'delta', content: 'c' } });
  m.frame();
  assert.equal(scroller.scrollTop, 100, 'scrolled up: left where the person put it');
  for (let i = 0; i < 6; i += 1) m.event('chat_stream', { stream_id: 's', event: { type: 'delta', content: 'x'.repeat(64 * 1024) } });
  m.advance(100);
  m.frame();
  assert.ok(words().trim().length <= 256 * 1024 && words().trim().length > 200 * 1024, 'the drawn reply is capped');
  const cached = m.conv.resources().cached;
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot() });
  assert.equal(m.conv.resources().cached, 2, 'one kept string per message held');
  assert.ok(cached >= 0);
});

test('row 223: where the running turn waits for a shared GPU stands on its live line, from the snapshot and live; nothing when null', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ active_turn: { stream_id: 'stream_7', status: 'running' }, gpu_wait: { position: 2, member_id: DOT } }) } });
  await flush();
  m.event('chat_stream', { stream_id: 'stream_7', event: { type: 'started' } });
  m.frame();
  const label = () => m.q('[data-conv-region="live"] .team-live-line__label').textContent;
  assert.equal(label(), 'Queued #2 on Dot’s PC');
  m.event('team_conv_gpu_wait', { position: 2, member_id: null });
  assert.equal(label(), 'Queued #2');
  m.event('team_conv_gpu_wait', { position: null, member_id: null });
  assert.doesNotMatch(label(), /Queued/);
  m.event('team_conv_queue_changed', { size: 0 });
  assert.equal(m.sent('conversationOpen').length, 1, 'a queue change needs nothing here: main pushes the snapshot');
});

test('row 223 C8: another member typing shows #team\'s line above the box for 6 s, never the viewer; this member\'s typing goes at most once every 3 s', async (t) => {
  const m = mount(t);
  await flush();
  const line = () => m.q('.team-composer-root > .team-typing[data-conv-box="typing"]');
  assert.deepEqual([line().textContent, line().getAttribute('aria-live')], ['', 'polite'], 'its height is kept while empty');
  m.event('team_conv_typing', { member_id: DOT, at: 1 });
  assert.equal(line().textContent, '', 'never the viewer');
  m.event('team_conv_typing', { member_id: MAYA, at: 1 });
  assert.equal(line().textContent, '\u2068Maya\u2069 is typing');
  m.advance(6_000);
  assert.equal(line().textContent, '');
  for (const [text, wait] of [['a', 0], ['ab', 0], ['abc', 2_000], ['abcd', 1_000]]) { m.advance(wait); type(m, text); }
  assert.deepEqual(m.sent('conversationTyping'), Array(2).fill({ team_id: OTHER, project_id: P1, session_id: S1 }));
});

test('fix list M2: a typed draft keeps its node, value and selection through a stream frame, a viewers push and a projects push', async (t) => {
  const m = mount(t);
  await flush();
  const input = field(m);
  input.focus();
  type(m, 'Make the palette loader read once');
  input.setSelectionRange(5, 12);
  m.event('chat_stream', { stream_id: 's', event: { type: 'started' } });
  m.event('chat_stream', { stream_id: 's', event: { type: 'delta', content: 'Working' } });
  m.frame();
  m.conv.push({ kind: 'viewers', session_id: S1, viewers: [DOT, MAYA] });
  m.conv.update({ type: 'projects', team_id: OTHER });
  m.event('chat_stream', { stream_id: 's', event: { type: 'complete' } });
  m.frame();
  assert.equal(field(m), input, 'the same node');
  assert.equal(input.value, 'Make the palette loader read once');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [5, 12]);
  assert.equal(m.window.document.activeElement, input);
});

test('row 223 C7: Enter posts to the team with a client id; Ctrl+Enter and Ask Jenny ask her; @Jenny relabels Send and Enter asks; a queued ask clears the box', async (t) => {
  const m = mount(t, { gpus: { nodes: [NODE] }, answers: { conversationSend: { ok: true, queued: true, queue_id: 'q_' + '0'.repeat(26), position: 1 } } }); // the GPU list read: Ask Jenny may go
  await flush();
  const enter = (extra = {}) => field(m).dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...extra }));
  assert.match(box(m), /Enter sends · Ctrl\+Enter asks Jenny/);
  type(m, 'Lunch at noon');
  enter();
  await flush();
  const [post] = m.sent('conversationMessagePost');
  assert.deepEqual({ ...post, client_message_id: 'x' }, { team_id: OTHER, project_id: P1, session_id: S1, text: 'Lunch at noon', client_message_id: 'x' });
  assert.match(post.client_message_id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.deepEqual([field(m).value, m.sent('conversationSend').length], ['', 0]);
  type(m, 'Fix the footer');
  enter({ ctrlKey: true });
  await flush();
  assert.deepEqual(m.sent('conversationSend'), [{ team_id: OTHER, session_id: S1, prompt: 'Fix the footer' }]);
  assert.equal(field(m).value, '', 'queued in Next up: the box clears');
  type(m, 'And the header');
  m.q('[data-project-action="ask"]').click();
  await flush();
  assert.equal(m.sent('conversationSend')[1].prompt, 'And the header');
  type(m, '@Jenny check the logo');
  assert.deepEqual([m.q('[data-project-action="send"]').textContent, m.q('[data-project-action="ask"]')], ['Ask Jenny', null]);
  assert.match(box(m), /Enter asks Jenny/);
  enter();
  await flush();
  assert.deepEqual([m.sent('conversationSend').length, m.sent('conversationMessagePost').length], [3, 1]);
  assert.equal(m.sent('conversationSend')[2].prompt, '@Jenny check the logo');
});

test('row 223 C4: no Take over; the running turn\'s prompter and a project admin get Stop, another writer does not; a reader\'s line', async (t) => {
  const turn = (who) => ({ ok: true, snapshot: snapshot({ messages: [message('u1', 'user', 'Go', { author: { kind: 'member', member_id: who } })], active_turn: { stream_id: 'stream_7', status: 'running', user_message_id: 'u1' } }) });
  for (const [role, who, stop] of [['writer', DOT, true], ['writer', MAYA, false], ['admin', MAYA, true]]) {
    const m = mount(t, { role, open: turn(who) });
    await flush();
    m.event('chat_stream', { stream_id: 'stream_7', event: { type: 'started' } });
    m.frame();
    assert.equal(Boolean(m.q('[data-conv-region="live"] [data-project-action="stop"]')), stop, role + '/' + who);
    assert.equal(m.q('[data-project-action^="takeover"]'), null);
    assert.doesNotMatch(box(m) + m.q('.team-head__project-link').textContent, /driving|Take over/);
    assert.equal(m.q('[data-conv-box="composer"]').hidden, false, 'every writer keeps the box');
    if (stop) {
      m.q('[data-conv-region="live"] [data-project-action="stop"]').click();
      await flush();
      assert.deepEqual(m.sent('conversationCancel'), [{ team_id: OTHER, session_id: S1, stream_id: 'stream_7' }]);
    }
    m.restore();
  }
  const r = mount(t, { role: 'reader' });
  await flush();
  assert.equal(box(r), 'You can read this project. Only its writers and admins can send.');
  assert.equal(r.q('[data-conv-box="composer"]').hidden, true, 'no field for a reader');
});

test('row 223 C8: Next up draws snapshot.queue above the box: Edit your own ask in its line, Cancel your own (an admin any); hidden when empty', async (t) => {
  const [Q1, Q2] = ['q_' + '1'.repeat(26), 'q_' + '2'.repeat(26)];
  const queue = [{ queue_id: Q1, member_id: MAYA, prompt: 'Theirs', position: 1 }, { queue_id: Q2, member_id: DOT, prompt: 'Mine', position: 2 }];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ queue }) } });
  await flush();
  const tray = () => m.q('[data-conv-box="next"] .team-next');
  assert.deepEqual([...tray().querySelectorAll('li')].map((li) => [...li.querySelectorAll('button')].map((b) => b.textContent)), [[], ['Edit', 'Cancel']]);
  const editButton = () => tray().querySelector('[data-project-action="queue-edit"]');
  editButton().click();
  const edit = () => m.q('[data-queue-edit]');
  assert.deepEqual([m.window.document.activeElement, edit().value], [edit(), 'Mine']);
  edit().dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.deepEqual([edit(), m.window.document.activeElement], [null, editButton()], 'Escape closes it; the focus goes back to Edit');
  editButton().click();
  edit().value = 'Mine, changed';
  edit().dispatchEvent(new m.window.Event('input', { bubbles: true }));
  m.q('[data-project-action="queue-edit-save"]').click();
  await flush();
  assert.deepEqual(m.sent('conversationQueueEdit'), [{ team_id: OTHER, project_id: P1, session_id: S1, queue_id: Q2, prompt: 'Mine, changed' }]);
  tray().querySelector('[data-project-action="queue-cancel"]').click();
  await flush();
  assert.deepEqual(m.sent('conversationQueueRemove'), [{ team_id: OTHER, project_id: P1, session_id: S1, queue_id: Q2 }]);
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ queue: [] }) });
  assert.equal(tray(), null, 'hidden when nothing waits');
  const admin = mount(t, { role: 'admin', open: { ok: true, snapshot: snapshot({ queue }) } });
  await flush();
  assert.deepEqual([...admin.q('.team-next').querySelectorAll('li')].map((li) => li.querySelectorAll('[data-project-action="queue-cancel"]').length), [1, 1]);
});

test('the approval card: the always button by project role (the team owner who is a writer asks), only for the two file tools, never in Plan mode; a reader has none', async (t) => {
  const cases = [
    ['writer', 'member', 'edit_file', false, 'Allow once and ask an admin for always'],
    ['admin', 'member', 'write_file', false, 'Always allow edits in this project'],
    ['writer', 'owner', 'edit_file', false, 'Allow once and ask an admin for always'],
    ['admin', 'member', 'run_command', false, null],
    ['admin', 'member', 'edit_file', true, null],
  ];
  for (const [role, teamRole, tool, plan, always] of cases) {
    const m = mount(t, { role, teamRole, open: { ok: true, snapshot: snapshot({ session: { session_id: S1, title: 'T', revision: 'r1', plan_mode: plan }, pending_approvals: [approval({ tool_name: tool })] }) } });
    await flush();
    const card = m.q('.tool-approval-block');
    assert.ok(card.querySelector('.tool-approve-btn[data-approval-scope="once"]') && card.querySelector('.tool-deny-btn'), 'Allow and Deny');
    const button = card.querySelector('.tool-approve-caret');
    assert.equal(button ? button.dataset.teamMoreLabel : null, always, `${role}/${teamRole}/${tool}/${plan}`);
    if (button) assert.ok(button.getAttribute('aria-label') && button.parentElement.nextElementSibling.classList.contains('tool-deny-btn'), 'joined to Allow, before Deny, with its label');
    assert.match(card.querySelector('.tool-approval-who').textContent, /Lena’s turn asked\. Anyone who can write in this project and is viewing this conversation can answer\./);
    m.restore();
  }
  const r = mount(t, { role: 'reader', open: { ok: true, snapshot: snapshot({ pending_approvals: [approval({ summary: '‮' + 's'.repeat(900) })] }) } });
  await flush();
  assert.deepEqual([...r.root.querySelectorAll('.tool-approval-actions button')].map((b) => [b.disabled, b.title]), Array(2).fill([true, 'Only members who can write in this project can answer.']), 'a reader sees Allow and Deny greyed, with the reason (row 221)');
  const summary = r.q('.tool-approval-block').textContent;
  assert.ok(!summary.includes('‮') && !summary.includes('s'.repeat(601)), 'the summary is cut at 600 characters with no bidi control');
});

test('answering: the payloads, a losing answer\'s sentence, receipts allowed, declined and withdrawn, and an always that did not land', async (t) => {
  let fail = true;
  const m = mount(t, { role: 'writer', open: { ok: true, snapshot: snapshot({ pending_approvals: [approval()] }) },
    answers: { conversationDecide: (p) => (fail ? { ok: false, error: { reason: 'approval_not_viewing' } }
      : { ok: true, revision: 'r2', always_result: p.always ? { ok: false, reason: 'team_rule_request_limit' } : undefined }) } });
  await flush();
  m.settle(); m.q('.tool-approve-btn[data-approval-scope="once"]').click();
  await flush();
  assert.match(m.q('.tool-approval-block').textContent, /Only someone who can write in this project and is viewing this conversation can answer\./, 'the losing answer\'s sentence');
  assert.equal(m.q('.tool-approve-btn[data-approval-scope="once"]').disabled, false, 'not stuck');
  fail = false;
  t.after(() => { delete globalThis.inventoryContextMenu; }); globalThis.inventoryContextMenu = require('../renderer/inventory/context-menu'); m.q('.tool-approve-caret').click(); m.window.document.querySelector('.inv-context-menu-item').click();
  // decision_changed arrives before the answer: the receipt is whole from what this member asked.
  m.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_1', approver_member_id: DOT, prompter_member_id: LENA, approved: true });
  assert.match(m.q('[data-approval-status="resolved"]').textContent, /^You allowed this once at .+, in Lena’s turn, and asked the project’s admins to always allow editing files here\./);
  await flush();
  assert.deepEqual(m.sent('conversationDecide'), [
    { team_id: OTHER, session_id: S1, stream_id: 'stream_1', approval_id: 'appr_1', decision_revision: 'rev_1', approved: true },
    { team_id: OTHER, session_id: S1, stream_id: 'stream_1', approval_id: 'appr_1', decision_revision: 'rev_1', approved: true, always: 'ask' }]);
  const receipt = m.q('[data-approval-status="resolved"]').textContent;
  assert.match(receipt, /^You allowed this at .+, in Lena’s turn Allowed once\. This project already has 16 requests waiting for its admins, so no new one was sent\.$/);
  assert.equal(m.q('.tool-approve-btn'), null, 'the card became the receipt');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ pending_approvals: [approval({ approval_id: 'appr_2', call_id: 'call_2' }), approval({ approval_id: 'appr_3', call_id: 'call_3' })] }) });
  m.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_2', approver_member_id: MAYA, prompter_member_id: LENA, approved: false });
  m.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_3', prompter_member_id: LENA });
  const log = m.text('[data-conv-region="live"]');
  assert.match(log, /Maya denied this at .+, in Lena’s turn/);
  assert.match(log, /Withdrawn at .+: the turn no longer asks\./, 'a withdrawal names nobody');
  assert.ok(m.q('.team-conv__receipts > [data-approval-status="resolved"]'), 'receipts sit in the rows’ text column');
});

test('the asker\'s outcome line: allowed in a folder, declined with the reason; another member\'s request shows nothing', async (t) => {
  const answered = [request({ request_seq: 4, asker_member_id: DOT, session_id: S1, state: 'changed', answered_by: MAYA, outcome_tool: 'edit_file', outcome_folder: 'posts/', rule_seq: 2 }),
    request({ request_seq: 5, asker_member_id: DOT, session_id: S1, state: 'declined', answered_by: MAYA, reason: 'Keep drafts reviewed until the launch.' }),
    request({ request_seq: 6, asker_member_id: LENA, session_id: S1, state: 'allowed', answered_by: MAYA, outcome_tool: 'edit_file', rule_seq: 3 })];
  const m = mount(t, { answers: { projectRules: rulesAnswer({ requests: answered }) } });
  await flush();
  for (const seq of [4, 5, 6]) m.conv.push({ kind: 'rule_answered', session_id: S1, request_seq: seq, outcome: 'allowed' });
  await flush();
  const lines = [...m.root.querySelectorAll('[data-team-outcome]')].map((el) => el.textContent);
  assert.deepEqual(lines, ['Maya always allowed editing files in jenny-site, in posts/ only.', 'Maya did not always allow editing files: “Keep drafts reviewed until the launch.” Each edit still asks.']);
});

test('caps at the edge and one past: 400 messages, 32 tools, 32 receipts, 16 outcome lines, 8 in Next up; dispose leaves nothing', async (t) => {
  const many = (n) => Array.from({ length: n }, (_v, i) => message('m' + i, 'assistant', 'reply ' + i));
  const asks = (n) => Array.from({ length: n }, (_v, i) => ({ queue_id: 'q_' + String(i).padStart(26, '0'), member_id: MAYA, prompt: 'ask ' + i, position: i + 1 }));
  const edge = mount(t, { open: { ok: true, snapshot: snapshot({ messages: many(400), queue: asks(9) }) } });
  await flush();
  assert.equal(edge.conv.resources().messages, 400);
  edge.event('chat_stream', { stream_id: 's', event: { type: 'started' } });
  edge.frame();
  assert.equal(edge.root.querySelectorAll('.team-next li').length, 8, 'one past the host\'s eight: eight lines');
  const chip = edge.q('[data-conv-region="live"] .team-steps__more');
  chip.click();
  assert.ok(edge.q('[id$="teamTurnPop"]'), 'the popover is open');
  edge.restore();
  assert.equal(edge.q('[id$="teamTurnPop"]'), null, 'dispose closes the popover');
  assert.equal(edge.conv.resources().listeners, 0);
  chip.click();
  assert.equal(edge.q('[id$="teamTurnPop"]'), null, 'no listener answers a click');
  const outcomes = Array.from({ length: 17 }, (_v, i) => request({ request_seq: i + 1, asker_member_id: DOT, session_id: S1, state: 'allowed', answered_by: MAYA, outcome_tool: 'edit_file', rule_seq: i + 1 }));
  const m = mount(t, { answers: { projectRules: rulesAnswer({ requests: outcomes }) }, open: { ok: true, snapshot: snapshot({ messages: many(401), control: { member_id: MAYA, expires_at: 2_000_000 } }) } });
  await flush();
  assert.equal(m.conv.resources().messages, 400, 'one past: the oldest goes');
  assert.equal(m.q('[data-message-id="m0"]'), null);
  assert.equal(m.q('[data-project-action="earlier"]'), null, 'no button for a page this view cannot hold');
  assert.match(m.text(), /This view holds 400 messages\. The ones before them are not shown here\./);
  m.event('chat_stream', { stream_id: 's', event: { type: 'started' } });
  for (let i = 0; i < 33; i += 1) m.event('chat_stream', { stream_id: 's', event: { type: 'tool_use', call_id: 'c' + i, tool_name: 'read_file' } });
  assert.equal(m.conv.resources().tools, 32);
  for (let i = 0; i < 33; i += 1) m.event('decision_changed', { stream_id: 's', approval_id: 'appr_' + i, approver_member_id: MAYA, approved: true });
  assert.equal(m.conv.resources().receipts, 32);
  for (let i = 1; i <= 17; i += 1) m.conv.push({ kind: 'rule_answered', session_id: S1, request_seq: i, outcome: 'allowed' });
  await flush();
  assert.equal(m.conv.resources().outcomes, 16);
  m.conv.push({ kind: 'viewers', session_id: S1, viewers: Array.from({ length: 33 }, (_v, i) => 'member_v' + i) });
  assert.equal(m.q('.team-head__project-link').textContent, 'jenny-site', 'viewers are not named in the head (row 223 C11)');
  assert.ok(m.conv.resources().answered <= 64);
  m.event('team_conv_typing', { member_id: MAYA, at: 1 });
  assert.equal(m.conv.resources().timer, true, 'the typing line\'s clock');
  assert.equal(m.conv.resources().frame, true);
  m.restore();
  assert.deepEqual({ ...m.conv.resources(), messages: 0, tools: 0, receipts: 0, outcomes: 0, answered: 0 },
    { timer: false, frame: false, listeners: 0, messages: 0, tools: 0, receipts: 0, outcomes: 0, answered: 0, cached: 0, queued: 0, staged: 0 });
  assert.equal(m.timers.size, 0);
  assert.equal(m.frames.size, 0);
});

test('hostile text at 500 characters: a project, a title, a tool, a member, a folder and a reason make no element or attribute', async (t) => {
  const evil = (tag) => `<${tag} data-evil="1" onclick="x()">E</${tag}><img src=x onerror="globalThis.pwned=1">‮` + 'x'.repeat(500);
  NAMES.member_evil = evil('b');
  t.after(() => { delete NAMES.member_evil; });
  const m = mount(t, { projectName: evil('em'), answers: { projectRules: rulesAnswer({ requests: [request({ request_seq: 4, asker_member_id: DOT, session_id: S1, state: 'changed', answered_by: 'member_evil',
    outcome_tool: evil('u'), outcome_folder: evil('s'), rule_seq: 2 }), request({ request_seq: 5, asker_member_id: DOT, session_id: S1, state: 'declined', answered_by: MAYA, reason: evil('q') })] }) },
  open: { ok: true, snapshot: snapshot({ session: { session_id: S1, title: evil('script'), revision: 'r', plan_mode: false }, pending_approvals: [approval({ prompter_member_id: 'member_evil', summary: evil('kbd') })],
    messages: [message('m1', 'user', 'hi', { author: { kind: 'member', member_id: 'member_evil' } }), message('m2', 'assistant', 'ok', { model_used: evil('u') })] }) } });
  await flush();
  m.event('chat_stream', { stream_id: 's', event: { type: 'started' } });
  m.event('chat_stream', { stream_id: 's', event: { type: 'tool_use', call_id: 'c', tool_name: evil('i') } });
  m.frame();
  // The popover's sub line names whose turn it was and the model that answered.
  m.q('.team-steps__more[data-turn-id="after:m1"]').click();
  assert.match(m.q('[id$="teamTurnPop"] .team-turn-pop__title span').textContent, /<b data-evil.*’s turn.*<u data-evil/);
  m.conv.push({ kind: 'viewers', session_id: S1, viewers: ['member_evil'] });
  for (const seq of [4, 5]) m.conv.push({ kind: 'rule_answered', session_id: S1, request_seq: seq, outcome: 'allowed' });
  await flush();
  assert.equal(m.root.querySelector('[data-evil], [onclick], [onerror], img, script, em, u, s, q, i, kbd'), null, 'nothing parsed from the strings');
  assert.match(m.q('.team-head__name').textContent, /^<script data-evil/);
  const drawn = [...m.root.querySelectorAll('*')].filter((el) => !el.children.length && el.textContent.includes('‮')).map((el) => el.outerHTML.slice(0, 120));
  assert.deepEqual(drawn, [], 'no bidi control drawn');
  // The approval answered: the running tool's name is the live line's label, as text.
  m.event('decision_changed', { stream_id: 's', approval_id: 'appr_1', approver_member_id: MAYA, prompter_member_id: 'member_evil', approved: true });
  assert.match(m.q('[data-conv-region="live"] .team-live-line__label').textContent, /^<i data-evil/);
  assert.equal(m.root.querySelector('[data-evil], [onclick], [onerror], img, i'), null);
  assert.equal(globalThis.pwned, undefined);
});

test('in the tab: a conversation opens from the column, only its own pushes reach it, and leaving it closes it', async (t) => {
  const { h, push } = await openProjects({ list: listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }) });
  t.after(h.restore);
  h.view.q(`[data-session-id="${S1}"]`).click();
  await flush();
  assert.deepEqual(h.sent('conversationOpen').map((c) => c.payload), [{ team_id: OTHER, session_id: S1 }]);
  assert.match(region(h).querySelector('.team-head__name').textContent, /Palette loader cleanup/);
  push({ kind: 'conversation_event', session_id: 'sess_' + 'z'.repeat(32), event_type: 'chat_stream', event: { session_id: 'sess_' + 'z'.repeat(32), stream_id: 's', event: { type: 'started' } } });
  push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [message('n1', 'assistant', 'From the resync')] }) });
  await flush();
  assert.match(region(h).textContent, /From the resync/);
  h.view.q(`[data-team-channel="chan_team"]`).click();
  await flush();
  assert.equal(region(h), null);
  assert.deepEqual(h.sent('conversationClose').map((c) => c.payload), [{ team_id: OTHER, session_id: S1 }]);
});

test('fix list M5: New conversation opens with the writer\'s box before any list push names it', async (t) => {
  const NEW = 'sess_' + 'n'.repeat(32);
  const { h } = await openProjects({ list: listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }),
    answers: { conversationCreate: { ok: true, session: { session_id: NEW, title: '', project_id: P1 } }, conversationOpen: { ok: true, snapshot: snapshot({ session: { session_id: NEW, title: '', revision: 'r1', plan_mode: false }, messages: [] }) } } });
  t.after(h.restore);
  h.view.q(`[data-team-tab-action="conv-new"][data-project-id="${P1}"]`).click();
  await flush();
  assert.deepEqual(h.sent('conversationOpen').map((c) => c.payload), [{ team_id: OTHER, session_id: NEW }]);
  const composer = region(h).querySelector('[data-conv-box="composer"]');
  assert.equal(composer.hidden, false, 'the box, not the reader\'s line');
  assert.match(region(h).querySelector('.team-composer__foot-rule').textContent, /Enter sends · Ctrl\+Enter asks Jenny/);
  assert.match(region(h).querySelector('.team-conv__hero').textContent, /New conversation.*In jenny-site\./, 'an empty conversation says what it is');
});

// Team review R13-F02: the answer to a New conversation asked in one team lands after another team is shown.
test('R13-F02: a conversation create answered after a team switch writes no note, page or focus into the team now shown', async (t) => {
  const NEW = 'sess_' + 'n'.repeat(32);
  const beta = memberTeam({ team_id: 'team_CCCCCCCCCCCCCCCCCCCCCC', team_name: 'Beta lab' });
  const gate = heldAnswers();
  const { h } = await openProjects({ list: listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }), answers: { conversationCreate: gate.answer } });
  t.after(h.restore);
  h.listeners.state({ teams: [memberTeam(), beta] });
  await flush();
  const switchTo = async (name) => {
    h.view.q('[data-team-tab-action="switch"]').click();
    [...h.window.document.querySelectorAll('.team-switch-menu [role="menuitemradio"]')].find((el) => el.textContent.includes(name)).click();
    await flush();
  };
  const askAndLeave = async () => {
    h.view.q(`[data-team-tab-action="conv-new"][data-project-id="${P1}"]`).click();
    await flush();
    await switchTo('Beta lab');
    h.view.q('[data-team-tab-action="switch"]').focus();
    return { focused: h.window.document.activeElement, screen: h.view.q('.team-shell').dataset.screen };
  };
  let before = await askAndLeave();
  gate.release({ ok: false, error: { reason: 'not_allowed' } });
  await flush();
  assert.equal(h.view.q('[data-team-head-note]'), null, 'team A\'s refusal is not written on Beta lab\'s header');
  assert.equal(h.window.document.activeElement, before.focused);

  await switchTo('Dot lab');
  before = await askAndLeave();
  gate.release({ ok: true, session: { session_id: NEW, title: '', project_id: P1 } });
  await flush();
  assert.deepEqual(gate.calls.map((p) => p.team_id), [OTHER, OTHER]);
  assert.equal(region(h), null, 'Beta lab\'s page is not replaced by team A\'s new conversation');
  assert.deepEqual(h.sent('conversationOpen'), []);
  assert.equal(h.view.q('.team-shell').dataset.screen, before.screen);
  assert.equal(h.window.document.activeElement, before.focused, 'the focus stays where the person put it');
});

// Row 169 moved the line from the header to under the message box, so the header keeps the title and who drives.
test('E68: a shared conversation has a standing line under its message box before any message, saying who can read it, and nothing dismisses it', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  await flush();
  const line = m.q('[data-conv-region="box"] .team-conv__standing[data-standing="true"]');
  assert.ok(line, 'the standing line is under the box');
  assert.equal(line.textContent, 'The team host and the member whose PC answers can read this conversation.');
  assert.equal(m.q('[data-conv-region="head"] [data-standing]'), null, 'said once');
  assert.equal(line.querySelector('button'), null, 'no control closes the line');
  m.conv.push({ kind: 'viewers', session_id: S1, viewers: [DOT, MAYA] });
  m.conv.push({ kind: 'closed', session_id: S1, reason: 'team_left' });
  assert.equal(m.q('[data-conv-box="shell"]').hidden, true, 'the box is gone');
  assert.equal(m.q('[data-standing="true"]'), line, 'the same line through a redraw and a closed conversation');
  const reader = mount(t, { role: 'reader' });
  await flush();
  assert.ok(reader.q('.team-conv__standing[data-standing="true"]'), 'a reader has it too');
});

test('host shapes: { id, label } options answer by the picked option\'s id, repeated labels by place, a blank option is not drawn', async (t) => {
  const twins = { question_ref: 'q_ref_1', stream_id: 'stream_1', call_id: 'call_q', prompter_member_id: MAYA, questions: [{ id: 'pick', prompt: 'Which?', allow_other: false, options: [{ id: 'a', label: 'Same' }, { id: 'b', label: 'Same' }, { id: 'c', label: '  ' }] }] };
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ active_turn: { stream_id: 'stream_1', status: 'running' }, pending_questions: [twins] }) } });
  await flush();
  const wrap = m.q('.team-conv__question');
  assert.deepEqual(Array.from(wrap.querySelectorAll('.user-questions-option:not(.user-questions-other-trigger) .user-questions-option-label')).map((el) => el.textContent), ['Same', 'Same']);
  assert.ok(wrap.querySelector('.user-questions-other-trigger'), 'Other is offered even when the host sent allow_other: false');
  const second = wrap.querySelectorAll('[data-user-question-option]')[1];
  second.checked = true;
  second.dispatchEvent(new m.window.Event('change', { bubbles: true }));
  wrap.querySelector('.user-questions-submit-btn').click();
  await flush();
  assert.deepEqual(m.sent('conversationAnswer').map((p) => p.answers), [[{ question_id: 'pick', answer: 'b' }]]);
});

test('the pen is greyed with its reason for a reader; a writer opens the rename modal, keeps header intact, ignores focusout, and disposes on close', async (t) => {
  const r = mount(t, { role: 'reader' });
  await flush();
  const pen = (m) => m.q('[data-project-action="rename"]');
  assert.deepEqual([pen(r).disabled, pen(r).getAttribute('title')], [true, 'Only writers and admins can rename']);
  let answer = { ok: false, error: { reason: 'revision_conflict' } };
  const m = mount(t, { answers: { conversationRename: () => answer }, open: { ok: true, snapshot: snapshot({ control: { member_id: MAYA, expires_at: 2_000_000 } }) } });
  await flush();
  const doc = m.window.document;
  const input = () => doc.querySelector('[data-step-modal] [id$="teamConversationTitle"]');
  const sendKey = (el, k) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const submit = async () => { sendKey(input(), 'Enter'); await flush(); };
  pen(m).click();
  assert.deepEqual([m.q('[id$="teamConversationTitle"]'), m.q('.team-head__name').textContent, doc.activeElement === input(), input().selectionStart, input().selectionEnd], [null, 'Palette loader cleanup', true, 0, 22]);
  sendKey(doc, 'Escape');
  assert.deepEqual([input(), doc.activeElement === pen(m)], [null, true]);
  pen(m).click();
  Object.assign(input(), { value: '  Loader, read once  ' }).dispatchEvent(new m.window.Event('input', { bubbles: true }));
  input().dispatchEvent(new m.window.FocusEvent('focusout', { bubbles: true }));
  m.advance(0);
  assert.deepEqual(m.sent('conversationRename'), [], 'focusout does not auto-save');
  await submit();
  assert.ok(doc.querySelector('[data-step-modal] [role="status"]'), 'refusal renders inside modal');
  answer = { ok: true };
  await submit();
  assert.deepEqual([input(), m.q('.team-head__name').textContent, doc.activeElement === pen(m)], [null, 'Loader, read once', true]);
  pen(m).click();
  m.conv.dispose();
  assert.equal(doc.querySelector('[data-step-modal]'), null);
});

// Owner report: a member could not message Jenny. With nobody sharing a GPU a turn cannot be placed, and the box said nothing.
const NOBODY = 'Nobody is sharing a GPU with Dot lab right now, so Jenny cannot answer here yet.';
const NODE = { node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] };

test('no GPU shared: a writer sees why Jenny cannot answer and a button to the share switch; the box stays usable', async (t) => {
  const m = mount(t, { gpus: { nodes: [] } });
  await flush();
  assert.equal(m.q('[data-conv-box="above"] .team-drive').textContent.replace(/\s+/g, ' ').trim(), NOBODY + 'Share this PC’s GPU…');
  const share = m.q('[data-conv-box="above"] button');
  assert.equal(share.textContent.trim(), 'Share this PC’s GPU…');
  assert.equal(share.dataset.teamTabAction, 'share-settings', 'the Team tab opens Settings > Team at the share switch');
  assert.equal(m.q('[data-conv-box="composer"]').hidden, false);
  type(m, 'Hello');
  assert.equal(field(m).value, 'Hello');
});

test('no hint while the GPU list is unread, the team is not connected, or a GPU is listed', async (t) => {
  for (const options of [{}, { gpus: { nodes: [] }, teamState: 'connecting' }, { gpus: { nodes: [NODE] } }]) {
    const m = mount(t, options);
    await flush();
    assert.doesNotMatch(box(m), /Nobody is sharing/, JSON.stringify(options));
    assert.match(box(m), options.teamState ? /Reconnecting\. Your draft is here\./ : /Enter sends · Ctrl\+Enter asks Jenny/, 'a team that is not online says the draft waits (row 175 F7, audit X1)');
    m.restore();
  }
});

test('no GPU shared: a project reader and a team read-only member keep only the read-only line (row 223 C7)', async (t) => {
  const reader = mount(t, { role: 'reader', gpus: { nodes: [] } });
  await flush();
  assert.equal(box(reader), 'You can read this project. Only its writers and admins can send.');
  reader.restore();
  const watcher = mount(t, { teamRole: 'read_only', gpus: { nodes: [] } });
  await flush();
  assert.equal(box(watcher), 'You can read this project. Only its writers and admins can send.');
  assert.equal(watcher.q('[data-conv-box="above"] button'), null);
});

test('in the tab: the hint opens Settings > Team, and a GPU appearing removes it with no reload', async (t) => {
  const { h } = await openProjects({ list: listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }) });
  t.after(h.restore);
  const pools = (nodes) => h.listeners.state({ teams: [memberTeam()], sharing: null, pools: { [OTHER]: { nodes } } });
  h.view.q(`[data-session-id="${S1}"]`).click();
  await flush();
  assert.doesNotMatch(region(h).textContent, /Nobody is sharing/, 'the list is not read yet: nothing is claimed');
  pools([]);
  await flush();
  assert.match(region(h).textContent, /Nobody is sharing a GPU with Dot lab right now/);
  region(h).querySelector('[data-conv-box="above"] button').click();
  assert.deepEqual(h.opened, ['team']);
  const input = region(h).querySelector('[id$="teamConversationInput"]');
  pools([NODE]);
  await flush();
  assert.doesNotMatch(region(h).textContent, /Nobody is sharing/);
  assert.equal(region(h).querySelector('[id$="teamConversationInput"]'), input, 'the same field: no reload');
  assert.equal(h.sent('conversationOpen').length, 1);
});

test('Send again asks Jenny with the failed turn\'s prompt; while her turn runs the host puts it in Next up and nothing waits in this view', async (t) => {
  const turns = [message('u1', 'user', 'Retry me', { author: { kind: 'member', member_id: DOT }, turn_id: 'tf' }), message('a1', 'assistant', '', { kind: undefined, turn_id: 'tf', status: 'runtime_error' })];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: turns }) }, answers: { conversationSend: { ok: true, queued: true, queue_id: 'q_' + '3'.repeat(26), position: 1 } } });
  await flush();
  m.event('chat_stream', { stream_id: 's1', event: { type: 'started' } });
  m.q('[data-project-action="send-again"][data-turn-id="tf"]').click();
  await flush();
  assert.deepEqual(m.sent('conversationSend').map((x) => x.prompt), ['Retry me']);
  assert.equal(m.q('[data-conv-region="queued"], .team-queued'), null, 'no local queue (row 223 C8)');
});
