'use strict';

/* Split view W3-3 -- the composer toolbar fit (owner decision 2026-09-26
 * "B"): collapse the settings into one summary pill when the one-line
 * toolbar would overflow, expand when the width it last needed fits again. */

const test = require('node:test');
const assert = require('node:assert/strict');

const manifest = require('../renderer/shared/stylesheet-manifest');
const { createToolbarFit } = require('../renderer/chat/renderer-composer-toolbar-fit');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const css = loadCascade();
// Rules whose selector or declarations mention the pattern.
const mentioning = (pattern, options) => css.rulesMatching((rule) => pattern.test(rule.selector)
  || rule.declarations.some(([prop, value]) => pattern.test(`${prop}: ${value}`)), options);
// The declarations of every rule for the selector that `test(prop, value)` picks out; the rule must exist.
const declared = (selector, test) => {
  const rules = css.rulesFor(selector);
  assert.ok(rules.length > 0, `missing ${selector}`);
  return rules.flatMap((rule) => rule.declarations).filter(([prop, value]) => test(prop, value));
};

function createRig({ available = 800, needed = 600, host = 'chat' } = {}) {
  const frames = [];
  const applied = [];
  const observers = [];
  const env = { available, needed, host, measures: 0 };
  class FakeResizeObserver {
    constructor(callback) { this.callback = callback; this.targets = []; this.disconnected = false; observers.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.disconnected = true; }
    fire() { this.callback([]); }
  }
  const target = { id: 'toolbar', closest: () => env.host === 'dock' ? {} : null };
  const fit = createToolbarFit({
    target,
    measure: () => { env.measures += 1; return { available: env.available, needed: env.needed }; },
    apply: (compact) => applied.push(compact),
    requestFrame: (callback) => { frames.push(callback); return frames.length; },
    cancelFrame: () => { frames.length = 0; },
    getHost: () => env.host,
    ResizeObserverCtor: FakeResizeObserver,
  });
  function flush() {
    while (frames.length) frames.shift()();
  }
  return { fit, env, frames, applied, observers, flush, target };
}

test('a toolbar that fits stays expanded and applies nothing', () => {
  const { fit, applied, flush, observers, target } = createRig({ available: 800, needed: 600 });
  flush();
  assert.equal(fit.isCompact(), false);
  assert.deepEqual(applied, []);
  assert.deepEqual(observers[0].targets, [target]);
});

test('overflow collapses once; widening past the remembered width expands', () => {
  const { fit, env, applied, flush, observers } = createRig({ available: 500, needed: 640 });
  flush();
  assert.equal(fit.isCompact(), true);
  assert.deepEqual(applied, [true]);

  // While collapsed the content is narrow; `needed` is ignored.
  env.needed = 200;
  env.available = 600;
  observers[0].fire();
  flush();
  assert.equal(fit.isCompact(), true, 'still narrower than the remembered 640');

  env.available = 640;
  env.needed = 640;
  observers[0].fire();
  flush();
  assert.equal(fit.isCompact(), false);
  assert.deepEqual(applied, [true, false]);
});

test('the boundary does not flip-flop: the verify frame re-collapses when a label grew', () => {
  const { fit, env, applied, flush, observers } = createRig({ available: 500, needed: 640 });
  flush();
  env.available = 660;
  env.needed = 700; // the model name got longer while collapsed
  observers[0].fire();
  flush();
  assert.equal(fit.isCompact(), true);
  assert.deepEqual(applied, [true, false, true]);

  // Now 700 is remembered: 680 stays collapsed, no further writes.
  env.available = 680;
  observers[0].fire();
  flush();
  assert.deepEqual(applied, [true, false, true]);
});

test('space reclaimed by compact mode cannot repeatedly trigger expansion', () => {
  const { fit, env, frames, applied, observers, flush } = createRig({ available: 640, needed: 680 });
  frames.shift()();
  assert.equal(fit.isCompact(), true);
  env.available = 710; // hiding the sprite gives the composer 70px back
  flush();
  for (let index = 0; index < 10; index += 1) { observers[0].fire(); flush(); }
  assert.deepEqual(applied, [true]);
  env.available = 750; // enough room even after restoring the sprite gutter
  observers[0].fire();
  frames.shift()();
  assert.equal(fit.isCompact(), false);
  env.available = 680;
  flush();
  assert.deepEqual(applied, [true, false]);
});

test('a window widened in the frame after a collapse is not taken for reclaimed space', () => {
  const { fit, env, frames, applied, flush } = createRig({ available: 500, needed: 680 });
  frames.shift()();
  assert.equal(fit.isCompact(), true);
  env.available = 1200; // 700 to 1455 wide before the verify frame ran
  flush();
  assert.equal(fit.isCompact(), false);
  assert.deepEqual(applied, [true, false]);
});

test('a burst of resizes and rechecks measures once per frame', () => {
  const { fit, env, flush, observers } = createRig({ available: 800, needed: 600 });
  flush();
  const before = env.measures;
  observers[0].fire();
  observers[0].fire();
  fit.recheck();
  fit.recheck();
  flush();
  assert.equal(env.measures, before + 1);
});

test('a hidden toolbar (zero width) decides nothing', () => {
  const { fit, env, applied, flush, observers } = createRig({ available: 500, needed: 640 });
  flush();
  env.available = 0;
  observers[0].fire();
  flush();
  assert.equal(fit.isCompact(), true);
  assert.deepEqual(applied, [true]);
});

test('a toolbar in the dock collapses like the chat view', () => {
  const { fit, env, applied, flush } = createRig({ available: 300, needed: 640, host: 'dock' });
  flush();
  assert.equal(fit.isCompact(), true);
  assert.deepEqual(applied, [true]);
  assert.equal(env.measures, 2, 'one expanded read and one reclaimed-space read');
});

test('a host change forgets the remembered width', () => {
  const { fit, env, frames, applied, flush } = createRig({ available: 500, needed: 640 });
  flush();
  env.host = 'dock';
  env.needed = 550;
  fit.recheck(); // Equal host widths do not trigger a ResizeObserver.
  frames.shift()();
  assert.equal(fit.isCompact(), false, 'forget 640 and expand before measuring the new host');
  assert.deepEqual(applied, [true, false]);
  frames.shift()();
  assert.equal(fit.isCompact(), true, 'the verify frame decides using the new host');
  flush(); // settle the new host's compact width before the next resize
  env.available = env.needed = 550;
  fit.recheck();
  flush();
  assert.equal(fit.isCompact(), false, 'the new remembered width is 550, not 640');
});

test('recheck after a label change collapses an expanded toolbar that now overflows', () => {
  const { fit, env, flush } = createRig({ available: 600, needed: 580 });
  flush();
  env.needed = 620;
  fit.recheck();
  flush();
  assert.equal(fit.isCompact(), true);
});

test('dispose cancels the pending frame and disconnects the observer', () => {
  const { fit, frames, observers, applied, env } = createRig({ available: 500, needed: 640 });
  assert.equal(frames.length, 1, 'the initial evaluation is scheduled, not synchronous');
  fit.dispose();
  assert.equal(frames.length, 0);
  assert.equal(observers[0].disconnected, true);
  fit.recheck();
  assert.equal(frames.length, 0);
  assert.equal(env.measures, 0);
  assert.deepEqual(applied, []);
});

test('CSS: expanded, the settings group is one rail item carrying the break and the summary pill is absent', () => {
  assertDeclares(css, '.composer-settings-group', { display: 'flex', 'margin-inline-end': 'var(--space-3)' });
  assertDeclares(css, '.composer-settings-summary', { display: 'none' });
  assertDeclares(css, '.composer[data-toolbar-compact] .composer-settings-group', { display: 'contents' });
  assertDeclares(css, '.composer[data-toolbar-compact][data-settings-open] .composer-settings-group', { position: 'absolute' });
  assertDeclares(css, '.composer[data-toolbar-compact][data-settings-open] :is(#composerSettingsGroup, .composer-settings-group) > [data-settings-label]:empty', { display: 'none' });
  assert.deepEqual(mentioning(/▾/), [], 'the caret is an SVG span, not a text glyph');
  assert.deepEqual(css.rulesMatching((rule) => rule.selectors.some((selector) => selector.includes('.composer-settings-summary-caret') && selector.includes('aria-expanded'))), [], 'the shared chevron turns itself from the pill\'s aria-expanded');
  const at = (name) => manifest.SHEET_ORDER.indexOf(`styles/${name}`);
  assert.ok(at('chat-composer-shell-v2.css') >= 0, 'the shell sheet is in the cascade');
  assert.equal(at('chat-composer-fit.css'), at('chat-composer-shell-v2.css') + 1, 'imported right after chat-composer-shell-v2.css');
});

test('CSS: folded, the context ring stays on the rail beside the summary pill', () => {
  // Row 230 (owner, 2026-12-12): the folded group used to be display: none, which took the ring with it.
  const GROUP = '.composer[data-toolbar-compact] .composer-settings-group';
  assert.deepEqual(css.values(GROUP, 'display'), ['contents'], 'the folded group lets its slots sit on the rail, not hide whole');
  // Every other slot stays out of the closed rail; the context slot is the one the rule spares.
  const HIDE = '.composer[data-toolbar-compact]:not([data-settings-open]) :is(#composerSettingsGroup, .composer-settings-group) > :not(.composer-context-usage-slot)';
  assertDeclares(css, HIDE, { display: 'none' });
  // The ring's own slot and chip are hidden by no rule that applies while folded and closed.
  const hidesRing = css.rulesMatching((rule) => /data-toolbar-compact/.test(rule.selector)
    && !/data-settings-open/.test(rule.selector)
    && /context-usage|context-ring/.test(rule.selector)
    && rule.declarations.some(([prop, value]) => prop === 'display' && value === 'none'));
  assert.deepEqual(hidesRing, []);
  // The glance opens against the rail, end edge to end edge, so a narrow dock's clip never cuts it (the placement's inline left is beaten by !important).
  const FOLDED = '.composer[data-toolbar-compact]:not([data-settings-open])';
  assertDeclares(css, `${FOLDED} .composer-context-usage-slot`, { flex: 'none', position: 'static' });
  const glance = css.rulesFor(`${FOLDED} .inv-context-glance`).flatMap((rule) => rule.declarations);
  assert.deepEqual(glance.filter(([prop]) => prop === 'inset-inline-start' || prop === 'inset-inline-end'), [['inset-inline-start', 'auto', true], ['inset-inline-end', '0', true]]);
  // The one squeeze with no room (a 320px dock mid-reply): the ring yields there, nowhere else.
  const yields = css.rulesMatching((rule) => /composer-context-usage-slot/.test(rule.selector) && /@container composer/.test(String(rule.at)));
  assert.equal(yields.length, 1);
  assert.deepEqual(yields[0].declarations, [['display', 'none', false]]);
  assert.match(yields[0].selector, /:has\(:is\(\.composer-pause-button, \.composer-stop-button\):not\(\.hidden\)\)/);
  // Open, the group is the absolute settings list again and carries the ring as a row.
  assertDeclares(css, '.composer[data-toolbar-compact][data-settings-open] .composer-settings-group', { display: 'flex' });
});

test('CSS: a chat-view button row stays on one line; the summary label gives way first', () => {
  const TOOLBAR = ':is(.chat-view, .ide-chat-dock-body) .composer';
  // (0,3,0) out-specifies the narrow-window `.chat-view .composer-toolbar { flex-wrap: wrap }`.
  assertDeclares(css, `${TOOLBAR} .composer-toolbar`, { 'flex-wrap': 'nowrap' });
  assertDeclares(css, `${TOOLBAR} .composer-toolbar-left`, { flex: 'none' });
  assertDeclares(css, `${TOOLBAR} .composer-toolbar-right`, { 'min-width': '0' });
  assertDeclares(css, `${TOOLBAR} .composer-rail`, { 'flex-wrap': 'nowrap' });
  // Review P1: expanded items must not shrink, or the summed offsetWidths hide the overflow and the fit never collapses.
  assertDeclares(css, `${TOOLBAR}:not([data-toolbar-compact]) :is(.composer-rail, .composer-settings-group) > *`, { 'flex-shrink': '0' });
  assertDeclares(css, '.composer[data-toolbar-compact] .composer-rail > :is(.composer-send, .composer-stop-button, .composer-pause-button)', { flex: 'none' });
  // Gate F3 (2026-09-27): an overflowing rail spills past its end edge, never back over Attach and Commands.
  assertDeclares(css, `${TOOLBAR} .composer-toolbar-right`, { 'justify-content': 'safe flex-end' });
  // Row 192: Queue is Send's size at every width, so the compact arrow override is gone.
  // chat-composer.css still styles Queue, so the sheet this test is about keeps its file scope; no sheet may bring the compact override back.
  assert.deepEqual(mentioning(/composer-send-queue/, { sheet: 'chat-composer-fit.css' }), []);
  assert.deepEqual(css.rulesMatching((rule) => /data-toolbar-compact/.test(rule.selector) && /composer-send-queue/.test(rule.selector)), []);
  assertDeclares(css, '.composer[data-toolbar-compact] .composer-settings-summary', { 'min-width': '0' });
  assertDeclares(css, '.composer[data-toolbar-compact] .composer-settings-summary .inv-chip-label', { 'min-width': '0', 'text-overflow': 'ellipsis' });
  assertDeclares(css, '.composer-settings-summary-caret', { flex: 'none' });
  assertDeclares(css, '.composer-settings-summary-mode-icon', { flex: 'none' });
  assertDeclares(css, '.chat-view .composer-toolbar', { 'flex-wrap': 'wrap' }); // the rule this out-specifies still exists (update this pin if it goes)
});

test('CSS: the open group is a settings list with in-place sub-menus', () => {
  const G = '.composer[data-toolbar-compact][data-settings-open] :is(#composerSettingsGroup, .composer-settings-group)';
  assertDeclares(css, '.composer[data-toolbar-compact][data-settings-open] .composer-settings-group', {
    width: 'min(280px, var(--settings-max-inline, 280px))',
    'max-block-size': 'var(--settings-max-block, none)',
    'overflow-y': 'auto',
  });
  assertDeclares(css, `${G} > [data-settings-label]`, { 'min-height': '36px', position: 'static' });
  assertDeclares(css, `${G} .inv-popover`, { bottom: '0', 'min-width': '100%', 'min-height': '100%' });
  assertDeclares(css, '.composer-run-mode-segments.inv-segmented', { display: 'none' }); // segments exist only inside the open list
  assertDeclares(css, `${G} .composer-run-mode-chip`, { display: 'none' });
  // Astra review P2: translated segments wrap under the label and may shrink; their labels break, never clip.
  assertDeclares(css, `${G} > .composer-run-mode-slot`, { 'flex-wrap': 'wrap' });
  assertDeclares(css, `${G} .composer-run-mode-segments.inv-segmented`, { 'min-width': '0', 'max-width': '100%' });
  // The shared control's nowrap, ellipsis and 18ch cap are lifted for these options: a label wraps, never clips.
  assertDeclares(css, '.composer-run-mode-segments .inv-segmented-option', { 'white-space': 'normal', overflow: 'visible', 'text-overflow': 'clip', 'max-width': 'none' });
  // Gate F4 (2026-09-27): a label wraps only between words (no break-word, no zero floor);
  // segments that still do not fit stack whole.
  assert.deepEqual(declared('.composer-run-mode-segments .inv-segmented-option', (prop, value) => prop === 'overflow-wrap' || prop === 'word-break' || (prop === 'min-width' && value === '0')), []);
  assertDeclares(css, '.composer-run-mode-segments .inv-segmented-option', { flex: '1 1 0' }); // even shares, floored at the longest word
  assertDeclares(css, `${G} .composer-run-mode-segments.inv-segmented`, { 'flex-wrap': 'wrap' });
  // The private option, selection and hover styling is gone: the shared control paints them.
  assert.deepEqual(css.rulesMatching(/composer-run-mode-segment(?!s)/).map((rule) => rule.selector), []);
  assertDeclares(css, '.inv-usage-bar', { display: 'none' }); // bar and percent stay off the toolbar
  assertDeclares(css, '.inv-context-ring-percent', { display: 'none' });
  // Review P3s: a General project stays muted (out-specifies the chip stripping); bar, then percent, then chevron.
  assertDeclares(css, `${G} > [data-settings-label] .inv-chip.composer-project-pill--general:not(.inv-popover *)`, { color: 'var(--text-muted)' });
  assertDeclares(css, `${G} .inv-context-ring .inv-chip-label`, { order: '1' });
  assertDeclares(css, `${G} > [data-settings-label] .inv-chip[aria-haspopup]:not(.inv-popover *)::after`, { order: '2' });
});


/* Gate F3 (2026-09-27): Stop, Pause and the queue label appear with a reply
 * without resizing the toolbar, so the ResizeObserver never saw them; an
 * expanded row overflowed while streaming. Their changes recheck the fit;
 * a change elsewhere in the group (the context ring re-rendering) does not. */
test('a change on the rail\'s own buttons rechecks the fit; a context slot change does not', async (t) => {
  const { JSDOM } = require('jsdom');
  const { createComposerSettingsFit } = require('../renderer/chat/renderer-pane-composer-rail');
  const dom = new JSDOM('<div class="chat-pane"><div class="composer"><div class="composer-toolbar"><div class="composer-toolbar-left"></div>'
    + '<div class="composer-toolbar-right composer-rail"><div class="composer-settings-group" id="group">'
    + '<div class="composer-model-pill-slot"><button type="button" class="inv-chip" data-inv-chip="composer-model"><span class="inv-chip-label">m</span></button></div>'
    + '<div class="composer-context-usage-slot" id="context"></div></div>'
    + '<button type="button" class="composer-stop-button hidden" id="stop"></button><button type="button" class="composer-send" id="send">↑</button>'
    + '</div></div></div></div>');
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const frames = [];
  let measures = 0;
  const settings = createComposerSettingsFit({
    groupEl: doc.getElementById('group'),
    documentRef: doc,
    deps: {
      toolbarFit: require('../renderer/chat/renderer-composer-toolbar-fit'),
      chip: require('../renderer/inventory/chip'),
      measure: () => { measures += 1; return { available: 900, needed: 600 }; },
      requestFrame: (callback) => { frames.push(callback); return frames.length; },
      cancelFrame() {},
      ResizeObserverCtor: null,
    },
  });
  t.after(() => settings.dispose());
  const settle = async () => { await new Promise((resolve) => setImmediate(resolve)); while (frames.length) frames.shift()(); };
  await settle();
  const base = measures;
  doc.getElementById('context').innerHTML = '<button type="button" class="inv-chip">64%</button>';
  await settle();
  assert.equal(measures, base, 'the context ring re-rendering measures nothing');
  doc.getElementById('stop').classList.remove('hidden');
  await settle();
  assert.equal(measures, base + 1, 'Stop appearing rechecks');
  doc.getElementById('send').textContent = 'Queue — runs in Auto';
  await settle();
  assert.equal(measures, base + 2, 'the queue label rechecks');
  doc.getElementById('stop').insertAdjacentHTML('beforebegin', '<button type="button" class="composer-pause-button"></button>');
  await settle();
  assert.equal(measures, base + 3, 'Pause mounting rechecks');
});

test('flush() settles a pending resize in the same task, so a caller can measure the result', () => {
  const { fit, env, frames, applied, flush, observers } = createRig({ available: 800, needed: 600 });
  flush();
  env.available = 500;
  observers[0].fire();
  assert.equal(frames.length, 1, 'the resize waits for a frame');
  fit.flush();
  assert.equal(fit.isCompact(), true, 'flush collapsed it now');
  assert.deepEqual(applied, [true]);
  fit.dispose();
  env.available = 900;
  fit.flush();
  assert.deepEqual(applied, [true], 'a disposed fit ignores flush');
});
