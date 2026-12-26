'use strict';

// What Jenny remembers, on a phone with Full control (row 277, G24): the ones waiting for the owner, then the kept ones
// by project. The PC decides each change; the page shows what it answered.
const { el, clear, button, field } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { openSheet } = require('../remote-overlay');
const {
  card, switchRow, statusLine, glyph, pad, quiet, subhead,
} = require('../remote-places');
const { showToast } = require('../remote-toast');
const toggleSwitch = require('../../inventory/toggle-switch');
const { createRunScreen } = require('./run-parts');

const GENERAL = 'project_general';
// The PC takes no longer text from a phone, and one that already is longer must not be cut.
const EDIT_MAX = 400;
const FIND_OVER = 8;
// Long enough to read the line and still reach Undo.
const UNDO_MS = 8000;

const wordsOf = (jt) => ({
  memory_protected: () => jt('remote.pwa.memory.protected', 'Protected on your PC.'),
  memory_refused: () => jt('remote.pwa.memory.refused', 'Your PC would not save that.'),
});

function placeName(row, jt) {
  if (row.project_id === GENERAL) return jt('remote.pwa.memory.everywhere', 'Everywhere');
  return row.project_name || jt('remote.pwa.memory.unnamedProject', 'Another project');
}


function textRow(doc, {
  text, note = '', key, onPick,
}) {
  const words = el(doc, 'span', { className: 'rp-set__t' }, [
    el(doc, 'span', { className: 'rp-clamp', text }),
    note ? el(doc, 'span', { className: 'rp-set__note', text: note }) : null,
  ]);
  const row = button(doc, {
    plain: true, className: 'rp-set', dataset: { key }, children: [glyph(doc, 'memory'), words, icon(doc, 'chevRight')],
  });
  row.addEventListener('click', onPick);
  return row;
}

// One that waits: the whole of it, where it would be kept, and yes or no.
function waitingSheet(screen, item) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { session_id: sessionId, fingerprint, project_id: projectId } = item;
  const line = statusLine(doc);
  let sheet = null;
  const choice = (key, variant, label, keep) => {
    const node = button(doc, { variant, label, dataset: { key } });
    node.addEventListener('click', () => {
      void screen.once(`waiting:${fingerprint}`, async () => {
        const params = {
          session_id: sessionId, fingerprint, project_id: projectId, keep,
        };
        if (await screen.send('memory.decide', params, { line })) sheet.close();
      }, node);
    });
    return node;
  };
  sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.schedules.waiting', 'Waiting for you'),
    children: [pad(doc, [
      el(doc, 'p', { className: 'rp-memtext', text: item.text }),
      el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.memory.keptIn', 'Kept in: {place}', { place: placeName(item, jt) }) }),
      line,
      choice('keep', 'primary', jt('remote.pwa.memory.keep', 'Keep'), true),
      choice('dont-keep', 'ghost', jt('remote.pwa.memory.dontKeep', "Don't keep"), false),
    ])],
  });
}

// The PC names each change it can take back.
function offerUndo(screen, doc, answer, text, projectId) {
  const { jt } = screen;
  if (!answer.change_id) return;
  showToast(doc, text, {
    ms: UNDO_MS,
    action: {
      label: jt('remote.pwa.manage.undo', 'Undo'),
      onPick: () => { void screen.send('memory.undo', { change_id: answer.change_id, project_id: projectId }); },
    },
  });
}

// The text to change and its Save, or a long one as it is. `usable()` says whether there is something to save.
function textPart(doc, jt, text) {
  if (text.length > EDIT_MAX) {
    return {
      nodes: [
        el(doc, 'p', { className: 'rp-memtext', text }),
        el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.memory.tooLong', 'Too long to edit here. Change it on your PC.') }),
      ],
      save: null,
    };
  }
  const input = field(doc, {
    id: 'memory-text', ariaLabel: jt('remote.pwa.run.memory', 'Memory'), value: text, multiline: true, rows: 4, maxLength: EDIT_MAX, dataset: { key: 'text' },
  });
  const save = button(doc, {
    variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), disabled: true, dataset: { key: 'save' },
  });
  return { nodes: [input.root], save, control: input.control };
}

// One kept memory. Answers with what brings the sheet up to date after a new read.
function memorySheet(screen, memory) {
  const { jt } = screen;
  const doc = screen.host().ownerDocument;
  const { memory_id: memoryId, project_id: projectId } = memory;
  let row = memory;
  let sheet = null;
  const line = statusLine(doc);
  const part = textPart(doc, jt, memory.text);
  const wanted = () => part.control.value.trim();
  const usable = () => wanted() !== '' && wanted() !== row.text.trim();

  // One change of this memory at a time, each with the revision of the newest read.
  const change = (control, operation, extra = {}) => screen.once(
    `memory:${memoryId}`,
    () => screen.send(operation, {
      memory_id: memoryId, project_id: projectId, revision: row.revision, ...extra,
    }, { line }),
    control,
  );
  const finish = (answer, said) => {
    if (!answer) return;
    sheet.close();
    offerUndo(screen, doc, answer, said, projectId);
  };

  const always = switchRow(doc, {
    id: 'memory-always',
    iconName: 'pin',
    label: jt('remote.pwa.memory.always', 'Always in mind'),
    description: projectId === GENERAL
      ? jt('remote.pwa.memory.alwaysWhy', 'Jenny keeps it in mind in every chat.')
      : jt('remote.pwa.memory.alwaysWhyProject', 'Jenny keeps it in mind in every chat of this project.'),
    onTap: async (next) => {
      if (await change(always.track, 'memory.update', { always_on: next })) toggleSwitch.setChecked(always.track, next);
    },
  });
  always.track.setAttribute('data-key', 'always');

  const forget = button(doc, { variant: 'danger', label: jt('remote.pwa.memory.forget', 'Forget'), dataset: { key: 'forget' } });
  forget.addEventListener('click', () => {
    void change(forget, 'memory.forget').then((answer) => finish(answer, jt('remote.pwa.memory.forgotten', 'Forgotten.')));
  });

  if (part.save) {
    part.control.addEventListener('input', () => { part.save.disabled = !usable(); });
    part.save.addEventListener('click', () => {
      if (!usable()) return;
      void change(part.save, 'memory.update', { text: wanted() }).then((answer) => finish(answer, jt('remote.pwa.memory.saved', 'Saved.')));
    });
  }

  const sync = () => {
    const was = row.text;
    row = screen.data().memories.find((other) => other.memory_id === memoryId && other.project_id === projectId) || row;
    toggleSwitch.setChecked(always.track, row.always_on);
    if (!part.save) return;
    // A field nobody typed in follows the PC, or Save would put the old words back.
    if (part.control.value === was) part.control.value = row.text;
    part.save.disabled = !usable();
  };
  sync();
  sheet = openSheet(doc, screen.host(), {
    title: jt('remote.pwa.run.memory', 'Memory'),
    children: [pad(doc, part.nodes), card(doc, [always.root]), pad(doc, [line, part.save, forget])],
  });
  return sync;
}

// The kept ones under their project, newest first, what is everywhere before all of them.
function groups(doc, memories, screen, ui) {
  const { jt } = screen;
  const byProject = new Map([[GENERAL, []]]);
  for (const memory of [...memories].sort((a, b) => b.updated_at.localeCompare(a.updated_at))) {
    if (!byProject.has(memory.project_id)) byProject.set(memory.project_id, []);
    byProject.get(memory.project_id).push(memory);
  }
  const memoryRow = (memory) => textRow(doc, {
    text: memory.text,
    note: memory.always_on ? jt('remote.pwa.memory.always', 'Always in mind') : '',
    key: `memory:${memory.project_id}:${memory.memory_id}`,
    onPick: () => { ui.syncSheet = memorySheet(screen, memory); },
  });
  return [...byProject.values()].filter((rows) => rows.length)
    .flatMap((rows) => [subhead(doc, placeName(rows[0], jt)), card(doc, rows.map(memoryRow))]);
}

function findBox(doc, jt, onType) {
  const label = jt('remote.pwa.memory.find', 'Find a memory');
  const input = field(doc, {
    id: 'memory-find', ariaLabel: label, placeholder: label, dataset: { key: 'find' },
  });
  input.control.addEventListener('input', onType);
  const node = el(doc, 'div', { className: 'rp-search' }, [
    el(doc, 'div', { className: 'rp-search__field' }, [icon(doc, 'search'), input.root]),
  ]);
  return { node, control: input.control };
}

function draw(doc, data, screen, ui) {
  const { jt } = screen;
  ui.syncSheet();
  if (!data.available) return [quiet(doc, jt('remote.pwa.memory.off', 'Memory is off on your PC.'))];
  const { memories, waiting } = data;
  const list = el(doc, 'div');
  const fill = () => {
    const sought = (ui.find?.control.value || '').trim().toLocaleLowerCase();
    const found = memories.filter((memory) => memory.text.toLocaleLowerCase().includes(sought));
    let none = null;
    if (sought && !found.length) none = quiet(doc, jt('remote.pwa.memory.noMatch', 'Nothing matches.'));
    else if (!memories.length && !waiting.length) none = quiet(doc, jt('remote.pwa.memory.empty', 'Nothing is remembered yet.'));
    clear(list);
    list.append(...[...groups(doc, found, screen, ui), none].filter(Boolean));
  };
  // Made once, so what is typed stays; typing redraws only the list under it.
  if (memories.length > FIND_OVER) {
    ui.find = ui.find || findBox(doc, jt, () => ui.fill());
  } else ui.find = null;
  ui.fill = fill;
  fill();
  const waitingRow = (item) => textRow(doc, {
    text: item.text, key: `waiting:${item.session_id}:${item.fingerprint}`, onPick: () => waitingSheet(screen, item),
  });
  return [
    ...(waiting.length ? [subhead(doc, jt('remote.pwa.schedules.waiting', 'Waiting for you')), card(doc, waiting.map(waitingRow))] : []),
    ui.find?.node,
    list,
    data.more ? el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.memory.older', 'Older ones are on your PC.') }) : null,
  ];
}

function createMemoryView(deps) {
  // What outlives a new read: the find field with what is typed in it, and the open sheet.
  const ui = { find: null, fill: () => {}, syncSheet: () => {} };
  return createRunScreen({
    operation: 'memory.list',
    headerOf: (_params, jt) => ({ title: jt('remote.pwa.run.memory', 'Memory') }),
    wordsOf,
    draw: (doc, data, screen) => draw(doc, data, screen, ui),
  })(deps);
}

module.exports = { createMemoryView };
