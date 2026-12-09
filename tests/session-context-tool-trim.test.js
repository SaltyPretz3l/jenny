'use strict';

/**
 * Row 230 (O4): the cold-chat tool-trim mark. It rides the version-1 session
 * context-usage record beside the calibration, survives a turn without one,
 * is passed through chat.done usage, and goes back to the sidecar with the
 * idle time on chat.send (alone on context.preview). Split from
 * session-context-usage-persistence.test.js at its line cap.
 *
 * Static-literal requires (the source->test existence gate walks this graph).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { ElectronSessionStore } = require('../services/backend/electron-session-store');
const { rebuildChatDoneUsage } = require('../services/backend/chat-stream-usage');
const {
  buildSessionContextUsageRecord,
  normalizeSessionContextUsage,
  persistTerminalContextUsage,
  toolTrimSendFields,
} = require('../services/backend/session-context-usage');
const {
  cleanupTrackedResources,
  trackDirectory,
} = require('./helpers/resource-cleanup');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function createStore(tmpRoot) {
  return new ElectronSessionStore(path.join(tmpRoot, 'sessions.json'));
}

function makeRoot(label) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `jenny-tooltrim-${label}-`));
  trackDirectory(tmpRoot);
  return tmpRoot;
}

function seedStore(store, sessionId) {
  store.createSessionWithId(sessionId, { title: 'Tool Trim Store' });
  store.appendMessage(sessionId, { id: 'u1', role: 'user', content: 'first question' });
  store.appendMessage(sessionId, { id: 'a1', role: 'assistant', content: 'first answer' });
  store.appendMessage(sessionId, { id: 'u2', role: 'user', content: 'second question' });
  store.appendMessage(sessionId, { id: 'a2', role: 'assistant', content: 'second answer' });
}

const TERMINAL_USAGE = Object.freeze({
  input_tokens: 900,
  output_tokens: 120,
  total_tokens: 1020,
  context_used_tokens: 42000,
  context_used_source: 'estimate',
  context_tokens_estimate: 42000,
  last_request_input_tokens: 900,
  context_window: 131072,
  compact_threshold_tokens: 61000,
  model: 'qwen',
  provider: 'ollama',
});

function terminalRecord(overrides = {}) {
  return buildSessionContextUsageRecord(
    { ...TERMINAL_USAGE, ...overrides },
    { updatedAt: '2026-08-29T12:00:00.000Z' }
  );
}

const CALIBRATION = Object.freeze({
  provider_tokens: 150000,
  estimate_tokens: 110000,
  engine: 'ninfer',
  model: 'qwen3.8',
  estimator: 'CharEstimationBackend',
});

// ---------------------------------------------------------------------------
// Row 230: the cold-chat trim mark rides the same record as the calibration
// ---------------------------------------------------------------------------

const TRIM_ENDED_AT = '2026-12-09T12:00:00.000Z';
const TRIM_ENDED_MS = Date.parse(TRIM_ENDED_AT);
const MAX_IDLE_SECONDS = 2592000;

function trimRecord(overrides = {}) {
  return { ...terminalRecord(), updated_at: TRIM_ENDED_AT, ...overrides };
}

test('normalizeSessionContextUsage keeps a valid tool_trim_mark and drops an invalid one alone', () => {
  assert.equal(normalizeSessionContextUsage(trimRecord({ tool_trim_mark: 'call_42' })).tool_trim_mark, 'call_42');
  assert.equal(normalizeSessionContextUsage(trimRecord({ tool_trim_mark: '  call_42 ' })).tool_trim_mark, 'call_42');
  assert.equal(normalizeSessionContextUsage(trimRecord({ tool_trim_mark: 'x'.repeat(128) })).tool_trim_mark, 'x'.repeat(128));

  const bad = ['', '   ', 'x'.repeat(129), 'call 42', 'call\t42', 'call\u000042', 'call\u007f42', 42, null, ['call_42'], {}];
  for (const mark of bad) {
    const normalized = normalizeSessionContextUsage(trimRecord({ tool_trim_mark: mark }));
    assert.equal(normalized.used_tokens, 42000, 'the rest of the record stays valid');
    assert.equal(Object.hasOwn(normalized, 'tool_trim_mark'), false, `dropped: ${JSON.stringify(mark)}`);
  }
  assert.equal(Object.hasOwn(normalizeSessionContextUsage(trimRecord()), 'tool_trim_mark'), false);
});

test('buildSessionContextUsageRecord copies usage.tool_trim_mark and only that', () => {
  const record = buildSessionContextUsageRecord(
    { ...TERMINAL_USAGE, tool_trim_mark: 'call_42' },
    { updatedAt: TRIM_ENDED_AT }
  );
  assert.equal(record.version, 1, 'the optional field does not bump the record version');
  assert.equal(record.tool_trim_mark, 'call_42');
  assert.equal(Object.hasOwn(terminalRecord(), 'tool_trim_mark'), false);
  assert.equal(
    Object.hasOwn(buildSessionContextUsageRecord({ ...TERMINAL_USAGE, tool_trim_mark: 'bad id' }), 'tool_trim_mark'),
    false
  );
});

test('rebuildChatDoneUsage passes a valid tool_trim_mark through and drops an invalid one', () => {
  assert.equal(rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: 'call_42' }).tool_trim_mark, 'call_42');
  assert.equal(rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: ' call_42 ' }).tool_trim_mark, 'call_42');
  // '' is the sidecar's clear signal (row 230 audit) and passes through as itself.
  assert.equal(rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: '' }).tool_trim_mark, '');
  for (const mark of ['bad id', 'x'.repeat(129), 7, null, undefined]) {
    assert.equal(
      Object.hasOwn(rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: mark }), 'tool_trim_mark'),
      false,
      `dropped: ${String(mark)}`
    );
  }
});

test('a stored tool_trim_mark persists, reloads and goes with the record when history is rewritten', () => {
  const tmpRoot = makeRoot('trim-mark');
  const store = createStore(tmpRoot);
  seedStore(store, 'sess-trim');
  const ctx = { resolvedSessionId: 'sess-trim', service: { sessionStore: store } };
  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: 'call_42' })));
  store.flush();
  store.dispose();

  const reloaded = createStore(tmpRoot);
  assert.equal(reloaded.getSession('sess-trim').context_usage.tool_trim_mark, 'call_42');
  assert.ok(reloaded.truncateAfterMessage('sess-trim', 'u2'));
  assert.deepEqual(toolTrimSendFields(reloaded.getSession('sess-trim')), {});
  reloaded.dispose();
});

test('a turn that reported no mark keeps the previous one; a new mark replaces it', () => {
  const store = createStore(makeRoot('trim-carry'));
  seedStore(store, 'sess-trim-carry');
  const ctx = { resolvedSessionId: 'sess-trim-carry', service: { sessionStore: store } };
  const markOf = () => store.getSession('sess-trim-carry').context_usage.tool_trim_mark;

  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: 'call_1' })));
  // An older sidecar or a turn with the feature off: no mark on the usage block.
  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, context_used_tokens: 43000 })));
  assert.equal(store.getSession('sess-trim-carry').context_usage.used_tokens, 43000, 'the new reading landed');
  assert.equal(markOf(), 'call_1');

  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: 'call_9' })));
  assert.equal(markOf(), 'call_9');
  // Row 230 audit: '' says the stored mark names no row any more (a compaction replaced them).
  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: '' })));
  assert.equal(markOf(), undefined);
  store.dispose();
});

test('saving a compaction snapshot clears the cold-trim mark and keeps the reading', () => {
  const store = createStore(makeRoot('trim-snapshot'));
  seedStore(store, 'sess-trim-snap');
  const ctx = { resolvedSessionId: 'sess-trim-snap', service: { sessionStore: store } };
  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: 'call_1' })));
  assert.ok(store.setCompactionSnapshot('sess-trim-snap', null));
  assert.equal(store.getSession('sess-trim-snap').context_usage.tool_trim_mark, 'call_1', 'clearing a snapshot keeps it');

  assert.ok(store.setCompactionSnapshot('sess-trim-snap', {
    version: 1,
    strategy: 'full',
    created_at: '2026-12-09T00:00:00.000Z',
    boundary_message_id: 'a1',
    boundary_message_count: 2,
    messages: [{ role: 'system', content: '## Compacted Conversation Summary\nfirst exchange' }],
  }));
  const after = store.getSession('sess-trim-snap');
  assert.ok(after.compaction_snapshot, 'the snapshot was saved');
  assert.equal(after.context_usage.tool_trim_mark, undefined, 'the mark went with the rows it named');
  assert.equal(after.context_usage.used_tokens, 42000, 'the reading stays');
  store.dispose();
});

test('the mark and the calibration are carried independently', () => {
  const store = createStore(makeRoot('trim-calibration'));
  seedStore(store, 'sess-trim-cal');
  const ctx = { resolvedSessionId: 'sess-trim-cal', service: { sessionStore: store } };

  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({
    ...TERMINAL_USAGE, context_calibration: CALIBRATION, tool_trim_mark: 'call_1',
  })));
  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, tool_trim_mark: 'call_2' })));
  const usage = store.getSession('sess-trim-cal').context_usage;
  assert.deepEqual(usage.calibration, CALIBRATION, 'the calibration carried over');
  assert.equal(usage.tool_trim_mark, 'call_2', 'the mark was replaced');

  assert.ok(persistTerminalContextUsage(ctx, rebuildChatDoneUsage({ ...TERMINAL_USAGE, context_calibration: CALIBRATION })));
  assert.equal(store.getSession('sess-trim-cal').context_usage.tool_trim_mark, 'call_2', 'the mark carried over');
  store.dispose();
});

test('toolTrimSendFields sends the mark and the seconds since the last turn ended', () => {
  const session = { context_usage: trimRecord({ tool_trim_mark: 'call_42' }) };
  assert.deepEqual(
    toolTrimSendFields(session, { now: TRIM_ENDED_MS + 7_200_999 }),
    { tool_trim_mark: 'call_42', idle_seconds: 7200 }
  );
  assert.deepEqual(
    toolTrimSendFields(session, { now: TRIM_ENDED_MS }),
    { tool_trim_mark: 'call_42', idle_seconds: 0 }
  );
  // A session with a reading but no mark sends the idle time alone.
  assert.deepEqual(
    toolTrimSendFields({ context_usage: trimRecord() }, { now: TRIM_ENDED_MS + 90_000 }),
    { idle_seconds: 90 }
  );
});

test('toolTrimSendFields with withIdle false sends the mark alone', () => {
  const session = { context_usage: trimRecord({ tool_trim_mark: 'call_42' }) };
  assert.deepEqual(
    toolTrimSendFields(session, { now: TRIM_ENDED_MS + 99_000_000, withIdle: false }),
    { tool_trim_mark: 'call_42' }
  );
  assert.deepEqual(toolTrimSendFields({ context_usage: trimRecord() }, { withIdle: false }), {});
});

test('toolTrimSendFields sends no idle time for a future or unparsable updated_at', () => {
  const mark = { tool_trim_mark: 'call_42' };
  assert.deepEqual(
    toolTrimSendFields({ context_usage: trimRecord(mark) }, { now: TRIM_ENDED_MS - 1 }),
    mark,
    'a clock set back never claims an idle chat'
  );
  for (const updatedAt of ['', 'yesterday', null, undefined]) {
    assert.deepEqual(
      toolTrimSendFields({ context_usage: trimRecord({ ...mark, updated_at: updatedAt }) }, { now: TRIM_ENDED_MS }),
      mark,
      `no idle for ${JSON.stringify(updatedAt)}`
    );
  }
});

test('toolTrimSendFields caps the idle time at thirty days', () => {
  const session = { context_usage: trimRecord() };
  assert.deepEqual(
    toolTrimSendFields(session, { now: TRIM_ENDED_MS + (MAX_IDLE_SECONDS * 1000) + 5_000 }),
    { idle_seconds: MAX_IDLE_SECONDS }
  );
  assert.deepEqual(
    toolTrimSendFields(session, { now: TRIM_ENDED_MS + (MAX_IDLE_SECONDS * 1000) }),
    { idle_seconds: MAX_IDLE_SECONDS }
  );
  assert.equal(
    toolTrimSendFields(session, { now: TRIM_ENDED_MS + (MAX_IDLE_SECONDS * 1000) - 1000 }).idle_seconds,
    MAX_IDLE_SECONDS - 1
  );
});

test('toolTrimSendFields sends nothing for a session with no reading and re-validates a stored mark', () => {
  assert.deepEqual(toolTrimSendFields({}), {});
  assert.deepEqual(toolTrimSendFields(null), {});
  assert.deepEqual(toolTrimSendFields({ context_usage: null }), {});
  assert.deepEqual(
    toolTrimSendFields({ context_usage: trimRecord({ tool_trim_mark: 'two words' }) }, { now: TRIM_ENDED_MS + 1000 }),
    { idle_seconds: 1 }
  );
});
