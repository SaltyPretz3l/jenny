'use strict';

// The calendar on a phone with Full control (row 277, Wave 5): an agenda of one week of the PC's days, the current one
// first. calendar-editor.js holds what opens from an event.
const { el, button } = require('../remote-dom');
const { card, roundButton } = require('../remote-places');
const { createRunScreen, runProblem } = require('./run-parts');
const {
  openEvent, openEventEditor, timeWords, lastDayOf, addDays, mondayOf, weekdayOf, dateWords, phoneDay,
} = require('./calendar-editor');
const { dayName } = require('./schedule-editor');

const weekFrom = (week) => ({ start: week, end: addDays(week, 6) });

// Before the first answer the PC's day is not known, so the weeks around the phone's own are asked for too.
function rangeOf({ week }) {
  if (week) return weekFrom(week);
  const monday = mondayOf(phoneDay());
  return { start: addDays(monday, -7), end: addDays(monday, 13) };
}

// The week that is shown changes only once its events are here, so a failed read leaves the screen as it was.
function showWeek(screen, week, node) {
  void screen.once('week', async () => {
    try {
      const answer = await screen.transport.command('calendar.list', weekFrom(week));
      screen.params().week = week;
      screen.say('');
      screen.take(answer);
      screen.redraw();
    } catch (error) {
      screen.say(runProblem(error, screen.jt, screen.words));
    }
  }, node);
}

function weekBar(doc, screen, week, thisWeek) {
  const { jt } = screen;
  const arrow = (key, iconName, label, days) => {
    const node = roundButton(doc, iconName, label, { key });
    node.addEventListener('click', () => showWeek(screen, addDays(week, days), node));
    return node;
  };
  const day = { day: 'numeric', month: 'short' };
  const bar = el(doc, 'div', { className: 'rp-week' }, [
    arrow('earlier', 'back', jt('remote.pwa.calendar.earlier', 'Earlier week'), -7),
    el(doc, 'h2', { className: 'rp-week__label', text: `${dateWords(week, day)} – ${dateWords(addDays(week, 6), day)}` }),
    arrow('later', 'chevRight', jt('remote.pwa.calendar.laterWeek', 'Later week'), 7),
  ]);
  if (week === thisWeek) return [bar];
  const back = button(doc, {
    variant: 'ghost', size: 'sm', className: 'rp-morebtn', label: jt('remote.pwa.calendar.today', 'Today'), dataset: { key: 'today' },
  });
  back.addEventListener('click', () => showWeek(screen, thisWeek, back));
  return [bar, back];
}

function eventRow(doc, screen, data, event, day, index) {
  const { jt } = screen;
  const row = button(doc, {
    plain: true,
    className: 'rp-set rp-event',
    dataset: { key: `event:${day}:${index}` },
    children: [
      el(doc, 'span', { className: 'rp-event__time', text: timeWords(event, day, jt) }),
      el(doc, 'span', { className: 'rp-set__t', text: event.title }),
      el(doc, 'span', { className: 'rp-set__v', text: event.repeats === 'none' ? '' : jt('remote.pwa.calendar.repeats', 'Repeats') }),
    ],
  });
  row.addEventListener('click', () => openEvent(screen, event, data.categories));
  return row;
}

// The events of one day, the all-day ones first and then by time.
function eventsOn(events, day) {
  return events
    .filter((event) => event.start.slice(0, 10) <= day && lastDayOf(event) >= day)
    .sort((left, right) => (right.all_day - left.all_day) || left.start.localeCompare(right.start));
}

function dayParts(doc, screen, data, day) {
  const { jt } = screen;
  const words = jt('remote.pwa.calendar.day', '{weekday} {day}', { weekday: dayName(weekdayOf(day)), day: Number(day.slice(8)) });
  const events = eventsOn(data.events, day);
  return [
    el(doc, 'h3', { className: 'rp-subhead', text: day === data.today ? jt('remote.pwa.calendar.dayToday', '{day}, today', { day: words }) : words }),
    events.length ? card(doc, events.map((event, index) => eventRow(doc, screen, data, event, day, index))) : null,
  ];
}

// The plus in the header, one for each screen so that it is not replaced under a finger.
const pluses = new WeakMap();

function header(doc, screen) {
  const { jt, nav } = screen;
  if (!pluses.has(screen)) {
    const plus = roundButton(doc, 'plus', jt('remote.pwa.calendar.newEvent', 'New event'), { key: 'new-event' });
    plus.addEventListener('click', () => {
      const { week } = screen.params();
      const { today, categories } = screen.data();
      openEventEditor(screen, { day: mondayOf(today) === week ? today : week, categories });
    });
    pluses.set(screen, plus);
  }
  nav.setHeader({ title: jt('remote.pwa.calendar.title', 'Calendar'), trailing: pluses.get(screen) });
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const params = screen.params();
  if (!params.week) params.week = mondayOf(data.today);
  const { week } = params;
  header(doc, screen);
  const days = Array.from({ length: 7 }, (_, index) => addDays(week, index));
  const note = (text) => el(doc, 'p', { className: 'rp-note rp-empty', text });
  return [
    ...weekBar(doc, screen, week, mondayOf(data.today)),
    ...(days.some((day) => eventsOn(data.events, day).length)
      ? days.flatMap((day) => dayParts(doc, screen, data, day))
      : [note(jt('remote.pwa.calendar.empty', 'Nothing this week.'))]),
    data.more ? note(jt('remote.pwa.calendar.more', 'Some events are only on your PC.')) : null,
    data.not_loaded.length ? note(jt('remote.pwa.calendar.notLoaded', 'Not loaded yet: {names}.', { names: data.not_loaded.join(', ') })) : null,
  ];
}

const createCalendarView = createRunScreen({
  operation: 'calendar.list',
  paramsOf: rangeOf,
  draw,
  headerOf: (params, jt) => ({ title: jt('remote.pwa.calendar.title', 'Calendar') }),
  wordsOf: (jt) => ({
    bad_event: () => jt('remote.pwa.calendar.badEvent', 'Check the days and times.'),
    calendar_full: () => jt('remote.pwa.calendar.full', 'The calendar is full. Delete an event first.'),
  }),
});

module.exports = { createCalendarView };
