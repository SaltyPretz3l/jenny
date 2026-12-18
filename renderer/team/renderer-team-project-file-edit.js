/* Writing in a team project's Files pane (row 223 Phase 6, the team project changes spec section 3, D3 A, D4 A).
 * The pane (renderer-team-project-file-pane.js) gives this module its hooks; the module owns Edit (the inventory text field, Save with the
 * hash of the text that was opened as `expected_sha256`, so a save made meanwhile refuses), New text file, one file uploaded by button or
 * drop (an existing name asks in a modal first), and the inline upload status / drag-drop line. The host keeps the old version of every
 * write for Changes. No autosave, no timers, no local path (a File is read with `file.arrayBuffer()`); host text is escaped and `dir="auto"`;
 * nothing is logged. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-files'));
    return;
  }
  root.rendererTeamProjectFileEdit = factory(root.rendererTeamProjectFiles);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (explorers) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const INLINE_MAX_BYTES = 524_288;
  const UPLOAD_MAX_BYTES = 67_108_864;
  const SPELLCHECKED = /\.(?:md|markdown|txt)$/iu;
  const GLYPH = {
    add: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>',
    up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12V4M4.5 7.5 8 4l3.5 3.5M3 13h10"/></svg>',
  };
  const encoder = new TextEncoder();
  const bytesOf = (text) => encoder.encode(text).length;
  const nameOf = explorers.nameOf;
  let hints = 0;
  let nodeButton;
  let nodeField;

  const button = (o) => (globalThis.inventory && globalThis.inventory.actionButton
    ? globalThis.inventory.actionButton : nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  const field = (o) => (globalThis.inventoryTextField || (globalThis.inventory && globalThis.inventory.textField)
    || nodeField || (nodeField = require('../inventory/text-field')))(o);
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  const limitText = () => jt('team.projectFiles.editLimit', 'Only text files up to 512 KB can be edited here.');
  const partText = () => jt('team.projectFiles.editPart', 'Only the first 256 KB of this file is shown, so it cannot be edited here.');
  const encodingText = () => jt('team.projectFiles.editEncoding', 'This file is not plain UTF-8 text, so it cannot be edited here.');
  const readerText = (project) => jt('team.projectFiles.editReader', 'Only writers can edit files in {project}.', { project });
  const isConflict = (error) => Boolean(error) && error.reason === 'team_change_conflict';

  /** The lowercase hex SHA-256 of `text`'s UTF-8 bytes. */
  async function sha256Hex(text) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(String(text)));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // The read answer is the file's bytes decoded as UTF-8; the save's expected hash is of those bytes. The decode was
  // exact when nothing was replaced and the text encodes back to `size` bytes; three bytes short is a byte-order mark
  // the decode dropped (put back for the hash and on save). '' or the mark, else null (not editable).
  function markOf(answer) {
    if (answer.text.includes('\uFFFD')) return null;
    const n = bytesOf(answer.text);
    if (n === answer.size) return '';
    return n + 3 === answer.size ? '\uFEFF' : null;
  }

  /** '' when Edit is allowed for this read answer; null when the pane has no writes (no Edit at all); else the reason. */
  function editableReason(answer, { writes, projectName = '' } = {}) {
    if (!writes) return null;
    if (!writes.mayWrite()) return readerText(projectName || jt('team.projects.unnamed', 'A project'));
    const read = answer && answer.ok === true && typeof answer.text === 'string' && !answer.binary && !answer.image && !answer.too_large;
    if (!read || bytesOf(answer.text) > INLINE_MAX_BYTES) return limitText();
    if (answer.truncated) return partText();
    return markOf(answer) === null ? encodingText() : '';
  }

  /** The project folder a drop on this tree row goes to: a folder row's own path, a file row's folder, else the root. */
  function uploadTarget(row) {
    if (!row || !row.dataset) return '';
    const path = row.dataset.ftreePath || '';
    return row.dataset.ftreeKind === 'dir' ? path : explorers.parentOf(path);
  }

  /** The hint goes in with an id (the field's `aria-describedby`): the inventory field does not give its hint one. */
  function withHint(html, id, text, alert = false) {
    const close = '</label>';
    const extra = alert ? ' role="alert" data-error="true"' : '';
    return html.slice(0, html.length - close.length) + '<span class="inv-text-field-hint" id="' + escapeHtml(id) + '"' + extra + '>' + escapeHtml(text) + '</span>' + close;
  }

  // `el`: the pane's element (the module listens on it). `getFile()`: the pane's shown file { path, answer }. `onChange()`: the
  // pane redraws its file. `onSaved(path)`: a write landed (the pane reads the file and the list again). `onExit({ isNew })`: an
  // edit was cancelled. `openNew(path)`: the pane shows an empty file to edit. `say(text)`: one quiet toast.
  function createFileEdit({ doc, el, teamId, projectId, projectName = () => '', call, writes, errorText, has = () => false, getFile = () => null,
    onChange = () => {}, onSaved = () => {}, onExit = () => {}, openNew = () => {}, say = () => {} }) {
    const ids = { team_id: teamId, project_id: projectId };
    const s = { session: null, starting: false, tray: null, uploading: null, drop: '', dropKey: '', tree: null, picked: '', disposed: false, wasOnline: true };
    const project = () => projectName() || jt('team.projects.unnamed', 'A project');
    const mayWrite = () => Boolean(writes && writes.mayWrite());
    const online = () => Boolean(writes && writes.online());
    const part = (name) => el.querySelector('[data-team-files-part="' + name + '"]');
    const action = (name) => el.querySelector('[data-team-files-action="' + name + '"]');
    const rows = () => (s.tree ? [...s.tree.querySelectorAll('.team-ftree__row')] : []);
    const rowAt = (path) => rows().find((r) => r.dataset.ftreePath === path) || null;
    const noWriter = () => (mayWrite() ? '' : readerText(project()));
    const dataset = (name) => ({ 'team-files-action': name });
    const modalApi = teamModal();
    const modal = modalApi ? modalApi.createModalHost({ id: 'team-file-edit', doc, onAction: onModalAction, onClose: onModalClose, onInput }) : null;

    // ------------------------------------------------------------ heads
    function treeActsHtml() {
      if (!writes) return '';
      const reason = noWriter();
      const make = (name, label, glyph, off) => button({ variant: 'ghost', size: 'sm', className: 'btn--icon', ariaLabel: label, title: reason || label,
        disabled: Boolean(reason) || off, dataset: dataset(name), trustedHtml: glyph });
      return make('new-file', jt('team.projectFiles.newFile', 'New text file…'), GLYPH.add, false)
        + make('upload-file', jt('team.projectFiles.uploadFile', 'Upload a file… (up to 64 MB; you can also drop a file on the list)'), GLYPH.up, Boolean(s.uploading));
    }

    function editButtonHtml(answer) {
      const reason = editableReason(answer, { writes, projectName: project() });
      if (reason === null) return '';
      return button({ variant: 'ghost', size: 'sm', label: jt('team.projectFiles.edit', 'Edit'), title: reason || jt('team.projectFiles.editTitle', 'Edit this text file here'),
        disabled: Boolean(reason), dataset: dataset('edit') });
    }

    const offlineText = () => jt('team.projectFiles.editOffline', 'You are offline. Save when the team host is back.');
    const saveBlock = (ss) => (bytesOf(outgoing(ss)) > INLINE_MAX_BYTES ? limitText() : (online() ? '' : offlineText()));
    const saveTitle = (ss) => saveBlock(ss) || jt('team.projectFiles.saveTitle', 'Save this file (Ctrl+S). The old version is kept in Changes.');

    function headActsHtml() {
      const ss = s.session;
      if (!ss) return '';
      return button({ variant: 'ghost', size: 'sm', label: jt('team.projectFiles.cancel', 'Cancel'), title: jt('team.projectFiles.cancelTitle', 'Drop your edits (Esc)'),
        disabled: ss.busy, dataset: dataset('edit-cancel') })
        + button({ variant: 'primary', size: 'sm', label: jt('team.projectFiles.save', 'Save'), title: saveTitle(ss), disabled: ss.busy || Boolean(saveBlock(ss)),
          ariaBusy: ss.busy, dataset: dataset('edit-save') });
    }

    // ------------------------------------------------------------ the editor
    // The field's text has LF ends; a file that had only CRLF ends is written back with them.
    const outgoing = (ss) => ss.mark + (ss.crlf ? ss.text.replace(/\n/g, '\r\n') : ss.text);
    const changed = (ss) => ss.text !== ss.baseline;
    const countText = (ss) => {
      const n = bytesOf(outgoing(ss)).toLocaleString((globalThis.jennyI18n && typeof globalThis.jennyI18n.tag === 'function' && globalThis.jennyI18n.tag()) || undefined);
      return bytesOf(outgoing(ss)) > INLINE_MAX_BYTES ? jt('team.projectFiles.editHintOver', 'Only text files up to 512 KB can be edited here. {n} of 524,288 bytes.', { n })
        : jt('team.projectFiles.editHint', 'Up to 512 KB of text. {n} of 524,288 bytes.', { n });
    };

    function alertHtml(alert) {
      if (!alert) return '';
      const reload = alert.reload ? ' ' + button({ plain: true, className: 'team-thread-link', label: jt('team.projectFiles.editReload', 'Reload'), dataset: dataset('edit-reload') }) : '';
      return '<p class="team-change__note" role="alert" dir="auto">' + escapeHtml(alert.text) + reload + '</p>';
    }

    // What sits above the text: the Esc line, the offline line (live: `update`), the save alert.
    const notesHtml = (ss) => (ss.escArmed ? '<p class="team-change__note" role="status">' + escapeHtml(jt('team.projectFiles.editEsc', 'Press Esc again to drop your edits.')) + '</p>' : '')
      + (online() ? '' : '<p class="team-change__note" role="status" dir="auto">' + escapeHtml(offlineText()) + '</p>') + alertHtml(ss.alert);

    function bodyHtml() {
      const ss = s.session;
      const box = field({ multiline: true, rows: 20, spellcheck: SPELLCHECKED.test(ss.path), ariaLabel: jt('team.projectFiles.editLabel', 'Text of {file}', { file: nameOf(ss.path) }),
        describedBy: ss.hintId, value: ss.text, className: 'team-files-editor', dataset: { 'team-files-editor': 'text' } });
      return notesHtml(ss) + withHint(box, ss.hintId, countText(ss));
    }

    function afterDraw(body, hadFocus) {
      const ss = s.session;
      const box = ss && body.querySelector('[data-team-files-editor="text"]');
      if (!box || !(ss.wantFocus || hadFocus)) return;
      box.focus({ preventScroll: true });
      if (ss.wantFocus) box.setSelectionRange(0, 0);
      ss.wantFocus = false;
    }

    // In-place updates: typing never redraws, so the caret and the focus stay where they are.
    function sync() {
      const ss = s.session;
      if (!ss) return;
      const [save, stop, box, hint] = [action('edit-save'), action('edit-cancel'), el.querySelector('[data-team-files-editor="text"]'), el.querySelector('[id="' + ss.hintId + '"]')];
      if (save) { save.disabled = ss.busy || Boolean(saveBlock(ss)); save.title = saveTitle(ss); save.setAttribute('aria-busy', String(ss.busy)); }
      if (stop) stop.disabled = ss.busy;
      if (box) box.readOnly = ss.busy;
      if (hint) hint.textContent = countText(ss);
    }

    function paintNotes() {
      const body = part('body');
      if (!body || !s.session) return;
      for (const old of body.querySelectorAll('.team-change__note')) old.remove();
      body.insertAdjacentHTML('afterbegin', notesHtml(s.session));
    }

    /** The team's online state may have changed: the offline line and Save follow it in place (the text and caret stay). True when it did. */
    function update() {
      if (s.tray && s.tray.kind !== 'leave' && !mayWrite()) { s.tray = null; syncModal(); }
      const now = online();
      if (now === s.wasOnline) return false;
      s.wasOnline = now;
      if (s.session) { paintNotes(); sync(); }
      return true;
    }

    function open(path, original, expected, mark = '') {
      const text = original.replace(/\r\n?/g, '\n');
      s.session = { path, isNew: expected === null, baseline: text, text, expected, mark, crlf: /\r\n/.test(original) && !/(?:^|[^\r])\n/.test(original),
        busy: false, alert: null, escArmed: false, wantFocus: true, hintId: 'team-files-hint-' + (hints += 1) };
      s.wasOnline = online();
    }

    async function begin() {
      const f = getFile();
      if (s.starting || s.session || !f || !f.answer || editableReason(f.answer, { writes, projectName: project() }) !== '') return;
      s.starting = true;
      const text = f.answer.text;
      const mark = markOf(f.answer);
      let expected;
      try { expected = await sha256Hex(mark + text); } catch (_error) { expected = null; }
      s.starting = false;
      if (s.disposed || getFile() !== f) return;
      if (expected === null) { say(errorText({ reason: '' })); return; }
      open(f.path, text, expected, mark);
      onChange();
    }

    function cancel() {
      const ss = s.session;
      if (!ss || ss.busy) return;
      s.session = null;
      dropAsk();
      onExit({ isNew: ss.isNew });
      const back = action('edit');
      if (back && !ss.isNew) back.focus({ preventScroll: true });
    }

    function alertFor(ss, error) {
      const reason = error && error.reason;
      if (isConflict(error)) {
        return { reload: true, text: ss.isNew ? jt('team.projectFiles.newConflict', '{file} was created by someone else meanwhile. Nothing was saved. Copy your text, then reload to see theirs.', { file: nameOf(ss.path) })
          : jt('team.projectFiles.editConflict', 'Someone saved this file while you were editing. Nothing was saved. Copy your text, then reload to see theirs.') };
      }
      return { reload: false, text: errorText(error) };
    }

    async function save() {
      const ss = s.session;
      if (!ss || ss.busy || saveBlock(ss)) return;
      Object.assign(ss, { busy: true, alert: null, escArmed: false });
      paintNotes();
      sync();
      let answer;
      try { answer = await call('projectFileWrite', { ...ids, path: ss.path, text: outgoing(ss), expected_sha256: ss.expected }); } catch (_error) { answer = null; }
      if (s.disposed || s.session !== ss) return;
      ss.busy = false;
      if (answer && answer.ok === true) {
        s.session = null;
        dropAsk();
        onSaved(ss.path);
        say(jt('team.projectFiles.saved', 'Saved {file}. The old version is in Changes.', { file: nameOf(ss.path) }));
        return;
      }
      ss.alert = alertFor(ss, (answer && answer.error) || { reason: '' });
      paintNotes();
      sync();
    }

    function reload() { const ss = s.session; s.session = null; dropAsk(); if (ss) onSaved(ss.path); }

    function onEditorKey(event) {
      const ss = s.session;
      if (!ss) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!changed(ss) || ss.escArmed) { cancel(); return; }
        ss.escArmed = true;
        paintNotes();
      } else if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 's') {
        event.preventDefault();
        void save();
      }
    }

    // ------------------------------------------------------------ the tray (inline status) and dialogs (modal)
    function drop() { s.session = null; s.tray = null; if (modal) modal.close({ restore: false }); clearDrop(); paintTray(); }
    // The ask is stale once its edit has ended (saved, cancelled, reloaded): restore any prior prompt.
    function dropAsk() {
      if (!s.tray || s.tray.kind !== 'leave') return;
      s.tray = s.tray.prev;
      if (!s.tray && modal) modal.close({ restore: false });
      paintTray();
    }

    /** Leaves the edit, any prompt and the drop line. With `then`, it runs once the edit is gone. An edit with changes asks first ("Discard your
     *  changes to {file}?", in a danger modal): true when it left at once, false when it asked (`then` runs only on Discard) or Save is running. */
    function leave({ then } = {}) {
      const ss = s.session;
      if (ss && ss.busy) return false;
      if (ss && changed(ss)) {
        s.tray = { kind: 'leave', then, prev: s.tray && s.tray.kind === 'leave' ? s.tray.prev : s.tray, file: nameOf(ss.path) };
        paintTray();
        return false;
      }
      drop();
      if (then) then();
      return true;
    }

    function discardAndGo() {
      const then = s.tray && s.tray.kind === 'leave' ? s.tray.then : null;
      drop();
      if (then) then();
    }

    function modalSpec() {
      const t = s.tray;
      if (!t || s.disposed) return null;
      if (t.kind === 'leave' ? !s.session : !mayWrite()) { s.tray = null; return null; }
      if (t.kind === 'new') {
        const hint = t.error || jt('team.projectFiles.newHint', 'A path in this project, such as notes/meeting.md or JENNY.md.');
        const box = withHint(field({ id: 'team-files-new-path', label: jt('team.projectFiles.newLabel', 'New file'), describedBy: t.hintId, value: t.value,
          dataset: { 'team-files-new': 'path' } }), t.hintId, hint, Boolean(t.error));
        return { key: 'new:' + t.hintId, title: jt('team.projectFiles.newTitle', 'New text file'), bodyHtml: '<div class="team-modal-form">' + box + '</div>',
          actions: [{ id: 'cancel', label: jt('team.projectFiles.trayCancel', 'Cancel') }, { id: 'create', label: jt('team.projectFiles.create', 'Create'), variant: 'primary' }],
          initialFocus: 'field', submitAction: 'create', restoreFocus: () => action('new-file') };
      }
      if (t.kind === 'replace') {
        return { key: 'replace:' + t.path, tone: 'danger', title: jt('team.projectFiles.replaceLabel', 'Replace a file'),
          summary: jt('team.projectFiles.replaceAsk', '{file} is already in {folder}. Replace it? If the current file is 32 MB or less, a copy is kept in Changes so you can put it back.', { file: t.file.name, folder: t.folder || project() }),
          actions: [{ id: 'cancel', label: jt('team.projectFiles.trayCancel', 'Cancel') }, { id: 'replace', label: jt('team.projectFiles.replace', 'Replace'), variant: 'primary' }],
          restoreFocus: () => action('upload-file') };
      }
      return { key: 'leave:' + t.file, tone: 'danger', title: jt('team.projectFiles.leaveLabel', 'Leave this edit'),
        summary: jt('team.projectFiles.leaveAsk', 'Discard your changes to {file}?', { file: t.file }),
        actions: [{ id: 'cancel', label: jt('team.projectFiles.leaveKeep', 'Keep editing') }, { id: 'discard', label: jt('team.projectFiles.leaveDiscard', 'Discard'), variant: 'primary' }],
        restoreFocus: () => el.querySelector('[data-team-files-editor="text"]') };
    }

    function syncModal() { if (modal) modal.sync(modalSpec()); }

    function onModalAction(id) {
      if (id === 'create') createNew();
      else if (id === 'discard') discardAndGo();
      else if (id === 'replace') {
        if (!s.tray || s.tray.kind !== 'replace' || !mayWrite()) { s.tray = null; if (modal) modal.close({ restore: false }); return; }
        if (s.uploading) { busyUpload(); return; }
        void send(s.tray.file, s.tray.path, s.tray.folder, true);
      }
    }

    function onModalClose() {
      if (s.tray && s.tray.kind === 'leave' && s.tray.prev) { s.tray = s.tray.prev; syncModal(); return false; }
      s.tray = null;
    }

    function trayHtml() {
      if (!s.uploading) return '';
      return '<div class="team-change-confirm"><p role="status" dir="auto">' + escapeHtml(jt('team.projectFiles.uploading', 'Uploading {file}…', { file: s.uploading.name })) + '</p></div>';
    }

    function paintDrop() {
      const slot = part('tray');
      if (!slot) return;
      for (const old of slot.querySelectorAll('.team-files-drop')) old.remove();
      if (s.drop) slot.insertAdjacentHTML('afterbegin', '<p class="team-files-drop" role="status" dir="auto">' + escapeHtml(s.drop) + '</p>');
    }

    function paintTray() {
      const [slot, up] = [part('tray'), action('upload-file')];
      if (slot) { slot.innerHTML = trayHtml(); paintDrop(); }
      if (up && !noWriter()) up.disabled = Boolean(s.uploading);
      syncModal();
    }

    // The folder the toolbar buttons use: the row last picked in the list, else the shown file's row, else the root.
    const pickedFolder = () => uploadTarget(rowAt(s.picked) || rows().find((r) => r.getAttribute('aria-current') === 'true') || null);

    function openNewTray(dirOverride) {
      if (!mayWrite()) return;
      const folder = typeof dirOverride === 'string' ? dirOverride : pickedFolder();
      s.tray = { kind: 'new', value: folder ? folder + '/' : '', hintId: 'team-files-hint-' + (hints += 1), error: '' };
      paintTray();
      const input = modal && modal.mount() && modal.mount().querySelector('[data-team-files-new="path"]');
      if (input) input.setSelectionRange(input.value.length, input.value.length);
    }

    function refuseNew(text) {
      if (!s.tray || s.tray.kind !== 'new') return;
      s.tray.error = text;
      syncModal();
      const input = modal && modal.mount() && modal.mount().querySelector('[data-team-files-new="path"]');
      if (input) { input.setAttribute('aria-invalid', 'true'); input.focus({ preventScroll: true }); }
    }

    function createNew() {
      const t = s.tray;
      if (!t || t.kind !== 'new') return;
      if (!mayWrite()) { s.tray = null; if (modal) modal.close({ restore: false }); return; }
      const path = t.value.trim();
      if (!explorers.isPath(path)) { refuseNew(jt('team.projectFiles.newInvalid', 'Use a path inside this project, with no .. and no leading slash.')); return; }
      if (has(path)) { refuseNew(jt('team.projectFiles.newExists', '{file} is already in the project. Open it and press Edit to change it.', { file: path })); return; }
      s.tray = null;
      if (modal) modal.close({ restore: false });
      openNew(path);
    }

    // ------------------------------------------------------------ upload
    async function fileInputFactory() {
      const g = globalThis;
      const ready = () => typeof g.inventoryFileInput === 'function';
      if (!ready() && g.scriptLoaderUtils && typeof g.scriptLoaderUtils.ensureScript === 'function') await g.scriptLoaderUtils.ensureScript({ src: 'renderer/inventory/file-input.js', isReady: ready });
      return ready() ? g.inventoryFileInput : (typeof require === 'function' ? require('../inventory/file-input') : null);
    }

    async function choose(dirOverride) {
      if (!mayWrite()) return;
      if (s.uploading) { busyUpload(); return; }
      const make = await fileInputFactory();
      if (!make || s.disposed) return;
      const folder = typeof dirOverride === 'string' ? dirOverride : pickedFolder();
      const input = make(doc, { hidden: true });
      input.addEventListener('change', () => { const file = input.files && input.files[0]; if (file) void upload(file, folder); });
      input.click();
    }

    const busyUpload = () => say(jt('team.projectFiles.uploadBusy', 'One upload at a time. Wait for {file} to finish.', { file: s.uploading.name }));
    const tooBig = (name) => jt('team.projectFiles.uploadTooBig', '{file} is over 64 MB, the most one upload can carry.', { file: name });

    async function upload(file, folder) {
      if (!mayWrite()) return;
      if (s.uploading) { busyUpload(); return; }
      const name = String(file.name || '');
      const path = folder ? folder + '/' + name : name;
      if (file.size > UPLOAD_MAX_BYTES) { say(tooBig(name)); return; }
      if (!file.size) { say(jt('team.projectFiles.uploadEmpty', '{file} is empty, so there is nothing to upload.', { file: name })); return; }
      if (!explorers.isPath(path)) { say(jt('team.projectFiles.uploadName', '{file} cannot be added: its name is not allowed in a project.', { file: name })); return; }
      if (has(path)) { askReplace(file, path, folder); return; }
      await send(file, path, folder, false);
    }

    function askReplace(file, path, folder) {
      s.tray = { kind: 'replace', file, path, folder };
      paintTray();
    }

    function uploadFailed(error, file, path, folder, replace) {
      if (isConflict(error)) {
        if (replace) say(jt('team.projectFiles.replaceChanged', '{file} changed while you were uploading. Nothing was replaced.', { file: file.name }));
        else askReplace(file, path, folder);
        return;
      }
      const reason = error && error.reason;
      const said = { team_upload_size_limit: () => tooBig(file.name),
        team_upload_limit: () => jt('team.projectFiles.uploadHostBusy', 'The team host is busy with another upload. Try again in a moment.') };
      say(Object.hasOwn(said, reason) ? said[reason]() : errorText(error || { reason: '' }));
    }

    async function send(file, path, folder, replace) {
      s.tray = null;
      s.uploading = { name: file.name };
      if (modal) modal.close({ restore: false });
      paintTray();
      let answer;
      try { answer = await call('projectFileUpload', { ...ids, path, bytes: new Uint8Array(await file.arrayBuffer()), replace }); } catch (_error) { answer = null; }
      s.uploading = null;
      if (s.disposed) return;
      paintTray();
      if (answer && answer.ok === true) {
        onSaved(path);
        say(replace ? jt('team.projectFiles.replaced', 'Replaced {file}. The old version is in Changes.', { file: file.name })
          : jt('team.projectFiles.added', 'Added {file} to {folder}.', { file: file.name, folder: folder || project() }));
        return;
      }
      uploadFailed((answer && answer.error) || { reason: '' }, file, path, folder, replace);
    }

    // ------------------------------------------------------------ the drop
    const dragFiles = (event) => Boolean(event.dataTransfer) && Array.from(event.dataTransfer.types || []).includes('Files');
    const rowOfEvent = (event) => (event.target && event.target.closest ? event.target.closest('.team-ftree__row') : null);

    function clearDrop() {
      Object.assign(s, { dropKey: '', drop: '' });
      for (const row of rows()) row.classList.remove('team-ftree__row--over');
      paintDrop();
    }

    function onDragOver(event) {
      if (!mayWrite() || !dragFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
      const folder = uploadTarget(rowOfEvent(event));
      const item = event.dataTransfer.items && event.dataTransfer.items[0];
      const file = item && typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      const name = file && file.name ? String(file.name) : '';
      if (s.dropKey === folder + '\n' + name) return;
      clearDrop();
      s.dropKey = folder + '\n' + name;
      const tint = folder ? rowAt(folder) : null;
      if (tint) tint.classList.add('team-ftree__row--over');
      s.drop = name ? jt('team.projectFiles.dropNamed', 'Drop to add {file} to {folder}', { file: name, folder: folder || project() })
        : jt('team.projectFiles.dropAny', 'Drop to add a file to {folder}', { folder: folder || project() });
      paintDrop();
    }

    function onDragLeave(event) { if (!(event.relatedTarget && s.tree && s.tree.contains(event.relatedTarget))) clearDrop(); }

    function onDrop(event) {
      if (!mayWrite() || !dragFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const folder = uploadTarget(rowOfEvent(event));
      const list = Array.from(event.dataTransfer.files || []);
      const items = event.dataTransfer.items || [];
      const entry = items[0] && typeof items[0].webkitGetAsEntry === 'function' ? items[0].webkitGetAsEntry() : null;
      clearDrop();
      if (list.length > 1 || items.length > 1) { say(jt('team.projectFiles.dropMany', 'Drop one file at a time.')); return; }
      if (entry && entry.isDirectory) { say(jt('team.projectFiles.dropFolder', 'Drop one file here; upload folders with Upload folder.')); return; }
      const file = list[0] || (items[0] && typeof items[0].getAsFile === 'function' ? items[0].getAsFile() : null);
      if (file) void upload(file, folder);
    }

    function onPick(event) { const row = rowOfEvent(event); if (row) s.picked = row.dataset.ftreePath || ''; }
    const treeListeners = [['dragover', onDragOver], ['dragleave', onDragLeave], ['drop', onDrop], ['click', onPick], ['focusin', onPick]];

    function unbindTree() {
      if (!s.tree) return;
      for (const [type, fn] of treeListeners) s.tree.removeEventListener(type, fn);
      Object.assign(s, { tree: null, dropKey: '', drop: '' });
    }

    /** The list's element: it takes drops, and a click or focus on a row picks the folder the toolbar buttons use. */
    function bindTree(tree) {
      unbindTree();
      if (!tree || s.disposed) return;
      for (const [type, fn] of treeListeners) tree.addEventListener(type, fn);
      s.tree = tree;
    }

    // ------------------------------------------------------------ events on the pane
    function onClick(event) {
      const target = event.target && event.target.closest ? event.target.closest('[data-team-files-action]') : null;
      if (!target || target.disabled || !el.contains(target)) return;
      switch (target.dataset.teamFilesAction) {
        case 'edit': void begin(); return;
        case 'edit-cancel': cancel(); return;
        case 'edit-save': void save(); return;
        case 'edit-reload': reload(); return;
        case 'new-file': openNewTray(); return;
        case 'upload-file': void choose(); return;
        default:
      }
    }
    function onInput(event) {
      const d = event.target && event.target.dataset;
      if (d && d.teamFilesEditor === 'text' && s.session) { s.session.text = event.target.value; sync(); } else if (d && d.teamFilesNew === 'path' && s.tray) s.tray.value = event.target.value;
    }
    function onKeydown(event) {
      const d = event.target && event.target.dataset;
      if (d && d.teamFilesEditor === 'text') onEditorKey(event);
    }
    for (const [type, fn] of [['click', onClick], ['input', onInput], ['keydown', onKeydown]]) el.addEventListener(type, fn);

    return {
      treeActsHtml, editButtonHtml, headActsHtml, bodyHtml, afterDraw, bindTree, unbindTree,
      openNewTray, choose, uploading: () => Boolean(s.uploading), writeReason: () => noWriter() || (online() ? '' : offlineText()),
      /** The pane shows a file that does not exist yet and this module edits it (its Save must find no file). */
      beginNew: (path) => open(path, '', null),
      active: () => s.session !== null,
      /** An edit that Esc, Back or another file would ask about: it holds changes, or Save is running. */
      dirty: () => s.session !== null && (changed(s.session) || s.session.busy),
      update,
      /** The pane leaves the file or the list: `leave({ then })` (see above). The edit, the tray and the drop line go. A running upload goes on. */
      leave,
      /** The pane drew its frame again: the tray is drawn into the new slot. */
      paintTray,
      dispose() {
        if (s.disposed) return;
        Object.assign(s, { disposed: true, session: null, tray: null });
        if (modal) modal.dispose();
        unbindTree();
        for (const [type, fn] of [['click', onClick], ['input', onInput], ['keydown', onKeydown]]) el.removeEventListener(type, fn);
      },
    };
  }

  return { createFileEdit, sha256Hex, editableReason, uploadTarget, INLINE_MAX_BYTES, UPLOAD_MAX_BYTES };
});
