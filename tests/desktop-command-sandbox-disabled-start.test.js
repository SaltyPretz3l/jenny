'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DesktopSandboxService } = require('../services/execution/desktop-sandbox-service');
const { ExecutionReceipts } = require('../services/execution/execution-receipts');
const { sandboxError } = require('../services/execution/sandbox-errors');
const { ResourceBroker, capacityResource } = require('../services/session-runtime/resource-broker');
const { fixture, fakeLauncher } = require('./helpers/desktop-sandbox-lifecycle-fixture');

function disabledService(setup, launcher) {
  return new DesktopSandboxService({
    userDataPath: setup.base,
    sourceRoot: setup.base,
    configService: setup.config,
    launcherFactory: () => launcher,
  });
}

test('a disabled sandbox with only a leftover image context never touches Docker on start or close', async (t) => {
  const setup = await fixture(t, { enabled: false });
  await fs.mkdir(path.join(setup.base, 'command-sandbox', 'image-context-x'), { recursive: true });
  await fs.mkdir(path.join(setup.base, 'command-sandbox', 'snapshots'), { recursive: true });
  const launcher = fakeLauncher({ detectError: sandboxError('docker_operation_failed') });
  const service = disabledService(setup, launcher);
  const state = await service.start();
  assert.equal(state.state, 'disabled');
  await service.close();
  assert.deepEqual(launcher.calls, []);
});

test('a disabled sandbox still reconciles staged snapshots left by a crash', async (t) => {
  const setup = await fixture(t, { enabled: false });
  await fs.mkdir(path.join(setup.base, 'command-sandbox', 'snapshots', 'stage-1'), { recursive: true });
  const launcher = fakeLauncher();
  const service = disabledService(setup, launcher);
  t.after(() => service.close().catch(() => {}));
  await service.start();
  assert.deepEqual(launcher.calls[0], ['detect']);
});

test('a disabled sandbox still reconciles a pending execution receipt', async (t) => {
  const setup = await fixture(t, { enabled: false });
  const receipts = new ExecutionReceipts(path.join(setup.base, 'command-sandbox'));
  receipts.append('admitted', { request_id: 'request-1' });
  const launcher = fakeLauncher();
  const service = disabledService(setup, launcher);
  t.after(() => service.close().catch(() => {}));
  await service.start();
  assert.deepEqual(launcher.calls[0], ['detect']);
});

test('a maintenance lease reclaimed by a backend restart is re-acquired, not reused', async (t) => {
  const setup = await fixture(t, { enabled: false });
  const broker = new ResourceBroker();
  const service = new DesktopSandboxService({
    userDataPath: setup.base,
    sourceRoot: setup.base,
    configService: setup.config,
    getBackend: () => ({ sessionRuntime: { resourceBroker: broker } }),
    launcherFactory: () => fakeLauncher(),
  });
  const stale = broker.tryAcquire({ ownerId: 'desktop-sandbox-maintenance', resources: [capacityResource('native_processes')] });
  broker.confirmCleanup(stale.lease);
  service.maintenanceResources = { broker, lease: stale.lease };
  service._claimMaintenanceResources();
  assert.notEqual(service.maintenanceResources.lease, stale.lease);
  assert.equal(broker.isHeld(service.maintenanceResources.lease), true);
});

// Row 214 Q3: what a profile starts with, and the choice an existing profile is shown once.
function introService(setup, { launcher = fakeLauncher(), intro, env = {}, dockerInstalled = () => true, getBackend } = {}) {
  setup.config.state = { ...setup.config.state, commandSandbox: { enabled: false, mode: 'synced', intro } };
  const service = new DesktopSandboxService({
    userDataPath: setup.base, sourceRoot: setup.base, configService: setup.config, launcherFactory: () => launcher,
    buildContext: async () => ({ directory: setup.base, digest: 'b'.repeat(64) }), env, dockerInstalled,
    ...(getBackend ? { getBackend } : {}),
  });
  service._worker = async () => ({ containerId: 'c'.repeat(64), transport: { dispose() {} } });
  return { service, launcher };
}

test('a new profile waits for first-run setup instead of probing Docker on start (D1 A)', async (t) => {
  for (const installed of [true, false]) {
    const setup = await fixture(t);
    const launcher = fakeLauncher();
    const { service } = introService(setup, { intro: 'new', launcher, dockerInstalled: () => installed });
    t.after(() => service.close().catch(() => {}));
    const state = await service.start();
    assert.deepEqual(launcher.calls, [], 'Docker is not probed or built before setup completes');
    assert.equal(state.enabled, false);
    assert.equal(state.state, 'disabled');
    assert.equal(state.offer, false, 'returning-user notice is not shown for a new profile');
    assert.equal(state.setupOffer, installed, 'first-run toggle appears only when Docker is on disk');
    assert.equal(setup.config.state.commandSandbox.intro, 'new');
  }
});

test('a new profile answering the first-run toggle sets intro to done and applies the choice', async (t) => {
  const offSetup = await fixture(t);
  const offLauncher = fakeLauncher();
  const off = introService(offSetup, { intro: 'new', launcher: offLauncher });
  t.after(() => off.service.close().catch(() => {}));
  const offState = await off.service.setEnabled({ enabled: false });
  assert.equal(offState.enabled, false);
  assert.equal(offState.setupOffer, false);
  assert.equal(offState.offer, false);
  assert.equal(offSetup.config.state.commandSandbox.intro, 'done');
  assert.deepEqual(offLauncher.calls, []);

  const onSetup = await fixture(t);
  const on = introService(onSetup, { intro: 'new' });
  t.after(() => on.service.close().catch(() => {}));
  const onState = await on.service.setEnabled({ enabled: true });
  assert.equal(onState.enabled, true);
  assert.equal(onState.state, 'ready');
  assert.equal(onState.setupOffer, false);
  assert.equal(on.service.intro, 'done');
  assert.equal(onSetup.config.state.commandSandbox.enabled, true);
});

test('an existing profile is never changed: it is offered the choice only while Docker is installed', async (t) => {
  for (const installed of [true, false]) {
    const setup = await fixture(t);
    const launcher = fakeLauncher();
    const { service } = introService(setup, { intro: 'offer', launcher, dockerInstalled: () => installed });
    t.after(() => service.close().catch(() => {}));
    const state = await service.start();
    assert.equal(state.enabled, false);
    assert.equal(state.offer, installed);
    assert.deepEqual(launcher.calls, [], 'Docker is not started or asked for an offer');
  }
  const setup = await fixture(t);
  const { service } = introService(setup, { intro: 'offer' });
  t.after(() => service.close().catch(() => {}));
  // Keeping commands on this computer answers the offer for good.
  assert.equal((await service.setEnabled({ enabled: false })).offer, false);
  assert.equal(setup.config.state.commandSandbox.intro, 'done');
  assert.equal(setup.config.state.commandSandbox.enabled, false);
  assert.equal((await service.setEnabled({ enabled: true })).offer, false);
  assert.equal((await service.setEnabled({ enabled: false })).offer, false, 'the owner chose: no offer after turning it off again');
});

test('the kill switch leaves a new profile on the host and offers nothing', async (t) => {
  for (const intro of ['new', 'offer']) {
    const setup = await fixture(t);
    const { service, launcher } = introService(setup, { intro, env: { JENNY_ENABLE_SANDBOX_DEFAULT_ON: '0' } });
    t.after(() => service.close().catch(() => {}));
    const state = await service.start();
    assert.equal(state.enabled, false);
    assert.equal(state.offer, false);
    assert.deepEqual(launcher.calls, []);
    assert.equal(setup.config.state.commandSandbox.intro, intro, 'nothing is decided while the switch is off');
  }
});

test('a returning profile that skipped setup can answer the Docker offer later', async (t) => {
  const setup = await fixture(t);
  setup.config.isFreshInstall = () => false;
  const { service } = introService(setup, { intro: 'new' });
  t.after(() => service.close().catch(() => {}));
  const state = await service.start();
  assert.equal(state.offer, true);
  assert.equal(state.enabled, false);
  assert.equal(state.setupOffer, false);
});
