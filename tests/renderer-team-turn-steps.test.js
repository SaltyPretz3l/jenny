'use strict';

// new-test-file: renderer-team-turn-steps.js is a new module (row 221, conversation C4 to C6): Jenny's steps in her
// own turn. The first half reads the module alone; the second mounts the conversation (the heading, "Details", a
// step's click, the live line, the panel's one waiting line, and the side the panel shares with Files).

const test = require('node:test');
const assert = require('node:assert/strict');

const steps = require('../renderer/team/renderer-team-turn-steps');
const { toLocalMessages } = require('../renderer/team/renderer-team-turn-pop');
const adapter = require('../renderer/team/renderer-team-turn-adapter');
const { S1, DOT, MAYA, LENA, message, approval, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');

globalThis.inventory = { ...(globalThis.inventory || {}), actionButton: require('../renderer/inventory/action-button') };

const { TURN, page, parse, use, result, countDetailRegistrations } = require('./helpers/team-turn-fixtures');

const HOSTILE = '<img src=x onerror=alert(1)>';
const read = (doc, host, over = {}) => steps.read({ messages: toLocalMessages(host), turnId: TURN, ...over });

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

test('read: a write that waited for its approval and ran on a second stream is one step', () => {
  const doc = page();
  const input = { path: 'out/a.txt', content: 'x' };
  const model = read(doc, [use('t1', 'write_file', input, { status: 'pending_approval', approval_state: 'pending' }),
    { ...use('t1', 'write_file', input, { status: 'completed', approval_state: 'approved' }), id: 't1_resumed' }, result('t1', 'write_file')]);
  assert.deepEqual([model.count, model.rows.map((row) => row.status)], [1, ['completed']]);
});

test('read: nothing to draw is the empty model; a line keeps no lazy details in the local chat\'s store', () => {
  const doc = page();
  for (const model of [read(doc, []), read(doc, [{ id: 'a1', role: 'assistant', content: 'Hi', status: 'complete', turn_id: TURN }])]) {
    assert.deepEqual([model.count, model.sentence, model.rows.length], [0, '', 0]);
    assert.deepEqual(steps.workHtml(model, { turnId: TURN, open: true }), { html: '', body: '' });
  }
  // Row 249: the lines are data; no document is needed to read them.
  const pop = require('../renderer/team/renderer-team-turn-pop');
  assert.equal(steps.read({ messages: toLocalMessages([use('t1', 'read_file', { path: 'a' })]), turnId: TURN }).count, 1);
  // The panel's builder puts a context in the lazy-detail store per row; a line puts none.
  const local = toLocalMessages([use('t9', 'read_file', { path: 'a.txt' }), result('t9', 'read_file')]);
  assert.equal(countDetailRegistrations(() => pop.turnBodyHtml({ messages: local, doc, sessionKey: 'k', turnId: TURN })), 1, 'the probe sees the store');
  assert.equal(countDetailRegistrations(() => steps.read({ messages: local, turnId: TURN })), 0, 'a line never registers one');
});

test('read: a running tool with no saved row yet is a line; the turn\'s live flag reaches the chain', () => {
  const doc = page();
  const saved = toLocalMessages([use('t1', 'read_file', { path: 'a.txt' }), result('t1', 'read_file')]);
  const live = adapter.liveToolMessages([{ id: 'call_t1', name: 'read_file', state: 'done' }, { id: 'call_live', name: 'write_file', state: 'running' }], ['call_t1'], TURN, adapter.nextEventSeq(saved));
  const model = steps.read({ messages: saved.concat(live), turnId: TURN, live: true });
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
  assert.equal(head.querySelectorAll(':scope > .inv-disclosure-chevron').length, 1, 'one shared chevron, a direct child of the head that carries aria-expanded');
  assert.equal(head.querySelector('svg'), null, 'no private SVG chevron');
  assert.match(head.querySelector('.team-steps__counts').textContent, /· 1 approved$/, 'a denial is not an approval');
  const shut = parse(doc, folded.body).firstElementChild;
  assert.deepEqual([shut.hidden, shut.children.length], [true, 0], 'folded, no line is built');
  const open = steps.workHtml(model, { turnId: TURN, open: true, notes, bodyId: 'b1' });
  assert.equal(parse(doc, open.html).firstElementChild.getAttribute('aria-expanded'), 'true');
  assert.doesNotMatch(open.html, /approved/, 'open, each step says its own');
  const lines = [...parse(doc, open.body).querySelectorAll('.team-step')];
  assert.deepEqual(lines.map((line) => (line.querySelector('.tool-call-approval-note') || { textContent: '' }).textContent), ['✓ Allowed by You · 2:07 PM', 'Denied by Maya · 2:08 PM', '']);
  assert.deepEqual(lines.slice(0, 2).map((line) => line.querySelector('.tool-call-approval-note').getAttribute('data-approval-decision')), ['allowed', 'denied']);
  // Local's cluster order (28d3d9f9c): line counts, then the affordance slot the note takes, then the status.
  assert.ok(lines[0].querySelector('.tool-call-status-cluster > .tool-call-line-counts + .tool-call-approval-note'), 'the note closes the row, after the counts and before the status');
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

test('a turn that spoke, worked and spoke again places work above the answer and tucks pre-tool lead-in inside steps (D1 A, D3 B)', async (t) => {
  const m = mount(t, { open: settled({ messages: [ask('u1', 'turn_1'), said('a0', 'turn_1', 'Let me look first.'), tool('t1', 'turn_1', 'read_file', 'src/app.js'), said('a1', 'turn_1', 'It says hello.')], receipts: [] }) });
  await flush();
  const row = rowOf(m, 'turn_1');
  assert.match(row.querySelector('.team-msg__text').textContent, /It says hello\./);
  assert.doesNotMatch(row.querySelector('.team-msg__text').textContent, /Let me look first\./, 'lead-in tucked out of final answer');
  assert.equal(row.querySelectorAll('.team-msg__text').length, 1);
  assert.ok(head(m).compareDocumentPosition(row.querySelector('.team-msg__text')) & m.window.Node.DOCUMENT_POSITION_FOLLOWING, 'work sits chronologically above her final answer');
  assert.match(head(m).textContent, /· 1 note/, 'heading notes the tucked lead-in');
  head(m).click();
  assert.match(row.querySelector('.team-steps__body > .team-steps__lead-note').textContent, /Let me look first\./, 'tucked lead-in revealed at top of expanded steps');
  assert.equal(row.querySelector('[data-project-action="copy"]').dataset.messageId, 'a1', 'copy is asked by her last saved words');
});

test('row 221 C4: the heading toggles the steps and carries aria-expanded; folded it says "· 1 approved"; a turn with no steps says how it ended', async (t) => {
  const m = mount(t, { open: settled() });
  await flush();
  assert.equal(m.q('.team-turn-chip'), null, 'the chip is gone');
  assert.deepEqual([head(m).getAttribute('aria-expanded'), lines(m).length], ['false', 0], 'a settled turn is folded');
  assert.match(head(m).textContent, /· 1 approved$/);
  assert.equal(rowOf(m, 'turn_1').querySelector('.team-steps__body').id, head(m).getAttribute('aria-controls'));
  assert.deepEqual([...rowOf(m, 'turn_1').querySelector('.team-msg__body').children].map((el) => el.className.split(' ')[0]).slice(1, 3), ['team-work-block', 'team-msg__text'], 'her work above, then her answer (D1 A)');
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

test('a call answered while it waited, that never ran, says how it ended on its step and in the panel, not "Awaiting approval"', async (t) => {
  const waits = (id, turn) => { const m = tool(id, turn, 'write_file', id + '.txt'); return { ...m, tool_call: { ...m.tool_call, status: 'pending_approval' } }; };
  const m = mount(t, { open: settled({ messages: [ask('u1', 'turn_1'), waits('t1', 'turn_1'), ask('u2', 'turn_2'), waits('t2', 'turn_2'), ask('u3', 'turn_3'), waits('t3', 'turn_3'), said('a3', 'turn_3', 'Later.')],
    receipts: [receipt({ call_id: 'call_t1', outcome: 'declined' }), receipt({ seq: 2, call_id: 'call_t2', outcome: 'changed' }), receipt({ seq: 3, call_id: 'call_t3' })] }) });
  await flush();
  for (const turn of ['turn_1', 'turn_2', 'turn_3']) head(m, turn).click();
  assert.deepEqual(['turn_1', 'turn_2', 'turn_3'].map((turn) => lines(m, turn)[0].dataset.toolStatus), ['denied', 'cancelled', 'awaiting_approval'], 'an Allow still on its way settles nothing');
  assert.match(lines(m, 'turn_1')[0].textContent, /Denied by Maya/);
  assert.doesNotMatch(lines(m, 'turn_1')[0].textContent, /Awaiting/);
  details(m, 'turn_1').click();
  assert.doesNotMatch(panel(m).textContent, /Awaiting approval/);
  assert.match(panel(m).querySelector('[data-tool-call-id="call_t1"]').textContent, /Denied/);
});

test('row 221 C5 / row 249 D2: "Details" and a click on a step open the panel at that step, beside the chat; Escape and the × return focus to who opened it', async (t) => {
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
  assert.deepEqual([panel(m), active(m)], [null, lines(m)[1].querySelector('button')], 'row 249 D2: back to the step line that opened it');
  lines(m)[0].querySelector('button').click();
  key(m, active(m), 'Escape');
  assert.deepEqual([panel(m), active(m)], [null, lines(m)[0].querySelector('button')], 'Escape too');
  // Steps folded while the panel is open: the line is gone, so "Details" takes the focus.
  lines(m)[0].querySelector('button').click();
  head(m).click();
  assert.equal(lines(m).length, 0);
  key(m, panel(m).querySelector('[data-pop-action="close"]'), 'Escape');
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
  assert.deepEqual([live.querySelector('.team-steps__head').getAttribute('aria-expanded'), live.querySelectorAll('.team-step').length], ['false', 0], 'running turn starts compact/folded (D2 A)');
  live.querySelector('.team-steps__head').click();
  assert.deepEqual([live.querySelector('.team-steps__head').getAttribute('aria-expanded'), live.querySelectorAll('.team-step').length], ['true', 1], 'clicking expands inline steps');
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

// A "Reply in thread" control outside the log (a stand-in for any opener of another tab): a log redraw would disconnect
// one inside it, and a stale opener only takes the focus while it is connected (row 249 review N4).
const threadFrom = (m) => {
  const reply = m.root.ownerDocument.createElement('button');
  Object.assign(reply.dataset, { projectAction: 'thread-reply', rootId: 'u1', rootKind: 'turn' });
  m.root.append(reply);
  reply.click();
  assert.equal(m.q('[data-col-pane="thread"]').hidden, false, 'the thread tab opened from it');
  return reply;
};
const stripWork = (m) => m.q('[data-col-part="strip"] .inv-segmented-option[data-value="work"]');

test('row 249 D2: a control a thread tab was opened from is not where Escape on the work panel sends the focus', async (t) => {
  const m = mount(t, { open: settled() });
  await flush();
  threadFrom(m);
  details(m).click();
  assert.ok(panel(m), 'Details opened the work panel');
  key(m, active(m), 'Escape');
  assert.deepEqual([panel(m), active(m)], [null, details(m)], 'opened from Details: back to Details, never to the stale opener');
});

test('row 249 D2 (review F10, N3): Work picked on the strip, or a later turn by "next", after a thread tab sends Escape to Details', async (t) => {
  for (const next of [false, true]) {
    const m = mount(t, { open: settled() });
    await flush();
    details(m).click();
    const reply = threadFrom(m);
    stripWork(m).click();
    assert.ok(panel(m), 'the strip brought Work back');
    if (next) panel(m).querySelector('[data-pop-action="next"]').click();
    key(m, panel(m), 'Escape');
    assert.equal(panel(m), null);
    assert.notEqual(active(m), reply, 'never the stale thread opener');
    assert.equal(active(m), details(m, next ? 'turn_2' : 'turn_1'), 'the shown turn\'s Details');
  }
});

test('row 249 D2 (review N2): the step line that opened the panel on a live turn takes Escape after the saved turn id replaces the stream\'s', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [] }) } });
  await flush();
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'started' } });
  m.event('chat_stream', { stream_id: 'stream_1', event: { type: 'tool_use', call_id: 'call_live', tool_name: 'read_file' } });
  m.frame();
  m.q('[data-conv-region="live"] .team-steps__head').click();
  const stepButton = () => m.q('[data-conv-region="live"] .team-steps__body [data-project-action="turn-step"][data-step-id="call_live"]');
  const before = stepButton().dataset.turnId;
  stepButton().click();
  assert.ok(panel(m), 'the step opened the panel');
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask('u1', 'turn_1'), tool('live', 'turn_1', 'read_file', 'a.js')],
    active_turn: { stream_id: 'stream_1', turn_id: 'turn_1', user_message_id: 'u1', status: 'running' } }) });
  m.frame();
  assert.ok(panel(m), 'the panel stays open on the renamed turn');
  assert.notEqual(stepButton().dataset.turnId, before, 'the live turn now carries its saved id');
  key(m, panel(m), 'Escape');
  assert.deepEqual([panel(m), active(m)], [null, stepButton()], 'back to the step line');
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

// ------------------------------------------------------------------ row 249 review, wave 1: the caches key on content

const turnPop = require('../renderer/team/renderer-team-turn-pop');
const { createChannel } = require('../renderer/team/renderer-team-project-channel');

// A running or settled turn's channel, drawn from the host's messages; `draw(held)` is one snapshot (a page of fresh objects).
function driver({ running = true } = {}) {
  const st = { held: [], running };
  const s = { snapshot: {}, stream: null, liveTurn: '', popTurn: '', announced: '', thought: new Map(), steps: new Map([[TURN, true]]), error: '', closed: false };
  const channel = createChannel({ s, history: { messages: () => st.held, topHtml: () => '', more: () => false }, approvals: { pending: () => [], rowsHtml: () => '', receiptsHtml: () => '' },
    queue: { entries: () => [] }, rows: { html: (items, o) => items.map((i) => (i.kind === 'turn' ? o.leadOf(i) : '')).join(''), keep() {} }, clock: () => 0, me: () => 'member_maya',
    nameOf: () => '', role: () => 'writer', mayWrite: () => true, canStop: () => true, running: () => st.running, streamId: () => '', asking: () => [], projectName: () => 'P',
    modelName: (m) => m || '', liveText: () => '', notes: () => [] });
  return { s, draw(held, run = st.running, tools = null) {
    Object.assign(st, { held, running: run });
    s.stream = tools ? { id: 's1', text: '', reasoning: [], status: '', tools, ended: '', startedAt: 0 } : null;
    s.snapshot = run ? { active_turn: { turn_id: TURN, stream_id: 's1', status: 'running', user_message_id: 'u1' } } : {};
    const v = channel.view();
    return channel.logHtml(v) + channel.liveHtml(v);
  } };
}
const prompt = () => ({ id: 'u1', role: 'user', kind: 'message', content: 'Go', status: 'complete', author: { kind: 'member', member_id: 'member_maya' }, turn_id: TURN, event_seq: 1 });
// One call, its use and its result, with the session's event_seq (large, as the store assigns it).
const call = (n, over = {}) => [{ ...use('c' + n, 'read_file', { path: 'f' + n + '.txt' }), event_seq: 1000 + 2 * n },
  { ...result('c' + n, 'read_file', over), event_seq: 1001 + 2 * n }];
const calls = (from, to) => { const out = []; for (let n = from; n < to; n += 1) out.push(...call(n)); return out; };
// Counts the calls the chain projects (renderer-team-turn-pop.js `turnRowsOf`).
function projections() {
  const real = turnPop.turnRowsOf;
  const seen = { count: 0, stop: () => { turnPop.turnRowsOf = real; } };
  turnPop.turnRowsOf = (args) => { seen.count += 1; return real(args); };
  return seen;
}
const step = (html, n = 0) => { const el = parse(page(), html).querySelectorAll('.team-step')[n]; return el ? el.dataset.toolStatus : null; };

test('row 249 review F1: a snapshot page of fresh equal objects plus one new call projects only the new call', () => {
  const d = driver();
  const first = [prompt(), ...calls(0, 5)];
  const spy = projections();
  try {
    d.draw(first);
    assert.equal(spy.count, 5);
    const html = d.draw([...structuredClone(first), ...call(5)]);
    assert.equal(spy.count, 6, 'one new call, one projection');
    assert.equal(parse(page(), html).querySelectorAll('.team-step').length, 6);
    d.draw([...structuredClone(first), ...structuredClone(call(5))]);
    assert.equal(spy.count, 6, 'the same content again projects nothing');
  } finally { spy.stop(); }
});

test('row 249 review N1: a result upserted on the same id changes the step line and the heading', () => {
  for (const running of [true, false]) {
    const d = driver({ running });
    const interrupted = call(0, { is_error: true, output_text: 'interrupted' });
    const before = d.draw([prompt(), ...interrupted]);
    const after = d.draw([prompt(), interrupted[0], { ...interrupted[1], finalized_at: '2026-12-15T10:00:00.000Z', tool_result: { ...interrupted[1].tool_result, is_error: false, output_text: 'ok' } }]);
    assert.notEqual(step(before), 'completed', 'running ' + running);
    assert.equal(step(after), 'completed', 'running ' + running);
    const heading = (html) => parse(page(), html).querySelector('.team-steps__head').textContent;
    assert.match(heading(before), /failed/);
    assert.doesNotMatch(heading(after), /failed/);
  }
});

test('row 249 review F2: a turn that ends projects again only the call with no result', () => {
  const d = driver();
  const held = [prompt(), ...calls(0, 4), call(9)[0]];
  const spy = projections();
  try {
    d.draw(held);
    assert.equal(spy.count, 5);
    d.draw(held, false);
    assert.equal(spy.count, 6, 'only the call that never got a result');
  } finally { spy.stop(); }
});

test('row 249 review F4: a settled turn keeps no per-call cache; a later change projects that turn once', () => {
  const d = driver();
  const held = [prompt(), ...calls(0, 4)];
  const spy = projections();
  try {
    d.draw(held);
    d.draw(held, false);
    assert.equal(spy.count, 4);
    d.draw(structuredClone(held));
    assert.equal(spy.count, 4, 'equal content: the model stands, nothing is read');
    const changed = structuredClone(held);
    changed[2].tool_result.output_text = 'changed';
    d.draw(changed);
    assert.equal(spy.count, 8, 'its cache was dropped: the turn is read once');
    d.draw(structuredClone(changed));
    assert.equal(spy.count, 8);
  } finally { spy.stop(); }
});

test('row 249 review F1: a long turn of 200 fresh pages projects each call once', () => {
  const d = driver();
  const spy = projections();
  try {
    let held = [prompt()];
    for (let n = 0; n < 200; n += 1) {
      held = [...structuredClone(held), ...call(n)];
      d.draw(held);
    }
    assert.equal(spy.count, 200);
  } finally { spy.stop(); }
});

test('read: steps are ordered by event_seq only when every call has one, else as they first appear', () => {
  const doc = page();
  const seq = (list, ...n) => list.map((m, i) => (n[i] === undefined ? m : { ...m, event_seq: n[i] }));
  const mixed = [...seq([use('a', 'read_file', { path: 'a' }), result('a', 'read_file')], 1000, 1001), use('b', 'read_file', { path: 'b' }), result('b', 'read_file'),
    ...seq([use('c', 'read_file', { path: 'c' }), result('c', 'read_file')], 1002, 1003)];
  assert.deepEqual(read(doc, mixed).rows.map((row) => row.id), ['call_a', 'call_b', 'call_c']);
  const all = [...seq([use('b', 'read_file', { path: 'b' }), result('b', 'read_file')], 1002, 1003), ...seq([use('a', 'read_file', { path: 'a' }), result('a', 'read_file')], 1000, 1001)];
  assert.deepEqual(read(doc, all).rows.map((row) => row.id), ['call_a', 'call_b'], 'every call has one: by it');
});

test('row 249 review F1: a running tool with no saved row keeps its line over fresh pages while its id, tool and state stand', () => {
  const d = driver();
  const held = [prompt(), ...calls(0, 3)];
  const running = (state = 'running') => [{ id: 'call_live', name: 'read_file', state }];
  const spy = projections();
  try {
    d.draw(held, true, running());
    assert.equal(spy.count, 4, 'three saved calls and the live one');
    const html = d.draw(structuredClone(held), true, running());
    assert.equal(spy.count, 4, 'fresh equal pages and a fresh equal tool list');
    assert.deepEqual([...parse(page(), html).querySelectorAll('.team-step')].map((el) => el.dataset.toolStatus).slice(-1), ['running']);
    d.draw(structuredClone(held), true, [...running(), { id: 'call_live2', name: 'grep_search', state: 'running' }]);
    assert.equal(spy.count, 5, 'a second live tool is the only new projection');
    d.draw(structuredClone(held), true, [{ id: 'call_live', name: 'read_file', state: 'done' }]);
    assert.equal(spy.count, 5, 'a finished tool with no saved row is not a line, and nothing is projected');
  } finally { spy.stop(); }
});

test('localSteps: the same local objects while a call\'s key holds, a new one when it changes, and a call that left is forgotten', () => {
  const cache = new Map();
  const host = [...call(0), ...call(1)];
  const first = steps.localSteps(host, cache).messages();
  const again = steps.localSteps(structuredClone(host), cache);
  assert.equal(again.key, steps.localSteps(host, new Map()).key, 'the key is the content\'s');
  assert.deepEqual(again.messages().map((m, i) => m === first[i]), [true, true, true, true]);
  const changed = structuredClone(host);
  changed[3].tool_result.output_text = 'other';
  const next = steps.localSteps(changed, cache);
  assert.notEqual(next.key, again.key);
  assert.deepEqual(next.messages().map((m, i) => m === first[i]), [true, true, false, false], 'the call that changed is rebuilt, the other stands');
  steps.localSteps(host.slice(0, 2), cache).messages();
  assert.deepEqual([...cache.keys()], ['call_c0']);
});

test('read: finished plan steps read "Proposed a plan", not the tool\'s name, beside the other steps\' words', () => {
  const doc = page();
  const plan = (n) => [use(n, 'exit_plan_mode', { title: 'p' }), result(n, 'exit_plan_mode')];
  assert.equal(read(doc, plan('p1')).sentence, 'Proposed a plan');
  assert.equal(read(doc, [...plan('p1'), ...plan('p2')]).sentence, 'Proposed 2 plans');
  assert.equal(read(doc, [use('r1', 'read_file', { path: 'a' }), result('r1', 'read_file'), ...plan('p1')]).sentence, 'Read a file, proposed a plan');
});
