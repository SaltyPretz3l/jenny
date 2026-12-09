'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  remapValue,
  remapShellConfig,
  remapProjects,
  detectIndent,
  runCli,
} = require('../scripts/dev/storage-move/remap-config');
const { workspaceRootId } = require('../services/workspace-root-identity');
const { createGeneralProject, normalizeProjectRecord, validateProjectDocument } = require('../services/projects/project-schema');

const OLD = 'C:\\Users\\x\\AppData\\Roaming\\jenny';
const NEW = 'G:\\Jenny\\profile';
const WIN = { platform: 'win32' };
const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'dev', 'storage-move', 'remap-config.js');

test('remapValue maps a path under the old root and keeps the remainder separators', () => {
  const result = remapValue(`${OLD}\\models\\a b\\m.gguf`, OLD, NEW, WIN);
  assert.deepEqual(result, { value: `${NEW}\\models\\a b\\m.gguf`, mapped: true });
  assert.deepEqual(remapValue(`${OLD}/models/m.gguf`, OLD, NEW, WIN), { value: `${NEW}/models/m.gguf`, mapped: true });
});

test('remapValue maps the exact old root to the new root and ignores a trailing separator on either root', () => {
  assert.deepEqual(remapValue(OLD, OLD, NEW, WIN), { value: NEW, mapped: true });
  assert.deepEqual(remapValue(`${OLD}\\x`, `${OLD}\\`, `${NEW}\\`, WIN), { value: `${NEW}\\x`, mapped: true });
});

test('remapValue requires a separator after the old root', () => {
  const sibling = `${OLD}2\\x`;
  assert.deepEqual(remapValue(sibling, OLD, NEW, WIN), { value: sibling, mapped: false });
});

test('remapValue matches case-insensitively on win32 and case-sensitively elsewhere', () => {
  const lower = `${OLD.toLowerCase()}\\Models\\m.gguf`;
  assert.deepEqual(remapValue(lower, OLD, NEW, WIN), { value: `${NEW}\\Models\\m.gguf`, mapped: true });
  const posixOld = '/home/x/.config/jenny';
  const upper = '/HOME/X/.CONFIG/JENNY/models/m.gguf';
  assert.deepEqual(remapValue(upper, posixOld, '/mnt/g/jenny', { platform: 'linux' }), { value: upper, mapped: false });
  assert.deepEqual(
    remapValue('/home/x/.config/jenny/models/m.gguf', posixOld, '/mnt/g/jenny', { platform: 'linux' }),
    { value: '/mnt/g/jenny/models/m.gguf', mapped: true },
  );
});

test('remapValue refuses a value that holds the old root twice and names the field', () => {
  assert.throws(
    () => remapValue(`${OLD}\\x;${OLD}\\y`, OLD, NEW, { ...WIN, field: 'managed.lastPickDir' }),
    /managed\.lastPickDir/,
  );
  assert.throws(
    () => remapValue(`${OLD}\\x\\${OLD}\\y`, OLD, NEW, { ...WIN, field: 'root_path' }),
    /root_path/,
  );
});

test('remapValue leaves non-string values untouched', () => {
  for (const value of [null, undefined, 7, true, { a: 1 }, ['x']]) {
    assert.deepEqual(remapValue(value, OLD, NEW, WIN), { value, mapped: false });
  }
  assert.deepEqual(remapValue('', OLD, NEW, WIN), { value: '', mapped: false });
});

function shellConfig(perModel, managedExtra = {}) {
  return {
    schemaVersion: 60,
    localEngines: {
      openaiCompatible: {
        enabled: true,
        managed: { libraryRoots: ['G:\\llmmodels\\gguf'], ...managedExtra, perModel },
      },
    },
  };
}

test('remapShellConfig sorts values into mapped, untouched and mapped-but-missing', () => {
  const present = new Set([`${NEW}\\models\\a\\a.gguf`.toLowerCase()]);
  const existsSync = (file) => present.has(String(file).toLowerCase());
  const input = shellConfig({
    a: { modelPath: `${OLD}\\models\\a\\a.gguf`, tag: 'a' },
    b: { modelPath: 'G:\\llmmodels\\gguf\\b.gguf' },
    c: { modelPath: `${OLD}\\models\\gone\\c.gguf` },
  });
  const before = JSON.stringify(input);
  const { json, changes } = remapShellConfig(input, OLD, NEW, { ...WIN, existsSync });
  assert.equal(JSON.stringify(input), before, 'the input is not mutated');
  const perModel = json.localEngines.openaiCompatible.managed.perModel;
  assert.equal(perModel.a.modelPath, `${NEW}\\models\\a\\a.gguf`);
  assert.equal(perModel.a.tag, 'a');
  assert.equal(perModel.b.modelPath, 'G:\\llmmodels\\gguf\\b.gguf');
  assert.equal(perModel.c.modelPath, `${NEW}\\models\\gone\\c.gguf`);
  assert.deepEqual(json.localEngines.openaiCompatible.managed.libraryRoots, ['G:\\llmmodels\\gguf']);
  assert.deepEqual(changes, [
    {
      field: 'localEngines.openaiCompatible.managed.perModel.a.modelPath',
      from: `${OLD}\\models\\a\\a.gguf`,
      to: `${NEW}\\models\\a\\a.gguf`,
      targetExists: true,
    },
    {
      field: 'localEngines.openaiCompatible.managed.perModel.c.modelPath',
      from: `${OLD}\\models\\gone\\c.gguf`,
      to: `${NEW}\\models\\gone\\c.gguf`,
      targetExists: false,
    },
  ]);
});

test('remapShellConfig handles perModel entries with modelPath only, runtimePath only, both and neither', () => {
  const rt = `${OLD}\\runtimes\\b1\\llama-server.exe`;
  const { json, changes } = remapShellConfig(shellConfig({
    onlyModel: { modelPath: `${OLD}\\models\\m.gguf` },
    onlyRuntime: { runtimePath: rt, runtimeBuild: 9 },
    both: { modelPath: `${OLD}\\models\\n.gguf`, runtimePath: rt },
    neither: { engine: 'ollama' },
  }), OLD, NEW, { ...WIN, existsSync: () => true });
  const perModel = json.localEngines.openaiCompatible.managed.perModel;
  assert.equal(perModel.onlyModel.modelPath, `${NEW}\\models\\m.gguf`);
  assert.equal('runtimePath' in perModel.onlyModel, false);
  assert.equal(perModel.onlyRuntime.runtimePath, `${NEW}\\runtimes\\b1\\llama-server.exe`);
  assert.equal(perModel.onlyRuntime.runtimeBuild, 9);
  assert.equal(perModel.both.modelPath, `${NEW}\\models\\n.gguf`);
  assert.equal(perModel.both.runtimePath, `${NEW}\\runtimes\\b1\\llama-server.exe`);
  assert.deepEqual(perModel.neither, { engine: 'ollama' });
  assert.deepEqual(changes.map((change) => change.field).sort(), [
    'localEngines.openaiCompatible.managed.perModel.both.modelPath',
    'localEngines.openaiCompatible.managed.perModel.both.runtimePath',
    'localEngines.openaiCompatible.managed.perModel.onlyModel.modelPath',
    'localEngines.openaiCompatible.managed.perModel.onlyRuntime.runtimePath',
  ]);
});

test('remapShellConfig maps lastPickDir and tolerates a config with no managed section', () => {
  const { json, changes } = remapShellConfig(
    shellConfig({}, { lastPickDir: `${OLD}\\models` }),
    OLD,
    NEW,
    { ...WIN, existsSync: () => true },
  );
  assert.equal(json.localEngines.openaiCompatible.managed.lastPickDir, `${NEW}\\models`);
  assert.deepEqual(changes.map((change) => change.field), ['localEngines.openaiCompatible.managed.lastPickDir']);
  for (const empty of [{}, { localEngines: {} }, { localEngines: { openaiCompatible: { managed: { perModel: [] } } } }, null, []]) {
    assert.deepEqual(remapShellConfig(empty, OLD, NEW, { ...WIN, existsSync: () => true }).changes, []);
  }
});

test('remapShellConfig refuses a double match and names the field', () => {
  assert.throws(
    () => remapShellConfig(shellConfig({ a: { modelPath: `${OLD}\\x;${OLD}\\y` } }), OLD, NEW, { ...WIN, existsSync: () => true }),
    /perModel\.a\.modelPath/,
  );
});

test('remapProjects maps root_path, recomputes its root_id and leaves other projects alone', () => {
  const input = {
    schema_version: 1,
    projects: {
      general: { id: 'general', name: 'General', root_path: null, root_id: null },
      p1: { id: 'p1', name: 'P1', root_path: `${OLD}\\work\\p1`, root_id: 'abc' },
      p2: { id: 'p2', name: 'P2', root_path: 'D:\\Work\\other', root_id: 'def' },
      p3: { id: 'p3', name: 'P3', root_path: `${OLD}2\\p3`, root_id: 'ghi' },
    },
  };
  const { json, changes } = remapProjects(input, OLD, NEW, { ...WIN, existsSync: () => false });
  assert.equal(json.projects.general.root_path, null);
  assert.equal(json.projects.p1.root_path, `${NEW}\\work\\p1`);
  const rootId = workspaceRootId(`${NEW}\\work\\p1`, WIN);
  assert.equal(json.projects.p1.root_id, rootId);
  assert.equal(json.projects.p2.root_path, 'D:\\Work\\other');
  assert.equal(json.projects.p2.root_id, 'def');
  assert.equal(json.projects.p3.root_path, `${OLD}2\\p3`);
  assert.equal(json.projects.p3.root_id, 'ghi');
  assert.deepEqual(changes, [{
    field: 'projects.p1.root_path',
    from: `${OLD}\\work\\p1`,
    to: `${NEW}\\work\\p1`,
    targetExists: false,
  }, {
    field: 'projects.p1.root_id',
    from: 'abc',
    to: rootId,
    targetExists: true,
  }]);
});

// The project store rejects the whole file when a stored root_id is not the one derived from root_path
// (row 216 gate 1.8: the moved team host fell back to read-only, CMP-HOST-0006 on every create).
const STORE_OLD = path.join(os.tmpdir(), 'remap-old', 'jenny');
const P1 = 'project_0123456789abcdef0123456789abcdef';
const P2 = 'project_fedcba9876543210fedcba9876543210';
function storeDocument() {
  const now = '2026-12-06T00:00:00.000Z';
  const record = (id, rootPath) => normalizeProjectRecord({ id, name: id, root_path: rootPath, created_at: now }, { projectId: id });
  const general = createGeneralProject(now);
  return {
    schema_version: 1,
    projects: {
      [general.id]: general,
      [P1]: record(P1, path.join(STORE_OLD, 'team-host', 'projects', P1)),
      [P2]: record(P2, path.join(os.tmpdir(), 'elsewhere', P2)),
    },
  };
}

test('remapProjects keeps a valid project document valid for the project store', () => {
  const input = storeDocument();
  const newRoot = path.join(os.tmpdir(), 'remap-new', 'profile');
  assert.equal(validateProjectDocument(input).ok, true);
  const { json } = remapProjects(input, STORE_OLD, newRoot, { platform: process.platform, existsSync: () => true });
  assert.equal(json.projects[P1].root_path, path.join(newRoot, 'team-host', 'projects', P1));
  assert.notEqual(json.projects[P1].root_id, input.projects[P1].root_id);
  assert.deepEqual(json.projects[P2], input.projects[P2]);
  assert.equal(validateProjectDocument(json).ok, true);
});

test('remapProjects refuses a result the project store would reject', () => {
  // A relative new root is not a root the store can keep, so the remapped document would be rejected.
  assert.throws(() => remapProjects(storeDocument(), STORE_OLD, 'relative-root', { platform: process.platform, existsSync: () => true }),
    /project store would reject/);
});

test('detectIndent reads tabs, 4 spaces and 2 spaces, defaulting to 2', () => {
  assert.equal(detectIndent('{\n\t"a": 1\n}'), '\t');
  assert.equal(detectIndent('{\n    "a": 1\n}'), 4);
  assert.equal(detectIndent('{\n  "a": 1\n}'), 2);
  assert.equal(detectIndent('{"a":1}'), 2);
});

// --- CLI against a temp profile -------------------------------------------

function makeProfile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-remap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldRoot = path.join(root, 'old', 'jenny');
  const newRoot = path.join(root, 'new', 'profile');
  fs.mkdirSync(path.join(newRoot, 'team-host', 'profile'), { recursive: true });
  return {
    oldRoot,
    newRoot,
    shellFile: path.join(newRoot, 'shell-config.json'),
    projectsFile: path.join(newRoot, 'team-host', 'profile', 'projects.json'),
  };
}

function runWith(args) {
  const out = [];
  const err = [];
  const code = runCli(args, { stdout: { write: (text) => out.push(text) }, stderr: { write: (text) => err.push(text) } });
  return { code, out: out.join(''), err: err.join('') };
}

function shellText(oldRoot, { indent = '    ', bom = false, newline = '\n' } = {}) {
  const body = JSON.stringify(shellConfig({
    a: { modelPath: path.join(oldRoot, 'models', 'a.gguf') },
  }, { lastPickDir: path.join(oldRoot, 'models') }), null, indent.includes('\t') ? '\t' : indent.length);
  return `${bom ? '\ufeff' : ''}${body}${newline}`;
}

test('CLI writes a .pre-move.bak with the exact original bytes, keeps 4-space indent, BOM and trailing newline', (t) => {
  const p = makeProfile(t);
  const original = Buffer.from(shellText(p.oldRoot, { indent: '    ', bom: true }), 'utf8');
  fs.writeFileSync(p.shellFile, original);
  const result = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /perModel\.a\.modelPath: .* -> .* \[missing\]/);
  assert.deepEqual(fs.readFileSync(`${p.shellFile}.pre-move.bak`), original);
  const rewritten = fs.readFileSync(p.shellFile);
  assert.deepEqual([...rewritten.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = rewritten.toString('utf8').slice(1);
  assert.match(text, /\n {4}"localEngines"/);
  assert.equal(text.endsWith('}\n'), true);
  const parsed = JSON.parse(text);
  assert.equal(parsed.localEngines.openaiCompatible.managed.perModel.a.modelPath, path.join(p.newRoot, 'models', 'a.gguf'));
  assert.equal(parsed.localEngines.openaiCompatible.managed.lastPickDir, path.join(p.newRoot, 'models'));
  assert.equal(fs.existsSync(`${p.shellFile}.tmp-remap`), false);
});

test('CLI keeps tabs, CRLF and a missing trailing newline', (t) => {
  const p = makeProfile(t);
  const text = shellText(p.oldRoot, { indent: '\t', newline: '' }).replace(/\n/g, '\r\n');
  fs.writeFileSync(p.shellFile, text);
  assert.equal(runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]).code, 0);
  const rewritten = fs.readFileSync(p.shellFile, 'utf8');
  assert.match(rewritten, /\r\n\t"localEngines"/);
  assert.equal(rewritten.endsWith('}'), true);
  assert.equal(rewritten.includes('\n') && !/[^\r]\n/.test(rewritten), true, 'every newline is CRLF');
});

test('CLI remaps projects.json under team-host and reports a missing target', (t) => {
  const p = makeProfile(t);
  const existing = path.join(p.newRoot, 'work', 'p1');
  fs.mkdirSync(existing, { recursive: true });
  fs.writeFileSync(p.projectsFile, JSON.stringify({
    schema_version: 1,
    projects: {
      general: { id: 'general', root_path: null },
      p1: { id: 'p1', root_path: path.join(p.oldRoot, 'work', 'p1') },
      p2: { id: 'p2', root_path: path.join(p.oldRoot, 'work', 'p2') },
    },
  }, null, 2));
  const result = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /projects\.p2\.root_path: .* \[missing\]/);
  assert.doesNotMatch(result.out, /projects\.p1\.root_path: .*\[missing\]/);
  const parsed = JSON.parse(fs.readFileSync(p.projectsFile, 'utf8'));
  assert.equal(parsed.projects.p1.root_path, existing);
  assert.equal(fs.existsSync(`${p.projectsFile}.pre-move.bak`), true);
});

test('CLI refuses when a .bak already exists and writes nothing', (t) => {
  const p = makeProfile(t);
  const original = shellText(p.oldRoot);
  fs.writeFileSync(p.shellFile, original);
  fs.writeFileSync(`${p.shellFile}.pre-move.bak`, 'older backup');
  const result = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /pre-move\.bak/);
  assert.equal(fs.readFileSync(p.shellFile, 'utf8'), original);
  assert.equal(fs.readFileSync(`${p.shellFile}.pre-move.bak`, 'utf8'), 'older backup');
});

test('CLI --dry-run prints the changes and writes nothing', (t) => {
  const p = makeProfile(t);
  const original = shellText(p.oldRoot);
  fs.writeFileSync(p.shellFile, original);
  const result = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot, '--dry-run']);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /lastPickDir/);
  assert.equal(fs.readFileSync(p.shellFile, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(p.newRoot).sort(), ['shell-config.json', 'team-host']);
});

test('CLI does not rewrite a file with no changes and leaves no .bak', (t) => {
  const p = makeProfile(t);
  const text = `${JSON.stringify(shellConfig({ a: { modelPath: 'G:\\llmmodels\\gguf\\a.gguf' } }))}\n`;
  fs.writeFileSync(p.shellFile, text);
  const before = fs.statSync(p.shellFile).mtimeMs;
  const result = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]);
  assert.equal(result.code, 0, result.err);
  assert.equal(fs.readFileSync(p.shellFile, 'utf8'), text);
  assert.equal(fs.statSync(p.shellFile).mtimeMs, before);
  assert.equal(fs.existsSync(`${p.shellFile}.pre-move.bak`), false);
});

test('CLI exits non-zero on a missing argument, bad JSON and a double match, and writes nothing', (t) => {
  const p = makeProfile(t);
  assert.notEqual(runWith(['--old', p.oldRoot, '--profile', p.newRoot]).code, 0);
  assert.notEqual(runWith(['--old', p.oldRoot, '--new', p.newRoot]).code, 0);
  assert.notEqual(runWith(['--old', p.oldRoot, '--new', p.oldRoot, '--profile', p.newRoot]).code, 0);

  fs.writeFileSync(p.shellFile, '{ not json');
  const bad = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /shell-config\.json/);

  const doubled = JSON.stringify(shellConfig({ a: { modelPath: `${p.oldRoot}${path.sep}x;${p.oldRoot}${path.sep}y` } }));
  fs.writeFileSync(p.shellFile, doubled);
  fs.writeFileSync(p.projectsFile, JSON.stringify({ projects: { p1: { root_path: path.join(p.oldRoot, 'ok') } } }));
  const projectsBefore = fs.readFileSync(p.projectsFile, 'utf8');
  const result = runWith(['--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot]);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /perModel\.a\.modelPath/);
  assert.equal(fs.readFileSync(p.shellFile, 'utf8'), doubled);
  assert.equal(fs.readFileSync(p.projectsFile, 'utf8'), projectsBefore, 'a refusal on one file leaves the other untouched');
  assert.equal(fs.existsSync(`${p.shellFile}.pre-move.bak`), false);
  assert.equal(fs.existsSync(`${p.projectsFile}.pre-move.bak`), false);
});

test('the script entry point exits 0 on a dry run and non-zero without arguments', (t) => {
  const p = makeProfile(t);
  fs.writeFileSync(p.shellFile, shellText(p.oldRoot));
  const ok = spawnSync(process.execPath, [SCRIPT, '--old', p.oldRoot, '--new', p.newRoot, '--profile', p.newRoot, '--dry-run'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /lastPickDir/);
  const bad = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--old/);
});

// Row 216 step 2.3: models, engines and runtimes move from the profile into a storage root.
const { setModelsFolder, runCli: runSetModelsFolder } = require('../scripts/dev/storage-move/set-models-folder');

test('setModelsFolder remaps model and runtime paths into the root and sets storage.modelsFolder', () => {
  const profile = 'G:\\Jenny\\profile';
  const root = 'G:\\llmmodels\\jenny';
  const input = shellConfig({
    a: { modelPath: `${profile}\\models\\a\\a.gguf`, runtimePath: `${profile}\\runtimes\\b1\\llama-server.exe` },
    b: { modelPath: 'G:\\llmmodels\\gguf\\b\\b.gguf' },
  }, { lastPickDir: `${profile}\\models\\a` });
  const { json, changes } = setModelsFolder(input, profile, root, { ...WIN, existsSync: () => true });
  const managed = json.localEngines.openaiCompatible.managed;
  assert.equal(managed.perModel.a.modelPath, `${root}\\models\\a\\a.gguf`);
  assert.equal(managed.perModel.a.runtimePath, `${root}\\runtimes\\b1\\llama-server.exe`);
  assert.equal(managed.perModel.b.modelPath, 'G:\\llmmodels\\gguf\\b\\b.gguf');
  assert.equal(managed.lastPickDir, `${root}\\models\\a`);
  assert.deepEqual(json.storage, { modelsFolder: root });
  assert.deepEqual(changes.map((change) => change.field).sort(), [
    'localEngines.openaiCompatible.managed.lastPickDir',
    'localEngines.openaiCompatible.managed.perModel.a.modelPath',
    'localEngines.openaiCompatible.managed.perModel.a.runtimePath',
    'storage.modelsFolder',
  ]);
  assert.equal(input.storage, undefined, 'the input is not changed');
});

test('setModelsFolder keeps the same root and refuses a different one', () => {
  const same = setModelsFolder({ storage: { modelsFolder: 'G:\\llmmodels\\jenny' } }, 'G:\\Jenny\\profile', 'G:\\llmmodels\\jenny', WIN);
  assert.deepEqual(same.changes, []);
  assert.throws(() => setModelsFolder({ storage: { modelsFolder: 'D:\\other' } }, 'G:\\Jenny\\profile', 'G:\\llmmodels\\jenny', WIN),
    /already D:\\other/);
});

test('set-models-folder CLI writes its own backup beside an older .pre-move.bak and refuses to overwrite it', (t) => {
  const p = makeProfile(t);
  const root = path.join(path.dirname(p.newRoot), 'llmmodels');
  const original = JSON.stringify(shellConfig({ a: { modelPath: path.join(p.newRoot, 'models', 'a.gguf') } }), null, 2);
  fs.writeFileSync(p.shellFile, original);
  fs.writeFileSync(`${p.shellFile}.pre-move.bak`, 'phase 1 backup');
  const io = { stdout: { write: () => {} }, stderr: { write: () => {} } };
  assert.equal(runSetModelsFolder(['--profile', p.newRoot, '--root', root, '--dry-run'], io), 0);
  assert.equal(fs.readFileSync(p.shellFile, 'utf8'), original, 'a dry run writes nothing');
  assert.equal(runSetModelsFolder(['--profile', p.newRoot, '--root', root], io), 0);
  assert.equal(fs.readFileSync(`${p.shellFile}.pre-models.bak`, 'utf8'), original);
  assert.equal(fs.readFileSync(`${p.shellFile}.pre-move.bak`, 'utf8'), 'phase 1 backup');
  const written = JSON.parse(fs.readFileSync(p.shellFile, 'utf8'));
  assert.equal(written.storage.modelsFolder, root);
  assert.equal(written.localEngines.openaiCompatible.managed.perModel.a.modelPath, path.join(root, 'models', 'a.gguf'));
  fs.writeFileSync(p.shellFile, original);
  assert.equal(runSetModelsFolder(['--profile', p.newRoot, '--root', root], io), 1, 'an existing .pre-models.bak is never overwritten');
});
