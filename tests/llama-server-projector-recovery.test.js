'use strict';

// new-test-file: llama-server-runtime-choice.test.js reached the line cap. Row 262's reviewed
// projector evidence (the chooser's per-build verdicts) and the recovery bound to a failed
// launch (D: Use build and retry; E: Load text only once) are their own surface.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createRuntimeChooser } = require('../services/main/llama-server-runtime-choice');
const { cleanupTrackedResources } = require('./helpers/resource-cleanup');
const { KEY, TAG, ipcHarness, makeTree } = require('./helpers/llama-runtime-tree');

test.afterEach(async () => {
  await cleanupTrackedResources();
});

// ---- Row 262: projector evidence ----


const IDENTITY = ['llama-server.exe', 'llama-server-impl.dll', 'llama.dll', 'mtmd.dll'];
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const win = path.win32;
// The reviewed rows are for split Windows builds, so the chooser is asked as on Windows. The files live in
// memory under C:\, so the ranking is checked on every host (JB-319).
function memoryTree() {
  const files = new Map();
  const reads = new Map();
  const builds = new Map();
  const key = (file) => win.normalize(String(file)).toLowerCase();
  let clock = 1;
  const missing = (file) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  const under = (dir) => [...files.values()].map((entry) => entry.path)
    .filter((file) => key(file).startsWith(`${key(dir)}\\`));
  const lstatSync = (file) => {
    const entry = files.get(key(file));
    if (!entry && under(file).length === 0) throw missing(file);
    return { size: entry ? entry.text.length : 0, mtimeMs: entry ? entry.mtimeMs : 0,
      isFile: () => Boolean(entry), isDirectory: () => !entry, isSymbolicLink: () => false };
  };
  const readFileSync = (file) => {
    const entry = files.get(key(file));
    if (!entry) throw missing(file);
    return Buffer.from(entry.text);
  };
  const readdirSync = (dir) => [...new Set(under(dir).map((file) => file.slice(win.normalize(dir).length + 1).split('\\')[0]))];
  const write = (file, text) => files.set(key(file), { path: win.normalize(file), text, mtimeMs: clock += 1 });
  const root = 'C:\\jenny-runtime-choice';
  const model = win.join(root, 'models', 'Muse-Glimmer-1.5.gguf');
  write(model, '');
  return {
    root, model, write,
    remove: (file) => files.delete(key(file)),
    make(rel, build, archs) {
      const file = win.join(root, rel, 'llama-server.exe');
      write(file, '');
      reads.set(key(file), archs);
      builds.set(key(file), build);
      return file;
    },
    fsImpl: { lstatSync, statSync: lstatSync, readFileSync, readdirSync, promises: { readFile: async (file) => readFileSync(file) } },
    archSupportImpl: (file, architecture) => (reads.get(key(file))?.includes(architecture) ? 'yes' : 'no'),
    validateImpl: async (file) => (builds.has(key(file)) ? { ok: true, build: builds.get(key(file)) } : { ok: false, reason: 'runtime_probe_failed' }),
  };
}

// Writes a build's split Windows files with content unique to `seed`; answers the digests a reviewed row records.
function identify(tree, binaryPath, seed) {
  const digests = {};
  for (const name of IDENTITY) {
    const text = `${seed}:${name}`;
    tree.write(win.join(win.dirname(binaryPath), name), text);
    digests[name] = sha(text);
  }
  return digests;
}
const row = (build, verdict, sha256, extra = {}) => ({
  platform: 'win32', build, architecture: 'muse-glimmer', projectorType: 'muse-glimmer-1.5', verdict, sha256, ...extra,
});

function projectorChooser(tree, { bundled, rows, managed, enabled = true, projectorType = 'muse-glimmer-1.5', reads = null }) {
  const state = { managed, enabled, projectorReads: 0 };
  const chooser = createRuntimeChooser({
    platform: 'win32',
    fsImpl: tree.fsImpl,
    catalog: { minBuildFor: () => 0, refresh: async () => ({ ok: false }) },
    getManaged: () => state.managed,
    resolveBundledPath: () => bundled,
    isEnabled: () => state.enabled,
    readArchitecture: () => 'muse-glimmer',
    readProjectorType: reads || (() => { state.projectorReads += 1; return projectorType; }),
    projectorCompat: rows,
    validateImpl: tree.validateImpl,
    archSupportImpl: tree.archSupportImpl,
  });
  return { chooser, state };
}

function glimmerTree() {
  const tree = memoryTree();
  const bundled = tree.make('bundled', 10749, ['muse-glimmer']);
  const reader = tree.make('runtimes/llama-b13514-cuda13.5', 13514, ['muse-glimmer']);
  const untested = tree.make('runtimes/llama-b12977', 12977, ['muse-glimmer']);
  const projector = win.join(win.dirname(tree.model), 'mmproj-Muse-Glimmer-1.5-30B-BF16.gguf');
  tree.write(projector, 'projector');
  const rows = [row(10749, 'rejects', identify(tree, bundled, 'bundled')), row(13514, 'reads', identify(tree, reader, 'reader'))];
  identify(tree, untested, 'untested');
  const managed = { runtimeRoots: [win.join(tree.root, 'runtimes')], perModel: {} };
  return { tree, bundled, reader, untested, projector, rows, managed };
}

test('a reviewed projector rejection on the bundled build picks the reviewed reader, and only then', async () => {
  const g = glimmerTree();
  const { chooser, state } = projectorChooser(g.tree, g);
  await chooser.prepare();
  const choice = chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector });
  assert.equal(choice.binaryPath, g.reader);
  assert.deepEqual([choice.build, choice.reason, choice.projectorType], [13514, 'projector', 'muse-glimmer-1.5']);
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model }), null, 'a text launch keeps the bundled build');
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector, savedRuntimePath: g.untested }), null, 'a saved build wins');
  assert.equal(chooser.projectorVerdict(g.untested, 'muse-glimmer', 'muse-glimmer-1.5'), 'unknown');
  assert.equal(chooser.projectorVerdict(g.reader, 'muse-glimmer', 'other-projector'), 'unknown');

  const options = chooser.optionsFor({ modelPath: g.tree.model, projectorPath: g.projector });
  assert.equal(options.projectorType, 'muse-glimmer-1.5');
  assert.deepEqual(options.current, { source: 'auto', build: 13514, label: 'b13514', reason: 'projector', projector: 'reads' });
  assert.deepEqual(options.candidates.map((item) => [item.build, item.projector]), [[12977, 'unknown']], 'a reviewed rejecter is never offered');
  assert.equal(JSON.stringify(options).includes(g.tree.root), false);
  // Pinned to bundled by hand, the options say why it fails and rank the reviewed reader first.
  const pinned = chooser.optionsFor({ modelPath: g.tree.model, projectorPath: g.projector, savedRuntimePath: g.bundled });
  assert.deepEqual(pinned.current, { source: 'saved', build: 10749, label: 'runtime', projector: 'rejects' });
  assert.deepEqual(pinned.candidates.map((item) => [item.build, item.projector]), [[13514, 'reads'], [12977, 'unknown']]);
  // The type is read once per file identity.
  assert.equal(state.projectorReads, 1);
  state.enabled = false;
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null, 'automatic selection off');
});

test('unknown support keeps the existing choice: another type, unread metadata, no reviewed reader', async () => {
  const g = glimmerTree();
  for (const projectorType of ['other-projector', '', '<img src=x>', 'x'.repeat(41)]) {
    const { chooser } = projectorChooser(g.tree, { ...g, projectorType });
    await chooser.prepare();
    assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null, JSON.stringify(projectorType));
    const answer = chooser.optionsFor({ modelPath: g.tree.model, projectorPath: g.projector });
    // A well-formed type is named; anything else never reaches the answer.
    assert.equal(answer.projectorType, projectorType === 'other-projector' ? 'other-projector' : undefined);
    assert.equal(answer.current.source, 'bundled');
  }
  const throwing = projectorChooser(g.tree, { ...g, reads: () => { throw new Error('malformed'); } });
  await throwing.chooser.prepare();
  assert.equal(throwing.chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null);
  // A rejection with no reviewed reader trusted keeps bundled, so the failure stays specific.
  const onlyRejection = projectorChooser(g.tree, { ...g, rows: [g.rows[0]] });
  await onlyRejection.chooser.prepare();
  assert.equal(onlyRejection.chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null);
  // A missing projector file reads as no projector.
  const { chooser } = projectorChooser(g.tree, g);
  await chooser.prepare();
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: `${g.projector}.gone` }), null);
});

test('a build number or folder name alone is no evidence, and a replaced file drops it', async () => {
  const g = glimmerTree();
  // Another b13514 with other bytes, and the reviewed one renamed: only the bytes count.
  const lookalike = g.tree.make('runtimes/llama-b13514-lookalike', 13514, ['muse-glimmer']);
  identify(g.tree, lookalike, 'lookalike');
  const { chooser } = projectorChooser(g.tree, g);
  await chooser.prepare();
  assert.equal(chooser.projectorVerdict(lookalike, 'muse-glimmer', 'muse-glimmer-1.5'), 'unknown');
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }).binaryPath, g.reader);

  // JB-318: replacing the reader's multimodal library retires its evidence at once, before the next prepare().
  g.tree.write(win.join(win.dirname(g.reader), 'mtmd.dll'), 'replaced, and longer than before');
  assert.equal(chooser.projectorVerdict(g.reader, 'muse-glimmer', 'muse-glimmer-1.5'), 'unknown');
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null);
  await chooser.prepare();
  assert.equal(chooser.projectorVerdict(g.reader, 'muse-glimmer', 'muse-glimmer-1.5'), 'unknown');
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null);
  // Restored bytes restore it; a missing file of the split build never matches.
  identify(g.tree, g.reader, 'reader');
  await chooser.prepare();
  assert.equal(chooser.projectorVerdict(g.reader, 'muse-glimmer', 'muse-glimmer-1.5'), 'reads');
  g.tree.remove(win.join(win.dirname(g.reader), 'llama-server-impl.dll'));
  await chooser.prepare();
  assert.equal(chooser.projectorVerdict(g.reader, 'muse-glimmer', 'muse-glimmer-1.5'), 'unknown');
  // A changed bundled build is no longer a known rejecter: the launch keeps it.
  identify(g.tree, g.reader, 'reader');
  g.tree.write(win.join(win.dirname(g.bundled), 'llama.dll'), 'a new bundle, longer than the reviewed one');
  await chooser.prepare();
  assert.equal(chooser.projectorVerdict(g.bundled, 'muse-glimmer', 'muse-glimmer-1.5'), 'unknown');
  assert.equal(chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector }), null);
});

test('a reviewed reader ranks first even when newer untested builds would fill the list', async () => {
  const g = glimmerTree();
  for (const build of [14000, 14100, 14200]) identify(g.tree, g.tree.make(`runtimes/llama-b${build}`, build, ['muse-glimmer']), `b${build}`);
  const { chooser } = projectorChooser(g.tree, g);
  await chooser.prepare();
  const pinned = chooser.optionsFor({ modelPath: g.tree.model, projectorPath: g.projector, savedRuntimePath: g.bundled });
  assert.deepEqual(pinned.candidates.map((item) => item.build), [13514, 14200, 14100]);
  // Without a projector the order is today's: architecture readers, newest first.
  const text = chooser.optionsFor({ modelPath: g.tree.model, savedRuntimePath: g.bundled });
  assert.deepEqual(text.candidates.map((item) => item.build), [14200, 14100, 14000]);
  assert.equal(text.candidates.some((item) => 'projector' in item), false);
});

test('the projector type is read again only when the file changes', async () => {
  const g = glimmerTree();
  const { chooser, state } = projectorChooser(g.tree, g);
  await chooser.prepare();
  for (let i = 0; i < 3; i += 1) chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector });
  assert.equal(state.projectorReads, 1);
  g.tree.write(g.projector, 'a replaced projector file');
  chooser.chooseFor({ modelPath: g.tree.model, projectorPath: g.projector });
  assert.equal(state.projectorReads, 2);
});

test('the shipped rows name full digests for the four files of each build', () => {
  const { PROJECTOR_COMPAT } = require('../services/main/llama-server-runtime-choice');
  assert.ok(PROJECTOR_COMPAT.length >= 2);
  for (const item of PROJECTOR_COMPAT) {
    assert.ok(['reads', 'rejects'].includes(item.verdict));
    assert.deepEqual(Object.keys(item.sha256).sort(), [...IDENTITY].sort());
    for (const digest of Object.values(item.sha256)) assert.match(digest, /^[0-9a-f]{64}$/);
    if (item.chatTemplate !== undefined) assert.equal(item.chatTemplate, 'rejects');
  }
  const bundled = PROJECTOR_COMPAT.find((item) => item.build === 10749 && item.architecture === 'muse-glimmer');
  assert.equal(bundled.chatTemplate, 'rejects', 'checkpoint E: 10749 cannot parse the Glimmer 1.5 chat template either');
});

test('a reviewed chat template rejection is told only for the reviewed build and projector type', async () => {
  const g = glimmerTree();
  g.rows[0] = { ...g.rows[0], chatTemplate: 'rejects' };
  const { chooser } = projectorChooser(g.tree, g);
  await chooser.prepare();
  const verdict = (binaryPath, projectorType = 'muse-glimmer-1.5') => chooser.chatTemplateVerdict({ binaryPath, modelPath: g.tree.model, projectorType });
  assert.equal(verdict(g.bundled), 'rejects');
  assert.equal(verdict(g.reader), 'unknown', 'a reviewed reader row says nothing about the template');
  assert.equal(verdict(g.untested), 'unknown', 'no reviewed row');
  assert.equal(verdict(g.bundled, 'other-projector'), 'unknown');
  assert.equal(verdict(g.bundled, ''), 'unknown');
  assert.equal(chooser.projectorVerdict(g.bundled, 'muse-glimmer', 'muse-glimmer-1.5'), 'rejects', 'the projector verdict is unchanged');
});

// ---- Row 262 D: a recovery bound to the failed launch ----

test('runtimeOptions after a failed load names the failure in bounded fields only', async () => {
  const tree = makeTree();
  const bundled = tree.make('bundled', 11513, ['lfm2']);
  tree.make('runtimes/llama-b12098', 12098, ['lfm3']);
  const managed = { runtimeRoots: [path.join(tree.root, 'runtimes')], perModel: { [KEY]: { engine: 'llama-server', tag: TAG, modelPath: tree.model } } };
  const h = ipcHarness({ tree, managed, bundled });
  const projector = path.join(path.dirname(tree.model), 'mmproj.gguf');
  const failure = {
    attempt: 'a1b2c3d4e5f60718', modelKey: KEY, reason: 'llama_server_model_unsupported:bundled:projector', projectorType: 'muse-glimmer-1.5',
    exitCode: 1, runtimeSource: 'bundled', binaryPath: bundled, modelPath: tree.model, projectorPath: projector, at: Date.parse('2026-12-21T13:51:15Z'),
  };
  Object.assign(h.manager, { getLastFailure: () => ({ ...failure }), binaryOverrideActive: () => false });
  await h.call('llamaServer.runtimeOptions', { modelTag: TAG });
  const options = await h.call('llamaServer.runtimeOptions', { modelTag: TAG, afterFailedLoad: true });
  assert.deepEqual(options.failure, {
    attempt: 'a1b2c3d4e5f60718', cause: 'projector', source: 'bundled', projectorType: 'muse-glimmer-1.5', build: 11513, exitCode: 1, at: '2026-12-21T13:51:15.000Z',
  });
  assert.equal(JSON.stringify(options).includes(tree.root), false);
  assert.equal('override' in options, false);
  assert.equal('failure' in await h.call('llamaServer.runtimeOptions', { modelTag: TAG }), false, 'only when asked from a failed load');
  // Another model's failure, or a malformed record, is not this model's.
  failure.modelKey = 'other-model';
  assert.equal('failure' in await h.call('llamaServer.runtimeOptions', { modelTag: TAG, afterFailedLoad: true }), false);
  failure.modelKey = KEY;
  failure.attempt = 'C:\\not-an-id';
  assert.equal('failure' in await h.call('llamaServer.runtimeOptions', { modelTag: TAG, afterFailedLoad: true }), false);
  failure.attempt = 'a1b2c3d4e5f60718';
  failure.projectorType = '<img src=x>';
  assert.equal('projectorType' in (await h.call('llamaServer.runtimeOptions', { modelTag: TAG, afterFailedLoad: true })).failure, false);
  h.manager.binaryOverrideActive = () => true;
  assert.equal((await h.call('llamaServer.runtimeOptions', { modelTag: TAG, afterFailedLoad: true })).override, true);
});

test('a bound Use build saves only for the failure, model, file pair and build it was offered for', async () => {
  const tree = makeTree();
  const bundled = tree.make('bundled', 11513, ['lfm2']);
  tree.make('runtimes/llama-b12098', 12098, ['lfm3']);
  const b11950 = tree.make('runtimes/llama-b11950', 11950, ['lfm3']);
  const managed = { runtimeRoots: [path.join(tree.root, 'runtimes')], perModel: { [KEY]: { engine: 'llama-server', tag: TAG, modelPath: tree.model } } };
  const h = ipcHarness({ tree, managed, bundled });
  const projector = path.join(path.dirname(tree.model), 'mmproj.gguf');
  const live = {
    failure: { attempt: 'a1b2c3d4e5f60718', modelKey: KEY, reason: 'llama_server_model_unsupported:bundled:projector', runtimeSource: 'bundled', binaryPath: bundled, modelPath: tree.model, projectorPath: projector, at: 1 },
    override: false, cleanup: false, projector,
  };
  Object.assign(h.manager, {
    getLastFailure: () => (live.failure ? { ...live.failure } : null),
    binaryOverrideActive: () => live.override,
    cleanupUnconfirmed: () => live.cleanup,
    resolveModelPair: (_tag, modelPath) => ({ modelPath: modelPath || tree.model, projectorPath: live.projector }),
  });
  const { candidates } = await h.call('llamaServer.runtimeOptions', { modelTag: TAG, afterFailedLoad: true });
  const id = candidates.find((item) => item.label === 'b11950').id;
  const use = (extra = {}) => h.call('llamaServer.useRuntimeBuild', { modelTag: TAG, id, attempt: 'a1b2c3d4e5f60718', ...extra });

  assert.deepEqual(await use({ attempt: 'zz' }), { ok: false, reason: 'stale_failure' }, 'a malformed attempt is refused, not unbound');
  assert.deepEqual(await use({ attempt: 'ffffffffffffffff' }), { ok: false, reason: 'stale_failure' });
  live.override = true;
  assert.deepEqual(await use(), { ok: false, reason: 'env_override' });
  live.override = false;
  live.cleanup = true;
  assert.deepEqual(await use(), { ok: false, reason: 'cleanup_pending' });
  live.cleanup = false;
  live.projector = path.join(path.dirname(tree.model), 'mmproj-replaced.gguf');
  assert.deepEqual(await use(), { ok: false, reason: 'stale_failure' }, 'the file pair changed');
  live.projector = projector;
  assert.deepEqual(await use({ id: 'feedfacefeedface' }), { ok: false, reason: 'stale_option' });
  assert.equal(h.state.managed.perModel[KEY].runtimePath, undefined, 'no refusal saved anything');

  // A stop or another launch during the build's probe retires the failure: checked again before the save.
  const probe = tree.validateCalls.push.bind(tree.validateCalls);
  let seen = 0;
  tree.validateCalls.push = (candidate) => {
    if (String(candidate).toLowerCase() === b11950.toLowerCase() && (seen += 1) === 2) live.failure = null;
    return probe(candidate);
  };
  assert.deepEqual(await use(), { ok: false, reason: 'stale_failure' });
  assert.equal(h.state.managed.perModel[KEY].runtimePath, undefined);

  live.failure = { ...live.failure || {}, attempt: 'a1b2c3d4e5f60718', modelKey: KEY, modelPath: tree.model, projectorPath: projector };
  tree.validateCalls.push = probe;
  assert.deepEqual(await use(), { ok: true, build: 11950 });
  assert.equal(h.state.managed.perModel[KEY].runtimePath, b11950);
  assert.equal(h.state.managed.perModel[KEY].runtimeBuild, 11950);
});

// ---- Row 262 E: Load text only once ----

test('loadTextOnce arms one text-only launch only for this model\'s current projector failure', async () => {
  const tree = makeTree();
  const bundled = tree.make('bundled', 11513, ['lfm2']);
  const managed = { runtimeRoots: [], perModel: { [KEY]: { engine: 'llama-server', tag: TAG, modelPath: tree.model } } };
  // No auto_runtime_pick: the text-only load chooses no build.
  const h = ipcHarness({ tree, managed, bundled, flagOn: false });
  const projector = path.join(path.dirname(tree.model), 'mmproj.gguf');
  const live = {
    failure: { attempt: 'a1b2c3d4e5f60718', modelKey: KEY, reason: 'llama_server_model_unsupported:custom:projector', modelPath: tree.model, projectorPath: projector },
    cleanup: false, projector,
  };
  const armed = [];
  Object.assign(h.manager, {
    getLastFailure: () => (live.failure ? { ...live.failure } : null),
    cleanupUnconfirmed: () => live.cleanup,
    resolveModelPair: (_tag, modelPath) => ({ modelPath: modelPath || tree.model, projectorPath: live.projector }),
    armTextOnce: (tag) => { armed.push(tag); return true; },
  });
  const arm = (payload = { modelTag: TAG }) => h.call('llamaServer.loadTextOnce', payload);
  assert.deepEqual(await arm({ modelTag: 'nope' }), { ok: false, reason: 'unknown_model' });
  live.cleanup = true;
  assert.deepEqual(await arm(), { ok: false, reason: 'cleanup_pending' });
  live.cleanup = false;
  live.projector = path.join(path.dirname(tree.model), 'mmproj-replaced.gguf');
  assert.deepEqual(await arm(), { ok: false, reason: 'stale_failure' }, 'the file pair changed');
  live.projector = projector;
  live.failure.reason = 'llama_server_model_unsupported:custom';
  assert.deepEqual(await arm(), { ok: false, reason: 'stale_failure' }, 'only a projector failure loads without its projector');
  live.failure.reason = 'llama_server_model_unsupported:custom:projector';
  live.failure.modelKey = 'other-model';
  assert.deepEqual(await arm(), { ok: false, reason: 'stale_failure' });
  live.failure.modelKey = KEY;
  live.failure.chatTemplate = 'rejects';
  assert.deepEqual(await arm(), { ok: false, reason: 'chat_template_rejects' }, 'a reviewed build that cannot read the template either');
  delete live.failure.chatTemplate;
  assert.deepEqual(armed, [], 'no refusal armed anything');
  assert.deepEqual(await arm(), { ok: true });
  assert.deepEqual(armed, [TAG]);
  assert.equal(h.state.managed.perModel[KEY].runtimePath, undefined, 'nothing is saved');
  // JB-317: a throwing check answers a reason code, not a raw error with the path in it.
  const { resolveModelPair } = h.manager;
  h.manager.resolveModelPair = () => { throw new Error(`EACCES: ${tree.model}`); };
  assert.deepEqual(await arm(), { ok: false, reason: 'load_text_once_failed' });
  h.manager.resolveModelPair = resolveModelPair;
  live.failure = null;
  assert.deepEqual(await arm(), { ok: false, reason: 'stale_failure' }, 'a stop or another launch retires it');
  // Only the main window may ask.
  assert.equal((await h.call('llamaServer.loadTextOnce', { modelTag: TAG }, { sender: 'webview' })).code, 'ipc_sender_unauthorized');
  const unguarded = ipcHarness({ tree, managed, bundled, authorization: null });
  Object.assign(unguarded.manager, { armTextOnce: () => { throw new Error('must not arm'); } });
  assert.equal((await unguarded.call('llamaServer.loadTextOnce', { modelTag: TAG })).code, 'ipc_sender_unauthorized');
});
