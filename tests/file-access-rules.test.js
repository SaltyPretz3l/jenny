'use strict';
// new-test-file: row 252 file access rules are a new surface (store, per-call grant, Settings IPC).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  FileAccessRuleStore, expandHome, inspectExternalTarget, inspectExternalTargetAsync, isSameOrWithin,
} = require('../services/tools/file-access-rules');
const inspectExternalFile = (target, options = {}) => inspectExternalTarget(target, { ...options, kind: 'file' });
const PATH_CASES = require('./fixtures/file-access-path-cases.json').cases;
const { attachExternalRead, withExternalReadGrant } = require('../services/backend/external-read-grant');
const { defaultDecisions, fileAccessHandlers } = require('../services/main/ipc-registration/file-access-ipc');

function layout() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-far-')));
  const project = path.join(base, 'project');
  const reference = path.join(base, 'Reference');
  fs.mkdirSync(project);
  fs.mkdirSync(reference);
  fs.writeFileSync(path.join(reference, 'guide.md'), 'marker\n');
  fs.writeFileSync(path.join(reference, 'sibling.md'), 'sibling\n');
  fs.writeFileSync(path.join(project, 'inside.md'), 'inside\n');
  const authority = { project_id: 'project_alpha', root_id: 'root_1', root_path: project };
  return { base, project, reference, authority, storePath: path.join(base, 'file-access-rules.json') };
}

test('inspectExternalFile accepts only an absolute regular file outside the project', () => {
  const { project, reference } = layout();
  const guide = path.join(reference, 'guide.md');
  assert.deepEqual(inspectExternalFile(guide, { rootPaths: [project] }), { ok: true, path: guide });
  assert.equal(inspectExternalFile('guide.md').reason, 'not_absolute');
  assert.equal(inspectExternalFile(path.join(project, 'inside.md'), { rootPaths: [project] }).reason, 'inside_project');
  assert.equal(inspectExternalFile(reference, { rootPaths: [project] }).reason, 'not_regular_file');
  assert.equal(inspectExternalFile(path.join(reference, 'nope.md')).reason, 'not_found');
  assert.equal(inspectExternalFile(path.join(reference, '..', 'Reference', 'guide.md')).ok, true);
  fs.writeFileSync(path.join(project, '..notes.txt'), 'x');
  assert.equal(inspectExternalFile(path.join(project, '..notes.txt'), { rootPaths: [project] }).reason, 'inside_project');
  if (process.platform === 'win32') {
    assert.equal(inspectExternalFile('\\\\server\\share\\a.md').reason, 'network_or_device_path');
    assert.equal(inspectExternalFile('\\\\?\\C:\\a.md').reason, 'network_or_device_path');
    // A sibling folder whose name starts like the project is not inside it.
    assert.equal(inspectExternalFile(path.join(reference, 'guide.md'), { rootPaths: [path.join(reference, 'gui')] }).ok, true);
  }
});

test('a junction on the path is refused, not followed', { skip: process.platform !== 'win32' }, () => {
  const { base, reference } = layout();
  const junction = path.join(base, 'junction');
  fs.symlinkSync(reference, junction, 'junction');
  assert.equal(inspectExternalFile(path.join(junction, 'guide.md')).reason, 'link_in_path');
});

test('store saves, lists, finds and removes a rule, survives a restart and rejects stale revisions', () => {
  const { reference, authority, storePath, project } = layout();
  const guide = path.join(reference, 'guide.md');
  const store = new FileAccessRuleStore(storePath);
  assert.equal(store.revision, 0);
  const rule = store.save({ authority, targetPath: guide, expectedRevision: 0 });
  assert.match(rule.id, /^far_[0-9a-f]{32}$/u);
  assert.equal(store.revision, 1);
  assert.throws(() => store.save({ authority, targetPath: guide, expectedRevision: 1 }), { code: 'already_allowed' });
  assert.throws(() => store.save({ authority, targetPath: path.join(reference, 'sibling.md'), expectedRevision: 0 }),
    { code: 'stale_revision' });
  assert.throws(() => store.save({ authority, targetPath: path.join(project, 'inside.md'), expectedRevision: 1 }),
    { code: 'inside_project' });

  const reopened = new FileAccessRuleStore(storePath);
  assert.deepEqual(reopened.list('project_alpha', { rootPaths: [project] }),
    [{ id: rule.id, kind: 'file', path: guide, name: 'guide.md', status: 'ok' }]);
  assert.deepEqual(reopened.list('other_project'), []);
  const found = reopened.findCovering({ projectAuthority: authority, requestedPath: guide });
  assert.equal(found.rule.id, rule.id);
  assert.equal(found.path, guide);
  assert.equal(reopened.findCovering({ projectAuthority: authority, requestedPath: path.join(reference, 'sibling.md') }).reason, 'no_rule');
  // The project's folder was rebound: the rule no longer applies.
  assert.equal(reopened.findCovering({ projectAuthority: { ...authority, root_id: 'root_2' }, requestedPath: guide }).rule, null);
  // Another project never inherits it.
  assert.equal(reopened.findCovering({ projectAuthority: { ...authority, project_id: 'project_beta' }, requestedPath: guide }).rule, null);

  assert.equal(reopened.list('project_alpha', { rootId: 'root_2' })[0].status, 'folder_changed');
  fs.rmSync(guide);
  assert.equal(reopened.list('project_alpha')[0].status, 'needs_review');
  assert.equal(reopened.findCovering({ projectAuthority: authority, requestedPath: guide }).reason, 'not_found');
  reopened.remove({ id: rule.id, expectedRevision: 1 });
  assert.deepEqual(reopened.list('project_alpha'), []);
});

test('a corrupt or newer rules file leaves the store read-only and grants nothing', () => {
  const { reference, authority, storePath } = layout();
  fs.writeFileSync(storePath, JSON.stringify({ schema_version: 9, revision: 0, rules: [] }));
  const future = new FileAccessRuleStore(storePath);
  assert.equal(future.readOnlyReason, 'future_schema');
  assert.equal(future.findCovering({ projectAuthority: authority, requestedPath: path.join(reference, 'guide.md') }).rule, null);
  assert.throws(() => future.save({ authority, targetPath: path.join(reference, 'guide.md'), expectedRevision: 0 }), { code: 'read_only' });
  fs.writeFileSync(storePath, '{not json');
  assert.equal(new FileAccessRuleStore(storePath).readOnlyReason, 'unreadable_or_corrupt');
});

function grantDeps(store, authority, sessionRoot = authority.root_path) {
  const logs = [];
  return {
    logs,
    deps: {
      rules: store,
      captureProject: () => authority,
      sessionAuthority: () => ({ ...authority, root_path: sessionRoot }),
      log: (level, event, details) => logs.push({ level, event, details }),
    },
  };
}

test('a granted read_file check of a covered outside file carries the grant; nothing else changes', async () => {
  const { reference, authority, storePath } = layout();
  const guide = path.join(reference, 'guide.md');
  const store = new FileAccessRuleStore(storePath);
  const rule = store.save({ authority, targetPath: guide, expectedRevision: 0 });
  const granted = { schema_version: 1, status: 'granted', operation_id: 'call_1' };
  const check = (args, extra = {}) => ({ phase: 'check', tool_name: 'read_file', arguments: args, ...extra });
  const { deps, logs } = grantDeps(store, authority);

  assert.deepEqual(attachExternalRead(granted, check({ path: guide }), deps).external_read, { version: 1, kind: 'file', path: guide });
  assert.deepEqual(logs.at(-1).details, { outcome: 'granted', rule_id: rule.id, kind: 'file' });
  assert.equal(JSON.stringify(logs).includes(guide), false);
  // Not covered, not read_file, not a check, rejected, relative: unchanged.
  assert.equal(attachExternalRead(granted, check({ path: path.join(reference, 'sibling.md') }), deps), granted);
  assert.equal(attachExternalRead(granted, { phase: 'check', tool_name: 'write_file', arguments: { path: guide } }, deps), granted);
  assert.equal(attachExternalRead(granted, check({ path: guide }, { kind: 'tool' }), deps), granted);
  const rejected = { schema_version: 1, status: 'rejected', operation_id: 'call_1' };
  assert.equal(attachExternalRead(rejected, check({ path: guide }), deps), rejected);
  assert.equal(attachExternalRead(granted, check({ path: 'guide.md' }), deps), granted);
  // No store (hosted or Team host): unchanged.
  assert.equal(attachExternalRead(granted, check({ path: guide }), { ...deps, rules: null }), granted);
  // A failed authority capture grants nothing.
  assert.equal(attachExternalRead(granted, check({ path: guide }), { ...deps, captureProject: () => { throw new Error('stale'); } }), granted);

  // A path no rule names costs no authority capture and no disk probe.
  let probes = 0;
  const counting = { ...deps, captureProject: () => { probes += 1; return authority; }, sessionAuthority: () => { probes += 1; return authority; } };
  assert.equal(attachExternalRead(granted, check({ path: path.join(reference, 'sibling.md') }), counting), granted);
  assert.equal(attachExternalRead(granted, check({ path: path.join(reference, 'missing.md') }), counting), granted);
  assert.equal(probes, 0);
  assert.equal(new FileAccessRuleStore(path.join(reference, 'none.json')).mayCover(guide), false);

  const wrapped = withExternalReadGrant(() => Promise.resolve(granted), () => deps);
  assert.deepEqual((await wrapped(check({ path: guide }))).external_read, { version: 1, kind: 'file', path: guide });
  const other = { kind: 'inference' };
  assert.equal(withExternalReadGrant(() => granted, () => { throw new Error('not built'); })(other), granted);
});

test('Settings IPC lists, picks, saves and removes; refusals resolve instead of throwing', async () => {
  const { reference, authority, storePath, project } = layout();
  const guide = path.join(reference, 'guide.md');
  const toolPermissionStore = { fileAccessRules: new FileAccessRuleStore(storePath) };
  const backendService = { projectAuthority: { captureProject: (id) => (id === 'project_alpha' ? authority
    : (() => { throw Object.assign(new Error('Project was not found.'), { code: 'CMP-PROJECT-0002' }); })()) } };
  const inside = path.join(project, 'inside.md');
  const picks = [{ canceled: true, filePaths: [] }, { canceled: false, filePaths: [guide] }, { canceled: false, filePaths: [inside] }];
  const handlers = fileAccessHandlers({ toolPermissionStore, backendService, pickFile: async () => picks.shift() });

  assert.deepEqual(await handlers['tools.pickFileAccessTarget']({}, { projectId: 'project_alpha', kind: 'file' }), { ok: false, cancelled: true });
  const picked = await handlers['tools.pickFileAccessTarget']({}, { projectId: 'project_alpha', kind: 'file' });
  assert.deepEqual(picked, { ok: true, kind: 'file', path: guide, name: 'guide.md' });
  const saved = handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: picked.path, expectedRevision: 0 });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  const again = handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: guide, expectedRevision: 1 });
  assert.equal(again.error.code, 'not_offered');
  // Save takes only a path main offered (a pick, or a removed rule for Undo).
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: path.join(reference, 'sibling.md'), expectedRevision: 1 }).error.code, 'not_offered');
  await handlers['tools.pickFileAccessTarget']({}, { projectId: 'project_alpha', kind: 'file' });
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: inside, expectedRevision: 1 }).error.code, 'inside_project');
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'nope', path: guide, expectedRevision: 1 }).error.code, 'not_offered');
  const listed = await handlers['tools.listFileAccessRules']({}, { projectId: 'project_alpha' });
  assert.equal(listed.ok, true);
  assert.equal(listed.rules.length, 1);
  assert.equal(handlers['tools.removeFileAccessRule']({}, { id: saved.rule.id, expectedRevision: 0 }).error.code, 'stale_revision');
  const removed = handlers['tools.removeFileAccessRule']({}, { id: saved.rule.id, expectedRevision: 1 });
  assert.equal(removed.ok, true);
  assert.equal(removed.rule.path, guide);
  // Undo is also bound to the original project.
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'project_beta', path: guide, expectedRevision: 2 }).error.code, 'not_offered');
  // Undo: the removed rule's path is offered again.
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: guide, expectedRevision: 2 }).ok, true);
  // No store on this host.
  const none = fileAccessHandlers({ toolPermissionStore: {}, backendService, pickFile: null });
  assert.equal((await none['tools.listFileAccessRules']({}, { projectId: 'project_alpha' })).error.code, 'unavailable');
  assert.equal((await none['tools.pickFileAccessTarget']()).error.code, 'unavailable');
});

test('inspectExternalTarget checks folders: a plain folder outside the project, never a drive root', () => {
  const { project, reference } = layout();
  assert.deepEqual(inspectExternalTarget(reference, { kind: 'folder', rootPaths: [project] }), { ok: true, path: reference });
  assert.equal(inspectExternalTarget(path.join(reference, 'guide.md'), { kind: 'folder' }).reason, 'not_folder');
  assert.equal(inspectExternalTarget(project, { kind: 'folder', rootPaths: [project] }).reason, 'inside_project');
  assert.equal(inspectExternalTarget(path.parse(reference).root, { kind: 'folder' }).reason, 'too_broad');
  assert.equal(expandHome('~/Ref', 'H:\\home'), 'H:\\home/Ref');
  assert.equal(expandHome('~Ref', 'H:\\home'), '~Ref');
});

test('a folder rule covers what is inside it by whole components, and only for read tools', () => {
  const { base, reference, authority, storePath, project } = layout();
  const guide = path.join(reference, 'guide.md');
  const deep = path.join(reference, 'notes', 'deep.md');
  fs.mkdirSync(path.dirname(deep));
  fs.writeFileSync(deep, 'deep\n');
  const lookalike = path.join(base, 'Reference-old');
  fs.mkdirSync(lookalike);
  const store = new FileAccessRuleStore(storePath);
  const rule = store.save({ authority, targetPath: reference, kind: 'folder', expectedRevision: 0 });
  assert.equal(rule.kind, 'folder');
  // Anything already inside an allowed folder is already allowed.
  assert.throws(() => store.save({ authority, targetPath: guide, kind: 'file', expectedRevision: 1 }), { code: 'already_allowed' });
  assert.throws(() => store.save({ authority, targetPath: path.dirname(deep), kind: 'folder', expectedRevision: 1 }),
    { code: 'already_allowed' });
  assert.throws(() => store.save({ authority, targetPath: path.parse(base).root, kind: 'folder', expectedRevision: 1 }),
    { code: 'too_broad' });

  for (const target of [reference, guide, deep]) {
    const found = store.findCovering({ projectAuthority: authority, requestedPath: target });
    assert.deepEqual([found.rule?.id, found.kind, found.path], [rule.id, 'folder', reference]);
    assert.equal(store.mayCover(target, { kinds: ['folder'] }), true);
  }
  assert.equal(store.mayCover(lookalike), false);
  assert.equal(store.findCovering({ projectAuthority: authority, requestedPath: path.join(lookalike, 'x.md') }).reason, 'no_rule');
  // A file-only tool never rides on a folder rule.
  assert.equal(store.findCovering({ projectAuthority: authority, requestedPath: guide, kinds: ['file'] }).rule, null);
  assert.deepEqual(store.list('project_alpha', { rootPaths: [project] }),
    [{ id: rule.id, kind: 'folder', path: reference, name: 'Reference', status: 'ok' }]);

  // Checks of the read tools carry the folder; a write does not.
  const { deps } = grantDeps(store, authority);
  const granted = { schema_version: 1, status: 'granted', operation_id: 'call_1' };
  for (const toolName of ['read_file', 'list_dir', 'glob_files', 'grep_search']) {
    const answer = attachExternalRead(granted, { phase: 'check', tool_name: toolName, arguments: { path: deep } }, deps);
    assert.deepEqual(answer.external_read, { version: 1, kind: 'folder', path: reference });
  }
  assert.equal(attachExternalRead(granted, { phase: 'check', tool_name: 'edit_file', arguments: { path: deep } }, deps), granted);

  // The folder replaced by a file: needs review, and grants nothing.
  fs.rmSync(reference, { recursive: true });
  fs.writeFileSync(reference, 'not a folder');
  assert.equal(store.list('project_alpha')[0].status, 'needs_review');
  assert.equal(store.findCovering({ projectAuthority: authority, requestedPath: guide }).rule, null);
});

test('folder matching agrees with the shared case file (the sidecar test reads the same file)', () => {
  for (const { platform, folder, path: target, inside } of PATH_CASES) {
    assert.equal(isSameOrWithin(target, folder, platform), inside, `${platform}: ${target} in ${folder}`);
  }
});

test('a home path is matched as the home folder', () => {
  const { reference, authority, storePath } = layout();
  const store = new FileAccessRuleStore(storePath);
  store.save({ authority, targetPath: reference, kind: 'folder', expectedRevision: 0 });
  const { deps } = grantDeps(store, authority);
  const granted = { schema_version: 1, status: 'granted', operation_id: 'call_1' };
  const home = os.homedir();
  const relative = path.relative(home, path.join(reference, 'guide.md'));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return; // temp is outside home here
  const answer = attachExternalRead(granted, { phase: 'check', tool_name: 'read_file', arguments: { path: `~/${relative}` } }, deps);
  assert.equal(answer.external_read?.kind, 'folder');
});

test('Settings IPC picks a folder with the folder picker and saves it only as a folder', async () => {
  const { reference, authority, storePath } = layout();
  const toolPermissionStore = { fileAccessRules: new FileAccessRuleStore(storePath) };
  const backendService = { projectAuthority: { captureProject: () => authority } };
  const asked = [];
  const handlers = fileAccessHandlers({ toolPermissionStore, backendService,
    pickFile: async (options) => { asked.push(options.properties[0]); return { canceled: false, filePaths: [reference] }; } });
  const picked = await handlers['tools.pickFileAccessTarget']({}, { projectId: 'project_alpha', kind: 'folder' });
  assert.deepEqual(picked, { ok: true, kind: 'folder', path: reference, name: 'Reference' });
  assert.deepEqual(asked, ['openDirectory']);
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'project_beta', path: reference,
    kind: 'folder', expectedRevision: 0 }).error.code, 'not_offered');
  // Offered as a folder, so it is never saved as a file rule.
  assert.equal(handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: reference, kind: 'file', expectedRevision: 0 }).error.code,
    'not_offered');
  const saved = handlers['tools.saveFileAccessRule']({}, { projectId: 'project_alpha', path: reference, kind: 'folder', expectedRevision: 0 });
  assert.equal(saved.rule.kind, 'folder');
});

test('defaultDecisions gives each saved tool its default without a rule', () => {
  const decisions = defaultDecisions({
    policies: { list_dir: 'deny', write_file: 'deny' },
    rules: [{ match: { tool_id: 'read_file' } }, { match: {} }],
    scoped_grants: [{ tool_name: 'run_command' }, { tool_name: '*' }],
  });
  assert.equal(decisions.list_dir, 'auto');
  assert.equal(decisions.read_file, 'auto');
  assert.equal(decisions.write_file, 'ask');
  assert.equal(decisions.run_command, 'ask');
  assert.equal(Object.hasOwn(decisions, '*'), false);
});

test('protected roots stop saved grants including relocated profile subfolders', () => {
  const { base, reference, authority, storePath } = layout();
  const old = new FileAccessRuleStore(storePath);
  old.save({ authority, kind: 'folder', targetPath: reference, expectedRevision: 0 });
  const userDataPath = path.join(reference, 'profile');
  const store = new FileAccessRuleStore(storePath, { userDataPath });
  assert.equal(store.list(authority.project_id)[0].status, 'needs_review');
  assert.ok(!store.findCovering({ projectAuthority: authority, requestedPath: path.join(reference, 'guide.md') }).rule);
  for (const target of [base, reference, userDataPath, path.join(userDataPath, 'sessions')]) {
    assert.equal(inspectExternalTarget(target, { kind: 'folder', userDataPath }).reason, 'too_broad');
  }
  for (const file of ['profile/sessions/chat.json', '.config/gh/hosts.yml', '.codex/auth.json', 'Cookies']) {
    assert.equal(inspectExternalTarget(path.join(reference, file), { userDataPath }).reason, 'too_broad');
  }
  assert.equal(inspectExternalTarget(reference, { kind: 'folder', homeDir: reference }).reason, 'too_broad');
  assert.ok(inspectExternalTarget(path.join(reference, 'guide.md'), { homeDir: reference }).ok);
});

test('home ancestors and platform settings roots are never reference folders', () => {
  for (const [platform, homeDir, folders] of [
    ['win32', 'C:/Users/Owner', ['C:/Users', 'C:/Users/OWNER/AppData', 'C:/Users/Owner/AppData/Roaming']],
    ['darwin', '/Users/owner', ['/Users', '/Users/owner/Library/Application Support']],
    ['linux', '/home/owner', ['/home', '/home/owner/.config']],
  ]) {
    for (const folder of folders) {
      assert.equal(inspectExternalTarget(folder, { platform, homeDir, kind: 'folder' }).reason, 'too_broad');
    }
  }
});

test('JB-070: credential subfolders, LOCALAPPDATA and other Jenny profiles are refused', () => {
  const winCases = [
    ['folder', 'C:/Users/Owner/AppData/Roaming/GitHub CLI'],
    ['file', 'C:/Users/Owner/AppData/Roaming/GitHub CLI/hosts.yml'],
    ['folder', 'C:/Users/Owner/AppData/Local/Google/Chrome/User Data'],
    ['file', 'C:/Users/Owner/AppData/Local/Google/Chrome/User Data/Local State'],
    ['folder', 'C:/Users/Owner/AppData/Roaming/Mozilla/Firefox/Profiles/default'],
    ['file', 'C:/Users/Owner/AppData/Roaming/Mozilla/Firefox/Profiles/default/logins.json'],
    ['folder', 'D:/CustomLocal/Google/Chrome/User Data'],
    ['folder', 'C:/Users/Owner/AppData/Roaming/jenny-server'],
    ['folder', 'C:/Users/Owner/AppData/Roaming/Jenny Server'],
    ['folder', 'C:/Users/Owner/AppData/Roaming/Opera Software/Opera Stable'],
    ['file', 'C:/Users/Owner/AppData/Roaming/jenny-cli/cli.json'],
  ];
  for (const [kind, target] of winCases) {
    assert.equal(inspectExternalTarget(target, {
      platform: 'win32', homeDir: 'C:/Users/Owner',
      appDataPath: 'C:/Users/Owner/AppData/Roaming', localAppDataPath: 'D:/CustomLocal', kind,
    }).reason, 'too_broad', target);
  }
  for (const [platform, homeDir, kind, target] of [
    ['darwin', '/Users/owner', 'folder', '/Users/owner/Library/Keychains'],
    ['darwin', '/Users/owner', 'file', '/Users/owner/Library/Keychains/login.keychain-db'],
    ['darwin', '/Users/owner', 'folder', '/Users/owner/Library/Application Support/Google/Chrome'],
    ['darwin', '/Users/owner', 'folder', '/Users/owner/Library/Application Support/jenny-team'],
    ['linux', '/home/owner', 'folder', '/home/owner/.local/share/keyrings'],
    ['linux', '/home/owner', 'file', '/home/owner/.local/share/keyrings/login.keyring'],
    ['linux', '/home/owner', 'folder', '/home/owner/.mozilla/firefox'],
    ['linux', '/home/owner', 'folder', '/home/owner/.jenny-cli'],
  ]) {
    assert.equal(inspectExternalTarget(target, { platform, homeDir, kind }).reason, 'too_broad', target);
  }
  const { reference } = layout();
  const otherProfile = path.join(reference, 'other-jenny');
  fs.mkdirSync(otherProfile, { recursive: true });
  fs.writeFileSync(path.join(otherProfile, 'profile-owner.json'), '{"host_mode":"server"}');
  const noteInside = path.join(otherProfile, 'notes.md');
  fs.writeFileSync(noteInside, 'hello');
  assert.equal(inspectExternalTarget(otherProfile, { kind: 'folder' }).reason, 'too_broad');
  assert.equal(inspectExternalTarget(reference, { kind: 'folder' }).reason, 'too_broad');
  assert.equal(inspectExternalTarget(noteInside, { kind: 'file' }).reason, 'too_broad');
});

test('JB-090: mapped network drives and subst drives report exact reasons and clear messages (sync and async)', async () => {
  const dirStat = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
  const linkStat = { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true };

  // Mapped network drive: Z:\Ref resolves to \\server\share\Ref.
  const mappedFs = {
    realpathSync: { native: () => '\\\\server\\share\\Ref' },
    lstatSync: () => dirStat,
    promises: { realpath: async () => '\\\\server\\share\\Ref', lstat: async () => dirStat },
  };
  assert.equal(inspectExternalTarget('Z:\\Ref', { kind: 'folder', platform: 'win32', fsImpl: mappedFs }).reason, 'network_or_device_path');
  assert.equal((await inspectExternalTargetAsync('Z:\\Ref', { kind: 'folder', platform: 'win32', fsImpl: mappedFs })).reason, 'network_or_device_path');

  // Substituted local drive: S:\Ref resolves to C:\Backing\Ref with no symlink along S:\Ref.
  const substFs = {
    realpathSync: { native: () => 'C:\\Backing\\Ref' },
    lstatSync: () => dirStat,
    promises: { realpath: async () => 'C:\\Backing\\Ref', lstat: async () => dirStat },
  };
  assert.equal(inspectExternalTarget('S:\\Ref', { kind: 'folder', platform: 'win32', fsImpl: substFs }).reason, 'subst_drive');
  assert.equal((await inspectExternalTargetAsync('S:\\Ref', { kind: 'folder', platform: 'win32', fsImpl: substFs })).reason, 'subst_drive');

  // Cross-drive junction: S:\junc\Ref has a symlink component, so it stays link_in_path.
  const junctionFs = {
    realpathSync: { native: () => 'C:\\Backing\\Ref' },
    lstatSync: (p) => (p.toLowerCase() === 's:\\junc' ? linkStat : dirStat),
    promises: { realpath: async () => 'C:\\Backing\\Ref', lstat: async (p) => (p.toLowerCase() === 's:\\junc' ? linkStat : dirStat) },
  };
  assert.equal(inspectExternalTarget('S:\\junc\\Ref', { kind: 'folder', platform: 'win32', fsImpl: junctionFs }).reason, 'link_in_path');
  assert.equal((await inspectExternalTargetAsync('S:\\junc\\Ref', { kind: 'folder', platform: 'win32', fsImpl: junctionFs })).reason, 'link_in_path');

  // Store.save surfaces plain-English messages for mapped drives, subst drives, and links.
  const { authority, storePath } = layout();
  const mappedStore = new FileAccessRuleStore(storePath, { platform: 'win32', fsImpl: mappedFs });
  assert.throws(() => mappedStore.save({ authority, targetPath: 'Z:\\Ref', kind: 'folder', expectedRevision: 0 }),
    (err) => err.code === 'invalid_target' && /mapped network drives/i.test(err.message));
  const substStore = new FileAccessRuleStore(storePath, { platform: 'win32', fsImpl: substFs });
  assert.throws(() => substStore.save({ authority, targetPath: 'S:\\Ref', kind: 'folder', expectedRevision: 0 }),
    (err) => err.code === 'invalid_target' && /substituted drive/i.test(err.message));
  const junctionStore = new FileAccessRuleStore(storePath, { platform: 'win32', fsImpl: junctionFs });
  assert.throws(() => junctionStore.save({ authority, targetPath: 'S:\\junc\\Ref', kind: 'folder', expectedRevision: 0 }),
    (err) => err.code === 'invalid_target' && /symlinks.*junctions/i.test(err.message));
});

test('JB-090: listAsync, findCoveringAsync, IPC list, and withExternalReadGrant avoid sync disk probes', async () => {
  const { reference, authority, storePath, project } = layout();
  const guide = path.join(reference, 'guide.md');
  const writer = new FileAccessRuleStore(storePath);
  const rule = writer.save({ authority, targetPath: guide, expectedRevision: 0 });

  let syncCalls = 0;
  let asyncCalls = 0;
  const trackingFs = {
    realpathSync: { native: (...args) => { syncCalls += 1; return fs.realpathSync.native(...args); } },
    lstatSync: (...args) => { syncCalls += 1; return fs.lstatSync(...args); },
    readdirSync: (...args) => { syncCalls += 1; return fs.readdirSync(...args); },
    promises: {
      realpath: (...args) => { asyncCalls += 1; return fs.promises.realpath(...args); },
      lstat: (...args) => { asyncCalls += 1; return fs.promises.lstat(...args); },
      readdir: (...args) => { asyncCalls += 1; return fs.promises.readdir(...args); },
    },
  };
  const store = new FileAccessRuleStore(storePath, { fsImpl: trackingFs });
  const listed = await store.listAsync('project_alpha', { rootPaths: [project], rootId: authority.root_id });
  assert.deepEqual(listed, [{ id: rule.id, kind: 'file', path: guide, name: 'guide.md', status: 'ok' }]);
  assert.equal(syncCalls, 0);
  assert.ok(asyncCalls > 0);

  asyncCalls = 0;
  const covered = await store.findCoveringAsync({ projectAuthority: authority, requestedPath: guide });
  assert.equal(covered.rule.id, rule.id);
  assert.equal(syncCalls, 0);
  assert.ok(asyncCalls > 0);

  asyncCalls = 0;
  const { deps } = grantDeps(store, authority);
  const granted = { schema_version: 1, status: 'granted', operation_id: 'call_async' };
  const wrapped = withExternalReadGrant(() => granted, () => deps);
  const result = await wrapped({ phase: 'check', tool_name: 'read_file', arguments: { path: guide } });
  assert.deepEqual(result.external_read, { version: 1, kind: 'file', path: guide });
  assert.equal(syncCalls, 0);
  assert.ok(asyncCalls > 0);
});

test('JB-090 review: async list snapshots revision, bounds concurrency, and async grants re-verify rule and authority', async () => {
  const { reference, authority, storePath, project } = layout();
  const files = Array.from({ length: 10 }, (_, index) => {
    const file = path.join(reference, `note-${index}.md`);
    fs.writeFileSync(file, `note ${index}\n`);
    return file;
  });
  const seed = new FileAccessRuleStore(storePath);
  let rev = 0;
  const saved = files.map((file) => seed.save({ authority, targetPath: file, expectedRevision: rev++ }));

  let inFlight = 0;
  let maxInFlight = 0;
  let releaseFirst;
  const firstPaused = new Promise((resolve) => { releaseFirst = resolve; });
  let pauseFirst = false;
  const controlledFs = {
    realpathSync: fs.realpathSync,
    lstatSync: fs.lstatSync,
    readdirSync: fs.readdirSync,
    promises: {
      realpath: async (target) => {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        try {
          if (pauseFirst) {
            pauseFirst = false;
            await firstPaused;
          } else {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return await fs.promises.realpath(target);
        } finally {
          inFlight -= 1;
        }
      },
      lstat: (...args) => fs.promises.lstat(...args),
      readdir: (...args) => fs.promises.readdir(...args),
    },
  };
  const store = new FileAccessRuleStore(storePath, { fsImpl: controlledFs });

  // Bounded concurrency (<= 4) and preserved order across 10 rules.
  const listed = await store.listAsync('project_alpha', { rootPaths: [project], rootId: authority.root_id });
  assert.deepEqual(listed.map((row) => row.id), saved.map((row) => row.id));
  assert.ok(maxInFlight > 1 && maxInFlight <= 4, `expected bounded concurrency 2..4, got ${maxInFlight}`);

  // Revision captured before await: removing a rule mid-list leaves the listed revision at the pre-removal snapshot.
  const handlers = fileAccessHandlers({
    toolPermissionStore: { fileAccessRules: store },
    backendService: { projectAuthority: { captureProject: () => authority } },
    pickFile: null,
  });
  pauseFirst = true;
  const listPromise = handlers['tools.listFileAccessRules']({}, { projectId: 'project_alpha' });
  await new Promise(setImmediate);
  const removed = handlers['tools.removeFileAccessRule']({}, { id: saved[9].id, expectedRevision: store.revision });
  assert.equal(removed.ok, true);
  releaseFirst();
  const listedResult = await listPromise;
  assert.equal(listedResult.revision, removed.revision - 1);
  assert.equal(listedResult.rules.length, 10);

  // Mid-probe rule removal in findCoveringAsync refuses the grant instead of returning a revoked rule.
  let releaseRevoke;
  const revokeGate = new Promise((resolve) => { releaseRevoke = resolve; });
  const revokeFs = {
    realpathSync: fs.realpathSync,
    lstatSync: fs.lstatSync,
    readdirSync: fs.readdirSync,
    promises: {
      realpath: async (target) => { await revokeGate; return fs.promises.realpath(target); },
      lstat: (...args) => fs.promises.lstat(...args),
      readdir: (...args) => fs.promises.readdir(...args),
    },
  };
  const revokeStore = new FileAccessRuleStore(storePath, { fsImpl: revokeFs });
  const coverPromise = revokeStore.findCoveringAsync({ projectAuthority: authority, requestedPath: files[0] });
  await new Promise(setImmediate);
  revokeStore.remove({ id: saved[0].id, expectedRevision: revokeStore.revision });
  releaseRevoke();
  const revokedResult = await coverPromise;
  assert.equal(revokedResult.rule, null);
  assert.equal(revokedResult.reason, 'rule_revoked');

  // Mid-probe authority rebind in withExternalReadGrant refuses to attach external_read.
  let releaseRebind;
  const rebindGate = new Promise((resolve) => { releaseRebind = resolve; });
  const rebindFs = {
    realpathSync: fs.realpathSync,
    lstatSync: fs.lstatSync,
    readdirSync: fs.readdirSync,
    promises: {
      realpath: async (target) => { await rebindGate; return fs.promises.realpath(target); },
      lstat: (...args) => fs.promises.lstat(...args),
      readdir: (...args) => fs.promises.readdir(...args),
    },
  };
  const rebindStore = new FileAccessRuleStore(storePath, { fsImpl: rebindFs });
  let currentAuthority = { ...authority, root_revision: 1 };
  const granted = { schema_version: 1, status: 'granted', operation_id: 'call_rebind' };
  const wrapped = withExternalReadGrant(() => granted, () => ({
    rules: rebindStore,
    captureProject: () => currentAuthority,
    sessionAuthority: () => currentAuthority,
    log: () => {},
  }));
  const grantPromise = wrapped({ phase: 'check', tool_name: 'read_file', arguments: { path: files[1] } });
  await new Promise(setImmediate);
  currentAuthority = { ...authority, root_id: 'root_rebound', root_revision: 2 };
  releaseRebind();
  const grantAnswer = await grantPromise;
  assert.equal(grantAnswer.external_read, undefined);
});

test('JB-102: covered reads skip child readdir scans and block deep portable Jenny profiles', async () => {
  const { reference, authority, storePath } = layout();
  const deepProfile = path.join(reference, 'a', 'b', 'portable-jenny');
  fs.mkdirSync(deepProfile, { recursive: true });
  fs.writeFileSync(path.join(deepProfile, 'profile-owner.json'), '{"host_mode":"desktop"}');
  const deepFile = path.join(deepProfile, 'sessions.db');
  fs.writeFileSync(deepFile, 'secret');
  const cleanFile = path.join(reference, 'guide.md');
  let readdirCalls = 0;
  const countingFs = {
    realpathSync: fs.realpathSync, lstatSync: fs.lstatSync, readdirSync: fs.readdirSync,
    promises: {
      realpath: (...a) => fs.promises.realpath(...a),
      lstat: (...a) => fs.promises.lstat(...a),
      readdir: (...a) => { readdirCalls += 1; return fs.promises.readdir(...a); },
    },
  };
  const store = new FileAccessRuleStore(storePath, { fsImpl: countingFs });
  store.save({ authority, kind: 'folder', targetPath: reference, expectedRevision: 0 });
  const ok = await store.findCoveringAsync({ projectAuthority: authority, requestedPath: cleanFile });
  assert.equal(ok.reason, 'rule_matched');
  assert.equal(readdirCalls, 0);
  const blocked = await store.findCoveringAsync({ projectAuthority: authority, requestedPath: deepFile });
  assert.equal(blocked.rule, null);
  assert.equal(blocked.reason, 'too_broad');
  assert.equal(readdirCalls, 0);
});
