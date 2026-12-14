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

test('a new profile starts in the sandbox when Docker answers, and is not offered the choice again', async (t) => {
  const setup = await fixture(t);
  const launcher = fakeLauncher();
  let builds = 0;
  const build = launcher.build;
  launcher.build = async (...args) => { builds += 1; return build.apply(launcher, args); };
  const { service } = introService(setup, { intro: 'new', launcher });
  t.after(() => service.close().catch(() => {}));
  const state = await service.start();
  assert.equal(builds, 1, 'prepared once, not again on the way out of start()');
  assert.equal(state.enabled, true);
  assert.equal(state.state, 'ready');
  assert.equal(state.mode, 'synced');
  assert.equal(state.offer, false);
  assert.equal(setup.config.state.commandSandbox.enabled, true);
  assert.equal(service.intro, 'done');
});

test('a new profile stays on the host when Docker does not answer or the sandbox cannot be prepared', async (t) => {
  const cases = {
    no_docker: { launcher: fakeLauncher({ detectError: sandboxError('docker_missing') }) },
    build_fails: { launcher: Object.assign(fakeLauncher(), { build: async () => { throw sandboxError('docker_operation_failed'); } }) },
    chat_running: { getBackend: () => ({ activeStreams: new Map([['stream', {}]]) }) },
  };
  for (const [name, options] of Object.entries(cases)) {
    const setup = await fixture(t);
    const { service } = introService(setup, { intro: 'new', ...options });
    t.after(() => service.close().catch(() => {}));
    const state = await service.start();
    assert.equal(state.enabled, false, name);
    assert.equal(state.state, 'disabled', name);
    assert.equal(setup.config.state.commandSandbox.enabled, false, name);
    // The owner is offered the choice once instead: Docker is installed here.
    assert.equal(setup.config.state.commandSandbox.intro, 'offer', name);
    assert.equal(service.getState().offer, true, name);
  }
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
