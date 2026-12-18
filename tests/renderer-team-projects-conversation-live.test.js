'use strict';

// new-test-file: row 175, the conversation controller's paint cost and recovery (reasoning throttle, tick and question
// sync, self-close focus, reopen after a failed open, one full live turn with the popover open) in jsdom. The siblings
// tests/renderer-team-projects-conversation.test.js (600 lines) and its -chat sibling (590) have no room left. It also holds
// the message box's own cases (row 175 F6 drafts on this PC, F7 the offline hint, item 15 the batch banner), for the same reason.

const test = require('node:test');
const assert = require('node:assert/strict');

const { OTHER, S1, DOT, MAYA, LENA, message, approval, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount, field, box, type } = require('./helpers/team-conversation-mount');

const T0 = Date.parse('2026-11-12T10:31:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const ask = (id, content, turn, by = DOT) => message(id, 'user', content, { author: { kind: 'member', member_id: by }, turn_id: turn, timestamp: at(0) });
const said = (id, content, turn, over = {}) => message(id, 'assistant', content, { kind: undefined, turn_id: turn, timestamp: at(1), ...over });
const toolUse = (id, turn, path) => message(id, 'assistant', 'read_file', { kind: 'tool_use', turn_id: turn, timestamp: at(2),
  tool_call: { call_id: 'call_' + id, tool_name: 'read_file', input_json: JSON.stringify({ path }), status: 'complete' } });
const toolResult = (id, turn, call) => message(id, 'tool', '', { kind: 'tool_result', turn_id: turn, timestamp: at(3),
  tool_result: { call_id: call, tool_name: 'read_file', output_text: 'export const load = once;', is_error: false, duration_ms: 40 } });
const running = (turn, user) => ({ stream_id: 'stream_1', turn_id: turn, user_message_id: user, status: 'running' });
const reasoning = (text) => ({ reasoning: [{ id: 'r1', text }] });
const QUESTION = { question_ref: 'q_ref_1', stream_id: 'stream_1', call_id: 'call_q', prompter_member_id: MAYA, questions: [{ id: 'why', prompt: 'Anything to add?' }] };

const stream = (m, type, extra = {}) => m.event('chat_stream', { stream_id: 'stream_1', event: { type, ...extra } });
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const liveDetails = (m) => m.q('[data-conv-region="live"] .team-live-line .team-steps__more');
const pop = (m) => m.q('[id$="teamTurnPop"]');
const snap = (m, over) => m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot(over) });
// Past the 100 ms text and reasoning window, then the frame that paints what waited.
const settle = (m) => { m.advance(100); m.frame(); };
// How many reasoning bodies and answer bubbles in the popover hold `word` (a reasoning row's header repeats its words by design).
const copies = (m, word) => [...pop(m).querySelectorAll('[data-row-kind="reasoning"] .reasoning-row-panel-body, [data-row-kind="assistant_text"] .chat-bubble')].filter((el) => el.textContent.includes(word)).length;

async function openPop(t, options) {
  const m = mount(t, options);
  await flush();
  stream(m, 'started');
  m.frame();
  click(m, liveDetails(m));
  assert.ok(pop(m), 'the popover is open on the running turn');
  assert.equal(m.q('.team-conv').hasAttribute('data-work'), true, 'the chat makes room for the panel');
  assert.deepEqual([liveDetails(m).textContent, liveDetails(m).getAttribute('aria-expanded')], ['Hide details', 'true'], 'the turn’s Details button says it is open');
  return m;
}

test('(D1) reasoning deltas with the popover open paint at most once per 100 ms window; the last change always paints', async (t) => {
  const m = await openPop(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  m.advance(100);
  m.renders.pop = 0;
  stream(m, 'reasoning', reasoning('Look at'));
  m.frame();
  const first = m.renders.pop;
  assert.equal(first, 1, 'the first change after a quiet moment paints at once');
  for (const text of ['Look at the', 'Look at the loader', 'Look at the loader first']) { stream(m, 'reasoning', reasoning(text)); m.frame(); }
  assert.equal(m.renders.pop, first, 'three more deltas in the same window paint nothing');
  settle(m);
  assert.equal(m.renders.pop, first + 1, 'one trailing paint after the window');
  assert.match(pop(m).textContent, /Look at the loader first/, 'and it holds the last change');
  m.frame();
  assert.equal(m.renders.pop, first + 1, 'nothing more is drawn');
});

test('(D3) the tick draws the popover head and not its body; the questions sync only when the live row or the popover markup changed', async (t) => {
  const m = await openPop(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  const scroll = m.q('[id$="teamTurnPop"] .team-turn-pop__scroll');
  const watch = new m.window.MutationObserver(() => {});
  watch.observe(scroll, { childList: true, subtree: true, characterData: true, attributes: true });
  watch.takeRecords();
  m.advance(3000);
  assert.match(m.q('[id$="teamTurnPop"] .team-turn-pop__title span').textContent, /3s/, 'the head ticks');
  assert.equal(watch.takeRecords().length, 0, 'the body is left alone');
  watch.disconnect();
});

test('(D3) a popover repaint that changes no card does not run the questions sync again', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Pick', 'turn_q', MAYA)], active_turn: running('turn_q', 'u1'), pending_questions: [QUESTION] }) } });
  // mount loads a fresh copy of the timeline: the controller's parts call this one.
  const tl = require('../renderer/team/renderer-team-project-timeline');
  await flush();
  click(m, liveDetails(m));
  assert.ok(m.q('[id$="teamTurnPop"] .team-pop-waits'), 'row 249 D4: the popover points to the card in the row');
  const real = tl.lockQuestion;
  let locks = 0;
  tl.lockQuestion = (...args) => { locks += 1; return real(...args); };
  t.after(() => { tl.lockQuestion = real; });
  stream(m, 'reasoning', reasoning('Thinking about it'));
  settle(m);
  assert.match(pop(m).textContent, /Thinking about it/, 'the popover was drawn again');
  assert.equal(locks, 0, 'the same cards: no sync');
  snap(m, { messages: [ask('u1', 'Pick', 'turn_q', MAYA)], active_turn: running('turn_q', 'u1'), pending_questions: [QUESTION, { ...QUESTION, question_ref: 'q_ref_2' }] });
  assert.ok(locks > 0, 'a second card: synced');
});

test('(B5) a popover that closes itself while it holds focus gives the focus to the box', async (t) => {
  const older = [ask('u0', 'Hello', 'turn_0'), said('a0', 'Hi.', 'turn_0')];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: older }) } });
  await flush();
  click(m, m.q('.team-steps__more[data-turn-id="turn_0"]'));
  assert.equal(m.window.document.activeElement, m.q('.team-turn-pop__scroll'), 'focus is in the popover');
  snap(m, { messages: [ask('u9', 'New start', 'turn_9'), said('a9', 'Fresh.', 'turn_9')] });
  assert.equal(pop(m), null, 'its turn left the held history: it closes');
  assert.equal(m.window.document.activeElement, field(m), 'the box has the focus');
});

test('(B5) a popover that closes itself while focus is elsewhere leaves the focus alone', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u0', 'Hello', 'turn_0'), said('a0', 'Hi.', 'turn_0')] }) } });
  await flush();
  click(m, m.q('.team-steps__more[data-turn-id="turn_0"]'));
  const other = m.window.document.createElement('button');
  m.window.document.body.appendChild(other);
  other.focus();
  snap(m, { messages: [ask('u9', 'New start', 'turn_9'), said('a9', 'Fresh.', 'turn_9')] });
  assert.equal(pop(m), null);
  assert.equal(m.window.document.activeElement, other);
});

const failed = { ok: false, error: { reason: 'timeout' } };
const tryAgain = (m) => {
  m.q('[data-conv-region="log"]').insertAdjacentHTML('beforeend', '<button type="button" data-project-action="reopen">Try again</button>');
  return m.q('[data-project-action="reopen"]');
};

test('(F8) Try again in the log opens the conversation again and clears the sentence', async (t) => {
  let opens = 0;
  const m = mount(t, { open: () => { opens += 1; return opens === 1 ? failed : { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Back again', 'turn_1'), said('a1', 'Here.', 'turn_1')] }) }; } });
  await flush();
  assert.equal(opens, 1);
  assert.ok(m.q('[data-conv-region="log"] .team-page__lede'), 'the sentence stands in the log');
  click(m, tryAgain(m));
  await flush();
  assert.equal(opens, 2, 'the same open ran again');
  assert.equal(m.q('[data-conv-region="log"] .team-page__lede'), null, 'the sentence is gone');
  assert.match(m.text('[data-conv-region="log"]'), /Back again/);
  assert.equal(m.sent('conversationClose').length, 0);
});

test('(F8) the team coming back online retries a failed open once', async (t) => {
  let opens = 0;
  const m = mount(t, { open: () => { opens += 1; return opens < 3 ? failed : { ok: true, snapshot: snapshot() }; } });
  await flush();
  assert.equal(opens, 1);
  m.conv.update({ type: 'roster', team_id: OTHER });
  await flush();
  assert.equal(opens, 2, 'retried when the team changed (online)');
  m.conv.update({ type: 'roster', team_id: OTHER });
  await flush();
  assert.equal(opens, 2, 'once: a second failure waits for Try again');
  click(m, tryAgain(m));
  await flush();
  assert.equal(opens, 3);
  assert.equal(m.q('[data-conv-region="log"] .team-page__lede'), null);
});

test('(F8) no retry while the team is not online', async (t) => {
  let opens = 0;
  const m = mount(t, { teamState: 'connecting', open: () => { opens += 1; return failed; } });
  await flush();
  m.conv.update({ type: 'roster', team_id: OTHER });
  await flush();
  assert.equal(opens, 1);
});

test('one full live turn with the popover open: no duplicated text, the same aside through the stream-id to saved-id rename, the box takes focus at the end', async (t) => {
  const m = await openPop(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  const aside = pop(m);
  const text = () => pop(m).textContent;
  const ok = (step) => {
    assert.equal(pop(m), aside, step + ': the same aside');
    for (const word of ['Plan the read', 'Reading it.', 'It loads once.']) assert.ok(copies(m, word) <= 1, `${step}: "${word}" drawn ${copies(m, word)} times`);
  };
  const prompt = ask('u1', 'Check src/app.js', 'turn_1');
  const seg0 = said('a1', 'Reading it.', 'turn_1', { reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Plan the read' }] } });
  stream(m, 'reasoning', reasoning('Plan the read'));
  settle(m);
  ok('reasoning');
  assert.match(text(), /Plan the read/);
  stream(m, 'delta', { content: 'Reading it.' });
  settle(m);
  ok('delta');
  assert.match(text(), /Reading it\./);
  stream(m, 'tool_use', { call_id: 'call_t1', tool_name: 'read_file' });
  snap(m, { active_turn: running('turn_1', 'u1'), messages: [prompt, seg0, toolUse('t1', 'turn_1', 'src/app.js')] });
  settle(m);
  ok('tool_use and its snapshot (the rename to turn_1)');
  assert.equal(pop(m).dataset.turnId, 'turn_1', 'the popover follows the saved turn');
  stream(m, 'tool_result', { call_id: 'call_t1', tool_name: 'read_file', status: 'ok' });
  snap(m, { active_turn: running('turn_1', 'u1'), messages: [prompt, seg0, toolUse('t1', 'turn_1', 'src/app.js'), toolResult('r1', 'turn_1', 'call_t1')] });
  settle(m);
  ok('tool_result and its snapshot');
  stream(m, 'delta', { content: 'It loads once.' });
  settle(m);
  ok('the second delta');
  assert.match(text(), /It loads once\./, 'the unsaved words show after the first tool call');
  stream(m, 'complete');
  settle(m);
  ok('complete');
  snap(m, { messages: [prompt, seg0, toolUse('t1', 'turn_1', 'src/app.js'), toolResult('r1', 'turn_1', 'call_t1'), said('a2', 'It loads once.', 'turn_1', { timestamp: at(4) })] });
  settle(m);
  ok('the final snapshot');
  assert.match(text(), /It loads once\./);
  assert.equal(pop(m), aside, 'the popover stayed open on the same element to the end');
  // Self-close returns focus to the box.
  pop(m).querySelector('.team-turn-pop__scroll').focus();
  snap(m, { messages: [ask('u9', 'New start', 'turn_9'), said('a9', 'Fresh.', 'turn_9')] });
  assert.equal(pop(m), null);
  assert.equal(m.window.document.activeElement, field(m));
});

// ------------------------------------------------------------ row 175: the message box

const saved = (m) => m.sent('projectDraftSet');
const sendButton = (m) => m.q('[data-project-action="send"]');

test('(F6) the box text is written to this PC after a pause, and never as a send', async (t) => {
  const m = mount(t);
  await flush();
  type(m, 'half a');
  type(m, 'half a prompt');
  assert.equal(saved(m).length, 0, 'not on every key');
  m.advance(1000);
  assert.deepEqual(saved(m), [{ team_id: OTHER, session_id: S1, text: 'half a prompt' }], 'one write after the pause');
  assert.equal(m.sent('conversationSend').length, 0, 'nothing went to the host');
});

test('(F6) draft restored after reopen: a new run reads what main kept into the box', async (t) => {
  // The renderer's memory is gone in a new run (mount loads a fresh copy of the view); the answer is what main kept.
  const m = mount(t, { answers: { projectDraftGet: { ok: true, text: 'half a prompt' } } });
  await flush();
  assert.deepEqual(m.sent('projectDraftGet'), [{ team_id: OTHER, session_id: S1 }]);
  assert.equal(field(m).value, 'half a prompt');
  assert.equal(m.sent('conversationSend').length, 0);
});

test('(F6) text typed before the saved draft arrives stays; a pending write goes when the view closes', async (t) => {
  const m = mount(t, { answers: { projectDraftGet: { ok: true, text: 'older draft' } } });
  type(m, 'newer words');
  await flush();
  assert.equal(field(m).value, 'newer words');
  m.conv.dispose();
  assert.deepEqual(saved(m), [{ team_id: OTHER, session_id: S1, text: 'newer words' }], 'closing flushes the write that waited');
});

test('(F6) Send clears the saved draft at once, and so does a deleted conversation', async (t) => {
  const m = mount(t);
  await flush();
  type(m, 'Ship it');
  m.advance(1000);
  sendButton(m).click();
  await flush();
  assert.equal(m.sent('conversationMessagePost').length, 1, 'Send posts it to the team (row 223 C7)');
  assert.equal(field(m).value, '');
  assert.deepEqual(saved(m).map((p) => p.text), ['Ship it', ''], 'the empty text is written without waiting');
  type(m, 'More');
  m.event('session_changed', { state: 'deleted' });
  assert.equal(saved(m).at(-1).text, '', 'a deleted conversation keeps no draft');
});

// Audit X1: the draft stays and nothing goes later on its own, so the words promise no automatic send.
const BACK = 'Reconnecting. Your draft is here. Send it when the team is back.';
const OFFLINE_HINTS = [['offline', 'Offline. Your draft is here. Send it when the team reconnects.'], ['connecting', BACK], ['reconnecting', BACK]];

test('(F7) while the team is not online the box says when it sends, Send waits with its reason, and the text stays', async (t) => {
  for (const [state, hint] of OFFLINE_HINTS) {
    const m = mount(t, { teamState: state });
    await flush();
    type(m, 'Please check the loader');
    assert.ok(box(m).includes(hint), `${state}: ${box(m)}`);
    assert.equal(sendButton(m).disabled, true, state);
    assert.equal(sendButton(m).getAttribute('title'), hint, 'the reason is on the button');
    assert.equal(sendButton(m).getAttribute('aria-description'), hint);
    sendButton(m).click();
    field(m).dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    m.advance(60_000);
    await flush();
    assert.deepEqual([m.sent('conversationSend').length, m.sent('conversationMessagePost').length], [0, 0], state + ': nothing is sent');
    assert.equal(field(m).value, 'Please check the loader', 'the text stays');
    m.restore();
  }
});

// The team coming back online while the box is open: the helper mounts one state for good, so the same view is opened again over a state that changes.
function reopenOver(t, m, link) {
  m.conv.dispose();
  const { createConversation } = require('../renderer/team/renderer-team-project-conversation');
  const { clean } = require('../renderer/team/renderer-team-project-column');
  const sent = [];
  const store = { call: (method, payload) => { if (method === 'conversationSend' || method === 'conversationMessagePost') sent.push({ method, ...payload }); return Promise.resolve(method === 'conversationOpen' ? { ok: true, snapshot: snapshot() } : { ok: true }); },
    project: () => ({ id: 'project_aaaaaaaaaaaa', name: 'jenny-site', role: 'writer' }), conversationsOf: () => [] };
  const conv = createConversation({ root: m.root, teamId: OTHER, projectId: 'project_aaaaaaaaaaaa', sessionId: S1, store,
    ctx: () => ({ team: { team_id: OTHER, team_name: 'Dot lab', state: link.state, member_id: DOT, role: 'member' }, nameOf: (id) => clean(id, 64), errorText: () => 'error' }) });
  t.after(() => conv.dispose());
  return { conv, sent };
}

test('(F7, D3) coming back online sends nothing by itself: Send turns on, the text is still there, and the member presses it once', async (t) => {
  const m = mount(t, { teamState: 'offline' });
  const link = { state: 'offline' };
  const { conv, sent } = reopenOver(t, m, link);
  await flush();
  type(m, 'Waiting for the team');
  assert.equal(sendButton(m).disabled, true);
  link.state = 'online';
  conv.update({ type: 'roster', team_id: OTHER });
  await flush();
  assert.equal(sendButton(m).disabled, false, 'Send is back');
  assert.ok(!box(m).includes('Your draft is here'), 'the hint is gone');
  assert.equal(field(m).value, 'Waiting for the team');
  assert.equal(sent.length, 0, 'nothing fired on its own');
  sendButton(m).click();
  await flush();
  assert.deepEqual(sent.map((p) => [p.method, p.team_id, p.session_id, p.text]), [['conversationMessagePost', OTHER, S1, 'Waiting for the team']]);
});

// ------------------------------------------------------------ item 15: Allow all N

const EXACT_TOO_LARGE = { schema_version: 1, too_large: true, bytes: 99999, limit_bytes: 32768 };
const three = (over = {}) => [approval({ approval_id: 'appr_1', call_id: 'call_1', decision_revision: 'rev_1' }), approval({ approval_id: 'appr_2', call_id: 'call_2', decision_revision: 'rev_2' }),
  approval({ approval_id: 'appr_3', call_id: 'call_3', decision_revision: 'rev_3', ...over })];
const banner = (m) => m.q('[data-team-batch]');
const decided = (m) => m.sent('conversationDecide').map((p) => [p.approval_id, p.approved]);
// Row 221: the dock shows one card at a time; "Allow all N" waits until each of them has been the one shown.
const lookAtEach = (m) => { for (let i = 0; i < 2; i += 1) m.q('[data-approval-dock-nav="next"]').click(); };

test('(15) two or more approvals in one turn give a writer Allow all N and Deny all; each is decided once, in order, through the one decision call', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ pending_approvals: three() }) } });
  await flush();
  assert.match(banner(m).textContent, /3 tools waiting for approval/);
  assert.equal(banner(m).querySelector('[data-project-action="allow-all"]').textContent, 'Allow all 3');
  assert.equal(banner(m).querySelector('[data-project-action="deny-all"]').textContent, 'Deny all');
  const allowAll = () => banner(m).querySelector('[data-project-action="allow-all"]');
  assert.deepEqual([allowAll().disabled, allowAll().title, m.q('.tool-approval-count').textContent], [true, 'Look at each request first (2 left)', '1 of 3'], 'greyed with its reason until each card was shown');
  allowAll().click();
  assert.deepEqual(decided(m), [], 'nothing is allowed unseen');
  lookAtEach(m);
  assert.deepEqual([allowAll().disabled, allowAll().title, m.q('.tool-approval-count').textContent], [false, 'Allow all 3', '3 of 3']);
  allowAll().click();
  await flush();
  assert.deepEqual(m.sent('conversationDecide'), ['appr_1', 'appr_2', 'appr_3'].map((id, i) => ({ team_id: OTHER, session_id: S1, stream_id: 'stream_1', approval_id: id,
    decision_revision: 'rev_' + (i + 1), approved: true })), 'once each, in order, with no always');
  assert.equal(banner(m), null, 'nothing is left to decide');
});

test('(15) Deny all denies every approval of the turn; an approval whose Allow is withheld is denied but never allowed in a batch', async (t) => {
  const open = { ok: true, snapshot: snapshot({ pending_approvals: three({ tool_name: 'write_file', exact_approval: EXACT_TOO_LARGE }) }) };
  const m = mount(t, { open });
  await flush();
  assert.equal(m.q('[data-project-action="allow-all"]').textContent, 'Allow all 2', 'the card with no Allow is not counted');
  lookAtEach(m);
  m.q('[data-project-action="allow-all"]').click();
  await flush();
  assert.deepEqual(decided(m), [['appr_1', true], ['appr_2', true]], 'the third was not allowed');
  const n = mount(t, { open });
  await flush();
  n.q('[data-project-action="deny-all"]').click();
  await flush();
  assert.deepEqual(decided(n), [['appr_1', false], ['appr_2', false], ['appr_3', false]]);
});

test('(15) the first refusal stops the batch and says so; the rest stay as cards', async (t) => {
  let calls = 0;
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ pending_approvals: three() }) },
    answers: { conversationDecide: () => { calls += 1; return calls === 2 ? { ok: false, error: { reason: 'approval_not_viewing' } } : { ok: true, revision: 'r2' }; } } });
  await flush();
  lookAtEach(m);
  m.q('[data-project-action="allow-all"]').click();
  await flush();
  assert.deepEqual(decided(m), [['appr_1', true], ['appr_2', true]], 'no call after the refusal');
  assert.match(box(m), /Stopped at the first approval that was refused/);
  assert.ok(m.q('.tool-approve-btn[data-approval-id="appr_3"]'), 'the third card is still there to answer');
});

test('(15) no banner for a reader or for one approval; a writer sees it while another member drives, and it goes when others answered', async (t) => {
  const reader = mount(t, { role: 'reader', open: { ok: true, snapshot: snapshot({ pending_approvals: three() }) } });
  await flush();
  assert.equal(banner(reader), null, 'readers get no banner');
  reader.restore();
  const one = mount(t, { open: { ok: true, snapshot: snapshot({ pending_approvals: three().slice(0, 1) }) } });
  await flush();
  assert.equal(banner(one), null, 'one approval has its card');
  one.restore();
  const driven = mount(t, { open: { ok: true, snapshot: snapshot({ pending_approvals: three(), control: { member_id: LENA, expires_at: 2_000_000 } }) } });
  await flush();
  assert.match(banner(driven).textContent, /3 tools waiting/);
  driven.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_2', approver_member_id: MAYA, approved: true });
  driven.event('decision_changed', { stream_id: 'stream_1', approval_id: 'appr_3', approver_member_id: MAYA, approved: false });
  assert.equal(banner(driven), null, 'two answered by others: one card is left');
});

// C17 (the no-GPU line follows who can serve, not only an empty list) and C18 (the Files pane hears once when a turn that wrote ends).
const NODE_ON = { node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] };

test('C17: the no-GPU line shows when every listed GPU is offline or paused, and not while one is online and unpaused', async (t) => {
  const nobody = (m) => /Nobody is sharing a GPU with Dot lab/.test(box(m)) || /Nobody is sharing a GPU with Dot lab/.test(m.q('[data-conv-box="above"]').textContent);
  const cases = [[[{ ...NODE_ON, online: false }], true], [[{ ...NODE_ON, paused: true }], true], [[{ ...NODE_ON, online: false }, { ...NODE_ON, node_id: 'node_dot', paused: true }], true],
    [[{ ...NODE_ON, online: false }, { ...NODE_ON, node_id: 'node_dot' }], false], [[NODE_ON], false]];
  for (const [nodes, shown] of cases) {
    const m = mount(t, { gpus: { nodes } });
    await flush();
    assert.equal(nobody(m), shown, JSON.stringify(nodes));
    if (shown) assert.ok(m.q('[data-conv-box="above"] [data-team-tab-action="share-settings"]'), 'with its share button');
    m.restore();
  }
});

test('C18: a turn that wrote a file tells the Files pane once, when it ends; a turn that only read does not', async (t) => {
  const m = mount(t);
  await flush();
  const heard = [];
  m.window.document.addEventListener('team:files-changed', (e) => heard.push(e.detail));
  stream(m, 'started');
  stream(m, 'tool_result', { call_id: 'c0', tool_name: 'read_file', status: 'ok' });
  stream(m, 'complete');
  assert.equal(heard.length, 0, 'a read changes nothing');
  stream(m, 'started');
  stream(m, 'tool_result', { call_id: 'c1', tool_name: 'write_file', status: 'ok' });
  stream(m, 'tool_result', { call_id: 'c2', tool_name: 'edit_file', status: 'ok' });
  assert.equal(heard.length, 0, 'not during the turn');
  stream(m, 'complete');
  assert.deepEqual(heard, [{ teamId: OTHER, projectId: 'project_aaaaaaaaaaaa' }]);
});

test('T2: Send again while the team is offline or reconnecting, or the picked model is offline, says why in the box and sends nothing', async (t) => {
  const failed = () => ({ ok: true, snapshot: snapshot({ messages: [ask('u1', 'Write the essay', 'turn_f'), said('a1', '', 'turn_f', { status: 'runtime_error' })] }) });
  const again = async (state, over = {}) => {
    const m = mount(t, { teamState: state, open: failed(), ...over });
    await flush();
    click(m, m.q('[data-project-action="send-again"]'));
    return m;
  };
  assert.match(box(await again('offline')), /Cannot send again yet\. The team is offline\. Try again when it reconnects\./);
  assert.match(box(await again('reconnecting')), /Cannot send again yet\. Reconnecting\. Try again when the team is back\./);
  const gone = await again('online', { gpus: { nodes: [NODE_ON] }, open: { ok: true, snapshot: snapshot({ session: { session_id: S1, title: 'T', revision: 'r1', plan_mode: false, preferred_model: 'gone-model' },
    messages: [ask('u1', 'Write the essay', 'turn_f'), said('a1', '', 'turn_f', { status: 'runtime_error' })] }) } });
  assert.match(box(gone), /Cannot send again yet\. gone-model is offline\. Pick another model or use the team default\./);
  assert.equal(gone.sent('conversationSend').length, 0);
});

test('C1: drawn diagram node survives later log and live writes without re-hydrating', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({
    messages: [ask('u1', 'Draw it', 'turn_1'), said('a1', '```mermaid\ngraph TD\n  A --> B\n```', 'turn_1')],
  }) } });
  const hydrateCalls = [];
  const origRender = m.window.markdownUtils.renderInlineMermaidBlocks;
  m.window.markdownUtils.renderInlineMermaidBlocks = (el, opts) => {
    hydrateCalls.push({ el, opts });
    for (const blk of el.querySelectorAll('.markdown-mermaid-block[data-mermaid-source]:not([data-mermaid-rendered])')) {
      blk.setAttribute('data-mermaid-rendered', 'true');
      blk.querySelector('.markdown-mermaid-preview').innerHTML = '<svg data-fake="1"></svg>';
    }
  };
  t.after(() => { m.window.markdownUtils.renderInlineMermaidBlocks = origRender; });

  await flush();
  const firstDiagram = m.q('[data-conv-region="log"] .markdown-mermaid-block');
  assert.ok(firstDiagram, 'diagram rendered in log');
  assert.equal(firstDiagram.getAttribute('data-mermaid-rendered'), 'true');
  const firstSvg = firstDiagram.querySelector('svg[data-fake="1"]');
  assert.ok(firstSvg);
  const callsAfterFirst = hydrateCalls.length;
  assert.ok(callsAfterFirst >= 1);

  // Settling a second turn must preserve the first row's exact drawn node and not re-hydrate it
  snap(m, { messages: [
    ask('u1', 'Draw it', 'turn_1'),
    said('a1', '```mermaid\ngraph TD\n  A --> B\n```', 'turn_1'),
    ask('u2', 'Next question', 'turn_2'),
    said('a2', 'Plain reply', 'turn_2'),
  ] });
  await flush();
  assert.equal(m.q('[data-conv-region="log"] .markdown-mermaid-block'), firstDiagram, 'same diagram node object kept');
  assert.equal(m.q('[data-conv-region="log"] svg[data-fake="1"]'), firstSvg, 'same SVG node object kept');
  assert.equal(hydrateCalls.length, callsAfterFirst, 'hydrator not called again when new row has no diagrams');

  // A live write that updates the running turn's timer/tool state keeps a hydrated live diagram intact
  snap(m, {
    messages: [
      ask('u1', 'Draw it', 'turn_1'),
      said('a1', '```mermaid\ngraph TD\n  A --> B\n```', 'turn_1'),
      ask('u3', 'Draw another', 'turn_3'),
      said('a3', '```mermaid\ngraph LR\n  X --> Y\n```', 'turn_3'),
    ],
    active_turn: running('turn_3', 'u3'),
  });
  await flush();
  const liveDiagram = m.q('[data-conv-region="live"] .markdown-mermaid-block');
  assert.ok(liveDiagram, 'diagram hydrated in live region');
  const liveSvg = liveDiagram.querySelector('svg[data-fake="1"]');
  const callsBeforeLivePatch = hydrateCalls.length;
  // Tool progress + tick update live region's after-line without changing the diagram body
  stream(m, 'started');
  stream(m, 'tool_start', { call_id: 'c_live', tool_name: 'read_file' });
  m.advance(1000);
  m.frame();
  assert.equal(m.q('[data-conv-region="live"] .markdown-mermaid-block'), liveDiagram, 'live diagram node preserved across live patch');
  assert.equal(m.q('[data-conv-region="live"] svg[data-fake="1"]'), liveSvg, 'live SVG preserved across live patch');
  assert.equal(m.q('[data-conv-region="log"] .markdown-mermaid-block'), firstDiagram, 'settled log diagram still preserved');
  assert.equal(hydrateCalls.length, callsBeforeLivePatch, 'hydrator not re-run for unchanged live diagram');
});

// ------------------------------------------------------------ row 249 review wave 4: Details repaint keeps settled rows warm

const { countDetailRegistrations } = require('./helpers/team-turn-fixtures');
const callPair = (n) => [toolUse('t' + n, 'turn_1', 'src/f' + n + '.js'), toolResult('r' + n, 'turn_1', 'call_t' + n)];

test('wave 4: a saved message landing regenerates only its own row, over fresh equal host objects', async (t) => {
  const m = await openPop(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  const prompt = () => ask('u1', 'Check the files', 'turn_1');
  const messages = (n) => [prompt(), ...Array.from({ length: n }, (_x, i) => callPair(i + 1)).flat()];
  snap(m, { active_turn: running('turn_1', 'u1'), messages: messages(4) });
  settle(m);
  assert.equal(pop(m).querySelectorAll('.tool-call-row').length, 4, 'four settled rows are drawn');
  // Fresh objects for everything that was saved, plus one new call: only the new row is built again.
  const built = countDetailRegistrations(() => { snap(m, { active_turn: running('turn_1', 'u1'), messages: messages(5) }); settle(m); });
  assert.equal(pop(m).querySelectorAll('.tool-call-row').length, 5, 'the new row is drawn');
  assert.equal(built, 1, 'one row\'s markup was regenerated');
});

test('wave 4: a saved result landing for a running call regenerates that row and no other', async (t) => {
  const m = await openPop(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  const prompt = () => ask('u1', 'Check the files', 'turn_1');
  const settled = () => [1, 2, 3].flatMap(callPair);
  snap(m, { active_turn: running('turn_1', 'u1'), messages: [prompt(), ...settled(), toolUse('t4', 'turn_1', 'src/f4.js')] });
  settle(m);
  const built = countDetailRegistrations(() => {
    snap(m, { active_turn: running('turn_1', 'u1'), messages: [prompt(), ...settled(), toolUse('t4', 'turn_1', 'src/f4.js'), toolResult('r4', 'turn_1', 'call_t4')] });
    settle(m);
  });
  assert.equal(built, 1, 'only the call that got its result is built again');
});

// N7: the panel's one waiting line is the same node across repaints, or it is not a live region (a screen reader is not told again).
async function waitingLine(t, over) {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Pick', 'turn_q', MAYA)], active_turn: running('turn_q', 'u1'), ...over }) } });
  await flush();
  click(m, liveDetails(m));
  const line = () => pop(m).querySelector('.team-pop-waits');
  const first = line();
  assert.ok(first, 'the panel says something waits');
  for (const text of ['Thinking about it', 'Thinking about it more']) { stream(m, 'reasoning', reasoning(text)); settle(m); }
  assert.match(pop(m).textContent, /Thinking about it more/, 'the panel was drawn again');
  return { first, now: line() };
}

test('wave 4 (N7): the waiting line of a question is kept across repaints', async (t) => {
  const { first, now } = await waitingLine(t, { pending_questions: [QUESTION] });
  assert.equal(now, first, 'the same node: a screen reader is not told again');
});

test('wave 4 (N7): the waiting line of an approval is kept across repaints', async (t) => {
  const { first, now } = await waitingLine(t, { pending_approvals: [approval()] });
  assert.equal(now, first, 'the same node: a screen reader is not told again');
});

test('C2/C5: 12 tools start compact, persist expansion across writing->done with zero collapse, and fast-lane pure deltas preserve prefix units without full redraw', async (t) => {
  const prompt = ask('u1', 'Refresh project', 'turn_1');
  const twelve = Array.from({ length: 12 }, (_x, i) => callPair(i + 1)).flat();
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [prompt, ...twelve], active_turn: running('turn_1', 'u1') }) } });
  await flush();
  stream(m, 'started');
  stream(m, 'delta', { content: 'First paragraph.\n\nSecond' });
  m.frame();
  const row = () => m.q('[data-conv-region="live"] .team-msg[data-turn-id="turn_1"]');
  assert.equal(row().querySelector('.team-steps__head').getAttribute('aria-expanded'), 'false', '12 tools start collapsed (D2 A)');
  assert.equal(row().querySelectorAll('.team-step').length, 0);
  assert.ok(row().querySelector('.team-work-block--above').compareDocumentPosition(row().querySelector('.team-msg__text')) & m.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(row().querySelector('.team-msg__text').compareDocumentPosition(row().querySelector('.team-live-line--writing')) & m.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(row().querySelectorAll('.team-live-line').length, 1, 'single live status bar while writing');
  // Fast-lane pure text deltas update only tail unit without redrawing head/log/box and keep prefix DOM node identity.
  const firstUnit = row().querySelector('.team-msg__text > [data-stream-unit-index="0"]');
  assert.ok(firstUnit, 'incremental stream unit mounted');
  const before = { log: m.renders.log, head: m.renders.head, box: m.renders.box };
  stream(m, 'delta', { content: ' paragraph **grows**' });
  m.advance(32);
  m.frame();
  assert.deepEqual({ log: m.renders.log, head: m.renders.head, box: m.renders.box }, before, 'pure delta skips full draw');
  assert.equal(row().querySelector('.team-msg__text > [data-stream-unit-index="0"]'), firstUnit, 'settled prefix DOM node kept');
  assert.equal(row().querySelector('.team-msg__text strong').textContent, 'grows');
  // Expanding all 12 steps persists across live ticks and across writing -> done (zero collapse jump).
  click(m, row().querySelector('.team-steps__head'));
  assert.deepEqual([row().querySelector('.team-steps__head').getAttribute('aria-expanded'), row().querySelectorAll('.team-step').length], ['true', 12]);
  m.advance(1000);
  assert.equal(row().querySelector('.team-msg__text > [data-stream-unit-index="0"]'), firstUnit, '1s tick keeps stream unit node');
  assert.equal(row().querySelectorAll('.team-step').length, 12);
  stream(m, 'complete');
  m.frame();
  assert.deepEqual([row().querySelector('.team-steps__head').getAttribute('aria-expanded'), row().querySelectorAll('.team-step').length], ['true', 12], 'writing -> done preserves expansion with zero collapse jump');
  assert.equal(row().querySelector('.team-live-line'), null, 'Writing line clears quietly on settle');
  // stream_reset clears incremental state cleanly.
  stream(m, 'started');
  stream(m, 'delta', { content: 'Old text' });
  m.frame();
  stream(m, 'stream_reset', { discard_scope: 'all' });
  m.frame();
  assert.equal(m.q('[data-conv-region="live"] .team-msg__text').textContent, '', 'stream_reset clears streamed text');
});
