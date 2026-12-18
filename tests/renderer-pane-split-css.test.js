// Split view W1-2: the pane layout CSS (styles/chat-panes.css).
//
// jsdom cannot compute grid layout, so this suite pins the parsed stylesheet: which
// selectors exist, what they declare, and where the sheet sits in the cascade. The
// one-pane visual identity is an owner GUI check.
//
// The design, in three lines:
// - One pane: `.chat-view > .chat-pane { display: contents }`. The wrapper
//   generates no box, so pane 0's four children stay grid children of
//   #chatView exactly as before W1-1 -- same tracks, same containing blocks,
//   same clipping -- whether the IDE dock has restored #chatThreadStage and
//   #composerWrap inside the wrapper or (today) directly into #chatView.
// - Two panes (`[data-pane-count="2"]`): each pane is its own grid (header
//   row auto, thread 1fr, composer auto); the view is pane | divider | pane |
//   artifact/context columns shifted by +2; the non-focused pane dims only its
//   composer border and Send; below 1180px the split folds to the focused pane.
// - Design law: no side/left border bars, no background on a focused pane, no
//   physical direction property.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SHEET_ORDER } = require('../renderer/shared/stylesheet-manifest');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const ROOT = path.join(__dirname, '..');
const css = loadCascade();

const TWO = '.chat-view[data-pane-count="2"]';

// chat-panes.css on its own, for the checks whose point is what that one sheet carries: each rule with its selectors,
// its enclosing conditions and its declarations as a map (last write wins).
const paneRules = css.rulesMatching(() => true, { sheet: 'chat-panes.css' }).map((entry) => ({
  selectors: entry.selectors,
  at: entry.at,
  decls: Object.fromEntries(entry.declarations),
}));
const paneText = paneRules.flatMap((entry) => [...entry.selectors, ...entry.at, ...Object.entries(entry.decls).map(([prop, value]) => `${prop}: ${value};`)]).join('\n');

// The declarations of the last top-level rule (outside any at-rule) whose selector list holds `selector`, as a map. Fails loudly when absent.
function rule(selector, options = {}) {
  const matches = css.rulesFor(selector, { at: null, ...options });
  assert.ok(matches.length > 0, `missing rule ${selector}`);
  return Object.fromEntries(matches[matches.length - 1].declarations);
}

const FOLD = '(max-width: 1180px)';
const rankOf = (name) => SHEET_ORDER.indexOf(`styles/${name}`);

test('chat-panes.css is imported right after artifact-panel.css, later than the grid and the media ladder', () => {
  const panes = rankOf('chat-panes.css');
  assert.ok(panes > 0, 'the cascade holds styles/chat-panes.css');
  for (const earlier of ['chat-composer.css', 'chat-media-queries.css', 'context-panel.css', 'artifact-panel.css']) {
    assert.ok(rankOf(earlier) > 0 && rankOf(earlier) < panes, `${earlier} comes before chat-panes.css`);
  }
  assert.equal(panes, rankOf('artifact-panel.css') + 1, 'immediately after artifact-panel.css');
});

test('one pane: the wrapper generates no box, so pane 0 lays out exactly as before', () => {
  assert.deepEqual(rule('.chat-view > .chat-pane'), { display: 'contents' });
  // Nothing outside the two-pane scope may place or clip pane children.
  for (const entry of paneRules) {
    for (const selector of entry.selectors) {
      if (!selector.includes('.chat-pane >')) continue;
      assert.ok(
        selector.startsWith(TWO),
        `${selector} must be scoped to two panes (one pane is display: contents)`
      );
    }
  }
});

test('two panes: each pane is a grid with header, thread, permission dock and composer rows', () => {
  assert.deepEqual(rule(`${TWO} > .chat-pane`), {
    display: 'grid',
    'grid-template-columns': 'minmax(0, 1fr)',
    'grid-template-rows': 'auto minmax(0, 1fr) auto auto',
    'grid-row': '1 / -1',
    position: 'relative',
    'min-inline-size': '0',
    'min-block-size': '0',
    overflow: 'hidden',
  });
  // The utility cluster is not placed here: in a split the header row is the session bar (chat-session-bar.css).
  for (const child of ['.hero-stage', '.chat-thread-stage']) {
    assert.deepEqual(rule(`${TWO} > .chat-pane > ${child}`), { 'grid-column': '1', 'grid-row': '2' });
  }
  assert.deepEqual(rule(`${TWO} > .chat-pane > .approval-dock`), { 'grid-row': '3' });
  assert.deepEqual(rule(`${TWO} > .chat-pane > .composer-wrap`), {
    'grid-column': '1',
    'grid-row': '4',
    'align-self': 'end',
    // No width rule of its own: --composer-width is the pane's measure (chat-panes.css .chat-pane).
    transform: 'none',
  });
});

test('two panes: pane | divider | pane, both ratios named, artifact and context columns shifted +2', () => {
  const view = rule(TWO);
  assert.equal(view['--chat-pane-resizer-width'], '10px');
  assert.equal(
    view['grid-template-columns'],
    'minmax(0, var(--chat-pane-a, 1fr)) var(--chat-pane-resizer-width) minmax(0, var(--chat-pane-b, 1fr)) auto'
  );
  assert.deepEqual(rule(`${TWO} > .chat-pane[data-pane-id="0"]`), { 'grid-column': '1' });
  assert.deepEqual(rule(`${TWO} > .chat-pane-resizer`), { 'grid-column': '2', 'grid-row': '1 / -1' });
  assert.deepEqual(rule(`${TWO} > .chat-pane[data-pane-id="1"]`), { 'grid-column': '3' });
  // One-pane columns today: context panel 2, pane divider 2, artifact panel 3.
  assertDeclares(css, '.chat-context-panel', { 'grid-column': '2' }, { at: null });
  assertDeclares(css, '.chat-pane-resizer', { 'grid-column': '2' }, { at: null });
  assertDeclares(css, '.artifact-review-panel', { 'grid-column': '3' }, { at: null });
  assert.deepEqual(rule(`${TWO} > .artifact-review-panel`), { 'grid-column': '5' });
  assert.deepEqual(rule(`${TWO} > .chat-context-panel`), { 'grid-column': '4' });
  // The divider's look comes from .chat-pane-resizer in context-panel.css: no
  // hairline copy here.
  assert.equal(paneText.includes('::before'), false, 'the divider hairline is not copied');
});

test('the non-focused pane dims only its composer border and Send', () => {
  const unfocused = `${TWO} > .chat-pane[data-pane-focused="false"]`;
  assert.deepEqual(rule(`${unfocused} .composer`), { 'border-color': 'var(--border-subtle)' });
  assert.deepEqual(rule(`${unfocused} .composer-send`), { opacity: '0.55' });
  // The composer's border is a `border` shorthand, so border-color is the
  // property that changes it.
  assertDeclares(css, '.composer', { border: '1px solid transparent' }, { at: null });
  const dimmingRules = paneRules.filter((entry) => entry.selectors.some((s) => s.includes('[data-pane-focused="false"]')));
  assert.ok(dimmingRules.length > 0);
  for (const entry of dimmingRules) {
    if (entry.at.some((condition) => condition.includes(FOLD))) continue;
    assert.ok(
      entry.selectors.every((s) => s.endsWith(' .composer') || s.endsWith(' .composer-send')),
      `nothing else dims: ${entry.selectors.join(', ')}`
    );
  }
});

test('split composers dock level: no empty-hero lift in either pane', () => {
  // chat-composer.css lifts every .composer-wrap under an idle .chat-view.chat-empty
  // (pane 0 drives the view classes). The pane composer rule cancels it at equal
  // specificity, so chat-panes.css must load after chat-composer.css.
  assertDeclares(css, '.chat-view.chat-empty[data-send-lifecycle="idle"] .composer-wrap', { transform: 'translateY(calc(-1 * var(--empty-composer-lift)))' }, { at: null });
  assert.ok(rankOf('chat-composer.css') < rankOf('chat-panes.css'), 'chat-panes.css loads last');
  assert.equal(rule(`${TWO} > .chat-pane > .composer-wrap`).transform, 'none');
  assert.equal(paneText.includes('--empty-composer-lift'), false, 'no pane re-applies the lift');
});

test('while the divider drags, the view stops text selection and the panes stop pointer work', () => {
  assert.deepEqual(rule('.chat-view[data-pane-resizing]'), {
    'user-select': 'none',
    cursor: 'col-resize',
  });
  assert.deepEqual(rule('.chat-view[data-pane-resizing] > .chat-pane'), { 'pointer-events': 'none' });
});

test('narrow: the Chat workbench solver folds the split; no window rule does', () => {
  assert.doesNotMatch(paneText, /data-chat-workbench|max-width:\s*1180px/, 'row 190 Wave 5: the old window fold is gone');
  const WB = '.chat-view[data-pane-count="2"][data-split-folded="true"]';
  assert.equal(rule(WB)['grid-template-columns'], 'minmax(0, 1fr) auto');
  assert.deepEqual(rule(`${WB} > .chat-pane[data-pane-focused="false"]`), { display: 'none' });
  assert.deepEqual(rule(`${WB} > .chat-pane[data-pane-focused="true"]`), { 'grid-column': '1' });
  // The fold lives here; the pinned media-query ladder gains nothing.
  const ladder = css.rulesMatching(() => true, { sheet: 'chat-media-queries.css' });
  assert.ok(ladder.length > 0);
  assert.equal(ladder.some((entry) => /data-pane-count|chat-pane/.test(entry.selector)), false);
});

test('design law: no side bars, no focused background, no physical direction, only defined tokens', () => {
  assert.ok(paneRules.length > 0, 'chat-panes.css has rules');
  const bars = ['border-left', 'border-right', 'border-inline-start', 'border-inline-end', 'border-inline'];
  for (const entry of paneRules) {
    const decls = entry.decls;
    if (entry.selectors.some((s) => s.endsWith('.chat-pane') || s.includes('.chat-pane['))) {
      for (const property of Object.keys(decls)) {
        assert.equal(bars.some((bar) => property.startsWith(bar)), false, `${property} on ${entry.selectors.join(', ')}`);
      }
    }
    if (entry.selectors.some((s) => s.includes('[data-pane-focused'))) {
      for (const property of Object.keys(decls)) {
        assert.equal(property.startsWith('background'), false, `${property} on a focus rule`);
        assert.equal(property === 'box-shadow', false, `${property} on a focus rule`);
      }
    }
  }
  const physical = new RegExp('(^|[\\s;{])(margin|padding|border)-(left|right)\\b|(^|[\\s;{])(left|right|float|clear|text-align)\\s*:', 'm');
  const declarationText = paneRules.flatMap((entry) => Object.entries(entry.decls).map(([prop, value]) => `${prop}: ${value};`)).join('\n');
  assert.equal(physical.test(declarationText), false, 'logical properties only');

  // Every custom property any stylesheet in styles/ defines (a sheet outside the manifest's cascade included).
  const stylesDir = path.join(ROOT, 'styles');
  const everySheet = loadCascade({ sheets: fs.readdirSync(stylesDir).filter((name) => name.endsWith('.css')).map((name) => `styles/${name}`) });
  const defined = new Set([
    ...everySheet.rules.flatMap((entry) => entry.declarations.map(([prop]) => prop)),
    ...everySheet.atBlocks('@property').map((block) => block.prelude.replace(/^@property\s+/, '')),
  ]);
  const reference = new RegExp('var\\((--[A-Za-z0-9-]+)\\s*\\)', 'g');
  let match = reference.exec(declarationText);
  let references = 0;
  while (match) {
    references += 1;
    assert.equal(defined.has(match[1]), true, `${match[1]} is a real token (referenced without a fallback)`);
    match = reference.exec(declarationText);
  }
  assert.ok(references > 0, 'the sheet references tokens');
});

// Split view W2-1 (drag-to-split): the composition writes
// #chatView[data-pane-drop="left"|"right"] during a drag, naming the pane side
// ('left' = pane 0 = inline-start). One pane: a ::after outlines that half of
// the view. Two panes: the same outline on that side's pane root. Outline
// only: no fill, no tint, no shadow, no transition.
const DROP_OUTLINE = { outline: '1px solid var(--border-subtle)', 'outline-offset': '-1px' };

test('drop zones: one pane outlines the hovered half through a ::after, inline-start 0 or 50%', () => {
  assert.deepEqual(rule('.chat-view[data-pane-drop]:not([data-pane-count="2"])::after'), {
    content: '""',
    position: 'absolute',
    'inset-block': '0',
    'inset-inline-start': '0',
    'inline-size': '50%',
    ...DROP_OUTLINE,
    'pointer-events': 'none',
    'z-index': 'var(--z-chrome)',
  });
  assert.deepEqual(rule('.chat-view[data-pane-drop="right"]:not([data-pane-count="2"])::after'), {
    'inset-inline-start': '50%',
  });
  // The ::after is absolutely positioned against #chatView, which already is a
  // positioned box (chat-composer.css); W2-1 adds no positioning of its own.
  assertDeclares(css, '.chat-view', { position: 'relative' }, { at: null });
  for (const entry of paneRules) {
    if (entry.selectors.some((s) => s === '.chat-view' || s.startsWith('.chat-view[data-pane-drop'))) {
      if (entry.selectors.some((s) => s.endsWith('::after'))) continue;
      assert.equal('position' in entry.decls, false, `${entry.selectors.join(', ')} positions the view`);
    }
  }
});

test('drop zones: two panes outline the pane root of the hovered side', () => {
  assert.deepEqual(rule(`${TWO}[data-pane-drop="left"] > .chat-pane[data-pane-id="0"]`), DROP_OUTLINE);
  assert.deepEqual(rule(`${TWO}[data-pane-drop="right"] > .chat-pane[data-pane-id="1"]`), DROP_OUTLINE);
});

test('drop zones: outline only -- no background, shadow, filter, opacity or transition on any drop rule', () => {
  const dropRules = css.rulesMatching(/data-pane-drop/);
  assert.equal(dropRules.length, 3, 'the one-pane half, its right-half inset, and the two-pane root');
  for (const entry of dropRules) {
    for (const [property] of entry.declarations) {
      assert.equal(
        ['background', 'box-shadow', 'filter', 'opacity', 'transition', 'animation', 'border'].some((banned) => property.startsWith(banned)),
        false,
        `${property} on ${entry.selector}`
      );
    }
  }
});

test('W3: the sprite gives its gutter back with two panes and in a collapsed-composer pane', () => {
  for (const selector of [`${TWO} .chat-sprite-layer`, '.chat-pane[data-composer-compact] .chat-sprite-layer']) {
    assert.deepEqual(rule(selector), { display: 'none' });
  }
  for (const selector of [`${TWO} .chat-pane`, '.chat-pane[data-composer-compact]']) {
    assert.deepEqual(rule(selector), { '--chat-sprite-size': '0px', '--chat-sprite-rail-offset': '0px' });
  }
});

test('W3: the side panel owner line is one muted, ellipsized line with no box', () => {
  const line = rule('.side-panel-owner-line');
  assert.equal(line.color, 'var(--text-muted)');
  assert.equal(line['white-space'], 'nowrap');
  for (const key of ['border', 'background', 'border-inline-start', 'box-shadow']) assert.equal(line[key], undefined, key);
  assert.equal(rule('.side-panel-owner-title')['text-overflow'], 'ellipsis');
});

test('bottom-right toasts on Chat clear the right rail and lift above the composer (replacing --toast-split-top)', () => {
  assert.deepEqual(rule(':root[data-active-view="chat"] .toast-viewport'), {
    bottom: 'var(--toast-inset-bottom, 124px)',
    'inset-inline-end': 'var(--toast-inset-end, calc(var(--chat-rail-width, 38px) + var(--space-6)))',
  });
  assert.equal(css.rulesMatching(/toast-split-top/).length, 0, 'obsolete top-right split offset rule is removed');
});

test('the empty-chat hero fits a narrow split pane: the stage track shrinks, so the stack max-width caps it', () => {
  assertDeclares(css, '.hero-stage', { 'grid-template-columns': 'minmax(0, 1fr)' }, { at: null });
  assertDeclares(css, '.hero-stack', { 'max-width': '100%' }, { at: null });
});
