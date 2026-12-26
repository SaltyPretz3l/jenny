'use strict';
// new-test-file: services/tools/file-access-target.js has no test file of its own, and file-access-rules.test.js is at the line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileAccessRuleStore, inspectExternalTarget, inspectExternalTargetAsync } = require('../services/tools/file-access-rules');
const { fileSymlinkSkip, linkDirectory } = require('./helpers/platform-skips');
const { cleanupTrackedResources, trackDirectory } = require('./helpers/resource-cleanup');

test.afterEach(async () => { await cleanupTrackedResources(); });

function layout() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-fat-')));
  trackDirectory(base);
  const reference = path.join(base, 'Reference');
  fs.mkdirSync(path.join(base, 'project'));
  fs.mkdirSync(reference);
  fs.writeFileSync(path.join(reference, 'guide.md'), 'marker\n');
  return { base, reference };
}

async function assertLinkRefused(target, kind) {
  assert.equal(inspectExternalTarget(target, { kind }).reason, 'link_in_path');
  assert.equal((await inspectExternalTargetAsync(target, { kind })).reason, 'link_in_path');
}

test('a linked folder on the path is refused, not followed (JB-303)', async () => {
  const { base, reference } = layout();
  const target = path.join(base, 'linked', 'guide.md');
  linkDirectory(reference, path.dirname(target));
  await assertLinkRefused(target, 'file');
  await assertLinkRefused(path.dirname(target), 'folder');
  const authority = { project_id: 'project_alpha', root_id: 'root_1', root_path: path.join(base, 'project') };
  assert.throws(() => new FileAccessRuleStore(path.join(base, 'rules.json')).save({ authority, targetPath: target, expectedRevision: 0 }),
    { code: 'invalid_target', message: /symlinks, and junctions/ });
});

test('a linked file is refused, not followed (JB-303)', { skip: fileSymlinkSkip() }, async () => {
  const { base, reference } = layout();
  fs.symlinkSync(path.join(reference, 'guide.md'), path.join(base, 'guide-link.md'), 'file');
  await assertLinkRefused(path.join(base, 'guide-link.md'), 'file');
});
