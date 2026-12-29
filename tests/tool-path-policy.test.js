'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const { ToolPathPolicy } = require('../services/tools/tool-path-policy');
const {
  cleanupTrackedResources,
  createTrackedTempDir,
} = require('./helpers/resource-cleanup');
const { linkDirectory } = require('./helpers/platform-skips');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

function createPolicy() {
  return new ToolPathPolicy({ fs: fsp, path, logger() {} });
}

test('ToolPathPolicy allows new paths that remain under the workspace root', async () => {
  const root = createTrackedTempDir('jenny-tool-path-root-');
  const policy = createPolicy();
  const requested = path.join(root, 'nested', 'new-file.txt');

  const resolved = await policy.assertInsideRoot(requested, { workingDirectory: root });

  assert.equal(path.resolve(resolved), path.resolve(requested));
});

test('ToolPathPolicy allows descendants when the workspace is a drive root', async () => {
  const winPath = path.win32;
  const policy = new ToolPathPolicy({
    fs: { realpath: async (value) => winPath.resolve(value) },
    path: winPath,
    logger() {},
  });

  const resolved = await policy.assertInsideRoot('C:/temp/file.txt', {
    workingDirectory: 'C:/',
  });

  assert.equal(resolved, 'C:\\temp\\file.txt');
});

test('ToolPathPolicy rejects new paths below symlinked parents outside the workspace root', async () => {
  const root = createTrackedTempDir('jenny-tool-path-root-');
  const outside = createTrackedTempDir('jenny-tool-path-outside-');
  const linkPath = path.join(root, 'escape-link');
  const policy = createPolicy();

  linkDirectory(outside, linkPath);

  const requested = path.join(linkPath, 'new-file.txt');
  await assert.rejects(
    () => policy.assertInsideRoot(requested, { workingDirectory: root }),
    /outside the working directory/
  );
  assert.equal(fs.existsSync(requested), false);
});

test('JB-603: a path to another PC is told from its text and never looked up', { skip: process.platform !== 'win32' && 'Windows network paths' }, async (t) => {
  const { isOutsideNetworkPath } = require('../services/tools/tool-path-policy');
  const { isSensitiveWriteInput } = require('../services/tools/sensitive-write-input');
  const root = createTrackedTempDir('jenny-tool-path-root-');
  const lookups = [];
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (target, ...rest) => { lookups.push(String(target)); return real(target, ...rest); });
  const policy = new ToolPathPolicy({ path, fs: { realpath: async (target) => { lookups.push(String(target)); return fsp.realpath(target); } } });
  for (const given of ['\\\\host.invalid\\share\\x', '//host.invalid/share/x', '/\\host.invalid\\share\\x', '\\\\?\\UNC\\host.invalid\\share\\x',
    '\\??\\UNC\\host.invalid\\share\\x']) {
    assert.equal(isSensitiveWriteInput({ path: given }, { rootPath: root }), false, given);
    await assert.rejects(policy.assertInsideRoot(policy.resolvePath(given, { workingDirectory: root }), { workingDirectory: root }), undefined, given);
  }
  // `C:\??\UNC\...` is only an odd name on this PC's own disk.
  assert.deepEqual(lookups.filter((target) => target.includes('host.invalid') && target[1] !== ':'), []);
  assert.equal(isSensitiveWriteInput({ path: '\\\\host.invalid\\share\\.env' }, { rootPath: root }), true, 'its name still counts');
  const share = '\\\\server\\share\\project';
  assert.equal(isOutsideNetworkPath(`${share}\\a.txt`, share), false, 'a project on a share keeps its own paths');
  assert.equal(isOutsideNetworkPath('\\\\server\\share\\other\\a.txt', share), true);
  // A link in a cloned project says where it leads without being followed.
  const { leadsToOtherPc } = require('../services/tools/tool-path-policy');
  const links = { [path.join(root, 'far')]: '\\\\host.invalid\\share', [path.join(root, 'hop')]: 'far\\deep', [path.join(root, 'near')]: '\\\\?\\C:\\Windows' };
  const linkFs = { lstatSync: (at) => ({ isSymbolicLink: () => at in links }), readlinkSync: (at) => links[at] };
  for (const [name, far] of [['far\\x', true], ['hop', true], ['near', false], ['plain', false]]) {
    assert.equal(leadsToOtherPc(path.join(root, name), root, linkFs), far, name);
  }
  // JB-640: Windows follows 63 links, so a longer way to another PC still counts, and one that never ends is not looked up.
  for (let hop = 0; hop < 60; hop += 1) links[path.join(root, `h${hop}`)] = hop < 59 ? `h${hop + 1}` : '\\\\host.invalid\\share';
  links[path.join(root, 'self')] = 'self';
  for (const name of ['h0', 'self']) assert.equal(leadsToOtherPc(path.join(root, name), root, linkFs), true, name);
});
