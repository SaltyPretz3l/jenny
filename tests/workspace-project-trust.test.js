'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  MAX_PROJECTS, createProjectTrustStore, normalizeEnvironment, normalizeRelativePath,
} = require('../services/workspace-project-trust');

function memoryStore(initial) {
  const box = { value: initial, writes: 0 };
  return {
    box,
    readWithStatus: (fallback) => ({ value: box.value === undefined ? fallback : JSON.parse(JSON.stringify(box.value)) }),
    write: (value) => { box.value = JSON.parse(JSON.stringify(value)); box.writes += 1; },
  };
}

function project(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-trust-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const SCRIPT = { kind: 'script', path: 'tools/setup.ps1', shell: 'powershell', args: ['x64'] };

test('the environment setting defaults to none and is validated before it is stored', (t) => {
  const root = project(t);
  const trust = createProjectTrustStore({ store: memoryStore() });
  assert.deepEqual(trust.getEnvironment(root), { kind: 'none' });
  assert.deepEqual(trust.setEnvironment(root, { kind: 'dotenv', path: '.\\config\\.env' }),
    { ok: true, environment: { kind: 'dotenv', path: 'config/.env' } });
  assert.deepEqual(trust.getEnvironment(root), { kind: 'dotenv', path: 'config/.env' });
  assert.deepEqual(trust.setEnvironment(root, { kind: 'script', path: 'env.sh' }).environment,
    { kind: 'script', path: 'env.sh', shell: 'auto', args: [] });

  for (const [setting, code] of [
    [{ kind: 'exe', path: 'a' }, 'bad_kind'],
    [{ kind: 'dotenv', path: '../.env' }, 'bad_path'],
    [{ kind: 'dotenv', path: 'C:\\secrets\\.env' }, 'bad_path'],
    [{ kind: 'dotenv', path: '/etc/environment' }, 'bad_path'],
    [{ kind: 'dotenv', path: 'C:.env' }, 'bad_path'],
    [{ kind: 'dotenv', path: 'a\0b' }, 'bad_path'],
    [{ kind: 'script', path: 'a.sh', shell: 'fish' }, 'bad_shell'],
    [{ kind: 'script', path: 'a.sh', args: ['ok', 'two\nlines'] }, 'bad_args'],
    [{ kind: 'script', path: 'a.sh', args: new Array(17).fill('a') }, 'bad_args'],
    ['dotenv', 'bad_setting'],
  ]) {
    assert.equal(trust.setEnvironment(root, setting).code, code, JSON.stringify(setting));
  }
  // A refused setting leaves the stored one alone.
  assert.equal(trust.getEnvironment(root).path, 'env.sh');
  assert.equal(trust.setEnvironment(path.join(root, 'missing'), { kind: 'none' }).code, 'no_root');
  assert.equal(normalizeRelativePath('a/./b//c'), 'a/b/c');
  assert.deepEqual(normalizeEnvironment(null), { ok: true, value: { kind: 'none' } });
});

test('a setup script is trusted only after the owner confirms the hash they were shown', async (t) => {
  const root = project(t, { 'tools/setup.ps1': '$env:A = 1\n' });
  const trust = createProjectTrustStore({ store: memoryStore(), now: () => 1700 });
  assert.deepEqual(await trust.check(root, 'setup_script'), { trusted: false, reason: 'no_subject' });
  trust.setEnvironment(root, SCRIPT);

  const first = await trust.check(root, 'setup_script');
  assert.equal(first.trusted, false);
  assert.equal(first.reason, 'never_confirmed');
  assert.equal(first.sha256, sha('$env:A = 1\n'));
  assert.deepEqual(first.subject, { path: 'tools/setup.ps1', shell: 'powershell', args: ['x64'] });

  assert.deepEqual(await trust.confirm(root, 'setup_script', {}), { ok: false, code: 'bad_hash' });
  assert.deepEqual(await trust.confirm(root, 'setup_script', { sha256: sha('something else') }),
    { ok: false, code: 'hash_mismatch' });
  assert.equal((await trust.check(root, 'setup_script')).trusted, false);

  assert.deepEqual(await trust.confirm(root, 'setup_script', { sha256: first.sha256 }), { ok: true });
  assert.equal((await trust.check(root, 'setup_script')).reason, 'trusted');
  assert.deepEqual(trust.describe(root).trust, { setup_script: { at: 1700, path: 'tools/setup.ps1' } });
});

test('a changed script revokes the grant until it is confirmed again, even if the old bytes return', async (t) => {
  const root = project(t, { 'tools/setup.ps1': 'one' });
  const trust = createProjectTrustStore({ store: memoryStore() });
  trust.setEnvironment(root, SCRIPT);
  await trust.confirm(root, 'setup_script', { sha256: sha('one') });

  fs.writeFileSync(path.join(root, 'tools/setup.ps1'), 'two');
  const changed = await trust.check(root, 'setup_script');
  assert.deepEqual([changed.trusted, changed.reason, changed.sha256], [false, 'hash_changed', sha('two')]);

  fs.writeFileSync(path.join(root, 'tools/setup.ps1'), 'one');
  assert.equal((await trust.check(root, 'setup_script')).reason, 'never_confirmed');
  await trust.confirm(root, 'setup_script', { sha256: sha('one') });
  assert.equal((await trust.check(root, 'setup_script')).trusted, true);
});

test('changing the shell, the arguments or the file revokes the setup-script grant', async (t) => {
  const root = project(t, { 'tools/setup.ps1': 'one', 'other.ps1': 'one' });
  for (const change of [{ shell: 'pwsh' }, { args: ['x86'] }, { path: 'other.ps1' }]) {
    const trust = createProjectTrustStore({ store: memoryStore() });
    trust.setEnvironment(root, SCRIPT);
    await trust.confirm(root, 'setup_script', { sha256: sha('one') });
    trust.setEnvironment(root, { ...SCRIPT, ...change });
    assert.equal((await trust.check(root, 'setup_script')).reason, 'setting_changed', JSON.stringify(change));
    assert.deepEqual(trust.describe(root).trust, {});
  }
});

test('a script that is missing, too large or reached through a link out of the project is not trusted', async (t) => {
  const root = project(t, { 'big.sh': Buffer.alloc(256 * 1024 + 1) });
  const outside = project(t, { 'setup.sh': 'echo out' });
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  const trust = createProjectTrustStore({ store: memoryStore() });

  for (const [relative, reason] of [
    ['missing.sh', 'not_found'], ['big.sh', 'too_large'], ['linked/setup.sh', 'outside_root'], ['linked', 'outside_root'],
  ]) {
    trust.setEnvironment(root, { kind: 'script', path: relative });
    assert.equal((await trust.check(root, 'setup_script')).reason, reason, relative);
    assert.equal((await trust.confirm(root, 'setup_script', { sha256: sha('echo out') })).code, reason, relative);
  }
  fs.mkdirSync(path.join(root, 'folder'));
  trust.setEnvironment(root, { kind: 'script', path: 'folder' });
  assert.equal((await trust.check(root, 'setup_script')).reason, 'not_a_file');
});

test('project tooling asks once; a dev container is trusted by the hash of its file', async (t) => {
  const root = project(t, { '.devcontainer/devcontainer.json': '{"image":"a"}' });
  const trust = createProjectTrustStore({ store: memoryStore() });

  assert.deepEqual(await trust.check(root, 'project_tooling'), { trusted: false, reason: 'never_confirmed' });
  assert.deepEqual(await trust.confirm(root, 'project_tooling'), { ok: true });
  assert.deepEqual(await trust.check(root, 'project_tooling'), { trusted: true, reason: 'trusted' });

  const first = await trust.check(root, 'dev_container');
  assert.deepEqual([first.reason, first.subject], ['never_confirmed', { path: '.devcontainer/devcontainer.json' }]);
  await trust.confirm(root, 'dev_container', { sha256: first.sha256 });
  assert.equal((await trust.check(root, 'dev_container')).trusted, true);
  fs.writeFileSync(path.join(root, '.devcontainer/devcontainer.json'), '{"image":"b","initializeCommand":"x"}');
  assert.equal((await trust.check(root, 'dev_container')).reason, 'hash_changed');
  // The other class is untouched by that.
  assert.equal((await trust.check(root, 'project_tooling')).trusted, true);

  assert.equal((await trust.check(root, 'dev_container', { path: '../x.json' })).reason, 'no_subject');
  await assert.rejects(() => trust.check(root, 'everything'), TypeError);
  await assert.rejects(() => trust.confirm(root, 'vscode_files'), TypeError);
});

test('revoke drops one class, forgetTrust drops all and keeps the setting', async (t) => {
  const root = project(t, { 'tools/setup.ps1': 'one' });
  const trust = createProjectTrustStore({ store: memoryStore() });
  trust.setEnvironment(root, SCRIPT);
  await trust.confirm(root, 'setup_script', { sha256: sha('one') });
  await trust.confirm(root, 'project_tooling');

  trust.revoke(root, 'project_tooling');
  assert.deepEqual(Object.keys(trust.describe(root).trust), ['setup_script']);
  trust.forgetTrust(root);
  assert.deepEqual(trust.describe(root), { environment: SCRIPT, trust: {} });
  assert.equal((await trust.check(root, 'setup_script')).reason, 'never_confirmed');
});

test('grants persist across instances, under one key however the root is spelled', async (t) => {
  const root = project(t, { 'tools/setup.ps1': 'one' });
  const store = memoryStore();
  const first = createProjectTrustStore({ store });
  first.setEnvironment(root, SCRIPT);
  await first.confirm(root, 'setup_script', { sha256: sha('one') });

  const second = createProjectTrustStore({ store });
  assert.equal((await second.check(`${root}${path.sep}`, 'setup_script')).trusted, true);
  assert.equal((await second.check(path.join(root, 'tools', '..'), 'setup_script')).trusted, true);
  assert.equal(Object.keys(store.box.value.projects).length, 1);
  // Nothing is written into the project folder.
  assert.deepEqual(fs.readdirSync(root), ['tools']);
});

test('another folder at the same path starts with no setting and no trust', async (t) => {
  const parent = project(t);
  const root = path.join(parent, 'repo');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'setup.sh'), 'one');
  const store = memoryStore();
  const trust = createProjectTrustStore({ store });
  trust.setEnvironment(root, { kind: 'script', path: 'setup.sh' });
  await trust.confirm(root, 'setup_script', { sha256: sha('one') });
  await trust.confirm(root, 'project_tooling');

  fs.renameSync(root, path.join(parent, 'repo-old'));
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'setup.sh'), 'one');
  const reopened = createProjectTrustStore({ store });
  assert.deepEqual(reopened.describe(root), { environment: { kind: 'none' }, trust: {} });
  assert.equal((await reopened.check(root, 'project_tooling')).trusted, false);
  assert.equal((await reopened.check(root, 'setup_script')).reason, 'no_subject');
});

test('a corrupt store reads as empty, a failed write is logged, and the store is bounded', async (t) => {
  const root = project(t);
  const logs = [];
  const broken = {
    readWithStatus: () => ({ value: { version: 99, projects: [] } }),
    write: () => { throw new Error('disk full'); },
  };
  const trust = createProjectTrustStore({ store: broken, logger: (...entry) => logs.push(entry) });
  assert.deepEqual(trust.getEnvironment(root), { kind: 'none' });
  assert.equal(trust.setEnvironment(root, { kind: 'dotenv', path: '.env' }).ok, true);
  assert.equal(logs.some(([level, event]) => level === 'WARN' && event === 'workspace_project_trust.write_failed'), true);

  const projects = {};
  for (let index = 0; index < MAX_PROJECTS; index += 1) {
    projects[`/old/${index}`] = { root: `/old/${index}`, identity: {}, environment: { kind: 'none' }, trust: {}, updated_at: index + 1 };
  }
  const store = memoryStore({ version: 1, projects });
  const bounded = createProjectTrustStore({ store, now: () => 10_000 });
  await bounded.confirm(root, 'project_tooling');
  const kept = Object.keys(store.box.value.projects);
  assert.equal(kept.length, MAX_PROJECTS);
  assert.equal(kept.includes('/old/0'), false);
  assert.equal(kept.includes('/old/1'), true);
});

test('log lines carry the class and the reason, never a path or a hash', async (t) => {
  const root = project(t, { 'tools/setup.ps1': 'one' });
  const logs = [];
  const trust = createProjectTrustStore({ store: memoryStore(), logger: (...entry) => logs.push(entry) });
  trust.setEnvironment(root, SCRIPT);
  await trust.confirm(root, 'setup_script', { sha256: sha('one') });
  fs.writeFileSync(path.join(root, 'tools/setup.ps1'), 'two');
  await trust.check(root, 'setup_script');
  const text = JSON.stringify(logs);
  assert.equal(text.includes('setup.ps1') || text.includes(sha('one')) || text.includes(root), false);
  assert.deepEqual(logs.map(([, event]) => event), [
    'workspace_project_trust.environment_set', 'workspace_project_trust.confirmed', 'workspace_project_trust.revoked',
  ]);
});
