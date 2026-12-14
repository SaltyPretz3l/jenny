'use strict';

// new-test-file: the owner's project files switch (row 123, docs/plans/TEAM_HOST_FILE_TOOLS_2026-11-16.md slice 3) is a
// new desktop surface: `hostFileTools` on the host controller, its sibling host-file-tools.js, the supervisor's
// `file_tools` message and the hosted team's file-tools-link.js. team-host-model-relay.test.js is the relay's own.

const assert = require('node:assert/strict');
const test = require('node:test');

const { HOST_KEY_NAME } = require('../services/team/host/host-key-store');
const { deriveTeamId, encodeBase64url, keyPairFromSeed } = require('../server/team/ids');
const { HOST_SEED } = require('./server/helpers/team-host-fixture');
const fakes = require('./helpers/team-host-fakes');
// A fake host that never sends an owner invite makes the controller wait out its whole invite bound
// before it answers "missing"; the answer is the same at any bound, so those cases use a short one.
const NO_INVITE_BOUNDS = { ...fakes.BOUNDS, ownerInviteMs: 1 };
const healthyHostScript = (options = {}) => Object.assign(fakes.healthyHostScript(options), { noInvite: !options.invite });
const createTestHostController = (t, options = {}) => fakes.createTestHostController(t, {
  ...(options.script?.noInvite && !options.bounds ? { bounds: NO_INVITE_BOUNDS } : {}), ...options });
const { createMemorySecureStore, tempProfile } = require('./helpers/team-client-host');
const { isOutbound } = require('../server/team/parent-channel');
const { createFileToolsLink, fileToolsState } = require('../server/team/file-tools-link');
const { HOST_METHODS, HOST_OPERATIONS, validatePayload } = require('../services/team/ipc-methods');
const { loadHostConfig } = require('../server/config');
const { prepareHostLayout, readSavedHostConfig } = require('../services/team/host/host-layout');
const { createHostFileTools } = require('../services/team/host/host-file-tools');

const DEPLOY = Object.freeze({ name: 'Studio', display_name: 'Olive Owner', label: 'Desk' });
const TEAM_ID = deriveTeamId(keyPairFromSeed(Buffer.from(HOST_SEED)).publicKey);

function seededStore() {
  const secureStore = createMemorySecureStore();
  secureStore.values.set(HOST_KEY_NAME, encodeBase64url(Buffer.from(HOST_SEED)));
  return secureStore;
}

const savedFileTools = (userDataPath) => readSavedHostConfig(userDataPath).team.file_tools;
const report = (overrides = {}) => ({ type: 'file_tools', on: true, available: true, reason: null, turns: 0, ...overrides });

async function until(check, label) {
  for (let i = 0; i < 300; i += 1) { if (check()) return; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail('timed out waiting for ' + label);
}

test('hostFileTools: the owner\'s own method, checked in main, never a host operation', () => {
  assert.equal(HOST_METHODS.includes('hostFileTools'), true);
  assert.equal(Object.hasOwn(HOST_OPERATIONS, 'hostFileTools'), false, 'nothing a member can send to a host');
  for (const on of [true, false]) assert.deepEqual(validatePayload('hostFileTools', { on }), { ok: true, value: { on } });
  for (const payload of [{}, { on: 'yes' }, { on: 1 }, { on: true, path: '/srv' }, undefined]) {
    assert.equal(validatePayload('hostFileTools', payload).ok, false, JSON.stringify(payload));
  }
});

test('on Windows after W14: a stopped team saves on where the win32 loader reads it (the refusal: host-file-tools.js below)', async (t) => {
  const userDataPath = tempProfile(t, 'jenny-host-files-');
  const { controller } = createTestHostController(t, { userDataPath, secureStore: seededStore(), platform: 'win32',
    script: healthyHostScript({ teamId: TEAM_ID }) });
  assert.equal((await controller.handle('hostFileTools', { on: true })).error.reason, 'team_host_not_deployed');
  assert.equal((await controller.handle('hostDeploy', { ...DEPLOY })).ok, true);
  assert.equal((await controller.handle('hostStop', {})).ok, true);
  assert.deepEqual(controller.snapshot().file_tools, { on: false, state: 'off', reason: null });
  const on = await controller.handle('hostFileTools', { on: true });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(on.restarted, false);
  assert.deepEqual(on.host.file_tools, { on: true, state: 'saved', reason: null });
  const configPath = prepareHostLayout(userDataPath).configPath;
  assert.equal(loadHostConfig(configPath, { platform: 'win32' }).team.fileTools, true, 'the host reads it at its next start');
  const off = await controller.handle('hostFileTools', { on: false });
  assert.equal(off.ok, true, 'turning off is always possible');
  assert.equal(off.restarted, false);
  assert.equal(savedFileTools(userDataPath), false);
});

test('a stopped team: on saves true where the loader reads it, off saves false; neither restarts', async (t) => {
  const userDataPath = tempProfile(t, 'jenny-host-files-');
  const { controller, fake, logs } = createTestHostController(t, { userDataPath, secureStore: seededStore(), platform: 'linux',
    script: healthyHostScript({ teamId: TEAM_ID }) });
  assert.equal((await controller.handle('hostDeploy', { ...DEPLOY })).ok, true);
  assert.equal((await controller.handle('hostStop', {})).ok, true);
  const on = await controller.handle('hostFileTools', { on: true });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(on.restarted, false);
  assert.deepEqual(on.host.file_tools, { on: true, state: 'saved', reason: null });
  assert.equal(savedFileTools(userDataPath), true);
  const configPath = prepareHostLayout(userDataPath).configPath;
  assert.equal(loadHostConfig(configPath, { platform: 'linux' }).team.fileTools, true, 'the host reads it at its next start');
  const off = await controller.handle('hostFileTools', { on: false });
  assert.deepEqual(off.host.file_tools, { on: false, state: 'off', reason: null });
  assert.equal(savedFileTools(userDataPath), false, 'stated false, so the launch carry never puts true back');
  assert.equal(fake.calls.length, 1, 'no start');
  assert.deepEqual(logs.filter((entry) => entry.event === 'team.host.file_tools_saved').map((entry) => entry.fields),
    [{ on: true, restart: false }, { on: false, restart: false }]);
});

test('a running team: on restarts the host, the launch keeps the setting, and the host\'s report drives the state', async (t) => {
  const userDataPath = tempProfile(t, 'jenny-host-files-');
  const { controller, fake } = createTestHostController(t, { userDataPath, secureStore: seededStore(), platform: 'linux',
    script: healthyHostScript({ teamId: TEAM_ID }) });
  assert.equal((await controller.handle('hostDeploy', { ...DEPLOY })).ok, true);
  assert.deepEqual(controller.snapshot().file_tools, { on: false, state: 'off', reason: null });
  const answer = await controller.handle('hostFileTools', { on: true });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.restarted, true);
  assert.equal(fake.calls.length, 2, 'stopped and started again');
  assert.equal(savedFileTools(userDataPath), true, 'the launch wrote its config afresh and carried the setting');
  assert.deepEqual(controller.snapshot().file_tools, { on: true, state: 'starting', reason: null }, 'no report yet');
  const child = fake.last();
  child.reply(report());
  await until(() => controller.snapshot().file_tools.state === 'working', 'the working report');
  child.reply(report({ available: false, reason: 'file_access_elevated' }));
  await until(() => controller.snapshot().file_tools.state === 'not_working', 'the failing report');
  assert.deepEqual(controller.snapshot().file_tools, { on: true, state: 'not_working', reason: 'file_access_elevated' });
  child.reply(report({ turns: 1 }));
  await until(() => controller.snapshot().file_tools.state === 'working', 'a report with a running turn');
  const refused = await controller.handle('hostFileTools', { on: false });
  assert.equal(refused.error.reason, 'team_host_turn_running');
  assert.equal(savedFileTools(userDataPath), true, 'nothing written');
  assert.equal(fake.calls.length, 2, 'no restart mid-turn');
  child.reply(report({ reason: 'C:\\Users\\owner' }));
  child.reply(report({ turns: 0 }));
  await until(() => controller.snapshot().file_tools.state === 'working', 'the idle report');
  assert.equal((await controller.handle('hostFileTools', { on: false })).ok, true, 'a path was dropped, the idle report taken');
  assert.notEqual(savedFileTools(userDataPath), true, 'off (the restart\'s fresh config carries only a true)');
  assert.equal(fake.calls.length, 3);
});

test('H7: the file_tools report that follows ready is pushed to the renderer, not swallowed by the push cache', async (t) => {
  const userDataPath = tempProfile(t, 'jenny-host-files-');
  const { controller, fake, pushed } = createTestHostController(t, { userDataPath, secureStore: seededStore(), platform: 'linux',
    script: healthyHostScript({ teamId: TEAM_ID }) });
  assert.equal((await controller.handle('hostDeploy', { ...DEPLOY })).ok, true);
  assert.equal((await controller.handle('hostFileTools', { on: true })).restarted, true);
  assert.equal(pushed.at(-1).file_tools.state, 'starting', 'ready, no report yet');
  fake.last().reply(report({ available: false, reason: 'file_access_elevated' }));
  await until(() => pushed.at(-1).file_tools.state !== 'starting', 'the pushed state to leave "starting"');
  assert.deepEqual(pushed.at(-1).file_tools, { on: true, state: 'not_working', reason: 'file_access_elevated' });
  fake.last().reply(report());
  await until(() => pushed.at(-1).file_tools.state === 'working', 'the working report to be pushed');
});

test('H7: a state written by pushState is not reverted by the next quiet push (force_local stays)', async (t) => {
  const userDataPath = tempProfile(t, 'jenny-host-files-');
  const gate = { on: false, held() { return this.on; } };
  const { controller, fake, pushed } = createTestHostController(t, { userDataPath, secureStore: seededStore(), platform: 'linux', gate,
    script: healthyHostScript({ teamId: TEAM_ID }) });
  assert.equal((await controller.handle('hostDeploy', { ...DEPLOY })).ok, true);
  assert.equal(pushed.at(-1).force_local, undefined);
  gate.on = true;
  controller.pushState();
  assert.equal(pushed.at(-1).force_local, true);
  fake.last().reply({ type: 'reach', result: 'relay', reason: 'relay_connected' });
  await until(() => pushed.at(-1).reach !== null, 'the verdict push');
  assert.equal(pushed.at(-1).force_local, true, 'the quiet push is made from the state as it is now');
});

test('host-file-tools.js: every state, and every refusal before anything is written', async () => {
  const written = [];
  let snapshot = { state: 'stopped', files: null };
  let saved = { team: { name: 'Studio' } };
  let restarts = 0;
  const make = (overrides = {}) => createHostFileTools({ userDataPath: 'C:\\profile', platform: 'linux', supervisor: { snapshot: () => snapshot },
    writeConfig: (_layout, config) => { written.push(config); saved = config; }, restart: async () => { restarts += 1; return { ok: true, host: {} }; },
    generation: () => 0, hostState: () => ({}), readSaved: () => saved, ...overrides });
  const files = make();
  const views = [
    [{ team: {} }, { state: 'running', files: null }, { on: false, state: 'off', reason: null }],
    [{ team: { file_tools: true } }, { state: 'stopped' }, { on: true, state: 'saved', reason: null }],
    [{ team: { file_tools: true } }, { state: 'running', files: null }, { on: true, state: 'starting', reason: null }],
    [{ team: { file_tools: true } }, { state: 'running', files: { on: false } }, { on: true, state: 'saved', reason: null }],
    [{ team: { file_tools: true } }, { state: 'running', files: { on: true, available: false, reason: null } },
      { on: true, state: 'not_working', reason: 'file_access_unavailable' }],
    [{ team: { file_tools: 'yes' } }, { state: 'stopped' }, { on: false, state: 'off', reason: null }],
  ];
  for (const [config, snap, expected] of views) assert.deepEqual(files.view(config, snap), expected, JSON.stringify([config, snap]));
  const unreviewed = make({ platform: 'win32', windowsReviewed: false }); // the constant set back to false
  assert.deepEqual(unreviewed.view({ team: { file_tools: true } }, { state: 'stopped' }),
    { on: true, state: 'unavailable', reason: 'team_file_tools_windows_unreviewed' }, 'a hand-edited true can still be turned off');
  snapshot = { state: 'stopped', files: null };
  assert.equal((await unreviewed.set({ on: true })).error.reason, 'team_file_tools_windows_unreviewed');
  assert.equal(written.length, 0, 'refused before anything is written');
  assert.deepEqual(make({ platform: 'win32' }).view({ team: {} }, { state: 'stopped' }).state, 'off', 'the reviewed default');
  assert.equal((await files.set({ on: 'yes' })).error.code, 'invalid_request');
  snapshot = { state: 'starting', files: null };
  assert.equal((await files.set({ on: true })).error.reason, 'team_host_busy');
  snapshot = { state: 'stopped', files: null };
  assert.equal((await files.set({ on: false })).ok, true, 'already off: no write');
  assert.equal(written.length, 0);
  const failing = make({ writeConfig: () => { throw new Error('disk gone'); } });
  assert.equal((await failing.set({ on: true })).error.reason, 'team_host_config_write_failed');
  const restartFails = make({ restart: async () => ({ ok: false, error: { reason: 'team_host_port_busy' } }) });
  snapshot = { state: 'running', files: { on: false, available: false, reason: null, turns: 0 } };
  assert.equal((await restartFails.set({ on: true })).error.reason, 'team_host_port_busy');
  assert.deepEqual(written.at(-1).team, { name: 'Studio', file_tools: true });
  assert.equal(restarts, 0);
});

test('the link reports closed words and counts once per change; the channel takes exactly its fields', () => {
  assert.deepEqual(fileToolsState(null), { on: false, available: false, reason: null, turns: 0 });
  const backend = { hostRootBoundary: '/srv/projects', currentStatus: { hosted_files: { available: true, reason: null } },
    activeStreams: new Map() };
  assert.deepEqual(fileToolsState(backend), { on: true, available: true, reason: null, turns: 0 });
  backend.currentStatus.hosted_files = { available: false, reason: 'C:\\Users\\owner' };
  assert.deepEqual(fileToolsState(backend), { on: true, available: false, reason: null, turns: 0 }, 'a path is not a word');
  backend.currentStatus.hosted_files = { available: true, reason: 'file_access_elevated' };
  assert.deepEqual(fileToolsState(backend), { on: true, available: false, reason: 'file_access_elevated', turns: 0 });
  backend.activeStreams = new Map(Array.from({ length: 70 }, (_v, i) => [i, {}]));
  assert.equal(fileToolsState(backend).turns, 64, 'bounded');
  assert.deepEqual(fileToolsState({ hostRootBoundary: null, currentStatus: { hosted_files: { available: true } } }),
    { on: false, available: false, reason: null, turns: 0 }, 'no boundary: off, whatever the worker says');
  const sent = [];
  let tick = null;
  const link = createFileToolsLink({ backend: () => backend, send: (message) => sent.push(message),
    timers: { setInterval: (fn) => { tick = fn; return { unref() {} }; }, clearInterval: () => { tick = null; } } });
  tick();
  assert.equal(sent.length, 1, 'once at start, then only on a change');
  backend.activeStreams = new Map();
  tick();
  assert.deepEqual(sent.map((message) => message.turns), [64, 0]);
  assert.ok(sent.every(isOutbound), 'the parent channel accepts the message');
  assert.equal(isOutbound({ ...sent[0], path: '/srv' }), false, 'and nothing more');
  link.dispose();
  assert.equal(tick, null);
  const idle = [];
  const quiet = createFileToolsLink({ backend: () => ({ hostRootBoundary: null }), send: (message) => idle.push(message),
    timers: { setInterval: () => ({}), clearInterval: () => {} } });
  assert.deepEqual(idle, [], 'the idle state (off, no turn) is never sent, so a host with project files off says nothing');
  quiet.dispose();
});

// Row 225 wave 3: the owner's project storage preset (host-storage.js), the same kind of owner-only setting.
test('hostStorage: checked in main, saved as team.storage, pending while the run that started on the old preset goes on, refused on a small disk', async (t) => {
  const { carryStorage, createHostStorage } = require('../services/team/host/host-storage');
  const { STORAGE_PRESETS } = require('../server/team/storage-presets');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  assert.equal(HOST_METHODS.includes('hostStorage'), true);
  assert.equal(Object.hasOwn(HOST_OPERATIONS, 'hostStorage'), false, 'nothing a member can send to a host');
  assert.deepEqual(validatePayload('hostStorage', { preset: 'large' }), { ok: true, value: { preset: 'large' } });
  for (const payload of [{}, { preset: 'huge' }, { preset: 'toString' }, { preset: 'large', path: 'C:/' }]) assert.equal(validatePayload('hostStorage', payload).ok, false, JSON.stringify(payload));

  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-storage-'));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  let saved = { team: { name: 'Studio' } };
  let snapshot = { state: 'running', since: 5 };
  let room = STORAGE_PRESETS.large.allBytes - 1;
  const storage = createHostStorage({ userDataPath, supervisor: { snapshot: () => snapshot }, readSaved: () => saved, free: () => room,
    writeConfig: (layout, config) => { saved = config; }, hostState: () => ({ storage: storage.view(saved, snapshot) }) });
  assert.deepEqual(storage.view(saved, snapshot), { preset: 'standard', pending: false });
  assert.equal((await storage.set({ preset: 'large' })).error.reason, 'team_storage_disk_small');
  assert.equal(Object.hasOwn(saved.team, 'storage'), false, 'nothing saved on a refusal');
  room = STORAGE_PRESETS.large.allBytes;
  assert.deepEqual(await storage.set({ preset: 'large' }), { ok: true, host: { storage: { preset: 'large', pending: true } } });
  assert.equal(saved.team.storage, 'large');
  // Back to what the run started with: nothing is pending. A restart clears it too.
  assert.deepEqual((await storage.set({ preset: 'standard' })).host.storage, { preset: 'standard', pending: false });
  await storage.set({ preset: 'large' });
  snapshot = { state: 'running', since: 9 };
  assert.deepEqual(storage.view(saved, snapshot), { preset: 'large', pending: false });
  // A launch writes its config afresh: the saved preset is carried into it.
  const written = [];
  carryStorage((layout, config) => written.push(config), userDataPath, () => saved)(null, { team: { name: 'Studio' } });
  assert.equal(written[0].team.storage, 'large');
  saved = null;
  assert.equal((await storage.set({ preset: 'large' })).ok, false, 'no team deployed');
});
