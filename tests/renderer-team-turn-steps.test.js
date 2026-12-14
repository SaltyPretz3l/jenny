'use strict';

// new-test-file: renderer-team-turn-steps.js is a new module (row 221, conversation C4 to C6): Jenny's steps in her
// own turn. The first half reads the module alone; the second mounts the conversation (the heading, "Details", a
// step's click, the live line, the panel's one waiting line, and the side the panel shares with Files).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const steps = require('../renderer/team/renderer-team-turn-steps');
const { toLocalMessages } = require('../renderer/team/renderer-team-turn-pop');
const adapter = require('../renderer/team/renderer-team-turn-adapter');
const toolRows = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const { S1, DOT, MAYA, LENA, message, approval, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');

globalThis.inventory = { ...(globalThis.inventory || {}), actionButton: require('../renderer/inventory/action-button') };

const TURN = 'turn_1';
const KEY = 'team-proj-1-conv-1';
const HOSTILE = '<img src=x onerror=alert(1)>';
const page = () => new JSDOM('<!doctype html><body><div id="host"></div></body>').window.document;
const parse = (doc, html) => { const el = doc.createElement('div'); el.innerHTML = html; return el; };
const use = (id, name, input, over = {}) => ({ id, role: 'assistant', kind: 'tool_use', content: name, status: 'complete', turn_id: TURN,
  tool_call: { call_id: 'call_' + id, tool_name: name, input_json: JSON.stringify(input), status: 'complete', ...over } });
const result = (id, name, over = {}) => ({ id: id + '_r', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: TURN,
  tool_result: { call_id: 'call_' + id, tool_name: name, output_text: 'ok', is_error: false, duration_ms: 12, ...over } });
const read = (doc, host, over = {}) => steps.read({ messages: toLocalMessages(host), doc, sessionKey: KEY, turnId: TURN, ...over });

// ------------------------------------------------------------------ the module alone

test('read: one line per step through the panel\'s chain: the verb, the file as text, no body, no caret, nothing of the row\'s toggle', () => {
  const doc = page();
  const model = read(doc, [use('t1', 'write_file', { file_path: 'Cargo.toml', content: 'a\nb\n' }), result('t1', 'write_file'), use('t2', 'read_file', { path: 'src/main.rs' }), result('t2', 'read_file'),
    { id: 'a1', role: 'assistant', content: 'Done.', status: 'complete', turn_id: TURN }]);
  assert.equal(model.count, 2, 'only the tool steps');
  assert.match(model.sentence, /\S/, 'Local Chat\'s words for the run');
  assert.deepEqual(model.rows.map((row) => row.id), ['call_t1', 'call_t2']);
  const out = steps.workHtml(model, { turnId: TURN, open: true, bodyId: 'steps-1' });
  const body = parse(doc, out.body).firstElementChild;
  assert.equal(body.id, 'steps-1');
  assert.equal(body.hidden, false);
  const lines = [...body.querySelectorAll('.team-step')];
  assert.deepEqual(lines.map((line) => [line.querySelector('.tool-call-name').textContent, line.querySelector('.team-step__path').textContent]), [['Write', 'Cargo.toml'], ['Read', 'src/main.rs']]);
  for (const line of lines) {
    const button = line.querySelector('.tool-call-row-header > button.tool-call-row-toggle');
    assert.deepEqual([button.dataset.projectAction, button.dataset.turnId], ['turn-step', TURN], 'a real button that opens the panel at its step');
    assert.equal(line.querySelector('.tool-call-name').nextElementSibling.className, 'team-step__path', 'the name follows the verb');
  }
  assert.deepEqual(lines.map((line) => line.querySelector('button').dataset.stepId), ['call_t1', 'call_t2']);
  assert.equal(body.querySelector('.tool-call-row-body, .tool-call-disclosure, [data-tool-row-key], [data-tool-row-toggle], [aria-controls], [role="button"], a, [href], [tabindex]'), null);
});

test('read: hostile names, paths and output make no element or attribute, and no affordance of the local chat survives', () => {
  const doc = page();
  const model = read(doc, [use('t1', 'write_file', { file_path: 'src/' + HOSTILE + '.js', content: HOSTILE }), result('t1', 'write_file', { output_text: HOSTILE,
    metadata: { path: 'C:/secret/' + HOSTILE, row_summary: HOSTILE }, generated_artifacts: [{ artifact_id: 'art-1', artifact_kind: 'document', title: HOSTILE }] }),
  use('t2', HOSTILE, { path: 'x' }), result('t2', HOSTILE)]);
  assert.equal(model.count, 2);
  const out = steps.workHtml(model, { turnId: HOSTILE, open: true, bodyId: HOSTILE, notes: new Map([['call_t1', steps.noteHtml({ decision: 'allowed', name: HOSTILE, time: HOSTILE })]]) });
  const holder = parse(doc, out.html + out.body);
  assert.equal(holder.querySelector('img, script, a, [onerror], [href], [src]'), null);
  assert.equal(holder.querySelector('[data-chat-path], .tool-path-chip, .chat-inline-path, .chat-path-more, .inv-artifact-card, [data-artifact-id], [data-inv-artifact-action], [data-inv-error-action], [data-tool-row-key]'), null);
  assert.match(holder.querySelector('.team-step__path').textContent, /<img src=x onerror=alert\(1\)>\.js$/, 'the path is text');
  assert.match(holder.querySelector('.tool-call-approval-note').textContent, /Allowed by <img src=x onerror=alert\(1\)> · <img/);
  assert.equal(holder.querySelector('.team-steps__head').dataset.turnId, HOSTILE, 'an id is an attribute value, never markup');
  assert.doesNotMatch(holder.textContent, /secret/, 'a result\'s metadata never reaches a line');
});

test('read: nothing to draw is the empty model; a line keeps no lazy details in the local chat\'s store', () => {
  const doc = page();
  for (const model of [read(doc, []), read(doc, [{ id: 'a1', role: 'assistant', content: 'Hi', status: 'complete', turn_id: TURN }]), steps.read({ messages: toLocalMessages([use('t1', 'read_file', { path: 'a' })]), doc: null, sessionKey: KEY, turnId: TURN })]) {
    assert.deepEqual([model.count, model.sentence, model.rows.length], [0, '', 0]);
    assert.deepEqual(steps.workHtml(model, { turnId: TURN, open: true }), { html: '', body: '' });
  }
  // The same turn drawn by the panel's builder registers a context per row; the lines' own keys hold none after `read`.
  const pop = require('../renderer/team/renderer-team-turn-pop');
  const local = toLocalMessages([use('t9', 'read_file', { path: 'a.txt' }), result('t9', 'read_file')]);
  const holder = parse(doc, pop.turnBodyHtml({ messages: local, doc, sessionKey: KEY + '|steps', turnId: TURN }));
  const rowKey = holder.querySelector('[data-tool-row-key]').getAttribute('data-tool-row-key');
  assert.equal(toolRows.materializeToolRowDetails(rowKey).ok, true, 'the panel\'s builder keeps one');
  steps.read({ messages: local, doc, sessionKey: KEY, turnId: TURN });
  assert.equal(toolRows.materializeToolRowDetails(rowKey).reason, 'missing_render_context', 'a line never registers one');
});

test('read: a running tool with no saved row yet is a line; the turn\'s live flag reaches the chain', () => {
  const doc = page();
  const saved = toLocalMessages([use('t1', 'read_file', { path: 'a.txt' }), result('t1', 'read_file')]);
  const live = adapter.liveToolMessages([{ id: 'call_t1', name: 'read_file', state: 'done' }, { id: 'call_live', name: 'write_file', state: 'running' }], ['call_t1'], TURN, adapter.nextEventSeq(saved));
  const model = steps.read({ messages: saved.concat(live), doc, sessionKey: KEY, turnId: TURN, live: true });
  assert.deepEqual(model.rows.map((row) => [row.id, row.status]), [['call_t1', model.rows[0].status], ['call_live', 'running']]);
  assert.equal(model.notRun, null, 'a running step is not one that did not run');
});

test('workHtml: the heading is a button with aria-expanded; folded it adds the approvals, open the notes stand on their steps', () => {
  const doc = page();
  const model = read(doc, [use('t1', 'write_file', { file_path: 'a.md', content: 'x' }), result('t1', 'write_file'), use('t2', 'write_file', { file_path: 'b.md', content: 'y' }), result('t2', 'write_file'),
    use('t3', 'read_file', { path: 'c.md' }), result('t3', 'read_file')]);
  const notes = new Map([['call_t1', steps.noteHtml({ decision: 'allowed', name: 'You', time: '2:07 PM' })], ['call_t2', steps.noteHtml({ decision: 'denied', name: 'Maya', time: '2:08 PM' })]]);
  const folded = steps.workHtml(model, { turnId: TURN, open: false, notes, bodyId: 'b1' });
  const head = parse(doc, folded.html).firstElementChild;
  assert.deepEqual([head.tagName, head.getAttribute('aria-expanded'), head.getAttribute('aria-controls'), head.dataset.projectAction, head.dataset.turnId], ['BUTTON', 'false', 'b1', 'steps-toggle', TURN]);
  assert.equal(head.firstElementChild.textContent, model.sentence);
  assert.match(head.querySelector('.team-steps__counts').textContent, /· 1 approved$/, 'a denial is not an approval');
  const shut = parse(doc, folded.body).firstElementChild;
  assert.deepEqual([shut.hidden, shut.children.length], [true, 0], 'folded, no line is built');
  const open = steps.workHtml(model, { turnId: TURN, open: true, notes, bodyId: 'b1' });
  assert.equal(parse(doc, open.html).firstElementChild.getAttribute('aria-expanded'), 'true');
  assert.doesNotMatch(open.html, /approved/, 'open, each step says its own');
  const lines = [...parse(doc, open.body).querySelectorAll('.team-step')];
  assert.deepEqual(lines.map((line) => (line.querySelector('.tool-call-approval-note') || { textContent: '' }).textContent), ['✓ Allowed by You · 2:07 PM', 'Denied by Maya · 2:08 PM', '']);
  assert.deepEqual(lines.slice(0, 2).map((line) => line.querySelector('.tool-call-approval-note').getAttribute('data-approval-decision')), ['allowed', 'denied']);
  assert.ok(lines[0].querySelector('.tool-call-status-cluster > .tool-call-approval-note:first-child'), 'the note closes the row, before the status');
  // A member's name is text wherever it lands: "$" patterns in it are not a replacement's.
  const odd = '$`A$&$\'$$';
  const named = parse(doc, steps.workHtml(model, { turnId: TURN, open: true, notes: new Map([['call_t3', steps.noteHtml({ decision: 'allowed', name: odd, time: '2:09 PM' })]]) }).body);
  assert.deepEqual([named.querySelectorAll('.tool-call-approval-note').length, named.querySelector('.tool-call-approval-note').textContent, named.querySelectorAll('.status-dot').length],
    [1, '✓ Allowed by ' + odd + ' · 2:09 PM', lines.reduce((sum, line) => sum + line.querySelectorAll('.status-dot').length, 0)]);
});

test('a turn\'s lines carry a keep token; the channel\'s patch leaves a node alone while its token stays', () => {
  const doc = page();
  const model = read(doc, [use('t1', 'read_file', { path: 'a.md' }), result('t1', 'read_file')]);
  assert.equal(parse(doc, steps.workHtml(model, { turnId: TURN, open: true, keep: 7 }).body).firstElementChild.getAttribute('data-keep'), '7');
  assert.equal(parse(doc, steps.workHtml(model, { turnId: TURN, open: true }).body).firstElementChild.hasAttribute('data-keep'), false);
  const { patch } = require('../renderer/team/renderer-team-project-channel');
  const host = doc.getElementById('host');
  host.innerHTML = '<div data-keep="1"><b>old</b></div><p>a</p>';
  const kept = host.querySelector('b');
  patch(host, '<div data-keep="1" class="x"><b>new</b></div><p>b</p>');
  assert.deepEqual([host.firstElementChild.className, host.querySelector('b'), kept.textContent, host.querySelector('p').textContent], ['x', kept, 'old', 'b'], 'its own attributes follow, its children stand');
  patch(host, '<div data-keep="2"><b>new</b></div><p>b</p>');
  assert.equal(host.querySelector('b').textContent, 'new', 'another token: synced as ever');
});

test('the small builders: Details, the live line by state, the panel\'s waiting line', () => {
  const doc = page();
  const details = (over) => parse(doc, steps.detailsHtml({ turnId: TURN, popId: 'p1', ...over })).firstElementChild;
  assert.deepEqual([details({}).textContent, details({}).getAttribute('aria-expanded'), details({}).getAttribute('aria-controls'), details({}).dataset.projectAction], ['Details', 'false', 'p1', 'turn-open']);
  assert.deepEqual([details({ pane: true }).textContent, details({ pane: true }).getAttribute('aria-expanded')], ['Hide details', 'true']);
  const line = (over) => parse(doc, steps.liveLineHtml(over)).firstElementChild;
  const live = line({ state: 'live', label: 'Thinking…', elapsed: '12s', canStop: true });
  assert.deepEqual([live.dataset.state, live.getAttribute('role'), live.querySelector('.team-live-line__label').textContent, live.querySelector('.team-live-line__time').textContent], ['live', null, 'Thinking…', '12s'],
    'not a live region: its clock would be read out each second');
  assert.ok(live.querySelector('.status-dot--active') && live.querySelector('.shimmer-active'));
  assert.equal(live.querySelector('[data-project-action="stop"]').getAttribute('aria-label'), 'Stop this turn');
  const asks = line({ state: 'asks', label: 'Waiting for approval · Write README.md' });
  assert.ok(asks.querySelector('.status-dot--pending'));
  assert.deepEqual([asks.querySelector('.team-live-line__time'), asks.querySelector('[data-project-action="stop"]'), asks.querySelector('.shimmer-active')], [null, null, null]);
  const failed = line({ state: 'failed', label: HOSTILE, tail: '<button type="button" id="again">Send again</button>' });
  assert.deepEqual([failed.getAttribute('role'), failed.querySelector('img'), failed.querySelector('.team-live-line__label').textContent], [null, null, HOSTILE]);
  assert.ok(failed.querySelector('.status-dot--error') && failed.querySelector('#again'), 'the tail is the caller\'s own markup');
  assert.ok(line({ state: 'stopped', label: 'Stopped' }).querySelector('.status-dot--muted'));
  const waits = parse(doc, steps.waitsHtml('Write ' + HOSTILE + '.')).firstElementChild;
  assert.deepEqual([waits.className, waits.getAttribute('role'), waits.querySelector('img')], ['team-pop-waits', 'status', null]);
  assert.equal(waits.textContent, 'Waiting for approval · Write ' + HOSTILE + '. Answer it above the message box.');
});

test('applyNotes: a note is the last child of its row\'s header; a changed one replaces it, an unwanted one goes, an equal one keeps its node', () => {
  const doc = page();
  const host = doc.getElementById('host');
  host.innerHTML = ['call_a', 'call_b'].map((id) => '<div class="tool-call-row" data-tool-call-id="' + id + '"><div class="tool-call-row-header"><div class="tool-call-row-toggle"></div><span>a.md</span></div><div class="tool-call-row-body"></div></div>').join('');
  const note = (name) => steps.noteHtml({ decision: 'allowed', name, time: '2:07 PM' });
  const noteOf = (id) => host.querySelector('[data-tool-call-id="' + id + '"] > .tool-call-row-header > .tool-call-approval-note[data-team-note]:last-child');
  steps.applyNotes(host, new Map([['call_a', note('You')]]));
  assert.equal(noteOf('call_a').textContent, '✓ Allowed by You · 2:07 PM');
  assert.equal(noteOf('call_b'), null);
  const kept = noteOf('call_a');
  steps.applyNotes(host, new Map([['call_a', note('You')]]));
  assert.equal(noteOf('call_a'), kept, 'the same note is left alone');
  steps.applyNotes(host, new Map([['call_a', note('Maya')], ['call_b', note('You')]]));
  assert.deepEqual([noteOf('call_a').textContent, host.querySelectorAll('[data-tool-call-id="call_a"] .tool-call-approval-note').length], ['✓ Allowed by Maya · 2:07 PM', 1]);
  assert.ok(noteOf('call_b'));
  steps.applyNotes(host, null);
  assert.equal(host.querySelector('.tool-call-approval-note'), null);
  assert.equal(steps.applyNotes(null, new Map()), undefined, 'no root, nothing to do');
});

// ------------------------------------------------------------------ in the conversation

const ask = (id, turn, by = DOT) => message(id, 'user', 'Write it', { author: { kind: 'member', member_id: by }, turn_id: turn });
const tool = (id, turn, name, path) => message(id, 'assistant', name, { kind: 'tool_use', turn_id: turn, tool_call: { call_id: 'call_' + id, tool_name: name, input_json: JSON.stringify({ path, file_path: path }), status: 'complete' } });
const said = (id, turn, text) => message(id, 'assistant', text, { kind: undefined, turn_id: turn });
const receipt = (over) => ({ seq: 1, session_id: S1, outcome: 'allowed', tool_name: 'write_file', approver_member_id: MAYA, prompter_member_id: DOT, decided_at: '2026-11-12T10:32:00.000Z', ...over });
const settled = (over = {}) => ({ ok: true, snapshot: snapshot({ messages: [ask('u1', 'turn_1'), tool('t1', 'turn_1', 'write_file', 'README.md'), tool('t2', 'turn_1', 'read_file', 'src/app.js'), said('a1', 'turn_1', 'Wrote it.'),
  ask('u2', 'turn_2'), said('a2', 'turn_2', 'Nothing to do.')], receipts: [receipt({ call_id: 'call_t1' }), receipt({ seq: 2, outcome: 'answered', call_id: 'call_t2', approver_member_id: LENA })], ...over }) });
const rowOf = (m, turn) => m.q('.team-msg[data-turn-id="' + turn + '"]');
const head = (m, turn = 'turn_1') => rowOf(m, turn).querySelector('.team-steps__head');
const details = (m, turn = 'turn_1') => rowOf(m, turn).querySelector('.team-steps__more');
const lines = (m, turn = 'turn_1') => [...rowOf(m, turn).querySelectorAll('.team-steps__body .team-step')];
const panel = (m) => m.q('.team-turn-pop');
const key = (m, el, name) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const active = (m) => m.root.ownerDocument.activeElement;

test('a turn that spoke, worked and spoke again shows both answers in its row, in order, above its steps', async (t) => {
  const m = mount(t, { open: settled({ messages: [ask('u1', 'turn_1'), said('a0', 'turn_1', 'Let me look first.'), tool('t1', 'turn_1', 'read_file', 'src/app.js'), said('a1', 'turn_1', 'It says hello.')], receipts: [] }) });
  await flush();
  const row = rowOf(m, 'turn_1');
  assert.match(row.querySelector('.team-msg__text').textContent, /Let me look first\.\s+It says hello\./);
  assert.equal(row.querySelectorAll('.team-msg__text').length, 1);
  assert.ok(row.querySelector('.team-msg__text').compareDocumentPosition(head(m)) & m.window.Node.DOCUMENT_POSITION_FOLLOWING, 'her work stays under her words');
  assert.equal(row.querySelector('[data-project-action="copy"]').dataset.messageId, 'a1', 'copy is asked by her last saved words');
});

test('row 221 C4: the heading toggles the steps and carries aria-expanded; folded it says "· 1 approved"; a turn with no steps says how it ended', async (t) => {
  const m = mount(t, { open: settled() });
  await flush();
  assert.equal(m.q('.team-turn-chip'), null, 'the chip is gone');
  assert.deepEqual([head(m).getAttribute('aria-expanded'), lines(m).length], ['false', 0], 'a settled turn is folded');
  assert.match(head(m).textContent, /· 1 approved$/);
  assert.equal(rowOf(m, 'turn_1').querySelector('.team-steps__body').id, head(m).getAttribute('aria-controls'));
  assert.deepEqual([...rowOf(m, 'turn_1').querySelector('.team-msg__body').children].map((el) => el.className.split(' ')[0]).slice(1, 4), ['team-msg__text', 'team-turn-line', 'team-steps__body'], 'her words, then her work');
  const other = rowOf(m, 'turn_2');
  head(m).click();
  assert.deepEqual([head(m).getAttribute('aria-expanded'), lines(m).length], ['true', 2]);
  assert.equal(rowOf(m, 'turn_2'), other, 'a fold patches the log in place: the other rows keep their nodes');
  assert.doesNotMatch(head(m).textContent, /approved/);
  assert.match(lines(m)[0].querySelector('.tool-call-approval-note').textContent, /^✓ Allowed by Maya · \d/, 'the answer stands on its step, with who and when');
  // An answered question stands on its step too, is no approval (the folded heading counted one), and leaves no line under the turn.
  const answer = lines(m)[1].querySelector('.tool-call-approval-note');
  assert.match(answer.textContent, /^✓ Answered by Lena · \d/);
  assert.equal(answer.hasAttribute('data-team-answered'), true);
  assert.equal(rowOf(m, 'turn_1').querySelector('.team-conv__receipts'), null);
  head(m).click();
  assert.deepEqual([head(m).getAttribute('aria-expanded'), lines(m).length], ['false', 0]);
  // No steps: the finished words as text, and Details all the same.
  assert.deepEqual([head(m, 'turn_2'), rowOf(m, 'turn_2').querySelector('.team-turn-state').textContent, details(m, 'turn_2').textContent], [null, 'Done', 'Details']);
  assert.equal(rowOf(m, 'turn_2').querySelector('.team-live-line'), null, 'a settled turn has no live line');
});

test('row 221 C5: "Details" and a click on a step open the panel at that step, beside the chat; Escape and the × close it and return focus to "Details"', async (t) => {
  const m = mount(t, { open: settled() });
  await flush();
  const conv = m.q('.team-conv');
  assert.equal(m.q('.team-turn-pop-host').parentElement, conv, 'the panel is a column of the conversation, not a box over the chat');
  assert.deepEqual([conv.hasAttribute('data-work'), panel(m)], [false, null], 'the panel opens only when asked');
  details(m).click();
  assert.ok(panel(m) && conv.hasAttribute('data-work'));
  assert.deepEqual([details(m).textContent, details(m).getAttribute('aria-expanded'), details(m).getAttribute('aria-controls')], ['Hide details', 'true', panel(m).id]);
  assert.ok(panel(m).contains(active(m)), 'the focus moves into the panel');
  assert.equal(panel(m).querySelector('.tool-call-row[data-expanded="true"]'), null, 'from Details no step is opened');
  assert.match(panel(m).querySelector('[data-tool-call-id="call_t1"] > .tool-call-row-header > .tool-call-approval-note[data-team-note]').textContent, /^✓ Allowed by Maya · \d/, 'the note is on the panel\'s row too');
  key(m, active(m), 'Escape');
  assert.deepEqual([panel(m), conv.hasAttribute('data-work'), active(m)], [null, false, details(m)]);
  assert.equal(details(m).textContent, 'Details');
  // A step's line opens the panel at that step; a row toggled in the panel keeps its note.
  head(m).click();
  lines(m)[1].querySelector('button').click();
  const opened = () => [...panel(m).querySelectorAll('.tool-call-row[data-expanded="true"]')].map((row) => row.getAttribute('data-tool-call-id'));
  assert.deepEqual(opened(), ['call_t2']);
  panel(m).querySelector('[data-tool-call-id="call_t1"] [data-tool-row-toggle]').click();
  assert.ok(panel(m).querySelector('[data-tool-call-id="call_t1"] .tool-call-approval-note[data-team-note]'), 'the panel draws its rows again and the note is still there');
  panel(m).querySelector('[data-pop-action="close"]').click();
  assert.deepEqual([panel(m), active(m)], [null, details(m)]);
  // "Hide details" closes it as well.
  details(m).click();
  details(m).click();
  assert.equal(panel(m), null);
});

test('row 221 C4/C5: a running turn opens its steps, says where it is on one live line, and the panel shows one waiting line, never the card', async (t) => {
  const waiting = { ok: true, snapshot: snapshot({ messages: [ask('u1', 'turn_1'), tool('t1', 'turn_1', 'write_file', 'Cargo.toml')], active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' },
    pending_approvals: [approval({ call_id: 'call_t9', tool_name: 'write_file', summary: 'Write README.md.', prompter_member_id: DOT })] }) };
  const m = mount(t, { open: waiting });
  await flush();
  const live = m.q('[data-conv-region="live"] .team-msg');
  assert.deepEqual([live.querySelector('.team-steps__head').getAttribute('aria-expanded'), live.querySelectorAll('.team-step').length], ['true', 1], 'the newest running turn is open');
  const line = live.querySelector('.team-live-line');
  assert.deepEqual([line.dataset.state, line.getAttribute('role'), line.querySelector('.team-live-line__label').textContent], ['asks', null, 'Waiting for approval · Write README.md']);
  assert.ok(line.querySelector('.status-dot--pending'));
  assert.equal(line.querySelector('.team-live-line__time'), null, 'a turn waiting on a person does not tick');
  assert.deepEqual([...live.querySelector('.team-msg__body').querySelectorAll('.team-turn-line, .team-steps__body, .team-live-line')].map((el) => el.className), ['team-turn-line', 'team-steps__body', 'team-live-line'], 'heading, steps, then the live line');
  assert.equal(live.querySelector('.tool-approval-block'), null, 'the card is in the dock, not the turn');
  assert.equal(m.root.querySelectorAll('.approval-dock .approval-gap-row').length, 1);
  live.querySelector('.team-steps__more').click();
  assert.equal(panel(m).querySelector('.tool-approval-block, .approval-gap-row, .tool-approve-btn'), null, 'the panel never draws the card');
  assert.equal(panel(m).querySelector('.team-pop-waits').textContent, 'Waiting for approval · Write README.md. Answer it above the message box.');
  // A tool the stream starts is a line at once, before any saved row.
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'tool_use', call_id: 'call_live', tool_name: 'read_file' } });
  m.frame();
  const rows = [...m.q('[data-conv-region="live"] .team-msg').querySelectorAll('.team-step')];
  assert.deepEqual(rows.map((row) => [row.querySelector('button').dataset.stepId, row.dataset.toolStatus]), [['call_t1', 'complete'], ['call_live', 'running']]);
});

test('row 221 C5: the panel and Files share the side: opening the panel says so (team:work-panel), and a file preview opening closes the panel', async (t) => {
  const m = mount(t, { open: settled() });
  await flush();
  const doc = m.root.ownerDocument;
  const heard = [];
  const onPanel = (event) => heard.push(event.detail);
  doc.addEventListener('team:work-panel', onPanel);
  t.after(() => doc.removeEventListener('team:work-panel', onPanel));
  details(m).click();
  assert.deepEqual(heard, [{ open: true }], 'the Team tab closes Files on this');
  m.q('[data-pop-action="next"]').click();
  assert.equal(heard.length, 1, 'stepping to another turn is not a second opening');
  m.root.dispatchEvent(new m.window.CustomEvent('team:file-preview', { bubbles: true, detail: { kind: 'project-files' } }));
  assert.deepEqual([panel(m), m.q('.team-conv').hasAttribute('data-work')], [null, false], 'Files took the side');
  assert.notEqual(active(m), details(m), 'the focus is left to Files');
  // A closed conversation listens no more: the event finds nothing to draw.
  details(m).click();
  const draws = { ...m.renders };
  m.conv.dispose();
  m.root.dispatchEvent(new m.window.CustomEvent('team:file-preview', { bubbles: true, detail: {} }));
  assert.deepEqual(m.renders, draws);
});

test('row 145 C8: a finished command names its mode or its changed files, a failed one says its exit, never the raw result', () => {
  const doc = page();
  const finished = (metadata, extra = {}) => {
    const model = read(doc, [use('c', 'run_command', { command: 'npm test' }), result('c', 'run_command', { output_text: JSON.stringify({ stdout: 'ok', stderr: '', exit_code: 0 }), metadata, ...extra })]);
    const line = parse(doc, steps.workHtml(model, { turnId: TURN, open: true }).body).querySelector('.team-step');
    return [line.querySelector('.tool-call-row-summary').textContent, (line.querySelector('.tool-call-failure-summary') || { textContent: '' }).textContent];
  };
  assert.equal(finished({ exit_code: 0, workspace: 'disposable_copy' })[0], 'Run npm test \u00b7 isolated copy, nothing kept');
  assert.equal(finished({ exit_code: 0, workspace: 'synced', changed_files: 0 })[0], 'Run npm test \u00b7 changed no files');
  assert.equal(finished({ exit_code: 0, workspace: 'synced', changed_files: 1 })[0], 'Run npm test \u00b7 changed 1 file');
  assert.equal(finished({ exit_code: 0, workspace: 'synced', changed_files: 3 })[0], 'Run npm test \u00b7 changed 3 files');
  assert.equal(finished({ exit_code: 0 })[0], 'Run npm test', 'no workspace known: just the command');
  assert.equal(finished({})[0], 'Run npm test');
  const failed = { is_error: true, output_text: JSON.stringify({ stdout: 'PASS a', stderr: 'FAIL b', exit_code: 1 }) };
  assert.deepEqual(finished({ exit_code: 1, workspace: 'disposable_copy' }, failed), ['Run npm test \u00b7 isolated copy, nothing kept', 'failed, exit 1']);
  const model = read(doc, [use('c', 'run_command', { command: 'npm test' }), result('c', 'run_command', { ...failed, metadata: { exit_code: 1 } })]);
  assert.equal(model.failed, 1, 'the heading keeps its failed count');
  assert.equal(model.rows[0].isError, true);
  assert.ok(!/stdout|FAIL b/.test(parse(doc, steps.workHtml(model, { turnId: TURN, open: true }).body).textContent), 'not the raw result');
  const timed = { is_error: true, output_text: JSON.stringify({ stdout: '', stderr: '', exit_code: 124, timed_out: true }) };
  const stepLine = (metadata, extra) => parse(doc, steps.workHtml(read(doc, [use('c', 'run_command', { command: 'npm test' }), result('c', 'run_command', { metadata, ...extra })]), { turnId: TURN, open: true }).body).querySelector('.team-step');
  assert.equal(stepLine({ exit_code: 124, timed_out: true }, timed).querySelector('.tool-call-status-label').textContent, 'Timed out', 'the host said it timed out: the status says so');
  assert.equal(finished({}, timed)[1], 'timed out', 'a result that says so and no metadata: the words, not the raw result');
  assert.equal(finished({}, { output_text: 'ok' })[0], 'Run npm test', 'a result the host sent as plain text');
});
