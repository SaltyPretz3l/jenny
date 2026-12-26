#!/usr/bin/env node
'use strict';

// Commit-hook companion of ledger.js: a commit that changes UI strings carries the
// regenerated ledger and English catalogs without a second attempt.
//   pre  (pre-commit)   regenerate the outputs and stage them into the commit
//   post (post-commit)  bring the real index level after a pathspec commit
// The generator reads the working tree, so `pre` stands down while any scanned source
// differs from what is being committed: another session's strings never ride along.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { HTML_FILES, OUTPUT_PATHS, generate } = require('./ledger.js');

const INPUT_PATHS = ['renderer', 'shared', 'services', 'main.js', 'scripts/i18n', ...HTML_FILES];

function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.error?.message || result.stderr.trim()}`);
  }
  return result.stdout.split('\0').filter(Boolean);
}

function preCommit(root) {
  const staged = git(root, 'diff', '--cached', '--name-only', '--no-renames', '-z', '--',
    ...INPUT_PATHS, ...OUTPUT_PATHS);
  if (!staged.length) return;
  const uncommitted = [
    ...git(root, 'diff', '--name-only', '-z', '--', ...INPUT_PATHS),
    ...git(root, 'ls-files', '--others', '--exclude-standard', '-z', '--', ...INPUT_PATHS),
  ];
  if (uncommitted.length) {
    console.log(`i18n ledger: not regenerated, ${uncommitted.length} scanned file(s) are not in this commit `
      + `(${uncommitted.slice(0, 3).join(', ')})`);
    return;
  }
  const artifacts = generate(root);
  if (artifacts.ledger.errors.length) return; // check_i18n_ledger.py reports them
  // An edit of a generated file that is neither staged nor what would be generated is somebody's work (JB-355).
  const onDisk = (relative) => { try { return fs.readFileSync(path.join(root, ...relative.split('/')), 'utf8'); } catch { return null; } };
  const edited = [
    ...git(root, 'diff', '--name-only', '-z', '--', ...OUTPUT_PATHS),
    ...git(root, 'ls-files', '--others', '-z', '--', ...OUTPUT_PATHS),
  ].filter((relative) => ![null, artifacts.files[relative]].includes(onDisk(relative)));
  if (edited.length) {
    console.log(`i18n ledger: not regenerated, ${edited.join(', ')} has edits that are not in this commit. `
      + 'Commit or restore them, or run `node scripts/i18n/ledger.js scan` to replace them');
    return;
  }
  for (const relative of OUTPUT_PATHS) {
    const target = path.join(root, ...relative.split('/'));
    if (onDisk(relative) !== artifacts.files[relative]) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, artifacts.files[relative], 'utf8');
    }
  }
  const stale = [
    ...git(root, 'diff', '--name-only', '-z', '--', ...OUTPUT_PATHS),
    ...git(root, 'ls-files', '--others', '-z', '--', ...OUTPUT_PATHS),
  ];
  if (!stale.length) return;
  git(root, 'add', '--', ...stale);
  console.log(`i18n ledger: regenerated and added to this commit: ${stale.join(', ')}`);
}

// `git commit -- <paths>` runs pre-commit on a temporary index, so what `pre` staged is in
// the commit but not in the real index. Only a file that already equals HEAD is staged.
function postCommit(root) {
  const behind = git(root, 'diff', '--cached', '--name-only', '--no-renames', '-z', '--', ...OUTPUT_PATHS);
  if (!behind.length) return;
  const edited = new Set(git(root, 'diff', 'HEAD', '--name-only', '--no-renames', '-z', '--', ...OUTPUT_PATHS));
  const level = behind.filter((relative) => !edited.has(relative));
  if (level.length) git(root, 'add', '--', ...level);
}

function main(argv = process.argv.slice(2), root = process.cwd()) {
  const action = { pre: preCommit, post: postCommit }[argv[0]];
  if (!action) {
    console.error('usage: sync-on-commit.js pre|post');
    return 2;
  }
  try {
    action(root);
    return 0;
  } catch (error) {
    console.error(`i18n ledger sync: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { main };
