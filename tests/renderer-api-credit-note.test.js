'use strict';

// new-test-file: the low-credit line and its ring hook are a new surface; renderer-api-provider-notice tests cover the first-send dialog.
const test = require('node:test');
const assert = require('node:assert/strict');

const { createApiCreditNote } = require('../renderer/chat/renderer-api-provider-notice');

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    map,
  };
}

function lowCredit(overrides = {}) {
  return { instanceId: 'inst-a', label: 'Anthropic', amountUsd: 50, spentUsd: 46.38, warnUsd: 5, estimateUsd: 3.62, low: true, ...overrides };
}

function harness(credit, options = {}) {
  const storage = options.storage || memoryStorage();
  const notices = [];
  const opened = [];
  let clock = options.now || new Date(2026, 11, 6, 10, 0, 0);
  const note = createApiCreditNote({
    getCredit: (modelId) => (String(modelId).startsWith('api-provider/inst-a/') ? credit : null),
    setNotice: (message, notice) => (options.refuse ? false : notices.push({ message, notice })),
    openConsole: () => opened.push('console'),
    storage,
    now: () => clock,
  });
  return { note, notices, opened, storage, setNow: (value) => { clock = value; } };
}

test('a low credit shows one warning line with the figures and an Open Console action', () => {
  const h = harness(lowCredit());
  assert.equal(h.note.maybeShow('s1', 'api-provider/inst-a/claude-sonnet-5-5'), true);
  assert.equal(h.notices.length, 1);
  const { message, notice } = h.notices[0];
  assert.equal(message, 'About $3.62 of Anthropic credit left (estimate), under the $5.00 you set.');
  assert.equal(notice.owner, 'credit:low');
  assert.equal(notice.tone, 'warning');
  assert.equal(notice.sessionId, 's1');
  assert.equal(notice.action.label, 'Open Console');
  assert.equal(typeof notice.action.actionId, 'string');
  assert.equal(h.storage.map.get('jenny.apiCreditLowNotice.inst-a'), '2026-12-06');
});

test('the action id runs openConsole', () => {
  const h = harness(lowCredit());
  h.note.maybeShow('s1', 'api-provider/inst-a/m');
  assert.equal(h.note.runAction(h.notices[0].notice.action.actionId), true);
  assert.deepEqual(h.opened, ['console']);
  assert.equal(h.note.runAction('unknown'), false);
});

test('once per local day per instance: a second call the same day is silent, the next day shows again', () => {
  const h = harness(lowCredit());
  assert.equal(h.note.maybeShow('s1', 'api-provider/inst-a/m'), true);
  assert.equal(h.note.maybeShow('s2', 'api-provider/inst-a/m'), false, 'another chat on the same instance, same day');
  h.setNow(new Date(2026, 11, 6, 23, 59, 0));
  assert.equal(h.note.maybeShow('s1', 'api-provider/inst-a/m'), false);
  h.setNow(new Date(2026, 11, 7, 0, 1, 0));
  assert.equal(h.note.maybeShow('s1', 'api-provider/inst-a/m'), true);
  assert.equal(h.notices.length, 2);
});

test('a credit that is not low, not set, or a model that is not an api-provider model shows nothing', () => {
  const ok = harness(lowCredit({ low: false, estimateUsd: 35.83 }));
  assert.equal(ok.note.maybeShow('s1', 'api-provider/inst-a/m'), false);
  const none = harness(null);
  assert.equal(none.note.maybeShow('s1', 'api-provider/inst-a/m'), false);
  const local = harness(lowCredit());
  assert.equal(local.note.maybeShow('s1', 'qwen3:8b'), false);
  assert.equal(local.note.maybeShow('s1', ''), false);
  assert.equal(ok.notices.length + none.notices.length + local.notices.length, 0);
  assert.equal(ok.storage.map.size + local.storage.map.size, 0, 'nothing is remembered for a note never shown');
});

test('an out-of-credit estimate reads as $0.00 and a hostile provider label stays plain text', () => {
  const h = harness(lowCredit({ estimateUsd: 0, label: '<b>X</b>' }));
  h.note.maybeShow('s1', 'api-provider/inst-a/m');
  assert.equal(h.notices[0].message, 'About $0.00 of <b>X</b> credit left (estimate), under the $5.00 you set.');
});

test('a throwing storage never blocks the line; the day is then remembered in memory', () => {
  const storage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  const h = harness(lowCredit(), { storage });
  assert.equal(h.note.maybeShow('s1', 'api-provider/inst-a/m'), true);
  assert.equal(h.note.maybeShow('s1', 'api-provider/inst-a/m'), false);
});

test('a line the notice slot refused does not use up the day, so the next chance shows it', () => {
  const storage = memoryStorage();
  const refused = harness(lowCredit(), { storage, refuse: true });
  assert.equal(refused.note.maybeShow('s1', 'api-provider/inst-a/m'), false);
  const shown = harness(lowCredit(), { storage });
  assert.equal(shown.note.maybeShow('s1', 'api-provider/inst-a/m'), true);
});

// The ring is the hook: it asks on a chat that opens or finishes a turn.
function ringHarness(t, { credit, model = 'api-provider/inst-a/claude-sonnet-5-5', snapshot } = {}) {
  const { JSDOM } = require('jsdom');
  const usageUtils = require('../renderer/chat/renderer-context-usage-utils');
  const { createShellContextRing } = require('../renderer/shell/renderer-shell-context-ring');
  const dom = new JSDOM('<div class="composer-wrap"><div id="slot"></div></div>');
  global.inventory = {
    chip: require('../renderer/inventory/chip'),
    popover: require('../renderer/inventory/popover'),
    actionButton: require('../renderer/inventory/action-button'),
  };
  usageUtils.clearAllUsage();
  t.after(() => { delete global.inventory; usageUtils.clearAllUsage(); });
  const listeners = new Set();
  const notices = [];
  const registered = new Map();
  const consoleOpens = [];
  const snapshots = [];
  const windowRef = {
    document: dom.window.document,
    localStorage: memoryStorage(),
    rendererApiProviderNotice: {
      ...require('../renderer/chat/renderer-api-provider-notice'),
      creditForModel: () => credit.current,
      subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    },
    rendererComposerV2Status: {
      setActiveComposerStatusNotice: (message, options) => notices.push({ message, options }),
      registerComposerNoticeAction: (id, fn) => { registered.set(id, fn); return () => {}; },
    },
    rendererShellRecoveryActions: { openConsoleBilling: () => consoleOpens.push('console') },
    jennyShell: { usage: { getSnapshot: async (request) => { snapshots.push(request); return snapshot; } } },
  };
  const state = {
    currentSessionId: 's1',
    sessions: [{ id: 's1', message_count: 2, preferred_model: model }],
    messagesBySession: new Map([['s1', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]]]),
    features: {}, status: {}, ui: {}, attachments: { queued: [] },
  };
  usageUtils.updateUsage('s1', {
    usage: { total_tokens: 1000, last_request_input_tokens: 1000, context_tokens_estimate: 1000,
      context_window: 100000, compact_threshold_tokens: 100000, model },
  });
  const slot = dom.window.document.getElementById('slot');
  const ring = createShellContextRing({
    state, windowRef, contextUsageModule: usageUtils, composerContextUsageSlot: slot,
    getCurrentRuntimePreferences: () => ({ preferredModel: model }),
    getCurrentVisibleMessages: () => state.messagesBySession.get('s1'),
  });
  return { ring, slot, notices, registered, consoleOpens, snapshots, listeners, usageUtils };
}

test('the ring asks the low-credit line once for a chat on an API model, and reads no spend or credit figure for itself', async (t) => {
  const credit = { current: lowCredit() };
  const h = ringHarness(t, {
    credit,
    snapshot: { session: { estimated_cost_usd: 1.84, cost_coverage: { estimated_cost_turns: 2 } }, session_window_limited: false },
  });
  h.ring.renderContextRing();
  h.ring.renderContextRing();
  h.ring.renderContextRing();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.notices.length, 1, 'repaints do not repeat the line');
  assert.equal(h.notices[0].options.owner, 'credit:low');
  assert.equal(h.snapshots.length, 0, 'the Session column is the only reader of this chat\'s spend (row 230)');
  assert.doesNotMatch(h.slot.textContent, /This chat so far|credit left/, 'the ring draws neither the spend nor the credit');
  // The action id the notice carries opens the Console.
  h.registered.get('credit-low-console')();
  assert.deepEqual(h.consoleOpens, ['console']);
  // A credit change repaints the ring (the next turn moved the credit).
  credit.current = lowCredit({ estimateUsd: 2.5 });
  for (const listener of h.listeners) listener();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.snapshots.length, 0, 'a credit change repaints without any usage read');
  assert.equal(h.notices.length, 1, 'still once that day');
});

test('a chat on a local model neither asks for the credit line nor shows a credit', async (t) => {
  const credit = { current: lowCredit() };
  const h = ringHarness(t, { credit, model: 'qwen3:8b', snapshot: { session: { estimated_cost_usd: 0, cost_coverage: {} } } });
  h.ring.renderContextRing();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.notices.length, 0);
  assert.equal(h.listeners.size, 0, 'no provider subscription for a local chat');
  assert.equal(h.snapshots.length, 0, 'a local chat makes no usage call');
  assert.match(h.slot.innerHTML, /composerContextRing/, 'the ring itself is drawn');
  assert.doesNotMatch(h.slot.textContent, /credit left|This chat/);
});
