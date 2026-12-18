'use strict';

// new-test-file: new surface, services/tools/sensitive-paths.js (row 214 S1).
// The one sensitive-path list read by the Electron services. The fixture is
// shared with tests/sidecar/ai/tools/test_sensitive_paths.py so the JavaScript
// and Python readers agree on every case.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');
const {
  isSensitiveBasename,
  isSensitiveBasenameBroad,
  isSensitiveDirectoryName,
  isSensitiveProfileDirectoryName,
  isSensitiveFileParts,
  isSensitiveFilePath,
  loadSensitivePathMatcher,
  createReloadingList,
  RELOAD_MS,
} = require('../services/tools/sensitive-paths');

const FIXTURE = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'fixtures', 'sensitive-path-cases.json'), 'utf8'
));
const LIST = JSON.parse(fs.readFileSync(
  path.join(__dirname, '..', 'services', 'tools', 'sensitive-paths.json'), 'utf8'
));

test.afterEach(async () => {
  await cleanupTrackedResources();
});

test('the shared fixture covers every entry of every list', () => {
  assert.ok(FIXTURE.basenames.length >= 40, `only ${FIXTURE.basenames.length} basename cases`);
  const names = new Set(FIXTURE.basenames.map((entry) => entry.name.toLowerCase()));
  const directories = new Set(FIXTURE.directories.map((entry) => entry.directory.toLowerCase()));
  for (const name of [...LIST.directory_names, ...LIST.profile_directory_names]) assert.ok(directories.has(name), name);
  for (const name of [...LIST.exact_names, ...LIST.allowed_exact_names]) assert.ok(names.has(name), name);
  for (const glob of [...LIST.basename_globs, ...LIST.broad_basename_globs]) {
    const pattern = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 's');
    assert.ok([...names].some((name) => pattern.test(name)), glob);
  }
});

for (const entry of FIXTURE.basenames) {
  test(`basename ${JSON.stringify(entry.name)}: core ${entry.core}, broad ${entry.broad}`, () => {
    assert.equal(isSensitiveBasename(entry.name), entry.core);
    assert.equal(isSensitiveBasenameBroad(entry.name), entry.broad);
  });
}

for (const entry of FIXTURE.directories) {
  test(`directory ${JSON.stringify(entry.directory)}: ${entry.sensitive}`, () => {
    assert.equal(isSensitiveDirectoryName(entry.directory), entry.sensitive);
    assert.equal(isSensitiveProfileDirectoryName(entry.directory), entry.profile);
  });
}

test('odd input never throws and is not sensitive unless it names a sensitive file', () => {
  for (const value of [null, undefined, 0, 1, true, {}, [], ['.env'], Symbol('x'), '']) {
    assert.equal(isSensitiveBasename(value), false);
    assert.equal(isSensitiveBasenameBroad(value), false);
    assert.equal(isSensitiveDirectoryName(value), false);
    assert.equal(isSensitiveProfileDirectoryName(value), false);
  }
  assert.equal(isSensitiveBasename(`${'a'.repeat(200_000)}.pem`), true);
  assert.equal(isSensitiveBasenameBroad(`${'a'.repeat(200_000)}.txt`), false);
  assert.equal(isSensitiveBasename('.env\0.txt'), true);
  assert.equal(isSensitiveBasename('notes\0.txt'), false);
  assert.equal(isSensitiveBasename('.env\n'), true);
});

function matcherFor(content, name = 'sensitive-paths.json') {
  const directory = createTrackedTempDir('jenny-sensitive-paths-');
  const filePath = path.join(directory, name);
  if (content !== undefined) {
    fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return loadSensitivePathMatcher(filePath);
}

function assertFailsClosed(matcher) {
  for (const name of ['notes.txt', 'src', 'README.md', ' ']) {
    assert.equal(matcher.isSensitiveDirectoryName(name), true, name);
    assert.equal(matcher.isSensitiveProfileDirectoryName(name), true, name);
    assert.equal(matcher.isSensitiveBasename(name), true, name);
    assert.equal(matcher.isSensitiveBasenameBroad(name), true, name);
  }
  for (const value of ['', null, undefined, 7]) {
    assert.equal(matcher.isSensitiveBasename(value), false);
    assert.equal(matcher.isSensitiveDirectoryName(value), false);
  }
}

test('a valid temporary list is read through the seam', () => {
  const matcher = matcherFor({ ...LIST, exact_names: ['only-this'] });
  assert.equal(matcher.isSensitiveBasename('ONLY-THIS'), true);
  assert.equal(matcher.isSensitiveBasename('.env'), true);
  assert.equal(matcher.isSensitiveBasename('.pgpass'), false);
  assert.equal(matcher.isSensitiveBasename('notes.txt'), false);
});

test('a missing list fails closed', () => {
  assertFailsClosed(matcherFor(undefined));
});

test('a list with the wrong version fails closed', () => {
  assertFailsClosed(matcherFor({ ...LIST, version: 2 }));
  assertFailsClosed(matcherFor({ ...LIST, version: '1' }));
  assertFailsClosed(matcherFor({ ...LIST, version: true }));
  const { version, ...unversioned } = LIST;
  assert.equal(version, 1);
  assertFailsClosed(matcherFor(unversioned));
});

test('a list that is not an array of lower-case names fails closed', () => {
  assertFailsClosed(matcherFor({ ...LIST, exact_names: '.env' }));
  assertFailsClosed(matcherFor({ ...LIST, basename_globs: null }));
  const { broad_basename_globs: _broad, ...missingList } = LIST;
  assertFailsClosed(matcherFor(missingList));
  assertFailsClosed(matcherFor({ ...LIST, directory_names: ['.ssh', ''] }));
  assertFailsClosed(matcherFor({ ...LIST, directory_names: ['.SSH'] }));
  assertFailsClosed(matcherFor({ ...LIST, exact_names: ['.\uff45\uff4e\uff56'] }));
  assertFailsClosed(matcherFor({ ...LIST, exact_names: ['.env', 3] }));
  assertFailsClosed(matcherFor({ ...LIST, basename_globs: ['id_rsa?'] }));
  assertFailsClosed(matcherFor({ ...LIST, broad_basename_globs: ['[s]ecret'] }));
});

test('a list with an empty required list fails closed; the optional lists may be empty', () => {
  for (const key of ['directory_names', 'exact_names', 'basename_globs']) assertFailsClosed(matcherFor({ ...LIST, [key]: [] }));
  const matcher = matcherFor({ ...LIST, profile_directory_names: [], broad_basename_globs: [], allowed_exact_names: [] });
  assert.equal(matcher.isSensitiveBasename('notes.txt'), false);
  assert.equal(matcher.isSensitiveBasenameBroad('my-secret.txt'), false);
  assert.equal(matcher.isSensitiveBasenameBroad('.env'), true);
  assert.equal(matcher.isSensitiveBasename('.env.example'), true);
  assert.equal(matcher.isSensitiveProfileDirectoryName('.config'), false);
  assert.equal(matcher.isSensitiveProfileDirectoryName('.ssh'), true);
});

test('an unreadable or non-JSON list fails closed', () => {
  assertFailsClosed(matcherFor('{ not json'));
  assertFailsClosed(matcherFor('[]'));
  assertFailsClosed(matcherFor('null'));
  assertFailsClosed(matcherFor('module.exports = {};', 'sensitive-paths.js'));
  assertFailsClosed(loadSensitivePathMatcher(createTrackedTempDir('jenny-sensitive-paths-dir-')));
  assertFailsClosed(loadSensitivePathMatcher(''));
  assertFailsClosed(loadSensitivePathMatcher(null));
});

// Row 214 S3, S4 and Q7: the path rule for refusing a read, leaving a file out of the sandbox and
// hiding a write's diff. The same cases run in the Python reader's test.
for (const entry of FIXTURE.file_paths) {
  test(`file path ${JSON.stringify(entry.path)}: ${entry.sensitive}`, () => {
    assert.equal(isSensitiveFilePath(entry.path), entry.sensitive);
  });
}

test('the file path rule takes parts and never throws', () => {
  assert.equal(isSensitiveFileParts(['src', '.env']), true);
  assert.equal(isSensitiveFileParts(['.env', 'lib', 'site.py']), false);
  assert.equal(isSensitiveFileParts([]), false);
  assert.equal(isSensitiveFileParts(['', '.', '..']), false);
  for (const value of [null, undefined, 7, ['.env'], Symbol('x')]) assert.equal(isSensitiveFilePath(value), false);
  assert.equal(isSensitiveFileParts('.env'), false);
  const failClosed = loadSensitivePathMatcher(null);
  assert.equal(isSensitiveFileParts(['notes.txt'], failClosed), true);
});

test('a failed read of the shipped list warns once and is retried', () => {
  let now = 1000;
  let payload = null;
  const warnings = [];
  const list = createReloadingList(() => { if (!payload) throw new Error('locked'); return payload; },
    { now: () => now, warn: (message) => warnings.push(message) });
  assert.equal(list(), null);
  payload = LIST;
  now += RELOAD_MS - 1;
  assert.equal(list(), null, 'not re-read before the retry time');
  now += 2;
  assert.ok(list(), 'read again after the retry time');
  payload = null;
  now += RELOAD_MS * 10;
  assert.ok(list(), 'a loaded list is kept');
  assert.equal(warnings.length, 1);
});
