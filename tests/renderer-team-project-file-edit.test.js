'use strict';

// new-test-file: row 223 Phase 6 Files editing and upload, a new surface
// A project's Files pane for a writer: Edit in place, New text file, one file uploaded by button or drop, the tray
// that asks before it replaces. The pane runs alone in a DOM shim over a stub `call`; the module's pure helpers are
// checked directly.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { JSDOM } = require('jsdom');

const { settle, trackFrames } = require('./helpers/team-settings-harness');
const edit = require('../renderer/team/renderer-team-project-file-edit');
const panes = require('../renderer/team/renderer-team-project-file-pane');

const TEAM = 'team_BBBBBBBBBBBBBBBBBBBBBB';
const PROJECT = 'project_aaaaaaaaaaaa';
const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const ENTRIES = [
  { path: 'README.md', size: 20, kind: 'file' }, { path: 'notes', size: 0, kind: 'dir' }, { path: 'notes/todo.txt', size: 5, kind: 'file' },
  { path: 'src', size: 0, kind: 'dir' }, { path: 'src/app.js', size: 9, kind: 'file' }, { path: 'zeta.bin', size: 4, kind: 'file' },
];
const LIST = { ok: true, entries: ENTRIES, next_cursor: null, total: ENTRIES.length, capped: false };
const textRead = (path, text, over = {}) => ({ ok: true, path, size: Buffer.byteLength(text), text, truncated: false, binary: false, ...over });
const refused = (reason) => ({ ok: false, error: { code: '', reason } });
const WRITE_OK = { ok: true, sha256: 'f'.repeat(64), size: 3, snapshot_id: 'snap_1' };

async function flush(rounds = 4) { for (let i = 0; i < rounds; i += 1) await settle(); }

// One pane over a stub call. `answers[method]` is a value or a function of the payload.
function mount(t, { answers = {}, writes = { mayWrite: () => true, online: () => true }, mode = 'column' } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { pretendToBeVisual: true });
  const untrackFrames = trackFrames(dom.window); // the pane draws on an animation frame, which `flush` waits for
  const saved = ['window', 'document', 'inventory', 'inventoryTextField'].map((k) => [k, globalThis[k]]);
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const action = require('../renderer/inventory/action-button');
  globalThis.inventory = { actionButton: action.actionButton || action, segmentedControl: require('../renderer/inventory/segmented-control') };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  const calls = [];
  const all = { projectFiles: LIST, projectFileRead: (p) => textRead(p.path, 'hello\nworld\n'), projectFileWrite: WRITE_OK, projectFileUpload: WRITE_OK, ...answers };
  const call = async (method, payload) => {
    calls.push({ method, payload });
    const answer = all[method];
    return typeof answer === 'function' ? answer(payload) : answer;
  };
  const el = dom.window.document.getElementById('root');
  const chosen = [];
  const proto = dom.window.HTMLInputElement.prototype;
  const realClick = proto.click;
  proto.click = function click() { if (this.type === 'file') chosen.push(this); else realClick.call(this); };
  const pane = panes.createPane({ el, teamId: TEAM, projectId: PROJECT, projectName: 'jenny-site', call, mode, writes: writes || undefined });
  t.after(() => {
    pane.dispose();
    untrackFrames();
    panes.closeWorkspace();
    proto.click = realClick;
    for (const [k, v] of saved) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
  });
  const h = {
    el, pane, calls, window: dom.window, chosen,
    sent: (m) => calls.filter((c) => c.method === m).map((c) => c.payload),
    q: (s) => el.querySelector(s),
    qa: (s) => [...el.querySelectorAll(s)],
    act: (name) => el.querySelector(`[data-team-files-action="${name}"]`),
    modal: (s) => { const m = dom.window.document.querySelector('[data-step-modal]'); return s ? (m ? m.querySelector(s) : null) : m; },
    mAct: (id) => dom.window.document.querySelector(`[data-step-modal] [data-step-modal-action="${id}"]`),
    row: (path) => [...el.querySelectorAll('.team-ftree__row')].find((r) => r.dataset.ftreePath === path),
    toast: () => (el.querySelector('.team-copied') || { textContent: '' }).textContent,
    field: () => el.querySelector('[data-team-files-editor="text"]'),
    active: () => dom.window.document.activeElement,
    type(field, value) { field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true })); },
    key(target, key, extra = {}) {
      const event = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
      target.dispatchEvent(event);
      return event;
    },
    drag(type, target, { files = [], types = ['Files'], entry = { isDirectory: false }, related = null } = {}) {
      const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
      const items = files.map((file) => ({ kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => entry }));
      const dataTransfer = { types, files, items, dropEffect: '' };
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
      Object.defineProperty(event, 'relatedTarget', { value: related });
      target.dispatchEvent(event);
      return { event, dataTransfer };
    },
  };
  return h;
}

async function openFile(h, path = 'README.md') {
  await flush();
  h.row(path).click();
  await flush();
}
async function startEdit(h, path) {
  await openFile(h, path);
  h.act('edit').click();
  await flush();
}
const fileOf = (name, bytes) => ({ name, size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
const BIG = (name) => ({ name, size: edit.UPLOAD_MAX_BYTES + 1, arrayBuffer: async () => { throw new Error('never read'); } });

// ------------------------------------------------------------ the pure helpers

test('sha256Hex is the lowercase hex of the UTF-8 bytes', async () => {
  assert.equal(await edit.sha256Hex('héllo'), sha('héllo'));
  assert.equal(await edit.sha256Hex(''), sha(''));
  assert.deepEqual([edit.INLINE_MAX_BYTES, edit.UPLOAD_MAX_BYTES], [524288, 67108864]);
});

test('editableReason: no writes is null, a reader and every file Edit cannot take get their sentence, allowed text is empty', () => {
  const ok = textRead('a.txt', 'hi');
  const writes = { mayWrite: () => true, online: () => true };
  const LIMIT = 'Only text files up to 512 KB can be edited here.';
  assert.equal(edit.editableReason(ok, { projectName: 'jenny-site' }), null);
  assert.equal(edit.editableReason(ok, { writes: { mayWrite: () => false, online: () => true }, projectName: 'jenny-site' }), 'Only writers can edit files in jenny-site.');
  assert.equal(edit.editableReason(ok, { writes, projectName: 'jenny-site' }), '');
  for (const over of [{ binary: true }, { image: { mime: 'image/png', data_base64: 'AA==' } }, { too_large: true }]) {
    assert.equal(edit.editableReason({ ...ok, ...over }, { writes }), LIMIT, JSON.stringify(Object.keys(over)));
  }
  assert.equal(edit.editableReason({ ...ok, truncated: true }, { writes }), 'Only the first 256 KB of this file is shown, so it cannot be edited here.');
  // A decode that replaced bytes (a U+FFFD, or a byte count that does not match) is not the file's bytes.
  const ENCODING = 'This file is not plain UTF-8 text, so it cannot be edited here.';
  assert.equal(edit.editableReason(textRead('a.txt', 'a\uFFFDb'), { writes }), ENCODING);
  assert.equal(edit.editableReason(textRead('a.txt', 'ab', { size: 3 }), { writes }), ENCODING);
  assert.equal(edit.editableReason(textRead('a.txt', 'ab', { size: 5 }), { writes }), '', 'three bytes over is a dropped byte-order mark');
  assert.equal(edit.editableReason(null, { writes }), LIMIT);
  assert.equal(edit.editableReason({ ok: false, error: {} }, { writes }), LIMIT);
  assert.equal(edit.editableReason(textRead('a.txt', 'a'.repeat(524289)), { writes }), LIMIT);
  assert.equal(edit.editableReason(textRead('a.txt', 'é'.repeat(262145)), { writes }), LIMIT, 'counted in UTF-8 bytes, not characters');
  assert.equal(edit.editableReason(textRead('a.txt', 'a'.repeat(524288)), { writes }), '');
});

test('uploadTarget: a folder row is its own path, a file row its folder, a root file or no row the root', () => {
  const row = (path, kind) => ({ dataset: { ftreePath: path, ftreeKind: kind } });
  assert.equal(edit.uploadTarget(row('src/styles', 'dir')), 'src/styles');
  assert.equal(edit.uploadTarget(row('src/styles/tokens.css', 'file')), 'src/styles');
  assert.equal(edit.uploadTarget(row('README.md', 'file')), '');
  assert.equal(edit.uploadTarget(null), '');
});

// ------------------------------------------------------------ Edit

test('a reader and a binary file get Edit greyed with the reason; a pane without writes has no Edit, New file or Upload at all', async (t) => {
  const reader = mount(t, { writes: { mayWrite: () => false, online: () => true } });
  await openFile(reader);
  assert.equal(reader.act('edit').disabled, true);
  assert.equal(reader.act('edit').getAttribute('title'), 'Only writers can edit files in jenny-site.');
  reader.act('back').click();
  assert.deepEqual(['new-file', 'upload-file'].map((a) => [reader.act(a).disabled, reader.act(a).getAttribute('title')]),
    [[true, 'Only writers can edit files in jenny-site.'], [true, 'Only writers can edit files in jenny-site.']]);

  const binary = mount(t, { answers: { projectFileRead: (p) => textRead(p.path, '', { binary: true }) } });
  await openFile(binary, 'zeta.bin');
  assert.equal(binary.act('edit').disabled, true);
  assert.equal(binary.act('edit').getAttribute('title'), 'Only text files up to 512 KB can be edited here.');

  const plain = mount(t, { writes: null });
  await openFile(plain);
  assert.equal(plain.act('edit'), null);
  plain.act('back').click();
  assert.deepEqual(['new-file', 'upload-file', 'edit'].map((a) => plain.act(a)), [null, null, null]);
  const dropped = plain.drag('dragover', plain.row('README.md'), { files: [fileOf('a.txt', Buffer.from('x'))] });
  assert.equal(dropped.event.defaultPrevented, false, 'no writes: the drag is left to the conversation behind');
  plain.drag('drop', plain.row('README.md'), { files: [fileOf('a.txt', Buffer.from('x'))] });
  await flush();
  assert.equal(plain.sent('projectFileUpload').length, 0);
});

test('Edit opens the text field on the file: spellcheck for Markdown, a byte count that follows the typing, the focus at the start', async (t) => {
  const h = mount(t, { answers: { projectFileRead: (p) => textRead(p.path, 'héllo\n') } });
  await startEdit(h);
  const field = h.field();
  assert.equal(field.value, 'héllo\n');
  assert.equal(field.getAttribute('rows'), '20');
  assert.equal(field.getAttribute('spellcheck'), 'true');
  assert.equal(field.getAttribute('aria-label'), 'Text of README.md');
  assert.ok(field.closest('.team-files-editor'), 'the inventory wrapper carries the class');
  const hint = h.el.querySelector('#' + field.getAttribute('aria-describedby'));
  assert.equal(hint.textContent, 'Up to 512 KB of text. 7 of 524,288 bytes.');
  assert.equal(h.active(), field);
  h.type(field, 'héllo wörld\n');
  assert.equal(hint.textContent, 'Up to 512 KB of text. 14 of 524,288 bytes.');
  assert.deepEqual(['edit-cancel', 'edit-save'].map((a) => h.act(a).textContent.trim()), ['Cancel', 'Save']);
  assert.equal(h.act('edit-cancel').getAttribute('title'), 'Drop your edits (Esc)');
  assert.equal(h.act('edit-save').getAttribute('title'), 'Save this file (Ctrl+S). The old version is kept in Changes.');
  assert.ok(h.act('edit-save').className.includes('btn--primary'));
  assert.deepEqual(['back', 'copy', 'workspace', 'close', 'edit'].map((a) => h.act(a)), [null, null, null, null, null], 'only Cancel and Save while editing');
  assert.equal(h.q('[data-inv-segmented]'), null);
  // A source file is not spell-checked.
  h.act('edit-cancel').click();
  h.act('back').click();
  h.row('src').click();
  h.row('src/app.js').click();
  await flush();
  h.act('edit').click();
  await flush();
  assert.equal(h.field().getAttribute('spellcheck'), 'false');
});

test('Save sends the hash of the text that was opened and the new text, then reads the file and the list again', async (t) => {
  const h = mount(t, { answers: { projectFileRead: (p) => textRead(p.path, 'one\n') } });
  await startEdit(h);
  h.type(h.field(), 'two\n');
  h.act('edit-save').click();
  assert.equal(h.act('edit-save').disabled, true, 'busy while it runs');
  assert.equal(h.act('edit-cancel').disabled, true);
  await flush();
  assert.deepEqual(h.sent('projectFileWrite'), [{ team_id: TEAM, project_id: PROJECT, path: 'README.md', text: 'two\n', expected_sha256: sha('one\n') }]);
  assert.equal(h.sent('projectFileRead').length, 2, 'the file is read again');
  assert.equal(h.sent('projectFiles').length, 2, 'and so is the list');
  assert.equal(h.field(), null, 'back to the file');
  assert.ok(h.act('edit'), 'Edit is offered again');
  assert.equal(h.toast(), 'Saved README.md. The old version is in Changes.');
});

test('a file with Windows line ends keeps them when saved; the hash is of the bytes that were read', async (t) => {
  const h = mount(t, { answers: { projectFileRead: (p) => textRead(p.path, 'a\r\nb\r\n') } });
  await startEdit(h);
  assert.equal(h.field().value, 'a\nb\n');
  h.type(h.field(), 'a\nc\n');
  h.act('edit-save').click();
  await flush();
  assert.deepEqual(h.sent('projectFileWrite').map((p) => [p.text, p.expected_sha256]), [['a\r\nc\r\n', sha('a\r\nb\r\n')]]);
});

test('a file with a byte-order mark keeps it when saved; the hash is of the bytes with the mark', async (t) => {
  const h = mount(t, { answers: { projectFileRead: (p) => textRead(p.path, 'one\n', { size: 7 }) } });
  await startEdit(h);
  assert.equal(h.field().value, 'one\n');
  h.type(h.field(), 'two\n');
  h.act('edit-save').click();
  await flush();
  assert.deepEqual(h.sent('projectFileWrite').map((p) => [p.text, p.expected_sha256]), [['\uFEFFtwo\n', sha('\uFEFFone\n')]]);
});

test('Ctrl+S and Cmd+S in the field save and stop the browser\'s own save', async (t) => {
  const h = mount(t);
  await startEdit(h);
  h.type(h.field(), 'x');
  const event = h.key(h.field(), 's', { ctrlKey: true });
  assert.equal(event.defaultPrevented, true);
  await flush();
  assert.equal(h.sent('projectFileWrite').length, 1);
  h.act('edit').click();
  await flush();
  h.key(h.field(), 'S', { metaKey: true });
  await flush();
  assert.equal(h.sent('projectFileWrite').length, 2);
});

test('a conflict keeps the text and says so with Reload; Reload leaves the editor and reads the file again', async (t) => {
  const h = mount(t, { answers: { projectFileWrite: refused('team_change_conflict') } });
  await startEdit(h);
  h.type(h.field(), 'mine');
  h.act('edit-save').click();
  await flush();
  const alert = h.q('[role="alert"]');
  assert.equal(alert.className, 'team-change__note');
  assert.match(alert.textContent, /^Someone saved this file while you were editing\. Nothing was saved\. Copy your text, then reload to see theirs\./);
  assert.equal(h.field().value, 'mine', 'the text is untouched');
  assert.equal(h.act('edit-save').disabled, false, 'Save is available again');
  assert.equal(h.act('edit-reload').textContent.trim(), 'Reload');
  h.act('edit-reload').click();
  await flush();
  assert.equal(h.field(), null);
  assert.equal(h.sent('projectFileRead').length, 2);
});

test('a file Jenny is waiting on and any other refusal say so in the same place; the text stays', async (t) => {
  let answer = refused('team_change_pending');
  const h = mount(t, { answers: { projectFileWrite: () => answer } });
  await startEdit(h);
  h.type(h.field(), 'mine');
  h.act('edit-save').click();
  await flush();
  assert.equal(h.q('[role="alert"]').textContent.trim(), 'Jenny is waiting for approval to change this file. Answer that first.');
  assert.equal(h.act('edit-reload'), null, 'nothing to reload for this one');
  answer = refused('role_forbidden');
  h.act('edit-save').click();
  await flush();
  assert.equal(h.qa('[role="alert"]').length, 1, 'one alert at a time');
  assert.notEqual(h.q('[role="alert"]').textContent.trim(), 'Jenny is waiting for approval to change this file. Answer that first.');
  assert.equal(h.field().value, 'mine');
});

test('Esc on unchanged text cancels at once; on changed text the first Esc asks, the second drops the edits', async (t) => {
  const h = mount(t);
  await startEdit(h);
  const first = h.key(h.field(), 'Escape');
  assert.equal(first.defaultPrevented, true);
  assert.equal(h.field(), null, 'nothing was changed: gone at once');
  assert.equal(h.sent('projectFileWrite').length, 0);
  assert.equal(h.active(), h.act('edit'), 'the focus returns to Edit');
  h.act('edit').click();
  await flush();
  h.type(h.field(), 'changed');
  h.key(h.field(), 'Escape');
  assert.ok(h.field(), 'still editing');
  assert.equal(h.q('[role="status"].team-change__note').textContent, 'Press Esc again to drop your edits.');
  h.key(h.field(), 'Escape');
  assert.equal(h.field(), null);
  assert.equal(h.sent('projectFileWrite').length, 0);
});

test('over 524,288 bytes Save is disabled with its reason and the hint says so; offline Save is disabled with its own', async (t) => {
  let online = true;
  const h = mount(t, { writes: { mayWrite: () => true, online: () => online } });
  await startEdit(h);
  const hint = () => h.el.querySelector('#' + h.field().getAttribute('aria-describedby')).textContent;
  h.type(h.field(), 'a'.repeat(524288));
  assert.equal(h.act('edit-save').disabled, false);
  h.type(h.field(), 'a'.repeat(524289));
  assert.equal(h.act('edit-save').disabled, true);
  assert.equal(h.act('edit-save').getAttribute('title'), 'Only text files up to 512 KB can be edited here.');
  assert.match(hint(), /^Only text files up to 512 KB can be edited here\. 524,289 of 524,288 bytes\.$/);
  h.act('edit-cancel').click();
  online = false;
  h.act('edit').click();
  await flush();
  assert.equal(h.act('edit-save').disabled, true);
  assert.equal(h.act('edit-save').getAttribute('title'), 'You are offline. Save when the team host is back.');
  h.type(h.field(), 'x');
  assert.equal(h.act('edit-save').disabled, true);
  assert.equal(h.sent('projectFileWrite').length, 0);
});

// ------------------------------------------------------------ New text file

test('New text file: the tray opens at the folder of the picked row; a bad path and an existing one are refused in the hint', async (t) => {
  const h = mount(t);
  await flush();
  h.row('notes').click();
  await flush();
  assert.equal(h.act('new-file').getAttribute('title'), 'New text file…');
  assert.ok(h.act('new-file').querySelector('svg path'));
  h.act('new-file').click();
  const dialog = () => h.modal('[role="dialog"][aria-modal="true"]');
  const input = () => h.modal('input');
  assert.ok(dialog() && h.q('.team-change-confirm') === null, 'opens in a centered modal, not inline');
  assert.equal(dialog().querySelector('.inv-text-field-label').textContent, 'New file');
  assert.deepEqual([input().value, input().selectionStart], ['notes/', 6]);
  assert.equal(h.active(), input());
  const hint = () => h.modal('#' + input().getAttribute('aria-describedby')).textContent;
  assert.equal(hint(), 'A path in this project, such as notes/meeting.md or JENNY.md.');
  assert.deepEqual([...dialog().querySelectorAll('.inv-step-modal-actions button')].map((b) => b.textContent.trim()), ['Cancel', 'Create']);
  h.type(input(), '../etc/x');
  h.mAct('create').click();
  assert.equal(hint(), 'Use a path inside this project, with no .. and no leading slash.');
  assert.equal(input().getAttribute('aria-invalid'), 'true');
  h.type(input(), 'NOTES/TODO.TXT');
  h.mAct('create').click();
  assert.equal(hint(), 'NOTES/TODO.TXT is already in the project. Open it and press Edit to change it.');
  assert.equal(h.sent('projectFileWrite').length, 0);
  assert.ok(h.modal(), 'the modal stays open');
  h.mAct('cancel').click();
  assert.equal(h.modal(), null);
  assert.equal(h.active(), h.act('new-file'), 'the focus returns to the button');
});

test('a valid new name opens the empty editor; Save writes with expected_sha256 null and a conflict names the file', async (t) => {
  let answer = WRITE_OK;
  const h = mount(t, { answers: { projectFileWrite: () => answer } });
  await flush();
  h.act('new-file').click();
  h.type(h.modal('input'), 'docs/plan.md');
  h.mAct('create').click();
  await flush();
  assert.equal(h.q('.team-preview__name').textContent, 'plan.md');
  assert.equal(h.field().value, '');
  assert.equal(h.modal(), null, 'the modal closes');
  assert.equal(h.sent('projectFileRead').length, 0, 'a file that does not exist yet is not read');
  h.type(h.field(), '# Plan\n');
  answer = refused('team_change_conflict');
  h.act('edit-save').click();
  await flush();
  assert.match(h.q('[role="alert"]').textContent, /^plan\.md was created by someone else meanwhile\. Nothing was saved\. Copy your text, then reload to see theirs\./);
  assert.equal(h.field().value, '# Plan\n');
  answer = WRITE_OK;
  h.act('edit-save').click();
  await flush();
  assert.deepEqual(h.sent('projectFileWrite').map((p) => [p.path, p.text, p.expected_sha256]), [['docs/plan.md', '# Plan\n', null], ['docs/plan.md', '# Plan\n', null]]);
  assert.equal(h.sent('projectFileRead').length, 1, 'now the saved file is read');
  assert.equal(h.field(), null);
});

test('cancelling a new file goes back to the list; Esc on its untouched editor does too', async (t) => {
  const h = mount(t);
  await flush();
  h.act('new-file').click();
  h.type(h.modal('input'), 'a.md');
  h.key(h.modal('input'), 'Enter');
  await flush();
  assert.ok(h.field());
  h.key(h.field(), 'Escape');
  assert.equal(h.field(), null);
  assert.ok(h.row('README.md'), 'the list is back');
});

// ------------------------------------------------------------ upload and drop

test('Upload a file sends one file to the picked folder with replace false and says where it went', async (t) => {
  const h = mount(t);
  await flush();
  h.row('src').click();
  await flush();
  assert.equal(h.act('upload-file').getAttribute('title'), 'Upload a file… (up to 64 MB; you can also drop a file on the list)');
  h.act('upload-file').click();
  await flush();
  assert.equal(h.chosen.length, 1, 'the inventory file chooser was opened');
  const bytes = Buffer.from([1, 2, 3, 250]);
  Object.defineProperty(h.chosen[0], 'files', { value: [fileOf('logo.png', bytes)] });
  h.chosen[0].dispatchEvent(new h.window.Event('change'));
  await flush();
  const [sent] = h.sent('projectFileUpload');
  assert.deepEqual([sent.team_id, sent.project_id, sent.path, sent.replace], [TEAM, PROJECT, 'src/logo.png', false]);
  assert.ok(sent.bytes instanceof Uint8Array);
  assert.deepEqual([...sent.bytes], [1, 2, 3, 250]);
  assert.equal(h.toast(), 'Added logo.png to src.');
  assert.equal(h.sent('projectFiles').length, 2, 'the list is read again');
  assert.equal(h.act('upload-file').disabled, false);
});

test('while a file uploads the tray says so, the button is off and a second drop waits', async (t) => {
  let release;
  const h = mount(t, { answers: { projectFileUpload: () => new Promise((resolve) => { release = () => resolve(WRITE_OK); }) } });
  await flush();
  h.drag('drop', h.row('README.md'), { files: [fileOf('a.txt', Buffer.from('a'))] });
  await flush();
  assert.equal(h.q('.team-change-confirm [role="status"]').textContent, 'Uploading a.txt…');
  assert.equal(h.modal(), null, 'upload status stays inline');
  assert.equal(h.act('upload-file').disabled, true);
  h.drag('drop', h.row('README.md'), { files: [fileOf('b.txt', Buffer.from('b'))] });
  await flush();
  assert.equal(h.toast(), 'One upload at a time. Wait for a.txt to finish.');
  assert.equal(h.sent('projectFileUpload').length, 1);
  release();
  await flush();
  assert.equal(h.q('.team-change-confirm'), null);
  assert.equal(h.toast(), 'Added a.txt to jenny-site.');
});

test('an existing name asks first; Replace sends replace true, and a change meanwhile says nothing was replaced', async (t) => {
  let answer = WRITE_OK;
  const h = mount(t, { answers: { projectFileUpload: (payload) => (typeof answer === 'function' ? answer(payload) : answer) } });
  await flush();
  h.drag('drop', h.row('README.md'), { files: [fileOf('readme.md', Buffer.from('new'))] });
  await flush();
  const ask = h.modal('[role="dialog"][aria-modal="true"]');
  assert.ok(ask && h.q('.team-change-confirm') === null, 'the modal asks, not inline');
  assert.equal(ask.querySelector('.inv-step-modal-summary').textContent, 'readme.md is already in jenny-site. Replace it? If the current file is 32 MB or less, a copy is kept in Changes so you can put it back.');
  assert.deepEqual([...ask.querySelectorAll('.inv-step-modal-actions button')].map((b) => b.textContent.trim()), ['Cancel', 'Replace']);
  assert.ok(h.mAct('replace').className.includes('btn--danger'));
  assert.equal(h.active(), h.mAct('cancel'), 'danger modal focuses Cancel');
  assert.equal(h.sent('projectFileUpload').length, 0, 'nothing sent before the answer');
  answer = refused('team_change_conflict');
  h.mAct('replace').click();
  await flush();
  assert.deepEqual(h.sent('projectFileUpload').map((p) => [p.path, p.replace]), [['readme.md', true]]);
  assert.equal(h.toast(), 'readme.md changed while you were uploading. Nothing was replaced.');
  assert.equal(h.modal(), null);
  // Cancel drops the held file.
  h.drag('drop', h.row('README.md'), { files: [fileOf('README.md', Buffer.from('new'))] });
  await flush();
  h.mAct('cancel').click();
  assert.equal(h.modal(), null);
  assert.equal(h.sent('projectFileUpload').length, 1);
  // A refusal on replace says the reason, and a stale list (the host says it exists) opens the modal.
  answer = (payload) => (payload.replace ? WRITE_OK : refused('team_change_conflict'));
  h.drag('drop', h.row('zeta.bin'), { files: [fileOf('fresh.txt', Buffer.from('n'))] });
  await flush();
  assert.ok(h.modal('[role="dialog"]'), 'the host refused a new name: the modal asks');
  h.mAct('replace').click();
  await flush();
  assert.equal(h.toast(), 'Replaced fresh.txt. The old version is in Changes.');
});

test('too big, empty, two files, a folder and a bad name are refused with their sentence and no call', async (t) => {
  const h = mount(t);
  await flush();
  const one = (file, extra) => { h.drag('drop', h.row('README.md'), { files: [file], ...extra }); };
  one(BIG('huge.bin'));
  await flush();
  assert.equal(h.toast(), 'huge.bin is over 64 MB, the most one upload can carry.');
  one(fileOf('empty.txt', Buffer.alloc(0)));
  await flush();
  assert.equal(h.toast(), 'empty.txt is empty, so there is nothing to upload.');
  h.drag('drop', h.row('README.md'), { files: [fileOf('a', Buffer.from('a')), fileOf('b', Buffer.from('b'))] });
  await flush();
  assert.equal(h.toast(), 'Drop one file at a time.');
  one(fileOf('dir', Buffer.from('x')), { entry: { isDirectory: true } });
  await flush();
  assert.equal(h.toast(), 'Drop one file here; upload folders with Upload folder.');
  one(fileOf('a\u0001b.txt', Buffer.from('x')));
  await flush();
  assert.equal(h.toast(), 'a\u0001b.txt cannot be added: its name is not allowed in a project.');
  assert.equal(h.sent('projectFileUpload').length, 0);
});

test('other upload refusals: waiting on Jenny, over the host\'s size limit, busy', async (t) => {
  let answer = refused('team_change_pending');
  const h = mount(t, { answers: { projectFileUpload: () => answer } });
  await flush();
  const drop = async (name) => { h.drag('drop', h.row('README.md'), { files: [fileOf(name, Buffer.from('x'))] }); await flush(); };
  await drop('a.txt');
  assert.equal(h.toast(), 'Jenny is waiting for approval to change this file. Answer that first.');
  answer = refused('team_upload_size_limit');
  await drop('b.txt');
  assert.equal(h.toast(), 'b.txt is over 64 MB, the most one upload can carry.');
  answer = refused('team_upload_limit');
  await drop('c.txt');
  assert.equal(h.toast(), 'The team host is busy with another upload. Try again in a moment.');
});

test('dragging a file over the list: the events are taken, one folder row is tinted, one status line says where, and it clears', async (t) => {
  const h = mount(t);
  await flush();
  h.row('src').click();
  await flush();
  const behind = [];
  h.window.document.body.addEventListener('dragover', () => behind.push('dragover'));
  h.window.document.body.addEventListener('drop', () => behind.push('drop'));
  const named = fileOf('tokens.css', Buffer.from('x'));
  const first = h.drag('dragover', h.row('src'), { files: [named] });
  assert.equal(first.event.defaultPrevented, true);
  assert.equal(first.dataTransfer.dropEffect, 'copy');
  assert.deepEqual(h.qa('.team-ftree__row--over').map((r) => r.dataset.ftreePath), ['src']);
  assert.equal(h.q('.team-files-drop').textContent, 'Drop to add tokens.css to src');
  assert.equal(h.q('.team-files-drop').getAttribute('role'), 'status');
  // A file row tints its folder; one status line only.
  h.drag('dragover', h.row('src/app.js'), { files: [named] });
  h.drag('dragover', h.row('src/app.js'), { files: [named] });
  assert.deepEqual(h.qa('.team-ftree__row--over').map((r) => r.dataset.ftreePath), ['src']);
  assert.equal(h.qa('.team-files-drop').length, 1);
  // A root file tints nothing and goes to the project.
  h.drag('dragover', h.row('README.md'), { files: [named] });
  assert.equal(h.qa('.team-ftree__row--over').length, 0);
  assert.equal(h.q('.team-files-drop').textContent, 'Drop to add tokens.css to jenny-site');
  // Without a name the browser would not give, the sentence has none.
  h.drag('dragover', h.row('src'), { files: [{}] });
  assert.equal(h.q('.team-files-drop').textContent, 'Drop to add a file to src');
  // Leaving the list clears; moving to a row inside it does not.
  h.drag('dragleave', h.row('src'), { related: h.row('notes') });
  assert.equal(h.qa('.team-ftree__row--over').length, 1);
  h.drag('dragleave', h.row('src'), { related: null });
  assert.deepEqual([h.qa('.team-ftree__row--over').length, h.qa('.team-files-drop').length], [0, 0]);
  // A drop is taken, clears, and uploads to the folder under the pointer.
  h.drag('dragover', h.row('src'), { files: [named] });
  const dropped = h.drag('drop', h.row('src'), { files: [named] });
  assert.equal(dropped.event.defaultPrevented, true);
  await flush();
  assert.deepEqual([h.qa('.team-ftree__row--over').length, h.qa('.team-files-drop').length], [0, 0]);
  assert.deepEqual(h.sent('projectFileUpload').map((p) => p.path), ['src/tokens.css']);
  assert.deepEqual(behind, [], 'the conversation behind never saw them');
  // A drag with no files in it (text) is left alone.
  const text = h.drag('dragover', h.row('src'), { types: ['text/plain'] });
  assert.equal(text.event.defaultPrevented, false);
});

test('a reader\'s drag is left to the conversation behind', async (t) => {
  const h = mount(t, { writes: { mayWrite: () => false, online: () => true } });
  await flush();
  const over = h.drag('dragover', h.row('src'), { files: [fileOf('a.txt', Buffer.from('x'))] });
  assert.equal(over.event.defaultPrevented, false);
  assert.equal(h.qa('.team-files-drop').length, 0);
});

test('leaving the file while editing asks first, and Discard drops the edit; the workspace panel has the same buttons', async (t) => {
  const h = mount(t, { mode: 'panel' });
  await flush();
  assert.ok(h.act('new-file') && h.act('upload-file'), 'in the panel the buttons sit in its head');
  h.row('README.md').click();
  await flush();
  h.act('edit').click();
  await flush();
  h.type(h.field(), 'x');
  h.row('notes').click();
  h.row('src').click();
  h.row('src/app.js').click();
  await flush();
  assert.ok(h.modal('[role="dialog"]') && h.q('.team-change-confirm') === null && h.field(), 'another file: the edit asks first in a modal and stays until answered');
  h.mAct('discard').click();
  await flush();
  assert.equal(h.field(), null, 'Discard: the edit is dropped');
  assert.equal(h.sent('projectFileWrite').length, 0);
});
