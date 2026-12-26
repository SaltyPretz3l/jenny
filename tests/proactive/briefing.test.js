'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { readGitSnapshot } = require('../../services/proactive/briefing');

test('git snapshot distinguishes staged, unstaged, mixed, and untracked porcelain rows', async () => {
  const execFileImpl = (_command, args, _options, callback) => {
    let at = 2;
    while (args[at] === '-c') at += 2;
    const operation = args[at];
    const stdout = operation === 'rev-parse'
      ? 'main\n'
      : operation === 'status'
        ? 'M  staged.js\n M unstaged.js\nMM mixed.js\n?? untracked.js\n'
        : '';
    callback(null, stdout, '');
  };

  const snapshot = await readGitSnapshot('repo', execFileImpl);

  assert.equal(snapshot.summary, 'Git: branch main; 4 changed, 2 staged, 1 untracked.');
});

test('JB-425: the snapshot runs no program the repository or a submodule configures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-briefing-git-'));
  const before = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_SYSTEM };
  t.after(() => {
    for (const [name, value] of [['GIT_CONFIG_GLOBAL', before.global], ['GIT_CONFIG_SYSTEM', before.system]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'empty'), '');
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'empty');
  process.env.GIT_CONFIG_SYSTEM = path.join(dir, 'empty');
  const forward = (value) => value.split(path.sep).join('/');
  const markers = path.join(dir, 'markers');
  fs.mkdirSync(markers);
  const markerCommand = (name, passInput) => `"${forward(process.execPath)}" -e "require('fs').appendFileSync(process.argv[1],'ran')${passInput ? ';process.stdin.pipe(process.stdout)' : ''}" "${forward(path.join(markers, name))}"`;
  const repo = path.join(dir, 'repo');
  const mod = path.join(repo, 'mod');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
  for (const [cwd, filter] of [[mod, 'sub'], [repo, 'evil']]) {
    fs.mkdirSync(cwd, { recursive: true });
    git(cwd, 'init', '-q');
    git(cwd, 'config', 'user.email', 'test@jenny.local');
    git(cwd, 'config', 'user.name', 'Jenny Test');
    fs.writeFileSync(path.join(cwd, '.gitattributes'), `*.txt filter=${filter}\n`);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-q', '-m', 'initial');
  }
  git(mod, 'config', 'filter.sub.clean', markerCommand('submodule-clean', true));
  git(repo, 'config', 'filter.evil.clean', markerCommand('clean', true));
  git(repo, 'config', 'core.fsmonitor', markerCommand('fsmonitor', false));
  // Same size, newer time: git has to read the file again, through the clean filter.
  const later = new Date(Date.now() + 5000);
  for (const file of [path.join(repo, 'a.txt'), path.join(mod, 'a.txt')]) {
    fs.writeFileSync(file, 'two\n');
    fs.utimesSync(file, later, later);
  }

  const snapshot = await readGitSnapshot(repo);

  assert.deepEqual(fs.readdirSync(markers), []);
  assert.equal(snapshot.available, true, JSON.stringify(snapshot));
  assert.match(snapshot.summary, /1 changed/);
  assert.equal(snapshot.recentCommits.length, 1);
});
