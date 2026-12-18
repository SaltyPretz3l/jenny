'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createInferenceIntake } = require('../services/performance/inference-intake');
const { createPerformanceService } = require('../services/performance/performance-service');
const perf = require('../renderer/chat/renderer-session-rail-performance');
const fx = require('./helpers/performance-snapshot-fixture');
const { flush, docked } = require('./helpers/session-rail-fixture');

const A1 = 'a1'.repeat(16);
const A2 = 'b2'.repeat(16);
const NULLS = {
  generated_tokens: null, decode_interval_tokens: null, decode_elapsed_ms: null, prompt_tokens: null,
  cached_prompt_tokens: null, processed_prompt_tokens: null, prefill_elapsed_ms: null,
  time_to_first_generated_token_ms: null, terminal_decode_tps: null, terminal_prefill_tps: null,
};

function frame(over = {}) {
  return {
    schema_version: 1,
    request_id: 'req_1',
    trace_id: 't',
    session_id: 'sess_parent',
    turn_id: 'turn_1',
    provider_call_id: null,
    attempt_id: A1,
    sequence: 0,
    sampled_at: 1_000_000,
    phase: 'decode',
    source: 'provider',
    provider_kind: 'llama-server',
    ...NULLS,
    ...over,
  };
}

function makeLiveStream(intake, { sessionId, requestId, attemptId, rateTps, startTime, advance }) {
  const ctx = { streamId: requestId, resolvedSessionId: sessionId };
  for (let i = 0; i < 6; i += 1) {
    const elapsedMs = 250 * (i + 1);
    const intervalTokens = Math.round((rateTps * 250 * i) / 1000);
    intake.accept(ctx, frame({
      request_id: requestId,
      session_id: sessionId,
      attempt_id: attemptId,
      sequence: i,
      sampled_at: startTime + i * 250,
      phase: 'decode',
      generated_tokens: intervalTokens + 1,
      decode_interval_tokens: intervalTokens,
      decode_elapsed_ms: elapsedMs,
    }));
    advance(250);
  }
}

test('follow-up turn streams live tok/s once measured instead of staying masked by Turn 1 settled snapshot', () => {
  let time = 10_000;
  const intake = createInferenceIntake({ now: () => time });
  const ctx1 = { streamId: 'req_1', resolvedSessionId: 'sess_1' };

  intake.markRequest('sess_1', { live_requested: true, request_id: 'req_1' });
  intake.accept(ctx1, frame({
    request_id: 'req_1', session_id: 'sess_1', attempt_id: A1, sequence: 0, phase: 'finished',
    generated_tokens: 100, decode_interval_tokens: 99, decode_elapsed_ms: 1000, terminal_decode_tps: 99,
  }));
  assert.equal(intake.snapshotForSession('sess_1').observation.terminal_decode_tps, 99);

  // Turn 2 starts: live streaming at ~140 tok/s projects live decode rate after 1s window.
  intake.markRequest('sess_1', { live_requested: true, request_id: 'req_2' });
  makeLiveStream(intake, {
    sessionId: 'sess_1', requestId: 'req_2', attemptId: A2, rateTps: 140,
    startTime: 2_000_000, advance: (ms) => { time += ms; },
  });
  const live = intake.snapshotForSession('sess_1');
  assert.equal(live.observation.phase, 'decode');
  assert.equal(live.live_decode.state, 'available');
  assert.equal(live.live_decode.value, 140);
});

test('two concurrent sessions produce live aggregate tok/s, host invalidation, and parent + spawned rollup', () => {
  let time = 50_000;
  const events = [];
  const intake = createInferenceIntake({ now: () => time });
  const state = { performanceTelemetry: { schemaVersion: 1, showCounter: true, gpuWarningsEnabled: false } };
  const service = createPerformanceService({
    shellConfig: { getState: () => ({ performanceTelemetry: state.performanceTelemetry }) },
    intake,
    sampler: { setDemand() {}, latest: () => null, dispose() {} },
    tracker: { dismiss: () => ({ ok: false }) },
    emitChanged: (event) => events.push(event),
    now: () => time,
    getAggregateMeta: () => ({ slots: 2, model_name: 'Qwen4-35B-A3B' }),
    getChildSessions: (sid) => (sid === 'sess_parent'
      ? [{ id: 'sess_a', title: 'Demo A' }, { id: 'sess_b', title: 'Demo B' }]
      : []),
  });

  // Parent completes turn 1 first.
  intake.accept({ streamId: 'req_p1', resolvedSessionId: 'sess_parent' }, frame({
    request_id: 'req_p1', session_id: 'sess_parent', attempt_id: A1, sequence: 0, phase: 'finished',
    generated_tokens: 200, decode_interval_tokens: 200, decode_elapsed_ms: 2000,
    prompt_tokens: 10000, cached_prompt_tokens: 8000, terminal_decode_tps: 100,
  }));

  // Demo A and Demo B stream concurrently (104 tok/s + 120 tok/s = 224 tok/s).
  for (let i = 0; i < 6; i += 1) {
    const elapsedMs = 250 * (i + 1);
    intake.accept({ streamId: 'req_a1', resolvedSessionId: 'sess_a' }, frame({
      request_id: 'req_a1', session_id: 'sess_a', attempt_id: A1, sequence: i,
      sampled_at: 3_000_000 + i * 250, phase: 'decode',
      generated_tokens: 26 * i + 1, decode_interval_tokens: 26 * i, decode_elapsed_ms: elapsedMs,
    }));
    intake.accept({ streamId: 'req_b1', resolvedSessionId: 'sess_b' }, frame({
      request_id: 'req_b1', session_id: 'sess_b', attempt_id: A2, sequence: i,
      sampled_at: 3_000_000 + i * 250, phase: 'decode',
      generated_tokens: 30 * i + 1, decode_interval_tokens: 30 * i, decode_elapsed_ms: elapsedMs,
    }));
    time += 250;
  }

  const during = service.getSnapshot({ schema_version: 1, session_id: 'sess_a' });
  assert.equal(during.ok, true);
  assert.equal(during.aggregate.active_count, 2);
  assert.equal(during.aggregate.decode_tps, 224);
  assert.equal(during.aggregate.slots, 2);
  assert.equal(during.aggregate.model_name, 'Qwen4-35B-A3B');
  assert.ok(events.some((e) => e.scope === 'aggregate' && e.session_id === null), 'host-wide aggregate invalidation emitted');

  // Both children finish; parent rollup includes parent + Demo A + Demo B + peak combined rate.
  intake.accept({ streamId: 'req_a1', resolvedSessionId: 'sess_a' }, frame({
    request_id: 'req_a1', session_id: 'sess_a', attempt_id: A1, sequence: 10, phase: 'finished',
    generated_tokens: 500, decode_interval_tokens: 500, decode_elapsed_ms: 5000,
    prompt_tokens: 4000, cached_prompt_tokens: 3000, terminal_decode_tps: 100,
  }));
  intake.accept({ streamId: 'req_b1', resolvedSessionId: 'sess_b' }, frame({
    request_id: 'req_b1', session_id: 'sess_b', attempt_id: A2, sequence: 10, phase: 'finished',
    generated_tokens: 600, decode_interval_tokens: 600, decode_elapsed_ms: 5000,
    prompt_tokens: 6000, cached_prompt_tokens: 5000, terminal_decode_tps: 120,
  }));

  const settled = service.getSnapshot({ schema_version: 1, session_id: 'sess_parent' });
  assert.equal(settled.aggregate.active_count, 0);
  assert.equal(settled.session_rollup.turn_count, 3);
  assert.equal(settled.session_rollup.generated_tokens, 1300);
  assert.equal(settled.session_rollup.prompt_tokens, 20000);
  assert.equal(settled.session_rollup.cached_prompt_tokens, 16000);
  assert.equal(settled.session_rollup.peak_combined_decode_tps, 224);
  assert.equal(settled.session_rollup.spawned_count, 2);
  assert.deepEqual(settled.session_rollup.spawned_titles, ['Demo A', 'Demo B']);
  service.dispose();
});

test('Session Performance rail renders D1 A strip only when 2+ chats run and preserves D2 A rollup disclosure state', async (t) => {
  // Solo: no aggregate strip.
  const soloView = perf.buildPerformanceView({
    snapshot: fx.snapshot({
      aggregate: { active_count: 1, decode_tps: 144, prefill_tps: null, slots: 2, model_name: 'Qwen4' },
      session_rollup: null,
    }),
  });
  assert.equal(soloView.aggregate, null);
  assert.equal(perf.bodyHtml(soloView).includes('session-rail-perf-aggregate'), false);

  // Concurrent 2 chats + rollup: live docked rail test.
  const bridge = fx.createPerformanceBridge({
    aggregate: { active_count: 2, decode_tps: 225, prefill_tps: 4100, slots: 2, model_name: 'Qwen4-35B-A3B' },
    session_rollup: {
      turn_count: 3, generated_tokens: 3400, prompt_tokens: 50000, cached_prompt_tokens: 40000,
      avg_decode_tps: 112, peak_combined_decode_tps: 225, spawned_count: 2, spawned_titles: ['Demo A', 'Demo B'],
    },
  });
  const f = await docked({ performance: bridge });
  t.after(() => f.api.dispose());

  const section = f.section('performance');
  assert.equal(section.querySelector('[data-rail-perf-value]').textContent, '225 tok/s · 2 chats');
  const strip = section.querySelector('[data-rail-perf-aggregate="true"]');
  assert.ok(strip, 'D1 A strip rendered when 2 chats run');
  assert.match(strip.textContent, /All chats · 2 running/);
  assert.match(strip.textContent, /225 tok\/s writing/);
  assert.match(strip.textContent, /4\.1k tok\/s reading/);

  const rollup = section.querySelector('[data-rail-perf-details="rollup"]');
  assert.ok(rollup, 'D2 A rollup disclosure rendered');
  assert.equal(rollup.open, false, 'rollup starts closed');
  assert.match(rollup.querySelector('summary').textContent, /This chat & spawned · 3 turns · 3\.4k written/);
  assert.match(rollup.textContent, /112 tok\/s \(peak 225 tok\/s\)/);
  assert.match(rollup.textContent, /50\.0k \(80% cached\)/);
  assert.match(rollup.textContent, /Demo A, Demo B/);

  // Open the rollup disclosure, trigger a live aggregate update, and verify it stays open.
  rollup.open = true;
  rollup.dispatchEvent(new f.window.Event('toggle'));
  bridge.current = fx.snapshot({
    aggregate: { active_count: 2, decode_tps: 230, prefill_tps: null, slots: 2, model_name: 'Qwen4-35B-A3B' },
    session_rollup: {
      turn_count: 3, generated_tokens: 3400, prompt_tokens: 50000, cached_prompt_tokens: 40000,
      avg_decode_tps: 112, peak_combined_decode_tps: 230, spawned_count: 2, spawned_titles: ['Demo A', 'Demo B'],
    },
  });
  bridge.emit({ session_id: null, terminal: false, scope: 'aggregate' });
  await flush();
  assert.equal(section.querySelector('[data-rail-perf-value]').textContent, '230 tok/s · 2 chats');
  assert.equal(section.querySelector('[data-rail-perf-details="rollup"]').open, true, 'rollup open state preserved across live ticks');
});
