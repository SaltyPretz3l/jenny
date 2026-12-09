'use strict';

// Row 205 S5b: a model's "Extra arguments". What may be typed, what main keeps
// when the renderer saves, that the dialog is the only way a new list lands,
// and that the launch passes the saved list after the profile's.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_EXTRA_ARGS, MAX_EXTRA_ARGS_TEXT, checkExtraArgs, formatExtraArgs, parseExtraArgsText,
} = require('../services/llama-server-extra-args');
const {
  createExtraArgsConfirmations, reconcileExtraArgs, registerLlamaServerExtraArgsIpc,
} = require('../services/main/llama-server-extra-args-gate');
const { reconcileManagedRuntimePaths, writeManagedPatch } = require('../services/main/llama-server-runtime');
const { normalizeManagedLlamaServer } = require('../services/shell-config-engines');
const { ownsPlacement } = require('../services/backend/llama-server-memory-fit');
const { resolveLaunchAcceleration } = require('../services/main/llama-server-acceleration-launch');
const { getBridgeChannel } = require('../services/ipc-contract');

const TAG = 'qwen4:9b';
const KEY = 'qwen4-9b';
const GUIDE = ['--load-mode', 'mmap', '--lazy-mode', 'on'];

test('typed text splits like a command line and round-trips through the one-line form', () => {
  assert.deepEqual(parseExtraArgsText('  --load-mode mmap\t--lazy-mode on ').args, GUIDE);
  assert.deepEqual(parseExtraArgsText('').args, []);
  assert.deepEqual(
    parseExtraArgsText('--chat-template-file "C:\\My Models\\t.jinja" --seed -1 --x=\'a b\'').args,
    ['--chat-template-file', 'C:\\My Models\\t.jinja', '--seed', '-1', '--x=a b']
  );
  const awkward = ['--a', 'b c', 'd"e f', 'g"h\'i j', 'plain'];
  assert.deepEqual(parseExtraArgsText(formatExtraArgs(awkward)).args, awkward);
  assert.equal(parseExtraArgsText('--a "b').reason, 'quote');
  assert.equal(parseExtraArgsText('mmap --a').reason, 'not_option');
  assert.equal(parseExtraArgsText(`--a ${'x'.repeat(MAX_EXTRA_ARGS_TEXT)}`).reason, 'too_long');
  assert.equal(parseExtraArgsText(Array(MAX_EXTRA_ARGS + 1).fill('-v').join(' ')).reason, 'too_many');
  for (const hidden of ['\n', '\u202e', '\u200b', '\u2028', '\u0085']) {
    assert.equal(parseExtraArgsText(`--a b${hidden}c`).reason, 'control_char', JSON.stringify(hidden));
  }
  assert.equal(parseExtraArgsText(null).reason, 'invalid');
});

test('options Jenny sets, and options that reach outside, are refused by name', () => {
  for (const text of ['-m x.gguf', '--model=x.gguf', '--port 9', '--host 0.0.0.0', '-c 4096', '--ctx_size 4096',
    '--api-key k', '--no-slots', '--alias x']) {
    assert.equal(parseExtraArgsText(text).reason, 'managed', text);
  }
  for (const text of ['-hf a/b', '--hf_repo a/b', '--hf-repo-draft a/b', '--model-url u', '--mmproj-url u',
    '--log-file f', '--slot-save-path d', '--path d', '--rpc h:1', '--ssl-key-file f', '--tools all', '--agent',
    '--models-dir d', '--mcp-servers-json {}', '--cors-origins *', '--fim-qwen-7b-default', '--some-new-url u',
    '--api-prefix /x', '-v --docker-repo a/b', '--video-ffmpeg-dir C:/x', '--video_ffmpeg_dir C:/x']) {
    assert.equal(parseExtraArgsText(text).reason, 'outside', text);
  }
  assert.equal(parseExtraArgsText('--hf_repo a/b').flag, '--hf-repo');
  // A value is not an option name, and an ordinary option passes.
  assert.equal(parseExtraArgsText('--chat-template model -ngl 20 --spec-type none').ok, true);
  assert.equal(checkExtraArgs(['--a', ' padded']).reason, 'invalid');
  assert.equal(checkExtraArgs('--a').reason, 'invalid');
  assert.equal(ownsPlacement(['--n_gpu_layers', '20']), true);
  assert.equal(ownsPlacement(GUIDE), false);
});

test('a saved list survives the config normalizer only inside the rule, and is omitted when empty', () => {
  const normalize = (extraArgs) => normalizeManagedLlamaServer({
    perModel: { [KEY]: { engine: 'llama-server', tag: TAG, ...(extraArgs === undefined ? {} : { extraArgs }) } },
  }).perModel[KEY];
  assert.deepEqual(normalize(GUIDE).extraArgs, GUIDE);
  for (const bad of [[], ['--port', '1'], ['--hf-repo', 'a/b'], 'text', [1], undefined]) {
    assert.equal(Object.prototype.hasOwnProperty.call(normalize(bad), 'extraArgs'), false, JSON.stringify(bad));
  }
});

test('a changed list is kept only when the main dialog confirmed exactly that list', () => {
  const confirmations = createExtraArgsConfirmations();
  const saved = { engine: 'llama-server', extraArgs: ['-v'] };
  const verdict = (raw) => reconcileExtraArgs(raw, saved, KEY, confirmations);
  assert.deepEqual(verdict({}), { args: ['-v'], accepted: false, rejected: false });
  assert.deepEqual(verdict({ extraArgs: ['-v'] }), { args: ['-v'], accepted: false, rejected: false });
  assert.deepEqual(verdict({ extraArgs: [] }), { args: [], accepted: false, rejected: false });
  assert.deepEqual(verdict({ extraArgs: GUIDE }), { args: ['-v'], accepted: false, rejected: true });
  assert.deepEqual(verdict({ extraArgs: 'text' }), { args: ['-v'], accepted: false, rejected: true });
  confirmations.record(KEY, GUIDE);
  assert.deepEqual(verdict({ extraArgs: [...GUIDE, '-v'] }).rejected, true, 'not the confirmed list');
  assert.deepEqual(reconcileExtraArgs({ extraArgs: GUIDE }, saved, 'other-model', confirmations).rejected, true);
  assert.deepEqual(verdict({ extraArgs: GUIDE }), { args: GUIDE, accepted: true, rejected: false });
  // An acceptance nobody saved lapses.
  let clock = 0;
  const brief = createExtraArgsConfirmations({ now: () => clock, ttlMs: 1000 });
  brief.record(KEY, GUIDE);
  clock = 1000;
  assert.equal(brief.has(KEY, GUIDE), true);
  clock = 1001;
  assert.equal(brief.has(KEY, GUIDE), false);
  // A confirmation never widens the rule.
  confirmations.record(KEY, ['--port', '1']);
  assert.equal(verdict({ extraArgs: ['--port', '1'] }).rejected, true);

  const patch = reconcileManagedRuntimePaths(
    { perModel: { [KEY]: { engine: 'llama-server', extraArgs: GUIDE }, 'b-1': { engine: 'ollama' } } },
    { persisted: { perModel: { [KEY]: saved, 'b-1': { engine: 'llama-server', extraArgs: ['-v'] } } } }
  );
  assert.deepEqual(patch.patch.perModel[KEY].extraArgs, ['-v'], 'no registry: nothing new lands');
  assert.deepEqual(patch.rejectedArgKeys, [KEY]);
  assert.deepEqual(patch.patch.perModel['b-1'], { engine: 'ollama', extraArgs: ['-v'] }, 'kept across an engine switch');
});

function settingsService(perModel = {}) {
  const state = { managed: normalizeManagedLlamaServer({ perModel }) };
  return {
    state,
    getState: () => ({ featureOverrides: {} }),
    getLocalEngines: () => ({ openaiCompatible: { managed: state.managed } }),
    updateManagedLlamaServer(patch) {
      const merged = { ...state.managed.perModel };
      for (const [key, value] of Object.entries(patch.perModel || {})) {
        if (value === null) delete merged[key];
        else merged[key] = value;
      }
      if (!state.blockWrites) state.managed = normalizeManagedLlamaServer({ ...state.managed, perModel: merged });
    },
  };
}

function ipcHarness({ perModel, response = 0, flag = '1', authorize = () => true } = {}) {
  const service = settingsService(perModel);
  const confirmations = createExtraArgsConfirmations();
  const handlers = new Map();
  const dialogs = [];
  const logs = [];
  registerLlamaServerExtraArgsIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    shellConfigService: service,
    confirmations,
    getMainWindow: () => 'main-window',
    dialogImpl: { showMessageBox: async (win, options) => { dialogs.push(options); return { response }; } },
    authorization: { authorize, unauthorizedResult: () => ({ ok: false, authorized: false, code: 'ipc_sender_unauthorized' }) },
    env: { JENNY_ENABLE_LLAMA_SERVER_ACCELERATION: flag },
    log: (...line) => logs.push(line),
  });
  const call = (payload) => handlers.get(getBridgeChannel('llamaServer.extraArgs', 'invoke'))({ sender: {} }, payload);
  const save = (extraArgs) => writeManagedPatch({
    shellConfigService: service,
    patch: { perModel: { [KEY]: { engine: 'llama-server', tag: TAG, extraArgs } } },
    extraArgsConfirmed: confirmations,
    log: (...line) => logs.push(line),
  });
  return { call, save, service, confirmations, dialogs, logs };
}

test('checking says what the options do; only an accepted dialog lets the list be saved, once', async () => {
  const h = ipcHarness({ perModel: { [KEY]: { engine: 'llama-server', tag: TAG } } });
  assert.deepEqual(await h.call({ modelTag: TAG, text: '-ngl 20 --spec-type none' }), {
    ok: true, args: ['-ngl', '20', '--spec-type', 'none'], ownsPlacement: true, ownsDrafting: true, confirmed: false,
  });
  assert.deepEqual(await h.call({ modelTag: TAG, text: '--port 1' }), { ok: false, reason: 'managed', flag: '--port' });
  assert.equal((await h.call({ modelTag: '', text: '-v' })).reason, 'unknown_model');
  assert.equal(h.dialogs.length, 0, 'checking never opens the dialog');
  h.save(GUIDE);
  assert.equal(h.service.state.managed.perModel[KEY].extraArgs, undefined, 'unconfirmed: not saved');

  const text = '--load-mode mmap --lazy-mode on';
  const accepted = await h.call({ modelTag: TAG, text, confirm: true });
  assert.equal(accepted.confirmed, true);
  assert.equal(h.dialogs.length, 1);
  assert.match(h.dialogs[0].message, /qwen4:9b/);
  assert.ok(h.dialogs[0].detail.startsWith(text), 'the dialog shows the exact arguments');
  assert.equal(h.dialogs[0].defaultId, 1, 'Cancel is the default button');
  h.save(GUIDE);
  assert.deepEqual(h.service.state.managed.perModel[KEY].extraArgs, GUIDE);
  // Spent: the same list for a cleared entry needs the dialog again.
  h.save([]);
  assert.equal(h.service.state.managed.perModel[KEY].extraArgs, undefined, 'clearing needs no dialog');
  h.save(GUIDE);
  assert.equal(h.service.state.managed.perModel[KEY].extraArgs, undefined);
  assert.ok(!JSON.stringify(h.logs).includes('lazy-mode'), 'arguments are never logged');
});

test('Cancel saves nothing, an unchanged or empty list asks nothing, and a failed write keeps the confirmation', async () => {
  const cancelled = ipcHarness({ perModel: { [KEY]: { engine: 'llama-server', tag: TAG, extraArgs: ['-v'] } }, response: 1 });
  assert.equal((await cancelled.call({ modelTag: TAG, text: '--lazy-mode on', confirm: true })).confirmed, false);
  cancelled.save(['--lazy-mode', 'on']);
  assert.deepEqual(cancelled.service.state.managed.perModel[KEY].extraArgs, ['-v']);
  assert.equal((await cancelled.call({ modelTag: TAG, text: '-v', confirm: true })).confirmed, true);
  assert.equal((await cancelled.call({ modelTag: TAG, text: '  ', confirm: true })).confirmed, true);
  assert.equal(cancelled.dialogs.length, 1, 'only the changed list asked');

  const blocked = ipcHarness({ perModel: { [KEY]: { engine: 'llama-server', tag: TAG } } });
  await blocked.call({ modelTag: TAG, text: '-v', confirm: true });
  blocked.service.state.blockWrites = true;
  blocked.save(['-v']);
  assert.equal(blocked.confirmations.has(KEY, ['-v']), true, 'Apply can be tried again');
  blocked.service.state.blockWrites = false;
  blocked.save(['-v']);
  assert.equal(blocked.confirmations.has(KEY, ['-v']), false);

  const off = ipcHarness({ flag: '0' });
  assert.deepEqual(await off.call({ modelTag: TAG, text: '-v', confirm: true }), { ok: false, reason: 'flag_off' });
  const stranger = ipcHarness({ authorize: () => false });
  assert.equal((await stranger.call({ modelTag: TAG, text: '-v', confirm: true })).code, 'ipc_sender_unauthorized');
  assert.equal(off.dialogs.length + stranger.dialogs.length, 0);
});

test('the launch hands the model\'s options to acceleration after the profile\'s', async () => {
  const seen = [];
  const resolve = (modelExtraArgs) => resolveLaunchAcceleration({
    settings: { modelPathOverride: 'C:\\models\\q.gguf' },
    binaryPath: 'llama-server',
    profile: { modelTag: TAG, extraArgs: ['--jinja'], acceleration: { mode: 'mtp', draftNMax: 4 } },
    ...(modelExtraArgs ? { modelExtraArgs } : {}),
    featureFlags: { llama_server_acceleration: true },
    probeCapabilitiesImpl: () => ({}),
    loadAccelerationCatalogImpl: () => ({ catalog: null }),
    readEmbeddedMtpLayersImpl: () => 0,
    resolveAccelerationArgsImpl: (input) => { seen.push(input.profileExtraArgs); return { mode: 'off', extraArgs: [] }; },
  });
  await resolve(['--spec-type', 'none']);
  await resolve(null);
  assert.deepEqual(seen, [['--jinja', '--spec-type', 'none'], ['--jinja']]);
});

test('a launch passes the saved list after the profile\'s, to the memory plan, acceleration and the server', async () => {
  const { createLlamaServerManager } = require('../services/main/llama-server-manager');
  const seen = { launches: [], memory: [], accel: [] };
  const managed = { perModel: { 'gemma4-12b': { engine: 'llama-server', tag: 'gemma4:12b', extraArgs: ['-ngl', '20'] } } };
  const profile = { id: 'gemma4-12b', modelTag: 'gemma4:12b', contextSize: 32768, extraArgs: ['--flash-attn', 'on'], acceleration: null };
  const manager = createLlamaServerManager({
    processRef: { env: {}, resourcesPath: '' },
    rootDir: 'G:/repo',
    userDataPath: 'G:/userData',
    getShellConfigService: () => ({
      getLocalEngines: () => ({ startupModelLoad: true, openaiCompatible: { port: 8033, apiUrl: '', acceleration: null, managed } }),
      getState: () => ({ featureOverrides: {} }),
    }),
    lifecycle: {
      async startLlamaServer(options) {
        seen.launches.push(options.extraArgs);
        return { pid: 1, baseUrl: 'http://127.0.0.1:8033', reused: false, apiKey: 'k', async stop() { return { confirmed: true }; }, stopSync() {} };
      },
      resolveGgufPath: () => ({ path: 'G:/models/model.gguf', projectorPath: '' }),
      resolveProjectorPath: () => '',
      sweepStaleApiKeyFiles() {},
    },
    resolveLaunchAccelerationImpl: (options) => {
      seen.accel.push(options.modelExtraArgs);
      return { mode: 'off', reason: 'flag_off', extraArgs: [], drafter: '', vramHeadroomMb: 0 };
    },
    planLaunchMemoryImpl: async (options) => {
      seen.memory.push(options.profileExtraArgs);
      return { contextSize: options.requestedContext, extraArgs: ['--mem'], reason: 'profile_owns_placement' };
    },
    resolveSettingsImpl: () => ({
      autostart: true, binaryOverride: '', host: '127.0.0.1', port: 8033, profileId: 'gemma4-12b', profile,
      profileError: '', modelPathOverride: '', modelTagOverride: '', readinessTimeoutMs: 1000,
    }),
    buildFeatureFlagsImpl: () => ({ llama_server_acceleration: false }),
  });
  assert.equal((await manager.start()).state, 'ready');
  assert.deepEqual(seen.accel, [['-ngl', '20']]);
  assert.deepEqual(seen.memory, [['--flash-attn', 'on', '-ngl', '20']]);
  assert.deepEqual(seen.launches, [['--flash-attn', 'on', '-ngl', '20', '--mem']]);
  await manager.stop();
});
