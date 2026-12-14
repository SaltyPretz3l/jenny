'use strict';

// jenny_status budgets.context: the latest mid-turn context reading per session, falling back to
// the session record's last terminal reading, so a model can cite a figure before stopping.

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  MAX_LIVE_SESSIONS, contextBudgetFor, noteLiveContextUsage, persistMidTurnContextUsageFallback,
} = require('../services/backend/live-context-usage');
const { buildContextUsageStreamEvent } = require('../services/backend/chat-stream-usage');

function midTurn(used, { window = 256000, threshold = 120668 } = {}) {
  return buildContextUsageStreamEvent({
    phase: 'iteration', iteration: 3, context_used_tokens: used, context_used_source: 'provider',
    last_request_input_tokens: used, context_window: window, compact_threshold_tokens: threshold,
    model: 'api-provider/anthropic-api/claude-opus-5-5',
  }).usage;
}

test('a mid-turn reading is reported as this turn, with its percent and compaction threshold', () => {
  const service = {};
  noteLiveContextUsage(service, 'sess_a', midTurn(144747));
  const context = contextBudgetFor(service, 'sess_a');
  assert.equal(context.used_tokens, 144747);
  assert.equal(context.context_window, 256000);
  assert.equal(context.used_percent, 57);
  assert.equal(context.compact_threshold_tokens, 120668);
  assert.equal(context.reading, 'this_turn');
  assert.match(context.note, /compacted automatically/u);
  noteLiveContextUsage(service, 'sess_a', midTurn(80000));
  assert.equal(contextBudgetFor(service, 'sess_a').used_tokens, 80000, 'compaction lowers it again');
});

test('without a live reading the session record seeds it; nothing at all reports null', () => {
  const service = { sessionStore: { getSessionSummary: (id) => (id === 'sess_b' ? {
    context_usage: { used_tokens: 50000, context_window: 0, compact_threshold_tokens: 0, updated_at: 't' },
  } : null) } };
  assert.deepEqual(
    { ...contextBudgetFor(service, 'sess_b'), note: '' },
    { used_tokens: 50000, context_window: null, used_percent: null, compact_threshold_tokens: null,
      reading: 'last_turn', updated_at: 't', note: '' },
  );
  assert.equal(contextBudgetFor(service, 'sess_none'), null);
  assert.equal(contextBudgetFor(service, ''), null);
  assert.equal(contextBudgetFor({ sessionStore: { getSessionSummary() { throw new Error('x'); } } }, 's'), null);
});

test('readings stay per session, bounded, and an empty reading is ignored', () => {
  const service = {};
  noteLiveContextUsage(service, 'sess_c', midTurn(0));
  noteLiveContextUsage(service, '', midTurn(10));
  assert.equal(service._liveContextUsage?.size ?? 0, 0);
  for (let index = 0; index <= MAX_LIVE_SESSIONS; index += 1) {
    noteLiveContextUsage(service, `sess_${index}`, midTurn(1000 + index));
  }
  assert.equal(service._liveContextUsage.size, MAX_LIVE_SESSIONS);
  assert.equal(contextBudgetFor(service, 'sess_0'), null, 'the oldest session is dropped');
  assert.equal(contextBudgetFor(service, `sess_${MAX_LIVE_SESSIONS}`).used_tokens, 1000 + MAX_LIVE_SESSIONS);
});

test('a mid-turn compaction threshold past the window is reported at the window', () => {
  const service = {};
  noteLiveContextUsage(service, 'sess_over', midTurn(30000, { window: 32768, threshold: 35187 }));
  assert.equal(contextBudgetFor(service, 'sess_over').compact_threshold_tokens, 32768);
});

test('the mid-turn fallback stores the live record once, keeps the stored calibration and never regresses a newer record', () => {
  const calibration = { provider_tokens: 90000, estimate_tokens: 80000, engine: 'e', model: 'm', estimator: 'x' };
  const writes = [];
  let stored = { used_tokens: 50000, context_window: 256000, compact_threshold_tokens: 1, usage_source: 'provider',
    updated_at: '2000-01-01T00:00:00.000Z', calibration, tool_trim_mark: 'call_7' };
  const service = { sessionStore: {
    getSessionSummary: () => ({ context_usage: stored }),
    setSessionContextUsage(id, record) { writes.push({ id, record }); stored = record; return true; },
  } };
  const ctx = { service, resolvedSessionId: 'sess_f', turnUsage: null };
  assert.equal(persistMidTurnContextUsageFallback({ ...ctx, resolvedSessionId: '' }), false);
  assert.equal(persistMidTurnContextUsageFallback(ctx), false, 'no live record, no write');
  noteLiveContextUsage(service, 'sess_f', midTurn(90000));
  assert.equal(persistMidTurnContextUsageFallback({ ...ctx, turnUsage: { input_tokens: 1 } }), false, 'chat.done won');
  assert.equal(writes.length, 0);
  assert.equal(persistMidTurnContextUsageFallback(ctx), true);
  assert.equal(writes[0].record.used_tokens, 90000);
  assert.equal(writes[0].record.reading_source, 'mid_turn');
  assert.deepEqual(writes[0].record.calibration, calibration);
  assert.equal(writes[0].record.tool_trim_mark, 'call_7');
  assert.equal(Object.hasOwn(service._liveContextUsage.get('sess_f'), 'reading_source'), false, 'the live record is not mutated');
  assert.equal(persistMidTurnContextUsageFallback(ctx), false, 'a second settle writes nothing new');
  // A stale live record (an earlier turn's) never replaces a newer chat.done record.
  stored = { ...stored, updated_at: '2999-01-01T00:00:00.000Z' };
  noteLiveContextUsage(service, 'sess_f', midTurn(91000));
  assert.equal(persistMidTurnContextUsageFallback(ctx), false);
  assert.equal(writes.length, 1);
});
