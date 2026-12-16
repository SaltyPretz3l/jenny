// new-test-file: new module renderer-steady-line-motion.js
'use strict';

// The steady line's small motions (docs/plans/THINKING_ROW_PACE_SPEC_2026-12-08.md, C2 and C5):
// one thinking sentence dissolves into the next, and the open window grows its paragraphs in place.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { crossfadeText, formatThoughtInlineHtml, patchParagraphs, readDrawnThought, sliceWindowText, syncThoughtAttrs } = require('../renderer/chat/renderer-steady-line-motion');
const { createSteadyLine } = require('../renderer/chat/renderer-steady-line');
const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const { createTurnWordsClock, STEADY_HOLD_MS } = require('../renderer/chat/renderer-turn-words-clock');

function makeDocument(t) {
  const dom = new JSDOM('<!doctype html><body><span id="label">old</span><div id="win"></div></body>');
  t.after(() => dom.window.close());
  return dom.window.document;
}

// A hand-cranked Web Animations stand-in: the test finishes each animation when it says so.
function stubAnimate(node) {
  const anims = [];
  node.animate = (keyframes, options) => {
    const anim = { keyframes, options, onfinish: null, cancelled: false, cancel() { this.cancelled = true; } };
    anims.push(anim);
    return anim;
  };
  return anims;
}

test('crossfadeText writes at once without the Web Animations API, and does nothing for the same text', (t) => {
  const label = makeDocument(t).getElementById('label');
  const written = [];
  crossfadeText(label, 'new', { onWritten: () => written.push(label.textContent) });
  assert.equal(label.textContent, 'new');
  crossfadeText(label, 'new', { onWritten: () => written.push('again') });
  assert.deepEqual(written, ['new'], 'onWritten fires once per actual write');
});

test('crossfadeText fades the old words out, writes the new ones, then fades them in', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'new', { onWritten: () => written.push(label.textContent) });
  assert.equal(label.textContent, 'old', 'the old words stay while they fade out');
  assert.equal(anims.length, 1);
  assert.equal(anims[0].options.duration, 120);
  assert.equal(anims[0].options.easing, 'ease-in');
  assert.equal(anims[0].options.fill, 'forwards');
  assert.deepEqual(anims[0].keyframes.map((frame) => frame.opacity), [1, 0]);
  assert.equal(anims[0].keyframes[1].transform, 'translateY(-3px)');

  anims[0].onfinish();
  assert.equal(label.textContent, 'new');
  assert.deepEqual(written, ['new']);
  assert.equal(anims[0].cancelled, true, 'the fade-out\'s fill does not linger');
  assert.equal(anims.length, 2);
  assert.equal(anims[1].options.duration, 200);
  assert.equal(anims[1].options.easing, 'ease-out');
  assert.deepEqual(anims[1].keyframes.map((frame) => frame.opacity), [0, 1]);
  assert.equal(anims[1].keyframes[0].transform, 'translateY(3px)');
});

test('a second crossfadeText mid-fade cancels the first and ends on the newest text', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'first', { onWritten: () => written.push('first') });
  crossfadeText(label, 'second', { onWritten: () => written.push('second') });
  assert.equal(anims[0].cancelled, true, 'the first fade is cancelled');
  assert.equal(anims.length, 2);
  anims[0].onfinish?.();
  assert.equal(label.textContent, 'old', 'a cancelled fade never writes');
  anims[1].onfinish();
  assert.equal(label.textContent, 'second');
  assert.deepEqual(written, ['second']);

  // The same words asked for again while they fade does not restart the fade.
  const other = makeDocument(t).getElementById('label');
  const otherAnims = stubAnimate(other);
  crossfadeText(other, 'x');
  crossfadeText(other, 'x');
  assert.equal(otherAnims.length, 1);

  // Asking for the words already on the node, mid-fade to others, puts the node back at them.
  const back = makeDocument(t).getElementById('label');
  const backAnims = stubAnimate(back);
  crossfadeText(back, 'elsewhere');
  crossfadeText(back, 'old');
  assert.equal(backAnims[0].cancelled, true);
  assert.equal(back.textContent, 'old');
  assert.equal(backAnims.length, 1, 'nothing left to fade');
});

test('a full render that rewrites the label mid-fade keeps its words; the old sentence is not written over them', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'next sentence', { onWritten: () => written.push(label.textContent) });
  label.textContent = 'Waiting for you'; // the morph of a full render, which never asks crossfadeText
  anims[0].onfinish();
  assert.equal(label.textContent, 'Waiting for you');
  assert.equal(anims[0].cancelled, true, 'no fade-out fill is left holding the label at opacity 0');
  assert.equal(anims.length, 1, 'no fade-in starts');
  assert.deepEqual(written, []);
  // The next real change fades as usual.
  crossfadeText(label, 'later', {});
  assert.equal(anims.length, 2);
});

test('reduced motion is read only when a fade would start, and may be given as a function', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  let reads = 0;
  const reduce = () => { reads += 1; return true; };
  crossfadeText(label, 'old', { reduceMotion: reduce });
  assert.equal(reads, 0, 'the same words need no fade and no media query');
  crossfadeText(label, 'new', { reduceMotion: reduce });
  assert.equal(reads, 1);
  assert.equal(label.textContent, 'new');
  assert.equal(anims.length, 0);
});

test('crossfadeText with reduced motion writes at once, even over a fade in flight', (t) => {
  const label = makeDocument(t).getElementById('label');
  const anims = stubAnimate(label);
  const written = [];
  crossfadeText(label, 'fading');
  crossfadeText(label, 'plain', { reduceMotion: true, onWritten: () => written.push(label.textContent) });
  assert.equal(label.textContent, 'plain');
  assert.equal(anims.length, 1, 'no animation is started');
  assert.equal(anims[0].cancelled, true);
  assert.deepEqual(written, ['plain']);
});

test('patchParagraphs keeps every paragraph a thought only grew, appending just the tail', (t) => {
  const document = makeDocument(t);
  const win = document.getElementById('win');
  patchParagraphs(win, ['First.', 'Second so'], 'para');
  const [first, second] = [...win.children];
  assert.deepEqual([...win.children].map((node) => node.className), ['para', 'para']);

  patchParagraphs(win, ['First.', 'Second so far.'], 'para');
  assert.equal(win.children[0], first);
  assert.equal(win.children[1], second, 'the last paragraph keeps its node');
  assert.equal(second.textContent, 'Second so far.');
  assert.equal(second.childNodes.length, 2, 'the tail went in as its own text node');
  assert.equal(second.lastChild.textContent, ' far.');

  patchParagraphs(win, ['First.', 'Second so far.', 'Third'], 'para');
  assert.equal(win.children.length, 3, 'a new paragraph appends one');
  assert.equal(win.children[0], first);
  assert.equal(win.children[1], second);
  assert.equal(win.children[2].className, 'para');
  assert.equal(win.children[2].textContent, 'Third');
});

test('patchParagraphs rewrites only the paragraph that changed, and drops extras', (t) => {
  const win = makeDocument(t).getElementById('win');
  patchParagraphs(win, ['One.', 'Two.', 'Three.'], 'para');
  const [one, two, three] = [...win.children];
  // The front was trimmed: every paragraph moved up one place.
  patchParagraphs(win, ['Two.', 'Three.'], 'para');
  assert.equal(win.children.length, 2, 'fewer paragraphs removes the extras');
  assert.equal(win.children[0], one);
  assert.equal(win.children[0].textContent, 'Two.');
  assert.equal(win.children[1], two);
  assert.equal(three.isConnected, false);
  patchParagraphs(win, ['Two.', 'Three.'], 'para');
  assert.deepEqual([...win.children], [one, two], 'the same paragraphs touch nothing');
  patchParagraphs(win, [], 'para');
  assert.equal(win.children.length, 0);
});

test('sliceWindowText freezes the front floor while paused or catching up, and trims on paragraph breaks when caught up', () => {
  const paras = Array.from({ length: 12 }, (_, i) => `P${i} ${'x'.repeat(90)}`);
  const thought = { live: true, text: paras.slice(0, 10).join('\n\n') };
  // Initial unpaused render at bottom trims to <= 400 chars on a paragraph boundary.
  const initial = sliceWindowText(thought, 400, { paused: false, atBottom: true });
  assert.ok(initial.length <= 400);
  assert.ok(/^P\d+ /.test(initial), 'starts on a whole paragraph boundary');
  const frozenStart = initial.slice(0, 20);

  // While paused, growing far past the 400-char limit keeps the exact same front floor.
  thought.text = paras.join('\n\n');
  const whilePaused = sliceWindowText(thought, 400, { paused: true, atBottom: true });
  assert.ok(whilePaused.startsWith(frozenStart), 'front floor stays frozen while paused');
  assert.ok(whilePaused.endsWith(paras[11]), 'new tail appends without shifting the front');

  // Even past 4x limit while paused, the front stays frozen and the tail is bounded.
  thought.text += `\n\n${'z'.repeat(2500)}`;
  const capped = sliceWindowText(thought, 400, { paused: true, atBottom: true });
  assert.ok(capped.startsWith(frozenStart), 'front still frozen at detached cap');
  assert.equal(capped.length, 1600, 'bounded to 4x limit while paused');

  // After unpausing, while still gliding down (atBottom: false) within 4x, floor stays frozen.
  thought.text = paras.join('\n\n');
  const gliding = sliceWindowText(thought, 400, { paused: false, atBottom: false });
  assert.ok(gliding.startsWith(frozenStart), 'floor stays frozen while gliding to catch up');

  // Once caught up at the bottom, trims back to <= 400 on a paragraph break.
  const caughtUp = sliceWindowText(thought, 400, { paused: false, atBottom: true });
  assert.ok(caughtUp.length <= 400);
  assert.ok(caughtUp.endsWith(paras[11]));
  assert.ok(/^P\d+ /.test(caughtUp));
});

test('the chat workbench loads the motion module before the steady line that uses it', () => {
  const names = require('../renderer/shell/renderer-ide-script-manifest').chatWorkbench.map(([src]) => src);
  const motion = names.indexOf('renderer/chat/renderer-steady-line-motion.js');
  assert.ok(motion >= 0, 'the module is in the list');
  assert.ok(motion < names.indexOf('renderer/chat/renderer-steady-line.js'));
});

test('syncThoughtAttrs is idempotent and separates thinking toggles from pure tool status rows', (t) => {
  const dom = new JSDOM('<!doctype html><body><div class="chat-row" data-row-kind="now_line">'
    + '<div id="line" class="turn-activity-row now-line" data-now-kind="step"></div>'
    + '<div id="shell" class="now-thought-shell"><div id="header" class="now-thought-header"><span class="now-thought-header-preview"></span></div>'
    + '<div id="win" class="now-window"></div></div></div></body>');
  t.after(() => dom.window.close());
  const row = dom.window.document.querySelector('.chat-row');
  const line = dom.window.document.getElementById('line');
  const shell = dom.window.document.getElementById('shell');
  const header = dom.window.document.getElementById('header');
  const win = dom.window.document.getElementById('win');
  const titleOf = (open) => (open ? 'Hide the thinking' : 'Show the thinking');

  // No thought: tool line is a plain status row (no tabindex / aria-expanded / title), shell hidden.
  syncThoughtAttrs(line, win, null, false, titleOf, { row, kind: 'step' });
  assert.equal(line.hasAttribute('data-has-thought'), false);
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.hasAttribute('tabindex'), false);
  assert.equal(line.hasAttribute('aria-expanded'), false);
  assert.equal(line.hasAttribute('title'), false);
  assert.equal(shell.hidden, true);
  assert.equal(win.getAttribute('data-empty'), 'true');
  assert.equal(win.hidden, true);

  // Empty live thought while thinking: line acts as button, then empty settle drops button semantics.
  syncThoughtAttrs(line, win, { live: true, text: '', entriesText: '' }, true, titleOf, { row, kind: 'thinking' });
  assert.equal(line.getAttribute('role'), 'button');
  assert.equal(line.getAttribute('tabindex'), '0');
  assert.equal(line.getAttribute('aria-expanded'), 'true');
  assert.equal(line.getAttribute('title'), 'Hide the thinking');
  assert.equal(shell.hidden, false);
  assert.equal(header.hidden, true);
  assert.equal(win.hidden, false);

  syncThoughtAttrs(line, win, { live: false, text: '', entriesText: '' }, true, titleOf, { row, kind: 'thinking' });
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.hasAttribute('tabindex'), false);
  assert.equal(line.hasAttribute('aria-expanded'), false);
  assert.equal(line.hasAttribute('title'), false);
  assert.equal(shell.hidden, true);
  assert.equal(win.getAttribute('data-empty'), 'true');
  assert.equal(win.hidden, true);

  // Settled non-empty thought during a tool step: shell moves ABOVE line, header owns toggle, line stays role="status".
  syncThoughtAttrs(line, win, { live: false, text: '', entriesText: 'Done.' }, true, titleOf, { row, kind: 'step', previewText: 'Done.' });
  assert.equal(shell.nextElementSibling, line, 'settled thinking shell sits above the tool row');
  assert.equal(line.getAttribute('role'), 'status');
  assert.equal(line.hasAttribute('tabindex'), false);
  assert.equal(line.hasAttribute('aria-expanded'), false);
  assert.equal(header.hidden, false);
  assert.equal(header.getAttribute('aria-expanded'), 'true');
  assert.equal(header.getAttribute('title'), 'Hide the thinking');
  assert.equal(header.querySelector('.now-thought-header-preview').textContent, 'Done.');
  assert.equal(win.hasAttribute('data-empty'), false);
  assert.equal(win.hidden, false);

  let writes = 0;
  const origSet = line.setAttribute.bind(line);
  const origRem = line.removeAttribute.bind(line);
  line.setAttribute = (...args) => { writes += 1; return origSet(...args); };
  line.removeAttribute = (...args) => { writes += 1; return origRem(...args); };
  syncThoughtAttrs(line, win, { live: false, text: '', entriesText: 'Done.' }, true, titleOf, { row, kind: 'step', previewText: 'Done.' });
  assert.equal(writes, 0, 'unchanged thought state performs zero DOM attribute writes');
});

test('settled thinking sits above tool rows with its own toggle, preserves scroll fade, and formats inline code/bold safely', (t) => {
  const dom = new JSDOM('<!doctype html><body><div class="chat-timeline" data-transcript-view="thinking"><div id="c0"></div></div></body>');
  t.after(() => dom.window.close());
  const { document } = dom.window;
  let nowMs = 100000;
  let nextId = 1;
  const timers = new Map();
  const clock = createTurnWordsClock({
    now: () => nowMs,
    setTimeoutFn: (fn, ms) => { const id = nextId; nextId += 1; timers.set(id, { fn, at: nowMs + ms }); return id; },
    clearTimeoutFn: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    const target = nowMs + ms;
    for (;;) {
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      nowMs = next[1].at;
      next[1].fn();
    }
    nowMs = target;
  };
  const steady = createSteadyLine({ clock, now: () => nowMs, schedule() {}, documentRef: document, MutationObserverRef: dom.window.MutationObserver });
  t.after(() => steady.dispose());
  const list = createTurnRowListUtils({
    buildRowId: (row) => `${row.turn_id}:${row.kind}:${row.tool_call_id || row.row_id}`,
    isStreamingRow: (row) => row.streaming === true,
    buildRowBodyMarkup(row) {
      if (row.kind === 'reasoning') {
        const live = row.streaming === true;
        const text = (row.payload.entries || []).map((e) => e.text).join('\n\n')
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `<div class="reasoning-row-stack"><div class="reasoning-row-block"${live ? ' data-reasoning-live-tail="true"' : ''}><div class="reasoning-row-panel" hidden><div class="reasoning-row-panel-body"><p>${text}</p></div></div></div></div>`;
      }
      return `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${row.payload.state}" data-is-error="false">${row.payload.tool_name}</div>`;
    },
  });
  const timeline = document.querySelector('.chat-timeline');
  const container = document.getElementById('c0');
  timeline.addEventListener('click', (event) => steady.handleToggle(event));
  timeline.addEventListener('keydown', (event) => steady.handleToggle(event));
  const paint = (rows) => {
    const prev = globalThis.rendererSteadyLine;
    globalThis.rendererSteadyLine = steady;
    try {
      container.innerHTML = list.buildTurnRowListMarkup(rows, [], { transcriptView: 'thinking', sessionId: 's1', turnId: 'turn-1', projectionContext: {}, turnLive: true });
      steady.mount();
    } finally {
      globalThis.rendererSteadyLine = prev;
    }
  };
  const line = () => timeline.querySelector('[data-steady-line="true"]');
  const shell = () => timeline.querySelector('.now-thought-shell');
  const header = () => timeline.querySelector('.now-thought-header');
  const win = () => timeline.querySelector('.now-window');
  const click = (node) => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  const key = (node, k) => node.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true }));
  const think = (id, text, streaming = false) => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'reasoning', streaming, payload: { thinking_id: id, entries: [{ text }] } });
  const tool = (id, name, state, input = {}) => ({ row_id: `row:${id}`, turn_id: 'turn-1', kind: 'tool_call', tool_call_id: id, payload: { tool_call_id: id, tool_name: name, state, input } });

  // Pure tool step before any thought: plain status row, no button semantics, click ignored.
  paint([tool('c1', 'grep_search', 'running', { pattern: '_pending_result' })]);
  assert.equal(line().getAttribute('role'), 'status');
  assert.equal(line().hasAttribute('tabindex'), false);
  assert.equal(line().hasAttribute('aria-expanded'), false);
  assert.equal(line().hasAttribute('title'), false);
  assert.equal(shell().hidden, true);
  click(line());
  assert.equal(win().hidden, true);

  // Live thought arriving inside the 600ms hold transitions cleanly once the hold ends: Thinking line becomes the toggle and shell moves below it.
  paint([think('a', '**Found it:** check `siteKey` & <script>x</script>.', true)]);
  assert.equal(line().getAttribute('role'), 'status', 'still holding Grep until STEADY_HOLD_MS');
  assert.equal(shell().nextElementSibling, line(), 'shell stays above Grep while held');
  advance(STEADY_HOLD_MS);
  assert.equal(line().getAttribute('data-now-kind'), 'thinking');
  assert.equal(line().getAttribute('role'), 'button');
  assert.equal(line().getAttribute('aria-expanded'), 'true');
  assert.equal(line().nextElementSibling, shell());
  assert.equal(win().querySelector('strong').textContent, 'Found it:');
  assert.equal(win().querySelector('code').textContent, 'siteKey');
  assert.equal(win().querySelector('script'), null, 'raw HTML tags are always escaped');
  assert.ok(win().textContent.includes('<script>x</script>'));

  // Simulate scrolled window before tool step starts (F3): rowMarkup emits data-scrolled="true"
  // so morphs keep it, and syncRow restores data-scrolled even on an already-seen morphed window.
  const liveWin = win();
  Object.defineProperty(liveWin, 'scrollTop', { configurable: true, get: () => 48, set() {} });
  liveWin.removeAttribute('data-scrolled');
  steady.mount();
  assert.equal(liveWin.getAttribute('data-scrolled'), 'true', 'syncRow restores data-scrolled on an already-seen scrolled window');
  advance(STEADY_HOLD_MS);
  const prevSteady = globalThis.rendererSteadyLine;
  globalThis.rendererSteadyLine = steady;
  let settledMarkup;
  try {
    settledMarkup = list.buildTurnRowListMarkup([think('a', '**Found it:** check `siteKey` & <script>x</script>.'), tool('c1', 'run_command', 'running', { command: 'npm test' })], [], { transcriptView: 'thinking', sessionId: 's1', turnId: 'turn-1', projectionContext: {}, turnLive: true });
  } finally {
    globalThis.rendererSteadyLine = prevSteady;
  }
  assert.match(settledMarkup, /class="now-window"[^>]*data-scrolled="true"/, 'rowMarkup preserves data-scrolled for morph reconciliation');
  container.innerHTML = settledMarkup;
  steady.mount();
  assert.equal(shell().nextElementSibling, line(), 'settled thinking shell sits above the Bash tool row');
  assert.equal(line().getAttribute('role'), 'status', 'Bash tool row is a plain status line');
  assert.equal(line().hasAttribute('tabindex'), false);
  assert.equal(line().querySelector('.now-line-thought-cue'), null);
  assert.equal(win().querySelector('code').textContent, 'siteKey', 'settled thought renders inline code instead of raw backticks');
  assert.equal(header().hidden, false);
  assert.equal(header().getAttribute('aria-expanded'), 'true');

  // Clicking the Bash line does nothing; clicking or pressing Enter on Last thought toggles the window.
  click(line());
  assert.equal(win().hidden, false);
  click(header());
  assert.equal(win().hidden, true);
  assert.equal(header().getAttribute('aria-expanded'), 'false');
  key(header(), 'Enter');
  assert.equal(win().hidden, false);
  assert.equal(header().getAttribute('aria-expanded'), 'true');

  // Typed tool_input (e.g. Edit composing) keeps settled thinking above and lets Follow Jenny mount right after line.
  steady.setTyped('s1', 'st1', { kind: 'tool_input', name: 'Edit', label: 'consent-gate.js', anchorMs: nowMs });
  advance(STEADY_HOLD_MS);
  assert.equal(line().getAttribute('data-now-kind'), 'tool_input');
  assert.equal(line().getAttribute('role'), 'status');
  assert.equal(shell().nextElementSibling, line());
  assert.equal(container.querySelector('[data-row-id="turn-1:reasoning:row:a"]').getAttribute('data-steady-held'), 'true',
    'the settled reasoning row held in Last thought is suppressed so it never shows twice');
  // Once a new thought starts streaming, the earlier settled thought loses data-steady-held and stays visible in place.
  steady.setTyped('s1', 'st1', null);
  advance(STEADY_HOLD_MS);
  const nextPrev = globalThis.rendererSteadyLine;
  globalThis.rendererSteadyLine = steady;
  try {
    container.innerHTML = list.buildTurnRowListMarkup([
      think('a', '**Found it:** check `siteKey`.'),
      tool('c1', 'run_command', 'completed', { command: 'npm test' }),
      think('b', 'Checking the next file.', true),
    ], [], { transcriptView: 'thinking', sessionId: 's1', turnId: 'turn-1', projectionContext: {}, turnLive: true });
  } finally {
    globalThis.rendererSteadyLine = nextPrev;
  }
  steady.mount();
  assert.equal(container.querySelector('[data-row-id="turn-1:reasoning:row:a"]').hasAttribute('data-steady-held'), false,
    'earlier settled thought stays visible once the next thought begins');
});

test('formatThoughtInlineHtml formats balanced code/bold, ignores unclosed markers, and escapes raw HTML', () => {
  assert.equal(formatThoughtInlineHtml('Check `siteKey` in **consent-gate.js**'), 'Check <code>siteKey</code> in <strong>consent-gate.js</strong>');
  assert.equal(formatThoughtInlineHtml('`**literal**` inside code'), '<code>**literal**</code> inside code');
  assert.equal(formatThoughtInlineHtml('**Checking `siteKey` now**'), '<strong>Checking <code>siteKey</code> now</strong>');
  assert.equal(formatThoughtInlineHtml('Unclosed `token and **bold'), 'Unclosed `token and **bold');
  assert.equal(formatThoughtInlineHtml('<img src=x onerror=1> `a < b`'), '&lt;img src=x onerror=1&gt; <code>a &lt; b</code>');
});

test('readDrawnThought caches finalized units and preserves inline code/bold without re-walking earlier DOM nodes', (t) => {
  const dom = new JSDOM('<!doctype html><body><div class="turn-row-list"><div class="chat-row" data-row-id="r1">'
    + '<div class="reasoning-row-block" data-reasoning-live-tail="true"><div class="reasoning-row-panel-body">'
    + '<div class="reasoning-stream-unit" data-su-fp="u1"><p>Check <code>siteKey</code> and <strong>port</strong>.</p></div>'
    + '<div class="reasoning-stream-unit" data-su-fp="u2"><p>Next step</p></div>'
    + '</div></div></div></div></body>');
  t.after(() => dom.window.close());
  const list = dom.window.document.querySelector('.turn-row-list');
  const firstUnit = list.querySelector('[data-su-fp="u1"]');
  const secondUnit = list.querySelector('[data-su-fp="u2"]');

  const first = readDrawnThought(list, '');
  assert.equal(first.text, 'Check `siteKey` and **port**.\n\nNext step');

  // Mutate only the trailing unit; spy on firstUnit.childNodes to confirm cached text avoids re-walking u1.
  let walksOnFirst = 0;
  const origDesc = Object.getOwnPropertyDescriptor(dom.window.Node.prototype, 'childNodes');
  Object.defineProperty(firstUnit, 'childNodes', {
    configurable: true,
    get() { walksOnFirst += 1; return origDesc.get.call(this); },
  });
  secondUnit.querySelector('p').textContent = 'Next step updated.';
  const second = readDrawnThought(list, first.mark);
  assert.equal(second.text, 'Check `siteKey` and **port**.\n\nNext step updated.');
  assert.equal(walksOnFirst, 0, 'finalized earlier unit served from WeakMap cache without DOM traversal');
});

test('Last thought holds a freshly settled thought during the 600ms clock hold and never hides a thought above visible rows', (t) => {
  const dom = new JSDOM('<!doctype html><body><div class="chat-timeline" data-transcript-view="thinking"><div class="turn-row-list" data-turn-live="true"></div></div></body>');
  t.after(() => dom.window.close());
  const container = dom.window.document.querySelector('.turn-row-list');
  let nowMs = 50_000;
  const { createTurnWordsClock, STEADY_HOLD_MS } = require('../renderer/chat/renderer-turn-words-clock');
  const clock = createTurnWordsClock({ now: () => nowMs, setTimeout: () => 1, clearTimeout: () => {} });
  const steady = createSteadyLine({ clock, now: () => nowMs, documentRef: dom.window.document, schedule: () => {} });
  t.after(() => steady.dispose());
  const list = createTurnRowListUtils({
    buildRowId: (row) => row.row_id,
    isStreamingRow: (row) => row.streaming === true,
    buildRowBodyMarkup: (row) => (row.kind === 'reasoning'
      ? `<div class="reasoning-row-block" data-reasoning-status="${row.payload.status}"${row.streaming ? ' data-reasoning-live-tail="true"' : ''}><div class="reasoning-row-panel-body">${row.payload.entries[0].text}</div></div>`
      : row.kind === 'assistant_text'
        ? `<div class="chat-bubble">${row.payload.content}</div>`
        : `<div class="tool-call-row tool-call-row--minimal" data-tool-status="${row.payload.state}" data-is-error="false"><span class="tool-call-name">${row.payload.tool_name}</span></div>`),
  });
  const think = (id, text, live = false) => ({ kind: 'reasoning', row_id: `turn-1:reasoning:${id}`, streaming: live, payload: { thinking_id: id, status: live ? 'streaming' : 'complete', entries: [{ text }] } });
  const note = (id, text) => ({ kind: 'assistant_text', row_id: `turn-1:note:${id}`, assistant_phase: 'commentary', payload: { content: text } });
  const tool = (id, state) => ({ kind: 'tool_call', row_id: `turn-1:tool:${id}`, tool_call_id: id, payload: { tool_call_id: id, tool_name: 'grep', state, input: { pattern: 'x' } } });
  const render = (rows) => {
    const prev = globalThis.rendererSteadyLine;
    globalThis.rendererSteadyLine = steady;
    try {
      container.innerHTML = list.buildTurnRowListMarkup(rows, [], { transcriptView: 'thinking', sessionId: 's1', turnId: 'turn-1', projectionContext: {}, turnLive: true });
    } finally {
      globalThis.rendererSteadyLine = prev;
    }
    steady.mount();
  };

  // Live thought settles while a silent running step starts inside the 600ms clock hold:
  // words.kind is still 'thinking', yet the settled thought stays held so it never flashes in and out.
  render([think('a', 'Checking the file.', true)]);
  nowMs += 100;
  render([think('a', 'Checking the file.'), tool('c1', 'running')]);
  assert.equal(container.querySelector('[data-row-id="turn-1:reasoning:a"]').getAttribute('data-steady-held'), 'true',
    'settled thought stays held immediately during the words-clock hold');

  // Narrated turn with a visible completed step after the thought: never hide the thought above that
  // visible step, so later Last-thought handoffs cannot insert a row above Grep and shift it down.
  nowMs += STEADY_HOLD_MS;
  render([note('n1', 'Checking the setup.'), think('a', 'Checking the file.'), tool('c1', 'completed')]);
  assert.equal(container.querySelector('[data-row-id="turn-1:reasoning:a"]').hasAttribute('data-steady-held'), false,
    'thought above a visible completed step stays in place instead of hiding and popping back later');
});
