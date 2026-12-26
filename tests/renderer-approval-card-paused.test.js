'use strict';

// A4 (1.2.0 gate, owner-approved design 2B, 2026-09-22): a pending approval the
// runtime no longer waits on must not offer Allow and Deny. A paused reply's
// card offers Resume; a card whose answer was refused folds to a receipt.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  approvalCardStateKey,
  renderApprovalBlock,
  resolveApprovalCardState,
} = require('../renderer/chat/renderer-approval-block');
const { acceptParkedList } = require('../renderer/chat/renderer-approval-receipts');

function parseFragment(html) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`);
  return dom.window.document.getElementById('root');
}

function rendererState({ approvals = [], pending = [], inactive = [] } = {}) {
  return {
    pendingToolApprovals: new Map(approvals.map((approval) => [approval.approvalId, approval])),
    runtimeSendController: { listPending: (sessionId) => (sessionId === 'sess_1' ? pending : []) },
    inactiveApprovalCallIds: new Set(inactive),
  };
}

const REF = { sessionId: 'sess_1', turnId: 'turn_1', callId: 'call_1' };
const PAUSED_ROW = { key: 'detached:work_1', turnId: 'turn_1', status: 'paused' };

test('a live approval for the call keeps the buttons, whatever else is known', () => {
  const state = rendererState({
    approvals: [{ approvalId: 'approval_new', callId: 'call_1' }],
    pending: [PAUSED_ROW],
    inactive: ['call_1'],
  });
  assert.deepEqual(resolveApprovalCardState(state, REF), { state: 'live' });
});

test('a paused reply for the turn offers its own Resume key', () => {
  const state = rendererState({ pending: [PAUSED_ROW], inactive: ['call_1'] });
  assert.deepEqual(resolveApprovalCardState(state, REF), { state: 'paused', resumeKey: 'detached:work_1' });
});

test('a paused reply being discarded folds its card; queued or running work is not a pause', () => {
  assert.deepEqual(resolveApprovalCardState(rendererState({ pending: [{ ...PAUSED_ROW, status: 'withdrawing' }] }), REF),
    { state: 'inactive' });
  // Live recheck 2026-10-05: a restart-paused row with no checkpoint cannot
  // resume, so the card is a receipt, not a Resume the scheduler would refuse.
  assert.deepEqual(resolveApprovalCardState(rendererState({ pending: [{ ...PAUSED_ROW, resumable: false }] }), REF),
    { state: 'inactive' });
  assert.deepEqual(resolveApprovalCardState(rendererState({ pending: [{ ...PAUSED_ROW, resumable: true }] }), REF),
    { state: 'paused', resumeKey: 'detached:work_1' });
  for (const status of ['pending', 'running']) {
    const state = rendererState({ pending: [{ ...PAUSED_ROW, status }] });
    assert.deepEqual(resolveApprovalCardState(state, REF), { state: 'live' }, status);
  }
  const otherTurn = rendererState({ pending: [{ ...PAUSED_ROW, turnId: 'turn_2' }] });
  assert.deepEqual(resolveApprovalCardState(otherTurn, REF), { state: 'live' });
});

test('a refused answer folds the card; unknown state keeps today\'s buttons', () => {
  assert.deepEqual(resolveApprovalCardState(rendererState({ inactive: ['call_1'] }), REF), { state: 'inactive' });
  assert.deepEqual(resolveApprovalCardState(rendererState(), REF), { state: 'live' });
  assert.deepEqual(resolveApprovalCardState({}, REF), { state: 'live' });
  assert.deepEqual(resolveApprovalCardState(null, REF), { state: 'live' });
});

test('a sealed approval row folds unless live or paused runtime authority wins', () => {
  const sealedRef = { ...REF, rowState: 'interrupted' };
  assert.deepEqual(resolveApprovalCardState(rendererState(), sealedRef), { state: 'inactive' });
  assert.deepEqual(resolveApprovalCardState(rendererState({
    approvals: [{ approvalId: 'approval_new', callId: 'call_1' }],
  }), sealedRef), { state: 'live' });
  assert.deepEqual(resolveApprovalCardState(rendererState({ pending: [PAUSED_ROW] }), sealedRef),
    { state: 'paused', resumeKey: 'detached:work_1' });
  assert.deepEqual(resolveApprovalCardState(rendererState(), { ...REF, rowState: 'awaiting_approval' }),
    { state: 'live' });
});

// Row 186: a request that waited for the owner (parked) has its own card state.
const PARKED_VIEW = {
  schema_version: 1, parked_id: 'parked_1', kind: 'tool_approval', status: 'parked', closing_as: null, trigger: 'away',
  session_id: 'sess_1', project_id: null, work_id: 'work_1', turn_id: 'turn_1', call_id: 'call_1', tool_name: 'write_file',
  policy_decision_id: '', preview: 'notes/summary.md',
  origin: { application_turn: 'scheduled_check', label: 'Overnight summary' },
  parked_at: 1764385320000, expires_at: 1764990120000,
};

function parkedState(views, extra) {
  return { ...rendererState(extra), parkedToolApprovals: new Map(views.map((view) => [view.parked_id, view])) };
}

test('a waiting request for the chat and call gives the parked card state, ahead of a paused reply', () => {
  const state = parkedState([PARKED_VIEW], { pending: [PAUSED_ROW], inactive: ['call_1'] });
  assert.deepEqual(resolveApprovalCardState(state, REF), {
    state: 'parked', parkedId: 'parked_1', askedAt: 1764385320000, expiresAt: 1764990120000,
    origin: { applicationTurn: 'scheduled_check', label: 'Overnight summary' }, answered: false, exactApproval: undefined,
  });
  // Allowed and not yet picked up by its turn: still this card, answered, with the exact text the list carried.
  const exact = { schema_version: 1, fields: [{ name: 'command', text: 'npm test' }], bytes: 15, sha256: 'a'.repeat(64) };
  const answered = resolveApprovalCardState(parkedState([{ ...PARKED_VIEW, status: 'approved', exact_approval: exact }]), REF);
  assert.deepEqual([answered.state, answered.answered, answered.exactApproval], ['parked', true, exact]);
  assert.equal(resolveApprovalCardState(parkedState([{ ...PARKED_VIEW, exact_approval: null }]), REF).exactApproval, undefined);
});

test('a live approval for the call beats a waiting request; another chat or call does not match', () => {
  const live = parkedState([PARKED_VIEW], { approvals: [{ approvalId: 'approval_new', callId: 'call_1' }] });
  assert.deepEqual(resolveApprovalCardState(live, REF), { state: 'live' });
  assert.deepEqual(resolveApprovalCardState(parkedState([{ ...PARKED_VIEW, session_id: 'sess_2' }]), REF), { state: 'live' });
  assert.deepEqual(resolveApprovalCardState(parkedState([{ ...PARKED_VIEW, call_id: 'call_2' }]), REF), { state: 'live' });
  assert.deepEqual(resolveApprovalCardState(parkedState([{ ...PARKED_VIEW, origin: null }]), REF).origin, { applicationTurn: '', label: '' });
});

// Audit F4 (row 186): the window is only told the list changed. A request that left it unanswered while its
// chat was open (expired, pushed out by a fifth, changed) must fold its card, not fall back to live buttons.
test('a waiting request that leaves the list unanswered folds its card; an allowed one is left to its turn', () => {
  const second = { ...PARKED_VIEW, parked_id: 'parked_2', call_id: 'call_2' };
  const state = parkedState([PARKED_VIEW, second]);
  assert.equal(acceptParkedList(state, [PARKED_VIEW, second]), null, 'the same list changes nothing');
  assert.deepEqual([...state.inactiveApprovalCallIds], []);
  assert.deepEqual(acceptParkedList(state, [second]), [second]);
  assert.deepEqual(resolveApprovalCardState(state, REF), { state: 'inactive' });
  assert.equal(resolveApprovalCardState(state, { ...REF, callId: 'call_2' }).state, 'parked');
  // Its turn still reads as paused until the runtime has ended it: no Resume on a request that is over.
  state.runtimeSendController = { listPending: () => [PAUSED_ROW] };
  assert.deepEqual(resolveApprovalCardState(state, REF), { state: 'inactive' });
  assert.equal(resolveApprovalCardState(state, { ...REF, callId: 'call_3' }).state, 'paused');
  // Allowed, then gone from the list: its turn carried on and the stream settles the card.
  const allowed = parkedState([{ ...second, status: 'approved' }]);
  assert.deepEqual(acceptParkedList(allowed, []), []);
  assert.deepEqual(resolveApprovalCardState(allowed, { ...REF, callId: 'call_2' }), { state: 'live' });
  // A new live card for the same call id still wins over the folded one.
  state.pendingToolApprovals.set('approval_new', { approvalId: 'approval_new', callId: 'call_1' });
  assert.deepEqual(resolveApprovalCardState(state, REF), { state: 'live' });
});

test('the state key does not move with an empty map and moves when a waiting request of the chat arrives', () => {
  const base = approvalCardStateKey(rendererState({ inactive: ['call_1'] }), 'sess_1');
  assert.equal(approvalCardStateKey(parkedState([], { inactive: ['call_1'] }), 'sess_1'), base);
  assert.equal(approvalCardStateKey(parkedState([{ ...PARKED_VIEW, session_id: 'sess_2' }]), 'sess_1'), '');
  const one = approvalCardStateKey(parkedState([PARKED_VIEW]), 'sess_1');
  const two = approvalCardStateKey(parkedState([PARKED_VIEW, { ...PARKED_VIEW, parked_id: 'parked_2', call_id: 'call_2' }]), 'sess_1');
  const answered = approvalCardStateKey(parkedState([{ ...PARKED_VIEW, status: 'approved' }]), 'sess_1');
  assert.equal(new Set(['', one, two, answered]).size, 4);
  assert.notEqual(approvalCardStateKey(parkedState([PARKED_VIEW], { inactive: ['call_1'] }), 'sess_1'), base);
});

test('the paused inline card shows the request, Resume and the note, never Allow or Deny', () => {
  const html = renderApprovalBlock({
    toolCallId: 'call_1',
    approvalId: 'approval_old',
    toolName: 'todo_write',
    displayToolName: 'Todo Write',
    purpose: 'Mark all three steps complete',
    mode: 'inline',
    cardState: 'paused',
    resumeKey: 'detached:work_1',
  });
  const root = parseFragment(html);
  const row = root.querySelector('.approval-gap-row');
  assert.equal(row.getAttribute('data-approval-status'), 'paused');
  assert.equal(row.querySelector('.tool-approval-kicker').textContent, 'Paused');
  assert.match(row.querySelector('.tool-approval-jenny').textContent, /Mark all three steps complete/);
  assert.equal(row.querySelector('.tool-approve-btn, .tool-deny-btn'), null);
  const resume = row.querySelector('[data-action="resume-paused-approval"]');
  assert.ok(resume, 'expected the Resume button');
  assert.equal(resume.textContent, 'Resume');
  assert.equal(resume.getAttribute('data-resume-key'), 'detached:work_1');
  assert.ok(resume.classList.contains('resume-turn-action'));
  assert.equal(row.querySelector('.tool-approval-paused-note').textContent, 'Resume to answer.');
  // It has no Deny, so a request it cannot show whole does not say "Deny it".
  const command = (cardState) => renderApprovalBlock({ toolCallId: 'call_1', toolName: 'run_command', mode: 'inline', cardState, resumeKey: 'k', exactApproval: null });
  assert.match(command('live'), /data-approval-exact-unavailable/);
  assert.doesNotMatch(command('paused'), /data-approval-exact-unavailable/);
});

test('the paused card in the tool details also drops Allow and Deny', () => {
  const root = parseFragment(renderApprovalBlock({
    toolCallId: 'call_1', toolName: 'todo_write', mode: 'card', cardState: 'paused', resumeKey: 'k1',
  }));
  const block = root.querySelector('.tool-approval-block');
  assert.equal(block.getAttribute('data-approval-status'), 'paused');
  assert.equal(block.querySelector('.tool-approve-btn, .tool-deny-btn'), null);
  assert.ok(block.querySelector('[data-action="resume-paused-approval"][data-resume-key="k1"]'));
});

test('an inactive card is one receipt line with no controls', () => {
  for (const mode of ['inline', 'card']) {
    const root = parseFragment(renderApprovalBlock({
      toolCallId: 'call_1', toolName: 'todo_write', purpose: 'Mark steps', mode, cardState: 'inactive',
    }));
    const node = root.querySelector(mode === 'inline' ? '.approval-gap-row' : '.tool-approval-block');
    assert.equal(node.getAttribute('data-approval-status'), 'inactive', mode);
    assert.equal(node.querySelector('.tool-approval-receipt').textContent, 'Approval no longer active', mode);
    assert.equal(node.querySelector('button'), null, mode);
    assert.equal(node.querySelector('.tool-approval-prompt'), null, mode);
  }
});

test('the live card keeps its buttons and says its state in its question, with no state line', () => {
  const root = parseFragment(renderApprovalBlock({ toolCallId: 'call_1', toolName: 'todo_write', mode: 'inline' }));
  const row = root.querySelector('.approval-gap-row');
  assert.equal(row.getAttribute('data-approval-status'), 'pending');
  assert.equal(row.querySelector('.tool-approval-kicker'), null);
  assert.equal(row.querySelectorAll('.tool-approve-btn').length, 2);
  assert.equal(row.querySelectorAll('.tool-deny-btn').length, 1);
  assert.equal(row.querySelector('[data-action="resume-paused-approval"]'), null);
});

test('the state key is empty with nothing pending and moves with every input', () => {
  assert.equal(approvalCardStateKey(rendererState(), 'sess_1'), '');
  const keys = new Set([
    approvalCardStateKey(rendererState(), 'sess_1'),
    approvalCardStateKey(rendererState({ pending: [PAUSED_ROW] }), 'sess_1'),
    approvalCardStateKey(rendererState({ approvals: [{ approvalId: 'a', callId: 'call_1' }] }), 'sess_1'),
    approvalCardStateKey(rendererState({ inactive: ['call_1'] }), 'sess_1'),
    approvalCardStateKey(rendererState({ pending: [{ ...PAUSED_ROW, status: 'withdrawing' }] }), 'sess_1'),
    approvalCardStateKey(rendererState({ pending: [{ ...PAUSED_ROW, resumable: false }] }), 'sess_1'),
  ]);
  assert.equal(keys.size, 6);
  assert.equal(approvalCardStateKey(rendererState({ pending: [{ ...PAUSED_ROW, status: 'running' }] }), 'sess_1'), '');
});

// Local-time fixtures: the weekday and clock read the same in any time zone.
const ASKED = new Date(2026, 10, 29, 3, 2).getTime();
const EXPIRES = new Date(2026, 11, 6, 12, 0).getTime();
const NOW = new Date(2026, 10, 29, 8, 14).getTime();
const SCHEDULED = { applicationTurn: 'scheduled_check', label: 'Overnight summary' };

function withLocale(fn) {
  const before = globalThis.jennyI18n;
  globalThis.jennyI18n = { tag: () => 'en-GB', timeOptions: () => ({ hourCycle: 'h23' }) };
  try { return fn(); } finally { globalThis.jennyI18n = before; }
}

function parkedCard(options = {}) {
  return withLocale(() => parseFragment(renderApprovalBlock({
    toolCallId: 'call_1', toolName: 'todo_write', displayToolName: 'Todo Write', purpose: 'Save the overnight summary',
    mode: 'inline', cardState: 'parked', parkedId: 'parked_1', parkedAskedAt: ASKED, parkedExpiresAt: EXPIRES,
    parkedOrigin: SCHEDULED, now: NOW, ...options,
  })));
}

test('the waiting inline card is the full card with Allow once, Deny and one note, answered by its own id', () => {
  const row = parkedCard().querySelector('.approval-gap-row');
  assert.equal(row.getAttribute('data-approval-status'), 'parked');
  assert.equal(row.querySelector('.tool-approval-kicker').textContent, 'Waiting for you');
  assert.ok(row.querySelector('.tool-approval-kicker-dot'));
  assert.match(row.querySelector('.tool-approval-jenny').textContent, /Save the overnight summary/);
  assert.ok(row.querySelector('.tool-approval-facts'));
  const buttons = [...row.querySelectorAll('button')];
  assert.equal(buttons.length, 2);
  const [allow, deny] = buttons;
  assert.ok(allow.classList.contains('tool-approve-btn'));
  assert.equal(allow.textContent, 'Allow once');
  assert.equal(allow.getAttribute('data-action'), 'approve-parked');
  assert.equal(allow.getAttribute('title'), 'Allow this tool call. The turn carries on from here.');
  assert.ok(deny.classList.contains('tool-deny-btn'));
  assert.equal(deny.textContent, 'Deny');
  assert.equal(deny.getAttribute('data-action'), 'deny-parked');
  assert.equal(deny.getAttribute('title'), 'Deny this tool call. The turn ends.');
  for (const button of buttons) {
    assert.equal(button.getAttribute('data-parked-id'), 'parked_1');
    assert.equal(button.hasAttribute('data-approval-id'), false);
    assert.equal(button.hasAttribute('data-call-id'), false);
  }
  assert.equal(row.querySelector('.tool-approve-always-btn'), null);
  assert.equal(row.querySelector('.tool-approval-scope-note'), null);
  assert.equal(row.querySelector('.tool-approval-parked-note').textContent,
    'Asked 3:02 by the scheduled check "Overnight summary". Kept until Sun 6 Dec; after that nothing runs.');
});

test('the waiting note names the wake, drops an unknown origin and adds the weekday for another day', () => {
  const note = (options) => parkedCard(options).querySelector('.tool-approval-parked-note').textContent;
  assert.match(note({ parkedOrigin: { applicationTurn: 'wake', label: 'Tuesday wake' } }), /^Asked 3:02 by the wake "Tuesday wake"\./);
  const plain = 'Asked 3:02. Kept until Sun 6 Dec; after that nothing runs.';
  assert.equal(note({ parkedOrigin: { applicationTurn: 'digest', label: 'Morning digest' } }), plain);
  assert.equal(note({ parkedOrigin: { applicationTurn: '', label: '' } }), plain);
  assert.equal(note({ parkedOrigin: { applicationTurn: 'scheduled_check', label: '' } }), plain);
  assert.equal(note({ parkedAskedAt: new Date(2026, 10, 28, 3, 1).getTime() }),
    'Asked Sat 03:01 by the scheduled check "Overnight summary". Kept until Sun 6 Dec; after that nothing runs.');
});

test('a waiting card offers no Always allow, round or remember button, whatever the live card would', () => {
  const live = { toolCallId: 'call_1', toolName: 'run_command', displayToolName: 'Run', commandText: 'npm test -- plans',
    alwaysAllowScope: { kind: 'prefix', prefix: 'npm test' }, mode: 'inline' };
  assert.ok(parseFragment(renderApprovalBlock(live)).querySelector('.tool-approve-always-btn'), 'the live card offers it');
  const row = parkedCard({ ...live, cardState: 'parked' }).querySelector('.approval-gap-row');
  assert.equal(row.querySelector('.tool-approve-always-btn'), null);
  assert.equal(row.querySelector('.tool-approval-scope-note'), null);
  assert.ok(row.querySelector('.tool-approval-command'), 'the exact command stays on the card');
  assert.equal(row.querySelectorAll('button').length, 2);
  // A card that withholds Allow keeps withholding it: a command without its exact presentation.
  const withheld = parkedCard({ ...live, cardState: 'parked', exactApproval: undefined }).querySelector('.approval-gap-row');
  assert.deepEqual([...withheld.querySelectorAll('button')].map((button) => button.getAttribute('data-action')), ['deny-parked']);
  assert.ok(withheld.querySelector('.tool-approval-parked-note'));
  // With the exact text the main process rebuilt, the command card offers Allow once against that text.
  const exactApproval = { schema_version: 1, fields: [{ name: 'command', text: 'npm test -- plans' }], bytes: 24, sha256: 'b'.repeat(64) };
  const exact = parkedCard({ ...live, cardState: 'parked', exactApproval }).querySelector('.approval-gap-row');
  assert.deepEqual([...exact.querySelectorAll('button')].map((button) => button.getAttribute('data-action')), ['approve-parked', 'deny-parked']);
  assert.match(exact.textContent, /npm test -- plans/);
  // Allowed and not yet picked up by its turn: both buttons hold still, the card is otherwise the same.
  const answered = parkedCard({ ...live, cardState: 'parked', exactApproval, parkedAnswered: true }).querySelector('.approval-gap-row');
  assert.deepEqual([...answered.querySelectorAll('button')].map((button) => button.disabled), [true, true]);
  assert.equal(answered.getAttribute('data-approval-status'), 'parked');
});

test('the waiting card in the tool details is the same variant, and HTML in the origin label is escaped', () => {
  const html = '<img src=x onerror=alert(1)>';
  const block = parkedCard({ mode: 'card', parkedOrigin: { applicationTurn: 'scheduled_check', label: html } })
    .querySelector('.tool-approval-block');
  assert.equal(block.getAttribute('data-approval-status'), 'parked');
  assert.equal(block.querySelectorAll('[data-parked-id]').length, 2);
  assert.equal(block.querySelector('img'), null);
  assert.ok(block.querySelector('.tool-approval-parked-note').textContent.includes(html));
  assert.equal(block.querySelector('.tool-approval-parked-note').children.length, 0);
  assert.equal(block.querySelector('.tool-approve-always-btn'), null);
});

test('the live, paused and inactive cards are unchanged by the waiting variant', () => {
  const live = parseFragment(renderApprovalBlock({ toolCallId: 'call_1', toolName: 'todo_write', mode: 'inline', cardState: 'live' }));
  assert.equal(live.querySelector('.approval-gap-row').getAttribute('data-approval-status'), 'pending');
  assert.equal(live.querySelector('.tool-approval-parked-note'), null);
  assert.equal(live.querySelector('[data-parked-id]'), null);
});
