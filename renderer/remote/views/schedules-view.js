'use strict';

// Reminders and Jenny's scheduled checks (row 277, G13): held checks first, then her checks, then plain reminders.
const { el, button, fromHtml, formatClock } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, optionRow, statusLine, glyph,
} = require('../remote-places');
const toggleSwitch = require('../../inventory/toggle-switch');
const { createRunScreen, addNote, grey } = require('./run-parts');
const {
  openScheduleEditor, everyWords, dayName, checksOffWords,
} = require('./schedule-editor');

const dateWords = (date) => date.toLocaleDateString(globalThis.jennyI18n?.tag?.(), { day: 'numeric', month: 'short' });
const midnight = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

// Monday first, as the editor's days are.
function daysWords(weekdays, time, jt) {
  const days = [...weekdays].sort((left, right) => ((left + 6) % 7) - ((right + 6) % 7));
  if (!days.length || days.length === 7) return jt('remote.pwa.schedules.daily', 'Every day at {time}', { time });
  const set = days.join();
  if (set === '1,2,3,4,5') return jt('remote.pwa.schedules.weekdays', 'Weekdays at {time}', { time });
  if (set === '6,0') return jt('remote.pwa.schedules.weekends', 'Weekends at {time}', { time });
  return jt('remote.pwa.schedules.days', '{days} at {time}', { days: days.map((day) => dayName(day)).join(', '), time });
}

// Both are the PC's clock, `2026-11-02T08:00` and `2026-11-02`, as the rest of a schedule is.
function nextWords(next, today, jt) {
  const at = new Date(next);
  const time = formatClock(at.getTime());
  const ahead = Math.round((midnight(at) - midnight(new Date(`${today}T00:00`))) / 86400000);
  if (ahead === 0) return jt('remote.pwa.schedules.nextToday', 'next today at {time}', { time });
  if (ahead === 1) return jt('remote.pwa.schedules.nextTomorrow', 'next tomorrow at {time}', { time });
  const day = ahead > 1 && ahead < 7 ? dayName(at.getDay()) : dateWords(at);
  return jt('remote.pwa.schedules.nextOn', 'next {day} at {time}', { day, time });
}

// With a next time the date of a one-off would be said twice.
function cadenceWords(cadence, hasNext, jt) {
  if (cadence.type === 'interval_minutes') return everyWords(cadence.interval_minutes, jt);
  if (cadence.type === 'once_at') {
    if (hasNext) return jt('remote.pwa.schedules.once', 'Once');
    const at = new Date(cadence.once_at);
    return jt('remote.pwa.schedules.onceOn', 'Once on {date} at {time}', { date: dateWords(at), time: formatClock(at.getTime()) });
  }
  const [hours, minutes] = cadence.daily_at.split(':').map(Number);
  return daysWords(cadence.weekdays || [], formatClock(new Date(2000, 0, 1, hours, minutes).getTime()), jt);
}

function whenWords({ cadence, next_at: nextAt }, today, jt) {
  const next = nextAt ? nextWords(nextAt, today, jt) : '';
  return [cadenceWords(cadence, Boolean(next), jt), next].filter(Boolean).join(' · ');
}

function heldWords(reason, jt) {
  if (reason === 'model_too_small') return jt('remote.pwa.schedules.heldSmall', 'The model in use is too small for this check.');
  if (reason === 'model_unavailable') return jt('remote.pwa.schedules.heldNoModel', 'No model is ready to run this check.');
  return jt('remote.pwa.schedules.heldWaiting', 'It is due and waiting to run.');
}

function openEditor(doc, screen, data, kind, schedule = null) {
  openScheduleEditor(doc, screen.host(), {
    jt: screen.jt,
    kind,
    schedule,
    can: data.can_add_check,
    onSave: (params, line) => (schedule
      ? screen.send('schedules.update', { id: schedule.id, ...params }, { line })
      : screen.send('schedules.create', params, { line })),
    onDelete: (line) => screen.send('schedules.delete', { id: schedule.id }, { line }),
  });
}

function openHeld(doc, screen, data, row) {
  const { jt } = screen;
  const line = statusLine(doc);
  let sheet = null;
  const answer = (operation) => screen.once('held', async () => {
    const done = await screen.send(operation, { id: row.id }, { line });
    // After a refusal the check may no longer be waiting, so the list is read again.
    if (done) sheet.close(); else void screen.reload();
  });
  const choice = (key, label, onPick) => optionRow(doc, { label, data: { key }, onPick });
  sheet = openSheet(doc, screen.host(), {
    title: row.label,
    children: [
      el(doc, 'p', { className: 'rp-note rp-note--block', text: heldWords(row.held, jt) }),
      card(doc, [
        choice('held-run', jt('remote.pwa.schedules.runAnyway', 'Run it anyway'), () => { void answer('schedules.run_held'); }),
        choice('held-skip', jt('remote.pwa.schedules.skip', 'Skip this time'), () => { void answer('schedules.skip_held'); }),
        choice('held-edit', jt('remote.pwa.schedules.edit', 'Edit'), () => { sheet.close(); openEditor(doc, screen, data, row.kind, row); }),
      ]),
      line,
    ],
  });
}

// Two controls on one line: the words open it, the switch turns it on and off.
function scheduleLine(doc, screen, data, row) {
  const { jt } = screen;
  const open = button(doc, {
    plain: true,
    className: 'rp-sched__open',
    dataset: { key: `open-${row.id}` },
    children: [
      glyph(doc, row.kind === 'check' ? 'clock' : 'bell'),
      el(doc, 'span', { className: 'rp-set__t', text: row.label }, [el(doc, 'span', { className: 'rp-set__note', text: whenWords(row, data.today, jt) })]),
    ],
  });
  open.addEventListener('click', () => {
    if (row.held) openHeld(doc, screen, data, row); else openEditor(doc, screen, data, row.kind, row);
  });

  const toggle = fromHtml(doc, toggleSwitch.toggleSwitch({
    bare: true, checked: row.on, disabled: row.kind === 'check' && !data.can_add_check, className: 'rp-alerts rp-sched__switch',
  }));
  const track = toggle.querySelector('[role="switch"]');
  track.setAttribute('aria-label', row.label);
  track.setAttribute('data-key', `on-${row.id}`);
  // It moves when the screen is read again, so only after the PC has answered.
  track.addEventListener('click', () => {
    void screen.once(`on:${row.id}`, () => screen.send('schedules.update', { id: row.id, on: !row.on }), track);
  });
  return el(doc, 'div', { className: 'rp-set' }, [open, toggle]);
}

function newCard(doc, screen, data) {
  const { jt } = screen;
  const rows = [
    ['reminder', jt('remote.pwa.schedules.newReminder', 'New reminder')],
    ['check', jt('remote.pwa.schedules.newCheck', 'New check for Jenny')],
  ].map(([kind, label]) => {
    const row = cardRow(doc, { iconName: 'plus', label, data: { key: `new-${kind}` } });
    row.addEventListener('click', () => openEditor(doc, screen, data, kind));
    if (kind === 'check' && !data.can_add_check) {
      grey(row, true);
      addNote(doc, row, checksOffWords(jt));
    }
    return row;
  });
  return card(doc, rows);
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const all = data.schedules;
  const section = (title, rows) => (rows.length ? [
    el(doc, 'h2', { className: 'rp-subhead', text: title }),
    card(doc, rows.map((row) => scheduleLine(doc, screen, data, row))),
  ] : []);
  return [
    ...section(jt('remote.pwa.schedules.waiting', 'Waiting for you'), all.filter((row) => row.held)),
    ...section(jt('remote.pwa.schedules.jennyDoes', 'Jenny does'), all.filter((row) => !row.held && row.kind === 'check')),
    ...section(jt('remote.pwa.schedules.reminders', 'Reminders'), all.filter((row) => !row.held && row.kind !== 'check')),
    all.length ? null : el(doc, 'p', { className: 'rp-note rp-empty', text: jt('remote.pwa.schedules.empty', 'Nothing is scheduled.') }),
    newCard(doc, screen, data),
  ];
}

const createSchedulesView = createRunScreen({
  operation: 'schedules.list',
  draw,
  wordsOf: (jt) => ({
    bad_schedule: () => jt('remote.pwa.schedules.badTime', 'That time has passed or is not valid.'),
    too_many_schedules: () => jt('remote.pwa.schedules.tooMany', 'There is room for 50 schedules. Delete one first.'),
    checks_off: () => checksOffWords(jt),
    not_held: () => jt('remote.pwa.schedules.notHeld', 'It is not waiting any more.'),
    still_waiting: () => jt('remote.pwa.schedules.stillWaiting', 'Jenny still cannot run it. She keeps it.'),
  }),
});

module.exports = { createSchedulesView };
