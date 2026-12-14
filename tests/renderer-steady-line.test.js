// new-test-file: the steady line is a new module (row 206 C3)
'use strict';

// The steady line (docs/plans/QUIET_CHAT_ROOM_SPEC_2026-12-04.md, 3.2, C3, C4): one line that is
// always the last row of a running turn in the Thinking view, says what is happening now, keeps its
// words 600 ms, and opens a fixed window with the thought under it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const { createTurnWordsClock, STEADY_HOLD_MS, readingHoldMs } = require('../renderer/chat/renderer-turn-words-clock');
const { createStreamActivityRow } = require('../renderer/chat/renderer-stream-activity-row');
const { describeTypedWords } = require('../renderer/chat/renderer-stream-activity-typed');
const steadyModule = require('../renderer/chat/renderer-steady-line');

const { createSteadyLine, lastWholeSentence, WINDOW_MAX_CHARS } = steadyModule;

// A hand-cranked clock: time moves only when the test says so, and due timers fire in order.
function createRig() {
  let nowMs = 100000;
  let nextId = 1;
  const timers = new Map();
  const clock = createTurnWordsClock({
    now: () => nowMs,
    setTimeoutFn: (fn, ms) => { const id = nextId; nextId += 1; timers.set(id, { fn, at: nowMs + ms }); return id; },
    clearTimeoutFn: (id) => timers.delete(id),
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
  return { clock, timers, advance, now: () => nowMs };
}

function createList() {
  return createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    isStreamingRow: (row) => row.streaming === true,
    buildRowBodyMarkup(row) {
      if (row.kind === 'assistant_text') return `<p>${row.payload.text}</p>`;
      if (row.kind === 'reasoning') {
        const live = row.streaming === true;
        const text = (row.payload.entries || []).map((entry) => entry.text).join('\n\n');
        return `<div class="reasoning-row-stack"><div class="reasoning-row-block"${live ? ' data-reasoning-live-tail="true"' : ''}`
          + ` data-reasoning-status="${live ? 'streaming' : 'complete'}"><div class="reasoning-row-panel" hidden>`
          + `<div class="reasoning-row-panel-body"><p>${text}</p></div></div></div></div>`;
      }
      if (row.kind === 'plan_document') return '<div class="plan-document">The plan</div>';
      return `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${row.payload.state}" data-is-error="false">${row.payload.tool_name}</div>`;
    },
  });
}

let turn = 'turn-1';
const think = (id, text, streaming = false) => ({
  row_id: `row:${id}`, turn_id: turn, kind: 'reasoning', streaming, payload: { thinking_id: id, entries: [{ text }] },
});
const tool = (id, name, state, input = {}) => ({
  row_id: `row:${id}`, turn_id: turn, kind: 'tool_call', tool_call_id: id, payload: { tool_call_id: id, tool_name: name, state, input },
});
const say = (id, text, { streaming = false, phase = 'intermediate' } = {}) => ({
  row_id: `row:${id}`, turn_id: turn, kind: 'assistant_text', assistant_phase: phase, streaming, payload: { text },
});
const plan = (state) => ({ row_id: 'row:plan', turn_id: turn, kind: 'plan_document', payload: { plan_id: 'p1', state } });

function render(steady, rows, options = {}) {
  const previous = globalThis.rendererSteadyLine;
  globalThis.rendererSteadyLine = steady;
  try {
    return createList().buildTurnRowListMarkup(rows, [], {
      transcriptView: 'thinking', sessionId: 's1', turnId: turn, projectionContext: {}, turnLive: true, ...options,
    });
  } finally {
    globalThis.rendererSteadyLine = previous;
  }
}

function wordsOf(html) {
  const fragment = JSDOM.fragment(html);
  const row = fragment.querySelector('.chat-row[data-row-kind="now_line"]');
  if (!row) return null;
  const line = row.querySelector('[data-steady-line="true"]');
  return {
    name: line.querySelector('.turn-activity-name').textContent,
    label: line.querySelector('.turn-activity-label').textContent,
    tone: line.getAttribute('data-now-tone'),
    last: fragment.querySelector('.turn-row-list').lastElementChild === row,
    rowId: row.getAttribute('data-row-id'),
  };
}

function fresh(t, extra = {}) {
  const rig = createRig();
  const steady = createSteadyLine({ clock: rig.clock, now: rig.now, schedule() {}, ...extra });
  t.after(() => steady.dispose());
  return { rig, steady };
}

test('the last whole sentence of a thought, empty until one exists', () => {
  assert.equal(lastWholeSentence('I will read the file. Then I'), 'I will read the file.');
  assert.equal(lastWholeSentence('Looking at the'), '');
  assert.equal(lastWholeSentence('First. **Second** one!\n\nThird is not done'), 'Second one!');
  assert.equal(lastWholeSentence('Version 3.5 is out'), '', 'a decimal point does not end a sentence');
  assert.equal(WINDOW_MAX_CHARS, 8000);
});

test('the words for each moment of a running turn', (t) => {
  const cases = [
    [[think('a', 'I will read the file. Then I', true)], ['Thinking', 'I will read the file.', 'active']],
    [[think('a', 'Looking at the', true)], ['Thinking', '', 'active']],
    [[think('a', 'Done.'), tool('c1', 'run_command', 'running', { command: 'npm test' })], ['Bash', 'Run npm test', 'active']],
    [[tool('c1', 'run_command', 'awaiting_approval', { command: 'npm test' })], ['Waiting for you', 'Bash · Run npm test', 'pending']],
    [['c1', 'c2', 'c3'].map((id) => tool(id, 'edit_file', 'awaiting_approval', { path: `${id}.js` })), ['Waiting for you', '3 steps', 'pending']],
    [[tool('q1', 'ask_user', 'pending_user_input')], ['Waiting for you', 'Answer the question above', 'pending']],
    [[tool('p1', 'exit_plan_mode', 'awaiting_approval')], ['Waiting for you', 'Review the plan above', 'pending']],
    [[plan('pending')], ['Waiting for you', 'Review the plan above', 'pending']],
    [[tool('c1', 'read_file', 'completed', { path: 'a.js' })], ['Thinking', '', 'active']],
    [[tool('c1', 'read_file', 'running', { path: 'a.js' }), tool('c2', 'run_command', 'awaiting_approval', { command: 'ls' })], ['Waiting for you', 'Bash · Run ls', 'pending']],
  ];
  for (const [rows, expected] of cases) {
    const { steady } = fresh(t);
    const words = wordsOf(render(steady, rows));
    assert.ok(words, `a line for ${JSON.stringify(expected)}`);
    assert.deepEqual([words.name, words.label, words.tone], expected);
    assert.equal(words.last, true, 'the steady line is the last row of the list');
    assert.equal(words.rowId, 'turn-1:now_line');
  }
});

test('no line while a note or the answer streams; a finished note keeps it', (t) => {
  const { steady } = fresh(t);
  assert.equal(wordsOf(render(steady, [think('a', 'Done.'), say('n', 'Let me look', { streaming: true })])), null, 'a note streams');
  assert.equal(wordsOf(render(steady, [think('a', 'Done.'), say('f', 'Here it is', { streaming: true, phase: 'final_answer' })])), null, 'the answer streams');
  assert.ok(wordsOf(render(steady, [think('a', 'Done.'), say('e', '', { streaming: true })])), 'an empty streaming row is not a note yet');
  assert.ok(wordsOf(render(steady, [think('a', 'Done.'), say('n', 'Let me look')])), 'a finished note: the line is back');
  // A chat opened mid-answer: the store lacks the segment still streaming, so its row is not marked
  // streaming, but the pending stream names its message. A settled stored message never counts.
  const unmarked = { ...say('f', 'Here it is', { phase: 'final_answer' }), primary_message_id: 'm-live' };
  assert.equal(wordsOf(render(steady, [think('a', 'Done.'), unmarked], { pendingStreamMessageIds: ['m-live'] })), null,
    'the pending stream\'s answer streams');
  assert.ok(wordsOf(render(steady, [think('a', 'Done.'), unmarked], {
    pendingStreamMessageIds: ['m-live'], messageById: new Map([['m-live', { id: 'm-live', status: 'complete' }]]),
  })), 'a settled stored message is not the live one');
  assert.equal(wordsOf(render(steady, [tool('c1', 'read_file', 'running')], { transcriptView: 'everything' })), null, 'Everything keeps today\'s rows');
  assert.equal(wordsOf(render(steady, [tool('c1', 'read_file', 'running')], { turnLive: false })), null, 'a settled turn has no line');
});

test('the line keeps its words 600 ms and writes a held change when the hold ends; Waiting for you paints at once', (t) => {
  const dom = new JSDOM('<!doctype html><body><div class="chat-timeline" data-transcript-view="thinking"><div id="c0"></div></div></body>');
  t.after(() => dom.window.close());
  const document = dom.window.document;
  const invalidated = [];
  const previousPatch = globalThis.rendererStreamDomPatchUtils;
  globalThis.rendererStreamDomPatchUtils = { invalidateRowStamp: (node) => invalidated.push(node) };
  t.after(() => { globalThis.rendererStreamDomPatchUtils = previousPatch; });
  const { rig, steady } = fresh(t, { documentRef: document });
  const container = document.getElementById('c0');
  const paint = (rows) => { container.innerHTML = render(steady, rows); steady.mount(); };
  const shown = () => document.querySelector('[data-steady-line] .turn-activity-name').textContent;

  paint([tool('c1', 'read_file', 'running', { path: 'a.js' })]);
  assert.equal(shown(), 'Read');
  rig.advance(200);
  paint([tool('c1', 'read_file', 'completed'), tool('c2', 'run_command', 'running', { command: 'npm test' })]);
  assert.equal(shown(), 'Read', 'held: the line changed 200 ms ago');
  rig.advance(STEADY_HOLD_MS - 201);
  assert.equal(shown(), 'Read');
  rig.advance(1);
  assert.equal(shown(), 'Bash', 'the held words are written when the hold ends');
  assert.equal(document.querySelector('[data-steady-line] .turn-activity-label').textContent, 'Run npm test');
  assert.ok(invalidated.includes(document.querySelector('.chat-row[data-row-kind="now_line"]')), 'the row\'s reconcile stamp is dropped');
  assert.equal(wordsOf(render(steady, [tool('c1', 'read_file', 'completed'), tool('c2', 'run_command', 'running', { command: 'npm test' })])).name,
    'Bash', 'the next render agrees with what was written');
  rig.advance(100);
  paint([tool('c1', 'read_file', 'completed'), tool('c2', 'run_command', 'awaiting_approval', { command: 'npm test' })]);
  assert.equal(shown(), 'Waiting for you', 'a wait for the owner does not wait');
});

function createPanes(t) {
  const dom = new JSDOM('<!doctype html><body>'
    + '<div class="chat-timeline" id="p0" data-transcript-view="thinking"><div class="chat-entry assistant pending"><div class="chat-message-content" id="c0"></div></div></div>'
    + '<div class="chat-timeline" id="p1" data-transcript-view="thinking"><div class="chat-entry assistant pending"><div class="chat-message-content" id="c1"></div></div></div>'
    + '</body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  const document = win.document;
  const rig = createRig();
  const steady = createSteadyLine({
    clock: rig.clock, now: rig.now, schedule() {}, documentRef: document, MutationObserverRef: win.MutationObserver,
  });
  t.after(() => steady.dispose());
  const pane = (index, sessionId) => {
    const timeline = document.getElementById(`p${index}`);
    const container = document.getElementById(`c${index}`);
    timeline.addEventListener('click', (event) => steady.handleToggle(event));
    timeline.addEventListener('keydown', (event) => steady.handleToggle(event));
    return {
      timeline,
      paint(rows, options = {}) { container.innerHTML = render(steady, rows, { sessionId, ...options }); steady.mount(); },
      line: () => timeline.querySelector('[data-steady-line="true"]'),
      window: () => timeline.querySelector('.now-window'),
      click() { timeline.querySelector('[data-steady-line="true"]').dispatchEvent(new win.MouseEvent('click', { bubbles: true })); },
      key(key) { timeline.querySelector('[data-steady-line="true"]').dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true })); },
      words: () => ({
        name: timeline.querySelector('[data-steady-line] .turn-activity-name').textContent,
        label: timeline.querySelector('[data-steady-line] .turn-activity-label').textContent,
      }),
    };
  };
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { dom, win, document, rig, steady, pane, flush };
}

test('the window opens by default under the line, keeps its text across a render and a step, toggles closed/open, and is gone when the turn ends', async (t) => {
  turn = 'turn-1';
  const { rig, pane, flush, steady } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', 'First idea. More', true)]);
  assert.equal(p0.window().hidden, false, 'open by default when a thought exists');
  assert.equal(p0.line().getAttribute('aria-expanded'), 'true');
  assert.equal(p0.line().getAttribute('title'), 'Hide the thinking');
  assert.equal(p0.line().nextElementSibling, p0.timeline.querySelector('.now-thought-shell'), 'the thinking shell sits under the live Thinking line');
  assert.equal(p0.window().closest('.now-thought-shell'), p0.line().nextElementSibling);
  assert.equal(p0.window().textContent, 'First idea. More');
  assert.ok([...p0.window().children].every((node) => node.matches('p.now-window-para')), 'renders in app paragraphs');
  assert.equal(p0.line().getAttribute('data-now-kind'), 'thinking', 'the stylesheet hides the line\'s sentence while the window shows it');

  rig.advance(700);
  p0.paint([think('a', 'First idea. More words.', true)]);
  assert.equal(p0.window().hidden, false, 'a render never closes the window');
  assert.equal(p0.window().textContent, 'First idea. More words.');

  rig.advance(700);
  p0.paint([think('a', 'First idea. More words.'), tool('c1', 'read_file', 'running', { path: 'a.js' })]);
  assert.equal(p0.window().hidden, false, 'it stays open while a step runs');
  assert.equal(p0.window().textContent, 'First idea. More words.', 'keeping the last thought');
  assert.ok(p0.window().hasAttribute('data-settled'));
  assert.equal(p0.timeline.querySelector('.now-thought-shell').nextElementSibling, p0.line(), 'settled thinking sits above the running tool row');
  assert.equal(p0.line().getAttribute('role'), 'status', 'tool row is a plain status line');
  assert.equal(p0.line().hasAttribute('tabindex'), false);
  p0.click();
  assert.equal(p0.window().hidden, false, 'clicking the tool row never toggles thinking');

  rig.advance(700);
  p0.paint([think('a', 'First idea. More words.'), tool('c1', 'read_file', 'completed'), think('b', 'Second thought.', true)]);
  assert.equal(p0.window().textContent, 'Second thought.', 'the next thought when it starts');
  assert.equal(p0.window().hasAttribute('data-settled'), false);

  p0.paint([think('a', 'x'), say('n', 'A note', { streaming: true })]);
  assert.equal(p0.line(), null, 'a note streams: no line');
  rig.advance(700);
  p0.paint([think('a', 'x'), say('n', 'A note'), think('c', 'Third.', true)]);
  assert.equal(p0.window().hidden, false, 'still open for the rest of the turn');

  p0.click();
  assert.equal(p0.window().hidden, true, 'a click closes it');
  assert.equal(p0.line().getAttribute('aria-expanded'), 'false');
  assert.equal(p0.line().getAttribute('title'), 'Show the thinking');
  p0.key('a');
  assert.equal(p0.window().hidden, true, 'only Enter and Space open it');
  p0.key('Enter');
  assert.equal(p0.window().hidden, false);

  const longText = `${'word '.repeat(2400)}end.`;
  rig.advance(700);
  p0.paint([think('a', 'x'), say('n', 'A note'), think('c', longText, true)]);
  assert.ok(p0.window().textContent.length <= WINDOW_MAX_CHARS, 'the window holds the last 8,000 characters');
  assert.ok(p0.window().textContent.endsWith('end.'));

  p0.click();
  assert.equal(p0.window().hidden, true, 'closed before the turn ends');
  p0.paint([think('a', 'x'), say('f', 'Done', { phase: 'final_answer' })], { turnLive: false });
  await flush();
  assert.equal(p0.line(), null, 'the turn ended');
  turn = 'turn-2';
  p0.paint([think('d', 'New turn.', true)]);
  assert.equal(p0.window().hidden, false, 'the next turn starts open again: a prior close is not remembered');
  assert.equal(steady.inspect().sessions, 1);
  turn = 'turn-1';
});

test('the window shows a thought as its paragraphs and drops a paragraph that only repeats the one before', (t) => {
  // 2026-12-05: a summarizing engine sent "Still writing the skyline roll…" twice; blank lines
  // between blocks took a whole line of a small window each (the split: reasoning-row-v2-utils thoughtParagraphs).
  turn = 'turn-1';
  const { pane } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', 'First.\n\nStill writing…\n\nStill writing…', true)]);
  assert.deepEqual([...p0.window().querySelectorAll('p.now-window-para')].map((node) => node.textContent), ['First.', 'Still writing…']);

  // The top fade follows the reader's own scrolling, not only a paint (a settled thought gets no more paints).
  const win = p0.window();
  const view = win.ownerDocument.defaultView;
  let top = 40;
  Object.defineProperty(win, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = value; } });
  win.dispatchEvent(new view.Event('scroll'));
  assert.equal(win.getAttribute('data-scrolled'), 'true', 'the start scrolled out: the top fades');
  top = 0;
  win.dispatchEvent(new view.Event('scroll'));
  assert.equal(win.hasAttribute('data-scrolled'), false, 'back at the start: no fade over its first line');
});

test('the window follows a thought the patch lane writes between renders, and shows the whole thought once it settles', async (t) => {
  // 2026-12-06 (sess_1796617370640_c2dedf375660): the window kept "The user", the thought's first
  // words at its one render, for the rest of the turn. Token writes add no row, and the observer
  // only read lines it learned from a row being added or removed.
  turn = 'turn-1';
  const { rig, pane, flush } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', 'The user', true)]);
  assert.equal(p0.window().textContent, 'The user');
  const drawn = p0.timeline.querySelector('.reasoning-row-panel-body p');
  drawn.textContent = 'The user wants three demos.';
  await flush();
  assert.equal(p0.window().textContent, 'The user wants three demos.', 'a token write reaches the window');
  rig.advance(STEADY_HOLD_MS);
  assert.equal(p0.words().label, 'The user wants three demos.', 'and the line, after its hold');

  drawn.textContent = 'The user wants three demos. First the';
  await flush();
  // The thought settles; the patch lane's last write was behind the stored entries.
  p0.paint([think('a', 'The user wants three demos. First the catalogue.'), tool('c1', 'todo_write', 'running')]);
  assert.equal(p0.window().textContent, 'The user wants three demos. First the catalogue.', 'a settled thought is shown whole');
});

test('a checklist being written says which item it is writing', (t) => {
  turn = 'turn-1';
  const { rig, pane, steady } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', 'Plan it.')]);
  const previous = globalThis.rendererSteadyLine;
  globalThis.rendererSteadyLine = steady;
  const activity = createStreamActivityRow({
    getChatTimeline: () => p0.timeline, isStreamLive: () => true, isSessionVisible: () => true,
    getToolDisplayName: (name) => name, now: rig.now, setIntervalFn: () => 1, clearIntervalFn: () => {},
  });
  t.after(() => { activity.dispose(); globalThis.rendererSteadyLine = previous; });
  const args = '{"todos":[{"content":"Study Ref 1","status":"in_progress"},{"content":"Study Ref 2","status":"pending"},{"content":"Study Ref 3 (Wallet):';
  activity.noteStreamEvent({ type: 'tool_input_delta', streamId: 'st1', sessionId: 's1', toolCallId: 'c1', toolName: 'todo_write', argumentsDelta: args });
  rig.advance(STEADY_HOLD_MS);
  assert.deepEqual(p0.words(), { name: 'Updating checklist', label: 'item 3 · Study Ref 3 (Wallet):' },
    'the item being written is numbered, so it never reads as the one in progress');
});

test('a second pane draws its own line and window, and typed words reach the pane that shows the session', async (t) => {
  turn = 'turn-1';
  const { rig, pane, document, steady } = createPanes(t);
  const p0 = pane(0, 's1');
  const p1 = pane(1, 's2');
  p0.paint([tool('c1', 'read_file', 'running', { path: 'a.js' })]);
  turn = 'turn-9';
  p1.paint([think('z', 'Pane two thinks.', true)]);
  turn = 'turn-1';
  assert.deepEqual(p0.words(), { name: 'Read', label: 'Read a.js' });
  assert.deepEqual(p1.words(), { name: 'Thinking', label: 'Pane two thinks.' });
  assert.equal(p1.window().hidden, false);
  assert.equal(p0.window().hidden, true, 'each pane keeps its own window');
  p1.click();
  assert.equal(p1.window().hidden, true, 'pane two toggles on its own');
  p1.click();
  assert.equal(p1.window().hidden, false);

  const previous = globalThis.rendererSteadyLine;
  globalThis.rendererSteadyLine = steady;
  const activity = createStreamActivityRow({
    getChatTimeline: () => p0.timeline, // pane 0 is the only one the activity row knew
    isStreamLive: () => true,
    isSessionVisible: () => false,
    getToolDisplayName: (name) => require('../renderer/chat/tool-call-utils').getToolDisplayName(name), // the app's global
    now: rig.now,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  t.after(() => { activity.dispose(); globalThis.rendererSteadyLine = previous; });
  const note = (type, extra = {}) => activity.noteStreamEvent({ type, streamId: 'st2', sessionId: 's2', ...extra });
  note('delta', { reasoning: 'x' });
  note('tool_input_delta', { toolCallId: 'c9', toolName: 'write_file', argumentsDelta: '{"path":"notes.md"' });
  rig.advance(STEADY_HOLD_MS);
  assert.deepEqual(p1.words(), { name: 'Write', label: 'notes.md' }, 'a tool call being written is words on the line');
  assert.equal(document.querySelectorAll('.turn-activity-row:not(.now-line)').length, 0, 'no separate activity row is mounted');
  assert.deepEqual(p0.words(), { name: 'Read', label: 'Read a.js' }, 'the other pane is untouched');

  note('delta', { content: 'x' });
  rig.advance(STEADY_HOLD_MS);
  assert.deepEqual(p1.words(), { name: 'Thinking', label: 'Pane two thinks.' }, 'the typed words leave');

  note('context_compacting', { compactionPhase: 'preflight', tokensBefore: 1200, messageCount: 3 });
  rig.advance(STEADY_HOLD_MS);
  assert.equal(p1.words().name, 'Compacting context');
  assert.equal(p1.words().label, 'summarizing 3 older messages · 1,200 tokens');
  note('complete');
  rig.advance(STEADY_HOLD_MS);
  assert.equal(p1.words().name, 'Thinking', 'a finished stream takes its words with it');
});

test('a wait keeps its own row and controls: the line yields its place, then takes it back', (t) => {
  turn = 'turn-1';
  const { rig, pane, steady } = createPanes(t);
  const p0 = pane(0, 's1');
  const rows = [tool('c1', 'read_file', 'running', { path: 'a.js' })];
  p0.paint(rows);
  const row = () => p0.line().closest('.chat-row');
  assert.equal(row().hasAttribute('data-now-yields'), false);

  // The wait's sentence has buttons (Open that chat, Restart engine): it is never flattened onto the line.
  const words = describeTypedWords({ typed: { kind: 'waiting', waitState: 'stuck', startedAt: 5 } });
  assert.deepEqual(words, { kind: 'waiting', name: '', label: '', yields: true, anchorMs: 5 });
  steady.setTyped('s1', 'st1', words);
  rig.advance(STEADY_HOLD_MS);
  assert.equal(row().getAttribute('data-now-yields'), 'true');
  rig.advance(STEADY_HOLD_MS);
  p0.paint(rows);
  assert.equal(row().getAttribute('data-now-yields'), 'true', 'a render draws the line yielded');

  steady.setTyped('s1', 'st1', null);
  rig.advance(STEADY_HOLD_MS);
  assert.equal(row().hasAttribute('data-now-yields'), false, 'the wait ended: the line is back');
  assert.deepEqual(p0.words(), { name: 'Read', label: 'Read a.js' });
});

test('a thinking sentence stays up at reading pace before the next thinking sentence; steps and waits do not wait for it', (t) => {
  turn = 'turn-1';
  const first = 'I will read the file.';
  const both = `${first} Then I check the tests.`;
  const hold = readingHoldMs(first);
  assert.ok(hold > 700, 'a reading hold outlasts the short one');

  const { rig, pane } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', first, true)]);
  assert.equal(p0.words().label, first);
  rig.advance(700);
  p0.paint([think('a', both, true)]);
  assert.equal(p0.words().label, first, 'still up: 700 ms is past the short hold, not the reading hold');
  rig.advance(hold - 700 - 1);
  assert.equal(p0.words().label, first);
  rig.advance(1);
  assert.equal(p0.words().label, 'Then I check the tests.', 'the newest sentence once the reading hold has passed');

  // A step arriving after a held sentence prints on the short hold, though a sentence is waiting.
  const stepRig = createPanes(t);
  const s0 = stepRig.pane(0, 's1');
  s0.paint([think('a', first, true)]);
  stepRig.rig.advance(100);
  s0.paint([think('a', both, true)]);
  stepRig.rig.advance(100);
  s0.paint([think('a', both), tool('c1', 'run_command', 'running', { command: 'npm test' })]);
  stepRig.rig.advance(STEADY_HOLD_MS - 201);
  assert.equal(s0.words().name, 'Thinking', 'held for 600 ms from the sentence');
  stepRig.rig.advance(1);
  assert.equal(s0.words().name, 'Bash', 'the step prints within 600 ms of the sentence');

  // Typed words take the short hold too.
  const typedRig = createPanes(t);
  const y0 = typedRig.pane(0, 's1');
  y0.paint([think('a', first, true)]);
  typedRig.rig.advance(100);
  y0.paint([think('a', both, true)]);
  typedRig.steady.setTyped('s1', 'st1', { kind: 'tool', name: 'Write', label: 'notes.md' });
  typedRig.rig.advance(STEADY_HOLD_MS - 100);
  assert.deepEqual(y0.words(), { name: 'Write', label: 'notes.md' });

  // A wait for the owner does not wait at all.
  const waitRig = createPanes(t);
  const w0 = waitRig.pane(0, 's1');
  w0.paint([think('a', first, true)]);
  waitRig.rig.advance(100);
  w0.paint([think('a', first), tool('c1', 'run_command', 'awaiting_approval', { command: 'ls' })]);
  assert.equal(w0.words().name, 'Waiting for you');
});

test('the window grows its paragraphs in place; a window the follow code holds is chased, never snapped', async (t) => {
  turn = 'turn-1';
  const { pane, flush } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', 'First.\n\nThe user', true)]);
  const win = p0.window();
  const scrolls = [];
  let top = 400;
  Object.defineProperty(win, 'scrollHeight', { configurable: true, get: () => 500 });
  Object.defineProperty(win, 'clientHeight', { configurable: true, get: () => 100 });
  Object.defineProperty(win, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = value; scrolls.push(value); } });
  const [firstPara, lastPara] = [...win.querySelectorAll('p.now-window-para')];
  const drawn = p0.timeline.querySelector('.reasoning-row-panel-body p');

  drawn.textContent = 'First.\n\nThe user wants';
  await flush();
  assert.deepEqual([...win.querySelectorAll('p.now-window-para')], [firstPara, lastPara], 'the paragraphs keep their nodes');
  assert.equal(lastPara.textContent, 'The user wants');
  assert.ok(scrolls.length > 0 && scrolls.every((value) => value === 500), 'no data-live-box: a window at its end snaps to it');

  const chased = [];
  const previous = globalThis.rendererReasoningLiveBoxFollow;
  globalThis.rendererReasoningLiveBoxFollow = { requestChase: (node) => chased.push(node) };
  t.after(() => { globalThis.rendererReasoningLiveBoxFollow = previous; });
  win.setAttribute('data-live-box', '');
  scrolls.length = 0;
  top = 400;
  drawn.textContent = 'First.\n\nThe user wants three demos.';
  await flush();
  assert.equal(lastPara.textContent, 'The user wants three demos.');
  assert.deepEqual(scrolls, [], 'a held window is never written to');
  assert.deepEqual(chased, [win], 'the damped follow is asked to chase it');
});

test('a long live thought (>8,000 chars) does not trim the front or snap scrollTop while hovered', async (t) => {
  turn = 'turn-1';
  const { pane, flush } = createPanes(t);
  const p0 = pane(0, 's1');
  const paras = Array.from({ length: 24 }, (_, i) => `Para-${String(i).padStart(2, '0')} ${'word '.repeat(90)}end${i}.`);
  const baseText = paras.slice(0, 20).join('\n\n'); // > 9,000 chars
  p0.paint([think('a', baseText, true)]);
  const win = p0.window();
  const initialParas = [...win.querySelectorAll('p.now-window-para')];
  const firstNode = initialParas[0];
  const firstText = firstNode.textContent;
  assert.ok(win.textContent.length <= WINDOW_MAX_CHARS);

  let paused = true;
  const previous = globalThis.rendererReasoningLiveBoxFollow;
  globalThis.rendererReasoningLiveBoxFollow = {
    requestChase: () => {},
    isBodyPaused: (node) => node === win && paused,
  };
  t.after(() => { globalThis.rendererReasoningLiveBoxFollow = previous; });

  const scrolls = [];
  let top = 400;
  Object.defineProperty(win, 'scrollHeight', { configurable: true, get: () => 500 });
  Object.defineProperty(win, 'clientHeight', { configurable: true, get: () => 100 });
  Object.defineProperty(win, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = value; scrolls.push(value); } });

  // Stream more paragraphs while hovered (even without data-live-box): front must not shift, scrollTop must not snap.
  const drawn = p0.timeline.querySelector('.reasoning-row-panel-body p');
  drawn.textContent = paras.slice(0, 23).join('\n\n');
  await flush();
  assert.equal(win.querySelector('p.now-window-para'), firstNode, 'first paragraph node kept');
  assert.equal(firstNode.textContent, firstText, 'front text never trimmed while hovered');
  assert.deepEqual(scrolls, [], 'paused window never snaps scrollTop even without data-live-box');

  // Unhover at bottom: next update catches up to the trailing <= 8,000 chars.
  paused = false;
  win.setAttribute('data-live-box', 'true');
  drawn.textContent = paras.join('\n\n');
  await flush();
  assert.ok(win.textContent.length <= WINDOW_MAX_CHARS, 'resumes 8,000-char tail once unhovered at bottom');
  assert.ok(win.textContent.endsWith('end23.'));
});

test('the thinking shell carries its pause note for the stylesheet', (t) => {
  turn = 'turn-1';
  const { steady } = fresh(t);
  const shell = JSDOM.fragment(render(steady, [think('a', 'Idea.', true)])).querySelector('.now-thought-shell');
  assert.equal(shell.getAttribute('data-paused-note'), 'Paused while you read');
});

test('the live thinking window skips Copy buttons and toolbars rendered inside code blocks and tables', async (t) => {
  turn = 'turn-1';
  const { pane, flush } = createPanes(t);
  const p0 = pane(0, 's1');
  p0.paint([think('a', 'Checking the helper.', true)]);
  const body = p0.timeline.querySelector('.reasoning-row-panel-body');
  body.innerHTML = ''
    + '<div class="reasoning-stream-unit" data-su-fp="u1"><p>Inspecting the code.</p></div>'
    + '<div class="reasoning-stream-unit" data-su-fp="u2">'
    + '<div class="thinking-code-host"><pre class="thinking-code"><code>const answer = 42;</code></pre>'
    + '<button class="inv-codeblock-copy thinking-code-copy" type="button">Copy</button></div></div>'
    + '<div class="reasoning-stream-unit" data-su-fp="u3">'
    + '<div class="markdown-table-wrapper"><div class="markdown-table-header inv-codeblock-toolbar">'
    + '<button class="inv-table-copy" type="button">Copy</button></div>'
    + '<table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody></table></div></div>';
  await flush();
  const paragraphs = [...p0.window().querySelectorAll('p.now-window-para')].map((node) => node.textContent);
  assert.deepEqual(paragraphs, ['Inspecting the code.', 'const answer = 42;', 'KeyValuea1']);
  assert.ok(!paragraphs.some((line) => line.includes('Copy')));
  assert.ok(!p0.words().label.includes('Copy'));
});

test('dispose releases the observers and the clock subscription', async (t) => {
  turn = 'turn-1';
  const { pane, steady } = createPanes(t);
  pane(0, 's1').paint([tool('c1', 'read_file', 'running')]);
  assert.equal(steady.inspect().observers, 1);
  assert.equal(steady.inspect().subscribed, true);
  steady.dispose();
  assert.deepEqual(steady.inspect(), { sessions: 0, observers: 0, subscribed: false });
});
