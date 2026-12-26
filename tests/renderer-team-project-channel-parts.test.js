'use strict';

// new-test-file: the conversation parts' small controllers (copy, approvals, history; fixes T3, T7, T8) have no unit suite, and
// tests/renderer-team-project-channel.test.js would pass its 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const parts = require('../renderer/team/renderer-team-project-conversation-parts');
const { createApprovals } = require('../renderer/team/renderer-team-project-approvals');

const dom = new JSDOM('<!doctype html><body></body>');

test('createCopy: two quick clicks put back the original label and icon; a missing or refusing clipboard says the menu\'s sentence (T3)', async () => {
  const mk = () => { dom.window.document.body.innerHTML = '<button aria-label="Copy message"><svg id="orig"></svg></button>'; return dom.window.document.body.firstElementChild; };
  const timers = new Map();
  let next = 0;
  const fake = { set: (fn) => { timers.set(++next, fn); return next; }, clear: (id) => timers.delete(id) };
  const ok = parts.createCopy({ timers: fake, view: { jennyShell: { clipboard: { writeText: async () => {} } } } });
  const button = mk();
  await Promise.all([ok.copy(button, 'x'), ok.copy(button, 'x')]);
  assert.equal(button.getAttribute('aria-label'), 'Copied');
  for (const fn of [...timers.values()]) fn();
  assert.deepEqual([button.getAttribute('aria-label'), Boolean(button.querySelector('#orig'))], ['Copy message', true]);
  const said = [];
  for (const view of [{}, { jennyShell: { clipboard: { writeText: async () => { throw new Error('no'); } } } }]) {
    const bad = parts.createCopy({ timers: fake, view, say: (text) => said.push(text) });
    const el = mk();
    await bad.copy(el, 'x');
    assert.equal(el.getAttribute('aria-label'), 'The message could not be copied.');
  }
  assert.deepEqual(said, ['The message could not be copied.', 'The message could not be copied.']);
});

const approvalsOver = (getShot) => createApprovals({ snapshot: getShot, send: async () => ({ ok: false, error: {} }), me: () => 'me', mayAnswer: () => true, youOr: (id) => id, nameOf: (id) => id,
  errorText: () => 'Refused.', timeText: () => '9:00', cardHtml: (a, st) => st.note, receiptHtml: () => '', outcomeHtml: () => '', acted() {}, redraw() {}, rules: async () => null, sessionId: 's', projectName: () => 'P', offersAllow: () => true });

test('a refused approval answer keeps its sentence across a snapshot that still lists the approval, and drops it when the approval is gone or changed (T7)', async () => {
  const listed = (rev) => ({ pending_approvals: [{ approval_id: 'a1', stream_id: 's1', decision_revision: rev }] });
  let shot = listed(3);
  const approvals = approvalsOver(() => shot);
  const refuse = () => approvals.decide({ dataset: { approvalId: 'a1', action: 'approve' } });
  // The card of a waiting approval is in its dock row (row 221): the sentence is read there.
  const said = () => /Refused\./.test(approvals.rowsHtml());
  await refuse();
  assert.equal(said(), true);
  approvals.taken(listed(3));
  assert.equal(said(), true, 'the same approval, the same revision: the sentence stays');
  shot = listed(4);
  approvals.taken(shot);
  assert.equal(said(), false, 'a changed revision drops it');
  shot = listed(4);
  await refuse();
  approvals.taken({ pending_approvals: [] });
  approvals.taken(shot);
  assert.equal(said(), false, 'an approval that was gone drops it for good');
});

test('an older page that returns after a gap snapshot is dropped, not joined with a hole (T8)', async () => {
  const msg = (id) => ({ id, role: 'user', content: id });
  let release;
  const history = parts.createHistory({ cap: 400, read: () => new Promise((resolve) => { release = resolve; }), errorText: () => '' });
  history.take({ messages: [msg('m5'), msg('m6')], has_more: true, next_before_message_id: 'm5' });
  const reading = history.earlier();
  history.take({ messages: [msg('m20'), msg('m21')], has_more: true, next_before_message_id: 'm20' });
  release({ ok: true, snapshot: { messages: [msg('m3'), msg('m4')], has_more: false } });
  assert.equal(await reading, true);
  assert.deepEqual(history.messages().map((m) => m.id), ['m20', 'm21']);
  assert.equal(history.more(), true, 'the gap snapshot\'s own cursor still stands');
});

test('history.hidden() is true only when the cap cut older messages the host still has (F2)', () => {
  const many = (from, n) => Array.from({ length: n }, (_, i) => ({ id: 'm' + (from + i), role: 'user', content: 'x' }));
  const history = parts.createHistory({ cap: 4, read: async () => null, errorText: () => '' });
  history.take({ messages: many(1, 3), has_more: false });
  assert.equal(history.hidden(), false);
  history.take({ messages: many(3, 4), has_more: true, next_before_message_id: 'm3' });
  assert.equal(history.hidden(), true);
});

// Gates sweep 2026-12-08 (row 223 P5): the host parks a card that waited its grace. The live waiter is withdrawn
// (a decision naming nobody) and the snapshot then lists the same approval as parked: the card must stay in the
// dock, and no "Withdrawn" receipt stands beside it.
test('a live card the host parks stays in the dock as a parked card, with no withdrawn receipt', () => {
  let shot = { pending_approvals: [{ approval_id: 'a1', stream_id: 's1', decision_revision: 1 }] };
  const approvals = createApprovals({ snapshot: () => shot, send: async () => ({ ok: false, error: {} }), me: () => 'me', mayAnswer: () => true,
    youOr: (id) => id, nameOf: (id) => id, errorText: () => '', timeText: () => '9:00', cardHtml: () => 'CARD', receiptHtml: (r) => 'RECEIPT:' + r.outcome,
    outcomeHtml: () => '', acted() {}, redraw() {}, rules: async () => null, sessionId: 's', projectName: () => 'P', offersAllow: () => true });
  assert.match(approvals.rowsHtml(), /CARD/);
  approvals.decided({ approval_id: 'a1' }); // the runtime withdrawal that comes with the park
  assert.equal(approvals.pending().length, 0, 'the live card goes at once');
  shot = { pending_approvals: [], parked_approvals: [{ approval_id: 'a1', state: 'parked', decision_revision: 1 }] };
  approvals.taken(shot);
  assert.match(approvals.rowsHtml(), /CARD/, 'the parked card is in the dock');
  assert.equal(approvals.receiptsHtml(), '', 'no withdrawn receipt while the card waits parked');
  shot = { pending_approvals: [] };
  approvals.taken(shot);
  assert.equal(approvals.rowsHtml(), '');
  assert.equal(approvals.receiptsHtml(), 'RECEIPT:withdrawn', 'a withdrawal with nothing parked keeps its receipt');
});

test('a turn whose card waits durably says it waits, not Done; a resumed turn that ended is announced (2026-12-25)', () => {
  const { createChannel } = require('../renderer/team/renderer-team-project-channel');
  let calls = new Set(['call_w']);
  const held = [{ id: 'u1', role: 'user', content: 'Write it', turn_id: 'turn_1', event_seq: 1 },
    { id: 't1', role: 'tool_use', content: '', turn_id: 'turn_1', event_seq: 2, tool_call: { call_id: 'call_w', tool_name: 'write_file', input: {} } }];
  const s = { snapshot: {}, stream: null, liveTurn: '', popTurn: 'turn_1', announced: '', thought: new Map(), steps: new Map(), error: '', closed: false };
  const channel = createChannel({ s, history: { messages: () => held, topHtml: () => '', more: () => false },
    approvals: { pending: () => [], waitingCalls: () => calls, rowsHtml: () => '', receiptsHtml: () => '' }, queue: { entries: () => [] },
    rows: { html: () => '', keep() {} }, clock: () => 0, me: () => 'me', nameOf: () => '', role: () => 'writer', mayWrite: () => true, canStop: () => true,
    running: () => false, streamId: () => '', asking: () => [], projectName: () => 'P', modelName: () => '', liveText: () => '', notes: () => [] });
  const label = () => { const v = channel.view(); return channel.chipOf(v.turns[0], v).label; };
  assert.equal(label(), 'Waiting for approval');
  calls = new Set();
  assert.match(label(), /^Done/);
  assert.match(channel.announce(channel.view(), 'turn_resumed|live').text, /^Done/, 'the hidden line does not stay on "Jenny is working"');
  assert.equal(channel.announce(channel.view(), 'turn_1|done'), null, 'said once');
});
