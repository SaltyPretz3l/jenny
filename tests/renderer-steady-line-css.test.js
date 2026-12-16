'use strict';
// new-test-file: CSS contract lane for the steady line (docs/plans/THINKING_ROW_PACE_SPEC_2026-12-08.md, C4, C7, C8);
// the activity-row and sprite-dot CSS test files are at their line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();

const T = '.chat-timeline[data-transcript-view="thinking"]';
const LIVE = `${T} .turn-activity-row.now-line[data-now-kind="thinking"][data-now-tone="active"]`;
// The cascade's view of one selector outside any at-rule: every matching rule's declarations, later ones winning.
const declsOf = (selector, at = null) => {
  const matching = css.rulesFor(selector, { at });
  assert.ok(matching.length, `no rule for ${selector}${at ? ` in ${at}` : ''}`);
  return new Map(matching.flatMap((rule) => rule.declarations));
};

test('a live thought pulses the word "Thinking" and leaves the sentence steady', () => {
  assert.match(declsOf(`${LIVE} .turn-activity-name`).get('animation'), /^shimmer-text var\(--motion-duration-sheen\)/);
  const label = declsOf(`${LIVE} .turn-activity-label`);
  assert.equal(label.get('animation'), 'none');
  assert.equal(label.get('color'), 'var(--text-secondary)');
});

test('with reduced motion nothing on the line pulses', () => {
  const reduced = css.rulesFor(`${LIVE} .turn-activity-name`, { at: /prefers-reduced-motion:\s*reduce/ });
  assert.equal(reduced.length, 1);
  assert.equal(new Map(reduced[0].declarations).get('animation'), 'none');
});

test('the window fades its bottom line while streaming and keeps the top fade on both data-scrolled and has-scrolled', () => {
  const streaming = declsOf(`${T} .now-window:not([data-settled])`);
  assert.match(streaming.get('mask-image'), /calc\(100% - 1\.8em\), rgb\(0 0 0 \/ 0\.35\) 100%\)$/);
  assert.equal(streaming.get('-webkit-mask-image'), streaming.get('mask-image'));
  for (const scrolled of ['[data-scrolled="true"]', '.has-scrolled']) {
    const both = declsOf(`${T} .now-window${scrolled}:not([data-settled])`);
    assert.match(both.get('mask-image'), /^linear-gradient\(to bottom, rgb\(0 0 0 \/ 0\.25\) 0, #000 1\.8em, #000 calc\(100% - 1\.8em\)/);
    assert.doesNotMatch(declsOf(`${T} .now-window${scrolled}`).get('mask-image'), /100%\)$/);
  }
});

test('the pause note floats over the thinking shell on hover without moving the page', () => {
  const note = declsOf(`${T} .now-thought-shell:has(> .now-window:hover:not([data-settled]):not([hidden]))::after`);
  assert.equal(note.get('content'), 'attr(data-paused-note)');
  assert.equal(note.get('position'), 'absolute');
  assert.equal(note.get('pointer-events'), 'none');
  // Row 228 gate 2026-12-12: the pill sat over the end of the window's last line. It now floats above the window's
  // top-right corner (its bottom edge on the shell's top edge), so no word of the window sits under it.
  assert.match(note.get('inset-block-start'), /^calc\(-1 \* var\(--paused-note-height\)\)$/);
  assert.equal(note.get('inset-block-end'), undefined, 'not anchored to the window bottom');
  assert.equal(note.get('inset-inline-end'), 'var(--space-3)');
  assert.equal(note.get('box-sizing'), 'border-box');
  assert.equal(note.get('block-size'), 'var(--paused-note-height)');
  assert.match(note.get('--paused-note-height'), /^calc\(var\(--tl-font-meta\) \* 1\.5 \+ 4px\)$/, 'line box plus 2 x (1px padding + 1px border)');
  assert.equal(note.get('line-height'), '1.5');
  assert.equal(declsOf(`${T} .now-thought-shell`).get('position'), 'relative');
  assert.equal(declsOf(`${T} .now-thought-shell`).get('width'), '100%');
  assert.equal(declsOf(`${T} .now-thought-shell`).get('max-inline-size'), undefined, 'tracks chat column width');
  assert.equal(declsOf(`${T} .now-window`).get('overflow-anchor'), 'none');
});

test('the thinking window uses a soft flush full-width tray capped at 6 lines, formats inline code/bold, and never hides Follow Jenny', () => {
  const win = declsOf(`${T} .now-window`);
  assert.equal(win.get('background'), 'var(--tl-panel-bg)');
  assert.equal(win.get('border'), '1px solid var(--border-subtle)');
  assert.equal(win.get('border-radius'), 'var(--tl-radius-panel)');
  assert.equal(win.get('border-inline-start'), undefined, 'no vertical left bar');
  assert.equal(win.get('margin-inline'), '0');
  assert.equal(win.get('width'), '100%');
  assert.equal(win.get('max-inline-size'), undefined, 'dynamically sizes with --content-column-width');
  assert.equal(win.get('height'), 'auto');
  assert.equal(win.get('max-height'), 'calc(1.62em * 6 + var(--space-6))');
  assert.equal(declsOf(`${T} .now-window code`).get('font-family'), 'var(--font-family-mono)');
  assert.equal(declsOf(`${T} .now-window strong`).get('font-weight'), 'var(--tl-weight-label)');
  // The open caret turns in the one machinery rule (chat-machinery.css), not a thinking-view copy.
  assert.equal(declsOf('.now-thought-header[aria-expanded="true"] .tool-call-disclosure').get('transform'), 'rotate(-90deg)');
  assert.equal(declsOf(`${T} .turn-activity-row.now-line:not([data-has-thought="true"]) .tool-call-disclosure`).get('display'), 'none');
  assert.equal(declsOf(`${T} .now-window[data-empty="true"]`).get('display'), 'none');
  assert.equal(declsOf(`${T} .turn-row-list[data-turn-live="true"] > .chat-row[data-row-kind="reasoning"][data-steady-held="true"]`).get('display'), 'none');
  assert.equal(css.rules.some((rule) => rule.selectors.some((s) => s.includes('.turn-activity-tail')) && new Map(rule.declarations).get('display') === 'none'), false,
    'thinking window state never hides Follow Jenny file tail');
});

test('previous thinking steps in Thinking view show a muted Thought label, align flush, and expand into a quiet tray', () => {
  const name = declsOf(`${T} .turn-row-list .reasoning-row-block[data-reasoning-status="complete"] .reasoning-row-name`);
  assert.equal(name.get('display'), undefined, 'Thought prefix stays visible in Thinking view');
  assert.equal(name.get('color'), 'var(--text-muted)');
  const thoughtsCount = declsOf('.chat-timeline:not([data-transcript-view="answers"]) .work-ledger .tool-run-thoughts');
  assert.equal(thoughtsCount.get('flex'), 'none');
  assert.equal(thoughtsCount.get('white-space'), 'nowrap');
  const panel = declsOf(`${T} .turn-row-list .reasoning-row-panel`);
  assert.equal(panel.get('margin-inline-start'), '0');
  assert.equal(panel.get('border'), '0');
  assert.equal(panel.get('border-radius'), 'var(--tl-radius-panel)');
  const panelOpen = declsOf(`${T} .turn-row-list .reasoning-row-panel.expanded`);
  assert.match(panelOpen.get('background'), /--bg-surface/);
  const panelCollapse = declsOf(`${T} .turn-row-list .reasoning-row-panel.expanded[data-collapsing="true"]`);
  assert.equal(panelCollapse.get('padding-block'), '0');
  assert.equal(panelCollapse.get('border'), '0');
  const flush = declsOf(`${T} .chat-row[data-row-kind="work_ledger"][data-ledger-expanded="false"] ~ .chat-row[data-row-kind="reasoning"]:not([data-run-member])`);
  assert.equal(flush.get('padding-inline-start'), '0');
});

test('table copy buttons inside reasoning panels stay hidden until hover or focus', () => {
  assert.equal(declsOf('.reasoning-row-panel-body.chat-bubble-markdown .inv-table-copy').get('opacity'), '0');
  assert.equal(declsOf('.reasoning-row-panel-body.chat-bubble-markdown .markdown-table-wrapper:hover .inv-table-copy').get('opacity'), '1');
  assert.equal(declsOf('.reasoning-row-panel-body.chat-bubble-markdown .inv-table-copy:focus-visible').get('opacity'), '1');
});
