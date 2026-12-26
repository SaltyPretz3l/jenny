'use strict';

// The sheet that makes or changes one reminder or check (row 277, G13). The date, the time and the days are the PC's
// own clock, and the PC decides whether a time is still ahead: this phone may be in another time zone.
const { el, button, field } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, optionRow, statusLine, pad,
} = require('../remote-places');

const PLAIN_INTERVALS = [5, 15, 30, 60, 120, 240, 480, 720, 1440, 10080];
const CHECK_MIN_MINUTES = 30;
const MONDAY_FIRST = [1, 2, 3, 4, 5, 6, 0];

// 1 January 2024 was a Monday; 0 is Sunday.
const dayName = (day, width = 'short') => new Date(2024, 0, 1 + ((day + 6) % 7)).toLocaleDateString(globalThis.jennyI18n?.tag?.(), { weekday: width });

function everyWords(minutes, jt) {
  if (minutes === 60) return jt('remote.pwa.schedules.everyHour', 'Every hour');
  if (minutes === 1440) return jt('remote.pwa.schedules.everyDay', 'Every day');
  if (minutes === 10080) return jt('remote.pwa.schedules.everyWeek', 'Every week');
  if (minutes % 60 === 0) return jt('remote.pwa.schedules.everyHours', 'Every {count} hours', { count: minutes / 60 });
  return jt('remote.pwa.schedules.everyMinutes', 'Every {count} minutes', { count: minutes });
}

const checksOffWords = (jt) => jt('remote.pwa.schedules.checksOff', "Jenny's own checks are off on your PC.");

// The text field with the phone's own date or time picker.
function picker(doc, type, id, label, value) {
  const made = field(doc, { id, label, value });
  made.control.setAttribute('type', type);
  made.control.setAttribute('data-key', id);
  return made;
}

// `schedule` is null for a new one. `can` is whether the PC allows changing checks. `onSave(params, line)` and
// `onDelete(line)` answer null after saying a refusal in `line`; the sheet then stays as it is.
function openScheduleEditor(doc, host, {
  jt, kind, schedule = null, can, onSave, onDelete,
}) {
  const check = kind === 'check';
  const cadence = schedule?.cadence || {};
  let mode = cadence.type || 'once_at';
  let every = cadence.interval_minutes || 0;
  const days = new Set(cadence.weekdays || []);
  let sending = false;

  const name = field(doc, { id: 'schedule-name', label: jt('remote.pwa.manage.name', 'Name'), value: schedule?.label || '', maxLength: 200 });
  const words = field(doc, {
    id: 'schedule-words',
    label: check ? jt('remote.pwa.schedules.whatToDo', 'What should Jenny do?') : jt('remote.pwa.schedules.note', 'Note'),
    value: schedule?.words || '',
    multiline: true,
    rows: check ? 4 : 2,
    maxLength: 4000,
  });
  name.control.setAttribute('data-key', 'schedule-name');
  words.control.setAttribute('data-key', 'schedule-words');

  const [onceDay = '', onceClock = ''] = String(cadence.once_at || '').split('T');
  const date = picker(doc, 'date', 'schedule-date', jt('remote.pwa.schedules.date', 'Date'), onceDay);
  const time = picker(doc, 'time', 'schedule-time', jt('remote.pwa.schedules.time', 'Time'), onceClock);
  const at = picker(doc, 'time', 'schedule-at', jt('remote.pwa.schedules.time', 'Time'), cadence.daily_at || '');
  const pcClock = () => el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.schedules.pcClock', "This is your PC's clock.") });

  const modes = [
    ['once_at', jt('remote.pwa.schedules.once', 'Once')],
    ['daily_at', jt('remote.pwa.schedules.onDays', 'On days')],
    ['interval_minutes', jt('remote.pwa.schedules.everySoOften', 'Every so often')],
  ].map(([value, label]) => [value, optionRow(doc, {
    label, pressed: false, data: { key: `mode-${value}` }, onPick: () => { mode = value; draw(); },
  })]);

  const dayButtons = MONDAY_FIRST.map((day) => {
    const node = button(doc, {
      plain: true, className: 'rp-sched__day', label: dayName(day), ariaLabel: dayName(day, 'long'), ariaPressed: days.has(day), dataset: { key: `day-${day}` },
    });
    node.addEventListener('click', () => {
      if (!days.delete(day)) days.add(day);
      node.setAttribute('aria-pressed', String(days.has(day)));
      draw();
    });
    return node;
  });

  // One the PC already has that is none of the plain ones stays as its own choice.
  const intervals = [...new Set([...PLAIN_INTERVALS.filter((minutes) => !check || minutes >= CHECK_MIN_MINUTES), ...(every ? [every] : [])])]
    .sort((left, right) => left - right)
    .map((minutes) => [minutes, optionRow(doc, {
      label: everyWords(minutes, jt), pressed: false, data: { key: `every-${minutes}` }, onPick: () => { every = minutes; draw(); },
    })]);

  const groups = {
    once_at: pad(doc, [date.root, time.root, pcClock()]),
    daily_at: pad(doc, [
      at.root,
      el(doc, 'div', { className: 'rp-sched__days' }, dayButtons),
      el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.schedules.noDays', 'No day pressed means every day.') }),
      pcClock(),
    ]),
    interval_minutes: el(doc, 'div', {}, [card(doc, intervals.map(([, row]) => row))]),
  };

  function chosenCadence() {
    if (mode === 'once_at') {
      return date.control.value && time.control.value ? { type: mode, once_at: `${date.control.value}T${time.control.value}` } : null;
    }
    if (mode === 'daily_at') return at.control.value ? { type: mode, daily_at: at.control.value, weekdays: [...days].sort() } : null;
    return every ? { type: mode, interval_minutes: every } : null;
  }

  const values = () => ({ label: name.control.value.trim(), words: words.control.value.trim(), cadence: chosenCadence() });
  const before = values();

  // A new one is sent whole; an existing one only where it differs from how the sheet opened.
  function changes() {
    const now = values();
    if (!schedule) return { kind, ...now };
    return Object.fromEntries(Object.entries(now).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key])));
  }

  const line = statusLine(doc);
  const save = button(doc, { id: 'schedule-save', variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), dataset: { key: 'schedule-save' } });

  function draw() {
    for (const [value, row] of modes) row.setAttribute('aria-pressed', String(value === mode));
    for (const [minutes, row] of intervals) row.setAttribute('aria-pressed', String(minutes === every));
    for (const [value, group] of Object.entries(groups)) group.hidden = value !== mode;
    const now = values();
    const complete = now.label && now.cadence && (!check || now.words);
    save.disabled = !complete || !Object.keys(changes()).length || (check && !can);
  }

  async function send(node, run) {
    if (sending) return;
    sending = true;
    node.setAttribute('aria-busy', 'true');
    const answer = await run();
    sending = false;
    node.removeAttribute('aria-busy');
    if (answer) sheet.close();
  }

  save.addEventListener('click', () => { void send(save, () => onSave(changes(), line)); });

  const acts = pad(doc, [save]);
  const asks = [];
  if (schedule) {
    const remove = button(doc, { id: 'schedule-delete', variant: 'danger', label: jt('remote.pwa.manage.delete', 'Delete'), dataset: { key: 'schedule-delete' } });
    const yes = button(doc, { id: 'schedule-delete-yes', variant: 'danger', label: jt('remote.pwa.manage.delete', 'Delete'), dataset: { key: 'schedule-delete-yes' } });
    const keep = button(doc, { id: 'schedule-keep', variant: 'ghost', label: jt('remote.pwa.manage.keep', 'Keep it'), dataset: { key: 'schedule-keep' } });
    const confirm = pad(doc, [el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.schedules.deleteAsk', 'Delete it?') }), yes, keep]);
    confirm.hidden = true;
    const ask = (on) => {
      acts.hidden = on;
      confirm.hidden = !on;
      (on ? keep : remove).focus({ preventScroll: true });
    };
    remove.addEventListener('click', () => ask(true));
    keep.addEventListener('click', () => ask(false));
    yes.addEventListener('click', () => { void send(yes, () => onDelete(line)); });
    acts.append(remove);
    asks.push(confirm);
  }

  for (const made of [name, words, date, time, at]) made.control.addEventListener('input', draw);
  draw();

  const titles = schedule
    ? [jt('remote.pwa.schedules.editCheck', 'Edit check'), jt('remote.pwa.schedules.editReminder', 'Edit reminder')]
    : [jt('remote.pwa.schedules.newCheck', 'New check for Jenny'), jt('remote.pwa.schedules.newReminder', 'New reminder')];
  const sheet = openSheet(doc, host, {
    title: titles[check ? 0 : 1],
    children: [
      pad(doc, [name.root, words.root]),
      el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.schedules.when', 'When') }),
      card(doc, modes.map(([, row]) => row)),
      ...Object.values(groups),
      pad(doc, [check && !can ? el(doc, 'p', { className: 'rp-note', text: checksOffWords(jt) }) : null, line]),
      acts,
      ...asks,
    ],
  });
}

module.exports = { openScheduleEditor, everyWords, dayName, checksOffWords };
