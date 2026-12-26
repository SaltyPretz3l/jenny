'use strict';

// new-test-file: row 171 channel builders; tests/renderer-team-project-timeline.test.js is at the 600-line cap
// The pure pieces of a Team project conversation drawn as a channel: the turns grouped from the host's messages, the
// working words (`chipState`) and Jenny's line under her words (row 221), the additive `lead` slot of the #team row, the channel rows, the channel shell and the
// #team composer parts.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const action = require('../renderer/inventory/action-button');
const tl = require('../renderer/team/renderer-team-project-timeline');
const messageRow = require('../renderer/team/renderer-team-message-row');
const parts = require('../renderer/team/renderer-team-project-conversation-parts');
const approvalParts = require('../renderer/team/renderer-team-project-approvals');
const projectRows = require('../renderer/team/renderer-team-project-rows');
const box = require('../renderer/team/renderer-team-project-box');

globalThis.inventory = { actionButton: action.actionButton || action };

const parse = (html) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  dom.window.document.body.innerHTML = html;
  return dom.window.document.body;
};
const HOSTILE = '<img src=x onerror=alert(1)>‮"\'&';
const T0 = '2026-11-12T10:31:00.000Z';
const at = (seconds) => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const user = (id, content, extra = {}) => ({ id, role: 'user', kind: 'message', content, status: 'complete', timestamp: at(0), author: { kind: 'member', member_id: 'member_maya' }, ...extra });
const said = (id, content, extra = {}) => ({ id, role: 'assistant', kind: 'message', content, status: 'complete', timestamp: at(1), ...extra });
const toolUse = (id, extra = {}) => ({ id, role: 'assistant', kind: 'tool_use', content: '', status: 'complete', timestamp: at(2),
  tool_call: { call_id: 'call_' + id, tool_name: 'read_file', input_json: '{"path":"index.html"}', status: 'complete' }, ...extra });
const toolResult = (id, extra = {}) => ({ id, role: 'tool', kind: 'tool_result', content: '', status: 'complete', timestamp: at(3),
  tool_result: { call_id: 'call_u', tool_name: 'read_file', output_text: 'x', is_error: false }, ...extra });
const kinds = (items) => items.map((i) => (i.kind === 'member' ? 'member:' + i.message.id : 'turn:' + i.id));

// ------------------------------------------------------------------ (a) groupTurns

test('groupTurns: one turn_id gives one member item and one turn with its tools, last text and prompt', () => {
  const messages = [user('u1', 'Check index.html', { turn_id: 'turn_1' }), said('a1', 'Reading it.', { turn_id: 'turn_1' }), toolUse('u', { turn_id: 'turn_1' }),
    toolResult('r', { turn_id: 'turn_1' }), said('a2', 'It says hello.', { turn_id: 'turn_1', model_used: 'qwen3:30b', finalized_at: at(9) })];
  const items = tl.groupTurns(messages);
  assert.deepEqual(kinds(items), ['member:u1', 'turn:turn_1']);
  const turn = items[1];
  assert.equal(turn.tools, 1);
  assert.equal(turn.text, ['Reading it.', 'It says hello.'].join(String.fromCharCode(10, 10)), 'all she said in the turn, in order');
  assert.equal(turn.prompt.id, 'u1');
  assert.deepEqual(turn.messages.map((m) => m.id), ['a1', 'u', 'r', 'a2']);
  assert.equal(turn.status, 'done');
  assert.equal(turn.startedAt, at(0));
  assert.equal(turn.finishedAt, at(9));
  assert.equal(turn.model, 'qwen3:30b');
  assert.equal(turn.headless, false);
});

test('groupTurns: two turns interleaved by a member message group by turn_id, each after its prompt', () => {
  const messages = [user('u1', 'First'), said('a1', 'one', { turn_id: 't1' }), user('u2', 'Second'), said('b1', 'two', { turn_id: 't2' }), said('a2', 'one more', { turn_id: 't1' })];
  const items = tl.groupTurns(messages);
  assert.deepEqual(kinds(items), ['member:u1', 'turn:t1', 'member:u2', 'turn:t2']);
  assert.equal(items[1].text, ['one', 'one more'].join(String.fromCharCode(10, 10)));
  assert.equal(items[1].prompt.id, 'u1');
  assert.equal(items[3].prompt.id, 'u2');
});

test('groupTurns: messages without turn_id join the run after their user message', () => {
  const items = tl.groupTurns([user('u1', 'Hi'), said('a1', 'Hello'), said('a2', 'There'), user('u2', 'Again'), said('b1', 'Yes')]);
  assert.deepEqual(kinds(items), ['member:u1', 'turn:after:u1', 'member:u2', 'turn:after:u2']);
  assert.equal(items[1].text, ['Hello', 'There'].join(String.fromCharCode(10, 10)));
  assert.equal(items[1].messages.length, 2);
});

test('groupTurns: a turn whose prompt is not held is headless; a later one is not', () => {
  const items = tl.groupTurns([said('a1', 'end of an older answer', { turn_id: 't0' }), user('u1', 'Next'), said('b1', 'ok', { turn_id: 't1' })]);
  assert.deepEqual(kinds(items), ['turn:t0', 'member:u1', 'turn:t1']);
  assert.equal(items[0].headless, true);
  assert.equal(items[0].prompt, null);
  assert.equal(items[0].startedAt, at(1));
  assert.equal(items[2].headless, false);
  const untagged = tl.groupTurns([said('x1', 'orphan')]);
  assert.equal(untagged[0].id, 'at:x1');
  assert.equal(untagged[0].headless, true);
});

test('groupTurns: an active turn with a held prompt and nothing saved yet is an empty running turn after that prompt', () => {
  const items = tl.groupTurns([user('u1', 'Old'), said('a1', 'done', { turn_id: 't1' }), user('u2', 'Now')],
    { activeTurn: { turn_id: 't2', stream_id: 'stream_2', user_message_id: 'u2', status: 'running', started_at: 5 } });
  assert.deepEqual(kinds(items), ['member:u1', 'turn:t1', 'member:u2', 'turn:t2']);
  assert.equal(items[3].status, 'running');
  assert.deepEqual(items[3].messages, []);
  assert.equal(items[3].prompt.id, 'u2');
  assert.equal(items[1].status, 'done');
  // Saved messages under the active stream id are that turn, running.
  const saved = tl.groupTurns([user('u2', 'Now'), toolUse('u', { turn_id: 'stream_2' })], { activeTurn: { turn_id: 't2', stream_id: 'stream_2', user_message_id: 'u2' } });
  assert.deepEqual(kinds(saved), ['member:u2', 'turn:stream_2']);
  assert.equal(saved[1].status, 'running');
});

test('groupTurns: runtime_error is failed, cancelled is stopped', () => {
  const items = tl.groupTurns([user('u1', 'a'), said('a1', '', { turn_id: 't1', status: 'runtime_error' }), user('u2', 'b'), said('b1', 'part', { turn_id: 't2', status: 'cancelled' })]);
  assert.equal(items[1].status, 'failed');
  assert.equal(items[1].text, '');
  assert.equal(items[3].status, 'stopped');
});

// ------------------------------------------------------------------ (b) chipState (the working words)

const stream = (extra = {}) => ({ ...tl.startStream('stream_1', 1000), ...extra });
const running = { status: 'running', tools: 0, messages: [] };

test('chipState: the live states, the asks states and the elapsed time', () => {
  assert.deepEqual(tl.chipState({ turn: running, stream: stream(), now: 15_000 }), { state: 'live', label: 'Thinking…', elapsed: '14s' });
  assert.equal(tl.chipState({ turn: running, stream: stream({ status: 'Starting iteration 1/300…' }), now: 2000 }).label, 'Thinking…');
  assert.equal(tl.chipState({ turn: running, stream: stream({ status: 'Planning the edit' }), now: 2000 }).label, 'Planning the edit');
  assert.deepEqual(tl.chipState({ turn: running, stream: stream({ text: 'Hel' }), now: 3000 }), { state: 'live', label: 'Writing…', elapsed: '2s' });
  const withTool = { ...running, messages: [toolUse('u')] };
  assert.equal(tl.chipState({ turn: withTool, stream: stream({ tools: [{ id: 'call_u', name: 'read_file', state: 'running' }] }), now: 2000 }).label, 'read_file · index.html');
  assert.equal(tl.chipState({ turn: running, stream: stream({ tools: [{ id: 'call_z', name: 'list_dir', state: 'running' }] }), now: 2000 }).label, 'list_dir');
  assert.equal(tl.chipState({ turn: running, stream: stream({ tools: [{ id: 'call_z', name: 'list_dir', state: 'done' }] }), now: 2000 }).label, 'Thinking…');
  const asks = tl.chipState({ turn: running, stream: stream(), question: true, now: 4000 });
  assert.deepEqual(asks, { state: 'asks', label: 'Waiting for an answer', elapsed: '3s' });
  assert.equal(tl.chipState({ turn: running, stream: stream(), approval: true, now: 4000 }).label, 'Waiting for approval');
});

test('chipState: the finished states, the plural tool count and the Done fallback', () => {
  assert.deepEqual(tl.chipState({ turn: { status: 'failed' } }), { state: 'failed', label: 'Jenny could not finish this answer', elapsed: '', reason: 'Something went wrong on the host. Send again, or look at Details.' });
  assert.deepEqual(tl.chipState({ turn: { status: 'stopped' } }), { state: 'stopped', label: 'Stopped before Jenny answered', elapsed: '' });
  const timed = { status: 'done', startedAt: at(0), finishedAt: at(38) };
  assert.equal(tl.chipState({ turn: { ...timed, tools: 2 } }).label, 'Worked for 38s · 2 tools');
  assert.equal(tl.chipState({ turn: { ...timed, tools: 1 } }).label, 'Worked for 38s · 1 tool');
  assert.equal(tl.chipState({ turn: { ...timed, tools: 0 } }).label, 'Thought for 38s');
  assert.equal(tl.chipState({ turn: { status: 'done', tools: 0, startedAt: at(0), finishedAt: '' }, thoughtMs: 6000 }).label, 'Thought for 6s');
  assert.deepEqual(tl.chipState({ turn: { status: 'done', tools: 0, startedAt: at(0), finishedAt: '' } }), { state: 'done', label: 'Done', elapsed: '' });
  assert.equal(tl.chipState({ turn: { status: 'done', tools: 3 } }).label, 'Done · 3 tools');
});

// ------------------------------------------------------------------ (d) the slot under the text

test('rowInnerHtml: the `after` line sits under the text, also in a continuing row; without it nothing changes', () => {
  const ctx = { author: () => ({ name: 'Ann', initial: 'A' }), nameOf: () => 'Ann' };
  const message = { id: 'm1', author: { kind: 'member', member_id: 'member_a' }, created_at: '', text: 'hi', reply_count: 0 };
  // Captured before the slot was added.
  assert.equal(messageRow.rowInnerHtml({ message, first: true, body: '<p>hi</p>', foot: '<i>f</i>' }, ctx),
    '<span class="team-avatar" aria-hidden="true">A</span><div class="team-msg__body"><div class="team-msg__meta"><span class="team-msg__author" dir="auto">Ann</span>'
    + '<time class="team-msg__time" datetime=""></time></div><div class="team-msg__text chat-bubble-markdown" dir="auto"><p>hi</p></div><div class="team-msg__foot"><i>f</i></div></div>');
  assert.equal(messageRow.rowInnerHtml({ message, first: false, body: '<p>hi</p>' }, ctx),
    '<span class="team-msg__gutter-time" aria-hidden="true"></span><div class="team-msg__body"><div class="team-msg__text chat-bubble-markdown" dir="auto"><p>hi</p></div></div>');
  const first = parse(messageRow.rowInnerHtml({ message, first: true, body: '<p>hi</p>', after: '<div class="lead-x"></div>' }, ctx)).querySelector('.team-msg__body');
  assert.deepEqual([...first.children].map((el) => el.className), ['team-msg__meta', 'team-msg__text chat-bubble-markdown', 'lead-x']);
  const next = parse(messageRow.rowInnerHtml({ message, first: false, body: '<p>hi</p>', after: '<div class="lead-x"></div>' }, ctx)).querySelector('.team-msg__body');
  assert.deepEqual([...next.children].map((el) => el.className), ['team-msg__text chat-bubble-markdown', 'lead-x']);
});

// ------------------------------------------------------------------ (e) createRows

function rowsFixture() {
  let rendered = 0;
  const rows = projectRows.createRows({ nameOf: (id) => ({ member_maya: 'Maya', member_dot: 'Dot' })[id] || '', me: 'member_dot',
    markdown: (text) => { rendered += 1; return '<p>' + text.replace(/</g, '&lt;') + '</p>'; },
    timeText: messageRow.timeText, dayLabel: (key) => 'Day ' + key, modelName: (m) => m });
  return { rows, count: () => rendered };
}

test('createRows: a day divider, a run of one member, a Jenny row with its body, her line under it (row 221 C3) and the hover acts', () => {
  const { rows, count } = rowsFixture();
  const messages = [user('u1', 'One', { timestamp: '2026-11-11T10:00:00.000Z' }), user('u2', 'Two', { timestamp: '2026-11-12T10:00:00.000Z' }),
    user('u3', 'Three', { timestamp: '2026-11-12T10:02:00.000Z' }), said('a1', 'Answer **here**', { turn_id: 't1', timestamp: '2026-11-12T10:02:30.000Z' })];
  const items = tl.groupTurns(messages);
  const lead = (item) => (item.kind === 'turn' ? tl.turnLineHtml({ label: 'Done', tail: '<button class="team-steps__more" data-project-action="turn-open" data-turn-id="' + item.id + '">Details</button>' }) : '');
  const html = rows.html(items, { leadOf: lead });
  const body = parse(html);
  assert.equal(body.querySelectorAll('.team-day[role="separator"]').length, 2);
  const msgs = [...body.querySelectorAll('.team-msg')];
  assert.equal(msgs.length, 4);
  assert.deepEqual(msgs.map((el) => el.dataset.first), ['true', 'true', 'false', 'true']);
  assert.equal(msgs[1].dataset.messageId, 'u2');
  assert.equal(msgs[1].getAttribute('tabindex'), '-1');
  assert.equal(msgs[1].querySelector('.team-msg__author').textContent, 'Maya');
  const jenny = msgs[3];
  assert.equal(jenny.dataset.turnId, 't1');
  assert.equal(jenny.querySelector('.team-avatar').dataset.jenny, 'true');
  assert.equal(jenny.querySelector('.team-msg__role'), null, 'C5: Jenny header omits raw model tag');
  // Row 221 C3: what she said comes first, then her line.
  assert.deepEqual([...jenny.querySelector('.team-msg__body').children].map((el) => el.className.split(' ')[0]), ['team-msg__meta', 'team-msg__text', 'team-turn-line']);
  const line = jenny.querySelector('.team-msg__text').nextElementSibling;
  assert.equal(line.querySelector('.team-turn-state').textContent, 'Done');
  assert.equal(line.querySelector('.team-steps__more').dataset.turnId, 't1');
  assert.match(jenny.querySelector('.team-msg__text').innerHTML, /Answer \*\*here\*\*/);
  const acts = jenny.querySelector('.team-acts[role="toolbar"]');
  assert.equal(acts.getAttribute('aria-label'), 'Message actions');
  assert.equal(acts.querySelector('[data-project-action="copy"]').dataset.messageId, 'a1');
  assert.equal(acts.querySelector('[data-project-action="turn-open"]').dataset.turnId, 't1');
  assert.equal(msgs[0].querySelector('[data-project-action="turn-open"]'), null);
  assert.equal(msgs[0].querySelector('[data-project-action="copy"]').dataset.messageId, 'u1');
  // Unchanged input: the same string, and no Markdown rendered again.
  const before = count();
  assert.equal(rows.html(items, { leadOf: lead }), html);
  assert.equal(count(), before);
  assert.equal(rows.size(), 4);
  rows.keep(['u1', 't1']);
  assert.equal(rows.size(), 2);
  rows.clear();
  assert.equal(rows.size(), 0);
});

test('createRows: a live body from bodyOf, a foot, a running turn without text has no Copy, and names are escaped', () => {
  const { rows } = rowsFixture();
  const items = tl.groupTurns([user('u1', 'Go', { author: { kind: 'member', member_id: 'member_x' } })], { activeTurn: { turn_id: 't9', user_message_id: 'u1' } });
  const quiet = parse(rows.html(items, { footOf: (item) => (item.kind === 'member' ? '<span class="team-queued">waits</span>' : '') }));
  const turnRow = quiet.querySelector('.team-msg[data-turn-id="t9"]');
  assert.equal(turnRow.querySelector('[data-project-action="copy"]'), null);
  assert.ok(turnRow.querySelector('[data-project-action="turn-open"]'));
  assert.ok(quiet.querySelector('.team-msg[data-message-id="u1"] .team-msg__foot .team-queued'));
  // A member not on the team reads as a former member.
  assert.equal(quiet.querySelector('.team-msg[data-message-id="u1"] .team-avatar').dataset.former, 'true');
  const streaming = parse(rows.html(items, { bodyOf: (item) => (item.kind === 'turn' ? 'So far' : null) }));
  assert.match(streaming.querySelector('.team-msg[data-turn-id="t9"] .team-msg__text').textContent, /So far/);
  const hostile = projectRows.createRows({ nameOf: () => HOSTILE, markdown: (t) => '<p>' + t.replace(/</g, '&lt;') + '</p>', timeText: () => '', dayLabel: () => '' });
  const out = parse(hostile.html(tl.groupTurns([user('u1', 'hi')])));
  assert.equal(out.querySelector('img'), null);
  assert.equal(out.querySelector('.team-msg__author').textContent.includes('‮'), false);
});

test('the rows script loads in the app, where require throws', () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('../renderer/team/renderer-team-project-rows'), 'utf8');
  const app = { rendererTeamMessageRow: messageRow, rendererTeamProjectTimeline: tl, stringUtils: require('../shared/string-utils'), inventory: globalThis.inventory,
    require: (name) => { throw new Error('Check dependency list! ' + name); } };
  app.globalThis = app;
  vm.runInNewContext(source, app);
  assert.equal(typeof app.rendererTeamProjectRows.createRows, 'function');
});

// ------------------------------------------------------------------ (f) channelShellHtml

test('channelShellHtml: every hook the controller uses, the pop host a column of the conversation, the announce region, the #team composer', () => {
  const body = parse(parts.channelShellHtml({ board: false, fieldHtml: box.composerFieldHtml('Plan'), standing: 'Readers see this.' }));
  const root = body.querySelector('.team-conv.team-conv--channel');
  assert.equal(root.dataset.board, 'false');
  for (const name of ['head', 'log', 'live', 'box', 'pop', 'announce']) assert.ok(body.querySelector(`[data-conv-region="${name}"]`), name);
  const scroll = body.querySelector('.team-conv__scroll.team-scroll[role="log"]');
  assert.deepEqual([scroll, body.querySelector('[data-conv-region="arrivals"]')].map((el) => el.getAttribute('aria-live')), ['off', 'polite'], 'arrivals are said outside the log');
  assert.ok(scroll.querySelector('[data-conv-region="log"]'));
  assert.ok(scroll.querySelector('[data-conv-region="live"]'));
  assert.equal(body.querySelector('.team-conv__column'), null);
  assert.equal(body.querySelector('.chat-sprite-layer'), null);
  assert.ok(body.querySelector('.team-conv__stage > .chat-jump-latest[data-project-action="latest"]'));
  const pop = body.querySelector('.team-conv > .team-turn-pop-host[data-conv-region="pop"]');
  assert.equal(pop.innerHTML, '');
  assert.equal(body.querySelector('.team-conv__stage .team-turn-pop-host'), null, 'not inside the stage');
  assert.equal(root.hasAttribute('data-work'), false, 'no panel open');
  const announce = body.querySelector('[data-conv-region="announce"]');
  assert.equal(announce.getAttribute('aria-live'), 'polite');
  assert.ok(announce.classList.contains('sr-only'));
  for (const name of ['above', 'shell', 'locked', 'composer', 'toolbar', 'left', 'bar', 'below', 'rule']) assert.ok(body.querySelector(`[data-conv-box="${name}"]`), name);
  assert.ok(body.querySelector('.team-composer-root > .team-composer[data-conv-box="shell"]'));
  assert.ok(body.querySelector('.team-composer__bar[data-conv-box="toolbar"] > [data-conv-box="left"] + [data-conv-box="bar"]'));
  assert.ok(body.querySelector('.team-conv__locked[data-conv-box="locked"]'));
  assert.ok(body.querySelector('[data-conv-box="composer"] textarea.team-composer__input[data-project-input="prompt"]'));
  assert.equal(body.querySelector('.team-conv__standing').textContent, 'Readers see this.');
  const board = parse(parts.channelShellHtml({ board: true, fieldHtml: '', standing: 'x' }));
  assert.equal(board.querySelector('.team-conv').dataset.board, 'true');
  assert.equal(board.querySelector('.team-conv__standing'), null);
});

// ------------------------------------------------------------------ (g) composerParts

const names = { member_dot: 'Dot', member_maya: 'Maya' };
const state = (over = {}) => ({ role: 'writer', owner: false, driver: null, me: 'member_dot', running: false, approval: false, confirm: false, takenBy: '', busy: false, note: '',
  nameOf: (id) => names[id] || '', boardHint: '', gpu: null, model: null, mayQueue: true, board: false, ...over });

test('composerFieldHtml: the #team field named after the conversation', () => {
  const el = parse(box.composerFieldHtml('Homepage <copy>')).querySelector('textarea');
  assert.equal(el.className, 'team-composer__input');
  assert.equal(el.id, box.BOX_ID);
  assert.equal(el.getAttribute('placeholder'), 'Message “Homepage <copy>”');
  assert.equal(el.getAttribute('aria-label'), 'Message “Homepage <copy>”');
  assert.equal(el.getAttribute('rows'), '1');
  assert.equal(el.getAttribute('dir'), 'auto');
  assert.equal(el.getAttribute('maxlength'), String(box.PROMPT_MAX));
  assert.equal(el.dataset.projectInput, 'prompt');
  assert.ok(el.getAttribute('aria-describedby'));
});

test('composerParts: a reader keeps the read-only sentence (boxParts\'s own); a writer always has the field, never a driver sentence (row 223 C4)', () => {
  const reader = state({ role: 'reader' });
  assert.equal(box.boxParts(reader).composer, false);
  const { rule, asking, ...readerParts } = box.composerParts(reader);
  assert.deepEqual([readerParts, rule, asking], [box.boxParts(reader), '', false]);
  assert.equal(parse(box.boxParts(reader).locked).textContent, 'You can read this project. Only its writers and admins can send.');
  for (const s of [state({ running: true }), state({ approval: true }), state({ role: 'admin', running: true }), state({ note: 'Refused.' })]) {
    const p = box.composerParts(s);
    assert.deepEqual([p.composer, p.locked], [true, '']);
    const text = parse(p.above + p.left + p.bar + p.below).textContent;
    for (const gone of ['Take over', 'driving', 'driver']) assert.equal(text.includes(gone), false, gone);
  }
  const gpu = box.composerParts(state({ gpu: { team: 'Dot lab', canShare: true }, note: 'Refused.' }));
  const old = box.boxParts(state({ gpu: { team: 'Dot lab', canShare: true }, note: 'Refused.' }));
  assert.deepEqual([gpu.above, gpu.below, gpu.lifecycle], [old.above, old.below, old.lifecycle]);
  assert.ok(parse(gpu.above).querySelector('[data-project-action="share-gpu"]'));
});

test('composerParts: code, @ and attach, the hint, then Ask Jenny (secondary) and Send (primary); @Jenny relabels Send; staged files hold Send (row 223 D1 A)', () => {
  const p = box.composerParts(state());
  assert.equal(p.composer, true);
  const left = parse(p.left);
  const icons = [...left.querySelectorAll('.team-icon-btn')];
  assert.deepEqual(icons.map((b) => b.getAttribute('aria-label')), ['Mention or insert a file', 'Link a chat, a board or a decision (or type #)', 'Code block', 'Attach files', 'Dictate']);
  assert.deepEqual(icons.slice(0, 4).map((b) => [b.dataset.projectAction, b.disabled]), [['at-file', false], ['ref-open', false], ['code', false], ['attach', false]]);
  assert.equal(icons[0].title, 'Mention a teammate, Jenny or a project file (or type @)');
  assert.equal(icons[3].title, 'Attach files or images');
  assert.deepEqual([icons[4].disabled, icons[4].title], [true, 'Turn on dictation in Settings to use it here.']);
  assert.deepEqual([left.querySelector('.team-composer__hint'), p.rule], [null, 'Enter sends · Ctrl+Enter asks Jenny'], 'the rule is under the box (composer spec C4)');
  const bar = parse(p.bar);
  const [ask, send] = [...bar.querySelectorAll('button')];
  assert.deepEqual([ask.dataset.projectAction, ask.textContent, ask.title, ask.classList.contains('btn--primary')], ['ask', 'Ask Jenny', 'Ask Jenny (Ctrl+Enter)', false]);
  assert.deepEqual([send.dataset.projectAction, send.textContent, send.title, send.classList.contains('btn--primary')], ['send', 'Send', 'Send to the team (Enter)', true]);
  assert.equal(bar.querySelector('[data-project-action="stop"]'), null);
  const named = parse(box.composerParts(state({ jenny: true })).bar);
  assert.deepEqual([...named.querySelectorAll('button')].map((b) => [b.dataset.projectAction, b.textContent]), [['send', 'Ask Jenny']], '@Jenny: the secondary button hides');
  const staged = [...parse(box.composerParts(state({ staged: 2 })).bar).querySelectorAll('button')];
  assert.deepEqual(staged.map((b) => b.disabled), [false, true]);
  assert.equal(staged[1].title, 'Files go to Jenny. Use Ask Jenny (Ctrl+Enter).');
  assert.equal(parse(box.composerParts(state({ staged: 8 })).left).querySelector('[data-project-action="attach"]').disabled, true);
});

// Row 175 item 16: the mic uses the dictation controller's generic target.
test('composerParts: the mic follows the live dictation controller, and the field is its target', (t) => {
  globalThis.rendererDictationController = require('../renderer/features/renderer-dictation-controller');
  t.after(() => { delete globalThis.rendererDictationLive; delete globalThis.rendererDictationController; });
  assert.equal(parse(box.composerFieldHtml('x')).querySelector('textarea').getAttribute('data-dictation-target'), 'team-box');
  const mic = () => parse(box.composerParts(state({ driver: 'member_dot' })).left).querySelector('[data-dictation-button]');
  globalThis.rendererDictationLive = { isEnabled: () => false };
  assert.deepEqual([mic().disabled, mic().title], [true, 'Turn on dictation in Settings to use it here.']);
  globalThis.rendererDictationLive = { isEnabled: () => true };
  const on = mic();
  assert.deepEqual([on.disabled, on.title, on.getAttribute('aria-label'), on.getAttribute('aria-pressed')], [false, 'Dictate: hold, or press Ctrl+Space', 'Dictate', 'false']);
  assert.ok(on.querySelector('svg'));
});

test('composerParts: the hint while Jenny answers, with @Jenny, with files, offline and on the Board; the controls around it', () => {
  const hintOf = (s) => box.composerParts(s).rule || parse(box.composerParts(s).left).querySelector('.team-composer__hint').textContent;
  assert.equal(hintOf(state({ running: true })), 'Asking Jenny now joins Next up');
  assert.equal(parse(box.composerParts(state({ running: true })).bar).querySelector('[data-project-action="ask"]').title, 'Ask Jenny (Ctrl+Enter). Her turn is running, so this joins Next up.');
  assert.equal(hintOf(state({ jenny: true, running: true })), 'Asking Jenny now joins Next up', 'audit X7: Next up before the keyboard rule');
  assert.equal(hintOf(state({ staged: 1 })), 'Files go to Jenny · Ctrl+Enter asks Jenny');
  assert.equal(hintOf(state({ approval: true })), 'Enter sends · Ctrl+Enter asks Jenny', 'no turn runs: nothing waits');
  assert.equal(hintOf(state({ connection: 'offline' })), 'Offline. Your draft is here. Send it when the team reconnects.');
  assert.deepEqual([...parse(box.composerParts(state({ connection: 'offline' })).bar).querySelectorAll('button')].map((b) => b.disabled), [true, true]);
  const prefs = { tools: '<i id="tools"></i>', model: '<i id="pill"></i>', above: '<p id="above"></p>', offline: true };
  const placed = box.composerParts(state({ prefs }));
  assert.deepEqual([...parse(placed.left).querySelectorAll('.team-icon-btn, i')].map((el) => el.id || el.className.split(' ')[0]).slice(4), ['team-icon-btn', 'tools'], 'the chip follows attach');
  assert.equal(parse(placed.bar).firstElementChild.id, 'pill', 'the pill leads the right group (C4)');
  assert.deepEqual([placed.above.includes('id="above"'), parse(placed.bar).querySelector('[data-project-action="send"]').disabled], [true, false], 'an offline pick: its line above; a post to people is not held (audit 4a)');
  assert.equal(hintOf(state({ boardHint: 'Shared with jenny-site', board: true, running: true })), 'Shared with jenny-site');
  const board = parse(box.composerParts(state({ boardHint: 'Shared with jenny-site', board: true, running: true, canStop: true })).bar);
  assert.deepEqual([...board.querySelectorAll('button')].map((b) => b.dataset.projectAction), ['stop', 'send'], 'the Board: one Send that asks Jenny, Stop for whoever may stop');
  assert.equal(parse(box.composerParts(state({ boardHint: 'Shared', board: true, running: true })).bar).querySelector('[data-project-action="stop"]'), null);
});

test('approval receipts: who answered starts the sentence; whose turn only when another member answered', () => {
  const names = { member_lena: 'Lena', member_maya: 'Maya' };
  const shot = { pending_approvals: [] };
  const approvals = approvalParts.createApprovals({ snapshot: () => shot, send: async () => null, me: () => 'member_dot', mayAnswer: () => true,
    youOr: (id) => (id === 'member_dot' ? 'You' : names[id]), nameOf: (id) => names[id], errorText: () => '', timeText: () => '9:28 AM',
    cardHtml: box.cardHtml, receiptHtml: box.receiptHtml, outcomeHtml: box.outcomeHtml, acted() {}, redraw() {}, rules: async () => null, sessionId: 's', projectName: () => 'P' });
  approvals.decided({ approval_id: 'a1', approver_member_id: 'member_dot', prompter_member_id: 'member_lena', approved: true });
  approvals.decided({ approval_id: 'a2', approver_member_id: 'member_lena', prompter_member_id: 'member_lena', approved: false });
  approvals.decided({ approval_id: 'a3', prompter_member_id: 'member_lena' }); // a withdrawal: nobody named, never "Someone allowed"
  const lines = [...parse(approvals.receiptsHtml()).querySelectorAll('.tool-approval-receipt')].map((n) => n.textContent);
  assert.deepEqual(lines, ['You allowed this at 9:28 AM, in Lena’s turn', 'Lena denied this at 9:28 AM', 'Withdrawn at 9:28 AM: the turn no longer asks.']);
});

// ------------------------------------------------------------ row 175, wave 1: the popover model of a live turn

const { createChannel } = require('../renderer/team/renderer-team-project-channel');

const TURN = 'turn_1';
const savedMessages = () => [
  user('u1', 'Check index.html', { turn_id: TURN, event_seq: 200 }),
  said('assistant_s1_seg0', 'Let me look.', { turn_id: TURN, event_seq: 201, reasoning: { source: 'provider', entries: [{ id: 'saved-r1', text: 'First thought.' }] } }),
  toolUse('u', { turn_id: TURN, event_seq: 202 }),
  toolResult('r', { turn_id: TURN, event_seq: 203 }),
];
// A channel over a held conversation; a test edits `s` (the controller's state) between frames.
function harness({ messages = savedMessages(), stream = null, running = Boolean(stream), error = '', names = { member_maya: 'Maya' },
  rows = { html: () => '', keep() {} }, drive = true, waiting = [] } = {}) {
  const held = messages.slice();
  const s = { snapshot: running ? { active_turn: { turn_id: TURN, stream_id: 's1', status: 'running', user_message_id: 'u1' } } : {}, stream, liveTurn: stream ? TURN : '',
    popTurn: TURN, announced: '', thought: new Map(), steps: new Map(), error, closed: false };
  const channel = createChannel({ s, history: { messages: () => held, topHtml: () => '', more: () => false }, approvals: { pending: () => waiting, rowsHtml: () => '', receiptsHtml: () => '' },
    queue: { entries: () => [] }, rows, clock: () => Date.parse(T0) + 20000, me: () => 'member_maya', nameOf: (id) => names[id] || '', role: () => 'writer',
    mayWrite: () => drive, canStop: () => drive, running: () => running, streamId: () => (stream ? 's1' : ''), asking: () => [], projectName: () => 'P', modelName: (m) => m || '', liveText: () => '', notes: () => [] });
  return { s, channel, model: () => channel.popModel(channel.view()), log: () => channel.logHtml(channel.view()),
    live: () => channel.liveHtml(channel.view()) };
}
const liveStream = (extra = {}) => ({ id: 's1', text: '', reasoning: [], status: '', tools: [], ended: '', startedAt: Date.parse(T0), ...extra });

test('popModel: the live tail shows while saved segments exist, carries only the unsaved words and sorts after the saved rows (A1-A4)', () => {
  const h = harness({ stream: liveStream({ text: 'Let me look.The file says hello.', reasoning: [{ id: 'live-r1', text: 'First thought.' }, { id: 'live-r2', text: 'Second thought.' }] }) });
  const m = h.model();
  assert.deepEqual(m.messages.map((x) => x.id), ['u1', 'assistant_s1_seg0', 'u', 'r', 'live-s1']);
  const tail = m.messages[4];
  assert.deepEqual([tail.content, tail.event_seq, tail.status], ['The file says hello.', 204, 'streaming']);
  assert.deepEqual(tail.reasoning.entries, [{ id: 'live-r2', text: 'Second thought.' }], 'the saved thought is not drawn twice');
  assert.equal(m.live, true);
  assert.equal(m.messages.every((x) => x.author === undefined), true, 'author never reaches a local message');
});

test('popModel: a reasoning-only saved segment is not drawn again, so nothing unsaved leaves the saved list', () => {
  const messages = [user('u1', 'Hi', { turn_id: TURN, event_seq: 1 }), said('seg0', '', { turn_id: TURN, event_seq: 2, reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Pondering.' }] } })];
  const h = harness({ messages, stream: liveStream({ reasoning: [{ id: 'r1', text: 'Pondering.' }] }) });
  assert.deepEqual(h.model().messages.map((x) => x.id), ['u1', 'seg0']);
});

test('popModel: an unchanged turn returns the same messages array, a changed stream a new one', () => {
  const h = harness({ stream: liveStream({ text: 'Let me look.More' }) });
  const first = h.model().messages;
  assert.equal(h.model().messages, first);
  h.s.stream = { ...h.s.stream, text: 'Let me look.More words' };
  const next = h.model().messages;
  assert.notEqual(next, first);
  assert.equal(next[next.length - 1].content, 'More words');
  h.s.stream = { ...h.s.stream, tools: [{ id: 'c9', name: 'grep_search', state: 'running' }] };
  assert.notEqual(h.model().messages, next, 'a new running tool changes the list');
});

test('popModel: a running tool with no saved row gets a synthetic row before the tail; a saved one does not (A8)', () => {
  const h = harness({ stream: liveStream({ text: 'Let me look.Now', tools: [{ id: 'call_u', name: 'read_file', state: 'done' }, { id: 'c9', name: 'grep_search', state: 'running' }] }) });
  assert.deepEqual(h.model().messages.slice(4).map((x) => [x.id, x.event_seq]), [['live-tool-c9', 204], ['live-s1', 205]]);
  const saved = harness({ stream: liveStream({ tools: [{ id: 'call_u', name: 'read_file', state: 'running' }] }) });
  assert.deepEqual(saved.model().messages.map((x) => x.id), ['u1', 'assistant_s1_seg0', 'u', 'r']);
});

test('popModel: the tail is complete after the stream completes, error or cancelled after those (A9)', () => {
  for (const [ended, status] of [['complete', 'complete'], ['error', 'error'], ['cancelled', 'cancelled']]) {
    const h = harness({ stream: liveStream({ text: 'Let me look.Unsaved end', ended }), running: false });
    const tail = h.model().messages.pop();
    assert.deepEqual([tail.content, tail.status], ['Unsaved end', status], ended);
  }
});

test('popModel: a failed or stopped turn ends with the live line\u2019s words; a done or running one has no end line (A7)', () => {
  const failed = harness({ messages: [user('u1', 'Hi', { turn_id: TURN }), said('a1', '', { turn_id: TURN, status: 'runtime_error' })] }).model();
  assert.deepEqual(failed.end, { kind: 'failed', text: 'Jenny could not finish this answer. Something went wrong on the host. Send again, or look at Details.' });
  const stopped = harness({ messages: [user('u1', 'Hi', { turn_id: TURN }), said('a1', '', { turn_id: TURN, status: 'cancelled' })] }).model();
  assert.deepEqual(stopped.end, { kind: 'stopped', text: 'Stopped before Jenny answered' });
  assert.equal(harness().model().end, null);
  assert.equal(harness({ stream: liveStream({ text: 'x' }) }).model().end, null);
  assert.equal(harness({ stream: liveStream({ text: 'x', ended: 'error' }), running: false }).model().end.kind, 'failed', 'a stream that errored and is not saved yet');
});

test('popModel: promptBy names the member who sent the prompt, else nothing (D9)', () => {
  assert.equal(harness().model().promptBy, 'Maya');
  assert.equal(harness({ names: {} }).model().promptBy, '');
  assert.equal(harness({ messages: [said('a1', 'Hello', { turn_id: TURN })] }).model().promptBy, '');
});

test('a conversation that failed to open says why and offers Try again; the button goes with the error (F8)', () => {
  const h = harness({ error: 'Could not open <b>this</b> conversation' });
  const dom = parse(h.log());
  assert.equal(dom.querySelector('b'), null, 'the reason is escaped');
  assert.equal(dom.querySelector('button[data-project-action="reopen"]').textContent.trim(), 'Try again');
  h.s.error = '';
  assert.equal(parse(h.log()).querySelector('[data-project-action="reopen"]'), null, 'no button without an error');
});

// ------------------------------------------------------------ row 175, wave 2: why a turn failed (F4), the compaction line (F14)

// A rows stub that draws only each turn's lead, so a test reads the line under Jenny's name.
const leadRows = { html: (items, o) => items.map((i) => (o && o.leadOf ? o.leadOf(i) : '')).join(''), keep() {} };
const failedTurn = (extra = {}) => [user('u1', 'Hi', { turn_id: TURN }), said('a1', '', { turn_id: TURN, status: 'runtime_error', ...extra })];

test('a failed turn shows its reason under its live line, from a fixed map of codes; an unknown code gets the plain line (F4)', () => {
  const lines = (extra) => parse(harness({ messages: failedTurn(extra), rows: leadRows }).log()).querySelectorAll('.team-turn-reason');
  const COPY = { timeout: 'It took too long to answer.', node_lost: 'The member sharing the model went offline.',
    pool_busy: 'Every shared model was busy.', team_pool_unavailable: 'No shared model was available.', service_stop: 'The host stopped this turn.',
    context_overflow: 'The conversation is too long for this model.', model_error: 'The model returned an error.' };
  for (const [code, copy] of Object.entries(COPY)) {
    const found = lines({ error_code: code });
    assert.equal(found.length, 1, code);
    assert.equal(found[0].textContent, copy, code);
  }
  assert.equal(lines({ terminal_subcode: 'node_lost' })[0].textContent, 'The member sharing the model went offline.', 'the saved subcode counts too');
  for (const code of ['', 'something_else', '<img src=x onerror=alert(1)>', 'x'.repeat(200), 'NODE LOST', 7]) {
    assert.equal(lines({ error_code: code })[0].textContent, 'Something went wrong on the host. Send again, or look at Details.', 'the plain line for ' + String(code).slice(0, 20));
  }
  const dom = parse(harness({ messages: failedTurn({ error_code: 'node_lost' }), rows: leadRows }).log());
  assert.equal(dom.querySelector('.team-live-line[data-state="failed"] .team-live-line__label').textContent, 'Jenny could not finish this answer', 'the words stay');
  assert.ok(dom.querySelector('.team-live-line [data-project-action="send-again"]'), 'Send again stays');
  assert.ok(dom.querySelector('.team-live-line').compareDocumentPosition(dom.querySelector('.team-turn-reason')) & 4, 'under the line');
  const done = parse(harness({ rows: leadRows }).log());
  assert.equal(done.querySelector('.team-turn-reason'), null, 'a turn that did not fail has none');
});

test('a stream that ended in an error carries its reason to the live line and the popover end line (F4)', () => {
  const ended = (extra) => harness({ stream: liveStream({ text: 'x', ended: 'error', ...extra }), running: false, rows: leadRows });
  const h = ended({ reason: 'timeout' });
  assert.deepEqual(h.model().end, { kind: 'failed', text: 'Jenny could not finish this answer. It took too long to answer.' });
  assert.equal(parse(h.live()).querySelector('.team-turn-reason').textContent, 'It took too long to answer.');
  assert.deepEqual(ended({}).model().end, { kind: 'failed', text: 'Jenny could not finish this answer. Something went wrong on the host. Send again, or look at Details.' }, 'no code, the plain reason');
  const saved = harness({ messages: failedTurn({ error_code: 'node_lost' }) }).model();
  assert.equal(saved.end.text, 'Jenny could not finish this answer. The member sharing the model went offline.');
  const stopped = harness({ messages: [user('u1', 'Hi', { turn_id: TURN }), said('a1', '', { turn_id: TURN, status: 'cancelled', error_code: 'timeout' })] }).model();
  assert.deepEqual(stopped.end, { kind: 'stopped', text: 'Stopped before Jenny answered' }, 'a stopped turn takes no reason');
});

test('a stopped turn with saved words says Jenny did not finish; one without words keeps the old sentence (T1)', () => {
  const stopped = (content) => harness({ messages: [user('u1', 'Hi', { turn_id: TURN }), said('a1', content, { turn_id: TURN, status: 'cancelled' })] }).model().end.text;
  assert.equal(stopped('Here is half'), 'Stopped before Jenny finished');
  assert.equal(stopped(''), 'Stopped before Jenny answered');
  assert.equal(tl.chipState({ turn: { status: 'stopped' }, stream: { text: 'live words' } }).label, 'Stopped before Jenny finished', 'the live stream\'s words count too');
});

test('a compaction shows one quiet line per event, in the lead and in the popover tail (F14)', () => {
  const compacted = (n) => ({ strategy: 'micro', tokensBefore: 900 + n, tokensAfter: 300, occurredAt: at(n) });
  const lines = (h) => parse(h.log() + h.live()).querySelectorAll('.team-turn-compact');
  const COPY = 'Jenny summarised earlier turns to make room. Older details may be forgotten.';
  const none = harness({ rows: leadRows });
  assert.equal(lines(none).length, 0);
  const saved = harness({ messages: savedMessages().concat([said('a9', 'Done.', { turn_id: TURN, event_seq: 204, context_compacted: compacted(1) })]), rows: leadRows });
  assert.deepEqual([...lines(saved)].map((n) => n.textContent), [COPY]);
  const twice = harness({ messages: savedMessages().concat([said('a9', 'Done.', { turn_id: TURN, event_seq: 204, context_compacted: compacted(2),
    context_compactions: [compacted(1), compacted(2)] })]), rows: leadRows });
  assert.equal(lines(twice).length, 2, 'two distinct events, two lines');
  // A running turn: the event counts until the saved message holds it, and never twice.
  const live = harness({ stream: liveStream({ text: 'Hel', compacted: 1 }), rows: leadRows });
  assert.equal(lines(live).length, 1);
  assert.equal(live.model().messages.at(-1).context_compacted !== undefined, true, 'the popover tail marks it');
  const both = harness({ messages: savedMessages().concat([said('a9', 'Done.', { turn_id: TURN, event_seq: 204, context_compacted: compacted(1) })]),
    stream: liveStream({ text: 'Hel', compacted: 1 }), rows: leadRows });
  assert.equal(lines(both).length, 1, 'the saved event and the live one are the same event');
  assert.equal(both.model().messages.filter((m) => m.context_compacted).length, 1, 'one in the popover too');
});

// ------------------------------------------------------------ row 221, wave 2: Jenny's line under her words
const lineOf = (over = {}) => { const h = harness({ rows: leadRows, ...over }); h.s.popTurn = over.pop || ''; return { h, dom: parse(h.log() + h.live()) }; };

test('a running turn has one live line: dot, words, time, Stop and Details; Stop only for whoever may stop it', () => {
  const live = (over) => parse(lineOf({ messages: [user('u1', 'Hi', { turn_id: TURN })], stream: liveStream(), ...over }).h.live());
  const dom = live({});
  const line = dom.querySelector('.team-live-line[data-state="live"]:not([role])'); // its clock ticks: the announcer speaks, not the line
  assert.deepEqual([...line.children].map((el) => el.className.split(' ')[0]), ['status-dot', 'team-live-line__label', 'team-live-line__time', 'team-icon-btn', 'team-steps__more']);
  assert.deepEqual([line.querySelector('.team-live-line__label').textContent, line.querySelector('.team-live-line__time').textContent], ['Thinking…', '20s']);
  assert.equal(line.querySelector('[data-project-action="stop"]').getAttribute('aria-label'), 'Stop this turn');
  const more = line.querySelector('.team-steps__more[data-project-action="turn-open"]');
  assert.deepEqual([more.textContent.trim(), more.getAttribute('aria-expanded'), more.getAttribute('aria-controls'), more.dataset.turnId], ['Details', 'false', 'teamTurnPop', TURN]);
  assert.equal(dom.querySelector('.team-turn-line'), null, 'no heading line without steps');
  assert.equal(live({ drive: false }).querySelector('[data-project-action="stop"]'), null);
  const open = lineOf({ messages: [user('u1', 'Hi', { turn_id: TURN })], stream: liveStream(), pop: TURN }).dom.querySelector('.team-steps__more');
  assert.deepEqual([open.textContent.trim(), open.getAttribute('aria-expanded')], ['Hide details', 'true'], 'while this turn\u2019s panel is open');
  const tool = parse(lineOf({ messages: [user('u1', 'Hi', { turn_id: TURN })], stream: liveStream({ tools: [{ id: 'c', name: HOSTILE, state: 'running' }] }) }).h.live());
  assert.deepEqual([tool.querySelector('img'), tool.querySelector('.team-live-line__label').textContent.includes('\u202e')], [null, false], 'a hostile tool name is cleaned and escaped');
});

test('a turn waiting on a person says so on its live line, with no clock; a stopped one has no Send again', () => {
  const waiting = [{ approval_id: 'a1', tool_name: 'write_file', summary: 'Write README.md.' }];
  const asks = lineOf({ messages: [user('u1', 'Hi', { turn_id: TURN })], stream: liveStream(), waiting }).dom.querySelector('.team-live-line[data-state="asks"]');
  assert.equal(asks.querySelector('.team-live-line__label').textContent, 'Waiting for approval \u00b7 Write README.md');
  assert.equal(asks.querySelector('.team-live-line__time'), null);
  const stopped = lineOf({ messages: [user('u1', 'Hi', { turn_id: TURN }), said('a1', '', { turn_id: TURN, status: 'cancelled' })] }).dom;
  assert.equal(stopped.querySelector('.team-live-line[data-state="stopped"] .team-live-line__label').textContent, 'Stopped before Jenny answered');
  assert.equal(stopped.querySelector('[data-project-action="send-again"]'), null);
  assert.ok(stopped.querySelector('.team-live-line .team-steps__more'), 'Details sits on the live line when there is no heading line');
});

test('a failed turn offers Send again to its prompter only, while they may drive', () => {
  const messages = failedTurn({ error_code: 'timeout' });
  const again = (over) => lineOf({ messages, ...over }).dom.querySelector('.team-live-line [data-project-action="send-again"]');
  assert.equal(again({}).dataset.turnId, TURN);
  assert.equal(again({ drive: false }), null);
  assert.equal(again({ names: { member_maya: 'Maya' }, messages: [user('u1', 'Hi', { turn_id: TURN, author: { kind: 'member', member_id: 'member_lena' } }), messages[1]] }), null);
});

test('a settled turn without steps says its finished words and Details on one line, and has no live line', () => {
  const dom = lineOf({ messages: [user('u1', 'Hi', { turn_id: TURN }), said('a1', 'Done it.', { turn_id: TURN, finalized_at: at(12) })] }).dom;
  const line = dom.querySelector('.team-turn-line');
  assert.deepEqual([...line.children].map((el) => el.className), ['team-turn-state', 'team-steps__more']);
  assert.equal(line.querySelector('.team-turn-state').textContent, 'Thought for 12s');
  assert.equal(line.querySelector('.team-steps__more').textContent.trim(), 'Details');
  assert.equal(dom.querySelector('.team-live-line'), null);
});

test('a turn with steps: the heading folds its lines, Details sits beside it; a running turn uses a compact single live heading collapsed by default', () => {
  const settled = lineOf();
  const head = settled.dom.querySelector('.team-turn-line > button.team-steps__head[data-project-action="steps-toggle"]');
  assert.deepEqual([head.getAttribute('aria-expanded'), head.dataset.turnId, head.textContent.trim().length > 0], ['false', TURN, true]);
  assert.equal(head.nextElementSibling.className.split(' ')[0], 'team-steps__more', 'Details follows the heading');
  assert.deepEqual([settled.dom.querySelector('.team-turn-state'), settled.dom.querySelector('.team-live-line')], [null, null], 'the heading replaces the finished words; no live line');
  assert.equal(head.getAttribute('aria-controls'), settled.dom.querySelector('.team-steps__body[hidden]').id);
  settled.h.channel.fold(TURN, true);
  const opened = parse(settled.h.log());
  assert.equal(opened.querySelector('.team-steps__head').getAttribute('aria-expanded'), 'true');
  const step = opened.querySelector('.team-steps__body:not([hidden]) .team-step .tool-call-row-header > button.tool-call-row-toggle[data-project-action="turn-step"]');
  assert.deepEqual([step.dataset.turnId, step.dataset.stepId, step.querySelector('.tool-call-name').textContent, step.querySelector('.team-step__path').textContent], [TURN, 'call_u', 'Read', 'index.html']);
  const running = lineOf({ stream: liveStream({ tools: [{ id: 'call_u', name: 'read_file', state: 'running' }] }) }).dom;
  assert.equal(running.querySelector('.team-steps__head').getAttribute('aria-expanded'), 'false', 'running turn starts compact/collapsed (D2 A)');
  assert.ok(running.querySelector('.team-turn-line--live[data-state="live"]'), 'single compact live work heading');
  assert.equal(running.querySelector('.team-live-line'), null, 'no duplicate status bar while running tools');
});
