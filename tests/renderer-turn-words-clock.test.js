// new-test-file: the words clock is a new module (row 206 C5); its lane cases need their own harness.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTurnWordsClock, getSharedClock, noteBuilderSession, scopeKey, HEADING_HOLD_MS, STEADY_HOLD_MS,
  STEADY_THINKING_HOLD_MIN_MS, STEADY_THINKING_HOLD_MAX_MS, readingHoldMs,
} = require('../renderer/chat/renderer-turn-words-clock');

// A hand-cranked clock: time moves only when the test says so, and due timers fire in order.
function createRig() {
  let nowMs = 1000;
  let nextId = 1;
  const timers = new Map();
  const due = [];
  const clock = createTurnWordsClock({
    now: () => nowMs,
    setTimeoutFn: (fn, ms) => { const id = nextId; nextId += 1; timers.set(id, { fn, at: nowMs + ms }); return id; },
    clearTimeoutFn: (id) => timers.delete(id),
    onDue: (scope, slot, value) => due.push({ scope, slot, value }),
  });
  function advance(ms) {
    const target = nowMs + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      nowMs = next[1].at;
      next[1].fn();
    }
    nowMs = target;
  }
  return { clock, due, timers, advance };
}

const SCOPE = scopeKey('session-1', 'turn-1');

test('the two holds are the spec\'s: a second for the heading, 600 ms for the steady line', () => {
  assert.equal(HEADING_HOLD_MS, 1000);
  assert.equal(STEADY_HOLD_MS, 600);
  assert.equal(scopeKey('s', 't'), 's|t');
  assert.equal(scopeKey('', 't'), '', 'no session, no scope: the caller prints without a hold');
});

test('a slot\'s first words print at once, new words inside the hold wait, and the hold\'s end hands them to the listener', () => {
  const { clock, due, advance } = createRig();
  assert.equal(clock.resolve(SCOPE, 'heading', 'ran 1', 'Ran a command'), 'Ran a command', 'a row added at the end is never delayed');
  advance(300);
  assert.equal(clock.resolve(SCOPE, 'heading', 'ran 2', 'Ran 2 commands'), 'Ran a command', 'held: 300 ms after the last change');
  advance(300);
  assert.equal(clock.resolve(SCOPE, 'heading', 'ran 3', 'Ran 3 commands'), 'Ran a command', 'still held; the newest words replace the waiting ones');
  assert.deepEqual(due, []);
  advance(400);
  assert.deepEqual(due, [{ scope: SCOPE, slot: 'heading', value: 'Ran 3 commands' }], 'one write, a second after the last one, with the newest words');
  assert.equal(clock.resolve(SCOPE, 'heading', 'ran 3', 'Ran 3 commands'), 'Ran 3 commands', 'the next render agrees with what the listener wrote');
  advance(200);
  assert.equal(clock.resolve(SCOPE, 'heading', 'ran 4', 'Ran 4 commands'), 'Ran 3 commands', 'the hold restarts from the write');
  advance(800);
  assert.equal(due.length, 2);
  assert.equal(due[1].value, 'Ran 4 commands');
});

test('words change at most once per hold however many lanes ask', () => {
  const { clock, due, advance } = createRig();
  // The screen: what the row reads after a render's resolve or a listener's write.
  const screen = [clock.resolve(SCOPE, 'heading', 'k0', 'w0')];
  const paint = (words) => { if (words !== screen[screen.length - 1]) screen.push(words); };
  for (let step = 1; step <= 40; step += 1) {
    const written = due.length;
    advance(100); // forty step events in four seconds
    due.slice(written).forEach((entry) => paint(entry.value));
    paint(clock.resolve(SCOPE, 'heading', `k${step}`, `w${step}`));
  }
  const written = due.length;
  advance(1000);
  due.slice(written).forEach((entry) => paint(entry.value));
  assert.ok(screen.length - 1 <= 5, `four seconds of events repaint at most once a second (saw ${screen.length - 1})`);
  assert.equal(screen[screen.length - 1], 'w40', 'the last words always arrive');
});

test('a boundary prints at once', () => {
  const { clock, due, advance } = createRig();
  clock.resolve(SCOPE, 'heading', 'a', 'A');
  advance(50);
  assert.equal(clock.resolve(SCOPE, 'heading', 'b', 'B', { immediate: true }), 'B', 'a note starting does not wait');
  advance(50);
  assert.equal(clock.resolve(SCOPE, 'heading', 'c', 'C'), 'B', 'the next plain change waits its second again');
  advance(2000);
  assert.deepEqual(due.map((entry) => [entry.slot, entry.value]), [['heading', 'C']]);
});

test('each slot keeps its own hold, and the steady line holds 600 ms', () => {
  const { clock, due, advance } = createRig();
  clock.resolve(SCOPE, 'steady', 'thinking', 'Thinking');
  advance(100);
  assert.equal(clock.resolve(SCOPE, 'steady', 'bash', 'Bash', { holdMs: STEADY_HOLD_MS }), 'Thinking');
  advance(499);
  assert.deepEqual(due, []);
  advance(1);
  assert.deepEqual(due, [{ scope: SCOPE, slot: 'steady', value: 'Bash' }]);
});

test('a thinking sentence holds at reading pace: 40 ms a character, between 1.8 and 3.5 s', () => {
  assert.equal(STEADY_THINKING_HOLD_MIN_MS, 1800);
  assert.equal(STEADY_THINKING_HOLD_MAX_MS, 3500);
  assert.equal(readingHoldMs('Okay.'), 1800);
  assert.equal(readingHoldMs('x'.repeat(60)), 2400);
  assert.equal(readingHoldMs('x'.repeat(300)), 3500);
  assert.equal(readingHoldMs(null), 1800);
});

test('the waiting words decide the hold: a shorter hold moves the timer earlier, a longer one moves it back', () => {
  const { clock, due, advance } = createRig();
  assert.equal(clock.resolve(SCOPE, 'steady', 'a', 'First sentence.', { holdMs: 3500 }), 'First sentence.');
  advance(100);
  assert.equal(clock.resolve(SCOPE, 'steady', 'b', 'Second sentence.', { holdMs: 3500 }), 'First sentence.');
  advance(100);
  // A step arrives inside the reading hold: it waits only the steady line's 600 ms from the shown words.
  assert.equal(clock.resolve(SCOPE, 'steady', 'bash', 'Bash', { holdMs: STEADY_HOLD_MS }), 'First sentence.');
  advance(399);
  assert.deepEqual(due, []);
  advance(1);
  assert.deepEqual(due.map((entry) => entry.value), ['Bash']);
  // A 600 ms hold is armed for a waiting step; a sentence that replaces it waits its own reading hold.
  advance(100);
  clock.resolve(SCOPE, 'steady', 'c', 'Read', { holdMs: STEADY_HOLD_MS });
  clock.resolve(SCOPE, 'steady', 'd', 'Fourth sentence.', { holdMs: 1800 });
  advance(500);
  assert.deepEqual(due.map((entry) => entry.value), ['Bash']);
  advance(1200);
  assert.deepEqual(due.map((entry) => entry.value), ['Bash', 'Fourth sentence.']);
});

test('words that return to what is shown cancel the wait', () => {
  const { clock, due, timers, advance } = createRig();
  clock.resolve(SCOPE, 'heading', 'a', 'A');
  advance(100);
  clock.resolve(SCOPE, 'heading', 'b', 'B');
  assert.equal(timers.size, 1);
  assert.equal(clock.resolve(SCOPE, 'heading', 'a', 'A'), 'A');
  assert.equal(timers.size, 0, 'nothing is owed');
  advance(2000);
  assert.deepEqual(due, []);
});

test('the clock is cleared when the turn ends, the chat is switched and on dispose, and leaves no timer behind', () => {
  const { clock, due, timers, advance } = createRig();
  const other = scopeKey('session-2', 'turn-9');
  for (const scope of [SCOPE, other]) {
    clock.resolve(scope, 'heading', 'a', 'A');
    advance(10);
    clock.resolve(scope, 'heading', 'b', 'B');
  }
  assert.equal(timers.size, 2);
  clock.clear(SCOPE); // the turn ended or was stopped
  assert.equal(timers.size, 1);
  assert.equal(clock.peek(SCOPE, 'heading'), null);
  assert.equal(clock.resolve(SCOPE, 'heading', 'c', 'C'), 'C', 'a cleared slot starts again: no hold from the old turn');
  clock.clearSession('session-2'); // the chat was switched
  assert.equal(clock.peek(other, 'heading'), null);
  clock.resolve(SCOPE, 'heading', 'd', 'D');
  clock.dispose();
  assert.equal(timers.size, 0);
  assert.equal(clock.size(), 0);
  advance(5000);
  assert.deepEqual(due, [], 'a cleared or disposed clock writes nothing');
});

test('a row builder that starts drawing another chat clears the chat it left', () => {
  const { clock, timers, advance } = createRig();
  const other = scopeKey('session-2', 'turn-9');
  const memo = {};
  noteBuilderSession(memo, 'session-1', clock);
  clock.resolve(SCOPE, 'heading', 'a', 'A');
  advance(10);
  clock.resolve(SCOPE, 'heading', 'b', 'B');
  noteBuilderSession(memo, 'session-1', clock); // every render of the same chat
  noteBuilderSession(memo, '', clock); // a render with no chat named changes nothing
  assert.notEqual(clock.peek(SCOPE, 'heading'), null);
  assert.equal(timers.size, 1);

  noteBuilderSession(memo, 'session-2', clock); // the pane now shows another chat
  clock.resolve(other, 'heading', 'x', 'X');
  assert.equal(clock.peek(SCOPE, 'heading'), null, 'the chat that left the pane holds no words');
  assert.equal(timers.size, 0, 'and owes no timer');
  assert.notEqual(clock.peek(other, 'heading'), null);
  assert.equal(memo.sessionId, 'session-2');
});

test('with no scope the words pass through, and the shared clock is one instance', () => {
  const { clock } = createRig();
  assert.equal(clock.resolve('', 'heading', 'a', 'A'), 'A');
  assert.equal(clock.resolve('', 'heading', 'b', 'B'), 'B');
  assert.equal(getSharedClock(), getSharedClock());
  getSharedClock().reset();
});

// ── The two lanes (row 206 C5): the full render of a turn and the patch lane ask one clock ──
const { JSDOM } = require('jsdom');
const wordsClock = require('../renderer/chat/renderer-turn-words-clock');
const toolCallUtils = require('../renderer/chat/tool-call-utils');
const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const toolRenderUtils = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const patchUtils = require('../renderer/chat/renderer-stream-tool-patch-utils');

const read = (id, state = 'completed') => ({
  row_id: `row:${id}`, turn_id: 'turn-1', kind: 'tool_call', tool_call_id: id,
  payload: { tool_call_id: id, tool_name: 'read_file', state, input: { path: `${id}.js` } },
});
const note = (id, streaming = false) => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'assistant_text', assistant_phase: 'intermediate', payload: { text: id, streaming } });
const LANE_SCOPE = scopeKey('s1', 'turn-1');

// One chat pane's turn: `render` is the full render (it replaces the turn's rows), `patch` is a step
// event handled in place. Both ask the rig's clock; a due change is written into the document.
function createLaneRig() {
  const rig = createRig();
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const { document } = dom.window;
  const host = document.getElementById('host');
  rig.clock.subscribe((scope, slot) => patchUtils.writeDueWords(scope, slot, document));
  const list = createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    isStreamingRow: (row) => row.payload.streaming === true,
    buildRowBodyMarkup: (row) => (row.kind === 'assistant_text' ? `<p>${row.payload.text}</p>`
      : `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${row.payload.state}" data-is-error="false">read</div>`),
  });
  const previous = { clock: globalThis.rendererTurnWordsClock, render: globalThis.rendererTurnRowToolRenderUtils, utils: globalThis.toolCallUtils };
  globalThis.rendererTurnRowToolRenderUtils = toolRenderUtils;
  globalThis.toolCallUtils = toolCallUtils;
  globalThis.rendererTurnWordsClock = {
    ...wordsClock,
    describeTurnHold: (entries, options) => wordsClock.describeTurnHold(entries, options, rig.clock),
    describeListHold: (rows, heading, waiting) => wordsClock.describeListHold(rows, heading, waiting, rig.clock),
  };
  const words = (id) => document.querySelector(`.chat-row[data-row-id="turn-1:${id}"] .tool-run-summary`)?.textContent ?? null;
  return {
    ...rig,
    document,
    heading: () => words('work_ledger'),
    run: (id) => words(`tool_run:${id}`),
    headingRow: () => document.querySelector('.chat-row[data-row-kind="work_ledger"]'),
    render(rows, options = {}) {
      host.innerHTML = list.buildTurnRowListMarkup(rows, [], {
        transcriptView: 'thinking', sessionId: 's1', turnId: 'turn-1', projectionContext: {}, turnLive: true, ...options,
      });
    },
    // A result arrives for one step and is handled in place, as renderer-stream-tool-patch-utils.js does.
    patch(id, state = 'completed') {
      const row = document.querySelector(`.chat-row[data-row-id="turn-1:tool_call:${id}"]`);
      row.querySelector('[data-tool-status]').setAttribute('data-tool-status', state);
      patchUtils.refreshToolRunSummary(row, 5);
    },
    restore() {
      toolRenderUtils.clearToolRowExpansionOverrides();
      globalThis.rendererTurnWordsClock = previous.clock;
      globalThis.rendererTurnRowToolRenderUtils = previous.render;
      globalThis.toolCallUtils = previous.utils;
    },
  };
}

test('the heading has no words to hold before it is drawn: its first words print with its row', () => {
  const rig = createLaneRig();
  try {
    rig.render([read('a', 'running')]);
    assert.equal(rig.headingRow().getAttribute('data-ledger-drawn'), 'false');
    assert.equal(rig.headingRow().getAttribute('data-ledger-scope'), LANE_SCOPE, 'the patch lane finds the scope on the heading');
    assert.equal(rig.clock.peek(LANE_SCOPE, 'heading'), null);
    rig.render([read('a', 'running')], { transcriptView: 'everything' });
    assert.equal(rig.headingRow().hasAttribute('data-ledger-scope'), false, 'Everything draws as it did: its words are not held');
    rig.advance(300);
    rig.render([read('a'), read('b', 'running')]);
    assert.equal(rig.headingRow().getAttribute('data-ledger-drawn'), 'true');
    assert.equal(rig.heading(), 'Read a file', 'a row that appears is never delayed');
  } finally { rig.restore(); }
});

test('a run line whose parallel steps have not finished yet does not hold its live label over the first finished sentence', () => {
  const rig = createLaneRig();
  try {
    rig.render([note('intro'), read('a', 'running'), read('b', 'running')]);
    assert.equal(rig.run('a'), 'Read b.js', 'shows the step in flight until one ends');
    assert.equal(rig.clock.peek(LANE_SCOPE, 'run:a'), null, 'transient live label is not stored in the words clock');
    rig.advance(200);
    rig.render([note('intro'), read('a'), read('b', 'running')]);
    assert.equal(rig.run('a'), 'Read a file', 'the first finished sentence prints at once without waiting for the 1s hold');
  } finally { rig.restore(); }
});

test('through full renders the heading and the last run line change words at most once a second', () => {
  const rig = createLaneRig();
  try {
    rig.render([note('intro'), read('a'), read('b', 'running')]);
    assert.equal(rig.heading(), 'Read a file');
    assert.equal(rig.run('a'), 'Read a file');
    rig.advance(300);
    rig.render([note('intro'), read('a'), read('b'), read('c', 'running')]);
    assert.equal(rig.heading(), 'Read a file', 'held: the full render asked the clock');
    assert.equal(rig.run('a'), 'Read a file');
    rig.advance(300);
    rig.render([note('intro'), read('a'), read('b'), read('c'), read('d', 'running')]);
    assert.equal(rig.heading(), 'Read a file');
    rig.advance(400);
    assert.equal(rig.heading(), 'Read 3 files', 'a second after the last change the words are written in place');
    assert.equal(rig.run('a'), 'Read 3 files');
    rig.render([note('intro'), read('a'), read('b'), read('c'), read('d', 'running')]);
    assert.equal(rig.heading(), 'Read 3 files', 'the next full render agrees with what was written');
  } finally { rig.restore(); }
});

test('through the patch lane the same hold applies, and the two lanes share it', () => {
  const rig = createLaneRig();
  try {
    rig.render([note('intro'), read('a'), read('b', 'running'), read('c', 'running')]);
    assert.equal(rig.heading(), 'Read a file');
    rig.advance(200);
    rig.patch('b');
    assert.equal(rig.heading(), 'Read a file', 'held: the patch lane asked the clock');
    assert.equal(rig.run('a'), 'Read a file');
    rig.advance(200);
    rig.render([note('intro'), read('a'), read('b'), read('c')], {});
    assert.equal(rig.heading(), 'Read a file', 'a full render inside the same second is held too');
    rig.advance(600);
    assert.equal(rig.heading(), 'Read 3 files');
    assert.equal(rig.run('a'), 'Read 3 files');
    rig.advance(100);
    rig.render([note('intro'), read('a'), read('b'), read('c'), read('d', 'running'), read('e', 'running')]);
    rig.patch('d');
    assert.equal(rig.heading(), 'Read 3 files', 'the hold restarts from the write');
    rig.advance(900);
    assert.equal(rig.heading(), 'Read 4 files');
  } finally { rig.restore(); }
});

test('a note starting, the answer starting and a card arriving print at once in both lanes', () => {
  const rig = createLaneRig();
  try {
    rig.render([note('intro'), read('a'), read('b', 'running')]);
    rig.advance(100);
    rig.render([note('intro'), read('a'), read('b'), note('next', true)]);
    assert.equal(rig.heading(), 'Read 2 files', 'a note starting does not wait');
    assert.equal(rig.run('a'), 'Read 2 files', 'the run so far gets its words in the same paint as the note');
    rig.advance(100);
    rig.render([note('intro'), read('a'), read('b'), note('next'), read('c'), read('d', 'awaiting_approval')]);
    assert.equal(rig.heading(), 'Read 3 files', 'a card arriving does not wait');
    rig.advance(100);
    rig.render([note('intro'), read('a'), read('b'), note('next'), read('c'), read('d', 'running'), read('e', 'awaiting_approval')]);
    rig.advance(50);
    rig.patch('d');
    assert.equal(rig.heading(), 'Read 4 files', 'in the patch lane a waiting card is the same boundary');
    assert.deepEqual(rig.due, [], 'nothing was held, so nothing came due');
  } finally { rig.restore(); }
});

test('the end of the turn prints at once and clears the clock; a stopped turn and a disposed renderer owe nothing', () => {
  const rig = createLaneRig();
  try {
    rig.render([note('intro'), read('a'), read('b', 'running')]);
    rig.advance(100);
    rig.render([note('intro'), read('a'), read('b'), read('c', 'running')]);
    assert.equal(rig.heading(), 'Read a file');
    assert.equal(rig.timers.size, 2, 'the heading and the run line each wait');
    rig.advance(100);
    rig.render([note('intro'), read('a'), read('b'), read('c')], { turnLive: false });
    assert.equal(rig.heading(), 'Read 3 files', 'finishing the turn does not wait');
    assert.equal(rig.headingRow().hasAttribute('data-ledger-scope'), false, 'a settled turn is not held');
    assert.equal(rig.clock.peek(LANE_SCOPE, 'heading'), null);
    assert.equal(rig.timers.size, 0, 'no timer outlives the turn');
    rig.advance(5000);
    assert.deepEqual(rig.due, []);
  } finally { rig.restore(); }
  const shared = wordsClock.getSharedClock();
  shared.resolve(LANE_SCOPE, 'heading', 'a', 'A');
  wordsClock.disposeSharedClock();
  assert.notEqual(wordsClock.getSharedClock(), shared, 'the renderer\'s cleanup drops the clock and what it held');
  assert.equal(wordsClock.getSharedClock().size(), 0);
  wordsClock.disposeSharedClock();
});
