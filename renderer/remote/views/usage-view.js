'use strict';

// What Jenny used, on a phone with Full control (row 277, G24): totals and model names, never a chat. One read holds
// every range, so choosing another only draws again.
const segmentedControl = require('../../inventory/segmented-control');
const { el, fromHtml } = require('../remote-dom');
const { card, glyph, subhead } = require('../remote-places');
const { createRunScreen } = require('./run-parts');

const WEEKS = 12;
const MODELS_MAX = 8;

const tag = () => globalThis.jennyI18n?.tag?.();
const number = (value, options) => new Intl.NumberFormat(tag(), options).format(value);
const short = (value) => number(value, { notation: 'compact' });
const percent = (share) => number(share, { style: 'percent', maximumFractionDigits: 0 });

// A day's key is a date of the PC's calendar, so it is read as one here, never as a UTC time.
function dayOf(key) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function rangeTabs(doc, jt, value, onPick) {
  const options = [
    { value: '1d', label: jt('remote.pwa.usage.today', 'Today') },
    { value: '7d', label: jt('remote.pwa.usage.week', '7 days') },
    { value: '30d', label: jt('remote.pwa.usage.month', '30 days') },
    { value: 'all', label: jt('remote.pwa.git.all', 'All') },
  ];
  const node = el(doc, 'div', { className: 'rp-filetabs' }, [fromHtml(doc, segmentedControl({
    id: 'usage-range', ariaLabel: jt('remote.pwa.usage.range', 'How far back'), value, options,
  }))]);
  // So the choice keeps focus when the page is drawn again.
  for (const option of node.querySelectorAll('[role="radio"]')) option.setAttribute('data-key', `range:${option.getAttribute('data-value')}`);
  segmentedControl.initSegmentedHandlers(node);
  node.addEventListener('inv-segmented-change', (event) => onPick(event.detail.value));
  return node;
}

// A fact the PC cannot know for this range is left out.
function factCard(doc, range, jt) {
  const facts = [
    ['chat', jt('remote.pwa.usage.replies', 'Replies'), number(range.turns)],
    ['text', jt('remote.pwa.usage.tokens', 'Tokens'), short(range.total_tokens)],
    Number.isFinite(range.tokens_per_second)
      ? ['clock', jt('remote.pwa.usage.perSecond', 'Written per second'), number(range.tokens_per_second, { maximumFractionDigits: 1 })] : null,
    Number.isFinite(range.local_share) ? ['pc', jt('remote.pwa.usage.local', 'Ran on this PC'), percent(range.local_share)] : null,
    ['calendar', jt('remote.pwa.usage.days', 'Days used'), number(range.active_days)],
  ];
  return card(doc, facts.filter(Boolean).map(([iconName, label, value]) => el(doc, 'div', { className: 'rp-set' }, [
    glyph(doc, iconName), el(doc, 'span', { className: 'rp-set__t', text: label }), el(doc, 'span', { className: 'rp-set__v', text: value }),
  ])));
}

function modelRow(doc, model, jt) {
  // The share is of replies, not of the tokens beside it, so the words say which.
  const name = el(doc, 'span', { className: 'rp-set__t', text: model.model }, [
    el(doc, 'span', { className: 'rp-set__note', text: jt('remote.pwa.usage.share', '{share} of replies', { share: percent(model.share) }) }),
  ]);
  const tokens = el(doc, 'span', { className: 'rp-set__v', text: jt('remote.pwa.usage.tokensOf', '{count} tokens', { count: short(model.total_tokens) }) });
  const bar = el(doc, 'span', { className: 'rp-usebar', aria: { hidden: 'true' } });
  bar.style.setProperty('inline-size', `${model.share * 100}%`);
  return el(doc, 'div', { className: 'rp-model' }, [el(doc, 'div', { className: 'rp-model__line' }, [name, tokens]), bar]);
}

// The last weeks as squares, one column a week from Monday, stronger where more was written.
function activity(doc, days, jt) {
  if (!days.length) return [];
  const today = (dayOf(days.at(-1).date).getDay() + 6) % 7;
  const shown = days.slice(-(7 * (WEEKS - 1) + today + 1));
  const most = Math.max(1, ...shown.map((day) => day.total_tokens));
  const level = (day) => (day.turns ? Math.max(1, Math.ceil((4 * day.total_tokens) / most)) : 0);
  const month = (day) => dayOf(day.date).toLocaleDateString(tag(), { month: 'short' });
  const used = number(shown.filter((day) => day.turns).length);
  return [
    subhead(doc, jt('remote.pwa.usage.activity', 'Activity')),
    el(doc, 'div', { className: 'rp-activity' }, [
      el(doc, 'div', {
        className: 'rp-heat', attrs: { role: 'img' }, aria: { label: jt('remote.pwa.usage.activityWords', 'Days used in the last 12 weeks: {count}', { count: used }) },
      }, shown.map((day) => el(doc, 'span', { data: { level: level(day) } }))),
      el(doc, 'div', { className: 'rp-heatmonths', aria: { hidden: 'true' } }, [
        el(doc, 'span', { text: month(shown[0]) }), el(doc, 'span', { text: month(shown.at(-1)) }),
      ]),
    ]),
  ];
}

function draw(doc, data, screen, ui) {
  const { jt } = screen;
  if (!data.ranges.all?.turns) return [el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.usage.empty', 'Nothing counted yet.') })];
  const range = data.ranges[ui.range];
  const models = range.models.slice(0, MODELS_MAX);
  return [
    rangeTabs(doc, jt, ui.range, (value) => { ui.range = value; screen.redraw(); }),
    factCard(doc, range, jt),
    ...(models.length ? [subhead(doc, jt('remote.pwa.usage.models', 'Models')), card(doc, models.map((model) => modelRow(doc, model, jt)))] : []),
    ...activity(doc, data.days, jt),
  ];
}

function createUsageView(deps) {
  const ui = { range: '30d' };
  return createRunScreen({
    operation: 'usage.stats',
    headerOf: (_params, jt) => ({ title: jt('remote.pwa.run.usage', 'Usage') }),
    draw: (doc, data, screen) => draw(doc, data, screen, ui),
  })(deps);
}

module.exports = { createUsageView };
