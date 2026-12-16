'use strict';

// new-test-file: Project Chat paste and drop (composer spec C3, audit F4): clipboard and dropped files take the paperclip's staging rules
// (renderer-team-project-queue.js `createStaged`) over a mounted conversation; tests/renderer-team-projects-conversation-chat.test.js is near its cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { MAYA, OTHER, S1, flush } = require('./helpers/team-project-renderer-host');
const { mount, field, type } = require('./helpers/team-conversation-mount');
const room = require('../renderer/team/renderer-team-project-queue');
const attach = require('../renderer/team/renderer-team-attach');

// A chat's staged files outlive its view (row 223 L74): each case starts with none.
test.beforeEach(() => attach.forgetTeam(OTHER));

const READY = { team_model: '', nodes: [{ node_id: 'node_maya', member_id: MAYA, label: 'Maya PC', online: true, paused: false, busy_slots: 0, models: [{ name: 'qwen3' }] }] };
const ATTACHED = { conversationAttach: (p) => ({ ok: true, attachment: { id: 'att_' + p.upload_id.slice(-6) } }) };
const fileOf = (m, name, type, size = 3) => new m.window.File([new Uint8Array(size)], name, { type });
// A paste with files (`clipboardData.files`), or with text only.
function paste(m, target, files, text = '') {
  const e = new m.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'clipboardData', { value: { files, types: files.length ? ['Files'] : ['text/plain'], getData: () => text } });
  target.dispatchEvent(e);
  return e;
}
function drag(m, target, kind, files = []) {
  const e = new m.window.Event(kind, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } });
  target.dispatchEvent(e);
  return e;
}
const chips = (m) => [...m.root.querySelectorAll('[data-conv-box="staged"] .attachment-chip')];
const names = (m) => chips(m).map((el) => el.querySelector('.attachment-chip-name').textContent);
const metas = (m) => chips(m).map((el) => el.querySelector('.attachment-chip-meta').dataset.tone || '');

test('paste: an unnamed PNG is staged under the pasted-picture name and uploads for Jenny; text paste is left alone; another field\'s paste is not taken', async (t) => {
  const m = mount(t, { gpus: READY, answers: ATTACHED });
  await flush();
  const text = paste(m, field(m), [], 'plain words');
  assert.equal(text.defaultPrevented, false, 'text stays text');
  const shot = paste(m, field(m), [fileOf(m, '', 'image/png')]);
  await flush();
  await flush();
  assert.equal(shot.defaultPrevented, true);
  assert.match(names(m)[0], /^Pasted picture \d\d-\d\d\.png$/);
  assert.deepEqual(m.sent('conversationAttach').map((p) => [p.team_id, p.session_id, p.type, p.bytes.length]), [[OTHER, S1, 'image/png', 3]]);
  const other = m.window.document.createElement('textarea');
  m.q('[data-conv-region="log"]').appendChild(other);
  assert.equal(paste(m, other, [fileOf(m, 'x.png', 'image/png')]).defaultPrevented, false, 'only this composer\'s field');
  assert.equal(chips(m).length, 1);
});

test('paste: an unsupported type gets the refusal chip and no upload; the ninth file is refused like the picker refuses it', async (t) => {
  const m = mount(t, { gpus: READY, answers: ATTACHED });
  await flush();
  paste(m, field(m), [fileOf(m, 'notes.pdf', 'application/pdf')]);
  await flush();
  assert.deepEqual([names(m), metas(m), m.sent('conversationAttach').length], [['notes.pdf'], ['danger'], 0]);
  m.q('[data-conv-box="staged"] [data-project-action="attach-remove"]').click();
  paste(m, field(m), Array.from({ length: 9 }, (_, i) => fileOf(m, i + '.txt', 'text/plain')));
  await flush();
  assert.equal(chips(m).length, 8);
  assert.match(m.q('[data-conv-box="staged"]').textContent, /A message can carry up to 8 files\. 1 was not added\./);
  assert.equal(m.q('[data-conv-box="left"] [data-project-action="attach"]').disabled, true, 'the paperclip is full too');
});

test('drop: dragging files shows the overlay once over nested targets, a leave or a cancel takes it away, a drop stages through the same rules', async (t) => {
  const m = mount(t, { gpus: READY, answers: ATTACHED });
  await flush();
  const stage = m.q('.team-conv__stage');
  const log = m.q('[data-conv-region="log"]');
  assert.equal(drag(m, stage, 'dragenter').defaultPrevented, true);
  drag(m, log, 'dragenter');
  assert.equal(m.root.querySelectorAll('.team-drop').length, 1);
  assert.match(m.q('.team-drop').textContent, /Jenny/);
  drag(m, log, 'dragleave');
  assert.ok(m.q('.team-drop'), 'still over the stage');
  drag(m, stage, 'dragleave');
  assert.equal(m.q('.team-drop'), null, 'cancelled: gone');
  drag(m, stage, 'dragenter');
  assert.equal(drag(m, log, 'drop', [fileOf(m, 'readme.txt', 'text/plain'), fileOf(m, 'tool.exe', 'application/x-msdownload')]).defaultPrevented, true);
  await flush();
  assert.deepEqual([m.q('.team-drop'), names(m), metas(m), m.sent('conversationAttach').map((p) => p.name)], [null, ['readme.txt', 'tool.exe'], ['', 'danger'], ['readme.txt']], 'the text file uploads; the program is refused on its chip');
});

test('offline: a paste or a drop is refused with the offline words and stages nothing; the text stays', async (t) => {
  const m = mount(t, { gpus: READY, answers: ATTACHED, teamState: 'offline' });
  await flush();
  type(m, 'draft');
  assert.equal(paste(m, field(m), [fileOf(m, 'a.png', 'image/png')]).defaultPrevented, true);
  drag(m, m.q('.team-conv__stage'), 'dragenter');
  assert.equal(m.q('.team-drop').dataset.blocked, 'true');
  drag(m, m.q('.team-conv__stage'), 'drop', [fileOf(m, 'b.png', 'image/png')]);
  await flush();
  assert.deepEqual([chips(m).length, field(m).value], [0, 'draft']);
  assert.match(m.q('[data-conv-region="box"]').textContent, /Files need the team online/);
});

test('the Board, a reader and a disposed view take no paste or drop', async (t) => {
  const board = mount(t, { gpus: READY, answers: ATTACHED, board: { id: () => '', hint: '', viewers: () => '' } });
  await flush();
  assert.equal(paste(board, field(board), [fileOf(board, 'a.png', 'image/png')]).defaultPrevented, false);
  assert.equal(drag(board, board.q('.team-conv__stage'), 'dragenter').defaultPrevented, false);
  const reader = mount(t, { role: 'reader', gpus: READY });
  await flush();
  assert.equal(drag(reader, reader.q('.team-conv__stage'), 'dragenter').defaultPrevented, false);
  const m = mount(t, { gpus: READY, answers: ATTACHED });
  await flush();
  const stage = m.q('.team-conv__stage');
  const input = field(m);
  m.restore();
  assert.equal(drag(m, stage, 'dragenter').defaultPrevented, false, 'dispose removed the listeners');
  assert.equal(paste(m, input, [fileOf(m, 'a.png', 'image/png')]).defaultPrevented, false);
});

test('createStaged.add: a dropped or pasted File keeps its bytes as a blob; the ninth is counted, not added', async () => {
  const uploads = [];
  const s = room.createStaged({ pick: async () => ({ ok: true, files: [] }), upload: (file) => { uploads.push(file); return new Promise(() => {}); }, cancel: async () => ({ ok: true }), changed() {} });
  const blob = new Blob([new Uint8Array(4)], { type: 'text/plain' });
  s.add(Array.from({ length: 9 }, (_, i) => ({ name: i + '.txt', type: 'text/plain', size: 4, blob })));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.count(), 8);
  assert.equal(uploads[0].bytes.byteLength, 4, 'read from the blob');
  assert.match(s.trayHtml(), /1 was not added/);
  s.stop();
});

test('paste: a clipboard with text and a picture of it (spreadsheet cells, a page) pastes the text and stages nothing', async (t) => {
  const m = mount(t, { gpus: READY, answers: ATTACHED });
  await flush();
  const both = paste(m, field(m), [fileOf(m, 'image.png', 'image/png')], 'A1\tB1');
  await flush();
  assert.equal(both.defaultPrevented, false, 'the text goes in');
  assert.equal(chips(m).length, 0);
});
