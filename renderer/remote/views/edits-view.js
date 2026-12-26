'use strict';

// Undoing what Jenny changed in a chat's files, from a phone with Full control (row 277). The PC does the undoing; this
// lists the chat's edits and shows what an undo would do before it asks for one.
const {
  el, clear, button, setText,
} = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const {
  card, cardRow, glyph, statusLine, pad,
} = require('../remote-places');
const { skeleton } = require('../remote-skeleton');
const { showToast } = require('../remote-toast');
const {
  createRunScreen, runProblem, addNote, grey,
} = require('./run-parts');
const { refusedText, note } = require('./files-parts');

const notOpenText = (jt) => jt(
  'remote.pwa.edits.notOpen',
  'Open this project in Jenny on your PC first. Edits can be undone only in the project that is open there.',
);

// The refusals of the undo commands, by their detail.
const wordsOf = (jt) => ({
  project_not_open: () => notOpenText(jt),
  edit: () => jt('remote.pwa.made.gone', 'It is not there any more.'),
  files_changed: () => jt('remote.pwa.edits.filesChanged', 'Files changed since you opened this. Check the list and try again.'),
  folder: () => refusedText('folder', jt),
  no_folder: () => refusedText('no_folder', jt),
});

function editName(edit, jt) {
  const name = edit.files[0]?.path || jt('remote.pwa.edits.unnamed', 'An edit');
  return edit.file_count > 1 ? jt('remote.pwa.edits.andMore', '{name} and {count} more', { name, count: edit.file_count - 1 }) : name;
}

function when(at) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(globalThis.jennyI18n?.tag?.(), {
    day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  });
}

function effectText(file, jt) {
  if (file.changed_since) return jt('remote.pwa.edits.stays', 'Changed since, so it stays as it is');
  return file.effect === 'removed' ? jt('remote.pwa.edits.removed', 'Removed') : jt('remote.pwa.edits.putBack', 'Put back as it was');
}

function editSheet(screen, edit) {
  const { jt, words } = screen;
  const doc = screen.host().ownerDocument;
  const ids = { session_id: screen.params().session_id, change_set_id: edit.change_set_id };
  const list = el(doc, 'div');
  const line = statusLine(doc);
  const why = el(doc, 'p', { className: 'rp-note' });
  const go = button(doc, {
    variant: 'danger', label: jt('remote.pwa.edits.undo', 'Undo this edit'), disabled: true, dataset: { key: 'undo-edit' },
  });
  const sheet = openSheet(doc, screen.host(), { title: editName(edit, jt), children: [list, pad(doc, [line, why, go])] });
  let changed = 0;

  function drawPreview(data) {
    changed = data.changed_since;
    clear(list);
    list.append(card(doc, data.files.map((file) => {
      const row = el(doc, 'div', { className: 'rp-set' }, [glyph(doc, 'file'), el(doc, 'span', { className: 'rp-set__t', text: file.path })]);
      addNote(doc, row, effectText(file, jt));
      return row;
    })));
    const rest = data.file_count - data.files.length;
    if (rest > 0) list.append(el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.edits.moreFiles', '{count} more files are not listed.', { count: rest }) }));
    const nothing = changed >= data.file_count && data.files.length > 0 && data.files.every((file) => file.changed_since);
    go.disabled = nothing;
    setText(why, nothing ? jt('remote.pwa.edits.allChanged', 'Every file changed since, so there is nothing to undo.') : '');
  }

  async function preview() {
    go.disabled = true;
    setText(why, '');
    clear(list);
    list.append(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
    try {
      drawPreview(await screen.transport.command('edits.preview', ids));
    } catch (error) {
      clear(list);
      setText(line, runProblem(error, jt, words));
    }
  }

  async function undo() {
    setText(line, '');
    let answer;
    try {
      answer = await screen.transport.command('edits.undo', { ...ids, skip_changed: changed > 0 });
    } catch (error) {
      // What the sheet lists is out of date: ask again, then say why.
      if (error?.detail === 'files_changed') await preview();
      setText(line, runProblem(error, jt, words));
      return;
    }
    sheet.close();
    // Left on the page, since this one needs doing something about.
    if (!answer.complete) screen.say(jt('remote.pwa.edits.incomplete', 'Some of it could not be undone. Look on your PC.'));
    else if (answer.skipped === 1) showToast(doc, jt('remote.pwa.edits.undoneExceptOne', 'Undone, except one file that changed since.'));
    else if (answer.skipped) showToast(doc, jt('remote.pwa.edits.undoneExcept', 'Undone, except {count} files that changed since.', { count: answer.skipped }));
    else showToast(doc, jt('remote.pwa.edits.undone', 'Undone.'));
    await screen.reload();
  }

  go.addEventListener('click', () => { void screen.once(`undo:${edit.change_set_id}`, undo, go); });
  void preview();
}

function draw(doc, data, screen) {
  const { jt } = screen;
  if (!data.available) return [note(doc, notOpenText(jt), 'edits-closed')];
  if (!data.edits.length) return [note(doc, jt('remote.pwa.edits.none', "There is nothing of Jenny's to undo in this chat."), 'edits-none')];
  const rows = data.edits.map((edit) => {
    const row = cardRow(doc, {
      iconName: 'file',
      label: editName(edit, jt),
      value: edit.undone ? jt('remote.pwa.edits.undoneMark', 'Undone') : '',
      data: { key: `edit:${edit.change_set_id}` },
    });
    addNote(doc, row, when(edit.at));
    grey(row, edit.undone === true);
    row.addEventListener('click', () => editSheet(screen, edit));
    return row;
  });
  return [card(doc, rows), el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.edits.commands', 'Changes made by commands Jenny ran are not listed.') })];
}

// Route `edits { session_id, name, backTo }`.
const createEditsView = createRunScreen({
  operation: 'edits.list',
  draw,
  wordsOf,
  paramsOf: ({ session_id: id }) => ({ session_id: id }),
  headerOf: (params, jt) => ({ title: jt('remote.pwa.edits.title', "Undo Jenny's edits"), sub: params.name || '' }),
});

module.exports = { createEditsView };
