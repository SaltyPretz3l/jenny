'use strict';

// new-test-file: a new module (services/usage-auxiliary.js); the usage-history test files are near the 600-line cap.
// Row 166: helper calls and chat summaries in usage, spend and credit.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { handleNotification } = require('../services/backend/chat-stream-managed-runtime-notifications');
const { requestRuntimeInference } = require('../services/backend/backend-runtime-inference');
const { helperParentOf } = require('../services/backend/helper-session-list');
const { makeCtx, makeHandleToolNotification } = require('./helpers/managed-runtime-notification-harness');
const { UsageHistoryService } = require('../services/usage-history-service');
const { buildCsv, buildFootnotesMarkup, buildStatsMarkup } = require('../renderer/shell/renderer-usage-markup-utils');

const OPUS = 'api-provider/anth/opus';
const HAIKU = 'api-provider/anth/haiku';
const PRICES = {
  [OPUS]: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  [HAIKU]: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
};
const M = 1_000_000;
let ids = 0;
const nextId = () => `${(ids += 1).toString(16).padStart(32, '0')}:1`;

function report(overrides = {}) {
  return {
    auxiliary_id: nextId(), kind: 'helper', provider: 'api-provider', model: HAIKU, calls: 1, unreported_calls: 0,
    input_tokens: M, output_tokens: 0, total_tokens: M, ...overrides,
  };
}

const turn = (overrides = {}) => ({
  provider: 'api-provider', model: OPUS, input_tokens: M, output_tokens: 0, total_tokens: M, cost_source: 'unavailable', cost_usd: null, ...overrides,
});

function setup(options = {}) {
  const clock = { ms: Date.parse('2026-08-17T12:00:00.000Z') };
  const service = new UsageHistoryService({ now: () => clock.ms, priceForModel: (model) => PRICES[model] || null, ...options });
  const spent = [];
  service.on('turn-recorded', (event) => spent.push([event.model, event.costDeltaUsd]));
  return { service, clock, spent };
}

const notesOf = (totals) => buildFootnotesMarkup(totals).replace(/<\/div>/g, '\n').replace(/<[^>]+>/g, '');

test('a helper is priced under its own model and saved with its turn, never as a turn', () => {
  const { service, spent } = setup();
  const helper = report();
  service.noteAuxiliaryUsage('chat', helper, { streamId: 's1' });
  // The same record grows as the helper goes on: the latest report replaces the earlier one.
  service.noteAuxiliaryUsage('chat', { ...helper, calls: 2, input_tokens: 2 * M, total_tokens: 2 * M }, { streamId: 's1' });
  assert.equal(service.getSnapshot().cumulative.total_tokens, 0, 'held until the turn ends');
  service.recordTurnUsage('chat', turn(), { streamId: 's1' });

  const { session, retention, recent_turns: recent } = service.getSnapshot({ sessionId: 'chat' });
  assert.equal(session.turn_count, 1);
  assert.equal(session.total_tokens, 3 * M);
  assert.equal(session.estimated_cost_usd, 7);
  assert.equal(session.models[HAIKU].estimated_cost_usd, 2);
  assert.equal(session.models[HAIKU].turn_count, 0);
  assert.deepEqual(session.auxiliary.helper, { calls: 2, unreported_calls: 0, total_tokens: 2 * M, cost_usd: 2 });
  assert.equal(session.cost_coverage.estimated_cost_turns, 1);
  assert.equal(retention.retained_turns, 1);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].total_tokens, M, 'the turn row keeps the chat model own tokens');
  assert.deepEqual(spent, [[OPUS, 5], [HAIKU, 2]]);
});

test('a repeated terminal event, a repeated report and a late report count once', () => {
  const { service, spent } = setup();
  const helper = report();
  service.noteAuxiliaryUsage('chat', helper, { streamId: 's1' });
  service.recordTurnUsage('chat', turn(), { streamId: 's1' });
  service.recordTurnUsage('chat', turn(), { streamId: 's1' });
  service.noteAuxiliaryUsage('chat', helper, { streamId: 's1' });
  // A helper that finishes after its turn is saved at once, and only its difference is new spend.
  service.noteAuxiliaryUsage('chat', { ...helper, calls: 2, input_tokens: 3 * M, total_tokens: 3 * M }, { streamId: 's1' });
  const totals = service.getSnapshot({ sessionId: 'chat' }).session;
  assert.equal(totals.auxiliary.helper.calls, 2);
  assert.equal(totals.estimated_cost_usd, 8);
  assert.equal(spent.reduce((sum, [, cost]) => sum + cost, 0), 8);
  assert.deepEqual(Object.values(service.getRollupSnapshot().days).map((day) => [day.turns, day.estimated_cost_usd]), [[1, 8]]);
});

test('a stopped turn keeps the helper calls that finished, and a paused stream saves what it holds', () => {
  const { service } = setup();
  service.noteAuxiliaryUsage('chat', report(), { streamId: 's1' });
  service.recordTurnUsage('chat', {}, { streamId: 's1', outcome: 'cancelled' });
  assert.equal(service.getSnapshot().cumulative.estimated_cost_usd, 1);
  service.noteAuxiliaryUsage('chat', report({ kind: 'summary' }), { streamId: 's2' });
  service.saveHeldAuxiliaryUsage('s2');
  service.saveHeldAuxiliaryUsage('s2');
  assert.equal(service.getSnapshot().cumulative.auxiliary.summary.calls, 1);
  assert.equal(service.getSnapshot().cumulative.turn_count, 1);
});

test('local calls cost nothing, and a call without a token count is not reported rather than $0', () => {
  const { service, spent } = setup();
  const silent = { calls: 1, unreported_calls: 1, input_tokens: 0, total_tokens: 0 };
  service.noteAuxiliaryUsage('chat', report({ provider: 'ollama', model: 'qwen' }));
  service.noteAuxiliaryUsage('chat', report({ kind: 'summary', ...silent }));
  const rows = service.getExportRows().rows;
  assert.deepEqual(rows.map((row) => [row.kind, row.cost_source, row.cost_usd]).sort(), [['helper', 'local_zero', 0], ['summary', 'unavailable', null]]);
  assert.equal(spent.every(([, cost]) => cost === 0), true);
  const totals = service.getSnapshot().cumulative;
  assert.equal(totals.auxiliary.cloud_unpriced_calls, 0, 'not reported is not the same as no list price');
  const notes = notesOf(totals);
  assert.match(notes, /did not report their tokens/);
  assert.doesNotMatch(notes, /\$0|summaries: /);
  assert.match(buildCsv(rows).split('\r\n')[0], /kind,calls,unreported_calls$/);
});

test('the Usage page counts a manual summary with no turn, and says nothing is free that ran in the cloud', () => {
  const { service } = setup();
  service.noteAuxiliaryUsage('chat', report({ kind: 'summary' }));
  let totals = service.getSnapshot().cumulative;
  assert.match(buildStatsMarkup(totals), /\$1\.00<\/div><div class="usage-stat-note">helper calls, summaries and other small calls/);
  assert.match(notesOf(totals), /Includes chat summaries: 1,000,000 tokens, \$1\.00\./);
  service.recordTurnUsage('chat', turn({ provider: 'ollama', model: 'qwen' }), { streamId: 's1' });
  totals = service.getSnapshot().cumulative;
  assert.doesNotMatch(notesOf(totals), /nothing to pay|not counted yet/);
});

test('a helper session counts as helper work in its parent chat and as its own turn elsewhere', () => {
  const { service } = setup();
  service.recordTurnUsage('parent', turn(), { streamId: 's1' });
  service.noteAuxiliaryUsage('helper-session', report({ kind: 'summary' }), { streamId: 's2' });
  service.recordTurnUsage('helper-session', turn({ model: HAIKU }), { streamId: 's2', parentSessionId: 'parent' });
  const snapshot = service.getSnapshot({ sessionId: 'parent' });
  assert.equal(snapshot.session.turn_count, 1);
  assert.equal(snapshot.session.estimated_cost_usd, 7);
  assert.equal(snapshot.session.auxiliary.helper.calls, 2);
  assert.equal(snapshot.cumulative.turn_count, 2);
  assert.equal(snapshot.cumulative.estimated_cost_usd, 7);
  assert.equal(service.getExportRows({ scope: 'session', sessionId: 'parent' }).rows.length, 3);
  assert.equal(service.getExportRows({ scope: 'session', sessionId: 'parent', turnsOnly: true }).rows.length, 1);
});

test('an estimated helper turn is in the parent totals, so it is not called unreported', () => {
  const { service } = setup();
  service.recordTurnUsage('helper-session', turn({ model: HAIKU, estimated: true }), { streamId: 's1', parentSessionId: 'parent' });
  const { session } = service.getSnapshot({ sessionId: 'parent' });
  assert.deepEqual(session.auxiliary.helper, { calls: 1, unreported_calls: 0, total_tokens: M, cost_usd: 1 });
  // A reset chat starts empty; its helper's work stays in the all-chats figures.
  service.resetSession('parent');
  assert.equal(service.getSnapshot({ sessionId: 'parent' }).session.total_tokens, 0);
  assert.equal(service.getSnapshot().cumulative.total_tokens, M);
});

test('a summary saved before the first turn does not read as older turns dropped', () => {
  const { service, clock } = setup();
  service.noteAuxiliaryUsage('chat', report({ kind: 'summary' }));
  clock.ms += 1000;
  service.recordTurnUsage('chat', turn(), { streamId: 's1' });
  assert.equal(service.getSnapshot({ sessionId: 'chat' }).session_window_limited, false);
});

test('helper rows never push a turn out, and none outlives the turns around it', () => {
  const { service, clock } = setup({ maxTurns: 2 });
  for (let index = 1; index <= 3; index += 1) {
    clock.ms += 1000;
    for (let helper = 0; helper < 2; helper += 1) service.noteAuxiliaryUsage('chat', report(), { streamId: `s${index}` });
    service.recordTurnUsage('chat', turn(), { streamId: `s${index}` });
  }
  const { cumulative } = service.getSnapshot();
  assert.equal(cumulative.turn_count, 2);
  assert.equal(cumulative.auxiliary.helper.calls, 4);
});

test('an older file is not back-filled, and the page says from when helper work counts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-usage-auxiliary-'));
  try {
    const file = path.join(dir, 'usage-history.json');
    fs.writeFileSync(file, JSON.stringify({
      schema_version: 3,
      turns: [{ ...turn(), record_id: 'stream:old', stream_id: 'old', session_id: 'chat', recorded_at: '2026-08-16T12:00:00.000Z' }],
    }));
    const { service, clock } = setup({ userDataPath: dir });
    clock.ms += 1000;
    service.noteAuxiliaryUsage('chat', report(), { streamId: 's1' });
    service.recordTurnUsage('chat', turn(), { streamId: 's1' });
    const reopened = setup({ userDataPath: dir }).service;
    const { cumulative, today } = reopened.getSnapshot();
    assert.equal(cumulative.auxiliary.helper.calls, 1);
    assert.equal(cumulative.auxiliary.missing_before, '2026-08-17T12:00:00.000Z');
    assert.match(notesOf(cumulative), /from before Aug 17, 2026 were not recorded/);
    assert.equal(today.auxiliary.missing_before, '');
    assert.equal(reopened.clearHistory().cleared_turn_count, 2);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auxiliary_since, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a report that is not one, or that cannot be saved, never throws', () => {
  const { service } = setup();
  assert.equal(service.noteAuxiliaryUsage('chat', null).recorded, false);
  assert.equal(service.noteAuxiliaryUsage('chat', report({ auxiliary_id: 'x' })).recorded, false);
  assert.equal(service.noteAuxiliaryUsage('chat', report({ kind: 'turn' })).recorded, false);
  service._readOnlyReason = 'future_schema';
  assert.equal(service.noteAuxiliaryUsage('chat', report()).reason, 'write_failed');
  assert.ok(service.getSnapshot().last_record_error);
});

test('a live report reaches the history under its stream and leaves the parent chat context alone', () => {
  const noted = [];
  const ctx = makeCtx();
  ctx.service.usageHistory = { noteAuxiliaryUsage: (...args) => noted.push(args) };
  const params = report();
  handleNotification(ctx, { method: 'usage.auxiliary', params }, { toolContext: {}, handleToolNotification: makeHandleToolNotification(ctx) });
  assert.equal(noted.length, 1);
  assert.equal(noted[0][0], ctx.resolvedSessionId);
  assert.equal(noted[0][1].auxiliary_id, params.auxiliary_id);
  assert.deepEqual(noted[0][2], { streamId: ctx.streamId });
  assert.equal(ctx.turnUsage, null);
  assert.equal(ctx._calls.emitChatStream.length, 0);
});

test('a manual summary is recorded from its result, failed or not, and the caller never sees the records', async () => {
  for (const status of ['ok', 'error']) {
    const { service: usageHistory } = setup();
    const service = {
      usageHistory,
      sidecarClient: { chatCompact: async () => ({ status, auxiliary_usage: [report({ kind: 'summary' })] }) },
    };
    const result = await requestRuntimeInference(service, 'chat.compact', { session_id: 'chat', messages: [] }, { sessionId: 'chat', timeoutMs: 1000 });
    assert.deepEqual(result, { status });
    const { session } = usageHistory.getSnapshot({ sessionId: 'chat' });
    assert.equal(session.auxiliary.summary.calls, 1);
    assert.equal(session.estimated_cost_usd, 1);
  }
});

test('only a helper session has a parent chat', () => {
  const store = (summary) => ({ getSessionSummary: () => summary });
  const meta = { parent_session_id: 'parent' };
  assert.equal(helperParentOf(store({ session_type: 'helper', helper_meta: meta }), 'x'), 'parent');
  assert.equal(helperParentOf(store({ session_type: 'chat', helper_meta: meta }), 'x'), '');
  assert.equal(helperParentOf(null, 'x'), '');
});

test('an assist row with no chat counts in the totals and the spend, and in no chat', () => {
  const { service, spent } = setup();
  service.recordTurnUsage('chat', turn(), { streamId: 's1' });
  for (const sessionId of ['', null]) {
    assert.equal(service.noteAuxiliaryUsage(sessionId, report({ kind: 'assist' })).recorded, true);
  }
  const { cumulative, session, retention } = service.getSnapshot({ sessionId: 'chat' });
  assert.deepEqual(cumulative.auxiliary.assist, { calls: 2, unreported_calls: 0, total_tokens: 2 * M, cost_usd: 2 });
  assert.equal(cumulative.estimated_cost_usd, 7);
  assert.equal(cumulative.turn_count, 1);
  assert.equal(retention.retained_turns, 1);
  assert.equal(session.auxiliary.assist.calls, 0);
  assert.equal(session.estimated_cost_usd, 5);
  assert.deepEqual(spent.map(([, cost]) => cost), [5, 1, 1]);
  assert.equal(service.getSnapshot().session.total_tokens, 0, 'no chat asked for, none counted');
  assert.match(notesOf(cumulative), /Includes suggestions, prompt improvements and commit messages: 2,000,000 tokens/);
});

test('a local or silent assist call adds no spend', () => {
  const { service } = setup();
  service.noteAuxiliaryUsage('', report({ kind: 'assist', provider: 'ollama', model: 'llama3' }));
  service.noteAuxiliaryUsage('', report({ kind: 'assist', unreported_calls: 1, input_tokens: 0, total_tokens: 0 }));
  const totals = service.getSnapshot().cumulative;
  assert.deepEqual(totals.auxiliary.assist, { calls: 2, unreported_calls: 1, total_tokens: M, cost_usd: 0 });
  assert.equal(totals.estimated_cost_usd, 0);
  assert.match(notesOf(totals), /other small calls did not report their tokens/);
});

test('a request answer is recorded in the chat named for it, and the records are taken off it', async () => {
  const { service: usageHistory } = setup();
  const service = {
    usageHistory,
    sidecarClient: { request: async () => ({ text: 'ok', auxiliary_usage: [report({ kind: 'assist' })] }) },
  };
  for (const options of [{ usageSessionId: 'chat' }, {}]) {
    assert.deepEqual(await requestRuntimeInference(service, 'prompt.enhance', { draft: 'x' }, options), { text: 'ok' });
  }
  const { session, cumulative } = usageHistory.getSnapshot({ sessionId: 'chat' });
  assert.equal(session.auxiliary.assist.calls, 1);
  assert.equal(cumulative.auxiliary.assist.calls, 2);
});

test('a schema 4 file opens as 5 with its rows unchanged, and dates assist calls from then', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-usage-assist-'));
  try {
    const file = path.join(dir, 'usage-history.json');
    const first = setup({ userDataPath: dir });
    first.service.noteAuxiliaryUsage('chat', report());
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...stored, schema_version: 4 }));
    const { service, clock } = setup({ userDataPath: dir });
    const upgraded = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(upgraded.schema_version, 5);
    assert.deepEqual(upgraded.turns, stored.turns);
    assert.equal(upgraded.auxiliary_since, '2026-08-17T12:00:00.000Z');
    clock.ms += 1000;
    service.noteAuxiliaryUsage('', report({ kind: 'assist' }));
    assert.equal(service.getSnapshot().cumulative.auxiliary.missing_before, '', 'the older row is of the same instant');
    fs.writeFileSync(file, JSON.stringify({ ...stored, schema_version: 4, turns: [{ ...stored.turns[0], recorded_at: '2026-08-16T12:00:00.000Z' }] }));
    const later = setup({ userDataPath: dir }).service;
    assert.equal(later.getSnapshot().cumulative.auxiliary.missing_before, '2026-08-17T12:00:00.000Z');
    later.clearHistory();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).auxiliary_since, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
