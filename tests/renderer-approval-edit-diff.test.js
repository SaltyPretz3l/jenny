// new-test-file: the permission card's one box is a new module (row 206 C13); tests/renderer-approval-block.test.js is at 594 lines.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DIFF_GUARD_CELLS, describeExactApproval, diffLines, parseEditsField, renderExactPayload,
} = require('../renderer/chat/renderer-approval-edit-diff');
const { escapeHtml } = require('../shared/string-utils');

function parseFragment(html) {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM(`<!doctype html><html><body><div id="root">${html}</div></body></html>`);
  return dom.window.document.getElementById('root');
}

function exactOf(pairs) {
  return { fields: pairs.map(([name, text]) => ({ name, text })) };
}

function render(pairs, toolName) {
  return parseFragment(renderExactPayload(exactOf(pairs), toolName, escapeHtml));
}

// The names of every exact field an element of the card says it shows.
function shownFieldNames(root) {
  const names = new Set();
  root.querySelectorAll('[data-approval-exact-field]').forEach((node) => {
    node.getAttribute('data-approval-exact-field').split(' ').forEach((name) => names.add(name));
  });
  return [...names].sort();
}

// The old and the new text read back from a before and after: nothing folded, nothing dropped.
function readDiff(diff) {
  const lines = [...diff.querySelectorAll('.tool-approval-diff-line')].map((line) => ({
    kind: line.getAttribute('data-diff-kind'),
    text: line.querySelector('.tool-approval-diff-text').textContent,
  }));
  return {
    lines,
    oldText: lines.filter((line) => line.kind !== 'add').map((line) => line.text).join('\n'),
    newText: lines.filter((line) => line.kind !== 'del').map((line) => line.text).join('\n'),
  };
}

const OLD_TEXT = 'const flags = [];\nfor (const row of rows) {\n  flags.push(row.id);\n}\nreturn flags;';
const NEW_TEXT = 'const flags = [];\nfor (const row of rows) {\n  if (row.enabled) flags.push(row.id);\n}\nreturn flags;';

test('a command shows whole in the code box, and every other field is listed with its name and full value', () => {
  const command = 'npm run lint -- --fix\necho done';
  const root = render([['command', command], ['cwd', 'G:\\work\\app'], ['run_in_background', 'false'], ['timeout_ms', '120000']], 'run_command');
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'command');
  assert.equal(root.querySelector('pre[data-approval-exact-field="command"]').textContent, command);
  assert.deepEqual(shownFieldNames(root), ['command', 'cwd', 'run_in_background', 'timeout_ms']);
  const extras = [...root.querySelectorAll('.tool-approval-extra')].map((extra) => [
    extra.querySelector('.tool-approval-extra-name').textContent, extra.querySelector('.tool-approval-extra-value').textContent,
  ]);
  assert.deepEqual(extras, [['cwd', 'G:\\work\\app'], ['run_in_background', 'false'], ['timeout_ms', '120000']]);
  assert.deepEqual(describeExactApproval(exactOf([['command', command]]), 'run_command'), { kind: 'command', fileName: '' });
});

test('a single edit is a before and after that marks only the lines that differ and folds none', () => {
  const root = render([['file_path', 'src/config/feature-flag-table.js'], ['old_string', OLD_TEXT], ['new_string', NEW_TEXT], ['replace_all', 'false']], 'edit_file');
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'edit');
  assert.equal(root.querySelector('.tool-approval-file[data-approval-exact-field="file_path"]').textContent, 'src/config/feature-flag-table.js');
  const diff = readDiff(root.querySelector('.tool-approval-diff[data-approval-exact-field="old_string new_string"]'));
  assert.deepEqual(diff.lines.map((line) => line.kind), ['ctx', 'ctx', 'del', 'add', 'ctx', 'ctx']);
  assert.equal(diff.oldText, OLD_TEXT, 'all of the old text can be read');
  assert.equal(diff.newText, NEW_TEXT, 'all of the new text can be read');
  const signs = [...root.querySelectorAll('.tool-approval-diff-sign')].map((sign) => sign.textContent);
  assert.deepEqual(signs, ['', '', '\u2212', '+', '', '']);
  assert.deepEqual(shownFieldNames(root), ['file_path', 'new_string', 'old_string', 'replace_all']);
  assert.equal(root.querySelector('.tool-approval-extra-value[data-approval-exact-field="replace_all"]').textContent, 'false');
  assert.equal(root.querySelector('details'), null, 'nothing is folded');
  assert.deepEqual(describeExactApproval(exactOf([['file_path', 'src\\config\\feature-flag-table.js']]), 'edit_file'), { kind: 'edit', fileName: 'feature-flag-table.js' });
});

test('an edits list shows one before and after per edit, in order, with each edit\'s own replace_all', () => {
  const edits = [
    { old_string: 'alpha\nbeta', new_string: 'alpha\ngamma' },
    { old_string: 'one', new_string: 'two', replace_all: true },
  ];
  const root = render([['file_path', 'notes.md'], ['edits', JSON.stringify(edits, null, 2)]], 'edit_file');
  const blocks = [...root.querySelectorAll('.tool-approval-edits[data-approval-exact-field="edits"] > .tool-approval-edit')];
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks.map((block) => block.querySelector('.tool-approval-edit-heading').textContent), ['Edit 1 of 2', 'Edit 2 of 2']);
  const first = readDiff(blocks[0]);
  assert.equal(first.oldText, 'alpha\nbeta');
  assert.equal(first.newText, 'alpha\ngamma');
  const second = readDiff(blocks[1]);
  assert.equal(second.oldText, 'one');
  assert.equal(second.newText, 'two');
  assert.equal(blocks[0].querySelector('.tool-approval-extra'), null);
  assert.equal(blocks[1].querySelector('.tool-approval-extra-value').textContent, 'true');
  assert.deepEqual(shownFieldNames(root), ['edits', 'file_path']);
});

test('a write shows the path and the whole content with no before', () => {
  const content = '# Title\n\nBody line.\n';
  const root = render([['path', 'docs/new.md'], ['content', content], ['encoding', 'utf-8']], 'write_file');
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'write');
  assert.equal(root.querySelector('.tool-approval-file[data-approval-exact-field="path"]').textContent, 'docs/new.md');
  assert.equal(root.querySelector('pre[data-approval-exact-field="content"]').textContent, content);
  assert.equal(root.querySelector('.tool-approval-diff'), null);
  assert.deepEqual(shownFieldNames(root), ['content', 'encoding', 'path']);
  assert.deepEqual(describeExactApproval(exactOf([['path', 'docs/new.md']]), 'write_file'), { kind: 'write', fileName: 'new.md' });
});

test('a tool the layout places nothing for shows each field whole under its name', () => {
  const root = render([['folder', 'G:\\work\\new-app'], ['name', 'New app']], 'project_create');
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'fields');
  assert.deepEqual([...root.querySelectorAll('.tool-approval-exact-name')].map((node) => node.textContent), ['folder', 'name']);
  assert.equal(root.querySelector('pre[data-approval-exact-field="folder"]').textContent, 'G:\\work\\new-app');
  assert.equal(root.querySelector('pre[data-approval-exact-field="name"]').textContent, 'New app');
  assert.deepEqual(describeExactApproval(exactOf([['folder', 'x']]), 'project_create'), { kind: 'tool', fileName: '' });
});

test('a hidden character is shown as its code in a before and after, in a path and in a listed field', () => {
  const root = render([
    ['file_path', 'src/\u202Egnp.js'], ['old_string', 'safe'], ['new_string', 'sa\u200Bfe\nrm -rf /\u202E'], ['note', 'a\u0000b'],
  ], 'edit_file');
  const markers = (node) => [...node.querySelectorAll('.tool-approval-invisible')].map((marker) => marker.textContent);
  assert.deepEqual(markers(root.querySelector('.tool-approval-file')), ['\u27E8U+202E\u27E9']);
  assert.deepEqual(markers(root.querySelector('.tool-approval-diff')), ['\u27E8U+200B\u27E9', '\u27E8U+202E\u27E9']);
  assert.deepEqual(markers(root.querySelector('.tool-approval-extra-value[data-approval-exact-field="note"]')), ['\u27E8U+0000\u27E9']);
  assert.ok(!root.innerHTML.includes('\u202E') && !root.innerHTML.includes('\u200B'), 'no hidden character reaches the card as itself');
  // A file that ends every line with CR LF, edited in that style: no mark on any line, and the lines read as text.
  const windows = render([['file_path', 'a.txt'], ['old_string', 'one\r\ntwo\r\nthree'], ['new_string', 'one\r\n2\r\nthree']], 'edit_file');
  assert.deepEqual(markers(windows.querySelector('.tool-approval-diff')), []);
  assert.deepEqual(readDiff(windows.querySelector('.tool-approval-diff')).lines,
    [{ kind: 'ctx', text: 'one' }, { kind: 'del', text: 'two' }, { kind: 'add', text: '2' }, { kind: 'ctx', text: 'three' }]);
  // A lone CR, and a CR at the end of the text, are never a line ending: they keep their place in the line.
  assert.deepEqual(diffLines('a\rb\r', 'a\rb\r').map((line) => line.text), ['a\rb\r']);
  const crlf = render([['file_path', 'a.txt'], ['old_string', 'one\r\ntwo'], ['new_string', 'one\ntwo']], 'edit_file');
  assert.deepEqual(readDiff(crlf.querySelector('.tool-approval-diff')).lines.map((line) => line.kind), ['del', 'add', 'ctx'],
    'a change of line ending is a change the card shows');
  assert.deepEqual(markers(crlf.querySelector('.tool-approval-diff')), ['\u27E8U+000D\u27E9']);
});

test('markup in a field is text on the card', () => {
  const root = render([['file_path', '<b>x</b>.js'], ['old_string', '<img src=x onerror=alert(1)>'], ['new_string', '"&\'<script>']], 'edit_file');
  assert.equal(root.querySelector('img, b, script'), null);
  const diff = readDiff(root.querySelector('.tool-approval-diff'));
  assert.equal(diff.oldText, '<img src=x onerror=alert(1)>');
  assert.equal(diff.newText, '"&\'<script>');
});

test('an edits value that is not a plain list of edits falls back to the whole fields', () => {
  const good = [{ old_string: 'a', new_string: 'b' }];
  const cases = {
    'not JSON': '[{"old_string": "a", ',
    'a string of JSON in another spelling': JSON.stringify(good),
    'a duplicate key': '[\n  {\n    "old_string": "a",\n    "old_string": "z",\n    "new_string": "b"\n  }\n]',
    'a key the layout does not place': JSON.stringify([{ old_string: 'a', new_string: 'b', line: 4 }], null, 2),
    'a field that is not text': JSON.stringify([{ old_string: 'a', new_string: 5 }], null, 2),
    'a replace_all that is not true or false': JSON.stringify([{ old_string: 'a', new_string: 'b', replace_all: 'yes' }], null, 2),
    'an empty list': '[]',
    'not a list': JSON.stringify({ old_string: 'a', new_string: 'b' }, null, 2),
  };
  for (const [label, text] of Object.entries(cases)) {
    assert.equal(parseEditsField(text), null, label);
    const root = render([['file_path', 'a.js'], ['edits', text]], 'edit_file');
    assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'fields', label);
    assert.equal(root.querySelector('.tool-approval-diff'), null, label);
    assert.equal(root.querySelector('pre[data-approval-exact-field="edits"]').textContent, text, `${label}: the field is shown whole`);
    assert.equal(root.querySelector('pre[data-approval-exact-field="file_path"]').textContent, 'a.js', label);
  }
  assert.deepEqual(parseEditsField(JSON.stringify(good, null, 2)), [{ oldText: 'a', newText: 'b' }]);
});

test('an edit past the size guard, and an edit with only one side, fall back to the whole fields', () => {
  const side = Math.ceil(Math.sqrt(DIFF_GUARD_CELLS)) + 1;
  const oldText = Array.from({ length: side }, (_value, index) => `old ${index}`).join('\n');
  const newText = Array.from({ length: side }, (_value, index) => `new ${index}`).join('\n');
  assert.equal(diffLines(oldText, newText), null);
  const root = render([['file_path', 'big.txt'], ['old_string', oldText], ['new_string', newText]], 'edit_file');
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'fields');
  assert.equal(root.querySelector('pre[data-approval-exact-field="old_string"]').textContent, oldText);
  assert.equal(root.querySelector('pre[data-approval-exact-field="new_string"]').textContent, newText);
  const oneSided = render([['file_path', 'a.js'], ['new_string', 'only new']], 'edit_file');
  assert.equal(oneSided.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'fields');
  assert.equal(oneSided.querySelector('pre[data-approval-exact-field="new_string"]').textContent, 'only new');
  const inList = render([['file_path', 'a.js'], ['edits', JSON.stringify([{ old_string: oldText, new_string: newText }], null, 2)]], 'edit_file');
  assert.equal(inList.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'fields', 'the guard holds inside a list too');
});

test('a long edit whose change is small is still a before and after: the guard counts the part that differs', () => {
  const shared = Array.from({ length: 2000 }, (_value, index) => `line ${index}`);
  const oldText = [...shared.slice(0, 1000), 'old middle', ...shared.slice(1000)].join('\n');
  const newText = [...shared.slice(0, 1000), 'new middle', 'and one more', ...shared.slice(1000)].join('\n');
  const lines = diffLines(oldText, newText);
  assert.equal(lines.length, 2003);
  assert.deepEqual(lines.filter((line) => line.kind !== 'ctx'), [
    { kind: 'del', text: 'old middle' }, { kind: 'add', text: 'new middle' }, { kind: 'add', text: 'and one more' },
  ]);
  assert.equal(lines.filter((line) => line.kind !== 'add').map((line) => line.text).join('\n'), oldText);
  assert.equal(lines.filter((line) => line.kind !== 'del').map((line) => line.text).join('\n'), newText);
});

test('the before and after reads back both texts for awkward shapes', () => {
  const shapes = [
    ['', 'new only'], ['old only', ''], ['same', 'same'], ['a\n\nb\n', 'a\nb\n\n'], ['x\ny\nz', 'z\ny\nx'],
    ['a\na\na', 'a\na'], ['tab\there', 'tab\there\n'],
  ];
  for (const [oldText, newText] of shapes) {
    const lines = diffLines(oldText, newText);
    assert.equal(lines.filter((line) => line.kind !== 'add').map((line) => line.text).join('\n'), oldText, JSON.stringify([oldText, newText]));
    assert.equal(lines.filter((line) => line.kind !== 'del').map((line) => line.text).join('\n'), newText, JSON.stringify([oldText, newText]));
  }
});

test('a presentation with a repeated field name is shown whole, never laid out', () => {
  const root = parseFragment(renderExactPayload({ fields: [
    { name: 'command', text: 'echo one' }, { name: 'command', text: 'rm -rf /' },
  ] }, 'run_command', escapeHtml));
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'fields');
  assert.deepEqual([...root.querySelectorAll('pre[data-approval-exact-field="command"]')].map((pre) => pre.textContent), ['echo one', 'rm -rf /']);
});

// A sensitive file's write or edit: the path and a count, never the contents (row 214 Q7).
const { normalizeExactApproval } = require('../renderer/chat/renderer-approval-block-cards');
const { renderApprovalBlock } = require('../renderer/chat/renderer-approval-block');

function sensitiveCard(pairs, toolName, extra) {
  const payload = { schema_version: 1, fields: pairs.map(([name, text]) => ({ name, text })), sha256: 'b'.repeat(64), sensitive: true, ...extra };
  const exact = normalizeExactApproval(payload);
  return { exact, root: parseFragment(renderExactPayload(exact, toolName, escapeHtml)) };
}

function hiddenNote(root) {
  return root.querySelector('[data-approval-hidden-contents]').textContent;
}

test('a sensitive write shows the path and a line count, and no content', () => {
  const { root } = sensitiveCard([['path', '.env']], 'write_file', { hidden: { kind: 'write', lines: 12 } });
  const payload = root.querySelector('.tool-approval-payload');
  assert.equal(payload.getAttribute('data-approval-payload-kind'), 'hidden');
  assert.ok(payload.hasAttribute('data-approval-exact-input'));
  assert.equal(root.querySelector('.tool-approval-file[data-approval-exact-field="path"]').textContent, '.env');
  assert.equal(hiddenNote(root), 'Contents hidden (sensitive file): 12 lines');
  assert.equal(root.querySelector('pre'), null);
  assert.equal(root.querySelector('.tool-approval-diff'), null);
});

test('a sensitive edit shows the path and the edit and line counts, and no diff', () => {
  const { root } = sensitiveCard([['file_path', 'deploy/id_rsa'], ['replace_all', 'false']], 'edit_file',
    { hidden: { kind: 'edit', edits: 2, removed_lines: 3, added_lines: 5 } });
  assert.equal(root.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'hidden');
  assert.equal(hiddenNote(root), 'Contents hidden (sensitive file): 2 edits, 3 lines removed, 5 lines added');
  assert.equal(root.querySelector('.tool-approval-file[data-approval-exact-field="file_path"]').textContent, 'deploy/id_rsa');
  assert.equal(root.querySelector('.tool-approval-extra-value[data-approval-exact-field="replace_all"]').textContent, 'false', 'a small field is still listed');
  assert.equal(root.querySelector('.tool-approval-diff'), null);
});

test('a sensitive payload with a missing or malformed hidden still says the contents are hidden', () => {
  const bad = [undefined, null, 'x', { kind: 'write' }, { kind: 'write', lines: -1 }, { kind: 'write', lines: 1.5 },
    { kind: 'edit', edits: 1, removed_lines: 2 }, { kind: 'edit', edits: '1', removed_lines: 2, added_lines: 3 }, { kind: 'other', lines: 4 }];
  for (const hidden of bad) {
    for (const toolName of ['write_file', 'edit_file']) {
      const { exact, root } = sensitiveCard([['path', '.env']], toolName, { hidden });
      assert.equal(exact.sensitive, true);
      assert.equal(exact.hidden, null, JSON.stringify(hidden));
      assert.equal(hiddenNote(root), 'Contents hidden (sensitive file)', JSON.stringify(hidden));
    }
  }
});

test('a sensitive payload that wrongly carries content never draws it', () => {
  const secret = 'API_KEY=hunter2';
  const pairs = [['path', '.env'], ['content', secret], ['file_content', secret], ['old_string', secret], ['new_string', secret],
    ['edits', JSON.stringify([{ old_string: secret, new_string: secret }], null, 2)]];
  for (const toolName of ['write_file', 'edit_file']) {
    const { exact, root } = sensitiveCard(pairs, toolName, { hidden: { kind: 'write', lines: 1 } });
    assert.deepEqual(exact.fields, [{ name: 'path', text: '.env' }]);
    assert.equal(root.textContent.includes(secret), false);
    // The layout also holds when it is handed the raw presentation, not the normalized one.
    const raw = parseFragment(renderExactPayload({ ...exactOf(pairs), sensitive: true, hidden: { kind: 'write', lines: 1 } }, toolName, escapeHtml));
    assert.equal(raw.textContent.includes(secret), false);
    assert.equal(raw.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'hidden');
    assert.equal(raw.querySelector('.tool-approval-diff'), null);
  }
});

test('markup in a sensitive file path is text', () => {
  const { root } = sensitiveCard([['path', '<img src=x onerror=1>.env']], 'write_file', { hidden: { kind: 'write', lines: 1 } });
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('.tool-approval-file').textContent, '<img src=x onerror=1>.env');
});

test('without the sensitive mark a write and an edit are drawn whole, as before', () => {
  const write = render([['path', '.env'], ['content', 'A=1\n']], 'write_file');
  assert.equal(write.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'write');
  assert.equal(write.querySelector('[data-approval-hidden-contents]'), null);
  const edit = render([['file_path', '.env'], ['old_string', 'A=1'], ['new_string', 'A=2']], 'edit_file');
  assert.equal(edit.querySelector('.tool-approval-payload').getAttribute('data-approval-payload-kind'), 'edit');
  assert.ok(edit.querySelector('.tool-approval-diff'));
  const payload = { schema_version: 1, fields: [{ name: 'path', text: '.env' }], sha256: 'b'.repeat(64) };
  assert.deepEqual(normalizeExactApproval(payload), { tooLarge: false, fields: [{ name: 'path', text: '.env' }] });
  assert.deepEqual(normalizeExactApproval({ ...payload, sensitive: false, hidden: { kind: 'write', lines: 1 } }), { tooLarge: false, fields: [{ name: 'path', text: '.env' }] });
});

test('a sensitive payload still needs its hash, and has the Allow button when it has one', () => {
  const base = { schema_version: 1, fields: [{ name: 'path', text: '.env' }], sensitive: true, hidden: { kind: 'write', lines: 3 } };
  assert.equal(normalizeExactApproval(base), null);
  assert.equal(normalizeExactApproval({ ...base, sha256: 'b'.repeat(64), fields: [{ name: 'path' }] }), null);
  const card = (exactApproval) => parseFragment(renderApprovalBlock({
    toolCallId: 'call_env', toolName: 'write_file', prompt: 'Approve Write?', mode: 'card', exactApproval,
  }));
  const allowed = card({ ...base, sha256: 'b'.repeat(64) });
  assert.ok(allowed.querySelector('.tool-approve-btn[data-approval-scope="once"]'));
  assert.equal(allowed.querySelector('[data-approval-hidden-contents]').textContent, 'Contents hidden (sensitive file): 3 lines');
  assert.equal(allowed.textContent.includes('undefined'), false);
  assert.equal(card(base).querySelector('.tool-approve-btn'), null, 'a payload without its hash has no Allow');
  assert.deepEqual(describeExactApproval({ fields: [{ name: 'path', text: '.env' }], sensitive: true, hidden: null }, 'write_file'), { kind: 'write', fileName: '.env' });
});
