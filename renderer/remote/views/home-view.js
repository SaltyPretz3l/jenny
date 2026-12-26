'use strict';

// Home on a phone with Full control (row 277, Wave 5): the way to the calendar and the reminders, the open loops, and
// the notes of the scratchpad. home-sheets.js holds what opens from a row.
const { el, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { card, cardRow, quiet, subhead } = require('../remote-places');
const { createRunScreen, addNote } = require('./run-parts');
const { newLoopSheet, loopSheet, noteSheet, noteName } = require('./home-sheets');

// The screens whose done loops are unfolded; a new read draws the page again and must not fold them.
const unfolded = new WeakSet();

// `until` is an instant, not one of the PC's clock times, so the phone says it in its own.
function untilWords(until, jt) {
  const at = new Date(until);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleString(globalThis.jennyI18n?.tag?.(), {
    weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  });
  return jt('remote.pwa.home.backAt', 'Back {time}', { time });
}

function loopRow(doc, screen, loop, iconName) {
  const row = cardRow(doc, { iconName, label: loop.label, data: { key: `loop:${loop.loop_id}` } });
  const back = loop.state === 'later' && loop.until ? untilWords(loop.until, screen.jt) : '';
  if (back) addNote(doc, row, back);
  row.addEventListener('click', () => loopSheet(screen, loop));
  return row;
}

function placesCard(doc, screen) {
  const { jt, nav } = screen;
  return card(doc, [
    ['calendar', 'calendar', 'calendar', jt('remote.pwa.calendar.title', 'Calendar')],
    ['reminders', 'bell', 'schedules', jt('remote.pwa.schedules.reminders', 'Reminders')],
  ].map(([key, iconName, route, label]) => {
    const row = cardRow(doc, { iconName, label, data: { key } });
    row.addEventListener('click', () => nav.go(route, { name: label, backTo: { route: 'home', params: {} } }));
    return row;
  }));
}

function doneParts(doc, screen, done) {
  const { jt } = screen;
  if (!done.length) return [];
  const open = unfolded.has(screen);
  const head = button(doc, {
    plain: true,
    className: 'rp-group__head',
    ariaExpanded: open,
    dataset: { key: 'done' },
    children: [
      el(doc, 'span', { className: 'rp-group__name', text: jt('remote.pwa.home.done', 'Done ({count})', { count: done.length }) }),
      el(doc, 'span', { className: 'rp-group__chev' }, [icon(doc, 'chevDown')]),
    ],
  });
  head.addEventListener('click', () => {
    if (!unfolded.delete(screen)) unfolded.add(screen);
    screen.redraw();
  });
  return [head, open ? card(doc, done.map((loop) => loopRow(doc, screen, loop, 'check'))) : null];
}

function draw(doc, data, screen) {
  const { jt } = screen;
  const inState = (state) => data.loops.filter((loop) => loop.state === state);
  const later = inState('later');
  const add = cardRow(doc, { iconName: 'plus', label: jt('remote.pwa.home.addOne', 'Add one'), data: { key: 'add' } });
  add.addEventListener('click', () => newLoopSheet(screen));
  const notes = data.notes.map((note) => {
    const row = cardRow(doc, { iconName: 'file', label: noteName(note, jt), data: { key: `note:${note.note_id}` } });
    row.classList.add('rp-homenote');
    row.addEventListener('click', () => noteSheet(screen, note));
    return row;
  });
  return [
    placesCard(doc, screen),
    subhead(doc, jt('remote.pwa.home.loops', 'Open loops')),
    data.loops.length ? null : quiet(doc, jt('remote.pwa.home.noLoops', 'Things you want to come back to show here.')),
    card(doc, [...inState('open').map((loop) => loopRow(doc, screen, loop, 'pin')), add]),
    later.length ? subhead(doc, jt('remote.pwa.home.later', 'Later')) : null,
    later.length ? card(doc, later.map((loop) => loopRow(doc, screen, loop, 'clock'))) : null,
    ...doneParts(doc, screen, inState('done')),
    subhead(doc, jt('remote.pwa.home.notes', 'Notes')),
    notes.length ? card(doc, notes) : quiet(doc, jt('remote.pwa.home.noNotes', 'Notes from your PC’s scratchpad show here.')),
  ];
}

const createHomeView = createRunScreen({
  operation: 'home.get',
  draw,
  headerOf: (params, jt) => ({ title: jt('remote.pwa.places.home', 'Home') }),
  wordsOf: (jt) => ({
    note_changed: () => jt('remote.pwa.home.noteChanged', 'It changed on your PC since you opened it.'),
    loop_done: () => jt('remote.pwa.home.loopDone', 'It is already done.'),
  }),
});

module.exports = { createHomeView };
