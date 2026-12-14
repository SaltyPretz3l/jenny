'use strict';

// new-test-file: row 223 Phase 5's case-insensitive protected-path matcher (server/team/protected-paths.js), a new
// surface; the rules matcher it borrows from (project-rules-match.js) compares exactly and has its own test file.

const test = require('node:test');
const assert = require('node:assert/strict');

const { LIMITS } = require('../../server/team/collab-contract');
const {
  protectedVerdict, validateProtectedPath, validateProtectedPaths,
} = require('../../server/team/protected-paths');

const POSIX_ROOT = '/srv/team/projects/project_a';
const WIN_ROOT = 'C:\\team\\projects\\project_a';
const posix = (list, value) => protectedVerdict(list, value, { root: POSIX_ROOT, platform: 'linux' });
const win = (list, value) => protectedVerdict(list, value, { root: WIN_ROOT, platform: 'win32' });

test('a protected folder covers its contents whatever the case of the path', () => {
  for (const value of ['config/prod.json', 'CONFIG/prod.json', 'Config/a/b', 'cOnFiG/x']) {
    assert.deepEqual(posix(['config'], value), { protected: true, reason: 'match', path: 'config' }, value);
  }
  assert.deepEqual(posix(['config'], 'config'), { protected: true, reason: 'match', path: 'config' });
});

test('a folder is a whole-segment prefix, never a text prefix', () => {
  assert.deepEqual(posix(['config'], 'configs/x'), { protected: false });
  assert.deepEqual(posix(['config'], 'src/config/x'), { protected: false });
  assert.deepEqual(posix(['a/b'], 'a/c'), { protected: false });
  assert.deepEqual(posix([], 'anything/at/all'), { protected: false });
});

test('a protected file path protects itself in any case', () => {
  assert.equal(posix(['docs/secret.md'], 'docs/secret.md').protected, true);
  assert.equal(posix(['docs/secret.md'], 'DOCS/SECRET.MD').protected, true);
  assert.equal(posix(['docs/secret.md'], 'docs/secret.md.bak').protected, false);
  assert.equal(posix(['docs/secret.md'], 'docs/other.md').protected, false);
});

test('anything that cannot be compared safely is protected as no_target (fail closed)', () => {
  for (const value of ['CONFI~1/prod.json', 'GIT~1/x', '.git/x', '.ENV', 'a/.env/b', '../x', '/etc/passwd', '', null,
    42, ' config/x', `${POSIX_ROOT}/../x`, 'a\u0000b']) {
    assert.deepEqual(posix([], value), { protected: true, reason: 'no_target' }, String(value));
  }
  assert.deepEqual(posix(['config'], '/elsewhere/config/x'), { protected: true, reason: 'no_target' });
});

test('an absolute path inside the root is read as project-relative on posix and win32', () => {
  assert.equal(posix(['config'], `${POSIX_ROOT}/CONFIG/a.json`).protected, true);
  assert.equal(posix(['config'], `${POSIX_ROOT}/src/a.json`).protected, false);
  assert.equal(win(['config'], 'C:\\team\\projects\\project_a\\Config\\a.json').protected, true);
  assert.equal(win(['config'], 'C:/team/projects/project_a/CONFIG/a.json').protected, true);
  assert.equal(win(['config'], 'config\\a.json').protected, true);
  assert.equal(win(['config'], 'D:\\other\\config\\a.json').reason, 'no_target');
});

test('segments equal when either case fold agrees, and under the upload fold', () => {
  assert.equal(posix(['straße'], 'STRASSE/x').protected, true, 'the upper-case form of a sharp s is ss');
  assert.equal(posix(['straße'], 'STRAßE/x').protected, true);
  assert.equal(posix(['straße'], 'strasse2/x').protected, false);
  assert.equal(posix(['ǅ'], 'ǆ/x').protected, true, 'title-case digraph meets its lower case');
  assert.equal(posix(['İ'], 'i̇/x').protected, true, 'a dotted capital I meets its decomposed lower case');
});

test('validateProtectedPath keeps the folder rules and refuses null', () => {
  assert.deepEqual(validateProtectedPath('config'), { ok: true, path: 'config' });
  assert.deepEqual(validateProtectedPath('docs/secret.md'), { ok: true, path: 'docs/secret.md' });
  for (const bad of [null, '', '.github', 'a/.env', '../x', '/abs', 'a//b', 'a/b/c/d/e/f/g/h/i', 'CONFI~1', 7, undefined,
    'x'.repeat(256), 'a\u200bb', 'con']) {
    assert.deepEqual(validateProtectedPath(bad), { ok: false, reason: 'team_protected_path_invalid' }, String(bad));
  }
});

test('validateProtectedPaths bounds the list and refuses duplicates under case folding', () => {
  assert.deepEqual(validateProtectedPaths([]), { ok: true });
  assert.deepEqual(validateProtectedPaths(['a', 'b/c']), { ok: true });
  const full = Array.from({ length: LIMITS.PROTECTED_PATHS_MAX }, (_, i) => `dir${i}`);
  assert.deepEqual(validateProtectedPaths(full), { ok: true });
  assert.equal(validateProtectedPaths([...full, 'one-more']).ok, false);
  assert.equal(validateProtectedPaths(['Config', 'config']).ok, false);
  assert.equal(validateProtectedPaths(['a/B', 'A/b']).ok, false);
  assert.equal(validateProtectedPaths(['config/ß', 'config/ss']).ok, false);
  assert.equal(validateProtectedPaths(['straße', 'STRASSE']).ok, false);
  assert.equal(validateProtectedPaths(['ǅ', 'ǆ']).ok, false);
  assert.equal(validateProtectedPaths(['İ', 'i̇']).ok, false);
  assert.deepEqual(validateProtectedPaths(['config/ß', 'config/ss2']), { ok: true });
  assert.equal(validateProtectedPaths(['a', 'a']).ok, false);
  assert.equal(validateProtectedPaths(['a', '.git']).ok, false);
  assert.equal(validateProtectedPaths(['a', null]).ok, false);
  assert.equal(validateProtectedPaths('a').ok, false);
  assert.equal(validateProtectedPaths(null).ok, false);
  assert.deepEqual(validateProtectedPaths(['a', 'a']), { ok: false, reason: 'team_protected_path_invalid' });
});
