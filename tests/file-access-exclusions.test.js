'use strict';
// new-test-file: file-access-rules.test.js is at its line cap; this covers items left out of a folder (row 252).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileAccessRuleStore } = require('../services/tools/file-access-rules');
const { attachExternalRead } = require('../services/backend/external-read-grant');
const { fileAccessHandlers } = require('../services/main/ipc-registration/file-access-ipc');

const PROJECT = 'project_alpha';

function layout() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-fax-')));
  const reference = path.join(base, 'Reference');
  const payslips = path.join(reference, 'payslips');
  fs.mkdirSync(path.join(base, 'project'));
  fs.mkdirSync(payslips, { recursive: true });
  fs.writeFileSync(path.join(reference, 'guide.md'), 'guide\n');
  fs.writeFileSync(path.join(payslips, 'may.md'), 'pay\n');
  const authority = { project_id: PROJECT, root_id: 'root_1', root_path: path.join(base, 'project') };
  const storePath = path.join(base, 'file-access-rules.json');
  return { base, reference, payslips, authority, storePath, store: new FileAccessRuleStore(storePath) };
}
const covers = (store, authority, requestedPath) => store.findCovering({ projectAuthority: authority, requestedPath });

test('an excluded item is refused under every rule, and the grant names it for the sidecar', async () => {
  const { reference, payslips, authority, store, storePath } = layout();
  const may = path.join(payslips, 'may.md');
  const fileRule = store.save({ authority, targetPath: may, kind: 'file', expectedRevision: 0 });
  const folder = store.save({ authority, targetPath: reference, kind: 'folder', expectedRevision: 1 });
  assert.equal(covers(store, authority, may).rule.id, fileRule.id);
  const saved = store.saveExclusion({ projectId: PROJECT, ruleId: folder.id, targetPath: payslips, kind: 'folder', expectedRevision: 2 });
  assert.match(saved.exclusions[0].id, /^fax_[0-9a-f]{32}$/u);

  for (const target of [payslips, may, may.toUpperCase(), path.join(payslips, 'never.md')]) {
    assert.deepEqual(covers(store, authority, target), { rule: null, reason: 'left_out' });
    assert.deepEqual(await store.findCoveringAsync({ projectAuthority: authority, requestedPath: target }), { rule: null, reason: 'left_out' });
  }
  const logs = [];
  const deps = { rules: store, captureProject: () => authority, sessionAuthority: () => authority, log: (...entry) => logs.push(entry) };
  const granted = { status: 'granted', operation_id: 'call_1' };
  const check = (target) => attachExternalRead(granted, { phase: 'check', tool_name: 'list_dir', arguments: { path: target } }, deps);
  assert.deepEqual(check(reference).external_read, { version: 2, kind: 'folder', path: reference, excluded: [payslips] });
  assert.equal(check(payslips), granted);
  assert.equal(JSON.stringify(logs).includes('payslips'), false);

  // The document survives a restart; what was left out cannot be allowed again on its own.
  const reopened = new FileAccessRuleStore(storePath);
  assert.equal(covers(reopened, authority, may).rule, null);
  assert.throws(() => reopened.save({ authority, targetPath: may, kind: 'file', expectedRevision: 3 }), { code: 'left_out' });
  assert.deepEqual(reopened.list(PROJECT).find((rule) => rule.kind === 'folder').exclusions,
    [{ ...saved.exclusions[0], name: 'payslips', status: 'ok' }]);
  fs.renameSync(payslips, path.join(reference, 'moved'));
  assert.equal(reopened.list(PROJECT).find((rule) => rule.kind === 'folder').exclusions[0].status, 'missing');
});

test('an exclusion must be a plain item inside its own folder rule', () => {
  const { base, reference, payslips, authority, store } = layout();
  const folder = store.save({ authority, targetPath: reference, kind: 'folder', expectedRevision: 0 });
  const leaveOut = (targetPath, kind, extra = {}) => () => store.saveExclusion({ projectId: PROJECT, ruleId: folder.id, targetPath, kind, expectedRevision: 1, ...extra });
  assert.throws(leaveOut(reference, 'folder'), { code: 'not_in_folder' });
  assert.throws(leaveOut(path.join(base, 'project'), 'folder'), { code: 'not_in_folder' });
  assert.throws(leaveOut(payslips, 'file'), { code: 'invalid_target' });
  assert.throws(leaveOut(path.join(reference, 'nope'), 'folder'), { code: 'invalid_target' });
  assert.throws(leaveOut(payslips, 'folder', { projectId: 'project_beta' }), { code: 'not_found' });
  assert.throws(leaveOut(payslips, 'folder', { expectedRevision: 0 }), { code: 'stale_revision' });
  leaveOut(payslips, 'folder')();
  assert.throws(leaveOut(path.join(payslips, 'may.md'), 'file', { expectedRevision: 2 }), { code: 'already_left_out' });
  const link = path.join(reference, 'link');
  fs.symlinkSync(payslips, link, 'junction');
  assert.throws(leaveOut(link, 'folder', { expectedRevision: 2 }), { code: 'invalid_target' });
});

test('v1 rules load with nothing left out; a malformed or newer file grants nothing', () => {
  const { reference, authority, store, storePath } = layout();
  store.save({ authority, targetPath: reference, kind: 'folder', expectedRevision: 0 });
  const document = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const load = (next) => { fs.writeFileSync(storePath, JSON.stringify(next)); return new FileAccessRuleStore(storePath); };
  const [{ exclusions: _none, ...v1Rule }] = document.rules;
  const upgraded = load({ ...document, schema_version: 1, rules: [v1Rule] });
  assert.equal(upgraded.readOnlyReason, null);
  assert.equal(covers(upgraded, authority, reference).rule.id, v1Rule.id);
  assert.deepEqual(upgraded.list(PROJECT)[0].exclusions, []);
  for (const broken of [
    { ...document, schema_version: 3 },
    { ...document, schema_version: 1 }, // a v1 file never carries exclusions
    { ...document, rules: [v1Rule] },
    { ...document, rules: [{ ...v1Rule, exclusions: [{ id: 'x', kind: 'folder', path: reference }] }] },
  ]) {
    const closed = load(broken);
    assert.ok(closed.readOnlyReason);
    assert.equal(covers(closed, authority, reference).rule, null);
  }
});

test('an exclusion saved while a disk probe is in flight still refuses the read', async () => {
  const { reference, payslips, authority, storePath, store } = layout();
  const folder = store.save({ authority, targetPath: reference, kind: 'folder', expectedRevision: 0 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = new FileAccessRuleStore(storePath, { fsPromises: { ...fs.promises,
    realpath: async (...args) => { await gate; return fs.promises.realpath(...args); } } });
  const pending = slow.findCoveringAsync({ projectAuthority: authority, requestedPath: path.join(payslips, 'may.md') });
  slow.saveExclusion({ projectId: PROJECT, ruleId: folder.id, targetPath: payslips, kind: 'folder', expectedRevision: 1 });
  release();
  assert.deepEqual(await pending, { rule: null, reason: 'left_out' });
});

test('Settings leaves out only what the picker offered for that folder, and Undo brings everything back', async () => {
  const { reference, payslips, authority, store } = layout();
  const picks = [];
  const asked = [];
  const handlers = fileAccessHandlers({ toolPermissionStore: { fileAccessRules: store },
    backendService: { projectAuthority: { captureProject: () => authority } },
    pickFile: async (options) => { asked.push(options); return { canceled: false, filePaths: [picks.shift()] }; } });
  const call = (name, request) => handlers[`tools.${name}`]({}, { projectId: PROJECT, ...request });
  picks.push(reference, payslips, payslips);
  await call('pickFileAccessTarget', { kind: 'folder' });
  const { rule } = call('saveFileAccessRule', { kind: 'folder', path: reference, expectedRevision: 0 });
  const exclusion = { ruleId: rule.id, kind: 'folder', path: payslips };
  assert.equal(call('saveFileAccessExclusion', { ...exclusion, expectedRevision: 1 }).error.code, 'not_offered');
  await call('pickFileAccessTarget', { kind: 'folder' }); // picked to be allowed, so it cannot be left out
  assert.equal(call('saveFileAccessExclusion', { ...exclusion, expectedRevision: 1 }).error.code, 'not_offered');
  await call('pickFileAccessTarget', { kind: 'folder', ruleId: rule.id });
  assert.equal(asked.at(-1).defaultPath, reference);
  const saved = call('saveFileAccessExclusion', { ...exclusion, expectedRevision: 1 });
  assert.equal(saved.rule.exclusions.length, 1);

  const taken = call('removeFileAccessExclusion', { ruleId: rule.id, id: saved.rule.exclusions[0].id, expectedRevision: 2 });
  assert.equal(taken.exclusion.path, payslips);
  assert.equal(covers(store, authority, payslips).kind, 'folder');
  assert.equal(call('saveFileAccessExclusion', { ...exclusion, expectedRevision: 3 }).ok, true);

  assert.equal(call('removeFileAccessRule', { id: rule.id, expectedRevision: 4 }).ok, true);
  const undone = call('saveFileAccessRule', { kind: 'folder', path: reference, expectedRevision: 5 });
  assert.deepEqual(undone.rule.exclusions.map((entry) => entry.path), [payslips]);
  assert.equal(store.revision, 6);
});
