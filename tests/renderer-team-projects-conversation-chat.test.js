'use strict';

// new-test-file: row 171, a shared conversation drawn as a #team channel, end to end in jsdom; the sibling
// tests/renderer-team-projects-conversation.test.js is at the test-file line cap. Jenny's live line through a turn
// (and the polite announcer), a turn running at open, a failed turn's Send again, a stopped turn, the work panel
// (open from Details, step, page, close, Esc, the whitelist, the live tail, Stop), a question in the live row and the
// panel, Next up and files for Jenny (row 223), the #team composer, earlier pages, the jump pill, Copy, the title renamed in the head and
// the draft kept per conversation. The builders' own cases are in the channel, turn-pop and queue unit tests.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, S1, OTHER, DOT, MAYA, message, snapshot, openProjects, region, flush, listAnswer, project } = require('./helpers/team-project-renderer-host');
const { NAMES, mount, box, field, type } = require('./helpers/team-conversation-mount');

const T0 = Date.parse('2026-11-12T10:31:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
// The host's real message shape (server/session-snapshots.js MESSAGE_FIELDS), one turn by its saved turn_id.
const ask = (id, content, turn, by = DOT) => message(id, 'user', content, { author: { kind: 'member', member_id: by }, turn_id: turn, timestamp: at(0) });
// A saved answer carries no kind (services/backend/chat-stream-session-lifecycle.js); the helper's 'message' is a user row's.
const said = (id, content, turn, over = {}) => message(id, 'assistant', content, { kind: undefined, turn_id: turn, timestamp: at(1), ...over });
const toolUse = (id, turn, path) => message(id, 'assistant', 'read_file', { kind: 'tool_use', turn_id: turn, timestamp: at(2),
  tool_call: { call_id: 'call_' + id, tool_name: 'read_file', input_json: JSON.stringify({ path }), status: 'complete' } });
const toolResult = (id, turn, call) => message(id, 'tool', '', { kind: 'tool_result', turn_id: turn, timestamp: at(3),
  tool_result: { call_id: call, tool_name: 'read_file', output_text: 'export const load = once;', is_error: false, duration_ms: 40,
    metadata: { path: 'C:/secret/app.js', row_summary: 'Opened C:/secret/app.js' }, generated_artifacts: [{ artifact_id: 'art-1', artifact_kind: 'document', title: 'Report' }] } });
const running = (turn, user, over = {}) => ({ stream_id: 'stream_1', turn_id: turn, user_message_id: user, status: 'running', ...over });
// A GPU list read with one ready PC: Ask Jenny waits while the list is unread (audit 4a).
const READY = { nodes: [{ node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] }] };

const stream = (m, type, extra = {}) => m.event('chat_stream', { stream_id: 'stream_1', event: { type, ...extra } });
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const key = (m, el, name, extra = {}) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
const enter = (m, text) => { type(m, text); key(m, field(m), 'Enter'); };
const liveRow = (m) => m.q('[data-conv-region="live"] .team-msg');
const turnRow = (m, id) => m.q(`.team-msg[data-turn-id="${id}"]`);
const stateOf = (row) => (row.querySelector('.team-live-line') || { dataset: { state: 'done' } }).dataset.state;
const label = (row) => (row.querySelector('.team-live-line__label') || row.querySelector('.team-turn-state') || row.querySelector('.team-steps__head')).textContent;
const clock = (row) => (row.querySelector('.team-live-line__time') || { textContent: '' }).textContent;
const details = (m, id) => m.q(`.team-steps__more[data-turn-id="${id}"]`);
const pop = (m) => m.q('[id$="teamTurnPop"]');
const popButton = (m, kind) => m.q(`[id$="teamTurnPop"] [data-pop-action="${kind}"]`);
const rowIds = (m) => [...m.root.querySelectorAll('[data-conv-region="log"] .team-msg')].map((el) => el.dataset.messageId || el.dataset.turnId);
const AFFORDANCES = '[data-chat-path], .tool-path-chip, .chat-inline-path, .inv-artifact-card, .inv-artifact-figure, [data-artifact-id], [data-inv-artifact-action], [data-inv-error-action]';
// What the polite live region was told, one entry per write.
function listen(m) {
  const heard = [];
  const observer = new m.window.MutationObserver(() => {});
  observer.observe(m.q('[data-conv-region="announce"]'), { childList: true });
  return () => { for (const r of observer.takeRecords()) for (const node of r.addedNodes) heard.push(node.textContent); return heard; };
}
const QUESTION = { question_ref: 'q_ref_1', stream_id: 'stream_1', call_id: 'call_q', prompter_member_id: MAYA,
  questions: [{ id: 'colour', prompt: 'Which palette?', options: ['Warm', 'Cool'], allow_other: true }, { id: 'why', prompt: 'Anything to add?' }] };

// ------------------------------------------------------------------ (a) the live line through a turn

test('(a) the live line through a turn: Thinking… ticking, the tool and its file, Writing… in the live row, then the log row with its heading; each state said once', async (t) => {
  const m = mount(t, { role: 'admin', open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  await flush();
  const heard = listen(m);
  const chip = () => liveRow(m);
  stream(m, 'started');
  m.frame();
  assert.deepEqual([label(chip()), clock(chip()), stateOf(chip()), liveRow(m).querySelector('.team-steps__more').getAttribute('aria-expanded')], ['Thinking…', '0s', 'live', 'false']);
  assert.deepEqual([Boolean(liveRow(m).querySelector('.team-live-line [data-project-action="stop"]')), m.q('[data-conv-region="box"] [data-project-action="stop"]')], [true, null], 'Stop on the live line, not in the box: a project admin may stop (row 223 C4)');
  const [stop, logs] = [liveRow(m).querySelector('[data-project-action="stop"]'), m.renders.log];
  m.advance(2000);
  assert.equal(clock(chip()), '2s', 'drawn again each second');
  assert.deepEqual([liveRow(m).querySelector('[data-project-action="stop"]') === stop, m.renders.log], [true, logs], 'patched in place: Stop survives; the log is not rewritten');
  // Main reads the snapshot on tool_use: it names the saved turn and its call.
  stream(m, 'tool_use', { call_id: 'call_t1', tool_name: 'read_file' });
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ active_turn: running('turn_1', 'u1'), messages: [ask('u1', 'Check src/app.js', 'turn_1'), toolUse('t1', 'turn_1', 'src/app.js')] }) });
  m.frame();
  assert.deepEqual([liveRow(m).dataset.turnId, label(chip())], ['turn_1', 'read_file · src/app.js'], 'the saved turn replaces the stream\'s row');
  assert.equal(liveRow(m).querySelector('.team-steps__head').getAttribute('aria-expanded'), 'false', 'running turn starts compact (D2 A)');
  assert.equal(liveRow(m).querySelectorAll('.team-step').length, 0, 'no inline step rows until expanded');
  click(m, liveRow(m).querySelector('.team-steps__head'));
  assert.deepEqual([...liveRow(m).querySelectorAll('.team-step .tool-call-name, .team-step__path')].map((el) => el.textContent), ['Read', 'src/app.js'], 'clicking expands step lines');
  click(m, liveRow(m).querySelector('.team-steps__head'));
  assert.equal(m.q('[data-conv-region="log"] .team-msg[data-turn-id]'), null, 'the running turn is drawn in the live region only');
  stream(m, 'tool_result', { call_id: 'call_t1', tool_name: 'read_file', status: 'ok' });
  stream(m, 'delta', { content: 'It loads **once**.' });
  m.frame();
  assert.equal(label(chip()), 'Writing…');
  assert.equal(liveRow(m).querySelector('.team-msg__text strong').textContent, 'once', 'the stream\'s words through the markdown path');
  m.advance(2000);
  stream(m, 'complete');
  m.frame();
  assert.deepEqual([stateOf(chip()), label(chip()), clock(chip())], ['done', 'Read a file', ''], 'a settled turn with steps: her heading replaces "Worked for 4s · 1 tool", and no live line');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask('u1', 'Check src/app.js', 'turn_1'), toolUse('t1', 'turn_1', 'src/app.js'),
    toolResult('r1', 'turn_1', 'call_t1'), said('a1', 'It loads **once**.', 'turn_1')] }) });
  assert.equal(liveRow(m), null, 'the post-end snapshot holds it');
  const row = m.q('[data-conv-region="log"] .team-msg[data-turn-id="turn_1"]');
  assert.deepEqual([stateOf(row), label(row), row.querySelector('.team-steps__head').getAttribute('aria-expanded'), row.querySelector('.team-steps__more').textContent.trim()], ['done', 'Read a file', 'false', 'Details']);
  assert.match(row.querySelector('.team-msg__text').textContent, /It loads once\./);
  assert.equal(m.q('.tool-call-row, .team-tool-line, .reasoning-row-block'), null, 'no tool line or reasoning row while the heading is folded');
  assert.deepEqual(heard(), ['Jenny is working', 'Worked for 4s · 1 tool'], 'each state once, not the clock');
});

test('(a) the saved turn naming the running stream does not announce "Jenny is working" a second time', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  await flush();
  const heard = listen(m);
  stream(m, 'started');
  m.frame();
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ active_turn: running('turn_1', 'u1'), messages: [ask('u1', 'Check', 'turn_1')] }) });
  stream(m, 'complete');
  m.frame();
  assert.equal(heard().filter((w) => w === 'Jenny is working').length, 1);
});

// ------------------------------------------------------------------ (b) running at open, failed, stopped

test('(b) a turn running at open; a failed turn\'s live line and Send again for its prompter only; a stopped turn', async (t) => {
  const r = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Go on', 'turn_r', MAYA)], active_turn: running('turn_r', 'u1'),
    live_projection: { stream_id: 'stream_1', assistant_text: 'So far' } }) } });
  await flush();
  assert.equal(liveRow(r).dataset.turnId, 'turn_r');
  assert.match(liveRow(r).querySelector('.team-msg__text').textContent, /So far/, 'the host\'s assistant_text');
  assert.deepEqual([label(turnRow(r, 'turn_r')), clock(turnRow(r, 'turn_r'))], ['Writing…', '0s']);
  assert.deepEqual(rowIds(r), ['u1']);
  r.restore();
  const turns = [ask('u1', 'Write the essay', 'turn_f'), said('a1', '', 'turn_f', { status: 'runtime_error' }), ask('u2', 'Count slowly', 'turn_s'), said('a2', '', 'turn_s', { status: 'cancelled' }),
    ask('u3', 'Try mine', 'turn_g', MAYA), said('a3', '', 'turn_g', { status: 'runtime_error' })];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: turns }) } });
  await flush();
  assert.deepEqual(['turn_f', 'turn_s'].map((id) => [stateOf(turnRow(m, id)), label(turnRow(m, id))]), [['failed', 'Jenny could not finish this answer'], ['stopped', 'Stopped before Jenny answered']]);
  const again = [...m.root.querySelectorAll('[data-project-action="send-again"]')];
  assert.deepEqual(again.map((el) => el.dataset.turnId), ['turn_f'], 'only on the failed turn this member prompted');
  assert.equal(again[0].textContent.trim(), 'Send again');
  click(m, again[0]);
  await flush();
  assert.deepEqual(m.sent('conversationSend'), [{ team_id: OTHER, session_id: S1, prompt: 'Write the essay' }]);
  const reader = mount(t, { role: 'reader', open: { ok: true, snapshot: snapshot({ messages: turns }) } });
  await flush();
  assert.equal(reader.q('[data-project-action="send-again"]'), null, 'a reader may not send');
});

// ------------------------------------------------------------------ (c) the popover

test('(c) the work panel: from Details and Show work, Hide details, the turn through the whitelist, prev/next, prev pages, Close and Esc return to Details, gone with its turn', async (t) => {
  const older = snapshot({ messages: [ask('u0', 'Hello', 'turn_0'), said('a0', 'Hi.', 'turn_0')], has_more: false });
  const first = [ask('u1', 'Check src/app.js', 'turn_1'), said('a1', 'Reading it.', 'turn_1', { reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Look at the loader first' }] } }),
    toolUse('t1', 'turn_1', 'src/app.js'), toolResult('r1', 'turn_1', 'call_t1'), said('a2', 'It loads once.', 'turn_1', { model_used: 'qwen3:30b' }),
    ask('u2', 'Thanks', 'turn_2', MAYA), said('a3', 'You are welcome.', 'turn_2')];
  const m = mount(t, { open: (p) => (p.before_message_id ? { ok: true, snapshot: older } : { ok: true, snapshot: snapshot({ messages: first, has_more: true, next_before_message_id: 'u1' }) }) });
  await flush();
  click(m, details(m, 'turn_1'));
  assert.equal(pop(m).dataset.turnId, 'turn_1');
  assert.deepEqual([details(m, 'turn_1').getAttribute('aria-expanded'), details(m, 'turn_1').textContent, pop(m).closest('.team-conv').hasAttribute('data-work')], ['true', 'Hide details', true]);
  assert.equal(m.window.document.activeElement, m.q('.team-turn-pop__scroll'), 'focus goes to the popover');
  assert.match(m.q('[id$="teamTurnPop"] .team-turn-pop__title span').textContent, /^Dot’s turn · .+ · Done · 1 tool · qwen3:30b$/);
  const body = m.q('.team-turn-pop__scroll');
  assert.match(body.querySelector('article.chat-entry.user').textContent, /Check src\/app\.js/, 'the prompt');
  assert.match(body.querySelector('.reasoning-row-header').textContent, /Look at the loader first/, 'the reasoning');
  for (const toggle of body.querySelectorAll('[data-tool-row-toggle]')) click(m, toggle);
  assert.ok(m.q('.team-turn-pop__scroll .tool-call-row'), 'a tool row');
  assert.match(m.q('.team-turn-pop__scroll').textContent, /It loads once\./);
  assert.equal(m.q('[id$="teamTurnPop"]').querySelector(AFFORDANCES), null, 'metadata and artifacts draw no path chip or card');
  assert.equal([...pop(m).querySelectorAll('*')].some((el) => [...el.attributes].some((a) => a.name.startsWith('data-inv-'))), false);
  assert.doesNotMatch(pop(m).textContent, /C:\/secret/, 'the metadata never reaches the popover');
  click(m, m.q('.team-msg[data-turn-id="turn_2"] .team-acts [data-project-action="turn-open"]'));
  assert.equal(pop(m).dataset.turnId, 'turn_2', 'Show work in the toolbar');
  assert.equal(details(m, 'turn_1').getAttribute('aria-expanded'), 'false');
  assert.equal(popButton(m, 'next').disabled, true, 'the latest turn has no later one');
  click(m, popButton(m, 'prev'));
  assert.equal(pop(m).dataset.turnId, 'turn_1');
  click(m, popButton(m, 'next'));
  assert.equal(pop(m).dataset.turnId, 'turn_2');
  click(m, popButton(m, 'prev'));
  click(m, popButton(m, 'prev'));
  await flush();
  assert.deepEqual(m.sent('conversationOpen').pop(), { team_id: OTHER, session_id: S1, before_message_id: 'u1' }, 'earlier at the edge reads the page before');
  assert.equal(pop(m).dataset.turnId, 'turn_0');
  click(m, popButton(m, 'close'));
  assert.deepEqual([pop(m), m.q('.team-conv[data-work]')], [null, null], 'the panel column goes with it');
  assert.equal(m.window.document.activeElement, details(m, 'turn_0'), 'Close returns to Details');
  click(m, details(m, 'turn_0'));
  details(m, 'turn_0').focus();
  key(m, details(m, 'turn_0'), 'Escape');
  assert.deepEqual([pop(m), m.window.document.activeElement === details(m, 'turn_0')], [null, true], 'Esc from the channel');
  click(m, details(m, 'turn_1'));
  key(m, m.q('.team-turn-pop__scroll'), 'Escape');
  assert.deepEqual([pop(m), m.window.document.activeElement === details(m, 'turn_1')], [null, true], 'Esc inside the popover');
  click(m, details(m, 'turn_0'));
  click(m, details(m, 'turn_0'));
  assert.equal(pop(m), null, 'Details again closes it');
  click(m, details(m, 'turn_0'));
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask('u9', 'New start', 'turn_9'), said('a9', 'Fresh.', 'turn_9')] }) });
  assert.equal(pop(m), null, 'its turn left the held history: it closes');
});

test('(c) the popover on the running turn: the live tail, the running time, and Stop cancels the stream', async (t) => {
  const m = mount(t, { role: 'admin' });
  await flush();
  stream(m, 'started');
  m.frame();
  click(m, liveRow(m).querySelector('.team-steps__more'));
  assert.ok(pop(m));
  m.advance(3000);
  assert.match(m.q('[id$="teamTurnPop"] .team-turn-pop__title span').textContent, /3s/, 'the panel ticks with the live line');
  stream(m, 'delta', { content: 'Drafting the plan' });
  m.frame();
  assert.match(m.q('[id$="teamTurnPop"] [data-streaming-row="true"]').textContent, /Drafting the plan/, 'the live tail');
  click(m, popButton(m, 'stop'));
  await flush();
  assert.deepEqual(m.sent('conversationCancel'), [{ team_id: OTHER, session_id: S1, stream_id: 'stream_1' }]);
});

// ------------------------------------------------------------------ (d) a question

test('(d) a question in the live row, in its form; the popover points to it (row 249 D4: one card); answering locks it; a submit is prevented', async (t) => {
  let release;
  const m = mount(t, { answers: { conversationAnswer: () => new Promise((resolve) => { release = resolve; }) },
    open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Pick a palette', 'turn_q', MAYA)], active_turn: running('turn_q', 'u1'), pending_questions: [QUESTION] }) } });
  await flush();
  assert.ok(liveRow(m).querySelector('form.team-conv__qform .team-conv__question'), 'under the live line, in its form');
  assert.deepEqual([label(turnRow(m, 'turn_q')), clock(turnRow(m, 'turn_q'))], ['Waiting for an answer', ''], 'no clock while a person is asked');
  assert.equal(m.q('[data-conv-region="announce"]').textContent, 'Waiting for an answer');
  click(m, details(m, 'turn_q'));
  const copies = () => [...m.root.querySelectorAll('.team-conv__question')];
  assert.equal(m.q('[id$="teamTurnPop"] .team-conv__question'), null, 'no second card in the popover');
  assert.match(m.q('[id$="teamTurnPop"] .team-turn-pop__extra .team-pop-waits[role="status"]').textContent,
    /^Waiting for an answer to Jenny’s questions\. Answer them in the conversation\.$/, 'the popover says where the card is');
  assert.equal(m.root.querySelectorAll('form.team-conv__qform').length, 1);
  const radios = (wrap) => wrap.querySelectorAll('[data-user-question-option]');
  const [inRow] = copies();
  radios(inRow)[1].checked = true;
  radios(inRow)[1].dispatchEvent(new m.window.Event('change', { bubbles: true }));
  const submitted = new m.window.Event('submit', { bubbles: true, cancelable: true });
  inRow.closest('form').dispatchEvent(submitted);
  assert.equal(submitted.defaultPrevented, true);
  const free = inRow.querySelector('[data-user-question-free-text]');
  free.value = 'Calm';
  free.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  click(m, inRow.querySelector('.user-questions-submit-btn'));
  assert.equal(copies().every((w) => [...w.querySelectorAll('button, input, textarea')].every((el) => el.disabled)), true, 'locked while it is sent');
  release({ ok: true });
  await flush();
  assert.deepEqual(m.sent('conversationAnswer'), [{ team_id: OTHER, session_id: S1, stream_id: 'stream_1', question_ref: 'q_ref_1',
    answers: [{ question_id: 'colour', answer: 'Cool' }, { question_id: 'why', answer: 'Calm' }] }]);
  assert.deepEqual(copies(), [], 'answered: the card goes');
  assert.equal(m.q('[id$="teamTurnPop"] .team-pop-waits'), null, 'and the popover\'s line');
  assert.notEqual(label(turnRow(m, 'turn_q')), 'Waiting for an answer');
});

test('a question Jenny asks: the card with whose turn asked; a writer answers it in the host\'s shape; a refusal keeps what was picked', async (t) => {
  let refuse = true;
  const m = mount(t, { answers: { conversationAnswer: () => (refuse ? { ok: false, error: { reason: 'approval_not_viewing' } } : { ok: true }) },
    open: { ok: true, snapshot: snapshot({ active_turn: { stream_id: 'stream_1', status: 'running' }, pending_questions: [QUESTION] }) } });
  await flush();
  const wrap = () => m.q('.team-conv__question');
  assert.deepEqual([wrap().dataset.questionRef, wrap().dataset.streamId], ['q_ref_1', 'stream_1']);
  assert.match(wrap().querySelector('.team-conv__who').textContent, /^Maya’s turn asked\. Anyone who can write in this project and is viewing this conversation can answer\.$/);
  const submit = () => wrap().querySelector('.user-questions-submit-btn');
  assert.equal(submit().disabled, true, 'nothing answered yet');
  const other = wrap().querySelector('[data-user-question-other-input]');
  other.value = 'Sepia';
  other.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  assert.equal(wrap().querySelector('[data-user-question-other-toggle]').checked, true, 'typing an answer of one\'s own picks it');
  const free = wrap().querySelector('[data-user-question-free-text]');
  free.value = 'Keep it calm';
  free.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  click(m, submit());
  await flush();
  const sent = { team_id: OTHER, session_id: S1, stream_id: 'stream_1', question_ref: 'q_ref_1', answers: [{ question_id: 'colour', answer: '', other: 'Sepia' }, { question_id: 'why', answer: 'Keep it calm' }] };
  assert.deepEqual(m.sent('conversationAnswer'), [sent]);
  assert.match(wrap().querySelector('[data-question-note]').textContent, /Only someone who can write in this project and is viewing this conversation can answer\./);
  assert.deepEqual([wrap().querySelector('[data-user-question-other-input]').value, wrap().querySelector('[data-user-question-free-text]').value, submit().disabled], ['Sepia', 'Keep it calm', false],
    'refused: the card is not redrawn');
  refuse = false;
  // Row 249 D4 (row 243 parity): plain Enter in a typed-answer box is a new line; Ctrl+Enter submits.
  key(m, wrap().querySelector('[data-user-question-free-text]'), 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationAnswer'), [sent], 'plain Enter in a textarea does not submit');
  key(m, wrap().querySelector('[data-user-question-free-text]'), 'Enter', { ctrlKey: true });
  await flush();
  assert.deepEqual(m.sent('conversationAnswer'), [sent, sent], 'Ctrl+Enter in the card submits');
  assert.equal(wrap(), null, 'answered: the card goes before the snapshot says so');
  assert.equal(m.window.document.activeElement, field(m));
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ pending_questions: [QUESTION] }) });
  assert.equal(wrap(), null, 'a snapshot read before the answer landed does not bring it back');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot() });
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ pending_questions: [QUESTION] }) });
  assert.ok(wrap(), 'the same question asked again later is shown');
});

test('(d) Skip declines; the asker reads "Your turn asked"; a reader\'s card is locked and the popover only points to it', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ pending_questions: [{ ...QUESTION, prompter_member_id: DOT }] }) } });
  await flush();
  assert.match(m.q('.team-conv__who').textContent, /^Your turn asked\./);
  click(m, m.q('.user-questions-decline-btn'));
  await flush();
  assert.deepEqual(m.sent('conversationDecline'), [{ team_id: OTHER, session_id: S1, stream_id: 'stream_1', question_ref: 'q_ref_1' }]);
  assert.equal(m.q('.team-conv__question'), null);
  const r = mount(t, { role: 'reader', open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Pick', 'turn_q', MAYA)], active_turn: running('turn_q', 'u1'), pending_questions: [QUESTION] }) } });
  await flush();
  click(r, details(r, 'turn_q'));
  assert.equal(r.root.querySelectorAll('.team-conv__question').length, 1, 'row 249 D4: one card, in the row');
  assert.ok(r.q('[id$="teamTurnPop"] .team-pop-waits'));
  assert.match(r.q('.team-conv__who').textContent, /Only members who can write in this project can answer\.$/);
  const controls = [...r.root.querySelectorAll('.team-conv__question button, .team-conv__question input, .team-conv__question textarea')];
  assert.ok(controls.length >= 5, 'one card\'s controls');
  assert.equal(controls.every((el) => el.disabled), true);
  click(r, r.q('.user-questions-decline-btn'));
  await flush();
  assert.deepEqual(r.sent('conversationDecline'), []);
});

// ------------------------------------------------------------------ (e) the queue

test('(e) while Jenny answers, asking joins Next up: the hint and Ask Jenny\'s title say so; queued clears the box; a full Next up says why and keeps the text', async (t) => {
  let full = false;
  const m = mount(t, { gpus: READY, answers: { conversationSend: () => (full ? { ok: false, error: { reason: 'team_queue_full' } } : { ok: true, queued: true, queue_id: 'q_' + '4'.repeat(26), position: 1 }) } });
  await flush();
  stream(m, 'started');
  m.frame();
  assert.match(m.q('.team-composer__foot-rule').textContent, /Asking Jenny now joins Next up/);
  type(m, 'First');
  assert.equal(m.q('[data-project-action="ask"]').title, 'Ask Jenny (Ctrl+Enter). Her turn is running, so this joins Next up.', 'a draft typed: the title says where it goes');
  const askNow = (text) => { type(m, text); field(m).dispatchEvent(new m.window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })); };
  askNow('First');
  await flush();
  assert.deepEqual(m.sent('conversationSend'), [{ team_id: OTHER, session_id: S1, prompt: 'First' }]);
  assert.equal(field(m).value, '', 'queued: the box clears');
  full = true;
  askNow('Second');
  await flush();
  assert.equal(field(m).value, 'Second', 'refused: the text stays');
  assert.match(box(m), /Next up is full \(8\)\. Try again when Jenny finishes one\./);
  assert.equal(m.q('[data-conv-region="queued"], .team-queued'), null, 'nothing waits in this view (row 223 C8)');
});

test('(e) files for Jenny: the paperclip opens #team\'s file dialog; while staged, Send waits and says why; the next ask carries them as attachment_ids', async (t) => {
  const m = mount(t, { gpus: READY, answers: { chatAttachPick: { ok: true, files: [{ name: 'shot.png', type: 'image/png', size: 3, bytes: [1, 2, 3] }] }, conversationAttach: { ok: true, attachment: { id: 'att_one' } } } });
  await flush();
  click(m, m.q('[data-project-action="attach"]'));
  await flush();
  await flush();
  assert.deepEqual(m.sent('chatAttachPick'), [{ team_id: OTHER, room: 8 }]);
  assert.deepEqual(m.sent('conversationAttach').map((p) => [p.team_id, p.session_id, p.name, p.type, p.bytes.length]), [[OTHER, S1, 'shot.png', 'image/png', 3]]);
  assert.equal(m.q('[data-conv-box="staged"] .attachment-chip-name').textContent, 'shot.png');
  const send = m.q('[data-project-action="send"]');
  assert.deepEqual([send.disabled, send.title], [true, 'Files go to Jenny. Use Ask Jenny (Ctrl+Enter).']);
  assert.match(box(m), /Files go to Jenny · Ctrl\+Enter asks Jenny/);
  enter(m, 'What is in this screenshot?');
  await flush();
  assert.equal(m.sent('conversationMessagePost').length, 0, 'Enter does not post while files wait');
  click(m, m.q('[data-project-action="ask"]'));
  await flush();
  assert.deepEqual(m.sent('conversationSend'), [{ team_id: OTHER, session_id: S1, prompt: 'What is in this screenshot?', attachment_ids: ['att_one'] }]);
  assert.equal(m.q('[data-conv-box="staged"] .attachment-chip'), null, 'sent: the chips go');
});

test('(e) the loop counter is not shown; another member\'s running turn has no Stop for Dot; a message to the team goes at once while she answers', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Go', 'turn_1', MAYA)], active_turn: running('turn_1', 'u1') }) } });
  await flush();
  stream(m, 'started');
  stream(m, 'thinking_status', { text: 'Starting iteration 1/300...' });
  m.frame();
  assert.equal(label(liveRow(m)), 'Thinking…');
  assert.equal(liveRow(m).querySelector('[data-project-action="stop"]'), null, 'Maya asked: no Stop for Dot');
  enter(m, 'Also, what is 2+2?');
  await flush();
  assert.deepEqual(m.sent('conversationMessagePost').map((p) => p.text), ['Also, what is 2+2?']);
  assert.deepEqual([m.sent('conversationSend'), field(m).value], [[], '']);
});

// ------------------------------------------------------------------ (f) the composer, pages, title, Copy

test('(f) the #team composer: the placeholder names the conversation; the code button fences the selection; the Tools chip and the model pill replace "Jenny answers with"', async (t) => {
  const node = { node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] };
  const m = mount(t, { teamRole: 'owner', gpus: { nodes: [node] } });
  await flush();
  const f = field(m);
  assert.deepEqual([f.className, f.placeholder, f.getAttribute('aria-label'), Boolean(f.closest('.team-composer'))],
    ['team-composer__input', 'Message “Palette loader cleanup”', 'Message “Palette loader cleanup”', true]);
  type(m, 'see load() here');
  f.setSelectionRange(4, 10);
  click(m, m.q('[data-conv-box="left"] [data-project-action="code"]'));
  assert.equal(f.value, 'see \n```\nload()\n``` here');
  const hint = () => m.q('.team-composer__meta-foot .team-composer__foot-rule');
  assert.equal(hint().textContent, 'Enter sends · Ctrl+Enter asks Jenny');
  const [tools, pill] = [m.q('[data-conv-box="left"] .inv-chip.composer-tools-chip'), m.q('[data-conv-box="bar"] .inv-chip.composer-model-pill')];
  assert.deepEqual([tools.textContent.trim(), pill.textContent.trim()], ['Toolsoff on this host', 'qwen3'], 'the shipped chip and pill; the one model the GPUs offer is the default');
  assert.equal(m.q('.chat-sprite-layer, .composer-send'), null, 'no sprite and no row 169 composer');
  const w = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'How many?', 'turn_1'), said('a1', 'Seven.', 'turn_1', { model_used: 'qwen3:30b' })] }) } });
  await flush();
  assert.equal(w.q('[data-conv-box="left"] .team-conv__model, [data-conv-box="left"] [data-team-tab-action="share-settings"]'), null, 'no model fact and no Settings link');
});

test('earlier messages: one older page per click with the host\'s cursor, put before what is held; a refusal says so; a later snapshot keeps them', async (t) => {
  const older = snapshot({ messages: [message('m-2', 'user', 'First of all'), message('m-1', 'assistant', 'The very start')], has_more: false });
  let answer = { ok: false, error: { reason: 'message_cursor_unknown' } };
  const m = mount(t, { open: (payload) => (payload.before_message_id ? answer : { ok: true, snapshot: snapshot({ has_more: true, next_before_message_id: 'm1' }) }) });
  await flush();
  const scroller = m.q('.team-conv__scroll');
  // 300 px a row: 1000 px with the two it opens with, 1600 px with the older page above them.
  Object.defineProperty(scroller, 'scrollHeight', { get: () => 400 + 300 * m.root.querySelectorAll('.team-msg').length, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 200, configurable: true });
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new m.window.Event('scroll'));
  const button = () => m.q('[data-project-action="earlier"]');
  button().focus();
  click(m, button());
  assert.deepEqual([button().disabled, button().textContent], [true, 'Loading earlier messages…']);
  await flush();
  assert.deepEqual(m.sent('conversationOpen'), [{ team_id: OTHER, session_id: S1 }, { team_id: OTHER, session_id: S1, before_message_id: 'm1' }]);
  assert.ok(button() && !button().disabled, 'refused: the button is back');
  assert.ok(m.q('[data-conv-region="log"] .team-note-line'), 'with the reason');
  answer = { ok: true, snapshot: older };
  click(m, button());
  await flush();
  assert.deepEqual(rowIds(m), ['m-2', 'after:m-2', 'm1', 'after:m1']);
  assert.equal(button(), null, 'nothing before these');
  assert.equal(m.q('[data-conv-region="log"] .team-note-line'), null);
  assert.equal(scroller.scrollTop, 600, 'what the person was reading stays where it was: the page grew above it');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ has_more: true, next_before_message_id: 'm1',
    messages: [message('m2', 'assistant', 'It reads it once in **load**.'), message('m3', 'user', 'Thanks', { author: { kind: 'member', member_id: DOT } })] }) });
  assert.deepEqual(rowIds(m), ['m-2', 'after:m-2', 'm1', 'after:m1', 'm3'], 'a newer page joins what is held');
  assert.equal(button(), null, 'and the older pages read stay read');
  assert.equal(m.conv.resources().cached, 5);
});

test('the title: the pen opens a rename modal; Enter saves through conversationRename, Escape and an unchanged name do not; a refusal stays', async (t) => {
  let answer = { ok: false, error: { reason: 'revision_conflict' } };
  const m = mount(t, { answers: { conversationRename: () => answer } });
  await flush();
  const doc = m.window.document;
  const pen = () => m.q('[data-project-action="rename"]');
  const dialog = () => doc.querySelector('[data-step-modal] [role="dialog"]');
  const input = () => doc.querySelector('[data-step-modal] [id$="teamConversationTitle"]');
  assert.deepEqual([pen().disabled, pen().getAttribute('title'), pen().getAttribute('aria-label')], [false, 'Rename this conversation', 'Rename this conversation']);
  click(m, pen());
  assert.ok(dialog(), 'opens in a centered modal');
  assert.equal(input().value, 'Palette loader cleanup');
  assert.equal(doc.activeElement, input());
  assert.equal(m.q('.team-head__name').textContent, 'Palette loader cleanup', 'the header title stays in place behind the modal');
  key(m, input(), 'Escape');
  assert.deepEqual([input(), m.q('.team-head__name').textContent, doc.activeElement === pen()], [null, 'Palette loader cleanup', true]);
  click(m, pen());
  key(m, input(), 'Enter');
  assert.deepEqual([input(), m.sent('conversationRename')], [null, []], 'unchanged: no call');
  click(m, pen());
  input().value = '  Loader, read once  ';
  input().dispatchEvent(new m.window.Event('input', { bubbles: true }));
  m.conv.push({ kind: 'viewers', session_id: S1, viewers: [DOT, MAYA] });
  assert.deepEqual([input().value, doc.activeElement === input()], ['  Loader, read once  ', true], 'a redraw of the head keeps what is typed and the focus');
  key(m, input(), 'Enter');
  await flush();
  assert.deepEqual(m.sent('conversationRename'), [{ team_id: OTHER, session_id: S1, title: 'Loader, read once' }]);
  assert.equal(input().value, '  Loader, read once  ', 'refused: the field stays');
  assert.equal(dialog().querySelector('[role="alert"], [role="status"]').textContent.length > 0, true, 'with the reason inside the modal');
  answer = { ok: true };
  key(m, input(), 'Enter');
  await flush();
  assert.deepEqual([input(), m.q('.team-head__name').textContent, m.q('.team-head__name').getAttribute('title')], [null, 'Loader, read once', 'Loader, read once']);
  assert.equal(doc.activeElement, pen());
  click(m, pen());
  const left = input();
  left.value = 'Not saved on blur';
  left.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  field(m).focus();
  left.dispatchEvent(new m.window.FocusEvent('focusout', { bubbles: true }));
  m.advance(0);
  await flush();
  assert.equal(m.sent('conversationRename').length, 2, 'focusout does not auto-save a modal');
  key(m, left, 'Escape');
});

test('after a rename the composer placeholder names the new title', async (t) => {
  const m = mount(t);
  await flush();
  click(m, m.q('[data-project-action="rename"]'));
  const input = m.window.document.querySelector('[data-step-modal] [id$="teamConversationTitle"]');
  input.value = 'Loader, read once';
  input.dispatchEvent(new m.window.Event('input', { bubbles: true }));
  key(m, input, 'Enter');
  await flush();
  assert.equal(field(m).placeholder, 'Message “Loader, read once”');
});

test('Copy puts the saved message on the clipboard and says so on the button for a moment; the jump pill appears when scrolled up', async (t) => {
  const wrote = [];
  const m = mount(t, { clipboard: { writeText: async (text) => { wrote.push(text); } } });
  await flush();
  const copy = () => m.q('.team-msg[data-turn-id="after:m1"] .team-acts [data-project-action="copy"]');
  assert.deepEqual([copy().dataset.messageId, copy().getAttribute('aria-label'), copy().getAttribute('title')], ['m2', 'Copy message', 'Copy message']);
  click(m, copy());
  await flush();
  assert.deepEqual(wrote, ['It reads it once in **load**.'], 'the text as it was written, not its markup');
  assert.equal(copy().getAttribute('aria-label'), 'Copied');
  m.advance(1500);
  assert.equal(copy().getAttribute('aria-label'), 'Copy message');
  const scroller = m.q('.team-conv__scroll');
  const pill = m.q('.chat-jump-latest');
  Object.defineProperty(scroller, 'scrollHeight', { get: () => 1000, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => 200, configurable: true });
  assert.deepEqual([pill.dataset.visible, pill.hasAttribute('inert'), pill.getAttribute('title')], ['false', true, 'Jump to the latest message']);
  scroller.scrollTop = 100;
  scroller.dispatchEvent(new m.window.Event('scroll'));
  assert.deepEqual([pill.dataset.visible, pill.hasAttribute('inert')], ['true', false]);
  click(m, pill);
  assert.deepEqual([scroller.scrollTop, pill.dataset.visible, m.window.document.activeElement === field(m)], [1000, 'false', true]);
});

test('host shapes: saved reasoning in entries reaches the popover; the pool alias names no model; a failed turn keeps what it thought', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [
    ask('u1', 'Why is the sky blue?', 'turn_1'), said('a1', 'Rayleigh scattering.', 'turn_1', { model_used: 'team-pool', reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Short answer.' }] } }),
    ask('u2', 'An essay, please.', 'turn_2'), said('a2', '', 'turn_2', { status: 'runtime_error', model_used: 'team-pool', reasoning: { source: 'provider', entries: [{ id: 'r2', text: 'Planning the essay.' }] } })] }) } });
  await flush();
  assert.equal(m.q('.reasoning-row-block'), null, 'no reasoning in the channel');
  click(m, details(m, 'turn_1'));
  assert.match(m.q('[id$="teamTurnPop"] .reasoning-row-header').textContent, /Short answer\./);
  assert.doesNotMatch(m.q('[id$="teamTurnPop"] .team-turn-pop__title').textContent, /team-pool/, 'the alias names no model');
  click(m, details(m, 'turn_2'));
  assert.match(m.q('[id$="teamTurnPop"] .reasoning-row-header').textContent, /Planning the essay\./);
});

test('hostile text in a status, a model and a question makes no element; an empty conversation says what it is, for a reader too', async (t) => {
  const evil = '<img src=x onerror="globalThis.pwned=1"><b data-evil="1">E</b>‮';
  NAMES.member_evil = evil;
  t.after(() => { delete NAMES.member_evil; });
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'hi', 'turn_1', 'member_evil'), said('a1', 'ok', 'turn_1', { model_used: evil, reasoning: { source: 'p', entries: [{ id: 'r', text: 'plain' }] } })],
    pending_questions: [{ ...QUESTION, prompter_member_id: 'member_evil', questions: [{ id: evil, prompt: evil, options: [evil] }] }] }) } });
  await flush();
  stream(m, 'started');
  stream(m, 'thinking_status', { text: evil });
  m.frame();
  click(m, details(m, 'turn_1'));
  assert.equal(m.root.querySelector('[data-evil], [onerror], img'), null);
  assert.equal(globalThis.pwned, undefined);
  assert.equal([...m.root.querySelectorAll('.team-conv__who, .team-live-line, .team-steps__head, .team-turn-state, .team-turn-pop__title, .team-msg__author')].some((el) => el.textContent.includes('‮')), false, 'no bidi control drawn');
  const empty = mount(t, { role: 'reader', open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  await flush();
  assert.match(empty.q('.team-conv__hero').textContent, /New conversation.*In jenny-site\..*You can read here; writers and admins can send\./);
  assert.equal(empty.q('[data-project-action="earlier"]'), null);
});

test('in the tab: what is typed and not sent is kept per conversation while the app runs, and sending clears it', async (t) => {
  const { h } = await openProjects({ list: listAnswer({ projects: [project(P1, 'jenny-site', 'writer')] }) });
  t.after(h.restore);
  const open = async () => { h.view.q(`[data-session-id="${S1}"]`).click(); await flush(); return region(h).querySelector('[id$="teamConversationInput"]'); };
  let input = await open();
  input.value = 'Half a thought';
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  h.view.q('[data-team-channel="chan_team"]').click();
  await flush();
  input = await open();
  assert.equal(input.value, 'Half a thought');
  input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await flush();
  assert.deepEqual(h.sent('conversationMessagePost').map((call) => call.payload.text), ['Half a thought'], 'Enter posts it to the team (row 223 C7)');
  h.view.q('[data-team-channel="chan_team"]').click();
  await flush();
  assert.equal((await open()).value, '', 'sent: nothing is kept');
});

test('T3: Copy with no clipboard says the sentence on the button and in the box', async (t) => {
  const m = mount(t);
  await flush();
  const copy = m.q('.team-msg[data-turn-id="after:m1"] .team-acts [data-project-action="copy"]');
  copy.click();
  await flush();
  assert.equal(copy.getAttribute('aria-label'), 'The message could not be copied.');
  assert.match(box(m), /The message could not be copied\./);
});

test('a finished reply says whose PC served it, after the words or the heading, and an edited question says so', async (t) => {
  const reply = (turn, servedBy) => said('a' + turn, 'Done.', turn, { finalized_at: at(1), ...(servedBy ? { served_by: servedBy } : {}) });
  const messages = [ask('u1', 'One', 'turn_1'), reply('turn_1', DOT),
    { ...ask('u2', 'Two', 'turn_2'), prompt_edited_at: at(5) }, toolUse('t2', 'turn_2', 'a.js'), reply('turn_2', MAYA),
    ask('u3', 'Three', 'turn_3'), reply('turn_3', 'member_gone'), ask('u4', 'Four', 'turn_4'), reply('turn_4')];
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages }) } });
  await flush();
  const line = (turn) => turnRow(m, turn).querySelector('.team-turn-line').textContent.replace(/[\u2068\u2069]/g, '');
  assert.match(line('turn_1'), /^Thought for 1s \u00b7 Ran on your PC/);
  assert.match(line('turn_2'), /^Read a file\u00b7 Ran on Maya\u2019s PC/);
  assert.match(line('turn_3'), /\u00b7 Ran on a teammate\u2019s PC/);
  assert.doesNotMatch(line('turn_4'), /Ran on/);
  const question = (id) => m.q(`.team-msg[data-message-id="${id}"] .team-msg__text`);
  assert.equal(question('u2').textContent.trim(), 'Two edited');
  assert.equal(question('u1').textContent.trim(), 'One');
});
