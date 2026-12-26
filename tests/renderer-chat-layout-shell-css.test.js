const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const { assertDeclares, loadCascade, normalizeSelector, normalizeValue } = require('./helpers/css-cascade');
const { createViewportLayoutUtils } = require('../renderer/shell/renderer-viewport-layout-utils');

// CSS-contract coverage extracted from renderer-chat-layout-shell.test.js to
// keep that file under the repo line ceiling. The rules are read from the parsed
// cascade (tests/helpers/css-cascade.js), wherever the cascade keeps them; no
// renderer-app harness.

const rootDir = path.resolve(__dirname, '..');

const appCascade = () => loadCascade();

const matchesValue = (value, want) => (want instanceof RegExp ? want.test(value) : value === normalizeValue(want));

// A rule whose selector list carries every one of `selectors` (one shared rule), with each property given.
function assertListDeclares(css, selectors, expected, options) {
  const wanted = selectors.map(normalizeSelector);
  const rules = css.rulesFor(selectors[0], options).filter((rule) => wanted.every((selector) => rule.selectors.includes(selector)));
  assert.ok(rules.length > 0, `no rule lists ${wanted.join(' and ')}`);
  for (const [prop, want] of Object.entries(expected)) {
    const got = rules.flatMap((rule) => rule.declarations.filter(([name]) => name === prop).map(([, value]) => value));
    assert.ok(got.some((value) => matchesValue(value, want)), `${wanted.join(', ')} { ${prop} } is ${JSON.stringify(got)}, expected ${want}`);
  }
}

// The rules of one at-rule condition (a substring), by a test on the selector.
const rulesIn = (css, at, selector) => css.rules.filter((rule) => rule.at.some((cond) => cond.includes(at)) && rule.selectors.includes(normalizeSelector(selector)));

const selectorsOf = (rules) => rules.map((rule) => rule.selector);
const declaresProp = (rule, test) => rule.declarations.some(([prop, value]) => test(prop, value));


test('surface-effect styles keep splash layering stable and composer-accessible', () => {
  const css = appCascade();
  const indexDocument = new JSDOM(fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8')).window.document;

  // foundation should define the shared chat user bubble width token
  assertDeclares(css, ':root', { '--chat-user-bubble-max-width': 'clamp(410px, 34vw, 560px)' });

  // reactive-grid and playlist-scroll keep non-canvas children above their effect canvas
  assertDeclares(css, '[data-widget-modifier~="reactive-grid"] > :not(.widget-reactive-grid-canvas)', { 'z-index': '1' });
  assertDeclares(css, '[data-widget-modifier~="playlist-scroll"] > :not(.widget-playlist-scroll-canvas)', { 'z-index': '1' });
  // surface effects should preserve composer-wrap layering
  assertDeclares(css, '.composer-wrap', { 'z-index': 'var(--z-raised)' });
  // chat surface-effects layer should remain a full-bleed grid item behind the thread, clipped, pass-through and isolated
  assertDeclares(css, '.chat-surface-effects', {
    'grid-column': '1',
    'grid-row': '1 / -1',
    position: 'relative',
    'z-index': '0',
    overflow: 'hidden',
    'pointer-events': 'none',
    isolation: 'isolate',
  });
  // ... and should not stack a legacy radial mask over manager-owned paint occlusions
  assert.deepEqual(css.values('.chat-surface-effects', 'mask-image').filter((value) => /radial-gradient\(/.test(value)), []);
  // chat gutter host should span the full-bleed effect surface without intercepting input
  assertDeclares(css, '.chat-surface-effect-gutter', { position: 'absolute', inset: '0', overflow: 'hidden', 'pointer-events': 'none' });
  // the thread column should isolate its non-interactive scrim below transcript content
  assertDeclares(css, '.chat-thread-column', { isolation: 'isolate' });
  // F1 (2026-08-21): the right gutter was `display: none` yet still published
  // as a host, so every effect painted a second invisible canvas each frame.
  // Both per-side modifier classes went with it -- one full-bleed host remains.
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.chat-surface-effect-gutter-(left|right)/)), [],
    'neither per-side gutter modifier should survive the full-bleed single-host contract');
  assert.equal(
    indexDocument.querySelectorAll('.chat-surface-effect-gutter-left, .chat-surface-effect-gutter-right, #chatSurfaceEffectRight').length,
    0,
    'index.html should publish exactly one unqualified chat effect gutter'
  );
  assert.equal(
    indexDocument.querySelectorAll('[class="chat-surface-effect-gutter"]').length,
    1,
    'index.html should carry exactly one chat effect gutter element'
  );
  // chat gutter widths are measured from live layout (the effects layer against the thread column) and written back as
  // runtime-owned CSS variables, with no scrollbar clearance taken off the right side (the parent layer is already cleared)
  const layoutDocument = new JSDOM('<main id="view"><div id="layer"><div id="gutter"></div></div><div id="column"></div></main>').window.document;
  const layer = layoutDocument.getElementById('layer');
  const column = layoutDocument.getElementById('column');
  layer.getBoundingClientRect = () => ({ left: 40, right: 840 });
  column.getBoundingClientRect = () => ({ left: 200, right: 700 });
  createViewportLayoutUtils({
    state: { currentSessionId: 's1', ui: { activeView: 'chat', chatMode: 'thread' } },
    dom: { chatSurfaceEffects: layer, chatSurfaceEffectLeft: layoutDocument.getElementById('gutter'), chatThreadColumn: column },
  }).initializeComposerLayoutObserver();
  assert.equal(layer.style.getPropertyValue('--chat-surface-effect-left-width'), '160px', 'the left gutter is the thread column inset from the layer');
  assert.equal(layer.style.getPropertyValue('--chat-surface-effect-right-width'), '140px', 'the right gutter is the whole gap to the layer edge');
  // surface effects should preserve chat-thread-stage layering
  assertDeclares(css, '.chat-thread-stage', { position: 'relative', 'z-index': 'var(--z-content)' });
  // chat bubble body text should use the timeline prose token (Text size axis)
  assertDeclares(css, '.chat-bubble', { 'font-size': 'var(--tl-font-prose)' });
  // reasoning transcript text should use the timeline detail token (Text size axis)
  assertDeclares(css, '.reasoning-row-panel-body', { 'font-size': 'var(--tl-font-detail)' });
  // tool and recap labels ride the timeline ui token (footnote role on the Text size axis)
  assertDeclares(css, '.interactive-recap-label', { 'font-size': 'var(--tl-font-ui)' });
  // hero-stage should establish its own stacking context above the thread stage
  assertDeclares(css, '.hero-stage', { position: 'relative', 'z-index': 'calc(var(--z-content) + 2)' });
  // chat gutter hosts keep the scoped reactive-grid tuning used by the side effects
  assertDeclares(css, '.chat-surface-effect-gutter[data-widget-modifier~="reactive-grid"]', { '--reactive-grid-cell-size': '26px' });
  // gutter hosts preserve absolute positioning instead of falling back to shared relative widget layout
  for (const effect of ['reactive-grid', 'playlist-scroll', 'context-weave']) {
    assertDeclares(css, `.chat-surface-effect-gutter[data-widget-modifier~="${effect}"]`, { position: 'absolute' });
  }
  // the retired doodle-field effect should leave no CSS behind
  assert.deepEqual(selectorsOf(css.rulesMatching(/doodle-field/)), []);
  assert.deepEqual(css.atBlocks('@keyframes').filter((block) => /doodle-field/.test(block.prelude)).map((block) => block.prelude), []);
  // empty-chat hero-stage and hero-stack stay pass-through so they cannot block composer input
  assertDeclares(css, '.chat-view.chat-empty .hero-stage', { 'pointer-events': 'none' });
  assertDeclares(css, '.chat-view.chat-empty .hero-stack', { 'pointer-events': 'none' });
  // empty-chat composer-wrap defaults to a stable resting position, and lifts only while the chat surface is idle
  assertDeclares(css, '.chat-view.chat-empty .composer-wrap', { transform: 'none' });
  assertDeclares(css, '.chat-view.chat-empty[data-send-lifecycle="idle"] .composer-wrap', {
    transform: /translateY\(calc\(-1 \* var\(--empty-composer-lift\)\)\)/,
  });
  // composer should define calmer chrome for non-idle send lifecycle states
  assertListDeclares(css, [
    '.composer[data-send-lifecycle="preflight"]',
    '.composer[data-send-lifecycle="streaming"]',
    '.composer[data-send-lifecycle="settling"]',
  ], { 'box-shadow': /./ });
  // composer holo canvas should clip overflow to stay within element bounds, keep the content-box clip margin, not restore visible overflow
  assertDeclares(css, '.composer-holo', { overflow: 'clip', 'overflow-clip-margin': 'content-box' });
  assert.deepEqual(css.values('.composer-holo', 'overflow').filter((value) => value === 'visible'), []);
  // composer should expose shared secondary-control tokens for decluttered chrome
  assertDeclares(css, '.composer', { '--composer-secondary-control-size': '32px', '--composer-secondary-control-bg': /./ });
  // secondary composer controls should share one sizing and chrome contract
  assertListDeclares(css, ['.composer-icon-button', '.composer-jump-button'], {
    width: 'var(--composer-secondary-control-size)',
    height: 'var(--composer-secondary-control-size)',
  });
  // tool headers should keep the tool name, summary, and status in one compact wrapping row
  assertDeclares(css, '.tool-call-main', { display: 'flex', 'align-items': 'baseline' });
  // tool approval buttons inherit the shared .btn primitive (no legacy pill/hover-lift overrides)
  assertListDeclares(css, ['.tool-approve-btn', '.tool-deny-btn'], {
    flex: '0 1 auto',
    'min-width': '0',
  });
  assert.deepEqual(css.values('.tool-approve-btn', 'border-radius'), []);
  assert.deepEqual(css.values('.tool-deny-btn', 'border-radius'), []);
  assert.deepEqual(css.values('.tool-approve-btn:hover', 'transform'), []);
  assert.deepEqual(css.values('.approval-batch-action', 'border-radius'), []);
  // the retired diagnostic log and its bar button leave no styling behind
  assert.deepEqual(selectorsOf(css.rulesMatching(/context-section|context-log|context-disclosure/)), []);
  // hero-stage begins in row 1 of the chat grid; the chat view reserves rows only for content, the permission dock and the composer
  assertDeclares(css, '.chat-view .hero-stage', { 'grid-row': '1' });
  // Row 206 C11: the permission dock is an auto row between the thread and the message box.
  assertDeclares(css, '.chat-view', { 'grid-template-rows': 'minmax(0, 1fr) auto auto' });
  assertDeclares(css, '.chat-view .approval-dock', { 'grid-row': '2' });
  // composer should occupy row 3 of the chat grid
  assertDeclares(css, '.composer-wrap', { 'grid-column': '1', 'grid-row': '3' });
  // context panel, pane resizer and artifact panel align to the top edge and span both chat rows
  assertDeclares(css, '.chat-context-panel', { 'grid-row': '1 / -1' });
  assertDeclares(css, '.chat-pane-resizer', { 'grid-row': '1 / -1' });
  assertDeclares(css, '.artifact-review-panel', { 'grid-row': '1 / -1' });
  // the IDE dock and a hosted pane keep the utilities floating in the upper-right content gutter without creating a row
  assertDeclares(css, '.chat-timeline-utility-cluster', { 'grid-row': '1', 'align-self': 'start', 'justify-self': 'end' }, { at: null });
  // in the chat view the utilities are one bar spanning the grid columns in the first row
  assertDeclares(css, '.chat-view > .chat-pane:not(.ide-chat-dock-body) > .chat-timeline-utility-cluster', {
    'grid-column': '1 / -1',
    'grid-row': '1',
    'flex-direction': 'row',
    'block-size': 'var(--session-bar-h)',
  });
  // every pane thread stage exposes its actual inline width (the reading measure resolves its cqi against it)
  assertDeclares(css, '.chat-thread-stage', { 'container-type': 'inline-size', 'container-name': 'chatstage' });
  // the floating utility cluster (dock, hosted pane) is always a column (it is the stage's sibling, so no container rule can reach it)
  assertDeclares(css, '.chat-timeline-utility-cluster', { 'flex-direction': 'column' }, { at: null });
  // the column no longer reserves 44px at narrow stages: that padding made the timeline narrower than the composer
  assert.deepEqual(css.rules.filter((rule) => rule.at.some((cond) => /^@container chatstage \(max-width: 880px\)/.test(cond))).map((rule) => rule.selector), []);
  // tasks mode should use the flat chat-page surface grammar
  assertDeclares(css, '.artifact-review-panel[data-artifact-review-mode="tasks"]', {
    background: 'var(--bg-base)',
    'border-inline-start': '1px solid var(--line)',
  });
  // task rows separate by whitespace, not dividers
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => /\.task-rail-row\b/.test(rule.selector) && declaresProp(rule, (prop) => prop.startsWith('border-bottom')))), []);
  // row 195: the checklist moved to Session and took no styles from here
  assert.deepEqual(selectorsOf(css.rulesMatching(/task-rail-check/)), []);
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.task-rail-row-actions\b/)), []);
  // Finished follow-ups are marked off.
  assertDeclares(css, '.artifact-review-panel[data-artifact-review-mode="tasks"] .task-rail-row--resolved .task-rail-title', { 'text-decoration': /line-through/ });
  // collapse/expand should use the flat 28px top-rail utility contract, without raised motion at rest
  assertDeclares(css, '.chat-timeline-utility-button', {
    width: '28px',
    height: '28px',
    border: '0',
    'border-radius': 'var(--toprail-item-radius)',
    background: 'transparent',
    color: 'var(--toprail-item-color)',
    'box-shadow': 'none',
  });
  assert.deepEqual(css.values('.chat-timeline-utility-button', 'transform'), []);
  // chat-only utility buttons should honor renderer visibility state after leaving the top rail
  assertDeclares(css, '.chat-timeline-utility-button[hidden]', { display: 'none' });
  // artifact utility should retain the top-rail pressed-state cue
  assertDeclares(css, '.chat-timeline-utility-button[aria-pressed="true"]', { color: 'var(--toprail-item-active-color)' });
  // collapse/expand hover should match the flat top-rail hover state
  assertDeclares(css, '.chat-timeline-utility-button:hover', {
    color: 'var(--toprail-item-hover-color)',
    background: 'var(--toprail-item-hover-bg)',
    'box-shadow': 'none',
    transform: 'none',
  });
  // collapse/expand should retain a visible keyboard focus ring
  assertDeclares(css, '.chat-timeline-utility-button:focus-visible', { outline: '2px solid var(--focus-outline)', 'outline-offset': '2px' });
  // collapse/expand should use the same 16px, 1.4px-stroke icon contract as top-rail controls
  assertDeclares(css, '.chat-timeline-utility-button svg', { width: '16px', height: '16px', stroke: 'currentColor', 'stroke-width': '1.4' });
  // the one jump control uses the default border, compact bar radius and surface background
  assertDeclares(css, '.chat-jump-latest', {
    width: '30px',
    height: '30px',
    border: '1px solid var(--border-default)',
    'border-radius': 'var(--radius-base)',
    background: 'var(--bg-surface)',
  });
  // row 192: the labelled control is a pill, not a stage-wide band
  assertDeclares(css, '.chat-jump-latest.chat-jump-latest--labeled', { width: 'fit-content' });
  // Back to prompt lives in the More menu now
  assert.deepEqual(selectorsOf(css.rulesMatching(/data-jump-state="prompt"/)), []);
  // arrow rules are child-scoped so they never touch the dot's done check
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => rule.selectors.some((selector) => /\.chat-jump-latest(?:\[[^\]]*\])?\s+svg$/.test(selector)))), []);
  // the arrow yields to the dot while Jenny works
  assertDeclares(css, '.chat-jump-latest > .chat-sprite-dot:not([data-activity="rest"]) ~ svg', { opacity: '0' });
  // the top-bar wayfinder styling is gone with the merged jump control
  assert.deepEqual(selectorsOf(css.rulesMatching(/chat-wayfinder|chat-timeline-wayfinder-host/)), []);
  // timeline utilities should suppress their color transitions under reduced motion
  assertDeclares(css, '.chat-timeline-utility-button', { transition: 'none' }, { at: '@media (prefers-reduced-motion: reduce)' });
  // Row 115: the view control became the More button, the overflow target of a short bar. Nothing hides it
  // in a narrow window or an empty chat, and the three-icon switching rules are gone.
  const orientationSheet = 'styles/chat-timeline-orientation-v2.css';
  assert.deepEqual(selectorsOf(css.rulesMatching(/chat-timeline-view-toggle|chat-timeline-more-button|data-transcript-view/, { sheet: orientationSheet })), [],
    'no rule hides or swaps the More button');
  assert.deepEqual(selectorsOf(css.rulesMatching(/chat-timeline-view-toggle/)), [], 'no rule anywhere swaps the More button');
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => /chat-timeline-more-button/.test(rule.selector) && declaresProp(rule, (prop, value) => prop === 'display' && value === 'none'))), [],
    'no rule anywhere hides the More button');
  // More takes the reserved order slot
  assert.ok(css.rulesMatching((rule) => rule.selectors.some((selector) => /> \.chat-timeline-more-button$/.test(selector)) && declaresProp(rule, (prop, value) => prop === 'order' && value === '70')).length > 0,
    'More takes the reserved order slot');
  // Activity keeps its node but leaves the bar
  assertDeclares(css, '.chat-timeline-utility-cluster > .chat-timeline-utility-button.activity-open-button', { display: 'none' });
  // a compact bar hands Artifacts, Tasks and Notes to the More menu
  const handedToMore = ':is([data-chat-node="artifactSplitViewToggle"], #chatTimelineTasksToggle, #chatTimelineNotesToggle)';
  const handedRules = css.rulesMatching((rule) => rule.selectors.some((selector) => selector.endsWith(handedToMore)));
  assert.ok(handedRules.some((rule) => rule.selectors.some((selector) => selector.includes('.chat-timeline-utility-cluster[data-session-bar-compact] > :is('))
    && declaresProp(rule, (prop, value) => prop === 'display' && value === 'none')), 'a compact bar hands Artifacts, Tasks and Notes to the More menu');
  // split view lists Artifacts, Tasks and Notes in More too, so the first pane copies hide
  assert.ok(handedRules.some((rule) => rule.selectors.some((selector) => /^\.chat-view\[data-pane-count="2"\] > .*\.chat-timeline-utility-cluster > :is\(/.test(selector))
    && declaresProp(rule, (prop, value) => prop === 'display' && value === 'none')), 'split view lists Artifacts, Tasks and Notes in More too, so the first pane copies hide');
  // artifact viewer toggle should remain reachable in an empty Chat view
  assert.deepEqual(css.values('.chat-view.chat-empty .chat-timeline-utility-cluster', 'display').filter((value) => value === 'none'), []);
  // chat-thread-stage should remain below the splash hero
  assertDeclares(css, '.chat-thread-stage', { position: 'relative', 'z-index': 'var(--z-content)' });
  // chat-thread-column should reserve a dedicated sprite gutter
  assertDeclares(css, '.chat-thread-column', {
    'padding-block': 'var(--chat-thread-offset) var(--composer-safe-offset)',
    'padding-inline-start': 'var(--chat-sprite-rail-offset)',
    'padding-inline-end': '0',
  });
  // sprite layer should use a real gutter width instead of a zero-width overflow hack
  assertDeclares(css, '.chat-sprite-layer', { width: 'var(--chat-sprite-rail-offset)' });
  // thread rows span the full timeline column so nested turns align flush with the composer edge (.chat-thread-toggle floats in the rail gutter)
  assertDeclares(css, '.chat-thread-node-row', { 'grid-template-columns': 'minmax(0, 1fr)', 'align-items': 'center' });
  assertDeclares(css, '.chat-thread-node-article', { 'grid-column': '1' });
  // thread dots should preserve a larger click target than the visible dot size
  assertDeclares(css, '.chat-thread-toggle', { width: 'var(--thread-dot-hit-size)', height: 'var(--thread-dot-hit-size)' });
  // interactive expanded dots should remain visually distinct from spacer dots
  assertDeclares(css, '.chat-thread-toggle[aria-expanded="true"]::before', { 'box-shadow': /./ });
  // dead vertical thread-rail pseudo-element should stay removed
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.chat-thread-children::before/)), []);
  // nested thread elbows should be removed once the rail terminates at dots
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.chat-thread-node-nested\s*>\s*\.chat-thread-node-row::before/)), []);
  // scroll-W4a retired the pin overlay DOM (renderless observer only), so the
  // .chat-pin-bubble rules are gone and no longer pinned.
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.chat-pin-(overlay|bubble)/)), [], 'the retired pin overlay must not leave rules behind');
  // user entries should use the shared user bubble width token
  assertDeclares(css, '.chat-entry.user', { 'max-width': 'min(100%, var(--chat-user-bubble-max-width))' });
  // scroll-W4a removed PIN_FADE_TRIGGER_SELECTOR (the overlay fade machinery),
  // so data-pin-fade-trigger has no consumer. The markup paths still emit it as
  // deliberate residue (outside the W4a fence), but it is no longer pinned here
  // — a future markup sweep may drop the attribute freely.
  // assistant entries should collapse to a single content column on the main timeline
  assertDeclares(css, '.chat-entry.assistant', { 'grid-template-columns': 'minmax(0, 1fr)', gap: '0' });
  // scroll-W4c (owner-approved) removed the legacy per-message avatar outright —
  // emission and every hiding rule are gone; the sprite layer owns assistant identity.
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.chat-avatar/)), [], 'the removed per-message avatar must not leave rules behind in any sheet');
  // 700px breakpoint should keep the sprite gutter proportional, preserve the larger dot hit area, and hide the context panel
  assertDeclares(css, '.chat-view', {
    '--chat-sprite-rail-offset': 'clamp(24px, 7vw, 32px)',
    '--chat-user-bubble-max-width': '100%',
  }, { at: '@media (max-width: 700px)' });
  assertDeclares(css, '.chat-view .chat-entry.assistant', { 'grid-template-columns': 'minmax(0, 1fr)', gap: '0' }, { at: '@media (max-width: 700px)' });
  assertDeclares(css, '.chat-view .chat-thread-children', {
    'padding-inline-start': 'calc(var(--thread-dot-hit-size) + var(--space-4))',
  }, { at: '@media (max-width: 700px)' });
  assertDeclares(css, '.chat-view > .chat-context-panel', { display: 'none' }, { at: '@media (max-width: 700px)' });
  // phone layouts should hide the sprite and reclaim the rail together
  assertDeclares(css, '.chat-view', { '--chat-sprite-rail-offset': '0px' }, { at: '@media (max-width: 480px)' });
  assertDeclares(css, '.chat-sprite-layer', { display: 'none' }, { at: '@media (max-width: 480px)' });
  // settings responsiveness must not hide the timeline sprite on laptop widths
  assert.deepEqual(rulesIn(css, '@media (max-width: 1180px)', '.chat-sprite-layer').filter((rule) => declaresProp(rule, (prop, value) => prop === 'display' && value === 'none')).map((rule) => rule.selector), []);
  // The activity dot replaced the disc and the holo: the sprite paints nothing itself,
  // and its states, tones and loops live in chat-sprite-dot.css (renderer-sprite-dot-css.test.js).
  // The sprite must not retain compositor promotion or any disc chrome.
  assert.deepEqual(css.rulesFor('.chat-assistant-sprite').filter((rule) => declaresProp(rule, (prop) => ['will-change', 'border', 'background', 'box-shadow'].includes(prop))).map((rule) => rule.selector), []);
  // no disc tint, streaming promotion or holo selector remains (`.is-streaming` is used by other rules, so this one
  // is scoped to the two sheets that held the sprite's)
  for (const sheet of ['styles/chat-thread.css', 'styles/chat-thread-presets.css']) {
    assert.deepEqual(selectorsOf(css.rulesMatching(/\.is-streaming|data-sprite-state|data-sprite-holo|chat-sprite-holo|chat-assistant-sprite::(?:before|after)/, { sheet })), [], sheet);
  }
  // Ultra-wide no longer widens the composer on its own (row 59 checkpoint 1):
  // the composer shares the pane's measure at every viewport.
  // 2000px breakpoint should keep the context panel width and the supporting blocks
  assertDeclares(css, ':root', { '--context-panel-width': '360px' }, { at: '@media (min-width: 2000px)' });
  assertDeclares(css, '.chat-view .tool-call-block', { width: '100%' }, { at: '@media (min-width: 2000px)' });
  const ultraWide = css.rules.filter((rule) => rule.at.some((cond) => cond.startsWith('@media (min-width: 2000px)')));
  assert.deepEqual(selectorsOf(ultraWide.filter((rule) => declaresProp(rule, (prop) => /^--(composer-width|content-column-width)$/.test(prop)))), [],
    'no viewport-based measure in the ultra-wide block');
  // reasoning row stack and block fill the assistant content lane instead of using a standalone capped width
  assertDeclares(css, '.reasoning-row-stack', { width: '100%', 'max-width': '100%' });
  assertDeclares(css, '.reasoning-row-block', { width: '100%', 'max-width': '100%' });
  // Quiet-timeline overhaul: the always-on accent pseudo-rail was retired —
  // machinery rows rest transparent; the leading status dot carries state and
  // the expanded panel carries a hairline rule instead.
  assertDeclares(css, '.reasoning-row-block::before', { content: 'none' });
  // Quiet-timeline contract: CSS is the sole metric owner so zoom cannot be
  // shadowed by stale inline appearance values.
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => declaresProp(rule, (prop) => /^--thread-rail-(?:width|opacity)$/.test(prop)))), [],
    'retired thread rail tokens should stay removed');
  // default thread dots follow the quiet contract size
  assertDeclares(css, ':root', { '--thread-dot-size': '5px' });
  // subtle thread hit targets should never shrink below 24px
  assertDeclares(css, ':root[data-thread-style="subtle"]', { '--thread-dot-hit-size': '24px' });
  // rows no longer draw a gutter dot; the sprite is the gutter mark
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.chat-row-node-dot/)), []);
  // reasoning row headers should fill available width as one-liner rows
  assertDeclares(css, '.reasoning-row-header', { width: '100%' });
  // tool summaries should truncate on the one-liner row
  assertDeclares(css, '.tool-call-summary', { 'text-overflow': 'ellipsis', 'white-space': 'nowrap' });
});

test('expanded tool details use flat indentation, bounded clamps, and no nested panel chrome', () => {
  const css = appCascade();
  // The JSDOM probe below needs these sheets as text; no assertion matches it.
  const sheetText = (name) => fs.readFileSync(path.join(rootDir, 'styles', name), 'utf8');
  const toolsCss = sheetText('chat-tools.css');
  const detailCss = sheetText('chat-tool-block-v2.css');
  const machineryCss = sheetText('chat-machinery.css');

  assertDeclares(css, ':root', { '--tl-detail-indent': '22px', '--tl-detail-clamp-lines': '14' });
  assertDeclares(css, '#ideChatDock', { '--tl-detail-indent': '18px', '--tl-detail-clamp-lines': '10' });
  assertDeclares(css, '.tool-detail-body', { 'margin-inline-start': 'var(--tl-detail-indent)' });
  assertDeclares(css, '.tool-call-section [data-detail-clamped="true"]', {
    'max-height': /^calc\(var\(--tl-detail-clamp-lines\)/,
    overflow: 'hidden',
  });
  assertDeclares(css, '.tool-call-section [data-detail-clamped="false"]', { 'max-height': 'none', overflow: 'visible' });
  assert.deepEqual(selectorsOf(css.rulesMatching(/\.tool-io-panel\b/)), []);
  assertListDeclares(css, ['.tool-call-input', '.tool-call-output'], { background: 'none', border: 'none', overflow: 'visible' });
  assert.deepEqual(css.values('.tool-call-input', 'overflow-y').filter((value) => value === 'auto'), []);
  assert.deepEqual(css.values('.tool-call-output', 'overflow-y').filter((value) => value === 'auto'), []);

  const dom = new JSDOM(
    `<style>${toolsCss}\n${detailCss}\n${machineryCss}</style>`
      + '<div class="tool-call-section"><pre class="tool-call-output" data-detail-clamped="true">output</pre></div>'
  );
  const output = dom.window.document.querySelector('.tool-call-output');
  assert.equal(dom.window.getComputedStyle(output).overflow, 'hidden');
  output.setAttribute('data-detail-clamped', 'false');
  assert.equal(dom.window.getComputedStyle(output).overflow, 'visible');
  dom.window.close();
});

// Chat width (Appearance > Chat layout). Wide is an explicit, opt-in user
// setting -- distinct from the AUTOMATIC ultra-wide widening that 8df910a0
// deliberately reverted. Row 59 checkpoint 1: the setting is a LINE LENGTH in
// characters of the prose font (68 / 92), and the measure is pane-relative.
test('chat width tokens are a line-length cap resolved once; the measure is pane-relative with a lock hook', () => {
  const css = appCascade();
  const usesToken = (rule, token) => declaresProp(rule, (prop, value) => prop.includes(token) || value.includes(token));

  // Narrow = 68ch; the cap is registered as a <length> so `ch` and the prose-size
  // ratio resolve once at the root, and the timeline and composer read the same px.
  assertDeclares(css, ':root', {
    '--chat-measure-cap-ch': '68',
    '--chat-measure-cap': 'calc(var(--chat-measure-cap-ch) * 1ch * (var(--font-size-prose) / 1em))',
    // The composer follows the transcript's cap unless Wide overrides it below.
    '--composer-measure-cap': 'var(--chat-measure-cap)',
  });
  for (const token of ['--chat-measure-cap', '--composer-measure-cap']) {
    assert.ok(css.atBlocks('@property').some((block) => block.prelude === `@property ${token}`
      && /syntax:\s*"<length>";[^}]*inherits:\s*true;/.test(block.body)), `${token} is a registered inheriting <length>`);
  }
  // The viewport-based measure math is retired.
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => usesToken(rule, '--chat-measure-max') || usesToken(rule, '--chat-measure-fit'))), []);

  assertDeclares(css, ':root[data-chat-width="standard"]', {
    '--chat-measure-cap-ch': '92',
    '--chat-card-max-width': '1100px',
    // User bubbles keep their proportion of the wider measure.
    '--chat-user-bubble-max-width': 'clamp(410px, 49vw, 810px)',
  });
  assert.deepEqual(selectorsOf(css.rulesMatching(/:root\[data-chat-width="standard"\]\s+\.chat-view/)), []);

  // Row 92: Wide (`full`) lifts the cap so the pane formula below resolves to the pane minus its
  // gutter; cards fill the column and user bubbles stay a share of it.
  assertDeclares(css, ':root[data-chat-width="full"]', {
    '--chat-measure-cap-ch': '100000',
    '--chat-card-max-width': '100%',
    '--chat-user-bubble-max-width': 'min(72%, 1200px)',
    // Owner 2026-12-15: in Wide the composer stops at 120ch (92ch read too narrow).
    '--composer-measure-cap': 'calc(120 * 1ch * (var(--font-size-prose) / 1em))',
  });
  assert.deepEqual(css.values(':root[data-chat-width="standard"]', '--composer-measure-cap'), [], 'Standard keeps the composer on the transcript cap');

  // The per-pane measure: min(cap, pane - 2 * gutter), gutter = 3% of the pane (16..40px), never
  // narrower than the avatar rail (the utilities sit in the session bar above the stage and reserve
  // nothing). The
  // geometry itself is gated in headless Chromium by tests/renderer-chat-reading-layout.test.js.
  // Scoped off the Workspace-hosted pane (.chat-pane.ide-chat-dock-body), whose dock tokens must keep applying.
  const pane = '.chat-pane:not(.ide-chat-dock-body)';
  for (const [token, whole, share, cap] of [['--content-column-width', '100cqi', '3cqi', '--chat-measure-cap'], ['--composer-width', '100%', '3%', '--composer-measure-cap']]) {
    const values = css.values(pane, token);
    assert.ok(values.some((value) => value.startsWith(`min(var(${cap}),`)), `${token} honours ${cap}: ${values}`);
    assert.ok(values.some((value) => value.includes(`calc(${whole} - 2 * max(clamp(var(--chat-gutter-min), ${share}, 40px), var(--chat-sprite-rail-offset))`)), `${token} is pane-relative in ${whole}: ${values}`);
  }
  assertDeclares(css, pane, { '--chat-gutter-min': '16px', '--chat-reading-floor': '320px' });
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => usesToken(rule, '--chat-utility-room') || usesToken(rule, '--chat-utility-reserve'))), [],
    'the gutter reserves nothing for the utilities');
  assertDeclares(css, '.chat-view[data-pane-count="2"] .chat-pane', { '--chat-gutter-min': 'var(--space-6)' });
  // The scroller reserves its scrollbar gutter on both edges, so the column centres like the composer.
  assertDeclares(css, '.chat-pane .chat-thread-scroll', { 'scrollbar-gutter': 'stable both-edges' });

  // Nothing derives the measure from the viewport any more: the narrow-window sheets do not touch the tokens.
  // Row 236 W1.6b: the composer and attachment narrow-window rules moved to chat-composer-responsive.css.
  const narrowWindow = loadCascade({ sheets: ['styles/settings-responsive.css', 'styles/chat-composer-responsive.css'] });
  assert.deepEqual(selectorsOf(narrowWindow.rulesMatching((rule) => usesToken(rule, '--content-column-width') || usesToken(rule, '--composer-width'))), []);
  assert.deepEqual(selectorsOf(css.rulesMatching((rule) => rule.sheet === 'styles/chat-media-queries.css' && declaresProp(rule, (prop, value) => (
    prop === '--content-column-width' || prop === '--composer-width' || (prop === '--_thread-col-content' && value.startsWith('min(')))))), []);
});

test('card caps route through --chat-card-max-width and always keep their min(100%) clamp', () => {
  const css = appCascade();
  for (const selector of ['.slash-command-output', '.proactive-suggestion-block', '.interactive-recap-block']) {
    // The min(100%, ...) wrapper is load-bearing: the IDE chat dock re-scopes
    // --content-column-width but NOT --chat-card-max-width, so a bare var()
    // would let cards overflow the dock in wide mode.
    const caps = [...css.values(selector, 'max-width'), ...css.values(selector, 'width')];
    assert.ok(caps.includes('min(100%, var(--chat-card-max-width))'), `${selector} must clamp to min(100%, var(--chat-card-max-width)), has ${JSON.stringify(caps)}`);
    assert.deepEqual(css.rulesFor(selector).filter((rule) => declaresProp(rule, (prop, value) => value.includes('760px'))).map((rule) => rule.selector), [],
      `${selector} should no longer hardcode the measure`);
  }

  // Ultra-wide retunes the token for DEFAULT mode only; at (0,1,0) it loses to
  // the wide block, so Wide keeps 1100px rather than snapping back to 820px.
  assert.ok(css.rules.some((rule) => rule.at.some((cond) => cond.startsWith('@media (min-width: 2000px)'))
    && declaresProp(rule, (prop, value) => prop === '--chat-card-max-width' && value === '820px')));
  // .interactive-card has no base width rule anywhere, so the >=2000px rule
  // stays its only cap and must not be deleted.
  assertDeclares(css, '.chat-view .interactive-card', { 'max-width': 'min(100%, var(--chat-card-max-width))' });
});

test('reasoning panel measure comes from the content column, never its own max-width', () => {
  const css = appCascade();
  const panelRules = css.rulesMatching(/\.reasoning-row-panel(?:-body)?(?![\w-])/);

  for (const rule of panelRules) {
    assert.equal(
      declaresProp(rule, (prop) => prop === 'max-width' || prop === 'max-inline-size'),
      false,
      `${rule.sheet}: ${rule.selector}: reasoning panel width must track the Chat width appearance setting via the content column`
    );
  }

  assert.ok(panelRules.length > 0, 'expected reasoning panel CSS rules to enforce the content-column width contract');
});

test('sprite layer pins to the logical inline start so the rail follows the thread gutter in RTL', () => {
  const css = appCascade();
  const spriteLayerRules = css.rulesFor('.chat-sprite-layer');

  assertDeclares(css, '.chat-sprite-layer', { 'inset-inline-start': '0' });
  assert.deepEqual(
    spriteLayerRules.filter((rule) => declaresProp(rule, (prop) => prop === 'inset')).map((rule) => rule.selector),
    [],
    'the 4-value physical inset pins the sprite rail to the left edge in RTL'
  );
  assert.deepEqual(
    spriteLayerRules.filter((rule) => declaresProp(rule, (prop) => prop === 'left' || prop === 'right')).map((rule) => rule.selector),
    [],
    'the sprite layer must use logical inline properties only'
  );
});

test('a slash command result wraps its long lines instead of scrolling sideways', () => {
  assert.deepEqual(appCascade().values('.slash-command-body', 'white-space'), ['pre-wrap']);
});
