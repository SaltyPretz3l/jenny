const assert = require('node:assert/strict');
const test = require('node:test');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const sheetOf = (file) => ({ sheet: `styles/${file}` });
const SURFACE_EFFECTS = sheetOf('views-surface-effects.css');
const ARTIFACTS_BASE = sheetOf('views-home-artifacts.css');
const BOARD = sheetOf('views-home-board.css');
const DASHBOARD = sheetOf('views-home-dashboard.css');
const HERO = sheetOf('views-home-hero.css');
const ARTIFACTS = sheetOf('views-artifacts.css');
const SETUP = sheetOf('views-home-setup.css');
const FIELDS = sheetOf('components/inventory-fields.css');
const css = loadCascade({ sheets: [SURFACE_EFFECTS, ARTIFACTS_BASE, BOARD, DASHBOARD, HERO, ARTIFACTS, SETUP, FIELDS].map((entry) => entry.sheet) });

const hasRule = (selector, options) => css.rulesFor(selector, options).length > 0;
const declaredProps = (selector, options) => new Set(css.rulesFor(selector, options).flatMap((rule) => rule.declarations.map(([prop]) => prop)));
const quietEyebrow = 'color-mix(in srgb, var(--text-secondary) 75%, var(--text-primary))';

// Every selector, property and value one sheet itself writes, and its keyframe and font-face blocks, as lines of text.
function sheetText(options) {
  return [
    ...css.rules.filter((rule) => rule.sheet === options.sheet).flatMap((rule) => [rule.selector, ...rule.declarations.map(([prop, value]) => `${prop}: ${value}`)]),
    ...['@keyframes', '@font-face', '@property'].flatMap((name) => css.atBlocks(name)).filter((block) => block.sheet === options.sheet).map((block) => block.body),
  ].join('\n');
}

// A moved rule is a top-level one: the parent sheet keeps its reduced-motion rules for the same selectors.
function assertMovedRule({ focused, parent, selector }) {
  assert.ok(hasRule(selector, { ...focused, at: null }), `${selector} should live in the focused stylesheet`);
  assert.equal(hasRule(selector, { ...parent, at: null }), false, `${selector} should not remain in views-home-artifacts.css`);
}

test('home and artifacts split CSS loads immediately after the base view stylesheet', () => {
  const { sheets } = loadCascade();
  const viewIndex = sheets.indexOf('styles/views-home-artifacts.css');

  assert.notEqual(viewIndex, -1);
  assert.equal(sheets[viewIndex + 1], 'styles/views-surface-effects.css');
  assert.equal(sheets[viewIndex + 2], 'styles/views-home-board.css');
  assert.equal(sheets[viewIndex + 3], 'styles/views-home-dashboard.css');
  // W11 split the hero band out of the dashboard sheet; it loads immediately
  // after it so the two can never disagree about cascade order.
  assert.equal(sheets[viewIndex + 4], 'styles/views-home-hero.css');
  // Row 98's usage stats card styles only its own .us-* classes, so it follows the hero.
  assert.equal(sheets[viewIndex + 5], 'styles/views-home-usage-stats.css');
  // Row 236 W1.6: the calendar's shared tokens sit where they were, at the head of the calendar sheet.
  assert.equal(sheets[viewIndex + 6], 'styles/calendar-tokens.css');
  assert.equal(sheets[viewIndex + 7], 'styles/views-home-calendar.css');
  assert.equal(sheets[viewIndex + 8], 'styles/views-home-calendar-agenda.css');
  assert.equal(sheets[viewIndex + 9], 'styles/views-home-calendar-week.css');
  assert.equal(sheets[viewIndex + 10], 'styles/views-home-calendar-month.css');
  assert.equal(sheets[viewIndex + 11], 'styles/views-home-calendar-form.css');
  assert.equal(sheets[viewIndex + 12], 'styles/views-artifacts.css');
  // Row 236 W1.6b: the inventory field primitives sit where they were, in the setup sheet's place.
  assert.equal(sheets[viewIndex + 13], 'styles/components/inventory-fields.css');
  assert.equal(sheets[viewIndex + 14], 'styles/views-home-setup.css');
  // The two-pane dialog sheets follow the field primitives so their ties with those rules go to them.
  assert.equal(sheets[viewIndex + 15], 'renderer/inventory/inventory-master-detail-dialog.css');
  assert.equal(sheets[viewIndex + 16], 'styles/chat-memory-dialog.css');
  assert.equal(sheets[viewIndex + 17], 'styles/chat-instructions-dialog.css');
  // Row 236 W1.6: the confirm dialog's rules sit where they were, at the tail of the IDE view sheet.
  assert.equal(sheets[viewIndex + 18], 'styles/components/confirm-dialog.css');
  assert.equal(sheets[viewIndex + 19], 'styles/ide-view.css');
});

// Row 236 W1.6 moved rules a boot surface reads out of sheets that turned lazy, into named boot sheets. Each pair
// is (earlier, later) and held at HEAD: a moved block keeps its order against every sheet with a rule that ties
// it on specificity for the same element and property, and against the sheet it left.
const W16_CASCADE_PAIRS = Object.freeze([
  // .cal-chat__row--reminder sets --cal-event-hue on a Chat calendar row that also carries .cal-event--<category>.
  ['styles/chat-calendar-block.css', 'styles/calendar-tokens.css'],
  ['styles/calendar-tokens.css', 'styles/views-home-calendar.css'],
  // .cal-agenda__item--reminder sets --cal-event-hue on an agenda item that also carries .cal-event--<category>.
  ['styles/calendar-tokens.css', 'styles/views-home-calendar-agenda.css'],
  // .ide-confirm-list.ide-confirm-points and the other answers-prompt rules of the same dialog.
  ['styles/chat-composer-menus.css', 'styles/components/confirm-dialog.css'],
  ['styles/components/confirm-dialog.css', 'styles/ide-view.css'],
  // .workbench-health-popover-memory .mm-bar / .mm-legend restyle the meter in the health pill's popover.
  ['styles/workbench-health-popover-card.css', 'styles/model-memory-meter.css'],
  // The meter was the tail of the Models page sheet; .settings-card .settings-group.mstage::before there ties the
  // reduced-motion rule that moved with the meter, and must stay ahead of it.
  ['styles/settings-models-page.css', 'styles/model-memory-meter.css'],
  // The inventory field primitives: scoped (0,2,0) field rules that tie the multiline and :focus rules. Every
  // other pair holds through the pre-W1.1 order test (renderer-startup-css-budget.test.js) and the neighbour below.
  ['styles/views-home-dashboard.css', 'styles/components/inventory-fields.css'],
  ['styles/views-home-hero.css', 'styles/components/inventory-fields.css'],
  ['styles/components/inventory-fields.css', 'renderer/inventory/inventory-master-detail-dialog.css'],
  ['styles/components/inventory-fields.css', 'styles/chat-instructions-dialog.css'],
  ['styles/components/inventory-fields.css', 'styles/settings.css'], // its @import settings-controls.css
  // The composer picker's hint: the picker's own rules (chat-composer-shell-v2.css) come first, as they did.
  ['styles/chat-composer-shell-v2.css', 'styles/composer-model-picker-hint.css'],
  ['styles/composer-model-picker-hint.css', 'styles/settings-api-providers.css'],
]);

// A shared sheet sits right next to the sheet its blocks left, so no other sheet's rule lies between them.
const W16_NEIGHBOURS = Object.freeze([
  ['styles/calendar-tokens.css', 'styles/views-home-calendar.css'],
  ['styles/components/confirm-dialog.css', 'styles/ide-view.css'],
  ['styles/settings-models-page.css', 'styles/model-memory-meter.css'],
  ['styles/components/inventory-fields.css', 'styles/views-home-setup.css'],
  ['styles/composer-model-picker-hint.css', 'styles/settings-api-providers.css'],
]);

test('each moved block keeps its cascade order against its competitors (row 236 W1.6)', () => {
  const order = loadCascade().sheets;
  for (const [earlier, later] of W16_CASCADE_PAIRS) {
    const before = order.indexOf(earlier);
    const after = order.indexOf(later);
    assert.ok(before >= 0 && after >= 0, `${earlier} and ${later} are in the cascade`);
    assert.ok(before < after, `${earlier} loads before ${later}`);
  }
  for (const [earlier, later] of W16_NEIGHBOURS) {
    assert.equal(order.indexOf(later), order.indexOf(earlier) + 1, `${later} follows ${earlier} directly`);
  }
  // Inside settings.css: the composer, hero and attachment narrow-window rules sit right before the sheet they
  // left, and after the attachments popover sheet whose .composer-popover rule they extend.
  const settingsSheets = loadCascade({ sheets: ['styles/settings.css'] }).sheets;
  const shared = settingsSheets.indexOf('styles/chat-composer-responsive.css');
  assert.equal(settingsSheets[shared + 1], 'styles/settings-responsive.css');
  assert.ok(settingsSheets.indexOf('styles/settings-attachments-popover.css') < shared);
});

test('surface effect canvas selectors live in their focused stylesheet', () => {
  for (const selector of [
    '[data-widget-modifier~="reactive-grid"]',
    '[data-widget-modifier~="reactive-grid"] > :not(.widget-reactive-grid-canvas)',
    '.widget-circuit-trace-canvas',
  ]) {
    assertMovedRule({ focused: SURFACE_EFFECTS, parent: ARTIFACTS_BASE, selector });
  }
});

test('home board and open-loop selectors live in their focused stylesheet', () => {
  for (const selector of [
    '.home-body',
    '.home-summary-item',
    '.home-inline-form',
  ]) {
    assertMovedRule({ focused: BOARD, parent: ARTIFACTS_BASE, selector });
  }
});

// Home restyle (2026-08-19): the glass-card language was replaced by "open
// sections" — no card chrome at all, and a two-level depth budget where level 1
// is a SOLID one-step fill + 1px hairline + 8px corners on zoned/interactive
// surfaces only. These assertions replace the former translucent-scrim contract.
test('Home sections carry no card chrome and the depth budget stays at two levels', () => {
  assert.ok(hasRule('.dashboard-card', DASHBOARD), '.dashboard-card should still be styled');
  for (const property of ['border', 'background', 'box-shadow', 'min-height', 'border-radius']) {
    assert.equal(declaredProps('.dashboard-card', DASHBOARD).has(property), false,
      `.dashboard-card should not declare ${property} — sections have no chrome`);
  }
  assertDeclares(css, '.dashboard-card', { padding: '0' }, DASHBOARD); // the grid gap owns section spacing
  // Focus mode still scopes a `.dashboard-card:hover` un-dim rule; what must be
  // gone is the top-level hover-elevation rule.
  assert.equal(
    css.rulesMatching((rule) => rule.selectors.some((selector) => selector.startsWith('.dashboard-card:hover')), DASHBOARD).length,
    0,
    'sections have no hover elevation'
  );

  assertDeclares(css, '.home-panel', { background: 'none' }, BOARD); // .home-panel carries no fill of its own

  // Depth level 1: the full-width Open Loops zone.
  assertDeclares(css, '.home-panel--board', {
    background: 'var(--bg-surface)', // level-1 fill is solid
    border: '1px solid var(--border-default)',
    'border-radius': 'var(--radius-base)',
  }, BOARD);
  assert.equal(declaredProps('.home-panel--board', BOARD).has('box-shadow'), false);
});

test('no gradients, elevation shadows, or side accent bars survive on Home', () => {
  for (const options of [DASHBOARD, HERO, BOARD, ARTIFACTS_BASE]) {
    const relativePath = options.sheet;
    const text = sheetText(options);
    assert.equal(text.includes('linear-gradient'), false, `${relativePath} still has a gradient`);
    assert.equal(text.includes('var(--shadow-'), false, `${relativePath} still has an elevation shadow`);
    assert.equal(css.rules.some((rule) => rule.sheet === relativePath && rule.declarations.some(([prop, value]) => prop === 'border-inline-start' && /^3px/.test(value))), false,
      `${relativePath} still has a side accent bar`);
    assert.doesNotMatch(text, /#[0-9a-f]{3,8}\b/i, `${relativePath} has a raw hex color`);
    assert.doesNotMatch(text, /\brgba?\(/i, `${relativePath} has a raw rgb color`);
    // The support accent is retired from ambient chrome across Home.
    assert.equal(text.includes('var(--home-support-accent)'), false,
      `${relativePath} still paints ambient chrome with the support accent`);
  }
});

test('Home runs one heading system: a sentence-case caption eyebrow plus a hairline rule', () => {
  assertDeclares(css, '.dashboard-card__title', {
    color: quietEyebrow,
    // Type scale 2026-09-28: section labels are caption 12/500, no uppercase or tracking.
    'font-size': 'var(--font-size-caption)',
    'font-weight': '500',
  }, DASHBOARD);
  assert.equal(declaredProps('.dashboard-card__title', DASHBOARD).has('letter-spacing'), false);
  assert.equal(declaredProps('.dashboard-card__title', DASHBOARD).has('text-transform'), false);

  assertDeclares(css, '.dashboard-card__header::after', {
    flex: '1 1 auto',
    height: '1px',
    background: 'color-mix(in srgb, var(--border-default) 70%, transparent)',
  }, DASHBOARD);

  // board headings conform to the eyebrow style
  assertDeclares(css, '.home-panel--board h3', { color: quietEyebrow, 'font-size': 'var(--font-size-caption)' }, BOARD);
  assert.equal(declaredProps('.home-panel--board h3', BOARD).has('text-transform'), false);
});

test('retired Home pill chrome and orphaned base-less rules stay deleted', () => {
  // .home-card-eyebrow is plain text now
  const eyebrow = declaredProps('.home-card-eyebrow', BOARD);
  assert.equal(eyebrow.has('border-radius'), false, '.home-card-eyebrow is plain text now');
  assert.equal([...eyebrow].some((prop) => prop.includes('background')), false);

  // .home-loop-badge is a plain count now
  assert.equal(declaredProps('.home-loop-badge', BOARD).has('border-radius'), false, '.home-loop-badge is a plain count now');
  assertDeclares(css, '.home-loop-badge', { color: 'var(--text-secondary)' }, BOARD);

  assert.equal(hasRule('.home-summary-item.memory-commitment-item--first', BOARD), false,
    'the first open-loop special case is deleted');
  assert.equal(css.rulesMatching((rule) => rule.selector.includes('.home-body::before'), ARTIFACTS_BASE).length, 0,
    'the orphaned .home-body::before overrides have no base rule and are deleted');
});

/* W8-1: the hero ask pill was a full-width band. It now shares the hero row with
 * the repainted chrome, capped narrow and right-aligned, wearing the SAME
 * resting chrome as the titlebar "Go anywhere" palette pill. */
test('the hero ask block is width-capped, right-aligned, and draws ONE rule', () => {
  // chrome and ask share one wrapping row
  assertDeclares(css, '.home-info-strip', { display: 'flex', 'flex-wrap': 'wrap' }, HERO);

  assertDeclares(css, '.home-info-strip__ask', {
    'margin-inline-start': 'auto', // the block sits at the inline end of the hero band
    'max-width': 'clamp(380px, 32vw, 520px)', // compact, not a band
    position: 'relative',
    display: 'flex', // the ask region is the cluster's one flex line
    // flex-START, not center: the field grows DOWNWARD once it is multiline, and
    // centering would drag the page-menu trigger down with it instead of keeping
    // it on the field's first line.
    'align-items': 'flex-start',
  }, HERO);
  // the trigger holds the first line's centerline against a growing field
  assertDeclares(css, '.home-page-menu', { 'min-height': '32px' }, HERO);

  /* RULES OVER BOXES. The capsule is gone: no border, no radius, and no accent
   * wash around the field. The single hairline lives on the field ROW, so it
   * spans the whole block including the send lane rather than tracking the
   * control's own box. */
  assert.ok(hasRule('.home-ask__field-row', HERO), 'the field row exists');
  assertDeclares(css, '.home-ask__field-row', { 'border-bottom': '1px solid var(--border-subtle)' }, HERO); // exactly one rule
  assert.equal(declaredProps('.home-ask__field-row', HERO).has('border-radius'), false, 'a rule is not a capsule');

  const control = '.home-info-strip__ask .inv-text-field--multiline .inv-text-field-control';
  assert.ok(hasRule(control, HERO), 'the control rule is scoped to the multiline field');
  assertDeclares(css, control, {
    border: '0', // the control draws no box of its own
    background: 'transparent', // and no fill at rest
    // F6: the old field was <input> at --font-size-base (12px) against the chat
    // composer's 16px. Type scale 2026-09-28: the ask box is the composer role.
    'font-size': 'var(--font-size-prose)',
  }, HERO);

  // F7: the chip lane is gone with the chip. Nothing reserves a quarter of the
  // typing width any more, and the tokens that declared it are deleted.
  assert.equal(declaredProps(control, HERO).has('padding-inline-end'), false, 'no reserved lane');
  assert.equal(sheetText(HERO).includes('--home-ask-chip-max'), false, 'the chip lane token is gone');
  assert.equal(sheetText(HERO).includes('--home-ask-chip-inset'), false);

  // Under a narrow shell it stacks instead of crowding the clock.
  assert.ok(hasRule('.home-info-strip__ask', { ...HERO, at: '@media (max-width: 720px)' }), 'the narrow-shell block still exists');
});

/* F10 - a LOAD-ORDER TRAP that would have shipped as a live bug.
 * styles/components/inventory-fields.css (row 236 W1.6b; views-home-setup.css before it) ships an UNSCOPED
 * `.inv-text-field--multiline .inv-text-field-control { min-height: 64px;
 * resize: vertical; }` and loads AFTER this sheet at the SAME (0,2,0)
 * specificity. The moment the ask field became multiline, a two-class hero
 * rule would lose the tiebreak and the ask block would render as a 64px
 * user-resizable box. Every hero rule touching this control must be (0,3,0)
 * or higher AND restate the properties it is outranking. */
test('every hero rule on the multiline control outranks the unscoped setup rule', () => {
  // The rule being outranked still exists; if it is ever scoped or removed,
  // revisit this guard rather than letting it drift into passing vacuously.
  assert.ok(hasRule('.inv-text-field--multiline .inv-text-field-control', FIELDS), 'the unscoped multiline rule is still the thing being outranked');
  assertDeclares(css, '.inv-text-field--multiline .inv-text-field-control', { 'min-height': '64px', resize: 'vertical' }, FIELDS);

  // Every hero selector that reaches .inv-text-field-control carries at least
  // three classes. Counting is what makes this non-vacuous: delete one class
  // from the base selector and this fires.
  const selectors = css.rules.filter((rule) => rule.sheet === HERO.sheet)
    .flatMap((rule) => rule.selectors)
    .filter((selector) => selector.includes('.inv-text-field-control'));
  assert.ok(selectors.length >= 3, 'the hero styles the control at all');
  for (const selector of selectors) {
    const classCount = (selector.match(/\.[A-Za-z_-][\w-]*/g) || []).length;
    assert.ok(
      classCount >= 3,
      `"${selector}" is (0,${classCount},0) - it loses the load-order tiebreak to inventory-fields.css`
    );
  }

  // And it restates what it is outranking, explicitly.
  assertDeclares(css, '.home-info-strip__ask .inv-text-field--multiline .inv-text-field-control', {
    'min-height': '22px', // not the setup sheet's 64px
    resize: 'none', // not a user-resizable box in the hero band
    // The 4-line ceiling, past which the field scrolls internally. Nothing is
    // truncated - that was the whole point of dropping maxLength.
    'max-height': 'calc((1.5em * 4) + 4px)',
    'overflow-y': 'auto',
  }, HERO);
});

/* The rule IS the focus signal - the field carries no outline ring, so if the
 * focused hairline is not legible there is no focus indication at all. A bare
 * --accent-a-30 hairline measures under 3:1 on the light palettes, so the
 * accent is BLENDED toward --text-primary (the repo's palette-contrast fix)
 * rather than run at a higher alpha. */
test('the focused ask rule is the focus signal and is blended for contrast', () => {
  // focus-within on the region is what steps the rule; blended toward --text-primary, not a bare low-alpha accent
  assertDeclares(css, '.home-info-strip__ask:focus-within .home-ask__field-row', {
    'border-bottom-color': 'color-mix(in srgb, var(--accent) 55%, var(--text-primary))',
  }, HERO);

  const focused = '.home-info-strip__ask .inv-text-field--multiline .inv-text-field-control:focus';
  const focusVisible = `${focused}-visible`;
  const controlFocusRules = css.rulesFor(focused, HERO).filter((rule) => rule.selectors.includes(focusVisible));
  assert.ok(controlFocusRules.length > 0, 'the focused control has one rule covering :focus AND :focus-visible');
  const declared = (prop, value) => controlFocusRules.some((rule) => rule.declarations.some(([name, got]) => name === prop && got === value));
  assert.ok(declared('outline', 'none'), 'no ring - the rule under the text does the job');
  assert.ok(declared('background', 'transparent'), 'and focus adds no wash');

  // The unscoped :focus rule this has to outrank still exists.
  assert.ok(hasRule('.inv-text-field-control:focus', FIELDS), 'the unscoped focus rule is still there');
});

/* W13 meta row; 2026-10-21 the config chip and its settings panel are gone,
 * so the row carries only the hint and the send button. */
test('the meta row reserves its height and no ask-config rules remain', () => {
  // Reserved at every state, so revealing the hint or the send never shifts Home.
  assertDeclares(css, '.home-ask__meta', {
    'min-height': '20px',
    position: 'relative', // it anchors the absolutely placed hint
  }, HERO);

  assert.equal(css.rulesMatching(/\.home-ask-config|\.home-ask__model|\.home-ask__panel/, HERO).length, 0,
    'the retired config chip and panel leave no rules behind');
});

/* Information is always visible; controls appear on demand. The hint applies
 * only while the field has focus and only until there is something to send;
 * the send button is the reverse. Neither may reserve width at rest - that was
 * the retired config chip's mistake. */
test('the hint and the send button swap in the same slot without reserving a lane', () => {
  assert.ok(hasRule('.home-ask__hint', HERO), 'the hint still has a base rule');
  assertDeclares(css, '.home-ask__hint', {
    position: 'absolute', // the resting state costs no width on the row
    opacity: '0', // hidden at rest
    visibility: 'hidden',
    'pointer-events': 'none',
  }, HERO);

  // focus-within is what reveals it
  assertDeclares(css, '.home-info-strip__ask:focus-within .home-ask__hint', { opacity: '1', visibility: 'visible' }, HERO);

  // Once there is text the hint gives the slot up to the send button.
  assertDeclares(css, '.home-info-strip__ask[data-ask-filled="1"] .home-ask__hint', { visibility: 'hidden' }, HERO);

  assert.ok(hasRule('.home-ask__send', HERO), 'F5 - there is a pointer path to submit');
  assertDeclares(css, '.home-ask__send', {
    'border-radius': 'var(--radius-pill)',
    // blended toward --text-primary: a bare accent fill drops under 4.5:1 on the light palettes
    background: 'color-mix(in srgb, var(--accent) 55%, var(--text-primary))',
    visibility: 'hidden', // hidden until it applies
    'pointer-events': 'none', // and unclickable while hidden
  }, HERO);

  assertDeclares(css, '.home-info-strip__ask[data-ask-filled="1"] .home-ask__send', { visibility: 'visible', 'pointer-events': 'auto' }, HERO);

  // Busy: the send reads as occupied and stops taking clicks, matching the
  // keydown path's in-flight latch.
  assertDeclares(css, '.home-info-strip__ask[data-ask-busy="1"] .home-ask__send', { 'pointer-events': 'none' }, HERO);

  // Reduced motion opts out of the fades rather than out of the reveals.
  assertDeclares(css, '.home-ask__hint', { transition: 'none' }, { ...HERO, at: '@media (prefers-reduced-motion: reduce)' });
});

/* The page menu replaces the two chrome-hosted toggles: one [⋯] trigger in
 * the ask pill's family (same 32px hairline/pill/wash idiom) with flat menu
 * rows, and an active step PAST hover while a mode is on. */
test('the page-menu trigger wears the pill idiom and its rows stay flat', () => {
  assertDeclares(css, '.home-page-menu__trigger', {
    '--btn-min-height': '32px', // same height as the pill
    'min-width': '32px',
    'border-radius': 'var(--radius-pill)', // the pill radius, not a soft rect
    border: '1px solid var(--border-default)', // a hairline at REST, like the pill
    // the same 4% accent wash the pill and palette pill rest on
    background: 'color-mix(in srgb, var(--accent) 4%, transparent)',
  }, HERO);

  const hover = css.rulesFor('.home-page-menu__trigger:hover', HERO).filter((rule) => rule.selectors.includes('.home-page-menu__trigger[aria-expanded="true"]'));
  assert.ok(hover.length > 0, 'one rule covers hover and the expanded state');
  assertDeclares(css, '.home-page-menu__trigger:hover', { 'border-color': 'var(--accent-a-30)', background: 'var(--accent-a-12)' }, HERO);

  // Active must step PAST hover — the resting pill beside it carries a border
  // and a wash of its own, so a subtler tint would read as no state.
  assertDeclares(css, '.home-page-menu__trigger--active', { 'border-color': 'var(--accent-a-50)', background: 'var(--accent-a-20)' }, HERO);

  // The menu host anchors its popover WITHOUT a transform, so it must never
  // need the W11.1 z-index lift; if a transform ever lands here the host has
  // to carry the popover layer itself (the W11.1 transform bug class).
  assertDeclares(css, '.home-page-menu', { position: 'relative' }, HERO);
  if (declaredProps('.home-page-menu', HERO).has('transform')) {
    assertDeclares(css, '.home-page-menu', { 'z-index': 'var(--z-popover)' }, HERO);
  }

  // Rows are flat: no borders/boxes, a soft neutral hover wash only.
  assertDeclares(css, '.home-page-menu__item', { border: '0', background: 'transparent' }, HERO);
  assertDeclares(css, '.home-page-menu__item:hover', { background: 'color-mix(in srgb, var(--text-primary) 7%, transparent)' }, HERO);

  // And the cluster's own gaps survive the move.
  assertDeclares(css, '.home-info-strip', { gap: 'var(--space-5)' }, HERO); // one gap value across the hero row
  assertDeclares(css, '.home-info-strip__ask', { gap: 'var(--space-4)' }, HERO); // pill-to-trigger matches the old toggle scale
});

/* W8-2: the rail pad auto-grows. The widget writes the height; the stylesheet
 * owns the ceiling and the scroll-again behaviour past it. */
test('the scratchpad field declares an auto-grow ceiling and scrolls past it', () => {
  assertDeclares(css, '.dashboard-scratchpad .inv-text-field-control', {
    'max-height': 'var(--home-scratchpad-max-height, 46vh)',
    'overflow-y': 'auto', // past the cap the field scrolls internally
    'min-height': '96px', // the resting floor is unchanged
  }, DASHBOARD);
});

test('artifact review selectors live in their focused stylesheet', () => {
  for (const selector of [
    '.artifacts-detail-panel',
    '.artifact-editor-shell',
    '.artifact-preview-mermaid-host',
  ]) {
    assertMovedRule({ focused: ARTIFACTS, parent: ARTIFACTS_BASE, selector });
  }
});

test('home setup and inventory primitive selectors live in their focused stylesheet', () => {
  for (const selector of [
    '.setup-scene-body',
    '.setup-hub-row',
  ]) {
    assertMovedRule({ focused: SETUP, parent: ARTIFACTS_BASE, selector });
  }

  // The Home setup CARD selectors went with the card itself; only the wizard's
  // focused SCENE chrome remains in this stylesheet.
  assert.equal(css.rulesMatching(/\.home-setup-tile/, SETUP).length, 0, 'the retired card selectors stay deleted');
  assert.equal(css.rulesMatching(/\.home-setup-tile/, ARTIFACTS_BASE).length, 0);
});
