'use strict';

// new-test-file: usage-history-service.test.js is at the 600-line cap; these cases cover the row 166 P2c
// cache counters, the estimated cost source and the schema 2 -> 3 step.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { UsageHistoryService, buildTotals, normalizeTurnRow } = require('../services/usage-history-service');

function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-usage-history-spend-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function usage(overrides = {}) {
  return {
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
    provider: 'ollama',
    model: 'qwen',
    cost_source: 'local_zero',
    cost_usd: 0,
    ...overrides,
  };
}

const ANTHROPIC_MODEL = 'api-provider/anth/claude-sonnet-5-5';
const ANTHROPIC_PRICES = { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 };

function cachedAnthropicUsage(overrides = {}) {
  return {
    input_tokens: 100000,
    output_tokens: 2000,
    total_tokens: 102000,
    provider: 'api-provider',
    model: ANTHROPIC_MODEL,
    cost_source: 'unavailable',
    cost_usd: null,
    cache_read_input_tokens: 60000,
    cache_creation_input_tokens: 30000,
    cache_creation_1h_input_tokens: 30000,
    ...overrides,
  };
}

test('a schema v2 file loads with cache counters at 0, keeps stored costs, and is rewritten at the current version', () => {
  const writes = [];
  const service = new UsageHistoryService({
    store: {
      readWithStatus: () => ({
        missing: false,
        corrupted: false,
        value: {
          schema_version: 2,
          turns: [{
            recorded_at: '2026-08-17T10:00:00.000Z',
            stream_id: 'v2-anthropic',
            model: ANTHROPIC_MODEL,
            provider: 'api-provider',
            input_tokens: 100000,
            output_tokens: 2000,
            total_tokens: 102000,
            cost_source: 'unavailable',
            cost_usd: null,
          }, {
            recorded_at: '2026-08-17T10:05:00.000Z',
            stream_id: 'v2-provider',
            model: 'cloud-model',
            provider: 'cloud',
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
            cost_source: 'provider',
            cost_usd: 0.42,
          }],
        },
      }),
      writeImmediate: (value) => writes.push(value),
    },
    priceForModel: () => ANTHROPIC_PRICES,
    now: () => Date.parse('2026-08-17T12:00:00.000Z'),
  });
  const rows = service.getSnapshot().recent_turns;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.cache_read_input_tokens, 0);
    assert.equal(row.cache_creation_input_tokens, 0);
    assert.equal(row.cache_creation_1h_input_tokens, 0);
  }
  const anthropic = rows.find((row) => row.stream_id === 'v2-anthropic');
  assert.equal(anthropic.cost_source, 'unavailable', 'loading never re-prices a stored row');
  assert.equal(anthropic.cost_usd, null);
  const provider = rows.find((row) => row.stream_id === 'v2-provider');
  assert.equal(provider.cost_source, 'provider');
  assert.equal(provider.cost_usd, 0.42);
  assert.equal(writes.at(-1).schema_version, 5);
  assert.equal(writes.at(-1).turns.length, 2);
});

test('a cached Anthropic turn stores its cache counters and an estimated cost from the catalog prices', () => {
  withTempDir((userDataPath) => {
    const seen = [];
    const nowMs = Date.parse('2026-08-17T12:00:00.000Z');
    const service = new UsageHistoryService({
      userDataPath,
      now: () => nowMs,
      priceForModel: (model) => { seen.push(model); return ANTHROPIC_PRICES; },
    });
    assert.deepEqual(service.recordTurnUsage('session-a', cachedAnthropicUsage(), { streamId: 'cached-1' }), {
      recorded: true,
      durable: true,
    });
    assert.deepEqual(seen, [ANTHROPIC_MODEL]);
    const stored = JSON.parse(fs.readFileSync(path.join(userDataPath, 'usage-history.json'), 'utf8')).turns[0];
    assert.equal(stored.cost_source, 'estimated');
    assert.equal(stored.cost_usd, 0.258);
    assert.equal(stored.cache_read_input_tokens, 60000);
    assert.equal(stored.cache_creation_input_tokens, 30000);
    assert.equal(stored.cache_creation_1h_input_tokens, 30000);
    const restarted = new UsageHistoryService({ userDataPath, now: () => nowMs });
    const reloaded = restarted.getSnapshot().recent_turns[0];
    assert.equal(reloaded.cost_source, 'estimated', 'a stored estimate survives a restart');
    assert.equal(reloaded.cost_usd, 0.258);
    const snapshot = service.getRollupSnapshot();
    const day = Object.values(snapshot.days)[0];
    assert.equal(day.estimated_cost_usd, 0.258);
    assert.equal(day.cache_read_input_tokens, 60000);
    assert.equal(day.models[ANTHROPIC_MODEL].estimated_cost_usd, 0.258);
  });
});

test('a long prompt is priced higher when it is recorded, and its counts are not stored', () => {
  const service = new UsageHistoryService({
    priceForModel: () => ({ ...ANTHROPIC_PRICES, long_prompt_multiplier: 5 }),
    now: () => Date.parse('2026-08-17T12:00:00.000Z'),
  });
  service.recordTurnUsage('s', cachedAnthropicUsage({ long_prompt_input_tokens: 10000 }), { streamId: 'long' });
  const row = service.getSnapshot().recent_turns[0];
  assert.equal(row.cost_usd, 0.378); // 0.258 + 4 x 10,000 x 3 / 1M
  assert.equal(Object.hasOwn(row, 'long_prompt_input_tokens'), false);
});

test('a re-recorded turn does not double count its spend', () => {
  const service = new UsageHistoryService({
    priceForModel: () => ANTHROPIC_PRICES,
    now: () => Date.parse('2026-08-17T12:00:00.000Z'),
  });
  const rawOnly = cachedAnthropicUsage();
  service.recordTurnUsage('session-a', rawOnly, { streamId: 'raw-1' });
  service.recordTurnUsage('session-a', rawOnly, { streamId: 'raw-1' });
  const row = service.getSnapshot().recent_turns[0];
  assert.equal(row.cache_read_input_tokens, 60000);
  assert.equal(row.cost_usd, 0.258);
  assert.equal(service.getSnapshot().recent_turns.length, 1);
  const day = Object.values(service.getRollupSnapshot().days)[0];
  assert.equal(day.estimated_cost_usd, 0.258);
  assert.equal(day.turns, 1);
});

test('an estimate is only made for an unavailable cost: local, provider-reported and unpriced turns keep today\'s result', () => {
  const service = new UsageHistoryService({
    priceForModel: (model) => (model === ANTHROPIC_MODEL ? ANTHROPIC_PRICES : null),
    now: () => Date.parse('2026-08-17T12:00:00.000Z'),
  });
  service.recordTurnUsage('s', usage(), { streamId: 'local' });
  service.recordTurnUsage('s', usage({ provider: 'cloud', model: 'cloud-model', cost_source: 'provider', cost_usd: 1.5 }), { streamId: 'reported' });
  service.recordTurnUsage('s', usage({ provider: 'cloud', model: 'no-price', cost_source: 'unavailable', cost_usd: null }), { streamId: 'unpriced' });
  service.recordTurnUsage('s', cachedAnthropicUsage({ cost_source: 'estimated', cost_usd: 9, model: 'no-price' }), { streamId: 'claimed' });
  const byStream = new Map(service.getSnapshot().recent_turns.map((row) => [row.stream_id, row]));
  assert.equal(byStream.get('local').cost_source, 'local_zero');
  assert.equal(byStream.get('local').cache_read_input_tokens, 0);
  assert.equal(byStream.get('reported').cost_source, 'provider');
  assert.equal(byStream.get('reported').cost_usd, 1.5);
  assert.equal(byStream.get('unpriced').cost_source, 'unavailable');
  assert.equal(byStream.get('unpriced').cost_usd, null);
  assert.equal(byStream.get('claimed').cost_source, 'unavailable', 'a live usage block cannot claim an estimate');
  assert.equal(byStream.get('claimed').cost_usd, null);
  const day = Object.values(service.getRollupSnapshot().days)[0];
  assert.equal(day.estimated_cost_usd, 0);
});

test('a throwing price lookup leaves the cost unavailable and is warned once with a bounded model id', () => {
  const logs = [];
  const service = new UsageHistoryService({
    logger: (level, event, details) => logs.push({ level, event, details }),
    priceForModel: () => { throw new Error('catalog exploded'); },
    now: () => Date.parse('2026-08-17T12:00:00.000Z'),
  });
  const longModel = `api-provider/anth/${'m'.repeat(400)}`;
  service.recordTurnUsage('s', cachedAnthropicUsage({ model: longModel }), { streamId: 'throw-1' });
  service.recordTurnUsage('s', cachedAnthropicUsage(), { streamId: 'throw-2' });
  for (const row of service.getSnapshot().recent_turns) {
    assert.equal(row.cost_source, 'unavailable');
    assert.equal(row.cost_usd, null);
  }
  const warns = logs.filter((entry) => entry.event === 'usage_history.price_lookup_failed');
  assert.equal(warns.length, 1);
  assert.equal(warns[0].level, 'WARN');
  assert.ok(String(warns[0].details.model).length <= 80);
  assert.equal(JSON.stringify(warns[0]).includes('catalog exploded'), false);
});

test('normalizeTurnRow keeps cache counters as bounded non-negative integers', () => {
  const row = normalizeTurnRow({
    recorded_at: '2026-08-17T10:00:00.000Z',
    stream_id: 'bounds',
    cache_read_input_tokens: -4,
    cache_creation_input_tokens: '12.9',
    raw_usage: { cache_creation_1h_input_tokens: 7 },
  });
  assert.equal(row.cache_read_input_tokens, 0);
  assert.equal(row.cache_creation_input_tokens, 12);
  assert.equal(row.cache_creation_1h_input_tokens, 0, 'raw_usage is not read: chat.done lifts the counters');
  assert.equal(Object.hasOwn(row, 'raw_usage'), false);
});

// Row 166 P2 screens: C6 totals, C7 spend by day, the turn-recorded event, the chat window flag.

function estimatedRow(streamId, costUsd, overrides = {}) {
  return {
    stream_id: streamId,
    model: ANTHROPIC_MODEL,
    provider: 'api-provider',
    cost_source: 'estimated',
    cost_usd: costUsd,
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
    outcome: 'complete',
    ...overrides,
  };
}

test('buildTotals sums estimated spend per scope and model and counts estimated and unpriced cloud turns', () => {
  const totals = buildTotals([
    estimatedRow('a', 0.1),
    estimatedRow('b', 0.2000004, { estimated: true }),
    estimatedRow('c', 0.05, { model: 'api-provider/anth/other' }),
    { stream_id: 'd', model: ANTHROPIC_MODEL, provider: 'api-provider', cost_source: 'unavailable', cost_usd: null },
    { stream_id: 'e', model: 'gpt-x', provider: 'cloud', cost_source: 'unavailable', cost_usd: null },
    { stream_id: 'f', model: 'qwen', provider: 'ollama', cost_source: 'local_zero', cost_usd: 0 },
    { stream_id: 'g', model: 'old-local', provider: '', cost_source: 'unavailable', cost_usd: null },
    { stream_id: 'h', model: 'gpt-y', provider: 'cloud', cost_source: 'provider', cost_usd: 1.5 },
  ]);
  assert.equal(totals.estimated_cost_usd, 0.350000);
  assert.equal(totals.models[ANTHROPIC_MODEL].estimated_cost_usd, 0.3);
  assert.equal(totals.models['api-provider/anth/other'].estimated_cost_usd, 0.05);
  assert.equal(totals.models.qwen.estimated_cost_usd, 0);
  assert.deepEqual(['gpt-x', 'qwen', 'old-local'].map((model) => totals.models[model].cloud), [true, false, false], 'a model is cloud when a row ran it in the cloud');
  assert.deepEqual(totals.cost_coverage, {
    local_zero_turns: 1,
    provider_reported_turns: 1,
    unavailable_turns: 3,
    estimated_cost_turns: 3,
    cloud_unpriced_turns: 2,
  });
  assert.equal(totals.estimated_turns, 1, 'estimated_turns still counts estimated token counts only');
  assert.equal(totals.provider_cost_usd, 1.5);
  assert.equal(buildTotals([]).estimated_cost_usd, 0);
});

test('a snapshot carries estimated spend for today, the session and everything retained', () => {
  const service = new UsageHistoryService({
    priceForModel: () => ANTHROPIC_PRICES,
    now: () => Date.parse('2026-08-17T12:00:00.000Z'),
  });
  service.recordTurnUsage('chat-a', cachedAnthropicUsage(), { streamId: 'a1' });
  service.recordTurnUsage('chat-b', cachedAnthropicUsage(), { streamId: 'b1' });
  const snapshot = service.getSnapshot({ sessionId: 'chat-a' });
  assert.equal(snapshot.session.estimated_cost_usd, 0.258);
  assert.equal(snapshot.cumulative.estimated_cost_usd, 0.516);
  assert.equal(snapshot.today.cost_coverage.estimated_cost_turns, 2);
});

function localNoon(year, monthIndex, day, hour = 12, minute = 0) {
  return new Date(year, monthIndex, day, hour, minute).getTime();
}

test('spend_by_day lists seven local days, today first, from the durable rollup', () => {
  let nowMs = localNoon(2026, 7, 17);
  const service = new UsageHistoryService({ now: () => nowMs, maxTurns: 1, priceForModel: () => ANTHROPIC_PRICES });
  nowMs = localNoon(2026, 7, 15);
  service.recordTurnUsage('s', cachedAnthropicUsage(), { streamId: 'old-1' });
  service.recordTurnUsage('s', cachedAnthropicUsage({ model: 'api-provider/anth/other' }), { streamId: 'old-2' });
  service.recordTurnUsage('s', usage(), { streamId: 'local-1' });
  nowMs = localNoon(2026, 7, 17);
  service.recordTurnUsage('s', cachedAnthropicUsage(), { streamId: 'today-1' });
  const { spend_by_day: days, cumulative } = service.getSnapshot();
  assert.equal(cumulative.turn_count, 1, 'history keeps one turn (maxTurns 1)');
  assert.deepEqual(days.map((entry) => entry.date), [
    '2026-08-17', '2026-08-16', '2026-08-15', '2026-08-14', '2026-08-13', '2026-08-12', '2026-08-11',
  ]);
  assert.deepEqual(days[0], { date: '2026-08-17', cloud_turns: 1, estimated_cost_usd: 0.258 });
  assert.deepEqual(days[1], { date: '2026-08-16', cloud_turns: 0, estimated_cost_usd: 0 });
  assert.deepEqual(days[2], { date: '2026-08-15', cloud_turns: 2, estimated_cost_usd: 0.516 }, 'right past row retention; local turn is not cloud');
  assert.equal(days[6].estimated_cost_usd, 0);
});

test('spend_by_day is seven zero entries for an empty history and for a rollup that cannot be read', () => {
  const empty = new UsageHistoryService({ now: () => localNoon(2026, 7, 17) }).getSnapshot().spend_by_day;
  assert.equal(empty.length, 7);
  assert.ok(empty.every((entry) => entry.cloud_turns === 0 && entry.estimated_cost_usd === 0));
  const broken = new UsageHistoryService({
    now: () => localNoon(2026, 7, 17),
    rollupStore: { load() {}, apply() {}, clear() {}, snapshot: () => ({}), peekDays() { throw new Error('boom'); } },
  }).getSnapshot().spend_by_day;
  assert.equal(broken.length, 7);
  assert.ok(broken.every((entry) => entry.estimated_cost_usd === 0));
});

test('spend_by_day keeps seven distinct local days across a DST change', () => {
  const previousTz = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    if (new Date(2026, 2, 8, 12).getTimezoneOffset() !== 240 || new Date(2026, 2, 7, 12).getTimezoneOffset() !== 300) {
      return; // this runtime ignores a TZ change: the case cannot run here
    }
    let nowMs = localNoon(2026, 2, 8);
    const service = new UsageHistoryService({ now: () => nowMs, priceForModel: () => ANTHROPIC_PRICES });
    service.recordTurnUsage('s', cachedAnthropicUsage(), { streamId: 'dst-1' });
    nowMs = localNoon(2026, 2, 9, 0, 10);
    service.recordTurnUsage('s', cachedAnthropicUsage(), { streamId: 'dst-2' });
    nowMs = localNoon(2026, 2, 9, 0, 30); // a 24-hour step back from here lands on Mar 7, not Mar 8
    const days = service.getSnapshot().spend_by_day;
    assert.deepEqual(days.map((entry) => entry.date), [
      '2026-03-09', '2026-03-08', '2026-03-07', '2026-03-06', '2026-03-05', '2026-03-04', '2026-03-03',
    ]);
    assert.equal(days[0].estimated_cost_usd, 0.258);
    assert.equal(days[1].estimated_cost_usd, 0.258);
  } finally {
    if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz;
  }
});

test('turn-recorded carries the model, the cost delta and a bounded error code, for an insert and for an upsert', () => {
  let nowMs = Date.parse('2026-08-17T12:00:00.000Z');
  const service = new UsageHistoryService({ now: () => nowMs, priceForModel: () => ANTHROPIC_PRICES });
  const events = [];
  service.on('turn-recorded', (event) => events.push(event));
  service.recordTurnUsage('s', cachedAnthropicUsage(), { streamId: 'e1' });
  nowMs += 1000;
  service.recordTurnUsage('s', cachedAnthropicUsage({ output_tokens: 4000 }), { streamId: 'e1', errorCode: 'CMP-CLOUD-1005' });
  nowMs += 1000;
  service.recordTurnUsage('s', cachedAnthropicUsage({ output_tokens: 1000 }), { streamId: 'e1', error_code: 'x'.repeat(90) });
  service.recordTurnUsage('s', usage(), { streamId: 'e2' });
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], {
    model: ANTHROPIC_MODEL,
    costDeltaUsd: 0.258,
    errorCode: '',
    recordedAt: '2026-08-17T12:00:00.000Z',
  });
  assert.equal(events[1].costDeltaUsd, 0.03, 'an upsert reports only the added spend');
  assert.equal(events[1].errorCode, 'CMP-CLOUD-1005');
  assert.equal(events[2].costDeltaUsd, 0, 'a cheaper re-record floors at zero');
  assert.equal(events[2].errorCode.length, 40);
  assert.deepEqual([events[3].model, events[3].costDeltaUsd], ['qwen', 0]);
});

test('a throwing turn-recorded listener does not break recording', () => {
  const service = new UsageHistoryService({ now: () => Date.parse('2026-08-17T12:00:00.000Z') });
  service.on('turn-recorded', () => { throw new Error('listener boom'); });
  const updated = [];
  service.on('updated', (event) => updated.push(event));
  assert.deepEqual(service.recordTurnUsage('s', usage(), { streamId: 't1' }), { recorded: true, durable: false });
  assert.equal(service.getSnapshot().cumulative.turn_count, 1);
  assert.equal(updated.length, 1);
});

test('session_window_limited is true only when retention dropped turns older than the chat\'s first retained one', () => {
  let nowMs = Date.parse('2026-08-17T12:00:00.000Z');
  const service = new UsageHistoryService({ now: () => nowMs, maxTurns: 3 });
  const record = (sessionId, streamId) => {
    nowMs += 1000;
    service.recordTurnUsage(sessionId, usage(), { streamId });
  };
  record('chat-a', 'a1');
  record('chat-a', 'a2');
  assert.equal(service.getSnapshot({ sessionId: 'chat-a' }).session_window_limited, false, 'nothing dropped yet');
  record('chat-b', 'b1');
  record('chat-a', 'a3'); // the cap drops a1; a2 is now the oldest retained row
  assert.equal(service.getSnapshot({ sessionId: 'chat-a' }).session_window_limited, true);
  assert.equal(service.getSnapshot({ sessionId: 'chat-b' }).session_window_limited, false, 'chat-b started after the oldest retained row');
  assert.equal(service.getSnapshot({ sessionId: 'no-such-chat' }).session_window_limited, false);
  assert.equal(service.getSnapshot().session_window_limited, false, 'no session scope');
});
