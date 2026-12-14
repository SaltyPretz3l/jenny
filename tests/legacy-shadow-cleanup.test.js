'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { removeLegacyShadowStore } = require('../services/backend/legacy-shadow-cleanup');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('removes the shadow file, directory and migration side files and keeps everything else', async (t) => {
  const userData = tempDir(t, 'jenny-shadow-');
  fs.writeFileSync(path.join(userData, 'session-shadow.json'), '{"sessions":{}}');
  fs.mkdirSync(path.join(userData, 'session-shadow'));
  fs.writeFileSync(path.join(userData, 'session-shadow', '_index.json'), '{}');
  fs.writeFileSync(path.join(userData, 'session-shadow', 'sess_1.json'), '{"messages":["private"]}');
  fs.writeFileSync(path.join(userData, 'session-shadow.json.migrated-1733800000000'), '{}');
  fs.writeFileSync(path.join(userData, 'session-shadow.json.corrupt-1733800000000'), 'x');
  for (const keep of ['sessions.json', 'session-shadow.json.notes', 'session-shadow-other.json']) {
    fs.writeFileSync(path.join(userData, keep), '{}');
  }
  fs.mkdirSync(path.join(userData, 'sessions'));
  const logs = [];

  const result = await removeLegacyShadowStore(userData, { logger: (...entry) => logs.push(entry) });

  assert.deepEqual(result, { removed: 4, failed: 0 });
  assert.deepEqual(fs.readdirSync(userData).sort(),
    ['session-shadow-other.json', 'session-shadow.json.notes', 'sessions', 'sessions.json']);
  assert.deepEqual(logs, [['INFO', 'session.legacy_shadow_removed', { removed: 4, failed: 0 }]]);
});

test('a second start finds nothing and logs nothing', async (t) => {
  const userData = tempDir(t, 'jenny-shadow-');
  fs.writeFileSync(path.join(userData, 'sessions.json'), '{}');
  const logs = [];
  assert.deepEqual(await removeLegacyShadowStore(userData, { logger: (...entry) => logs.push(entry) }),
    { removed: 0, failed: 0 });
  assert.deepEqual(logs, []);
});

test('a missing or empty profile path is a no-op', async (t) => {
  assert.deepEqual(await removeLegacyShadowStore(''), { removed: 0, failed: 0 });
  assert.deepEqual(await removeLegacyShadowStore(path.join(tempDir(t, 'jenny-shadow-'), 'absent')),
    { removed: 0, failed: 0 });
});

test('a session-shadow link is unlinked and its target is never entered', async (t) => {
  const userData = tempDir(t, 'jenny-shadow-');
  const outside = tempDir(t, 'jenny-outside-');
  const sentinel = path.join(outside, 'keep.json');
  fs.writeFileSync(sentinel, '{}');
  try {
    fs.symlinkSync(outside, path.join(userData, 'session-shadow'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${error.code}`);
    return;
  }

  const result = await removeLegacyShadowStore(userData);

  assert.deepEqual(result, { removed: 1, failed: 0 });
  assert.equal(fs.existsSync(path.join(userData, 'session-shadow')), false);
  assert.equal(fs.existsSync(sentinel), true, 'the link target must survive');
});

test('a real directory under a side-file name is left alone', async (t) => {
  const userData = tempDir(t, 'jenny-shadow-');
  fs.mkdirSync(path.join(userData, 'session-shadow.json'));
  fs.writeFileSync(path.join(userData, 'session-shadow.json', 'inner'), 'x');
  assert.deepEqual(await removeLegacyShadowStore(userData), { removed: 0, failed: 0 });
  assert.equal(fs.existsSync(path.join(userData, 'session-shadow.json', 'inner')), true);
});

test('a failed removal is counted and logged as a warning, never thrown', async (t) => {
  const userData = tempDir(t, 'jenny-shadow-');
  fs.writeFileSync(path.join(userData, 'session-shadow.json'), '{}');
  const fsImpl = { ...fs, promises: { ...fs.promises, unlink: async () => { throw Object.assign(new Error('denied'), { code: 'EINVAL' }); } } };
  const logs = [];
  const result = await removeLegacyShadowStore(userData, { fsImpl, logger: (...entry) => logs.push(entry) });
  assert.deepEqual(result, { removed: 0, failed: 1 });
  assert.deepEqual(logs, [['WARN', 'session.legacy_shadow_removed', { removed: 0, failed: 1 }]]);
});
