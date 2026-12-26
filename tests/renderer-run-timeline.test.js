// new-test-file: a new surface (row 270), the time split behind the "Worked for" line.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildRunTimeline, lineOf, formatDuration, getRunLine, getRunLinesKey, buildRunLineMarkup } = require('../renderer/chat/renderer-turn-elapsed-clock');
const { createPipelineHarness, createRenderDom, withWindowGlobals } = require('./helpers/render-pipeline-test-harness');

const BASE = Date.parse('2026-12-16T14:00:00.000Z');
const iso = (seconds) => new Date(BASE + seconds * 1000).toISOString();
const event = (kind, start, end, extra = {}) => ({ kind, turn_id: 'turn-1', started_at: iso(start), completed_at: iso(end), payload: {}, ...extra });
const think = (start, end) => event('reasoning_phase', start, end);
const say = (at) => event('assistant_text_segment', at, at);
let nextCall = 0;
// A call as the log keeps it; `wait` is the approval's own record, from the ask to the answer.
function call(name, start, end, wait = null) {
  nextCall += 1;
  const extra = { tool_call_id: `call-${nextCall}`, payload: { tool_name: name } };
  return [
    event('tool_use', start, start, extra),
    ...(wait ? [event('approval_requested', wait[0], wait[0], extra), event('approval_resolved', wait[0], wait[1], extra)] : []),
    event('tool_result', end, end, extra),
  ];
}
const seconds = (timeline) => Object.fromEntries(Object.entries(timeline.totals).filter(([, ms]) => ms).map(([kind, ms]) => [kind, Math.round(ms / 1000)]));
const kinds = (timeline) => timeline.stretches.map((stretch) => stretch.kind);
function assertAddsUp(timeline) {
  assert.equal(Object.values(timeline.totals).reduce((sum, ms) => sum + ms, 0), timeline.total);
  let at = 0;
  for (const stretch of timeline.stretches) {
    assert.equal(stretch.start, at, 'the stretches touch');
    assert.ok(stretch.end > stretch.start);
    at = stretch.end;
  }
  assert.equal(at, timeline.total);
}

// The shapes and times of three real replies; no text.
const PLAN = [think(0, 54), ...call('delegate', 54, 646), think(646, 1156), ...call('ask_user', 1156, 1208), think(1208, 1266), ...call('exit_plan_mode', 1266, 1866, [1266, 1866])];
const REVIEW = [think(0, 16), ...call('delegate', 16, 316), think(316, 322), ...call('delegate', 322, 718), think(718, 871), ...call('run_command', 871, 890), think(890, 900)];
const BUILD = [think(0, 80), ...call('check_background_job', 80, 136), think(136, 1330), think(1367, 2037), ...call('check_background_job', 2037, 2306), think(2306, 2525)];

test('three real replies split into the time each kind took, and always add up', () => {
  const plan = buildRunTimeline(PLAN);
  assert.deepEqual(seconds(plan), { jenny: 622, helper: 592, you: 652 });
  assert.deepEqual(kinds(plan), ['jenny', 'helper', 'jenny', 'you', 'jenny', 'you']);
  const review = buildRunTimeline(REVIEW);
  assert.deepEqual(seconds(review), { jenny: 185, helper: 696, command: 19 });
  assert.equal(review.stretches.length, 7);
  const build = buildRunTimeline(BUILD);
  assert.deepEqual(seconds(build), { jenny: 2163, command: 325, quiet: 37 });
  [plan, review, build].forEach(assertAddsUp);
});

test('an approval counts as waiting for the time it was open, and only then', () => {
  const answered = buildRunTimeline([think(0, 10), ...call('run_command', 10, 100, [10, 70])]);
  assert.deepEqual(seconds(answered), { jenny: 10, command: 30, you: 60 });
  // Allowed at once by a rule: a long command is the command's time, never the owner's.
  const allowed = buildRunTimeline([think(0, 10), ...call('run_temp_script', 10, 510, [10, 10])]);
  assert.deepEqual(seconds(allowed), { jenny: 10, command: 500 });
  // Answered days later, from the phone or by expiry: that record is stamped only at the answer, so the ask is the start.
  const late = { tool_call_id: 'call-late', payload: { tool_name: 'run_command' } };
  const parked = buildRunTimeline([think(0, 20), event('tool_use', 20, 20, late), event('approval_requested', 20, 20, late),
    event('approval_resolved', 604820, 604820, late), event('tool_result', 604850, 604850, late)]);
  assert.deepEqual(seconds(parked), { jenny: 20, you: 604800, command: 30 });
  // A plan approved on its own never waited for anyone.
  assert.deepEqual(seconds(buildRunTimeline([think(0, 10), ...call('exit_plan_mode', 10, 500, [10, 10])])), { jenny: 500 });
});

test('a pause is told apart from work', () => {
  assert.deepEqual(seconds(buildRunTimeline([think(0, 10), think(70, 80)])), { jenny: 20, quiet: 60 }, 'no known cause');
  assert.deepEqual(seconds(buildRunTimeline([think(0, 10), ...call('write_file', 70, 71)])), { jenny: 71 }, 'Jenny writing the file');
  assert.deepEqual(seconds(buildRunTimeline([think(0, 10), say(70)])), { jenny: 70 }, 'Jenny writing the message');
  // Jenny was closed for an hour and the reply was resumed: never an hour of work.
  assert.deepEqual(seconds(buildRunTimeline([think(0, 10), ...call('read_file', 3610, 3611)])), { jenny: 11, quiet: 3600 });
});

test('overlaps count once and odd logs never throw', () => {
  const overlap = buildRunTimeline([think(0, 10), ...call('delegate', 10, 110), ...call('delegate', 60, 160), ...call('ask_user', 100, 130)]);
  assert.deepEqual(seconds(overlap), { jenny: 10, helper: 120, you: 30 });
  assertAddsUp(overlap);
  // The clock starts at the first step: a resent message keeps its old time.
  assert.equal(buildRunTimeline([event('user_prompt', -4000, -4000), think(0, 90)]).total, 90_000);
  // A result stamped a moment before its own start, a call with no result, junk and the log's compaction marker.
  const odd = buildRunTimeline([null, { kind: 'reasoning_phase' }, { kind: 'reasoning_phase', started_at: 'soon' }, event('turn_event_compaction', 0, 9999),
    event('tool_result', 20, 19, { tool_call_id: 'x' }), ...call('grep_search', 5, 6).slice(0, 1), think(0, 30)]);
  assert.equal(odd.total, 30_000);
  assertAddsUp(odd);
  assert.equal(buildRunTimeline([]), null);
  assert.equal(buildRunTimeline(undefined), null);
});

test('the line shows from a minute, sets a long wait apart, and its numbers add up to the whole', () => {
  assert.equal(lineOf(buildRunTimeline([think(0, 59)])), null);
  assert.deepEqual(lineOf(buildRunTimeline([think(0, 60)])), { text: 'Worked for 1m 0s', detail: 'Jenny 1m 0s', total: 60_000 });
  assert.deepEqual(lineOf(buildRunTimeline(PLAN)), {
    text: 'Worked for 20m 14s · waited 10m 52s for you', detail: 'Jenny 10m 22s · Helpers 9m 52s · Waiting for you 10m 52s', total: 1_866_000,
  });
  // A reply that only waited says just that, never "Worked for 0s".
  assert.equal(lineOf(buildRunTimeline([think(0, 0.2), ...call('run_command', 0.2, 600.2, [0.2, 600.2])])).text, 'Waited 10m for you');
  assert.equal(lineOf(buildRunTimeline([...call('run_command', 0, 645, [0, 645])])).text, 'Waited 10m 45s for you');
  assert.equal(lineOf(buildRunTimeline([think(0, 100), ...call('ask_user', 100, 159)])).text, 'Worked for 2m 39s', 'a short wait stays in the whole');
  assert.deepEqual([0, 59_600, 3_600_000, 3_725_000].map(formatDuration), ['0s', '1m 0s', '1h 0m', '1h 2m']);
});

const stateWith = (events, features) => ({ turnEventsBySession: new Map(events ? [['s1', { turnEvents: events }]] : []), features });
const escapeHtml = (value) => String(value).replace(/"/g, '&quot;');

test('a reply keeps its line while an edit has dropped the stored events, and the flag draws none', () => {
  const turn = (id) => PLAN.map((entry) => ({ ...entry, turn_id: id }));
  const state = stateWith([...turn('turn-kept'), ...turn('turn-other')]);
  assert.match(getRunLinesKey(state, 's1'), /^turn-kept=Worked for .*\|turn-other=/);
  assert.match(buildRunLineMarkup(state, 's1', 'turn-kept', escapeHtml), /^<p class="run-timeline-worked" title="Jenny 10m 22s · [^"]+">Worked for 20m 14s · waited 10m 52s for you<\/p>$/);
  state.turnEventsBySession.delete('s1');
  assert.equal(getRunLine(state, 's1', 'turn-kept').text, 'Worked for 20m 14s · waited 10m 52s for you');
  assert.equal(getRunLine(state, 's1', 'turn-unknown'), null);
  const off = stateWith(turn('turn-kept'), { featureFlags: { run_timeline: false } });
  assert.equal(buildRunLineMarkup(off, 's1', 'turn-kept', escapeHtml), '');
  assert.equal(getRunLinesKey(off, 's1'), '');
});

test('the render guard changes when only the split in the tooltip does', () => {
  const key = (events) => getRunLinesKey(stateWith(events), 's1');
  assert.notEqual(key([think(0, 100)]), key([think(0, 50), ...call('run_command', 50, 100)]));
});

test('the line appears on a settled reply whose times arrive after it was drawn', () => {
  const at = (id, role, second, content) => ({ id, role, kind: 'message', status: 'complete', content, turn_id: 'turn-1', timestamp: iso(second),
    ...(role === 'assistant' ? { parentId: 'u1', finalizedAt: iso(second) } : {}) });
  const messages = [at('u1', 'user', 0, 'Check it'), at('a1', 'assistant', 95, 'Checked.')];
  const events = (first, split = []) => [
    event('user_prompt', 0, 0, { event_id: 'e0', event_seq: 0, primary_message_id: 'u1', source_message_ids: ['u1'], payload: { content: 'Check it' } }),
    { ...think(first, 90), event_id: 'e1', event_seq: 1, primary_message_id: 'a1', source_message_ids: ['a1'] },
    { ...say(95), event_id: 'e2', event_seq: 2, primary_message_id: 'a1', source_message_ids: ['a1'], status: 'completed', payload: { text: 'Checked.' } },
    ...split.map((entry, index) => ({ ...entry, event_id: `s${index}`, event_seq: 3 + index, primary_message_id: 'a1', source_message_ids: ['a1'] })),
  ];
  const harness = createPipelineHarness({ dom: createRenderDom(), visibleMessages: messages, rowModelEnabled: true, currentSessionId: 's9',
    turnEventsBySession: new Map([['s9', { turnEventLogVersion: 3, turnEvents: events(50) }]]) });
  harness.state.features = { featureFlags: { thread_root_markup_memo: true } };
  const lines = () => [...harness.dom.window.document.querySelectorAll('.run-timeline-worked')].map((node) => node.textContent);
  withWindowGlobals(harness.dom, () => {
    harness.pipeline.renderMessages({});
    assert.deepEqual(lines(), [], '45 seconds so far');
    harness.state.turnEventsBySession.set('s9', { turnEventLogVersion: 3, turnEvents: events(5) });
    harness.pipeline.renderMessages({});
    assert.deepEqual(lines(), ['Worked for 1m 30s']);
    harness.state.turnEventsBySession.set('s9', { turnEventLogVersion: 3, turnEvents: events(5, call('run_command', 20, 60)) });
    harness.pipeline.renderMessages({});
    assert.equal(harness.dom.window.document.querySelector('.run-timeline-worked').title, 'Jenny 50s · Commands 40s', 'same line, new split');
  });
});
