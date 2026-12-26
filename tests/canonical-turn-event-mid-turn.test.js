// new-test-file: tests/canonical-turn-event-collector.test.js is over the 600-line test ceiling and must not grow;
// this file covers the mid-turn steer / context_compacted finalize order and ids (Wave 3 item 10).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { CanonicalTurnEventCollector } = require('../services/backend/canonical-turn-event-collector');

const TURN = 'turn_steer';

function message(id, extra) {
  return { id, role: 'assistant', turn_id: TURN, timestamp: '2026-01-01T00:00:00Z', ...extra };
}

function receiptMessage() {
  return message('job_notice_stream_a_3c7602e7737b', {
    role: 'system', kind: 'system_notice', system_notice_kind: 'background_job_notice', content: '', status: 'complete',
    background_job_notice: { jobs: [{ job_id: '3c7602e7737b', state: 'failed', exit_code: 1 }] },
  });
}

function turnMessages({ withSteer = true, withCompaction = true, steerAttachments = [], withReceipt = false } = {}) {
  return [
    message('u1', { role: 'user', content: 'go' }),
    message('tool_use_c1', { kind: 'tool_use', tool_call: { call_id: 'c1', tool_name: 'read', arguments: {} } }),
    message('tool_result_c1', { kind: 'tool_result', tool_result: { call_id: 'c1', tool_name: 'read', output_text: 'one' } }),
    ...(withReceipt ? [receiptMessage()] : []),
    ...(withSteer ? [message('steer_i1', {
      role: 'user', kind: 'steer', content: 'also check x', attachments: steerAttachments,
    })] : []),
    message('tool_use_c2', { kind: 'tool_use', tool_call: { call_id: 'c2', tool_name: 'read', arguments: {} } }),
    message('tool_result_c2', { kind: 'tool_result', tool_result: { call_id: 'c2', tool_name: 'read', output_text: 'two' } }),
    message('a1', {
      content: 'done',
      ...(withCompaction ? { context_compacted: { strategy: 'micro', tokensBefore: 10, tokensAfter: 5, phase: 'preflight' } } : {}),
    }),
  ];
}

function captureLive(collector) {
  for (const callId of ['c1', 'c2']) {
    collector.noteEvent({
      kind: 'tool_use', turn_id: TURN, event_id: `live_use_${callId}`, tool_call_id: callId,
      primary_message_id: `tool_use_${callId}`, status: 'completed', payload: { tool_name: 'read' },
    });
    collector.noteEvent({
      kind: 'tool_result', turn_id: TURN, event_id: `live_result_${callId}`, tool_call_id: callId,
      primary_message_id: `tool_result_${callId}`, status: 'completed', payload: { tool_name: 'read', output_text: callId },
    });
  }
  collector.noteEvent({
    kind: 'assistant_text_segment', turn_id: TURN, event_id: 'live_text', primary_message_id: 'a1',
    payload: { text: 'done' },
  });
}

function finalize(options) {
  const collector = new CanonicalTurnEventCollector({ turnId: TURN, sessionId: 'sess', canonicalPrimary: true });
  captureLive(collector);
  return collector.buildFinalizedTurnEvents(TURN, turnMessages(options));
}

test('a mid-turn steer and compaction notice keep their place between the tool calls', () => {
  const events = finalize();
  assert.deepEqual(events.map((event) => `${event.kind}:${event.tool_call_id || event.primary_message_id}`), [
    'user_prompt:u1',
    'tool_use:c1', 'tool_result:c1',
    'user_prompt:steer_i1',
    'tool_use:c2', 'tool_result:c2',
    'system_notice:a1',
    'assistant_text_segment:a1',
  ]);
});

test('the steer and notice carry the ids the live reducer assigns', () => {
  const events = finalize({ steerAttachments: [{ id: 'att1', name: 'a.txt' }] });
  const ids = events.map((event) => event.event_id);
  assert.ok(ids.includes(`${TURN}:user_steer:steer_i1`), ids.join(','));
  assert.ok(ids.includes(`${TURN}:user_steer:steer_i1:attachments`), ids.join(','));
  assert.ok(ids.includes(`${TURN}:context_compacted:a1`), ids.join(','));
  assert.ok(ids.includes(`${TURN}:user_prompt:0`), 'the opening prompt keeps the projector id');
  assert.equal(events.filter((event) => event.kind === 'user_prompt').length, 2);
  const cluster = events.findIndex((event) => event.kind === 'attachment_cluster' && event.primary_message_id === 'steer_i1');
  const steer = events.findIndex((event) => event.event_id === `${TURN}:user_steer:steer_i1`);
  assert.equal(cluster, steer + 1, 'the steer attachment cluster follows its prompt');
});

test('a turn without a steer or compaction finalizes with the projector ids and order', () => {
  const events = finalize({ withSteer: false, withCompaction: false });
  assert.deepEqual(events.map((event) => event.event_id.replace(/^turn_steer:/, '')).filter((id) => /user_prompt|user_steer|context_compacted|system_notice/.test(id)), ['user_prompt:0']);
  assert.deepEqual(events.map((event) => event.kind), [
    'user_prompt', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'assistant_text_segment',
  ]);
});

test('a steer after the last captured event lands before the trailing projected events, not first', () => {
  const collector = new CanonicalTurnEventCollector({ turnId: TURN, sessionId: 'sess', canonicalPrimary: true });
  collector.noteEvent({
    kind: 'tool_use', turn_id: TURN, event_id: 'live_use_c1', tool_call_id: 'c1',
    primary_message_id: 'tool_use_c1', status: 'completed', payload: { tool_name: 'read' },
  });
  collector.noteEvent({
    kind: 'tool_result', turn_id: TURN, event_id: 'live_result_c1', tool_call_id: 'c1',
    primary_message_id: 'tool_result_c1', status: 'completed', payload: { tool_name: 'read', output_text: 'one' },
  });
  const messages = turnMessages({ withCompaction: false }).filter((m) => !/c2$/.test(m.id));
  const events = collector.buildFinalizedTurnEvents(TURN, messages);
  const kinds = events.map((event) => `${event.kind}:${event.primary_message_id}`);
  assert.deepEqual(kinds.slice(0, 4), ['user_prompt:u1', 'tool_use:tool_use_c1', 'tool_result:tool_result_c1', 'user_prompt:steer_i1']);
});

test('a background-job receipt between two tool calls keeps its place and carries the live reducer id', () => {
  const events = finalize({ withSteer: false, withCompaction: false, withReceipt: true });
  assert.deepEqual(events.map((event) => `${event.kind}:${event.tool_call_id || event.primary_message_id}`), [
    'user_prompt:u1',
    'tool_use:c1', 'tool_result:c1',
    'system_notice:job_notice_stream_a_3c7602e7737b',
    'tool_use:c2', 'tool_result:c2',
    'assistant_text_segment:a1',
  ]);
  const receipt = events.find((event) => event.kind === 'system_notice');
  assert.equal(receipt.payload.subkind, 'background_job_notice');
  assert.equal(receipt.event_id, `${TURN}:background_job_notice:job_notice_stream_a_3c7602e7737b`);
});

test('the failed-hook line stays after the reply text and carries the live reducer id', () => {
  const collector = new CanonicalTurnEventCollector({ turnId: TURN, sessionId: 'sess', canonicalPrimary: true });
  captureLive(collector);
  const notice = message('hook_notice_stream_a', {
    role: 'system', kind: 'system_notice', system_notice_kind: 'project_hook_notice', content: '', status: 'complete',
    project_hook_notice: { failures: [{ hook_id: 'format', event: 'post_tool', code: 'exit_code', count: 1 }] },
  });
  const events = collector.buildFinalizedTurnEvents(TURN, [...turnMessages({ withSteer: false, withCompaction: false }), notice]);
  assert.equal(events.at(-1).payload.subkind, 'project_hook_notice');
  assert.equal(events.at(-1).event_id, `${TURN}:project_hook_notice:hook_notice_stream_a`);
  assert.equal(events.at(-2).kind, 'assistant_text_segment');
});

test('a reply that fails after a tool keeps its unfinished text, before the error', () => {
  const collector = new CanonicalTurnEventCollector({ turnId: TURN, sessionId: 'sess', canonicalPrimary: true });
  collector.noteEvent({ kind: 'assistant_text_segment', turn_id: TURN, event_id: 'live_text', primary_message_id: 'a0', payload: { text: 'Let me read it.' } });
  collector.noteEvent({ kind: 'tool_use', turn_id: TURN, event_id: 'use', tool_call_id: 'c1', primary_message_id: 'tool_use_c1', payload: { tool_name: 'read' } });
  collector.noteEvent({ kind: 'tool_result', turn_id: TURN, event_id: 'result', tool_call_id: 'c1', primary_message_id: 'tool_result_c1', payload: { tool_name: 'read', output_text: 'one' } });
  const [prompt, toolUse, toolResult] = turnMessages();
  const events = collector.buildFinalizedTurnEvents(TURN, [
    prompt, message('a0', { content: 'Let me read it.' }), toolUse, toolResult,
    message('a1', { content: 'The plan says', status: 'runtime_error', stream_error: 'the engine closed the stream' }),
  ]);
  assert.deepEqual(events.map((event) => `${event.kind}:${event.payload.text || ''}`), [
    'user_prompt:', 'assistant_text_segment:Let me read it.', 'tool_use:', 'tool_result:',
    'assistant_text_segment:The plan says', 'assistant_error:',
  ]);
});

test('a failed reply that was thinking keeps its thinking above its unfinished text', () => {
  for (const savedText of [false, true]) {
    const collector = new CanonicalTurnEventCollector({ turnId: TURN, sessionId: 'sess', canonicalPrimary: true });
    if (savedText) collector.noteEvent({ kind: 'assistant_text_segment', turn_id: TURN, event_id: 'live_text', primary_message_id: 'a0', payload: { text: 'First.' } });
    collector.noteEvent({ kind: 'reasoning_phase', turn_id: TURN, event_id: 'think', primary_message_id: 'a1', phase_id: 'p1', payload: { phase_id: 'p1', entries: [{ id: 'r1', text: 'Hmm.' }] } });
    const events = collector.buildFinalizedTurnEvents(TURN, [
      turnMessages()[0], ...(savedText ? [message('a0', { content: 'First.' })] : []),
      message('a1', { content: 'The plan', status: 'runtime_error', stream_error: 'closed' }),
    ]);
    assert.deepEqual(events.map((event) => event.kind).slice(-3), ['reasoning_phase', 'assistant_text_segment', 'assistant_error'], `earlier text saved: ${savedText}`);
  }
});
