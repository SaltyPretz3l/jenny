'use strict';

// Row 103 (security review item 2): "Always allow" on a run_command card saves
// a rule for that program + subcommand (or the exact command), never a
// whole-tool grant. The Settings path (setPolicy auto) keeps the whole tool.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { evaluatePolicy } = require('../services/tools/tool-policy-evaluator');
const { ToolPermissionStore } = require('../services/tools/tool-permission-store');
const { migratePermissionDocument, validatePermissionDocument } = require('../services/tools/tool-permission-migrations');
const { cleanupTrackedResources, createTrackedTempDir } = require('./helpers/resource-cleanup');

const AUTHORITY = Object.freeze({
  project_id: 'project_alpha', root_path: 'G:\\workspace\\alpha', root_id: 'root_alpha',
  root_revision: 2, device_id: '7', inode: '42',
});
const OTHER_AUTHORITY = Object.freeze({ ...AUTHORITY, project_id: 'project_beta', root_id: 'root_beta' });

function createTempStore(options) {
  const dir = createTrackedTempDir('jenny-perm-cmd-');
  const filePath = path.join(dir, 'tool-permissions.json');
  return { store: new ToolPermissionStore(filePath, options), filePath };
}

function evaluateCommand(store, command, authority = AUTHORITY) {
  return evaluatePolicy({
    descriptor: { name: 'run_command', side_effecting: true, read_only: false, tool_family: 'shell', source_kind: 'builtin' },
    args: { command },
    snapshot: store.getSnapshot(authority),
  });
}

test.afterEach(async () => {
  await cleanupTrackedResources();
});

describe('run_command Always allow grants', () => {
  test('a prefix-scoped command persists program + subcommand within the authority', () => {
    const { store, filePath } = createTempStore();
    const grant = store.grantAlwaysAllow('run_command', { command: 'npm test -- --runInBand' }, AUTHORITY);

    assert.equal(grant.scope, 'command_prefix');
    assert.equal(grant.commandPrefix, 'npm test');
    assert.match(grant.ruleId, /^grant:/u);
    const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(persisted.scoped_grants[0].match, { tool_id: 'run_command', command_prefix: 'npm test' });
    assert.equal(persisted.scoped_grants[0].path_prefix, null);
    assert.equal(validatePermissionDocument(persisted).ok, true);

    assert.equal(evaluateCommand(store, 'npm test').decision, 'auto');
    assert.equal(evaluateCommand(store, 'npm test -- --watch').decision, 'auto');
    assert.equal(evaluateCommand(store, 'npm run build').decision, 'ask');
    assert.equal(evaluateCommand(store, 'npm test && echo x').decision, 'ask');
    assert.equal(evaluateCommand(store, 'npm test', OTHER_AUTHORITY).decision, 'ask');
    assert.equal(store.getPolicy('run_command'), undefined);
  });

  test('a command without a safe prefix persists the exact trimmed text', () => {
    const { store } = createTempStore();
    const grant = store.grantAlwaysAllow('Bash', { command: '  python build.py --fast  ' }, AUTHORITY);

    assert.equal(grant.scope, 'command_exact');
    assert.equal(grant.commandExact, 'python build.py --fast');
    assert.deepEqual(store.listStoredDecisions().scoped_grants[0].match,
      { tool_id: 'run_command', command_exact: 'python build.py --fast' });
    assert.equal(evaluateCommand(store, 'python build.py --fast').decision, 'auto');
    assert.equal(evaluateCommand(store, 'python build.py').decision, 'ask');
    assert.equal(evaluateCommand(store, 'python other.py').decision, 'ask');
  });

  test('a chained command is refused and leaves no grant', () => {
    const { store } = createTempStore();
    for (const command of ['npm test && echo x', 'npm test > out.log', '', undefined]) {
      assert.throws(
        () => store.grantAlwaysAllow('run_command', { command }, AUTHORITY),
        (error) => error.code === 'permission_command_unscoped',
        String(command)
      );
    }
    assert.throws(
      () => store.grantAlwaysAllow('run_command', {}, AUTHORITY),
      (error) => error.code === 'permission_command_unscoped'
    );
    assert.equal(store.listStoredDecisions().scoped_grants.length, 0);
    assert.equal(evaluateCommand(store, 'echo anything').decision, 'ask');
  });

  test('the Settings path still saves the whole-tool run_command grant', () => {
    const { store } = createTempStore();
    const result = store.setPolicy('run_command', 'auto', AUTHORITY);

    assert.equal(result.scope, 'tool');
    assert.deepEqual(store.listStoredDecisions().scoped_grants[0].match, { tool_id: 'run_command' });
    assert.equal(evaluateCommand(store, 'npm test && echo x').decision, 'auto');
  });

  test('prefix and exact grants reload, stay distinct, and Remove deletes one', () => {
    const { store, filePath } = createTempStore();
    const prefix = store.grantAlwaysAllow('run_command', { command: 'git status' }, AUTHORITY);
    const exact = store.grantAlwaysAllow('run_command', { command: 'ls -la' }, AUTHORITY);
    assert.notEqual(prefix.ruleId, exact.ruleId);
    assert.deepEqual(store.grantAlwaysAllow('run_command', { command: 'git status --short' }, AUTHORITY), prefix);

    const reloaded = new ToolPermissionStore(filePath);
    assert.equal(reloaded.listStoredDecisions().read_only_reason, null);
    assert.equal(reloaded.listStoredDecisions().scoped_grants.length, 2);
    assert.equal(evaluateCommand(reloaded, 'git status --porcelain').decision, 'auto');

    assert.deepEqual(reloaded.removeRule(prefix.ruleId), { removed: true, ruleId: prefix.ruleId });
    assert.equal(evaluateCommand(reloaded, 'git status').decision, 'ask');
    assert.equal(evaluateCommand(reloaded, 'ls -la').decision, 'auto');
  });

  test('a global run_command ask clears its command grants', () => {
    const { store } = createTempStore();
    store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY);
    store.setPolicy('run_command', 'ask');
    assert.equal(store.listStoredDecisions().scoped_grants.length, 0);
    assert.equal(evaluateCommand(store, 'npm test').decision, 'ask');
  });
});

describe('permission document command match keys', () => {
  function documentWith(grant) {
    return JSON.parse(JSON.stringify({
      schema_version: 3, version: 1, legacy_policies: {}, rules: [], scoped_grants: [grant],
      pending_review: [], review_history: [], migration: { source_format: 'created', migrated_at: new Date().toISOString() },
    }));
  }
  const baseGrant = {
    id: 'grant:abc', tool_name: 'run_command', path_prefix: null, authority: { ...AUTHORITY },
    source: 'user', created_at: '2026-11-02T00:00:00.000Z', protection: 'host',
  };

  test('accepts a canonical prefix or exact grant', () => {
    assert.equal(validatePermissionDocument(documentWith({ ...baseGrant,
      match: { tool_id: 'run_command', command_prefix: 'npm run build' } })).ok, true);
    assert.equal(validatePermissionDocument(documentWith({ ...baseGrant,
      match: { tool_id: 'run_command', command_exact: 'python build.py' } })).ok, true);
  });

  test('rejects malformed command keys and keeps unknown keys failing closed', () => {
    for (const match of [
      { tool_id: 'run_command', command_prefix: 'npm test', command_exact: 'npm test' },
      { tool_id: 'run_command', command_prefix: 'npm test -- --watch' },
      { tool_id: 'run_command', command_prefix: 'bash -c' },
      { tool_id: 'run_command', command_exact: 'npm test && rm -rf /' },
      { tool_id: 'run_command', command_exact: 'x'.repeat(1025) },
      { tool_id: 'write_file', command_prefix: 'npm test' },
      { tool_id: 'run_command', command_glob: 'npm *' },
    ]) {
      const toolName = match.tool_id;
      const result = validatePermissionDocument(documentWith({ ...baseGrant, tool_name: toolName, match }));
      assert.equal(result.ok, false, JSON.stringify(match));
    }
  });

  test('a deny rule may carry a command prefix', () => {
    const document = documentWith({ ...baseGrant, match: { tool_id: 'run_command', command_exact: 'ls' } });
    document.scoped_grants = [];
    document.rules = [{ id: 'deny-push', decision: 'deny', reason: 'No pushes',
      match: { tool_id: 'run_command', command_prefix: 'git push' } }];
    assert.equal(validatePermissionDocument(document).ok, true);
  });
});

// Row 214 S6: a command grant is bound to where commands ran when it was given.
describe('command grants and the protection they were given under', () => {
  const V2_GRANT = Object.freeze({
    id: 'grant:legacy', tool_name: 'run_command', path_prefix: null, authority: { ...AUTHORITY },
    match: { tool_id: 'run_command', command_prefix: 'npm test' }, source: 'user', created_at: '2026-11-02T00:00:00.000Z',
  });
  const v2Document = (grants) => ({
    schema_version: 2, version: 4, legacy_policies: {}, rules: [], scoped_grants: grants,
    pending_review: [], review_history: [], migration: { source_format: 'created', migrated_at: '2026-11-02T00:00:00.000Z' },
  });

  test('a grant given on the host does not apply in the sandbox, and comes back with the host', () => {
    let protection = 'host';
    const { store, filePath } = createTempStore({ currentProtection: () => protection });
    const host = store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).scoped_grants[0].protection, 'host');
    assert.equal(evaluateCommand(store, 'npm test').decision, 'auto');

    for (const other of ['copy', 'synced']) {
      protection = other;
      assert.equal(evaluateCommand(store, 'npm test').decision, 'ask', other);
    }
    // The same command allowed again in the synced sandbox is its own grant; neither replaces the other.
    const synced = store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY);
    assert.notEqual(synced.ruleId, host.ruleId);
    assert.equal(store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY).ruleId, synced.ruleId);
    assert.deepEqual(store.listStoredDecisions().scoped_grants.map((grant) => grant.protection), ['host', 'synced']);
    assert.equal(evaluateCommand(store, 'npm test').decision, 'auto');
    protection = 'copy';
    assert.equal(evaluateCommand(store, 'npm test').decision, 'ask');
    protection = 'host';
    assert.equal(evaluateCommand(store, 'npm test').decision, 'auto');

    // Removing the host grant leaves the synced one, which still does not reach the host.
    store.removeRule(host.ruleId);
    assert.equal(evaluateCommand(store, 'npm test').decision, 'ask');
    protection = 'synced';
    assert.equal(evaluateCommand(store, 'npm test').decision, 'auto');
  });

  test('the whole-tool grant from Settings is bound the same way; a file grant is not', () => {
    let protection = 'copy';
    const { store } = createTempStore({ currentProtection: () => protection });
    store.setPolicy('run_command', 'auto', AUTHORITY);
    store.grantAlwaysAllow('write_file', { path: 'src' }, AUTHORITY);
    const [command, file] = store.listStoredDecisions().scoped_grants;
    assert.equal(command.protection, 'copy');
    assert.equal(Object.hasOwn(file, 'protection'), false);
    protection = 'host';
    assert.equal(evaluateCommand(store, 'rm -rf build').decision, 'ask');
    const write = evaluatePolicy({
      descriptor: { name: 'write_file', side_effecting: true, read_only: false, tool_family: 'filesystem', source_kind: 'builtin' },
      args: { path: 'src/a.js' }, snapshot: store.getSnapshot(AUTHORITY),
    });
    assert.equal(write.decision, 'auto');
  });

  test('a protection that cannot be read applies no command grant and stores none', () => {
    let reader = () => 'host';
    const { store } = createTempStore({ currentProtection: () => reader() });
    store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY);
    for (const broken of [() => 'docker', () => null, () => { throw new Error('config unreadable'); }]) {
      reader = broken;
      assert.equal(evaluateCommand(store, 'npm test').decision, 'ask');
      assert.throws(() => store.grantAlwaysAllow('run_command', { command: 'npm run build' }, AUTHORITY),
        { code: 'permission_protection_unknown' });
    }
    assert.equal(store.listStoredDecisions().scoped_grants.length, 1);
  });

  test('a v2 document is stamped with the protection the profile has at the upgrade', () => {
    const fileGrant = { ...V2_GRANT, id: 'grant:file', tool_name: 'write_file', path_prefix: 'src',
      match: { tool_id: 'write_file', path_prefix: 'src' } };
    for (const protection of ['host', 'copy', 'synced']) {
      const dir = createTrackedTempDir('jenny-perm-v2-');
      const filePath = path.join(dir, 'tool-permissions.json');
      fs.writeFileSync(filePath, JSON.stringify(v2Document([V2_GRANT, fileGrant])));
      let current = protection;
      const store = new ToolPermissionStore(filePath, { currentProtection: () => current });
      const persisted = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      assert.equal(persisted.schema_version, 3);
      assert.equal(persisted.version, 4);
      const [stamped, file] = persisted.scoped_grants;
      assert.deepEqual([stamped.protection, file.id, file.protection], [protection, 'grant:file', undefined]);
      // A host grant keeps its id; any other takes the id a new grant given there gets.
      assert.equal(stamped.id === 'grant:legacy', protection === 'host');
      assert.equal(evaluateCommand(store, 'npm test').decision, 'auto', protection);
      // Allowing the same command again under the same protection finds the stamped grant.
      assert.equal(store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY).ruleId, stamped.id);
      current = protection === 'host' ? 'synced' : 'host';
      assert.equal(evaluateCommand(store, 'npm test').decision, 'ask', protection);
      // Allowed there too, it is stored as its own grant and applies (review fix: it was silently dropped).
      const other = store.grantAlwaysAllow('run_command', { command: 'npm test' }, AUTHORITY).ruleId;
      assert.notEqual(other, stamped.id);
      assert.equal(evaluateCommand(store, 'npm test').decision, 'auto', protection);
      assert.equal(store.listStoredDecisions().scoped_grants.length, 3);
    }
  });

  test('a stamped grant outside the host cannot take the id of a later host grant; history follows it', () => {
    const { stampLegacyGrants, grantIdScope } = require('../services/tools/tool-permission-protection');
    const ids = (prefix, value) => `${prefix}:${JSON.stringify(value)}`;
    const idFor = (protection) => ids('grant', grantIdScope('run_command', V2_GRANT.match, V2_GRANT.authority, protection));
    const hostId = idFor('host');
    const document = { scoped_grants: [{ ...V2_GRANT, id: hostId }, { ...V2_GRANT, id: 'grant:twin' }],
      review_history: [{ scoped_grant_id: hostId }, { scoped_grant_id: null }] };
    stampLegacyGrants(document, 'copy', ids);
    const copyId = idFor('copy');
    assert.notEqual(copyId, hostId);
    // The second grant of the same reach is dropped rather than stored under a duplicate id.
    assert.deepEqual(document.scoped_grants.map((grant) => [grant.id, grant.protection]), [[copyId, 'copy']]);
    assert.deepEqual(document.review_history.map((record) => record.scoped_grant_id), [copyId, null]);
  });

  test('the migration defaults to host and refuses a document it cannot validate', () => {
    const migrated = migratePermissionDocument(v2Document([V2_GRANT]));
    assert.equal(migrated.ok, true);
    assert.equal(migrated.changed, true);
    assert.equal(migrated.document.scoped_grants[0].protection, 'host');
    assert.equal(migratePermissionDocument(v2Document([V2_GRANT]), { protection: 'docker' }).ok, false);
    assert.equal(migratePermissionDocument({ ...v2Document([]), scoped_grants: 'none' }).ok, false);
    assert.equal(migratePermissionDocument(v2Document([{ ...V2_GRANT, extra: true }])).ok, false);
    // v3 rules: a command grant names a known protection; no other grant carries one.
    const v3 = (grant) => validatePermissionDocument({ ...v2Document([grant]), schema_version: 3 }).ok;
    assert.equal(v3({ ...V2_GRANT, protection: 'synced' }), true);
    assert.equal(v3(V2_GRANT), false);
    assert.equal(v3({ ...V2_GRANT, protection: 'docker' }), false);
    assert.equal(v3({ ...V2_GRANT, tool_name: 'write_file', match: { tool_id: 'write_file' }, protection: 'host' }), false);
  });
});
