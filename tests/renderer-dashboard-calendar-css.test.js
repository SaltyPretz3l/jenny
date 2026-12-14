const test = require('node:test');
const assert = require('node:assert/strict');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

const FILES = [
  'styles/views-home-calendar.css',
  'styles/views-home-calendar-agenda.css',
  'styles/views-home-calendar-week.css',
  'styles/views-home-calendar-month.css',
  'styles/views-home-calendar-form.css',
  // Row 236 W1.6: the shell's tokens and category hues, which the Chat calendar block reads too.
  'styles/calendar-tokens.css',
];
const css = loadCascade({ sheets: FILES });

const [BASE, AGENDA, WEEK, MONTH] = FILES.map((sheet) => ({ sheet }));
const hasSelector = (pattern, options) => css.rulesMatching(pattern, options).length > 0;
// Whether some rule of the sheet declares the property with a value the test accepts.
const declaresAnywhere = (options, prop, accept) => css.rules.some((rule) => rule.sheet === options.sheet
  && rule.declarations.some(([name, value]) => name === prop && accept.test(value)));

test('calendar styles contain no accent side bars, raw colors, or literal motion durations', () => {
  const rules = css.rules.filter((rule) => FILES.includes(rule.sheet));
  const declarations = rules.flatMap((rule) => rule.declarations);
  // Keyframe and font-face bodies are not parsed into rules, so their text is read as one.
  const values = [
    ...declarations.map(([prop, value]) => `${prop}: ${value}`),
    ...['@keyframes', '@font-face', '@property'].flatMap((name) => css.atBlocks(name)).filter((block) => FILES.includes(block.sheet)).map((block) => block.body),
  ].join('\n');
  assert.equal(declarations.some(([prop, value]) => prop === 'border-inline-start' && /^3px/.test(value)), false);
  assert.doesNotMatch(values, /#[0-9a-f]{3,8}\b/i);
  assert.doesNotMatch(values, /rgba?\(/i);
  assert.doesNotMatch(values, /\b\d+(?:\.\d+)?ms\b/);
});

test('calendar shell, agenda, week, and month retain their load-bearing contracts', () => {
  assertDeclares(css, '.dashboard-card[data-widget-id="calendar"] .dashboard-card__header', { display: 'none' }, BASE);
  assert.ok(hasSelector(/./, { ...BASE, at: '@container (max-width: 720px)' }), 'the 720px container query has rules');
  assert.ok(hasSelector(/\.cal-agenda__list::before/, AGENDA));
  assert.ok(declaresAnywhere(AGENDA, 'inset-inline-start', /^64px$/));
  assert.ok(declaresAnywhere(WEEK, 'grid-template-columns', /^44px repeat\(7/));
  assert.ok(declaresAnywhere(WEEK, 'height', /^1440px$/));
  assertDeclares(css, '.cal-week__allday-cell', { position: 'relative' }, WEEK);
  assert.ok(hasSelector(/\.cal-week__allday-pop/, WEEK));
  assert.ok(hasSelector(/\.cal-month__event-dot/, MONTH));
  assert.deepEqual(css.values('.cal-month__scroll', 'border-radius', MONTH), []);
});

test('the Daybook week strip and reminder rows are styled from palette tokens only', () => {
  // Week strip lives in the agenda card's stylesheet, next to what it leads.
  assertDeclares(css, '.cal-week-strip', { 'grid-template-columns': /^repeat\(7/ }, AGENDA);
  assert.ok(hasSelector(/\.cal-week-strip__day--today/, AGENDA));
  assertDeclares(css, '.cal-week-strip__dot', { background: /^var\(--cal-event-hue/ }, AGENDA);
  // Reminder rows read as their own kind: a violet-family palette accent, not
  // a category hue and not a hard-coded color.
  assertDeclares(css, '.cal-agenda__item--reminder', { '--cal-event-hue': 'var(--accent-strong)' }, AGENDA);
  assert.ok(hasSelector(/\.cal-agenda__standing/, AGENDA));
  // Weekend styling is CLASS-driven on both grids, so the Sunday-first column
  // order is decided in JS and the CSS follows for free (no nth-child anchors).
  assert.equal(hasSelector(/nth-child/, MONTH), false);
  assert.equal(hasSelector(/nth-child/, WEEK), false);
  assert.ok(hasSelector(/\.cal-month__weekday--weekend/, MONTH));
  assert.ok(hasSelector(/\.cal-month__cell--weekend/, MONTH));
});
