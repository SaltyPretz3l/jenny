'use strict';

// What opens from a row of Home: a new open loop, one loop, and one note of the scratchpad. The PC answers every change
// with the whole new Home, so nothing is read a second time.
const { el, button, field, setText } = require('../remote-dom');
const { card, cardRow, optionRow, statusLine, pad } = require('../remote-places');
const { runProblem, confirmSheet, actionRow, sheetOn } = require('./run-parts');
const { keptWhileSignedIn } = require('./chat-find-message');

const LABEL_MAX = 200;
const TEXT_MAX = 4000;

// What was typed in a note and not saved, with the text of the PC it was typed over, by the note's id.
const keptNotes = (state) => keptWhileSignedIn(state, 'home-notes', () => new Map());

const firstLine = (text) => String(text).split('\n').map((line) => line.trim()).find(Boolean) || '';
const noteName = (note, jt) => note.title || firstLine(note.text) || jt('remote.pwa.home.emptyNote', 'Empty note');

// The two fields of a loop, as they would be sent.
function loopFields(doc, jt, loop) {
  const what = jt('remote.pwa.home.what', 'What it is');
  const more = jt('remote.pwa.home.details', 'Details (optional)');
  const label = field(doc, {
    id: 'loop-label', label: what, value: loop.label, maxLength: LABEL_MAX, dataset: { key: 'loop-label' },
  });
  const details = field(doc, {
    id: 'loop-details', label: more, value: loop.details, multiline: true, rows: 4, maxLength: TEXT_MAX, dataset: { key: 'loop-details' },
  });
  return {
    roots: [label.root, details.root],
    controls: [label.control, details.control],
    values: () => ({ label: label.control.value.trim(), details: details.control.value }),
  };
}

function newLoopSheet(screen) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const fields = loopFields(doc, jt, { label: '', details: '' });
  const line = statusLine(doc);
  const add = button(doc, {
    variant: 'primary', label: jt('remote.pwa.home.add', 'Add'), disabled: true, dataset: { key: 'add-save' },
  });
  let sheet = null;
  for (const control of fields.controls) control.addEventListener('input', () => { add.disabled = !fields.values().label; });
  add.addEventListener('click', () => {
    void screen.once('loop-add', async () => {
      if (await screen.send('home.loop_add', fields.values(), { line, whole: true })) sheet.close();
    }, add);
  });
  sheet = sheetOn(screen, jt('remote.pwa.home.newLoop', 'New open loop'), [pad(doc, [...fields.roots, line, add])]);
}

// Where a loop can go from where it is now; `send` moves it there.
function moveParts(doc, jt, state, send) {
  const move = (key, iconName, label, to) => actionRow(doc, {
    iconName, label, key, onTap: () => send(to),
  });
  if (state === 'later') return [card(doc, [move('loop-back', 'undo', jt('remote.pwa.home.bringBack', 'Bring back now'), 'open')])];
  if (state === 'done') return [card(doc, [move('loop-again', 'undo', jt('remote.pwa.home.openAgain', 'Open again'), 'open')])];
  return [
    card(doc, [move('loop-done', 'check', jt('remote.pwa.home.markDone', 'Done'), 'done')]),
    el(doc, 'h3', { className: 'rp-subhead', text: jt('remote.pwa.home.putOff', 'Put off') }),
    card(doc, [
      ['later_today', jt('remote.pwa.home.laterToday', 'Later today')],
      ['tomorrow', jt('remote.pwa.home.tomorrow', 'Tomorrow')],
      ['next_week', jt('remote.pwa.home.nextWeek', 'Next week')],
    ].map(([to, label]) => optionRow(doc, { label, data: { key: to }, onPick: () => send(to) }))),
  ];
}

function loopSheet(screen, loop) {
  const { jt, nav } = screen;
  const doc = screen.host().ownerDocument;
  const { loop_id: id } = loop;
  const fields = loopFields(doc, jt, loop);
  const before = JSON.stringify(fields.values());
  const line = statusLine(doc);
  const save = button(doc, {
    variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), disabled: true, dataset: { key: 'loop-save' },
  });
  let sheet = null;
  const send = (operation, params, node) => screen.once('loop', async () => {
    if (await screen.send(operation, { loop_id: id, ...params }, { line, whole: true })) sheet.close();
  }, node);
  for (const control of fields.controls) {
    control.addEventListener('input', () => {
      const values = fields.values();
      save.disabled = !values.label || JSON.stringify(values) === before;
    });
  }
  save.addEventListener('click', () => { void send('home.loop_edit', fields.values(), save); });
  const moves = moveParts(doc, jt, loop.state, (to) => { void send('home.loop_move', { to }); });

  const rows = [];
  if (loop.session_id) {
    const chat = cardRow(doc, { iconName: 'chat', label: jt('remote.pwa.home.openChat', 'Open the chat it came from'), data: { key: 'loop-chat' } });
    chat.addEventListener('click', () => { sheet.close(); nav.go('chat', { session_id: loop.session_id, backTo: { route: 'home', params: {} } }); });
    rows.push(chat);
  }
  rows.push(actionRow(doc, {
    iconName: 'trash',
    label: jt('remote.pwa.manage.delete', 'Delete'),
    key: 'loop-delete',
    onTap: () => confirmSheet(screen, {
      title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: loop.label }),
      yes: jt('remote.pwa.manage.delete', 'Delete'),
      no: jt('remote.pwa.manage.keep', 'Keep it'),
      keys: ['loop-delete-yes', 'loop-keep'],
      run: (said) => screen.send('home.loop_delete', { loop_id: id }, { line: said, whole: true }),
      done: () => sheet.close(),
    }),
  }));
  sheet = sheetOn(screen, loop.label, [pad(doc, [...fields.roots, line, save]), ...moves, card(doc, rows)]);
}

function noteSheet(screen, note) {
  const { jt, state } = screen;
  const doc = screen.host().ownerDocument;
  const { note_id: id } = note;
  const drafts = keptNotes(state);
  const draft = drafts.get(id);
  // The text of the PC this phone has shown. A save names it, so a note typed on the PC meanwhile is not written over.
  let was = draft ? draft.was : note.text;
  const name = noteName(note, jt);
  const input = field(doc, {
    id: 'note-text', ariaLabel: name, value: draft ? draft.text : note.text, multiline: true, rows: 10, maxLength: TEXT_MAX, dataset: { key: 'note-text' },
  });
  const unsaved = el(doc, 'p', { className: 'rp-note' });
  const line = statusLine(doc);
  const save = button(doc, {
    variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), dataset: { key: 'note-save' },
  });
  const theirs = button(doc, { variant: 'ghost', label: jt('remote.pwa.home.useTheirs', 'Use what is on my PC'), dataset: { key: 'note-theirs' } });
  theirs.hidden = true;
  let sheet = null;

  function keep() {
    const { value } = input.control;
    // The field has its own line ends, whatever the PC's text has.
    const dirty = value !== was.replace(/\r\n?/g, '\n');
    if (dirty) drafts.set(id, { text: value, was }); else drafts.delete(id);
    save.disabled = !dirty;
    setText(unsaved, dirty ? jt('remote.pwa.home.notSaved', 'Not saved yet.') : '');
  }

  save.addEventListener('click', () => {
    void screen.once('note', async () => {
      const text = input.control.value;
      const saved = await screen.send('home.note_save', { note_id: id, was, text }, {
        line, whole: true, refused: (error) => { if (error?.detail === 'note_changed') theirs.hidden = false; },
      });
      if (!saved) return;
      was = text;
      // Something typed while the PC was answering is not saved, so the sheet stays for it.
      const typed = drafts.get(id)?.text;
      if (typed === undefined || typed === text) { drafts.delete(id); sheet.close(); return; }
      drafts.set(id, { text: typed, was });
      theirs.hidden = true;
    }, save);
  });
  theirs.addEventListener('click', () => {
    void screen.once('note', async () => {
      try {
        const answer = await screen.transport.command('home.get', {});
        screen.take(answer);
        const now = answer.notes.find((other) => other.note_id === id);
        if (!now) { setText(line, runProblem({ reason: 'not_found' }, jt)); return; }
        was = now.text;
        input.control.value = was;
        theirs.hidden = true;
        setText(line, '');
        keep();
      } catch (error) {
        setText(line, runProblem(error, jt, screen.words));
      }
    }, theirs);
  });
  input.control.addEventListener('input', keep);
  keep();
  sheet = sheetOn(screen, note.title || jt('remote.pwa.home.note', 'Note'), [pad(doc, [input.root, unsaved, line, save, theirs])]);
}

module.exports = {
  newLoopSheet, loopSheet, noteSheet, noteName,
};
