'use strict';

// The sheets for one event (row 277, Wave 5), and the calendar's days and times. All of them are the PC's own clock:
// they are worked out from their parts as if in UTC, so the phone's time zone never moves one.
const { el, button, field, setText, formatClock } = require('../remote-dom');
const {
  card, cardRow, optionRow, switchRow, statusLine, pad,
} = require('../remote-places');
const toggleSwitch = require('../../inventory/toggle-switch');
const { confirmSheet, addNote, grey, sheetOn } = require('./run-parts');

const TITLE_MAX = 200;
const NOTES_MAX = 2000;
const DAY_MINUTES = 1440;

// Minutes on the PC's clock, or null for a day or time that is not filled in.
function minutesOf(day, time = '00:00') {
  const found = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(`${day}T${time}`);
  if (!found) return null;
  const [, year, month, date, hour, minute] = found.map(Number);
  return Date.UTC(year, month - 1, date, hour, minute) / 60000;
}

const dayOf = (minutes) => new Date(minutes * 60000).toISOString().slice(0, 10);
const timeOf = (minutes) => new Date(minutes * 60000).toISOString().slice(11, 16);
const addDays = (day, days) => dayOf(minutesOf(day) + days * DAY_MINUTES);
const weekdayOf = (day) => new Date(minutesOf(day) * 60000).getUTCDay();
const mondayOf = (day) => addDays(day, -((weekdayOf(day) + 6) % 7));

const dateWords = (day, options) => new Date(minutesOf(day) * 60000).toLocaleDateString(globalThis.jennyI18n?.tag?.(), { timeZone: 'UTC', ...options });

// A day of its own, away from any change of the clocks.
function clockWords(stamp) {
  const [hour, minute] = stamp.slice(11).split(':').map(Number);
  return formatClock(new Date(2000, 0, 1, hour, minute).getTime());
}

// The last day an event is on: one that ends at midnight is not on that day.
function lastDayOf({ start, end }) {
  const day = end.slice(0, 10);
  return day > start.slice(0, 10) && end.slice(11) === '00:00' ? addDays(day, -1) : day;
}

// What an event's row says on one of its days.
function timeWords(event, day, jt) {
  const allDay = jt('remote.pwa.calendar.allDay', 'All day');
  if (event.all_day) return allDay;
  const first = event.start.slice(0, 10);
  const last = lastDayOf(event);
  if (first === last) return `${clockWords(event.start)}–${clockWords(event.end)}`;
  if (day === first) return jt('remote.pwa.calendar.from', 'From {time}', { time: clockWords(event.start) });
  if (day === last) return jt('remote.pwa.calendar.until', 'Until {time}', { time: clockWords(event.end) });
  return allDay;
}

const repeatChoices = (jt) => [
  ['none', jt('remote.pwa.calendar.never', 'Does not repeat')],
  ['daily', jt('remote.pwa.calendar.daily', 'Daily')],
  ['weekdays', jt('remote.pwa.calendar.weekdays', 'Weekdays')],
  ['weekly', jt('remote.pwa.calendar.weekly', 'Weekly')],
  ['biweekly', jt('remote.pwa.calendar.biweekly', 'Every two weeks')],
  ['monthly', jt('remote.pwa.calendar.monthly', 'Monthly')],
  ['yearly', jt('remote.pwa.calendar.yearly', 'Yearly')],
];

const phoneDay = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

// An event of a calendar the PC only reads: its facts, and nothing to press.
function factsSheet(screen, event) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const day = (date) => dateWords(date, { weekday: 'short', day: 'numeric', month: 'short' });
  const first = event.start.slice(0, 10);
  const last = lastDayOf(event);
  let when = `${day(first)}, ${timeWords(event, first, jt)}`;
  if (first !== last) {
    when = event.all_day
      ? `${day(first)} – ${day(last)}, ${jt('remote.pwa.calendar.allDay', 'All day')}`
      : `${day(first)}, ${clockWords(event.start)} – ${day(event.end.slice(0, 10))}, ${clockWords(event.end)}`;
  }
  const fact = (text) => (text ? el(doc, 'p', { className: 'rp-note rp-note--block', text }) : null);
  sheetOn(screen, event.title, [
    fact(when),
    fact(event.notes),
    fact(jt('remote.pwa.calendar.followed', 'From a calendar you follow. Change it there.')),
  ]);
}

// A card row that says what is chosen and opens the choices.
function choiceRow(screen, {
  iconName, label, key, choices, value, onPick,
}) {
  const doc = screen.host().ownerDocument;
  const row = cardRow(doc, { iconName, label, data: { key } });
  const said = row.querySelector('.rp-set__v');
  let chosen = value;
  const draw = () => setText(said, choices.find(([id]) => id === chosen)?.[1] || '');
  row.addEventListener('click', () => {
    let sheet = null;
    sheet = sheetOn(screen, label, [card(doc, choices.map(([id, words]) => optionRow(doc, {
      label: words,
      pressed: id === chosen,
      data: { key: `${key.replace('event-', '')}:${id}` },
      onPick: () => { chosen = id; sheet.close(); draw(); onPick(id); },
    })))]);
  });
  draw();
  return row;
}

// The date and time of one end of an event, with the phone's own pickers.
function whenFields(doc, {
  key, legend, dayLabel, timeLabel, jt, day, time,
}) {
  const made = [
    ['date', jt('remote.pwa.schedules.date', 'Date'), dayLabel, day],
    ['time', jt('remote.pwa.schedules.time', 'Time'), timeLabel, time],
  ].map(([type, label, ariaLabel, value]) => {
    const input = field(doc, {
      id: `${key}-${type}`, label, ariaLabel, value, dataset: { key: `${key}-${type}` },
    });
    input.control.setAttribute('type', type);
    return input;
  });
  return {
    nodes: [el(doc, 'h3', { className: 'rp-subhead', text: legend }), pad(doc, [el(doc, 'div', { className: 'rp-when' }, made.map((input) => input.root))])],
    day: made[0].control,
    time: made[1].control,
  };
}

// `event` is null for a new one, which starts on `day`. `only` changes one time of a repeating event; without it every
// time changes, so the fields start from where the event first began.
function openEventEditor(screen, {
  event = null, only = false, day = '', categories,
}) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const [start, end] = event
    ? [only ? event.start : event.first_start, only ? event.end : event.first_end]
    : [`${day}T09:00`, `${day}T10:00`];
  let allDay = event?.all_day === true;
  let repeats = event?.repeats || 'none';
  let category = event?.category || (categories.some((entry) => entry.id === 'default') ? 'default' : categories[0]?.id || '');
  let sheet = null;

  const title = field(doc, {
    id: 'event-title', label: jt('remote.pwa.calendar.name', 'Title'), value: event?.title || '', maxLength: TITLE_MAX, dataset: { key: 'event-title' },
  });
  // An all-day event ends at the midnight after its last day, and the field shows that last day. It has no times, so
  // the ones offered when the switch goes off are those of a new event.
  const from = whenFields(doc, {
    jt, key: 'event-start', legend: jt('remote.pwa.calendar.starts', 'Starts'), day: start.slice(0, 10), time: allDay ? '09:00' : start.slice(11),
    dayLabel: jt('remote.pwa.calendar.startDay', 'Start date'), timeLabel: jt('remote.pwa.calendar.startTime', 'Start time'),
  });
  const to = whenFields(doc, {
    jt, key: 'event-end', legend: jt('remote.pwa.calendar.ends', 'Ends'), day: allDay ? lastDayOf({ start, end }) : end.slice(0, 10), time: allDay ? '10:00' : end.slice(11),
    dayLabel: jt('remote.pwa.calendar.endDay', 'End date'), timeLabel: jt('remote.pwa.calendar.endTime', 'End time'),
  });
  const whole = switchRow(doc, {
    id: 'event-all-day', iconName: 'clock', label: jt('remote.pwa.calendar.allDay', 'All day'), onTap: (on) => { allDay = on; draw(); },
  });
  whole.track.setAttribute('data-key', 'event-all-day');
  const repeatsRow = choiceRow(screen, {
    iconName: 'redo', label: jt('remote.pwa.calendar.repeatsLabel', 'Repeats'), key: 'event-repeats', choices: repeatChoices(jt), value: repeats,
    onPick: (value) => { repeats = value; draw(); },
  });
  const categoryRow = choiceRow(screen, {
    iconName: 'pin', label: jt('remote.pwa.calendar.category', 'Category'), key: 'event-category',
    choices: categories.map((entry) => [entry.id, entry.label]), value: category, onPick: (value) => { category = value; draw(); },
  });
  if (only) {
    grey(repeatsRow, true);
    addNote(doc, repeatsRow, jt('remote.pwa.calendar.everyOnly', 'Change every time to set this.'));
  }
  const notes = field(doc, {
    id: 'event-notes', label: jt('remote.pwa.calendar.notes', 'Notes'), value: event?.notes || '', multiline: true, rows: 3, maxLength: NOTES_MAX, dataset: { key: 'event-notes' },
  });

  const allDayHint = el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.calendar.noTimes', 'An all-day event has no times.') });
  const problem = el(doc, 'p', { className: 'rp-note' });
  const line = statusLine(doc);
  const save = button(doc, { variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), dataset: { key: 'event-save' } });

  const startMinutes = () => minutesOf(from.day.value, from.time.value);
  // The end of what is in the fields, as it is sent: a whole last day ends at the next midnight.
  const endMinutes = () => (allDay ? minutesOf(to.day.value) : minutesOf(to.day.value, to.time.value));

  function values() {
    const begins = allDay ? minutesOf(from.day.value) : startMinutes();
    const ends = endMinutes();
    const stamp = (minutes) => (minutes === null ? '' : `${dayOf(minutes)}T${timeOf(minutes)}`);
    return {
      title: title.control.value.trim(),
      start: stamp(begins),
      end: stamp(ends === null || !allDay ? ends : ends + DAY_MINUTES),
      all_day: allDay,
      notes: notes.control.value,
      repeats,
      category,
    };
  }

  const before = values();

  // One time of a repeating event needs its title and both ends, which the PC would not take from the others.
  function params() {
    const now = values();
    if (!event) return now;
    const known = { event_id: event.event_id, seen_at: event.changed_at };
    if (!only) return { ...known, ...now };
    const changed = ['all_day', 'notes', 'category'].filter((name) => now[name] !== before[name]);
    return {
      ...known, title: now.title, start: now.start, end: now.end, ...Object.fromEntries(changed.map((name) => [name, now[name]])), only: event.start,
    };
  }

  function draw() {
    toggleSwitch.setChecked(whole.track, allDay);
    from.time.disabled = allDay;
    to.time.disabled = allDay;
    allDayHint.hidden = !allDay;
    const now = values();
    const backwards = now.start && now.end && (allDay ? now.end <= now.start : now.end < now.start);
    setText(problem, backwards ? jt('remote.pwa.calendar.backwards', 'It ends before it starts.') : '');
    save.disabled = !now.title || !now.start || !now.end || backwards || (event !== null && JSON.stringify(now) === JSON.stringify(before));
  }

  // Moving the start moves the end by as much. A field half filled in moves nothing.
  let moved = startMinutes();
  function move() {
    const now = startMinutes();
    const ends = minutesOf(to.day.value, to.time.value);
    if (now === null) return;
    if (ends !== null) {
      const next = ends + now - moved;
      to.day.value = dayOf(next);
      to.time.value = timeOf(next);
    }
    moved = now;
  }

  for (const control of [from.day, from.time]) control.addEventListener('input', () => { move(); draw(); });
  for (const control of [title.control, to.day, to.time, notes.control]) control.addEventListener('input', draw);

  save.addEventListener('click', () => {
    void screen.once('event', async () => {
      if (await screen.send(event ? 'calendar.update' : 'calendar.create', params(), { line })) sheet.close();
    }, save);
  });

  const acts = [line, save];
  if (event) {
    const remove = button(doc, { variant: 'danger', label: jt('remote.pwa.manage.delete', 'Delete'), disabled: only, dataset: { key: 'event-delete' } });
    remove.addEventListener('click', () => confirmSheet(screen, {
      title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: event.title }),
      note: event.repeats === 'none' ? '' : jt('remote.pwa.calendar.everyGoes', 'Every time of it goes.'),
      yes: jt('remote.pwa.manage.delete', 'Delete'),
      no: jt('remote.pwa.manage.keep', 'Keep it'),
      keys: ['event-delete-yes', 'event-keep'],
      run: (said) => screen.send('calendar.delete', { event_id: event.event_id }, { line: said }),
      done: () => sheet.close(),
    }));
    acts.push(remove);
    if (only) acts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.calendar.deleteEvery', 'To delete it, choose Every time.') }));
  }

  draw();
  sheet = sheetOn(screen, event ? jt('remote.pwa.calendar.editEvent', 'Edit event') : jt('remote.pwa.calendar.newEvent', 'New event'), [
    pad(doc, [title.root]),
    card(doc, [whole.root]),
    ...from.nodes,
    ...to.nodes,
    allDayHint,
    el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.schedules.pcClock', "This is your PC's clock.") }),
    card(doc, [repeatsRow, categoryRow]),
    pad(doc, [notes.root, problem, ...acts]),
  ]);
}

// What a tap on an event opens: one that repeats asks first which times are meant.
function openEvent(screen, event, categories) {
  const { jt } = screen;
  if (!event.event_id) { factsSheet(screen, event); return; }
  if (event.repeats === 'none') { openEventEditor(screen, { event, categories }); return; }
  const doc = screen.host().ownerDocument;
  let sheet = null;
  const choice = (key, label, only) => optionRow(doc, {
    label, data: { key }, onPick: () => { sheet.close(); openEventEditor(screen, { event, only, categories }); },
  });
  sheet = sheetOn(screen, event.title, [card(doc, [
    choice('only', jt('remote.pwa.calendar.onlyThis', 'Only this time'), true),
    choice('every', jt('remote.pwa.calendar.everyTime', 'Every time'), false),
  ])]);
}

module.exports = {
  openEvent, openEventEditor, timeWords, lastDayOf, addDays, mondayOf, weekdayOf, dateWords, phoneDay,
};
