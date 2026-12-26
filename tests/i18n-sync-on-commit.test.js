'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SYNC = path.join(__dirname, '..', 'scripts', 'i18n', 'sync-on-commit.js');
const LEDGER = path.join(__dirname, '..', 'scripts', 'i18n', 'ledger.js');
const OUTPUTS = ['docs/i18n/STRING_LEDGER.json', 'docs/i18n/STRING_LEDGER.md', 'locales/en.json', 'locales/qps-ploc.json'];
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// The suite can itself run inside a hook; the caller's index must never reach the fixture.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function run(root, command, ...args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', env: ENV });
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`);
  return result.stdout + result.stderr;
}

const git = (root, ...args) => run(root, 'git', ...args);

function write(root, relative, text) {
  const target = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

const copy = (key, text) => `const label = jt('${key}', '${text}');\n`;

// A repository with both hooks installed and a level ledger committed.
function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-i18n-sync-'));
  roots.push(root);
  git(root, 'init', '-q');
  for (const [name, value] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['core.autocrlf', 'false']]) {
    git(root, 'config', name, value);
  }
  write(root, 'index.html', '<!doctype html><html><body></body></html>\n');
  write(root, 'renderer/a.js', copy('demo.a', 'First'));
  write(root, 'renderer/b.js', copy('demo.b', 'Second'));
  write(root, 'notes.txt', 'one\n');
  run(root, process.execPath, LEDGER, 'scan', '--root', root);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'base');
  const node = process.execPath.replace(/\\/g, '/');
  for (const [hook, mode] of [['pre-commit', 'pre'], ['post-commit', 'post']]) {
    const file = path.join(root, '.git', 'hooks', hook);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n"${node}" "${SYNC.replace(/\\/g, '/')}" ${mode}\n`, { mode: 0o755 });
  }
  return root;
}

const committed = (root) => git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);

test('a pathspec commit of a changed string carries the regenerated outputs and leaves a clean tree', () => {
  const root = repository();
  write(root, 'renderer/a.js', copy('demo.a', 'Changed'));
  git(root, 'commit', '-m', 'copy', '--', 'renderer/a.js');

  assert.ok(committed(root).includes('locales/en.json'));
  assert.match(git(root, 'show', 'HEAD:locales/en.json'), /Changed/);
  assert.equal(git(root, 'status', '--porcelain'), '', 'the real index is level with the commit');
  run(root, process.execPath, LEDGER, 'scan', '--root', root);
  assert.equal(git(root, 'status', '--porcelain'), '', 'the committed outputs equal regeneration');
});

test('a staged commit carries the regenerated outputs too', () => {
  const root = repository();
  write(root, 'renderer/a.js', copy('demo.a', 'Changed'));
  git(root, 'add', 'renderer/a.js');
  git(root, 'commit', '-m', 'copy');
  assert.match(git(root, 'show', 'HEAD:locales/en.json'), /Changed/);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

for (const [name, foreign] of [['an edited', 'renderer/b.js'], ['an untracked', 'renderer/c.js']]) {
  test(`another session's string in ${name} source never enters the commit`, () => {
    const root = repository();
    write(root, 'renderer/a.js', copy('demo.a', 'Changed'));
    write(root, foreign, copy('demo.foreign', 'Unfinished'));
    const output = git(root, 'commit', '-m', 'copy', '--', 'renderer/a.js');

    assert.match(output, new RegExp(`not regenerated.*${foreign.replace('.', '\\.')}`));
    assert.deepEqual(committed(root), ['renderer/a.js']);
    for (const file of OUTPUTS) assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /Unfinished/);
  });
}

test('a commit without UI sources does not touch stale outputs', () => {
  const root = repository();
  write(root, 'locales/en.json', '{}\n');
  write(root, 'notes.txt', 'two\n');
  git(root, 'commit', '-m', 'notes', '--', 'notes.txt');
  assert.deepEqual(committed(root), ['notes.txt']);
  assert.equal(fs.readFileSync(path.join(root, 'locales', 'en.json'), 'utf8'), '{}\n');
});

test('JB-355: an unstaged edit of a generated file is kept, and the hook says so', () => {
  const root = repository();
  write(root, 'renderer/a.js', copy('demo.a', 'Changed'));
  const mine = `${fs.readFileSync(path.join(root, 'locales', 'en.json'), 'utf8')}\n`;
  write(root, 'locales/en.json', mine);
  const output = git(root, 'commit', '-m', 'copy', '--', 'renderer/a.js');
  assert.match(output, /not regenerated, locales\/en\.json has edits/);
  assert.deepEqual(committed(root), ['renderer/a.js']);
  assert.equal(fs.readFileSync(path.join(root, 'locales', 'en.json'), 'utf8'), mine);
});
