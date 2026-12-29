'use strict';

// new-test-file: renderer-attention-inbox.test.js is at the 600-line guide; waiting rows are row 186

/**
 * Row 186 (deferred approvals): a tool-approval request nobody answered is kept by the main process for up to
 * 7 days. The "Needs you" inbox lists those waiting requests after the live approvals, loads them through
 * `tools.listParked`, answers them through `tools.answerParked` by their own id (never approve / deny), and
 * tells the desktop notifications which ones the first listing held, so a restart raises no toast for them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createAttentionInboxController } = require('../renderer/shell/renderer-attention-inbox');
const model = require('../renderer/shell/renderer-attention-inbox-model');
const inventoryActionButton = require('../renderer/inventory/action-button');
const { loadRendererApp } = require('./helpers/renderer-shell-harness');

const MARKUP = '<div class="titlebar-brand"><div class="workbench-health-pill-slot" id="workbenchHealthPillSlot"></div></div>'
  + '<div class="sidebar-history-content" id="sidebarHistoryContent"><div class="attention-inbox" id="attentionInbox" hidden></div></div>';

const T0 = new Date(2026, 10, 29, 3, 2).getTime();
const view = (id, extra = {}) => ({
  schema_version: 1, parked_id: id, kind: 'tool_approval', status: 'parked', closing_as: null, trigger: 'away',
  session_id: 'jenny', project_id: null, work_id: `work_${id}`, turn_id: 'turn_1', call_id: `call_${id}`, tool_name: 'write_file',
  policy_decision_id: '', preview: 'reports/overnight.md', origin: { application_turn: 'scheduled_check', label: 'Overnight summary' },
  parked_at: T0, expires_at: T0 + 7 * 86400000, ...extra,
});
const session = (id) => ({ id, title: `Chat ${id}`, pending_question_batch: null });
const live = (callId, sessionId = 'jenny') => ({ approvalId: `approval_${callId}`, callId, sessionId, toolName: 'run_command', input: { command: 'npm test' } });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { const out = {}; out.promise = new Promise((resolve, reject) => { out.resolve = resolve; out.reject = reject; }); return out; };

test('waiting rows follow the live approval rows, oldest first, and are always answerable', () => {
  const inbox = model.buildAttentionInbox({
    sessions: [session('jenny'), session('other')],
    pendingToolApprovals: new Map([['a1', live('call_live')], ['a2', live('call_live_2', 'other')]]),
    parkedToolApprovals: new Map([
      ['p_new', view('p_new', { parked_at: T0 + 2000 })],
      ['p_old', view('p_old', { parked_at: T0, session_id: 'other' })],
      ['p_mid', view('p_mid', { parked_at: T0 + 1000 })],
    ]),
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), ['approval:call_live', 'approval:call_live_2', 'parked:p_old', 'parked:p_mid', 'parked:p_new']);
  const [first] = inbox.rows.filter((row) => row.parked);
  assert.equal(first.kind, 'approval');
  assert.equal(first.parkedId, 'p_old');
  assert.equal(first.approvalId, '');
  assert.equal(first.callId, 'call_p_old');
  assert.equal(first.toolName, 'write_file');
  assert.equal(first.preview, 'reports/overnight.md');
  assert.equal(first.askedAt, T0);
  assert.deepEqual(first.origin, { applicationTurn: 'scheduled_check', label: 'Overnight summary' });
  assert.equal(first.canAllow, true);
  assert.equal(first.canAlwaysAllow, false);
  assert.equal(inbox.counts.approvals, 5);
  assert.equal(inbox.counts.answerable, 5);
});

// Gates sweep 2026-12-08: a tool with no input to show stored its own name as the preview ("chat_organize chat_organize").
test('a waiting row never repeats its tool name as the preview', () => {
  const inbox = model.buildAttentionInbox({
    sessions: [session('jenny')],
    pendingToolApprovals: new Map(),
    parkedToolApprovals: new Map([['p1', view('p1', { tool_name: 'chat_organize', preview: 'chat_organize' })]]),
  });
  assert.deepEqual(inbox.rows.map((row) => [row.toolName, row.preview]), [['chat_organize', '']]);
});

test('a view whose call has a live row, or whose chat is not listed, makes no row', () => {
  const inbox = model.buildAttentionInbox({
    sessions: [session('jenny')],
    pendingToolApprovals: new Map([['a1', live('call_p_live')]]),
    parkedToolApprovals: [view('p_live'), view('p_gone', { session_id: 'removed' }), view('p_ok'), null, { parked_id: 'p_bad' }],
  });
  assert.deepEqual(inbox.rows.map((row) => row.key), ['approval:call_p_live', 'parked:p_ok']);
  // Call ids repeat across chats (local engines number them per reply): another chat's live card hides nothing,
  // and a command whose exact text could not be rebuilt can only be refused.
  const other = model.buildAttentionInbox({
    sessions: [session('jenny'), session('other')],
    pendingToolApprovals: new Map([['a1', live('call_p1', 'other')]]),
    parkedToolApprovals: [view('p1'), view('p2', { exact_approval: null }), view('p3', { exact_approval: { sha256: 'a'.repeat(64), fields: [] } })],
  });
  assert.deepEqual(other.rows.map((row) => [row.key, row.canAllow]),
    [['approval:call_p1', true], ['parked:p1', true], ['parked:p2', false], ['parked:p3', true]]);
});

test('a waiting row is told apart by a source fingerprint that moves with the map', () => {
  const extras = { collapsed: false, stuckSends: [], questionCards: [], verdicts: [new Set(), new Set(), new Set()] };
  const state = (views) => ({ sessions: [session('jenny')], pendingToolApprovals: new Map(), parkedToolApprovals: new Map(views.map((v) => [v.parked_id, v])) });
  const fingerprint = (views) => model.sourceFingerprint(state(views), extras);
  const empty = fingerprint([]);
  assert.equal(empty, model.sourceFingerprint({ sessions: [session('jenny')], pendingToolApprovals: new Map() }, extras), 'no map, same as an empty one');
  const one = fingerprint([view('p1')]);
  assert.notEqual(one, empty);
  assert.notEqual(fingerprint([view('p1'), view('p2')]), one);
  assert.notEqual(fingerprint([view('p1', { origin: { application_turn: 'wake', label: 'Overnight summary' } })]), one);
  assert.equal(fingerprint([view('p1')]), one);
});

test('the third line says when it was asked, then what asked it when that is a known kind of turn', () => {
  const row = (origin) => ({ parked: true, askedAt: T0, origin });
  assert.match(model.policyLine(row({ applicationTurn: 'scheduled_check', label: 'x' })), /^Asked .+ · scheduled check$/);
  assert.match(model.policyLine(row({ applicationTurn: 'wake', label: 'x' })), /^Asked .+ · wake$/);
  assert.match(model.policyLine(row({ applicationTurn: 'digest', label: 'x' })), /^Asked [^·]+$/);
  assert.match(model.policyLine(row({ applicationTurn: '', label: '' })), /^Asked [^·]+$/);
});

function harness(options = {}) {
  const { window } = new JSDOM(MARKUP, { url: 'https://jenny.local/' });
  const calls = { answer: [], approve: [], deny: [], list: 0, rendered: 0, inboxRows: [], errors: [], logs: [], reread: [] };
  const bridge = { approve: (...a) => { calls.approve.push(a); return Promise.resolve(true); }, deny: (...a) => { calls.deny.push(a); return Promise.resolve(true); } };
  if (options.listParked !== null) bridge.listParked = () => { calls.list += 1; return options.listParked ? options.listParked(calls.list) : Promise.resolve({ ok: true, parked: [] }); };
  if (options.answerParked !== null) bridge.answerParked = (request) => { calls.answer.push(request); return options.answerParked ? options.answerParked(request) : Promise.resolve({ ok: true, status: 'resolved', work_id: 'w' }); };
  const listeners = [];
  const unsubscribed = [];
  if (options.onParkedChanged !== null) bridge.onParkedChanged = (listener) => { listeners.push(listener); return () => unsubscribed.push(listener); };
  window.jennyShell = { tools: bridge };
  const state = { currentSessionId: '', sessions: options.sessions || [session('jenny')], pendingToolApprovals: options.pendingToolApprovals || new Map() };
  const controller = createAttentionInboxController({
    windowRef: window, documentRef: window.document, state, host: window.document.getElementById('attentionInbox'),
    badgeAnchor: window.document.getElementById('workbenchHealthPillSlot'), actionButton: inventoryActionButton,
    facts: { getApprovalFacts: () => [], getApprovalCommandPreview: () => '' },
    onInboxRows: (rows, quiet) => calls.inboxRows.push({ keys: rows.map((row) => row.key), quiet }),
    callbacks: { renderChat: () => { calls.rendered += 1; }, rereadChat: (id) => calls.reread.push(id), appendClientLog: (...a) => calls.logs.push(a),
      showComposerActionError: (error, title) => calls.errors.push([error.message, title]) },
  });
  return { window, state, controller, calls, listeners, unsubscribed, doc: window.document,
    row: (key) => [...window.document.querySelectorAll('.attention-inbox__row')].find((node) => node.dataset.attentionKey === key) || null,
    rows: () => [...window.document.querySelectorAll('.attention-inbox__row')] };
}

test('the loader fills the map from listParked, skips malformed views and redraws the inbox and the chat', async () => {
  const h = harness({ listParked: async () => ({ ok: true, parked: [view('p2', { parked_at: T0 + 5 }), view('p1'), null, { parked_id: 'x' }, view('p3', { call_id: '' })] }) });
  await tick();
  assert.ok(h.state.parkedToolApprovals instanceof Map);
  assert.deepEqual([...h.state.parkedToolApprovals.keys()], ['p2', 'p1'], 'in the order given, nothing malformed');
  assert.equal(h.calls.rendered, 1);
  assert.deepEqual(h.rows().map((node) => node.dataset.attentionKey), ['parked:p1', 'parked:p2']);
  const row = h.row('parked:p1');
  assert.ok(row.classList.contains('attention-inbox__row--parked'));
  assert.ok(row.classList.contains('attention-inbox__row--approval'));
  assert.match(row.querySelector('.attention-inbox__policy').textContent, /^Asked .+ · scheduled check$/);
  assert.deepEqual([...row.querySelectorAll('.attention-inbox__action')].map((node) => node.textContent), ['Allow', 'Deny']);
  assert.equal(row.querySelector('.attention-inbox__action--allow').title, 'Allow this one call. The turn carries on from here.');
  assert.equal(row.querySelector('.attention-inbox__action--deny').title, 'Refuse this call. The turn ends.');
  assert.equal(row.querySelector('.attention-inbox__action--always'), null);
  assert.equal(h.doc.querySelector('.attention-inbox__count').textContent, '2');
});

test('a change event lists again and replaces the same map; a failed list leaves it as it was', async () => {
  const answers = [{ ok: true, parked: [view('p1')] }, { ok: true, parked: [view('p2')] }, { ok: false, code: 'CMP-X', reason: 'unavailable' }, 'reject', { ok: true, parked: 'nope' }];
  const h = harness({ listParked: (n) => (answers[n - 1] === 'reject' ? Promise.reject(new Error('down')) : Promise.resolve(answers[n - 1])) });
  await tick();
  const map = h.state.parkedToolApprovals;
  assert.deepEqual([...map.keys()], ['p1']);
  assert.equal(h.listeners.length, 1);
  h.listeners[0]({ session_ids: ['jenny'] });
  await tick();
  assert.ok(h.state.parkedToolApprovals === map, 'the same Map object');
  assert.deepEqual([...map.keys()], ['p2']);
  for (let i = 0; i < 3; i += 1) { h.listeners[0]({ session_ids: [] }); await tick(); }
  assert.deepEqual([...map.keys()], ['p2'], 'a refusal, a rejection and a malformed reply change nothing');
  assert.equal(h.calls.list, 5);
  assert.deepEqual(h.calls.reread, ['jenny'], 'the chat the change names is read again');
});

test('a newer list that resolves first wins over an older reply', async () => {
  const first = deferred();
  const second = deferred();
  const h = harness({ listParked: (n) => (n === 1 ? first.promise : second.promise) });
  h.listeners[0]({ session_ids: [] });
  second.resolve({ ok: true, parked: [view('new')] });
  await tick();
  first.resolve({ ok: true, parked: [view('old')] });
  await tick();
  assert.deepEqual([...h.state.parkedToolApprovals.keys()], ['new']);
});

test('without the bridge methods the inbox behaves as it does today, and dispose unsubscribes', async () => {
  const bare = harness({ listParked: null, answerParked: null, onParkedChanged: null });
  await tick();
  assert.equal(bare.state.parkedToolApprovals, undefined);
  assert.deepEqual(await bare.controller.refreshParkedApprovals(), false);
  bare.controller.render();
  assert.equal(bare.rows().length, 0);

  const h = harness({ listParked: async () => ({ ok: true, parked: [view('p1')] }) });
  await tick();
  h.controller.dispose();
  assert.equal(h.unsubscribed.length, 1);
  assert.equal(await h.controller.refreshParkedApprovals(), false, 'a reload after dispose changes nothing');
});

test('Allow on a waiting row answers by its parked id, never approve, and the row and the card leave', async () => {
  let answered = false;
  const h = harness({ listParked: async () => ({ ok: true, parked: [{ ...view('p1'), ...(answered ? { status: 'approved' } : {}) }] }),
    answerParked: async () => { answered = true; return { ok: true, status: 'approved', work_id: 'work_1' }; } });
  await tick();
  const renderedBefore = h.calls.rendered;
  h.row('parked:p1').querySelector('.attention-inbox__action--allow').click();
  assert.ok([...h.row('parked:p1').querySelectorAll('.attention-inbox__action')].every((node) => node.disabled), 'busy while in flight');
  await tick();
  assert.deepEqual(h.calls.answer, [{ parked_id: 'p1', decision: 'approve' }]);
  assert.deepEqual([h.calls.approve, h.calls.deny], [[], []]);
  assert.equal(h.row('parked:p1'), null);
  assert.equal(h.state.parkedToolApprovals.get('p1').status, 'approved', 'the chat card stays, answered, until the list drops it');
  assert.ok(h.calls.rendered > renderedBefore);
  assert.equal(h.state.inactiveApprovalCallIds, undefined);
});

test('Deny on a waiting row answers deny and folds the chat card for that call', async () => {
  const h = harness({ listParked: async () => ({ ok: true, parked: [view('p1')] }) });
  await tick();
  h.row('parked:p1').querySelector('.attention-inbox__action--deny').click();
  await tick();
  assert.deepEqual(h.calls.answer, [{ parked_id: 'p1', decision: 'deny' }]);
  assert.deepEqual([...h.state.inactiveApprovalCallIds], ['call_p1']);
  assert.deepEqual([h.calls.approve, h.calls.deny], [[], []]);
});

test('an answer given on the chat card updates what is held once: Allow keeps the card answered, Deny folds it', async () => {
  let status = 'parked';
  const h = harness({ listParked: async () => ({ ok: true, parked: status === 'gone' ? [] : [{ ...view('p1'), status }] }) });
  await tick();
  const [rendered, listed] = [h.calls.rendered, h.calls.list];
  status = 'approved';
  h.controller.dropParked({ parkedId: 'p1', callId: 'call_p1' }, 'approve');
  assert.equal(h.state.parkedToolApprovals.get('p1').status, 'approved');
  assert.equal(h.row('parked:p1'), null, 'an answered request leaves Needs you at once');
  await tick();
  assert.deepEqual([h.calls.rendered, h.calls.list], [rendered + 1, listed + 1], 'the same list back from main draws nothing more');
  status = 'gone';
  h.controller.dropParked({ parkedId: 'p1', callId: 'call_p1' }, 'deny');
  assert.equal(h.state.parkedToolApprovals.has('p1'), false);
  assert.deepEqual([...h.state.inactiveApprovalCallIds], ['call_p1']);
  await tick();
  assert.equal(h.calls.rendered, rendered + 2);
});

test('a refused answer raises the notice once and lists again; a request main still holds stays answerable', async () => {
  const h = harness({ listParked: async () => ({ ok: true, parked: [view('p1')] }), answerParked: async () => ({ ok: false, code: 'CMP-X', reason: 'stale' }) });
  await tick();
  const listed = h.calls.list;
  h.row('parked:p1').querySelector('.attention-inbox__action--allow').click();
  await tick();
  assert.equal(h.row('parked:p1').querySelector('.attention-inbox__stale'), null, 'the list, not a mark on the row, says whether it is gone');
  assert.equal(h.row('parked:p1').querySelector('.attention-inbox__action--allow').disabled, false);
  assert.deepEqual(h.calls.errors, [['This approval request was already resolved or is no longer active.', 'Approval Failed']]);
  assert.equal(h.calls.list, listed + 1);
  assert.equal(h.state.parkedToolApprovals.has('p1'), true, 'the list, not the click, says it is gone');
});

test('the desktop notifications are told which waiting rows the first listing held', async () => {
  const lists = [{ ok: true, parked: [view('p_start')] }, { ok: true, parked: [view('p_start'), view('p_late')] }];
  const h = harness({ listParked: async (n) => lists[n - 1] });
  await tick();
  h.listeners[0]({ session_ids: ['jenny'] });
  await tick();
  const last = h.calls.inboxRows.at(-1);
  assert.deepEqual(last.keys, ['parked:p_start', 'parked:p_late']);
  assert.equal(last.quiet.quietKeys.has('parked:p_start'), true);
  assert.equal(last.quiet.quietKeys.has('parked:p_late'), false);
});

// The app's own wrapper passes that second argument on. It once dropped it, and every request that was
// waiting at startup would have raised its toast again. The real app boots in the harness' JSDOM with the two
// controller factories wrapped to record what the wrapper hands the notifications controller.
test('the app wrapper hands the notifications controller the inbox quiet argument', async (t) => {
  let inboxOptions = null;
  const received = [];
  const app = await loadRendererApp({ beforeRendererBoot(window) {
    const inbox = window.rendererAttentionInbox;
    const createInbox = inbox.createAttentionInboxController;
    inbox.createAttentionInboxController = (options) => { inboxOptions = options; return createInbox(options); };
    const notifications = window.rendererDesktopNotifications;
    const createNotifications = notifications.createDesktopNotificationsController;
    notifications.createDesktopNotificationsController = (options) => {
      const controller = createNotifications(options);
      const onInboxRows = controller.onInboxRows;
      controller.onInboxRows = (...args) => { received.push(args); return onInboxRows(...args); };
      return controller;
    };
  } });
  t.after(() => app.dispose());
  assert.equal(typeof inboxOptions?.onInboxRows, 'function', 'the app builds the inbox with a notifications hook');
  const quiet = { quietKeys: new Set(['parked:p_start']) };
  const before = received.length;
  inboxOptions.onInboxRows([], quiet);
  assert.equal(received.length, before + 1, 'the wrapper calls the notifications controller');
  assert.equal(received.at(-1)[1], quiet, 'the quiet set reaches the notifications controller');
});

// The desktop notifications' half (renderer-desktop-notifications.js): a waiting row is a row in the same inbox
// and raises the same toast, once.
const { createDesktopNotificationsController } = require('../renderer/shell/renderer-desktop-notifications');

function toastSetup() {
  const sent = [];
  const state = { sessions: [{ id: 's1', title: 'Budget review' }, { id: 's2', title: '' }], messagesBySession: new Map(), pendingStreams: new Map() };
  const controller = createDesktopNotificationsController({ state, callbacks: {},
    bridge: { notify: (candidate) => { sent.push(candidate); }, onOpen: () => () => {} } });
  return { controller, sent, state };
}
const liveRow = (callId) => ({ key: `approval:${callId}`, kind: 'approval', sessionId: 's1', sessionTitle: 'Budget review', toolName: 'write_file', callId });
const parkedRow = (parkedId, callId = `call_${parkedId}`) => ({
  key: `parked:${parkedId}`, kind: 'approval', parked: true, parkedId, sessionId: 's1', sessionTitle: 'Budget review',
  callId, approvalId: '', toolName: 'write_file', preview: 'notes.md', askedAt: 1, expiresAt: 2,
  origin: { applicationTurn: 'scheduled_check', label: 'Overnight summary' }, canAllow: true, canAlwaysAllow: false,
});

test('toasts: a waiting row that appears after seeding raises one Needs your permission toast, never on the seeding pass', () => {
  const { controller, sent } = toastSetup();
  assert.deepEqual(controller.onInboxRows([parkedRow('p0')]), [], 'present at startup: nothing');
  assert.deepEqual(controller.onInboxRows([parkedRow('p0'), parkedRow('p1')]).map((c) => c.key), ['inbox:parked:p1']);
  assert.deepEqual(sent, [{ category: 'permissions', key: 'inbox:parked:p1', sessionId: 's1', title: 'Needs your permission', body: 'write_file · Budget review' }]);
  controller.onInboxRows([parkedRow('p0'), parkedRow('p1')]);
  controller.onInboxRows([parkedRow('p1')]);
  assert.equal(sent.length, 1, 'never twice for the same parked id');
});

test('toasts: a waiting row is not mistaken for a rehydrated live approval, even for a call the map still names', () => {
  const { controller, sent, state } = toastSetup();
  state.pendingToolApprovals = new Map([['call_p1', { callId: 'call_p1', approvalId: 'call_p1', sessionId: 's1', toolName: 'write_file', rehydrated: true }]]);
  controller.onInboxRows([]);
  controller.onInboxRows([parkedRow('p1')]);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:parked:p1']);
});

test('toasts: a live card that turns into a waiting row for the same call raises no second toast', () => {
  const { controller, sent } = toastSetup();
  controller.onInboxRows([]);
  controller.onInboxRows([liveRow('c1')]);
  controller.onInboxRows([]); // the live row left before the list arrived
  controller.onInboxRows([parkedRow('p1', 'c1')]);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:approval:c1']);
  controller.onInboxRows([parkedRow('p1', 'c1'), parkedRow('p2', 'c2')]);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:approval:c1', 'inbox:parked:p2'], 'another call still raises one');
  // The same call id in another chat is another call.
  controller.onInboxRows([parkedRow('p1', 'c1'), parkedRow('p2', 'c2'), { ...parkedRow('p3', 'c1'), sessionId: 's2' }]);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:approval:c1', 'inbox:parked:p2', 'inbox:parked:p3']);
});

test('toasts: a seeded live row that later waits does raise its toast, and the first listing\'s waiting rows stay quiet', () => {
  const { controller, sent } = toastSetup();
  controller.onInboxRows([liveRow('c1')]); // seeding: no toast, so none was raised for c1
  controller.onInboxRows([]);
  controller.onInboxRows([parkedRow('p1', 'c1')]);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:parked:p1']);
  const quiet = { quietKeys: new Set(['parked:p_start']) };
  controller.onInboxRows([parkedRow('p1', 'c1'), parkedRow('p_start')], quiet);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:parked:p1'], 'listed at startup, after the seeding pass');
  controller.onInboxRows([parkedRow('p1', 'c1'), parkedRow('p_start'), parkedRow('p_late')], quiet);
  assert.deepEqual(sent.map((c) => c.key), ['inbox:parked:p1', 'inbox:parked:p_late']);
});

test('a command its card cannot show whole offers no Allow and no Always here either (JB-683)', () => {
  const rowFor = (exactApproval) => model.buildAttentionInbox({
    pendingToolApprovals: [{ approvalId: 'appr-1', callId: 'call-1', streamId: 'stream-1', toolName: 'run_command', input: { command: 'npm test' }, sessionId: 's1', exactApproval }],
    sessions: [{ id: 's1', title: 'Chat s1' }],
  }).rows[0];
  assert.equal(rowFor({ schema_version: 1, too_large: true, bytes: 40000, limit_bytes: 32768 }).canAllow, false);
  assert.equal(rowFor({ schema_version: 1, fields: 'broken' }).canAllow, false);
  assert.equal(rowFor({ schema_version: 1, fields: [{ name: 'command', text: 'npm test' }], bytes: 8, sha256: 'a'.repeat(64) }).canAllow, true);
});
