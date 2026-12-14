'use strict';

// Covers the tool-diff projector: edit_file and write_file diffs, label cleaning, size and line bounds, large-input fallback.
const test = require('node:test');
const assert = require('node:assert/strict');

const { projectToolDiff } = require('../../services/remote/remote-diff-projector');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

const DIFF_KEYS = ['added', 'path_label', 'removed', 'truncated', 'unified'];

function lines(prefix, count) {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n');
}

test('edit_file gives a line diff of the old text against the new text', () => {
  const diff = projectToolDiff('edit_file', {
    file_path: 'src/app.js', old_string: 'one\ntwo\nthree', new_string: 'one\nTWO\nthree',
  });
  assert.deepEqual(Object.keys(diff).sort(), DIFF_KEYS);
  assert.equal(diff.path_label, 'src/app.js');
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 1);
  assert.equal(diff.truncated, false);
  const body = diff.unified.split('\n');
  assert.ok(body.includes('-two'));
  assert.ok(body.includes('+TWO'));
  assert.ok(body.includes(' one'));
  assert.ok(body.includes(' three'));
});

test('edit_file with an edits array diffs every pair in order', () => {
  const diff = projectToolDiff('edit_file', {
    file_path: 'a.txt',
    edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p\nq', new_string: 'p' }],
  });
  assert.equal(diff.added, 1);
  assert.equal(diff.removed, 2);
  assert.ok(diff.unified.includes('-x'));
  assert.ok(diff.unified.includes('+y'));
  assert.ok(diff.unified.includes('-q'));
});

test('write_file is an all-added diff of the new content and reads nothing from disk', () => {
  const diff = projectToolDiff('write_file', { path: 'out/new.md', content: 'a\nb\nc\n' });
  assert.deepEqual(Object.keys(diff).sort(), DIFF_KEYS);
  assert.equal(diff.added, 3);
  assert.equal(diff.removed, 0);
  assert.ok(diff.unified.startsWith('--- /dev/null\n+++ new content'));
  assert.ok(diff.unified.includes('+a\n+b\n+c'));
  const legacy = projectToolDiff('write_file', { file_path: 'l.txt', file_content: 'z' });
  assert.equal(legacy.path_label, 'l.txt');
  assert.equal(legacy.added, 1);
});

test('R5.2 review: replace_all or edits past the cap mark the diff as not whole', () => {
  const pair = { old_string: 'a', new_string: 'b' };
  assert.equal(projectToolDiff('edit_file', { file_path: 'x', ...pair }).truncated, false);
  assert.equal(projectToolDiff('edit_file', { file_path: 'x', ...pair, replace_all: true }).truncated, true);
  assert.equal(projectToolDiff('edit_file', { file_path: 'x', edits: [{ ...pair, replace_all: true }] }).truncated, true);
  assert.equal(projectToolDiff('edit_file', { file_path: 'x', edits: Array.from({ length: 21 }, () => pair) }).truncated, true);
  assert.equal(projectToolDiff('edit_file', { file_path: 'x', edits: Array.from({ length: 20 }, () => pair) }).truncated, false);
});

test('another tool, a missing argument or a non-string argument gives null', () => {
  assert.equal(projectToolDiff('run_command', { command: 'ls' }), null);
  assert.equal(projectToolDiff('edit_file', { file_path: 'a' }), null);
  assert.equal(projectToolDiff('edit_file', { file_path: 'a', old_string: 1, new_string: 'b' }), null);
  assert.equal(projectToolDiff('edit_file', { file_path: 'a', edits: [{ old_string: 'a', new_string: 5 }] }), null);
  assert.equal(projectToolDiff('edit_file', { file_path: 'a', edits: [] }), null);
  assert.equal(projectToolDiff('write_file', { path: 'a' }), null);
  assert.equal(projectToolDiff('write_file', { path: 'a', content: { x: 1 } }), null);
  assert.equal(projectToolDiff('write_file', { content: 'x' }), null);
  assert.equal(projectToolDiff('write_file', null), null);
  assert.equal(projectToolDiff('write_file', 'text'), null);
  assert.equal(projectToolDiff(undefined, {}), null);
});

test('the path label has control characters removed and is cut to 200 characters', () => {
  const label = `dir/${String.fromCharCode(7)}na${String.fromCharCode(0)}me/${'x'.repeat(400)}`;
  const diff = projectToolDiff('write_file', { path: label, content: 'q' });
  assert.equal(diff.path_label.length, 200);
  assert.equal([...diff.path_label].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127), false);
  assert.ok(diff.path_label.startsWith('dir/name/'));
});

test('the diff is plain text: markup is not escaped here', () => {
  const diff = projectToolDiff('write_file', { path: 'a.html', content: '<b>"hi" & bye</b>' });
  assert.ok(diff.unified.includes('+<b>"hi" & bye</b>'));
});

test('input over the input cap gives an empty truncated diff', () => {
  const big = 'x'.repeat(REMOTE_LIMITS.DIFF_INPUT_MAX_BYTES + 1);
  const diff = projectToolDiff('write_file', { path: 'big.txt', content: big });
  assert.deepEqual(diff, { path_label: 'big.txt', unified: '', added: 0, removed: 0, truncated: true });
  const edit = projectToolDiff('edit_file', { file_path: 'big.txt', old_string: big, new_string: 'y' });
  assert.deepEqual(edit, { path_label: 'big.txt', unified: '', added: 0, removed: 0, truncated: true });
});

test('output is cut at the line limit and says so', () => {
  const diff = projectToolDiff('write_file', { path: 'many.txt', content: lines('line', 5000) });
  assert.equal(diff.truncated, true);
  assert.ok(diff.unified.split('\n').length <= REMOTE_LIMITS.DIFF_MAX_LINES);
  assert.equal(diff.added, 5000);
});

test('output is cut at the byte limit and says so', () => {
  const content = Array.from({ length: 200 }, () => 'y'.repeat(1000)).join('\n');
  const diff = projectToolDiff('write_file', { path: 'wide.txt', content });
  assert.equal(diff.truncated, true);
  assert.ok(Buffer.byteLength(diff.unified, 'utf8') <= REMOTE_LIMITS.DIFF_MAX_BYTES);
  const one = projectToolDiff('write_file', { path: 'one.txt', content: 'z'.repeat(REMOTE_LIMITS.DIFF_MAX_BYTES * 2) });
  assert.equal(one.truncated, true);
  assert.ok(Buffer.byteLength(one.unified, 'utf8') <= REMOTE_LIMITS.DIFF_MAX_BYTES);
});

test('a block bigger than the compared-line cap falls back to whole old removed, whole new added', () => {
  const started = Date.now();
  const diff = projectToolDiff('edit_file', {
    file_path: 'huge.txt', old_string: lines('old', 2500), new_string: lines('new', 2500),
  });
  assert.ok(Date.now() - started < 2000, 'must not go quadratic');
  assert.equal(diff.removed, 2500);
  assert.equal(diff.added, 2500);
  assert.equal(diff.unified.includes(' old'), false);
  assert.equal(diff.truncated, true);
});

test('common lines are kept and a moved line is a removal plus an addition', () => {
  const diff = projectToolDiff('edit_file', {
    file_path: 'm.txt', old_string: 'a\nb\nc\nd', new_string: 'b\nc\nd\na',
  });
  assert.equal(diff.removed, 1);
  assert.equal(diff.added, 1);
  assert.ok(diff.unified.includes('-a'));
  assert.ok(diff.unified.includes('+a'));
});

test('an empty old text is an insertion and an empty new text a deletion', () => {
  const insert = projectToolDiff('edit_file', { file_path: 'i', old_string: '', new_string: 'x\ny' });
  assert.equal(insert.added, 2);
  assert.equal(insert.removed, 0);
  const remove = projectToolDiff('edit_file', { file_path: 'i', old_string: 'x\ny', new_string: '' });
  assert.equal(remove.added, 0);
  assert.equal(remove.removed, 2);
});

test('M1: a path label that was cut or had characters removed marks the diff as not whole', () => {
  const long = `src/${'d'.repeat(250)}/file.js`;
  const edit = projectToolDiff('edit_file', { file_path: long, old_string: 'a', new_string: 'b' });
  assert.equal(edit.path_label.length, 200);
  assert.equal(edit.truncated, true);
  const write = projectToolDiff('write_file', { file_path: long, content: 'x' });
  assert.equal(write.truncated, true);
  const controls = projectToolDiff('edit_file', { file_path: 'a/‮\u0007b.js'.replace('‮', '\u0085'), old_string: 'a', new_string: 'b' });
  assert.equal(controls.path_label, 'a/b.js');
  assert.equal(controls.truncated, true);
  // The size-cap fallback is already truncated; an exact short path with a small edit is still whole.
  assert.equal(projectToolDiff('edit_file', { file_path: 'ok/file.js', old_string: 'a', new_string: 'b' }).truncated, false);
  assert.equal(projectToolDiff('write_file', { file_path: 'ok/file.js', content: 'x' }).truncated, false);
});

// Row 214 Q7: a credential file's change is counted, never drawn.
test('a .env write or edit projects its counts and a marker, with no content line', () => {
  const write = projectToolDiff('write_file', { path: '.ENV', content: 'API_KEY=hunter2\nB=2\n' });
  assert.deepEqual(write, {
    path_label: '.ENV', unified: '', added: 2, removed: 0, truncated: true, sensitive: true, hidden: { kind: 'write', lines: 2 },
  });
  for (const edits of [[{ old_string: 'A=1\nB=2', new_string: 'A=hunter2' }], JSON.stringify([{ old_string: 'A=1\nB=2', new_string: 'A=hunter2' }])]) {
    const edit = projectToolDiff('edit_file', { file_path: 'keys\\id_rsa', edits });
    assert.deepEqual(edit, {
      path_label: 'keys\\id_rsa', unified: '', added: 1, removed: 2, truncated: true, sensitive: true,
      hidden: { kind: 'edit', edits: 1, removed_lines: 2, added_lines: 1 },
    });
  }
  assert.equal(JSON.stringify([write]).includes('hunter2'), false);
});

test('a path with .. or in a credential folder is hidden; src/secrets.py and the guard off are not', () => {
  assert.equal(projectToolDiff('write_file', { path: 'a/../.env', content: 'x' }).sensitive, true);
  assert.equal(projectToolDiff('write_file', { path: '.aws/credentials', content: 'x' }).sensitive, true);
  assert.equal(projectToolDiff('write_file', { path: 'src/secrets.py', content: 'x' }).sensitive, undefined);
  assert.equal(projectToolDiff('write_file', { path: 'src/secrets.py', content: 'x' }).unified.includes('+x'), true);
  assert.equal(projectToolDiff('write_file', { path: 'src/a.js', content: 'x' }, { sensitive: true }).sensitive, true);
  const saved = process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD;
  process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD = '0';
  try {
    assert.equal(projectToolDiff('write_file', { path: '.env', content: 'x' }).unified.includes('+x'), true);
  } finally {
    if (saved === undefined) delete process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD;
    else process.env.JENNY_ENABLE_SENSITIVE_PATH_GUARD = saved;
  }
});

test('an input that was already hidden projects no counts', () => {
  const diff = projectToolDiff('write_file', { path: '.env', content: '[contents hidden: sensitive file]' });
  assert.deepEqual(diff, { path_label: '.env', unified: '', added: 0, removed: 0, truncated: true, sensitive: true });
});
