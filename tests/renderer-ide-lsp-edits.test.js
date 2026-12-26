// new-test-file: the Workspace IDE's language-server edit applier (row 224 C3), a new renderer module.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { JSDOM } = require('jsdom');

const { createIdeLspEdits, applyTextEdits } = require('../renderer/features/renderer-ide-lsp-edits');
const { createIdeConfirmDialog } = require('../renderer/features/renderer-ide-confirm-dialog');
const { createHelpOverlay } = require('../renderer/inventory/help-overlay');
const actionButton = require('../renderer/inventory/action-button');

const pos = (line, character) => ({ line, character });
const edit = (a, b, c, d, newText) => ({ range: { start: pos(a, b), end: pos(c, d) }, newText });

// ---- fakes ----

function fakeModel(initial) {
  const model = {
    text: initial,
    stops: 0,
    pushes: 0,
    failOnPush: false,
    getValue: () => model.text,
    pushStackElement() { model.stops += 1; },
    pushEditOperations(_selections, ops) {
      if (model.failOnPush) throw new Error('model refused');
      model.pushes += 1;
      model.text = applyTextEdits(model.text, ops.map((op) => ({
        range: {
          start: pos(op.range.startLineNumber - 1, op.range.startColumn - 1),
          end: pos(op.range.endLineNumber - 1, op.range.endColumn - 1),
        },
        newText: op.text,
      })));
    },
    getFullModelRange() {
      const lines = model.text.split('\n');
      return { startLineNumber: 1, startColumn: 1, endLineNumber: lines.length, endColumn: lines[lines.length - 1].length + 1 };
    },
  };
  return model;
}

function harness({ files = {}, open = {}, answer = true, failRead = [], failWrite = [], dialog = null } = {}) {
  const disk = new Map(Object.entries(files));
  const models = new Map(Object.entries(open).map(([path, text]) => [path, fakeModel(text)]));
  const writes = [];
  const dialogs = [];
  const toasts = [];
  const timers = [];
  const cleared = [];
  const dismissed = [];
  const state = { answer, failRead: new Set(failRead), failWrite: new Set(failWrite) };
  const edits = createIdeLspEdits({
    getModel: (path) => models.get(path) || null,
    getMonaco: () => null,
    readFile: async (path) => {
      state.onRead?.(path);
      if (state.failRead.has(path)) throw new Error('read failed');
      if (!disk.has(path)) throw new Error('missing');
      return disk.get(path);
    },
    writeFile: async (path, text) => {
      state.onWrite?.(path);
      if (state.failWrite.has(path)) throw new Error('write failed');
      writes.push(path);
      disk.set(path, text);
      return { ok: true };
    },
    getConfirmDialog: () => dialog || ({
      accept: async (words) => {
        dialogs.push(words);
        return typeof state.answer === 'function' ? state.answer() : state.answer;
      },
    }),
    showToast: (message, options) => `toast-${toasts.push({ message, ...options })}`,
    dismissToast: (id) => dismissed.push(id),
    jt: (_key, fallback, vars) => (vars ? String(fallback).replace(/\{(\w+)\}/g, (m, n) => (n in vars ? String(vars[n]) : m)) : fallback),
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeoutFn: (id) => cleared.push(id),
  });
  return { edits, disk, models, writes, dialogs, toasts, timers, cleared, dismissed, state };
}

const renameThree = () => ({
  changes: [
    { path: 'src/c.py', edits: [edit(0, 0, 0, 3, 'bar'), edit(1, 0, 1, 3, 'bar'), edit(2, 0, 2, 3, 'bar')] },
    { path: 'src/a.py', edits: [edit(0, 4, 0, 7, 'bar'), edit(1, 4, 1, 7, 'bar')] },
    { path: 'src/b.py', edits: [edit(0, 0, 0, 3, 'bar')] },
  ],
});
const threeFiles = () => ({
  files: { 'src/b.py': 'foo()\n', 'src/c.py': 'foo\nfoo\nfoo\n' },
  open: { 'src/a.py': 'def foo\ndef foo\n' },
});

// ---- applyTextEdits ----

test('applyTextEdits: a multi-line edit, in any order, applied from the end backwards', () => {
  assert.equal(applyTextEdits('one\ntwo\nthree\n', [edit(0, 1, 2, 2, 'X')]), 'oXree\n');
  const text = 'aa\nbb\ncc\n';
  const edits = [edit(0, 0, 0, 2, '1'), edit(1, 0, 1, 2, '22'), edit(2, 0, 2, 2, '333')];
  assert.equal(applyTextEdits(text, edits), '1\n22\n333\n');
  assert.equal(applyTextEdits(text, [...edits].reverse()), '1\n22\n333\n');
});

test('applyTextEdits: two inserts at one point keep the order the server sent', () => {
  assert.equal(applyTextEdits('ab', [edit(0, 1, 0, 1, 'X'), edit(0, 1, 0, 1, 'Y')]), 'aXYb');
});

test('applyTextEdits: a CRLF file keeps its line breaks and clamps before the \\r', () => {
  assert.equal(applyTextEdits('abc\r\ndef\r\n', [edit(0, 0, 0, 99, 'X')]), 'X\r\ndef\r\n');
  assert.equal(applyTextEdits('abc\r\ndef\r\n', [edit(1, 1, 1, 2, 'E')]), 'abc\r\ndEf\r\n');
  assert.equal(applyTextEdits('abc\r\ndef\r\n', [edit(0, 2, 1, 1, '-')]), 'ab-ef\r\n');
});

test('applyTextEdits: a character is a UTF-16 unit, so a surrogate pair counts as two', () => {
  const text = 'a\u{1F600}b';
  assert.equal(applyTextEdits(text, [edit(0, 3, 0, 4, 'Z')]), 'a\u{1F600}Z');
  assert.equal(applyTextEdits(text, [edit(0, 1, 0, 3, '')]), 'ab');
});

test('applyTextEdits: a position past the line or the file clamps to the end', () => {
  assert.equal(applyTextEdits('ab\ncd', [edit(0, 50, 0, 50, '!')]), 'ab!\ncd');
  assert.equal(applyTextEdits('ab\ncd', [edit(9, 0, 9, 0, '!')]), 'ab\ncd!');
  assert.equal(applyTextEdits('ab\ncd', [edit(1, 99, 7, 99, '!')]), 'ab\ncd!');
});

test('applyTextEdits: overlapping edits are refused (null), touching edits are not', () => {
  assert.equal(applyTextEdits('abcdef', [edit(0, 0, 0, 3, 'X'), edit(0, 2, 0, 4, 'Y')]), null);
  assert.equal(applyTextEdits('abcdef', [edit(0, 0, 0, 4, 'X'), edit(0, 2, 0, 2, 'Y')]), null);
  assert.equal(applyTextEdits('abcdef', [edit(0, 0, 0, 3, 'X'), edit(0, 3, 0, 6, 'Y')]), 'XY');
});

// ---- apply: one open file ----

test('one open file applies at once with no dialog, as one undoable step, and shows no notice', async () => {
  const h = harness({ open: { 'src/a.py': 'def foo\nfoo()\n' } });
  const result = await h.edits.apply(
    { changes: [{ path: 'src/a.py', edits: [edit(0, 4, 0, 7, 'bar'), edit(1, 0, 1, 3, 'bar')] }] },
    { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' },
  );
  assert.deepEqual(result, { applied: true });
  assert.equal(h.models.get('src/a.py').text, 'def bar\nbar()\n');
  assert.equal(h.models.get('src/a.py').pushes, 1);
  assert.equal(h.models.get('src/a.py').stops, 2);
  assert.equal(h.dialogs.length, 0);
  assert.equal(h.toasts.length, 0);
  assert.equal(h.writes.length, 0);
});

test('an empty or malformed edit answers "Nothing to change." and touches nothing', async () => {
  const h = harness({ open: { 'src/a.py': 'x' } });
  const bad = [
    null, {}, { changes: [] }, { changes: [{ path: 'src/a.py', edits: [] }] },
    { changes: [{ path: '', edits: [edit(0, 0, 0, 0, 'a')] }] },
    { changes: [{ path: '../x.py', edits: [edit(0, 0, 0, 0, 'a')] }] },
    { changes: [{ path: 'src/a.py', edits: [{ range: { start: pos(0, 0) }, newText: 'a' }] }] },
    { changes: [{ path: 'src/a.py', edits: [edit(1, 0, 0, 0, 'a')] }] },
    { changes: [{ path: 'src/a.py', edits: [{ range: edit(0, 0, 0, 0, '').range, newText: 5 }] }] },
  ];
  for (const item of bad) {
    assert.deepEqual(await h.edits.apply(item, { kind: 'fix', title: 't' }), { applied: false, failureReason: 'Nothing to change.' });
  }
  assert.equal(h.models.get('src/a.py').text, 'x');
  assert.equal(h.dialogs.length, 0);
});

test('overlapping edits in an open file refuse the whole edit', async () => {
  const h = harness({ open: { 'src/a.py': 'abcdef' } });
  const result = await h.edits.apply(
    { changes: [{ path: 'src/a.py', edits: [edit(0, 0, 0, 3, 'X'), edit(0, 2, 0, 4, 'Y')] }] },
    { kind: 'fix', title: 't' },
  );
  assert.deepEqual(result, { applied: false, failureReason: 'The changes overlap.' });
  assert.equal(h.models.get('src/a.py').text, 'abcdef');
});

// ---- apply: the confirm ----

test('a three-file rename asks with the exact words, then edits open files and writes closed ones', async () => {
  const h = harness(threeFiles());
  const result = await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  assert.deepEqual(result, { applied: true });

  assert.equal(h.dialogs.length, 1);
  const words = h.dialogs[0];
  assert.equal(words.title, 'Rename foo to bar in 3 files?');
  assert.deepEqual(words.points, ['src/a.py: 2 changes (open)', 'src/b.py: 1 change', 'src/c.py: 3 changes']);
  assert.equal(words.footnote, 'Files that are not open are saved straight away. Undo in the notice afterwards puts all 3 back.');
  assert.equal(words.noLabel, 'Cancel');
  assert.equal(words.yesLabel, 'Rename');

  assert.equal(h.models.get('src/a.py').text, 'def bar\ndef bar\n');
  assert.equal(h.disk.get('src/b.py'), 'bar()\n');
  assert.equal(h.disk.get('src/c.py'), 'bar\nbar\nbar\n');
  assert.deepEqual(h.writes, ['src/b.py', 'src/c.py']);

  assert.equal(h.toasts.length, 1);
  assert.equal(h.toasts[0].message, 'Renamed in 3 files');
  assert.equal(h.toasts[0].actionLabel, 'Undo');
  assert.equal(h.toasts[0].durationMs, 30000);
  assert.equal(typeof h.toasts[0].onAction, 'function');
});

test('a fix names the fix in the title, says Apply, and a single changed line reads "1 change (open)"', async () => {
  const h = harness({ files: { 'src/b.py': 'x\n' }, open: { 'src/a.py': 'y\n' } });
  const result = await h.edits.apply(
    { changes: [{ path: 'src/a.py', edits: [edit(0, 0, 0, 1, 'Y')] }, { path: 'src/b.py', edits: [edit(0, 0, 0, 1, 'X')] }] },
    { kind: 'fix', title: 'Add import' },
  );
  assert.deepEqual(result, { applied: true });
  assert.equal(h.dialogs[0].title, 'Apply "Add import" to 2 files?');
  assert.equal(h.dialogs[0].yesLabel, 'Apply');
  assert.deepEqual(h.dialogs[0].points, ['src/a.py: 1 change (open)', 'src/b.py: 1 change']);
  assert.equal(h.toasts[0].message, 'Changed 2 files');
});

test('a single file that is not open also asks first', async () => {
  const h = harness({ files: { 'src/b.py': 'x\n' } });
  await h.edits.apply({ changes: [{ path: 'src/b.py', edits: [edit(0, 0, 0, 1, 'X')] }] }, { kind: 'fix', title: 'Fix' });
  assert.equal(h.dialogs.length, 1);
  assert.equal(h.disk.get('src/b.py'), 'X\n');
});

test('Cancel, or no answer, changes nothing', async () => {
  for (const answer of [false, () => undefined, () => null]) {
    const h = harness({ ...threeFiles(), answer });
    const result = await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
    assert.deepEqual(result, { applied: false, failureReason: 'Cancelled.', code: 'cancelled' });
    assert.equal(h.models.get('src/a.py').text, 'def foo\ndef foo\n');
    assert.equal(h.disk.get('src/b.py'), 'foo()\n');
    assert.equal(h.writes.length, 0);
    assert.equal(h.toasts.length, 0);
  }
  const noDialog = createIdeLspEdits({ getModel: () => null, getConfirmDialog: () => null, readFile: async () => 'x', writeFile: async () => ({ ok: true }) });
  assert.deepEqual(
    await noDialog.apply({ changes: [{ path: 'a.py', edits: [edit(0, 0, 0, 1, 'y')] }] }, { kind: 'fix', title: 't' }),
    { applied: false, failureReason: 'Cancelled.', code: 'cancelled' },
  );
});

test('a file that cannot be read changes nothing, not even the files read before it', async () => {
  const h = harness({ ...threeFiles(), failRead: ['src/c.py'] });
  const result = await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  assert.deepEqual(result, { applied: false, failureReason: 'A file could not be read.' });
  assert.equal(h.models.get('src/a.py').text, 'def foo\ndef foo\n');
  assert.equal(h.disk.get('src/b.py'), 'foo()\n');
  assert.equal(h.writes.length, 0);
  assert.equal(h.toasts.length, 0);
});

test('overlapping edits in a closed file refuse the whole edit before anything is written', async () => {
  const h = harness({ ...threeFiles() });
  const changes = renameThree();
  changes.changes[0].edits.push(edit(0, 1, 0, 2, 'Q'));
  const result = await h.edits.apply(changes, { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  assert.deepEqual(result, { applied: false, failureReason: 'The changes overlap.' });
  assert.equal(h.writes.length, 0);
  assert.equal(h.models.get('src/a.py').text, 'def foo\ndef foo\n');
});

test('a failed write puts back the files already written and leaves open files alone', async () => {
  const h = harness({ ...threeFiles(), failWrite: ['src/c.py'] });
  const result = await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  assert.deepEqual(result, { applied: false, failureReason: 'A file could not be saved.' });
  assert.equal(h.disk.get('src/b.py'), 'foo()\n');
  assert.equal(h.disk.get('src/c.py'), 'foo\nfoo\nfoo\n');
  assert.equal(h.models.get('src/a.py').text, 'def foo\ndef foo\n');
  assert.equal(h.toasts.length, 0);
});

test('a model that refuses its edit puts back the written files and the models already edited', async () => {
  const h = harness({ files: { 'src/c.py': 'foo\n' }, open: { 'src/a.py': 'foo\n', 'src/b.py': 'foo\n' } });
  h.models.get('src/b.py').failOnPush = true;
  const result = await h.edits.apply(
    { changes: ['src/a.py', 'src/b.py', 'src/c.py'].map((path) => ({ path, edits: [edit(0, 0, 0, 3, 'bar')] })) },
    { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' },
  );
  assert.deepEqual(result, { applied: false, failureReason: 'A file could not be saved.' });
  assert.equal(h.models.get('src/a.py').text, 'foo\n');
  assert.equal(h.disk.get('src/c.py'), 'foo\n');
});

// ---- Undo ----

test('Undo puts every file back: closed files are written, open files get one undoable edit', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  const model = h.models.get('src/a.py');
  const pushesBefore = model.pushes;
  h.toasts[0].onAction();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(model.text, 'def foo\ndef foo\n');
  assert.equal(model.pushes, pushesBefore + 1);
  assert.equal(h.disk.get('src/b.py'), 'foo()\n');
  assert.equal(h.disk.get('src/c.py'), 'foo\nfoo\nfoo\n');
  assert.equal(h.toasts[1].message, 'Undone');
});

test('Undo skips a file that changed since and says how many', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  h.disk.set('src/c.py', 'bar\nbar\nbar\nmore\n');
  h.models.get('src/a.py').text += 'typed\n';
  h.toasts[0].onAction();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.disk.get('src/b.py'), 'foo()\n');
  assert.equal(h.disk.get('src/c.py'), 'bar\nbar\nbar\nmore\n');
  assert.equal(h.models.get('src/a.py').text, 'def bar\ndef bar\ntyped\n');
  assert.equal(h.toasts[1].message, 'Undone, except 2 files changed since');
});

test('Undo works once, and a file whose tab was closed unsaved needs nothing put back', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  h.disk.set('src/a.py', 'def foo\ndef foo\n');
  h.models.delete('src/a.py');
  h.toasts[0].onAction();
  h.toasts[0].onAction();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.toasts.length, 2);
  assert.equal(h.toasts[1].message, 'Undone');
  assert.equal(h.disk.get('src/a.py'), 'def foo\ndef foo\n');
});

test('an Undo left after its time does nothing', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  assert.equal(h.timers.length, 1);
  h.timers[0].fn();
  h.toasts[0].onAction();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.disk.get('src/b.py'), 'bar()\n');
  assert.equal(h.toasts.length, 1);
});

// ---- one at a time ----

test('a second apply while the first waits on the dialog is refused', async () => {
  let release;
  const h = harness({ ...threeFiles(), answer: () => new Promise((resolve) => { release = resolve; }) });
  const first = h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  assert.deepEqual(second, { applied: false, failureReason: 'Another change is waiting.' });
  release(true);
  assert.deepEqual(await first, { applied: true });
  assert.deepEqual(await h.edits.apply({ changes: [{ path: 'src/a.py', edits: [edit(0, 0, 0, 0, '#')] }] }, { kind: 'fix', title: 't' }), { applied: true });
});

// ---- the server's applyEdit ----

test('answerServerEdit applies the edit as a fix and answers the bridge', async () => {
  const h = harness({ files: { 'src/b.py': 'x\n' }, open: { 'src/a.py': 'y\n' } });
  const answers = [];
  const bridge = { answerApplyEdit: async (answer) => { answers.push(answer); return { ok: true }; } };
  const event = {
    id: 7,
    label: 'Organize imports',
    edit: { changes: [{ path: 'src/a.py', edits: [edit(0, 0, 0, 1, 'Y')] }, { path: 'src/b.py', edits: [edit(0, 0, 0, 1, 'X')] }] },
  };
  await h.edits.answerServerEdit(event, bridge);
  assert.deepEqual(answers, [{ id: 7, applied: true }]);
  assert.equal(h.dialogs[0].title, 'Apply "Organize imports" to 2 files?');
  assert.equal(h.disk.get('src/b.py'), 'X\n');
});

test('answerServerEdit answers with the reason when the owner cancels, the edit is empty, or a change is waiting', async () => {
  const answers = [];
  const bridge = { answerApplyEdit: async (answer) => { answers.push(answer); } };

  const cancelled = harness({ files: { 'a.py': 'x' }, answer: false });
  const twoFiles = { changes: [{ path: 'a.py', edits: [edit(0, 0, 0, 1, 'y')] }, { path: 'b.py', edits: [edit(0, 0, 0, 0, 'z')] }] };
  await cancelled.edits.answerServerEdit({ id: 1, edit: twoFiles }, bridge);
  assert.equal(cancelled.dialogs[0].title, 'Apply "Quick fix" to 2 files?');

  const empty = harness();
  await empty.edits.answerServerEdit({ id: 2, label: 'x', edit: { changes: [] } }, bridge);
  await empty.edits.answerServerEdit({ id: 3 }, bridge);

  let release;
  const waiting = harness({ files: { 'a.py': 'x', 'b.py': 'y' }, answer: () => new Promise((resolve) => { release = resolve; }) });
  const first = waiting.edits.answerServerEdit({ id: 4, edit: twoFiles }, { answerApplyEdit: async () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  await waiting.edits.answerServerEdit({ id: 5, edit: twoFiles }, bridge);
  release(false);
  await first;

  assert.deepEqual(answers, [
    { id: 1, applied: false, failureReason: 'Cancelled.' },
    { id: 2, applied: false, failureReason: 'Nothing to change.' },
    { id: 3, applied: false, failureReason: 'Nothing to change.' },
    { id: 5, applied: false, failureReason: 'Another change is waiting.' },
  ]);
});

test('answerServerEdit never throws: a bridge that throws or is missing is survived', async () => {
  const h = harness({ open: { 'src/a.py': 'y\n' } });
  const event = { id: 1, edit: { changes: [{ path: 'src/a.py', edits: [edit(0, 0, 0, 1, 'Y')] }] } };
  const thrown = await h.edits.answerServerEdit(event, { answerApplyEdit: async () => { throw new Error('gone'); } });
  assert.deepEqual(thrown, { applied: true });
  assert.deepEqual(await h.edits.answerServerEdit(event, null), { applied: true });
  assert.deepEqual(await h.edits.answerServerEdit(null, {}), { applied: false, failureReason: 'Nothing to change.' });
  assert.deepEqual(await h.edits.answerServerEdit(undefined, undefined), { applied: false, failureReason: 'Nothing to change.' });
});

test('dispose stops later edits and any waiting Undo', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' });
  h.edits.dispose();
  h.toasts[0].onAction();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.disk.get('src/b.py'), 'bar()\n');
  assert.deepEqual(await h.edits.apply(renameThree(), { kind: 'rename', title: 'Rename' }), { applied: false, failureReason: 'Cancelled.' });
});

// ---- a change of project (JB-462) ----

const tick = () => new Promise((resolve) => setImmediate(resolve));
const RENAME = { kind: 'rename', title: 'Rename', oldName: 'foo', newName: 'bar' };
const CANCELLED = { applied: false, failureReason: 'Cancelled.', code: 'cancelled' };
const untouched = (h) => {
  assert.equal(h.disk.get('src/b.py'), 'foo()\n');
  assert.equal(h.disk.get('src/c.py'), 'foo\nfoo\nfoo\n');
  assert.equal(h.models.get('src/a.py').text, 'def foo\ndef foo\n');
  assert.equal(h.toasts.length, 0);
};

test('a change of project closes an open confirm as Cancel and writes nothing', async (t) => {
  const dom = new JSDOM('<!doctype html><body></body>');
  t.after(() => dom.window.close());
  const dialog = createIdeConfirmDialog({ document: dom.window.document, actionButton, helpOverlayFactory: createHelpOverlay });
  const h = harness({ ...threeFiles(), dialog });
  const pending = h.edits.apply(renameThree(), RENAME);
  await tick();
  const yes = () => dom.window.document.querySelector('[data-ide-confirm-action="yes"]');
  assert.ok(yes(), 'the confirm is open');
  h.edits.resetForRoot();
  assert.equal(yes(), null, 'the confirm is closed');
  assert.deepEqual(await pending, CANCELLED);
  untouched(h);
  assert.equal(h.writes.length, 0);
  // The dialog still works for the next project.
  const next = h.edits.apply(renameThree(), RENAME);
  await tick();
  yes().click();
  assert.deepEqual(await next, { applied: true });
});

test('an edit a server answered for the last project is refused before anything is asked (JB-462)', async () => {
  const h = harness(threeFiles());
  const since = h.edits.mark();
  h.edits.resetForRoot();
  assert.equal(h.edits.isStale(since), true);
  assert.deepEqual(await h.edits.apply(renameThree(), { ...RENAME, since }), CANCELLED);
  untouched(h);
  assert.equal(h.writes.length, 0);
  assert.equal(h.edits.isStale(h.edits.mark()), false);
});

test('a change of project while a file is being read stops the edit before any write', async () => {
  const h = harness(threeFiles());
  h.state.onRead = () => h.edits.resetForRoot();
  assert.deepEqual(await h.edits.apply(renameThree(), RENAME), CANCELLED);
  untouched(h);
  assert.equal(h.writes.length, 0);
});

test('a change of project while a file is being saved saves no more, not even to put files back', async () => {
  for (const failWrite of [[], ['src/c.py']]) {
    const h = harness({ ...threeFiles(), failWrite });
    const first = failWrite.length ? 'src/c.py' : 'src/b.py';
    h.state.onWrite = (path) => { if (path === first) h.edits.resetForRoot(); };
    assert.deepEqual(await h.edits.apply(renameThree(), RENAME), CANCELLED);
    assert.deepEqual(h.writes, ['src/b.py'], 'only the write made before the change');
    assert.equal(h.models.get('src/a.py').text, 'def foo\ndef foo\n');
    assert.equal(h.toasts.length, 0);
  }
});

test('a change of project drops the Undo offer, its timer and its notice', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), RENAME);
  h.edits.resetForRoot();
  assert.deepEqual(h.cleared, [1]);
  assert.deepEqual(h.dismissed, ['toast-1']);
  h.toasts[0].onAction();
  await tick();
  assert.equal(h.disk.get('src/b.py'), 'bar()\n', 'the old project keeps the rename');
  assert.equal(h.toasts.length, 1);
});

test('a change of project during an Undo stops it without writing or a success notice', async () => {
  const h = harness(threeFiles());
  await h.edits.apply(renameThree(), RENAME);
  h.state.onRead = () => h.edits.resetForRoot();
  h.toasts[0].onAction();
  await tick();
  await tick();
  assert.deepEqual(h.writes, ['src/b.py', 'src/c.py'], 'no write after the change');
  assert.equal(h.toasts.length, 1);
});
