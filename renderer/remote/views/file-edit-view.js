'use strict';

// One text file in a plain editor on a phone with Full control (row 277). A save names the version the phone read, so
// a file that changed on the PC is never written over. What is typed and not saved is kept in memory, by folder and
// path, until the sign-in ends; it never goes to the phone's storage.
const {
  el, clear, button, field, setText,
} = require('../remote-dom');
const { copyText } = require('../remote-markdown');
const { statusLine } = require('../remote-places');
const { skeleton } = require('../remote-skeleton');
const { showToast } = require('../remote-toast');
const { keptWhileSignedIn } = require('./chat-find-message');
const { confirmSheet } = require('./run-parts');
const {
  filesOn, targetOf, baseName, problemText, offText, note, problemParts,
} = require('./files-parts');

const EDIT_MAX_BYTES = 200 * 1024;
const MAX_KEPT = 10;

const keptDrafts = (state) => keptWhileSignedIn(state, 'file-edits', () => new Map());
const keyOf = (target, path) => JSON.stringify([target, path]);

// What was typed in a file goes along when the file, or a folder around it, gets another name.
function moveDrafts(state, target, from, to) {
  const store = keptDrafts(state);
  for (const [key, entry] of [...store]) {
    const path = JSON.parse(key)[1];
    if (key !== keyOf(target, path) || (path !== from && !path.startsWith(`${from}/`))) continue;
    store.delete(key);
    store.set(keyOf(target, `${to}${path.slice(from.length)}`), entry);
  }
}

// The file's own step: a tab, or as many spaces as its least indented lines use. One space is a comment's, not a step.
function indentOf(text) {
  if (/^\t/m.test(text)) return '\t';
  const runs = [...text.matchAll(/^( {2,8})(?=\S)/gm)].map((match) => match[1].length);
  return ' '.repeat(runs.length ? runs.reduce((least, run) => Math.min(least, run)) : 2);
}

// Route `file-edit { target, path, name, backTo }`.
function createFileEditView({
  state, transport, nav, jt,
}) {
  let host = null;
  let doc = null;
  let body = null;
  let params = {};
  let key = '';
  // What the PC had at the last read or save, and the version the typed text is based on.
  let saved = '';
  let savedVersion = '';
  let version = '';
  let parts = null;
  let saving = false;
  let alive = false;

  const kept = () => keptDrafts(state);
  const changed = () => parts.control.value !== saved;

  function keep() {
    const store = kept();
    store.delete(key);
    if (!changed()) return;
    store.set(key, { text: parts.control.value, version });
    while (store.size > MAX_KEPT) store.delete(store.keys().next().value);
  }

  // Only what differs is touched, so the field and its keyboard stay as they are.
  function refresh() {
    const dirty = changed();
    setText(parts.status, dirty ? jt('remote.pwa.files.notSaved', 'Not saved') : '');
    parts.save.disabled = !dirty || saving;
    parts.discard.disabled = !dirty || saving;
  }

  function typed() {
    keep();
    refresh();
    setText(parts.line, '');
  }

  function insertIndent() {
    const { control } = parts;
    control.focus();
    const indent = indentOf(saved);
    // Typed in as a person would, so the phone's own undo takes it back; setRangeText is for where that is not there.
    if (doc.execCommand?.('insertText', false, indent)) return;
    control.setRangeText(indent, control.selectionStart, control.selectionEnd, 'end');
    typed();
  }

  // Puts `text` in the field as the state of the file at `at`.
  function setFile(text, at) {
    parts.control.value = text;
    version = at;
    typed();
  }

  function whyNot(kind) {
    const text = kind === 'mixed_line_ends'
      ? jt('remote.pwa.files.mixedEnds', 'This file mixes two kinds of line ends. Edit it on your PC.')
      : jt('remote.pwa.files.notEditable', 'This file cannot be edited here. Edit it on your PC.');
    // The editor may be up already, when the file was read again.
    host.querySelector('.rp-foot')?.remove();
    body.className = 'rp-body';
    clear(body);
    body.append(note(doc, text, 'not-editable'), ...typedBefore());
    parts = null;
  }

  // What was typed here and never saved, when the file itself does not open any more: to copy, or to let go.
  function typedBefore() {
    const mine = kept().get(key);
    if (!mine) return [];
    const label = jt('remote.pwa.files.typedBefore', 'What you typed is still here. Copy it, or discard it.');
    const input = field(doc, {
      id: 'typed-text', multiline: true, value: mine.text, ariaLabel: label, spellcheck: false, readonly: true, dataset: { key: 'typed-text' },
    });
    const copy = button(doc, { variant: 'primary', label: jt('remote.pwa.md.copy', 'Copy'), dataset: { key: 'copy-typed' } });
    const drop = button(doc, { variant: 'ghost', label: jt('remote.pwa.files.discard', 'Discard'), dataset: { key: 'drop-typed' } });
    const box = el(doc, 'div', { className: 'rp-pad', data: { role: 'typed-before' } }, [el(doc, 'p', { className: 'rp-note', text: label }), input.root, copy, drop]);
    copy.addEventListener('click', () => {
      void copyText(doc, mine.text).then((ok) => { if (ok) showToast(doc, jt('remote.pwa.md.copied', 'Copied')); });
    });
    drop.addEventListener('click', () => { kept().delete(key); box.remove(); });
    return [box];
  }

  const open = () => transport.command('files.open', { ...targetOf(params), path: params.path });

  function fileChanged() {
    confirmSheet({ host: () => host }, {
      title: jt('remote.pwa.files.changedSince', 'The file changed on your PC since you opened it.'),
      yes: jt('remote.pwa.files.readAgain', 'Read it again'),
      no: jt('remote.pwa.files.keepEditing', 'Keep editing'),
      keys: ['read-again', 'keep-editing'],
      // The typed text goes only once the newer file is here.
      run: async (line) => {
        try {
          const answer = await open();
          if (!alive || !parts) return true;
          if (answer.kind !== 'text') { whyNot(answer.kind); return true; }
          saved = answer.text;
          savedVersion = answer.version;
          setFile(saved, savedVersion);
          return true;
        } catch (error) {
          setText(line, problemText(error, jt));
          return null;
        }
      },
    });
  }

  async function save() {
    if (saving || !changed()) return;
    const text = parts.control.value;
    if (new TextEncoder().encode(text).length > EDIT_MAX_BYTES) {
      setText(parts.line, jt('remote.pwa.files.tooBig', 'This file is too big for that here. Use your PC.'));
      return;
    }
    // Held here: the screen may be left, or show another file, before the PC answers.
    const mine = { parts, key, version };
    const store = kept();
    saving = true;
    refresh();
    setText(mine.parts.line, '');
    try {
      const answer = await transport.command('files.save', {
        ...targetOf(params), path: params.path, version: mine.version, text,
      });
      const entry = store.get(mine.key);
      if (entry && entry.text === text) store.delete(mine.key);
      else if (entry && entry.version === mine.version) entry.version = answer.version;
      if (!alive || parts !== mine.parts) return;
      saved = text;
      savedVersion = answer.version;
      version = answer.version;
      keep();
      showToast(doc, jt('remote.pwa.files.saved', 'Saved'));
    } catch (error) {
      if (!alive || parts !== mine.parts) return;
      if (error?.detail === 'file_changed') fileChanged();
      else setText(mine.parts.line, problemText(error, jt));
    } finally {
      saving = false;
      if (alive && parts === mine.parts) refresh();
    }
  }

  function discard() {
    confirmSheet({ host: () => host }, {
      title: jt('remote.pwa.files.discardTitle', 'Discard your changes?'),
      yes: jt('remote.pwa.files.discard', 'Discard'),
      no: jt('remote.pwa.files.keepEditing', 'Keep editing'),
      keys: ['confirm-discard', 'keep-editing'],
      run: () => { if (alive && parts) setFile(saved, savedVersion); return true; },
    });
  }

  function draw(answer) {
    if (answer.kind !== 'text') { whyNot(answer.kind); return; }
    const mine = kept().get(key);
    saved = answer.text;
    savedVersion = answer.version;
    version = mine ? mine.version : savedVersion;
    const input = field(doc, {
      id: 'file-text', multiline: true, value: mine ? mine.text : saved, ariaLabel: baseName(params.path), spellcheck: false, dataset: { key: 'file-text' },
    });
    const { control } = input;
    for (const [name, value] of [['autocapitalize', 'off'], ['autocorrect', 'off'], ['autocomplete', 'off'], ['wrap', 'off'], ['dir', 'ltr']]) {
      control.setAttribute(name, value);
    }
    const tab = button(doc, {
      id: 'insert-tab', variant: 'ghost', size: 'sm', label: jt('remote.pwa.files.tab', 'Tab'), dataset: { key: 'tab' },
    });
    // The field keeps the focus, so the keyboard stays up.
    tab.addEventListener('pointerdown', (event) => event.preventDefault());
    tab.addEventListener('click', insertIndent);
    const status = el(doc, 'span', { className: 'rp-diffmeta', data: { role: 'edit-state' }, attrs: { role: 'status' } });
    const saveButton = button(doc, {
      id: 'save-file', variant: 'primary', label: jt('remote.pwa.manage.save', 'Save'), dataset: { key: 'save' },
    });
    const discardButton = button(doc, {
      id: 'discard-file', variant: 'ghost', label: jt('remote.pwa.files.discard', 'Discard'), dataset: { key: 'discard' },
    });
    saveButton.addEventListener('click', () => { void save(); });
    discardButton.addEventListener('click', discard);
    const line = statusLine(doc);
    parts = {
      control, status, line, save: saveButton, discard: discardButton,
    };
    control.addEventListener('input', typed);
    body.className = 'rp-editor';
    body.replaceChildren(el(doc, 'div', { className: 'rp-editor__bar' }, [tab, status]), line, input.root);
    host.append(el(doc, 'div', { className: 'rp-foot' }, [saveButton, discardButton]));
    // A text that came back the same as the PC's is no longer kept.
    keep();
    refresh();
  }

  async function load() {
    body.replaceChildren(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
    try {
      const answer = await open();
      if (alive) draw(answer);
    } catch (error) {
      if (alive) body.replaceChildren(...problemParts(doc, error, jt, () => { void load(); }), ...typedBefore());
    }
  }

  return Object.freeze({
    mount(container, given = {}) {
      host = container;
      doc = container.ownerDocument;
      params = given;
      key = keyOf(targetOf(params), params.path);
      alive = true;
      saving = false;
      parts = null;
      body = el(doc, 'div', { className: 'rp-body' });
      host.append(body);
      nav.setHeader({ title: baseName(params.path), sub: jt('remote.pwa.files.editing', 'Editing') });
      if (filesOn(state)) void load();
      else body.append(note(doc, offText(jt), 'files-off'));
    },
    unmount() {
      alive = false;
    },
  });
}

module.exports = { createFileEditView, moveDrafts, EDIT_MAX_BYTES };
