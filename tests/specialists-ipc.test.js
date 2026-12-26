'use strict';

// new-test-file: row 257 Wave 5, the Settings side of specialists and the importer are a new IPC surface.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { getBridgeChannel } = require('../services/ipc-contract');
const { createSpecialistHandlers, registerSpecialistsIpc } = require('../services/main/ipc-registration/specialists-ipc');
const { attachSpecialists } = require('../services/specialists/specialist-service');
const { createProjectTrustStore } = require('../services/workspace-project-trust');
const { createProjectHookEvents } = require('../services/backend/project-hook-events');
const { createProjectHooksHost } = require('../services/main/project-hooks-composition');
const { createExecContextResolver } = require('../services/workspace-exec-context');

const METHODS = ['list', 'review', 'choices', 'approve', 'setEnabled', 'save', 'remove', 'importPreview', 'importSave', 'notes', 'noteAction'];
const FIELDS = { id: 'reviewer', name: 'Reviewer', description: 'Reviews.', mode: 'read' };

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-specialists-ipc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  const trust = createProjectTrustStore({ filePath: path.join(dir, 'trust.json') });
  const log = [];
  const discarded = [];
  const rpc = [];
  const h = { dir, root, log, discarded, rpc, rows: [], picked: null, memoryDown: false };
  const service = {
    featureFlags: { session_runtime: true, subagent_unified_runtime: true, subagent_specialists: true },
    workspaceToolchain: { projectTrust: () => trust },
    projectAuthority: { captureProject: (id) => { if (id !== 'p1') throw new Error(`C:\\secret ${id}`); return { project_id: id, root_path: root }; } },
    discardFile: async (target) => { discarded.push(target); fs.rmSync(target); },
    _emitServiceLog: (...args) => log.push(args),
    sidecarClient: { connected: true, process: { pid: 1 }, request: async (method, params) => {
      if (h.memoryDown) throw new Error('gone');
      const { accept_version: _version, ...sent } = params;
      rpc.push([method, sent]);
      if (params.action === 'relink') return { changed: 0, moved: 0, dropped: 0, full: 1 };
      if (params.action === 'list') return { memories: h.rows, truncated: false };
      return { changed: 1 };
    } },
  };
  h.service = service;
  service.specialists = attachSpecialists(service, { userDataPath: path.join(dir, 'profile') });
  const handlers = createSpecialistHandlers({ service, showOpenDialog: async (options) => { h.dialog = options; return { canceled: !h.picked, filePaths: h.picked || [] }; } });
  h.call = (method, payload = {}) => handlers[`specialists.${method}`]({}, { projectId: 'p1', ...payload });
  h.write = (name, text) => {
    fs.mkdirSync(path.join(root, '.jenny', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.jenny', 'agents', name), text);
  };
  return h;
}
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
  const target = path.join(dir, name);
  return [name, fs.statSync(target).isFile() ? `${fs.readFileSync(target, 'utf8')}@${fs.statSync(target).mtimeMs}` : 'dir'];
});

test('every method is on the bridge and registered, and the feature can be off', async (t) => {
  const channels = [];
  registerSpecialistsIpc({ handle: (channel) => channels.push(channel) }, { service: {} }, () => true);
  assert.deepEqual(channels.sort(), METHODS.map((name) => getBridgeChannel(`specialists.${name}`)).sort());
  const h = fixture(t);
  h.service.featureFlags.subagent_specialists = false;
  assert.equal((await h.call('list')).enabled, false);
  assert.equal((await h.call('save', { origin: 'personal', fields: FIELDS, instructions: 'x' })).code, 'disabled');
});

test('review shows the file, hidden characters written out, what changed and what it may use; approval is for that version', async (t) => {
  const h = fixture(t);
  h.write('reviewer.md', '---\nname: Reviewer\ndescription: Reviews.\ntools: [read_file, run_command]\n---\n\nLook\u200b here.\n');
  const listed = await h.call('list');
  assert.deepEqual(listed.project.rows.map((row) => [row.ref, row.status]), [['project.reviewer', 'new']]);
  assert.ok(!JSON.stringify(listed).includes('Look'), 'the list carries no instructions');
  const seen = await h.call('review', { ref: 'project.reviewer' });
  assert.equal(seen.instructions, 'Look[U+200B] here.');
  assert.equal(seen.source.instructions, 'Look\u200b here.');
  assert.deepEqual([seen.before, seen.approvedBefore, seen.access.tools], [null, false, ['read_file']]);
  assert.deepEqual(seen.access.missing, [{ kind: 'tool', name: 'run_command', reason: 'not_for_helpers' }]);
  h.write('reviewer.md', '---\ndescription: Reviews.\n---\n\nSomething else.\n');
  assert.equal((await h.call('approve', { ref: 'project.reviewer', version: seen.version })).code, 'changed');
  const again = await h.call('review', { ref: 'project.reviewer' });
  // No mode in the file: the owner also sees what it gets when it is started to edit files.
  assert.ok(again.access.writeTools.includes('write_file') && !again.access.tools.includes('write_file'));
  assert.deepEqual(seen.access.writeTools, []);
  assert.equal((await h.call('approve', { ref: 'project.reviewer', version: again.version })).project.rows[0].status, 'ready');
  h.write('reviewer.md', '---\ndescription: Reviews.\n---\n\nA third text.\n');
  assert.equal((await h.call('review', { ref: 'project.reviewer' })).before.instructions, 'Something else.');
  assert.equal((await h.call('list', { projectId: 'p2' })).project.state, 'none');
  assert.ok(!JSON.stringify(h.log).includes('secret'));
});

test('save, switch off and delete: a file that cannot go keeps its notes, and notes that stay behind are said', async (t) => {
  const h = fixture(t);
  const saved = await h.call('save', { origin: 'project', fields: FIELDS, instructions: 'One.' });
  assert.deepEqual([saved.ref, saved.project.rows[0].status], ['project.reviewer', 'ready']);
  assert.equal((await h.call('setEnabled', { ref: 'project.reviewer', enabled: false })).project.rows[0].status, 'off');
  assert.equal((await h.call('setEnabled', { ref: 'project.reviewer', enabled: 'yes' })).code, 'bad_request');
  assert.equal((await h.call('save', { origin: 'elsewhere', fields: FIELDS, instructions: 'x' })).code, 'not_found');
  const { discardFile } = h.service;
  h.service.discardFile = async () => { throw new Error('no recycle bin here'); };
  assert.equal((await h.call('remove', { origin: 'project', file: 'reviewer.md' })).ok, false);
  assert.deepEqual(h.rpc.filter(([, params]) => params.action === 'purge'), []);
  h.service.discardFile = discardFile;
  h.memoryDown = true;
  const left = await h.call('remove', { origin: 'project', file: 'reviewer.md' });
  assert.deepEqual([left.ok, left.notes_left, left.project.rows], [true, true, []]);
  h.memoryDown = false;
  await h.call('save', { origin: 'project', fields: FIELDS, instructions: 'One.' });
  const gone = await h.call('remove', { origin: 'project', file: 'reviewer.md' });
  assert.deepEqual([gone.notes_left, gone.project.rows], [undefined, []]);
  assert.deepEqual(h.rpc.at(-1), ['memory.specialist', { action: 'purge', origin: 'project', specialist_id: 'reviewer', project_id: 'p1' }]);
  assert.equal((await h.call('remove', { origin: 'builtin', file: '' })).code, 'not_found');
});

test('saving an edit of a file nobody approved leaves it to be reviewed, and says so', async (t) => {
  const h = fixture(t);
  h.write('reviewer.md', '---\ndescription: Reviews.\n---\nOne.\n');
  const { sha256 } = await h.call('review', { ref: 'project.reviewer' });
  const saved = await h.call('save', { origin: 'project', fields: FIELDS, instructions: 'Two.', replaces: { file: 'reviewer.md', sha256 } });
  assert.deepEqual([saved.ok, saved.needs_review, saved.project.rows[0].status], [true, true, 'new']);
});

test('import: reads only the picked files, changes nothing there, shows what is dropped, and the copy is not approved', async (t) => {
  const h = fixture(t);
  const claude = path.join(h.dir, 'other', '.claude');
  const agents = path.join(claude, 'agents');
  fs.mkdirSync(path.join(agents, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(claude, '.credentials.json'), '{"token":"SECRET-1"}');
  fs.writeFileSync(path.join(agents, 'secret.json'), 'SECRET-2');
  fs.writeFileSync(path.join(agents, 'nested', 'inner.md'), 'SECRET-3');
  fs.writeFileSync(path.join(agents, 'bad.md'), 'no front matter');
  fs.writeFileSync(path.join(agents, 'Code Reviewer.md'), ['---', 'name: code-reviewer', 'description: Reviews a change',
    'tools: Read, Grep, Bash, mcp__docs__search', 'model: sonnet', 'permissionMode: bypassPermissions', 'maxTurns: 900', 'memory: user', 'color: red',
    'mcpServers:', '  - docs', '  - private: { command: run, env: { KEY: SECRET-4 } }', 'hooks: { PreToolUse: [] }', '---', '', 'You review code.', ''].join('\n'));
  const before = snapshot(claude);
  h.picked = [agents];
  const seen = await h.call('importPreview', { kind: 'folder' });
  assert.deepEqual(h.dialog.properties, ['openDirectory']);
  assert.deepEqual(seen.items.map((item) => [item.file, item.ok, item.code]), [['Code Reviewer.md', true, null], ['bad.md', false, 'no_frontmatter']]);
  const [first] = seen.items;
  assert.deepEqual(first.definition.tools, ['read_file', 'grep_search', 'mcp__docs__search']);
  assert.deepEqual([first.definition.mode, first.definition.model, first.definition.memoryScope, first.definition.maxTurns, first.definition.mcpServers],
    ['read', '', 'user', 200, ['docs']]);
  assert.deepEqual(first.dropped.map((row) => [row.field, row.reason]), [['tools', 'no_equal'], ['mcpServers', 'inline_server'], ['model', 'other_model'],
    ['permissionMode', 'not_supported'], ['color', 'not_supported'], ['hooks', 'not_supported']]);
  assert.ok(!JSON.stringify(seen).includes('SECRET'));

  const pick = { token: seen.token, picks: [0], origin: 'personal' };
  assert.equal((await h.call('importSave', { ...pick, token: 'old' })).code, 'expired');
  assert.equal((await h.call('importSave', { ...pick, picks: [1] })).code, 'bad_request');
  const saved = await h.call('importSave', pick);
  assert.deepEqual(saved.results, [{ file: 'Code Reviewer.md', ok: true, ref: 'personal.code-reviewer' }]);
  assert.equal(saved.personal.rows[0].status, 'new');
  assert.equal((await h.call('importSave', pick)).results[0].code, 'duplicate_id');
  assert.deepEqual(snapshot(claude), before);
  h.picked = null;
  assert.equal((await h.call('importPreview', { kind: 'files' })).code, 'cancelled');
});

test('notes: each says whose it is, whether that specialist changed or is gone, and the owner\'s actions name one namespace', async (t) => {
  const h = fixture(t);
  const saved = await h.call('save', { origin: 'project', fields: FIELDS, instructions: 'One.' });
  const { sha256 } = await h.call('review', { ref: saved.ref });
  const row = (id, patch) => ({ id, origin: 'project', specialist_id: 'reviewer', project_id: 'p1', scope: 'project', lesson_text: `Note ${id}`,
    status: 'active', definition_sha256: sha256, updated_at: '2026-12-21T00:00:00Z', ...patch });
  h.rows = [row(1), row(2, { definition_sha256: 'f'.repeat(64) }), row(3, { specialist_id: 'ghost' })];
  const { notes } = await h.call('notes');
  assert.deepEqual(notes.map((note) => [note.id, note.name, note.changed, note.gone]), [[1, 'Reviewer', false, false], [2, 'Reviewer', true, false], [3, 'ghost', false, true]]);
  await h.call('noteAction', { action: 'keep', namespace: notes[1].namespace });
  assert.deepEqual(h.rpc.at(-2)[1], { action: 'keep', namespace: notes[1].namespace, definition_sha256: sha256 });
  assert.equal((await h.call('noteAction', { action: 'delete', id: 1 })).changed, 1);
  // An edit nobody reviewed yet is no version to keep the notes for.
  h.write('reviewer.md', '---\ndescription: Edited.\n---\n\nTwo.\n');
  assert.deepEqual((await h.call('notes')).notes.map((note) => note.changed), [false, false, false]);
  assert.equal((await h.call('noteAction', { action: 'keep', namespace: notes[1].namespace })).code, 'not_found');
  assert.equal((await h.call('noteAction', { action: 'relink', namespace: notes[2].namespace, target: notes[0].namespace })).code, 'full');
  for (const bad of [{ action: 'delete', id: '1' }, { action: 'clear', namespace: { origin: 'project' } }, { action: 'purge' }, { action: 'constructor' }]) {
    assert.equal((await h.call('noteAction', bad)).code, 'bad_request', JSON.stringify(bad));
  }
});

test('review shows every hook with its command and script, and approve is refused for one that could not run as written', async (t) => {
  const h = fixture(t);
  const host = createProjectHooksHost({ toolchain: { execContext: createExecContextResolver(), projectTrust: h.service.workspaceToolchain.projectTrust }, isEnabled: () => true });
  t.after(() => host.dispose());
  const define = (command, files) => h.write('reviewer.md', `---\ndescription: Reviews.\nhooks:\n  - { id: guard, event: pre_tool, command: [${command}], files: [${files}] }\n---\n\nLook.\n`);
  fs.writeFileSync(path.join(h.root, 'guard.js'), 'let a = 1; // \u202e\n');
  define('node, guard.js', 'guard.js');
  assert.equal((await h.call('review', { ref: 'project.reviewer' })).code, 'unavailable', 'never approved unseen');
  h.service.projectHookEvents = createProjectHookEvents({ host, service: h.service });
  const seen = await h.call('review', { ref: 'project.reviewer' });
  assert.deepEqual([seen.hooksOn, seen.hooks], [true, [{ id: 'guard', event: 'pre_tool', matcher: '*', command: ['node', 'guard.js'], timeout_seconds: 30, code: null,
    files: [{ path: 'guard.js', lines: 1, code: null, text: 'let a = 1; // [U+202E]\n' }] }]]);
  assert.equal((await h.call('approve', { ref: 'project.reviewer', version: seen.version })).project.rows[0].status, 'ready');
  define('node, guard.js', '');
  const bad = await h.call('review', { ref: 'project.reviewer' });
  assert.equal(bad.hooks[0].code, 'unlisted_file');
  assert.equal((await h.call('approve', { ref: 'project.reviewer', version: bad.version })).code, 'hook_file');
  // A program nobody can read is not approved unseen, and a changed one is named.
  define('node, guard.js', 'guard.js');
  fs.writeFileSync(path.join(h.root, 'guard.js'), Buffer.from([0x4d, 0x5a, 0, 0xff]));
  const binary = await h.call('review', { ref: 'project.reviewer' });
  assert.deepEqual([binary.hooks[0].files[0].code, binary.changedScripts], ['not_text', ['guard.js']]);
  assert.equal((await h.call('approve', { ref: 'project.reviewer', version: binary.version })).code, 'hook_file');
});
