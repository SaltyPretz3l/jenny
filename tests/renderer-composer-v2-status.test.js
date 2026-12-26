const test = require('node:test');
const assert = require('node:assert/strict');

const { createComposerV2StatusController } = require('../renderer/chat/renderer-composer-v2-status');
const { createMultiStreamController } = require('../renderer/chat/renderer-multi-stream-utils');
const { budgetAttachmentEntries } = require('../services/attachment-service');

test('composer status delegates stream wrappers to the multi-stream controller', () => {
  const previousController = global.rendererMultiStreamController;
  const state = {
    currentSessionId: 'session-1',
    attachments: {},
    ui: {},
    pendingToolApprovals: new Map(),
    activeStreamId: '',
    activeStreamSessionId: '',
    sendPreflight: null,
  };
  const multiStreamController = createMultiStreamController({
    getState: () => state,
    appendClientLog() {},
  });
  global.rendererMultiStreamController = multiStreamController;

  try {
    const controller = createComposerV2StatusController({
      state,
      callbacks: {
        appendClientLog() {},
        getRendererElapsedMs() { return 0; },
      },
    });

    multiStreamController.registerStream('session-1', 'stream-1');
    multiStreamController.registerStream('session-2', 'stream-2');
    multiStreamController.registerPreflight('session-1', { pending: true, sessionId: 'session-1', streamId: '' });

    assert.equal(controller.isSessionStreaming('session-1'), true);
    assert.equal(controller.isAnySendBusy(), true);
    assert.equal(controller.isSendBusy(), true);
    assert.deepEqual(controller.getStreamingSessionIds().sort(), ['session-1', 'session-2']);
  } finally {
    global.rendererMultiStreamController = previousController;
  }
});

test('files over the limit are counted the same whether main or the full tray turned them away', () => {
  const controller = createComposerV2StatusController({
    state: { attachments: {}, ui: {}, pendingToolApprovals: new Map() },
    callbacks: { appendClientLog() {}, getRendererElapsedMs() { return 0; } },
  });
  const over = { path: 'x', reason: 'Attachment limit reached (20 files max).' };
  assert.equal(controller.buildAttachmentToastMessage({ accepted: [], rejected: [over, over] }, 1, 20),
    'Added 20 attachments. 3 files were not added: a message takes up to 20.');
  assert.match(controller.buildAttachmentToastMessage({ accepted: [], rejected: [over, { path: 'y', reason: 'Too large.' }] }, 0, 1), /Too large\..*1 file was not added/);
});

test('composer status only treats the active session as busy while background sessions stream', () => {
  const previousController = global.rendererMultiStreamController;
  const state = {
    currentSessionId: 'session-1',
    attachments: {},
    ui: {},
    pendingToolApprovals: new Map(),
    activeStreamId: '',
    activeStreamSessionId: '',
    sendPreflight: null,
  };
  const multiStreamController = createMultiStreamController({
    getState: () => state,
    appendClientLog() {},
  });
  global.rendererMultiStreamController = multiStreamController;

  try {
    const controller = createComposerV2StatusController({
      state,
      callbacks: {
        appendClientLog() {},
        getRendererElapsedMs() { return 0; },
      },
    });

    multiStreamController.registerStream('session-2', 'stream-2');
    multiStreamController.registerPreflight('session-2', {
      pending: true,
      sessionId: 'session-2',
      streamId: '',
    });

    assert.equal(controller.isSessionStreaming('session-1'), false);
    assert.equal(controller.isSessionStreaming('session-2'), true);
    assert.equal(controller.isSendBusy(), false);
    assert.equal(controller.isAnySendBusy(), true);
  } finally {
    global.rendererMultiStreamController = previousController;
  }
});

// Phase 10 Track A5 — syncLegacyBusySnapshots bridges the multiStreamController
// (authoritative) to the legacy state fields (state.activeStreamSessionId,
// state.activeStreamId, state.sendPreflight) that 9+ chat-side consumers still
// read. The bridge is private but is fired from each mutation site in the
// controller; if a future change adds a write-point without calling sync, the
// legacy fields silently desync. These tests pin the bridge invariant after
// each representative mutation so the regression is caught immediately.

function buildBridgeHarness() {
  const previousController = global.rendererMultiStreamController;
  const state = {
    currentSessionId: 'session-bridge-1',
    attachments: {},
    ui: {},
    pendingToolApprovals: new Map(),
    activeStreamId: '',
    activeStreamSessionId: '',
    sendPreflight: null,
  };
  const multiStreamController = createMultiStreamController({
    getState: () => state,
    appendClientLog() {},
  });
  global.rendererMultiStreamController = multiStreamController;
  const controller = createComposerV2StatusController({
    state,
    callbacks: {
      appendClientLog() {},
      getRendererElapsedMs() { return 0; },
    },
  });
  return {
    state,
    controller,
    multiStreamController,
    restore() {
      global.rendererMultiStreamController = previousController;
    },
  };
}

function assertBridgeInvariant(state, multiStreamController, label) {
  const expectedActiveSessionId = multiStreamController.isSessionStreaming(state.currentSessionId)
    ? state.currentSessionId
    : String(multiStreamController.getStreamingSessionIds()[0] || '');
  const expectedActiveStreamId = expectedActiveSessionId
    ? String(multiStreamController.getStreamIdForSession(expectedActiveSessionId) || '')
    : '';
  const expectedPreflightSessionId = multiStreamController.getPreflight?.(state.currentSessionId)
    ? state.currentSessionId
    : String(multiStreamController.getPreflightSessionIds?.()[0] || '');
  const expectedPreflight = expectedPreflightSessionId
    ? (multiStreamController.getPreflight?.(expectedPreflightSessionId) || null)
    : null;
  assert.equal(
    state.activeStreamSessionId,
    expectedActiveSessionId,
    `${label}: state.activeStreamSessionId must mirror multiStreamController authority`
  );
  assert.equal(
    state.activeStreamId,
    expectedActiveStreamId,
    `${label}: state.activeStreamId must mirror multiStreamController authority`
  );
  assert.equal(
    state.sendPreflight,
    expectedPreflight,
    `${label}: state.sendPreflight must mirror multiStreamController authority`
  );
}

test('syncLegacyBusySnapshots bridge: read-only checks (isSessionStreaming etc.) also re-sync', (t) => {
  // The bridge is invoked from BOTH read and write paths so a stale
  // pre-sync value can never leak to consumers that only read.
  const harness = buildBridgeHarness();
  t.after(() => harness.restore());

  harness.multiStreamController.registerStream('session-bridge-1', 'stream-bridge-1');
  // Mutate state.activeStreamSessionId directly to simulate desync.
  harness.state.activeStreamSessionId = 'session-stale';
  harness.state.activeStreamId = 'stream-stale';
  // First read through the controller must re-sync.
  harness.controller.isSessionStreaming('session-bridge-1');
  assertBridgeInvariant(
    harness.state,
    harness.multiStreamController,
    'after isSessionStreaming on a registered stream'
  );
});

test('composer status preserves warning tone for paste and attachment notices', () => {
  const state = {
    currentSessionId: 'session-1',
    attachments: {},
    ui: {},
    pendingToolApprovals: new Map(),
    activeStreamId: '',
    activeStreamSessionId: '',
    sendPreflight: null,
  };
  const controller = createComposerV2StatusController({
    state,
    callbacks: {
      appendClientLog() {},
      getRendererElapsedMs() { return 0; },
    },
  });

  controller.setComposerStatusNotice('Large paste added.', { tone: 'warning' });

  assert.equal(state.ui.composerStatusNoticeTone, 'warning');
});

test('split view W3-1: a notice records the session it belongs to; unkeyed and cleared notices carry none', () => {
  const state = { currentSessionId: 'session-1', attachments: {}, ui: {}, pendingToolApprovals: new Map() };
  const controller = createComposerV2StatusController({
    state,
    callbacks: { appendClientLog() {}, getRendererElapsedMs() { return 0; } },
  });
  controller.setComposerStatusNotice('Large paste added.', { tone: 'warning', owner: 'composer:paste-size', sessionId: ' session-2 ' });
  assert.equal(state.ui.composerStatusNoticeSessionId, 'session-2');
  controller.setComposerStatusNotice('Compacting context…', { owner: 'compaction:session-1' });
  assert.equal(state.ui.composerStatusNoticeSessionId, '', 'a writer that names no session stays unkeyed (pane 0\'s)');
  controller.setComposerStatusNotice('Large paste added.', { owner: 'composer:paste-size', sessionId: 'session-2' });
  controller.clearComposerStatusNotice();
  assert.equal(state.ui.composerStatusNoticeSessionId, '');
});

test('split view W3-1: setting or dropping a keyed notice routes a composer sync to its session', () => {
  const synced = [];
  const state = { currentSessionId: 'session-1', attachments: {}, ui: {}, pendingToolApprovals: new Map() };
  const controller = createComposerV2StatusController({
    state,
    callbacks: { appendClientLog() {}, getRendererElapsedMs() { return 0; }, renderSessionComposer: (id) => synced.push(id) },
  });
  controller.setComposerStatusNotice('Paste is too large.', { owner: 'composer:paste-size', sessionId: 'session-2' });
  assert.deepEqual(synced, ['session-2'], 'the pane showing session-2 paints the notice now');
  controller.setComposerStatusNotice('Compacting context…', { owner: 'compaction:session-1' });
  assert.deepEqual(synced, ['session-2', 'session-2'], 'an unkeyed replacement clears it from that pane');
  controller.clearComposerStatusNotice();
  assert.deepEqual(synced, ['session-2', 'session-2'], 'nothing keyed, nothing routed');
  controller.setComposerStatusNotice('Paste is too large.', { owner: 'composer:paste-size', sessionId: 'session-2' });
  controller.clearComposerStatusNotice({ owner: 'composer:paste-size' });
  assert.deepEqual(synced, ['session-2', 'session-2', 'session-2', 'session-2']);
});

test('a notice may carry one action; it is cleared with the notice and absent for every other caller', () => {
  const state = { currentSessionId: 'session-1', attachments: {}, ui: {}, pendingToolApprovals: new Map() };
  const controller = createComposerV2StatusController({
    state,
    callbacks: { appendClientLog() {}, getRendererElapsedMs() { return 0; } },
  });
  controller.setComposerStatusNotice('Large paste added.', { tone: 'warning', owner: 'composer:paste-size' });
  assert.equal(state.ui.composerStatusNoticeAction, null, 'a caller that names no action has none');

  controller.setComposerStatusNotice('About $3.62 left.', {
    owner: 'credit:low', tone: 'warning', action: { label: ' Open Console ', actionId: 'credit-low-console' },
  });
  assert.deepEqual(state.ui.composerStatusNoticeAction, { label: 'Open Console', actionId: 'credit-low-console' });

  controller.setComposerStatusNotice('Large paste added.', { owner: 'composer:paste-size' });
  assert.equal(state.ui.composerStatusNoticeAction, null, 'the next notice does not inherit the action');

  controller.setComposerStatusNotice('x', { action: { label: '', actionId: 'a' } });
  assert.equal(state.ui.composerStatusNoticeAction, null, 'an action without a label is dropped');
  controller.setComposerStatusNotice('x', { action: { label: 'Go', actionId: 'go' } });
  controller.clearComposerStatusNotice();
  assert.equal(state.ui.composerStatusNoticeAction, null);
});

test('notice action callbacks are registered by id and run once per click', () => {
  const status = require('../renderer/chat/renderer-composer-v2-status');
  let runs = 0;
  const unregister = status.registerComposerNoticeAction('test-action', () => { runs += 1; });
  assert.equal(status.runComposerNoticeAction('test-action'), true);
  assert.equal(runs, 1);
  assert.equal(status.runComposerNoticeAction('missing-action'), false);
  unregister();
  assert.equal(status.runComposerNoticeAction('test-action'), false);
  assert.equal(runs, 1);
});

// Gate run 2026-12-12 (row 143 S3): a picked video (stills, no text) was skipped at Send as "content is empty".
test('the attachment budget passes image, audio and video entries whole and still skips an empty text entry', () => {
  const state = { currentSessionId: 'session-1', attachments: {}, ui: {}, pendingToolApprovals: new Map(), activeStreamId: '', activeStreamSessionId: '', sendPreflight: null };
  const controller = createComposerV2StatusController({ state, callbacks: { appendClientLog() {}, getRendererElapsedMs() { return 0; } } });
  const { accepted, skipped } = controller.buildAttachmentBudget([
    { id: 'v', kind: 'video', name: 'clip.mp4' },
    { id: 'i', kind: 'image', name: 'a.png' },
    { id: 'a', kind: 'audio', name: 'a.wav' },
    { id: 't', kind: 'text', name: 'empty.txt', text: '' },
  ]);
  assert.deepEqual(accepted.map((entry) => entry.id), ['v', 'i', 'a']);
  assert.deepEqual(skipped.map((entry) => entry.id), ['t']);
});

function attachmentController() {
  const state = { currentSessionId: 'session-1', attachments: {}, ui: {}, pendingToolApprovals: new Map(), activeStreamId: '', activeStreamSessionId: '', sendPreflight: null };
  return createComposerV2StatusController({ state, callbacks: { appendClientLog() {}, getRendererElapsedMs() { return 0; } } });
}

test('the composer cut never leaves half an emoji', () => {
  const { accepted } = attachmentController().buildAttachmentBudget([
    { id: 't', kind: 'text', text: `${'a'.repeat(399_999)}\u{1F600}${'b'.repeat(100)}` },
  ]);
  assert.equal(accepted[0].text, `${'a'.repeat(399_999)}\n...[truncated]`);
});

test('a file sent again after a failed send delivers the same range for the same window', () => {
  const controller = attachmentController();
  const delivered = (entries) => budgetAttachmentEntries(entries, { contextWindowTokens: 1_000_000 }).accepted
    .map((entry) => [entry.id, entry.deliveredRange, entry.text]);
  // Blank lines at the cut are trimmed, so the cut text ends short of the cap.
  const text = `${'a'.repeat(399_990)}${'\n'.repeat(20)}${'b'.repeat(59_990)}`;
  const first = controller.buildAttachmentBudget([{ id: 't', kind: 'text', text, truncatedFromChars: text.length }]);
  // The failed payload keeps what was accepted, and the retry budgets it again.
  const retry = controller.buildAttachmentBudget(structuredClone(first.accepted));
  assert.deepEqual(delivered(retry.accepted), delivered(first.accepted));
});
