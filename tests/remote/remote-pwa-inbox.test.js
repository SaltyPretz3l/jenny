'use strict';

// The Needs you tray, the approval, question and plan screens and the diff view (row 229, phone C5).
// new-test-file: new renderer views with no earlier test file.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createInboxView, describeItem, itemKey } = require('../../renderer/remote/views/inbox-view');
const {
  createApprovalView, createQuestionView, createPlanView,
} = require('../../renderer/remote/views/approval-view');
const { renderDiff, fileRow } = require('../../renderer/remote/views/diff-view');

const DIGEST = 'ab'.repeat(32);
const REV = 'dec_abcdefghijklmnopqrst';

const COMMAND = {
  kind: 'approval', session_id: 's1', session_title: 'Tax notes', approval_id: 'ap1', stream_id: 'st1', call_id: 'c1',
  decision_revision: REV, input_digest: DIGEST, tool_name: 'run_command', summary: 'npm test -- totals', is_plan: false, can_allow: true, diff: null,
  exact: { fields: [{ name: 'command', text: 'npm test -- totals' }], complete: true },
};
const EDIT = {
  ...COMMAND,
  approval_id: 'ap2',
  call_id: 'c2',
  session_title: 'House move',
  tool_name: 'edit_file',
  summary: '',
  exact: undefined,
  diff: { path_label: 'notes/budget.md', unified: '--- notes/budget.md\n+++ notes/budget.md\n@@ -1,2 +1,2 @@\n keep\n-old line\n+new line', added: 3, removed: 1, truncated: false },
};
const PARKED = {
  kind: 'parked', session_id: 's3', session_title: 'Garden plan', parked_id: 'pk1', call_id: 'c3', tool_name: 'run_command',
  preview: 'rm -rf build', input_digest: DIGEST, can_allow: true, parked_at: Date.UTC(2026, 11, 8, 14, 10), expires_at: Date.UTC(2026, 11, 15), trigger: null,
  exact: { fields: [{ name: 'command', text: 'rm -rf build' }], complete: true },
};
const BARE = { ...COMMAND, approval_id: 'ap9', call_id: 'c9', tool_name: 'web_fetch', summary: '', diff: null, exact: undefined };
const QUESTION = {
  kind: 'question', session_id: 's1', session_title: 'Tax notes', question_ref: 'q1', stream_id: 'st1', call_id: 'c4',
  questions: [{ id: 'qa', prompt: 'Which year?', options: [{ id: '2025', label: '2025' }, { id: '2026', label: '2026' }] }],
};
const PLAN = { ...COMMAND, approval_id: 'pl1', call_id: 'c5', tool_name: 'exit_plan_mode', summary: 'Plan: split the totals', exact: null, is_plan: true };

function rig(items, { command } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const doc = dom.window.document;
  const state = createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } });
  state.set({ inbox: items, phase: 'ready' });
  const sent = [];
  const transport = {
    async command(operation, params) {
      sent.push({ operation, params });
      if (command) return command(operation, params);
      return { resolved: true };
    },
  };
  const navCalls = [];
  const headers = [];
  const nav = {
    go: (route, params) => navCalls.push(['go', route, params]),
    back: () => navCalls.push(['back']),
    setHeader: (header) => headers.push(header),
    refresh: async () => {},
  };
  const host = doc.getElementById('host');
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
  return { dom, doc, state, transport, nav, host, sent, navCalls, headers, settle, q: (s, root = host) => root.querySelector(s), all: (s, root = host) => [...root.querySelectorAll(s)] };
}

function mountTray(items, options) {
  const r = rig(items, options);
  const view = createInboxView({ state: r.state, transport: r.transport, nav: r.nav, jt });
  view.mount(r.host, {});
  return { ...r, view };
}

function mountScreen(factory, item, options) {
  const r = rig([item], options);
  const view = factory({ state: r.state, transport: r.transport, nav: r.nav, jt });
  view.mount(r.host, { key: itemKey(item) });
  return { ...r, view };
}

test('the tray is absent with nothing waiting and present with something', () => {
  const empty = mountTray([]);
  assert.equal(empty.q('[data-role="tray"]'), null);
  const full = mountTray([COMMAND]);
  assert.ok(full.q('[data-role="tray"]'));
  assert.equal(full.all('[data-item-key]').length, 1);
});

test('a card shows what is asked and the exact command, or the file name with plus and minus counts', () => {
  const tray = mountTray([COMMAND, EDIT, PARKED], {});
  const rows = tray.all('[data-item-key]');
  const text = (index) => rows[index].textContent;
  assert.match(text(0), /Run a command/);
  assert.match(text(0), /Tax notes/);
  assert.match(text(0), /npm test -- totals/);
  assert.match(text(1), /Edit budget\.md/);
  assert.match(text(1), /\+3 −1/);
  assert.match(text(1), /budget\.md/);
  assert.match(text(2), /waited since/);
  assert.match(text(2), /rm -rf build/);
});

test('describeItem builds the same facts without a DOM, and treats time through the formatter it is given', () => {
  const parked = describeItem(PARKED, jt, { formatTime: () => '2:10 PM' });
  assert.equal(parked.what, 'Run a command');
  assert.equal(parked.fact, 'Garden plan · waited since 2:10 PM · rm -rf build');
  assert.equal(parked.canAnswerInline, true);
  const edit = describeItem(EDIT, jt);
  assert.equal(edit.what, 'Edit budget.md');
  assert.equal(edit.fact, 'House move · budget.md +3 −1');
  assert.equal(edit.route, 'approval');
  assert.equal(describeItem(QUESTION, jt).route, 'question');
  assert.equal(describeItem(PLAN, jt).route, 'plan');
});

test('Deny and Allow once on a live card send exactly the ids and the digest the item carried', async () => {
  const tray = mountTray([COMMAND]);
  tray.q('[data-action="allow-once"]').click();
  await tray.settle();
  assert.deepEqual(tray.sent, [{
    operation: 'approval.resolve',
    params: {
      session_id: 's1', stream_id: 'st1', approval_id: 'ap1', call_id: 'c1', decision_revision: REV, input_digest: DIGEST, decision: 'approve_once',
    },
  }]);
  assert.deepEqual(tray.state.get().inbox, []);
  const again = mountTray([COMMAND]);
  again.q('[data-action="deny"]').click();
  await again.settle();
  assert.equal(again.sent[0].params.decision, 'deny');
  assert.equal(again.sent[0].params.input_digest, DIGEST);
});

test('a parked card answers through parked.resolve with its own ids and digest', async () => {
  const tray = mountTray([PARKED]);
  tray.q('[data-action="allow-once"]').click();
  await tray.settle();
  assert.deepEqual(tray.sent, [{
    operation: 'parked.resolve',
    params: { parked_id: 'pk1', call_id: 'c3', input_digest: DIGEST, decision: 'approve_once' },
  }]);
  const denied = mountTray([PARKED]);
  denied.q('[data-action="deny"]').click();
  await denied.settle();
  assert.equal(denied.sent[0].params.decision, 'deny');
});

test('a card with no command or file facts has no buttons and opens the screen', () => {
  const tray = mountTray([BARE]);
  assert.equal(tray.q('[data-action="allow-once"]'), null);
  assert.equal(tray.q('[data-action="deny"]'), null);
  tray.q('[data-item-key] .rp-row').click();
  assert.deepEqual(tray.navCalls, [['go', 'approval', { key: itemKey(BARE) }]]);
});

test('questions and plan decisions have no card buttons and open their own screens', () => {
  const tray = mountTray([QUESTION, PLAN]);
  assert.equal(tray.all('[data-action="allow-once"]').length, 0);
  const rows = tray.all('[data-item-key] .rp-row');
  rows[0].click();
  rows[1].click();
  assert.deepEqual(tray.navCalls, [['go', 'question', { key: itemKey(QUESTION) }], ['go', 'plan', { key: itemKey(PLAN) }]]);
});

test('a card the PC answered first says Answered on your PC and the item leaves the tray', async () => {
  const stale = Object.assign(new Error('stale'), { reason: 'stale_approval' });
  const tray = mountTray([COMMAND, EDIT], { command: () => { throw stale; } });
  tray.q('[data-action="allow-once"]').click();
  await tray.settle();
  assert.equal(tray.all('[data-item-key]').length, 1);
  assert.equal(tray.q('[data-role="notice"]').textContent, 'Answered on your PC.');
  assert.deepEqual(tray.state.get().inbox.map((item) => item.approval_id), ['ap2']);
});

test('any other refusal is shown plainly and the item stays', async () => {
  const refusal = Object.assign(new Error('no'), { reason: 'desktop_only' });
  const tray = mountTray([COMMAND], { command: () => { throw refusal; } });
  tray.q('[data-action="allow-once"]').click();
  await tray.settle();
  assert.equal(tray.all('[data-item-key]').length, 1);
  assert.match(tray.q('[data-role="notice"]').textContent, /only be answered on your PC/);
});

test('the approval screen shows the command, where, the desktop-only line and the three answers', () => {
  const screen = mountScreen(createApprovalView, COMMAND);
  const text = screen.host.textContent;
  assert.deepEqual(screen.headers, [{ title: 'Tax notes', sub: 'Jenny is waiting on you' }]);
  assert.match(text, /Tax notes/);
  assert.match(text, /Run a command/);
  assert.equal(screen.q('pre').textContent, 'npm test -- totals');
  assert.match(text, /“Always allow” is set on the desktop, not from a phone\./);
  assert.ok(screen.q('[data-action="deny"]'));
  assert.ok(screen.q('[data-action="allow-once"]'));
  assert.ok(screen.q('[data-action="deny-guided"]'));
});

test('an edit shows as a unified diff with added and removed lines marked and no wrapping', () => {
  const screen = mountScreen(createApprovalView, EDIT);
  const lines = screen.all('.file-diff-body .diff-line');
  const byText = (value) => lines.find((node) => node.querySelector('.diff-content').textContent === value);
  assert.ok(byText('new line').classList.contains('diff-line-add'));
  assert.ok(byText('old line').classList.contains('diff-line-remove'));
  assert.ok(byText('keep').classList.contains('diff-line-context'));
  assert.match(screen.host.textContent, /\+3 −1/);
});

test('Deny and say why opens a sheet with one text field and sends deny_guided with the guidance', async () => {
  const screen = mountScreen(createApprovalView, COMMAND);
  screen.q('[data-action="deny-guided"]').click();
  const field = screen.q('.rp-sheet .inv-text-field-control');
  assert.ok(field);
  field.value = 'Run it on the small set first';
  screen.q('.rp-sheet [data-action="send-guidance"]').click();
  await screen.settle();
  assert.deepEqual(screen.sent[0], {
    operation: 'approval.resolve',
    params: {
      session_id: 's1', stream_id: 'st1', approval_id: 'ap1', call_id: 'c1', decision_revision: REV, input_digest: DIGEST,
      decision: 'deny_guided', guidance: 'Run it on the small set first',
    },
  });
  assert.deepEqual(screen.navCalls.at(-1), ['back']);
});

test('Allow once on the screen answers and returns to the list', async () => {
  const screen = mountScreen(createApprovalView, COMMAND);
  screen.q('[data-action="allow-once"]').click();
  await screen.settle();
  assert.equal(screen.sent[0].params.decision, 'approve_once');
  assert.deepEqual(screen.navCalls.at(-1), ['back']);
  assert.deepEqual(screen.state.get().inbox, []);
});

test('a stale answer on the screen says Answered on your PC and returns to the list', async () => {
  const stale = Object.assign(new Error('stale'), { reason: 'stale_approval' });
  const screen = mountScreen(createApprovalView, COMMAND, { command: () => { throw stale; } });
  screen.q('[data-action="deny"]').click();
  await screen.settle();
  assert.equal(screen.q('[data-role="notice"]').textContent, 'Answered on your PC.');
  assert.deepEqual(screen.state.get().inbox, []);
  assert.deepEqual(screen.navCalls.at(-1), ['back']);
});

test('an item withdrawn while the screen is open closes it with the same note', () => {
  const screen = mountScreen(createApprovalView, COMMAND);
  screen.state.set({ inbox: [] });
  assert.equal(screen.q('[data-role="notice"]').textContent, 'Answered on your PC.');
  assert.deepEqual(screen.navCalls.at(-1), ['back']);
});

test('an item that goes because its chat left the phone says the chat is gone; one whose chat is still listed says answered', () => {
  const open = (sessions) => {
    const r = rig([COMMAND]);
    r.state.set({ sessions });
    const view = createApprovalView({ state: r.state, transport: r.transport, nav: r.nav, jt });
    view.mount(r.host, { key: itemKey(COMMAND) });
    return r;
  };
  const gone = open([{ session_id: 's1' }]);
  gone.state.set({ sessions: [], inbox: [] });
  assert.equal(gone.q('[data-role="notice"]').textContent, 'That chat is no longer available on this phone.');
  assert.equal(gone.state.get().notice, 'gone');
  assert.deepEqual(gone.navCalls.at(-1), ['back']);
  const answered = open([{ session_id: 's1' }]);
  answered.state.set({ inbox: [] });
  assert.equal(answered.q('[data-role="notice"]').textContent, 'Answered on your PC.');
  assert.equal(answered.state.get().notice, 'answered');
  const unlisted = open([]);
  unlisted.state.set({ inbox: [] });
  assert.equal(unlisted.state.get().notice, 'answered', 'a chat that was never in the list cannot be told gone');
});

test('a parked item uses parked.resolve, with Deny and say why because the server schema accepts guidance', async () => {
  const screen = mountScreen(createApprovalView, PARKED);
  assert.match(screen.host.textContent, /waited since/);
  assert.ok(screen.q('[data-action="deny-guided"]'));
  screen.q('[data-action="allow-once"]').click();
  await screen.settle();
  assert.equal(screen.sent[0].operation, 'parked.resolve');
  assert.equal(screen.sent[0].params.parked_id, 'pk1');
});

test('Deny and say why on a parked item sends the guidance through parked.resolve', async () => {
  const screen = mountScreen(createApprovalView, PARKED);
  screen.q('[data-action="deny-guided"]').click();
  screen.q('.rp-sheet .inv-text-field-control').value = 'Delete only the temp folder';
  screen.q('.rp-sheet [data-action="send-guidance"]').click();
  await screen.settle();
  assert.deepEqual(screen.sent[0], {
    operation: 'parked.resolve',
    params: { parked_id: 'pk1', call_id: 'c3', input_digest: DIGEST, decision: 'deny_guided', guidance: 'Delete only the temp folder' },
  });
});

test('an item that cannot be allowed here says why and keeps Deny', () => {
  const screen = mountScreen(createApprovalView, { ...COMMAND, can_allow: false });
  assert.equal(screen.q('[data-action="allow-once"]').disabled, true);
  assert.match(screen.host.textContent, /can only be allowed on your PC/);
  assert.equal(screen.q('[data-action="deny"]').disabled, false);
});

test('a card answers in one tap only over the whole command or a whole diff; a cut summary opens the screen', () => {
  const longCommand = { ...COMMAND, summary: 'npm test -- tot…', exact: { fields: [{ name: 'command', text: 'npm test -- tot' }], complete: false } };
  const noExact = { ...COMMAND, approval_id: 'ap3', call_id: 'c6', exact: undefined };
  const cutDiff = { ...EDIT, approval_id: 'ap4', call_id: 'c7', diff: { ...EDIT.diff, truncated: true } };
  const parkedEdit = { ...PARKED, parked_id: 'pk2', tool_name: 'edit_file', preview: 'notes/budget.md', exact: undefined };
  for (const item of [longCommand, noExact, cutDiff, parkedEdit]) {
    assert.equal(describeItem(item, jt).canAnswerInline, false, itemKey(item));
  }
  assert.equal(describeItem(COMMAND, jt).canAnswerInline, true);
  assert.equal(describeItem(EDIT, jt).canAnswerInline, true);
  // The card's fact is the exact text, not the redacted summary.
  assert.match(describeItem({ ...COMMAND, summary: 'npm test -- ***' }, jt).fact, /npm test -- totals/);
  const tray = mountTray([longCommand], {});
  assert.equal(tray.all('[data-action="allow-once"]').length, 0);
});

test('the approval screen shows every exact field and keeps Allow once off when the text is not whole', () => {
  const multi = { ...COMMAND, exact: { fields: [{ name: 'command', text: 'npm test' }, { name: 'cwd', text: 'C:/work/tax' }], complete: true } };
  const shown = mountScreen(createApprovalView, multi);
  const blocks = shown.host.querySelectorAll('pre');
  assert.deepEqual(Array.from(blocks, (node) => node.textContent), ['npm test', 'C:/work/tax']);
  assert.match(shown.host.textContent, /cwd/);
  assert.equal(shown.q('[data-action="allow-once"]').disabled, false);
  const cut = mountScreen(createApprovalView, { ...COMMAND, exact: { fields: [{ name: 'command', text: 'npm test -- tot' }], complete: false } });
  assert.equal(cut.q('[data-action="allow-once"]').disabled, true);
  assert.match(cut.host.textContent, /too long to show whole here/);
  assert.equal(cut.q('[data-action="deny"]').disabled, false);
});

test('the question screen sends the chosen option and an optional decline', async () => {
  const screen = mountScreen(createQuestionView, QUESTION);
  assert.match(screen.host.textContent, /Which year\?/);
  screen.q('[data-option-id="2026"]').click();
  screen.q('[data-action="send-answers"]').click();
  await screen.settle();
  assert.deepEqual(screen.sent[0], {
    operation: 'questions.answer',
    params: { session_id: 's1', stream_id: 'st1', question_ref: 'q1', answers: [{ question_id: 'qa', answer: '2026' }] },
  });
  const declined = mountScreen(createQuestionView, QUESTION);
  declined.q('[data-action="decline-questions"]').click();
  await declined.settle();
  assert.deepEqual(declined.sent[0], { operation: 'questions.decline', params: { session_id: 's1', stream_id: 'st1', question_ref: 'q1' } });
});

test('the plan screen builds, holds or revises with feedback and never offers Auto', async () => {
  const screen = mountScreen(createPlanView, PLAN);
  assert.match(screen.host.textContent, /Plan: split the totals/);
  assert.doesNotMatch(screen.host.textContent, /Auto/);
  screen.q('[data-action="plan-approve"]').click();
  await screen.settle();
  assert.deepEqual(screen.sent[0], {
    operation: 'plan.decide',
    params: { session_id: 's1', stream_id: 'st1', approval_id: 'pl1', decision_revision: REV, decision: 'approve' },
  });
  const revise = mountScreen(createPlanView, PLAN);
  revise.q('[data-action="plan-revise"]').click();
  revise.q('.rp-sheet .inv-text-field-control').value = 'Keep the rounding step';
  revise.q('.rp-sheet [data-action="send-feedback"]').click();
  await revise.settle();
  assert.equal(revise.sent[0].params.decision, 'revise');
  assert.equal(revise.sent[0].params.feedback, 'Keep the rounding step');
});

test('the diff view renders every line as text and keeps spaces and long lines unwrapped', () => {
  const dom = new JSDOM('<!doctype html><body></body>');
  const doc = dom.window.document;
  const hostile = '<img src=x onerror=alert(1)>';
  const node = renderDiff(doc, { path_label: hostile, unified: `--- a\n+++ b\n@@ -1 +1 @@\n-${hostile}\n+${'x'.repeat(400)}`, added: 1, removed: 1, truncated: true }, jt);
  doc.body.appendChild(node);
  assert.equal(doc.querySelectorAll('img').length, 0);
  assert.ok(node.textContent.includes(hostile));
  assert.equal(node.querySelector('.diff-line-remove .diff-content').textContent, hostile);
  assert.equal(node.querySelector('.diff-line-add .diff-content').textContent, 'x'.repeat(400));
  assert.match(node.textContent, /The rest of the change is not shown/);
  // Row 214 Q7: a change to a credentials file says so instead.
  const hidden = renderDiff(doc, { path_label: '.env', unified: '', added: 2, removed: 0, truncated: true, sensitive: true }, jt);
  assert.match(hidden.textContent, /^Contents hidden \(sensitive file\)\.$/);
  assert.equal(node.hasAttribute('data-wrap'), false, 'long lines are not wrapped until asked');
  // A file row escapes a path the same way, and nothing it writes into the page carries a style attribute.
  const row = fileRow(doc, { path: `${hostile}/${hostile}.js`, added: 1, removed: 0, note: hostile }, jt);
  doc.body.appendChild(row);
  assert.equal(doc.querySelectorAll('img, [style]:not(.file-diff-language-dot)').length, 0);
  assert.equal(row.querySelector('.file-diff-basename').textContent, '<img src=x onerror=alert(1)>.js');
  assert.ok(row.textContent.includes(hostile));
});

test('v1.1: the plan screen renders Markdown safely and the approval diff offers a Wrap lines toggle', () => {
  const mdPlan = {
    ...PLAN,
    summary: '## Steps\n\n- **Split** the totals\n\n```js\nrun()\n```\n\n<script>alert(1)</script><img src=x onerror=alert(2)>',
  };
  const planScreen = mountScreen(createPlanView, mdPlan);
  assert.equal(planScreen.q('[data-role="plan-body"] h2').textContent, 'Steps');
  assert.equal(planScreen.q('[data-role="plan-body"] strong').textContent, 'Split');
  assert.ok(planScreen.q('[data-action="copy-code"]'));
  assert.equal(planScreen.q('script'), null);
  assert.equal(planScreen.q('img'), null);

  const editScreen = mountScreen(createApprovalView, EDIT);
  const toggle = editScreen.q('[data-action="toggle-wrap"]');
  assert.ok(toggle);
  assert.equal(editScreen.q('.file-diff-body').getAttribute('data-wrap'), null);
  toggle.click();
  assert.equal(editScreen.q('.file-diff-body').getAttribute('data-wrap'), 'true');
});

test('row 214 S7: hidden-contents writes (live and parked) show counts, no contents, and enable Allow once on the phone', async () => {
  const hiddenLive = {
    ...COMMAND,
    approval_id: 'ap_env',
    call_id: 'c_env',
    tool_name: 'write_file',
    summary: 'Write .env',
    diff: null,
    exact: { fields: [{ name: 'path', text: '.env' }], complete: true, sensitive: true, hidden: { kind: 'write', lines: 3 } },
  };
  const hiddenParked = {
    ...PARKED,
    parked_id: 'pk_env',
    call_id: 'c_pk_env',
    tool_name: 'edit_file',
    preview: 'Edit .env',
    exact: { fields: [{ name: 'file_path', text: '.env' }], complete: true, sensitive: true, hidden: { kind: 'edit', edits: 2, added_lines: 4, removed_lines: 1 } },
  };
  const liveInfo = describeItem(hiddenLive, jt);
  assert.equal(liveInfo.what, 'Write .env');
  assert.match(liveInfo.fact, /Contents hidden \(sensitive file\): 3 lines/);
  assert.equal(liveInfo.canAnswerInline, true);

  const liveScreen = mountScreen(createApprovalView, hiddenLive);
  assert.match(liveScreen.host.textContent, /Contents hidden \(sensitive file\): 3 lines/);
  assert.doesNotMatch(liveScreen.host.textContent, /can only be allowed on your PC/);
  assert.equal(liveScreen.q('[data-action="allow-once"]').disabled, false);
  liveScreen.q('[data-action="allow-once"]').click();
  await liveScreen.settle();
  assert.equal(liveScreen.sent[0].operation, 'approval.resolve');
  assert.equal(liveScreen.sent[0].params.decision, 'approve_once');

  const parkedScreen = mountScreen(createApprovalView, hiddenParked);
  assert.match(parkedScreen.host.textContent, /Contents hidden \(sensitive file\): 2 edits, \+4 −1/);
  assert.equal(parkedScreen.q('[data-action="allow-once"]').disabled, false);
  parkedScreen.q('[data-action="allow-once"]').click();
  await parkedScreen.settle();
  assert.equal(parkedScreen.sent[0].operation, 'parked.resolve');
  assert.equal(parkedScreen.sent[0].params.decision, 'approve_once');
});

test('the approval screen prints the counts once and keeps the file name under the diff', () => {
  const screen = mountScreen(createApprovalView, EDIT);
  assert.equal(screen.host.textContent.split('+3').length - 1, 1);
  assert.ok(screen.all('.rp-note').some((node) => node.textContent === 'notes/budget.md'));
});

test('a tray card stays the same node across an unrelated refresh, and only the pressed button is busy', async () => {
  let answer;
  const tray = mountTray([COMMAND, EDIT], { command: () => new Promise((resolve) => { answer = resolve; }) });
  const card = tray.q('[data-item-key]');
  const allow = card.querySelector('[data-action="allow-once"]');
  tray.state.set({ inbox: [{ ...COMMAND }, { ...EDIT }] });
  assert.equal(tray.q('[data-item-key]'), card, 'identical items keep their nodes');
  allow.click();
  assert.equal(allow.isConnected, true);
  assert.equal(allow.getAttribute('aria-busy'), 'true');
  assert.equal(allow.disabled, true);
  const deny = card.querySelector('[data-action="deny"]');
  assert.equal(deny.disabled, true);
  assert.equal(deny.getAttribute('aria-busy'), null);
  tray.state.set({ inbox: [{ ...COMMAND }, { ...EDIT }, { ...PARKED }] });
  assert.equal(tray.q('[data-item-key]'), card);
  assert.equal(allow.getAttribute('aria-busy'), 'true');
  answer({ resolved: true });
  await tray.settle();
  assert.equal(tray.all('[data-item-key]').length, 2);
});

test('a refusal gives the buttons back and the card stays; a changed digest draws a new card', async () => {
  const refusal = Object.assign(new Error('no'), { reason: 'network' });
  const tray = mountTray([COMMAND], { command: () => { throw refusal; } });
  const card = tray.q('[data-item-key]');
  card.querySelector('[data-action="deny"]').click();
  await tray.settle();
  assert.equal(tray.q('[data-item-key]'), card);
  for (const node of card.querySelectorAll('.rp-tray__acts button')) {
    assert.equal(node.disabled, false);
    assert.equal(node.getAttribute('aria-busy'), null);
  }
  assert.match(tray.q('[data-role="notice"]').textContent, /Could not reach your PC/);
  tray.state.set({ inbox: [{ ...COMMAND, input_digest: 'cd'.repeat(32) }] });
  assert.notEqual(tray.q('[data-item-key]'), card);
  assert.equal(tray.q('.rp-heading').textContent, 'Needs you');
});

test('the heading and the tray leave together with the last card', async () => {
  const tray = mountTray([COMMAND]);
  tray.q('[data-action="allow-once"]').click();
  await tray.settle();
  assert.equal(tray.q('[data-role="tray"]'), null);
  assert.equal(tray.q('.rp-heading'), null);
  tray.state.set({ inbox: [EDIT] });
  assert.ok(tray.q('[data-role="tray"] [data-item-key]'));
});

test('the pressed answer on a screen is busy while it is on its way and the others are only disabled', async () => {
  let fail;
  const screen = mountScreen(createApprovalView, COMMAND, { command: () => new Promise((resolve, reject) => { fail = reject; }) });
  screen.q('[data-action="deny"]').click();
  assert.equal(screen.q('[data-action="deny"]').getAttribute('aria-busy'), 'true');
  assert.equal(screen.q('[data-action="allow-once"]').getAttribute('aria-busy'), null);
  assert.equal(screen.q('[data-action="allow-once"]').disabled, true);
  fail(Object.assign(new Error('no'), { reason: 'network' }));
  await screen.settle();
  assert.equal(screen.q('[data-action="deny"]').getAttribute('aria-busy'), null);
  assert.equal(screen.q('[data-action="deny"]').disabled, false);
});

test('picking another option while answers are on their way leaves Send off', () => {
  const screen = mountScreen(createQuestionView, QUESTION, { command: () => new Promise(() => {}) });
  screen.q('[data-option-id="2026"]').click();
  screen.q('[data-action="send-answers"]').click();
  assert.equal(screen.q('[data-action="send-answers"]').getAttribute('aria-busy'), 'true');
  screen.q('[data-option-id="2025"]').click();
  assert.equal(screen.q('[data-action="send-answers"]').disabled, true);
});

test('Wrap lines keeps the screen where it was', () => {
  const screen = mountScreen(createApprovalView, EDIT);
  const body = screen.q('.rp-body');
  let top = 120;
  Object.defineProperty(body, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = value; } });
  const block = screen.q('.file-diff-body');
  const set = block.setAttribute.bind(block);
  block.setAttribute = (name, value) => { set(name, value); top = 0; };
  screen.q('[data-action="toggle-wrap"]').click();
  assert.equal(top, 120);
});

// Motion on: every animation waits until the test ends it.
function moving(items) {
  const r = rig(items);
  const runs = [];
  r.dom.window.Element.prototype.animate = function play(frames, options) {
    const run = { node: this, frames, options, cancel() {} };
    runs.push(run);
    return run;
  };
  const view = createInboxView({ state: r.state, transport: r.transport, nav: r.nav, jt });
  view.mount(r.host, {});
  return { ...r, runs };
}

test('an answered card holds what was sent before it closes; one answered elsewhere just closes', async () => {
  const tray = moving([COMMAND, EDIT, PARKED]);
  const [first, second] = tray.all('[data-item-key]');
  const spoken = tray.dom.window.document.body.appendChild(tray.dom.window.document.createElement('p'));
  spoken.dataset.role = 'announcer';
  first.querySelector('[data-action="deny"]').click();
  await tray.settle();
  assert.equal(first.querySelector('[data-role="receipt"]').textContent, 'Denied');
  assert.equal(spoken.textContent, 'Denied', 'and a screen reader says it');
  const held = tray.runs.find((run) => run.node === first);
  assert.ok(held.options.delay > 0);
  held.onfinish();
  assert.equal(first.isConnected, false);
  tray.state.set({ inbox: [PARKED] });
  assert.equal(second.querySelector('[data-role="receipt"]'), null);
  assert.equal(tray.runs.find((run) => run.node === second).options.delay, 0);
});

test('the last card closes together with its heading and tray', async () => {
  const tray = moving([COMMAND]);
  const needs = tray.q('.rp-needs');
  tray.q('[data-action="allow-once"]').click();
  await tray.settle();
  assert.equal(needs.querySelector('[data-role="receipt"]').textContent, 'Allowed once');
  assert.ok(needs.querySelector('.rp-heading') && needs.querySelector('[data-item-key]'), 'nothing has left on its own');
  const closing = tray.runs.find((run) => run.node === needs);
  assert.ok(closing.options.delay > 0);
  assert.equal(tray.runs.length, 1, 'one movement');
  closing.onfinish();
  assert.equal(tray.q('.rp-needs'), null);
});

// The desktop puts Allow once first; a habit from one page must give the same answer on the other.
test('Allow once comes before Deny on a Needs you card and on the approval screen', () => {
  const order = (root) => [...root.querySelectorAll('[data-action="allow-once"], [data-action="deny"]')].map((node) => node.getAttribute('data-action'));
  assert.deepEqual(order(mountTray([COMMAND]).host), ['allow-once', 'deny']);
  const screen = mountScreen(createApprovalView, COMMAND);
  assert.deepEqual(order(screen.host), ['allow-once', 'deny']);
  assert.equal(screen.doc.activeElement, screen.doc.body, 'no button is focused by default');
});
