'use strict';

// What can be done with files and folders from a phone with Full control (row 277, Wave 4): one item's actions, and
// adding to a folder. The PC decides each change; a sheet stays open with its text when it refuses.
const inventoryFileInput = require('../../inventory/file-input');
const { el, clear, button, field, setText } = require('../remote-dom');
const { openSheet } = require('../remote-overlay');
const { card, cardRow, statusLine, pad } = require('../remote-places');
const { openSaveSheet } = require('../remote-save');
const { skeleton } = require('../remote-skeleton');
const { showToast } = require('../remote-toast');
const {
  targetOf, askJennyAbout, problemText, refusedText, baseName, folderOf, privateText, saveText, retryButton,
} = require('./files-parts');
const {
  actionRow, addNote, grey, confirmSheet, createOnce,
} = require('./run-parts');
const { moveDrafts } = require('./file-edit-view');

const SEND_MAX_FILES = 20;
const SEND_MAX_BYTES = 32 * 1024 * 1024;

const joinPath = (folder, name) => (folder ? `${folder}/${name}` : name);

// One name and a button. `send(name)` throws what the PC refused with; `done` gets its answer once the sheet is closed.
function nameSheet(doc, host, {
  jt, title, action, value = '', send, done,
}) {
  const label = jt('remote.pwa.manage.name', 'Name');
  const input = field(doc, { id: 'file-name', ariaLabel: label, placeholder: label, value, dataset: { key: 'name' } });
  input.control.setAttribute('autocomplete', 'off');
  input.control.setAttribute('autocapitalize', 'off');
  const line = statusLine(doc);
  const save = button(doc, { variant: 'primary', label: action, disabled: true, dataset: { key: 'save' } });
  const wanted = () => input.control.value.trim();
  const usable = () => wanted() !== '' && wanted() !== value;
  const once = createOnce();
  let sheet = null;
  const submit = () => once('save', async () => {
    if (!usable()) return;
    setText(line, '');
    // A slash would make it a path, and put it somewhere else than the folder on screen.
    if (/[\\/]/.test(wanted())) {
      setText(line, refusedText('bad_name', jt));
      return;
    }
    let answer;
    try {
      answer = await send(wanted());
    } catch (error) {
      setText(line, problemText(error, jt));
      return;
    }
    sheet.close();
    done?.(answer);
  }, save);
  input.control.addEventListener('input', () => { save.disabled = !usable(); });
  input.control.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    void submit();
  });
  save.addEventListener('click', () => { void submit(); });
  sheet = openSheet(doc, host, { title, children: [pad(doc, [input.root, line, save])] });
  input.control.focus();
  // What comes after the last dot is usually the kind of file, which stays.
  const dot = value.lastIndexOf('.');
  input.control.setSelectionRange(0, dot > 0 ? dot : value.length);
}

// The folders of the project, to pick where `path` goes.
function moveSheet(doc, host, {
  transport, jt, target, projectName, path, onMoved,
}) {
  const name = baseName(path);
  let at = '';
  // Only the answer to the newest tap counts.
  let asked = 0;
  const list = el(doc, 'div');
  const where = el(doc, 'p', { className: 'rp-path' });
  const why = el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.files.alreadyThere', 'It is already in this folder.') });
  why.hidden = true;
  const line = statusLine(doc);
  const move = button(doc, { variant: 'primary', label: jt('remote.pwa.files.moveHere', 'Move here'), disabled: true, dataset: { key: 'move-here' } });
  const once = createOnce();
  const sheet = openSheet(doc, host, {
    title: jt('remote.pwa.files.moveTo', 'Move to…'),
    children: [list, el(doc, 'div', { className: 'rp-picker__foot rp-checkpad' }, [line, where, why, move])],
  });
  sheet.panel.classList.add('rp-picker');

  function folderRow(entry) {
    const to = joinPath(at, entry.name);
    const row = cardRow(doc, { iconName: entry.private ? 'lock' : 'folder', label: entry.name, data: { key: `folder:${to}` } });
    let reason = entry.private ? privateText(jt) : '';
    if (to === path) reason = refusedText('into_itself', jt);
    if (reason) {
      addNote(doc, row, reason);
      grey(row, true);
    } else row.addEventListener('click', () => { void walk(to); });
    return row;
  }

  function draw(data) {
    const rows = (Array.isArray(data.entries) ? data.entries : []).filter((entry) => entry.kind === 'dir').map(folderRow);
    if (at) {
      const up = cardRow(doc, { iconName: 'back', label: jt('remote.pwa.folders.up', 'Up'), data: { key: 'up' } });
      up.lastElementChild.remove();
      up.addEventListener('click', () => { void walk(folderOf(at)); });
      rows.unshift(up);
    }
    // The tapped row goes away with the old folder, and focus must stay in the sheet.
    const held = list.contains(doc.activeElement);
    clear(list);
    if (rows.length) list.append(card(doc, rows));
    if (data.truncated) list.append(el(doc, 'p', { className: 'rp-hint', text: jt('remote.pwa.folders.truncated', 'Only the first folders are shown.') }));
    if (held) sheet.panel.focus({ preventScroll: true });
  }

  async function walk(to) {
    asked += 1;
    const mine = asked;
    move.disabled = true;
    setText(line, '');
    try {
      const data = await transport.command('files.list', { ...target, ...(to ? { path: to } : {}) });
      if (mine !== asked) return;
      at = to;
      draw(data);
    } catch (error) {
      if (mine !== asked) return;
      setText(line, problemText(error, jt));
      const retry = retryButton(doc, 'retry-folders', jt, () => { void walk(to); });
      retry.setAttribute('data-key', 'retry-folders');
      clear(list);
      list.append(retry);
      return;
    }
    setText(where, joinPath(projectName || jt('remote.pwa.files.title', 'Files'), at));
    const there = at === folderOf(path);
    why.hidden = !there;
    move.disabled = there;
  }

  move.addEventListener('click', () => {
    void once('move', async () => {
      setText(line, '');
      let answer;
      try {
        answer = await transport.command('files.move', { ...target, from: path, to: joinPath(at, name) });
      } catch (error) {
        setText(line, problemText(error, jt));
        return;
      }
      sheet.close();
      onMoved?.(answer.path);
    }, move);
  });
  list.append(skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…')));
  void walk('');
}

function deleteSheet(doc, host, {
  transport, jt, target, path, onDeleted,
}) {
  confirmSheet({ host: () => host }, {
    title: jt('remote.pwa.manage.deleteTitle', 'Delete {title}?', { title: baseName(path) }),
    note: jt('remote.pwa.files.deleteNote', 'It goes to the Recycle Bin on your PC.'),
    yes: jt('remote.pwa.manage.delete', 'Delete'),
    no: jt('remote.pwa.manage.keep', 'Keep it'),
    keys: ['confirm-delete', 'keep'],
    run: async (line) => {
      setText(line, '');
      try {
        await transport.command('files.trash', { ...target, path });
      } catch (error) {
        setText(line, problemText(error, jt));
        return false;
      }
      return true;
    },
    done: () => onDeleted?.(),
  });
}

// `kind` is 'file' or 'dir'; `extra` rows come first. Answers the sheet.
function openItemActions({
  state, transport, nav, jt,
}, {
  host, params, path, kind, extra = [], onMoved, onDeleted,
}) {
  const doc = host.ownerDocument;
  const name = baseName(path);
  const target = targetOf(params);
  const file = kind === 'file';
  const line = statusLine(doc);
  const once = createOnce();
  let sheet = null;
  let gone = false;
  const close = () => {
    gone = true;
    sheet.close();
  };
  // A row that opens something else: the sheet goes first, and only one tap counts.
  const row = (key, iconName, label, open) => actionRow(doc, {
    key,
    iconName,
    label,
    onTap: () => {
      if (gone) return;
      close();
      open();
    },
  });
  const rename = jt('remote.pwa.manage.rename', 'Rename');
  const moved = (to) => {
    moveDrafts(state, target, path, to);
    onMoved?.(to);
  };
  const ask = file && actionRow(doc, {
    key: 'ask',
    iconName: 'chat',
    label: jt('remote.pwa.files.askJenny', 'Ask Jenny about this file'),
    onTap: () => {
      void once('ask', async () => {
        setText(line, '');
        const leaving = { ...nav, go: (...to) => { close(); nav.go(...to); } };
        try {
          await askJennyAbout({ state, transport, nav: leaving, jt }, params, path);
        } catch (error) {
          setText(line, problemText(error, jt));
        }
      }, ask);
    },
  });
  const rows = [
    ...extra.map((item) => row(item.key, item.iconName, item.label, item.onPick)),
    ask,
    row('rename', 'pen', rename, () => nameSheet(doc, host, {
      jt,
      title: rename,
      action: jt('remote.pwa.manage.save', 'Save'),
      value: name,
      send: (next) => transport.command('files.move', { ...target, from: path, to: joinPath(folderOf(path), next) }),
      done: (answer) => moved(answer.path),
    })),
    row('move', 'folder', jt('remote.pwa.files.moveTo', 'Move to…'), () => moveSheet(doc, host, {
      transport, jt, target, projectName: params.name, path, onMoved: moved,
    })),
    file && row('save', 'download', saveText(jt), () => openSaveSheet(doc, host, {
      jt,
      title: name,
      load: async () => {
        const answer = await transport.command('files.get', { ...target, path });
        return { name: answer.name || name, blob: await transport.asset(answer.asset_id) };
      },
      problem: (error) => problemText(error, jt),
    })),
    row('delete', 'trash', jt('remote.pwa.manage.delete', 'Delete'), () => deleteSheet(doc, host, {
      transport, jt, target, path, onDeleted,
    })),
  ].filter(Boolean);
  sheet = openSheet(doc, host, { title: name, children: [el(doc, 'p', { className: 'rp-path', text: path }), card(doc, rows), line] });
  return sheet;
}

// Adding to `folder`: a new file, a new folder, or files of this phone. `onMade(path, kind)` follows a new one, and
// `onSent()` follows files that arrived.
function openAddSheet({ transport, jt }, {
  host, params, folder, onMade, onSent,
}) {
  const doc = host.ownerDocument;
  const target = targetOf(params);
  const line = statusLine(doc, 'sending');
  const problems = el(doc, 'div');
  const input = inventoryFileInput(doc, { hidden: true });
  input.multiple = true;
  let sheet = null;
  let sending = false;
  // The sheet was closed or left: nothing more is sent to the PC (JB-519).
  let cancelled = false;

  const make = (kind, title) => {
    sheet.close();
    nameSheet(doc, host, {
      jt,
      title,
      action: jt('remote.pwa.files.create', 'Create'),
      send: (name) => transport.command('files.create', { ...target, path: joinPath(folder, name), kind }),
      done: (answer) => onMade(answer.path, kind),
    });
  };
  const fileTitle = jt('remote.pwa.files.newFile', 'New file');
  const folderTitle = jt('remote.pwa.files.newFolder', 'New folder');
  const rows = [
    actionRow(doc, { key: 'new-file', iconName: 'file', label: fileTitle, onTap: () => make('file', fileTitle) }),
    actionRow(doc, { key: 'new-folder', iconName: 'folder', label: folderTitle, onTap: () => make('folder', folderTitle) }),
    actionRow(doc, {
      key: 'send-file', iconName: 'upload', label: jt('remote.pwa.files.sendFile', 'Send a file from this phone'), onTap: () => input.click(),
    }),
  ];

  const say = (text) => problems.append(el(doc, 'p', { className: 'rp-note rp-notice', text, attrs: { role: 'alert' } }));
  const failed = (name, problem) => say(jt('remote.pwa.files.fileProblem', '{name}: {problem}', { name, problem }));

  // One at a time, so the PC never holds more than one of them.
  async function sendAll(chosen) {
    sending = true;
    for (const row of rows) grey(row, true);
    clear(problems);
    if (chosen.length > SEND_MAX_FILES) say(jt('remote.pwa.files.sendFirst', 'Only the first {count} are sent.', { count: SEND_MAX_FILES }));
    const files = chosen.slice(0, SEND_MAX_FILES);
    let arrived = 0;
    let stopped = false;
    for (const [index, file] of files.entries()) {
      if (cancelled) break;
      setText(line, jt('remote.pwa.files.sending', 'Sending {number} of {count}', { number: index + 1, count: files.length }));
      if (file.size > SEND_MAX_BYTES) {
        failed(file.name, refusedText('file_too_big', jt));
        continue;
      }
      try {
        const { asset_id: assetId } = await transport.upload({ kind: 'raw', name: file.name, scope: 'project_file', targetId: '', bytes: file });
        if (cancelled) break;
        await transport.command('files.put', { ...target, path: joinPath(folder, file.name), asset_id: assetId });
        arrived += 1;
      } catch (error) {
        // A closed passkey check: asking again for each of the rest would only nag.
        if (error?.reason === 'check_needed') { stopped = true; break; }
        failed(file.name, problemText(error, jt));
      }
    }
    setText(line, '');
    sending = false;
    for (const row of rows) grey(row, false);
    if (arrived) {
      showToast(doc, arrived === 1
        ? jt('remote.pwa.files.oneArrived', '1 file arrived.')
        : jt('remote.pwa.files.arrived', '{count} files arrived.', { count: arrived }));
    }
    if (arrived) onSent();
    if (!cancelled && !stopped && !problems.firstChild) sheet.close();
  }

  input.addEventListener('change', () => {
    const chosen = [...(input.files || [])];
    try { input.value = ''; } catch { /* some phones refuse to reset a chooser */ }
    if (chosen.length && !sending) void sendAll(chosen);
  });
  sheet = openSheet(doc, host, {
    title: jt('remote.pwa.files.add', 'Add'),
    children: [el(doc, 'p', { className: 'rp-path', text: joinPath(params.name || jt('remote.pwa.files.title', 'Files'), folder) }), card(doc, rows), line, problems, input],
    onClose: () => { cancelled = true; },
  });
  return sheet;
}

module.exports = { openItemActions, openAddSheet };
