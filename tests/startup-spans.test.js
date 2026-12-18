'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStartupSpanRecorder } = require('../services/main/startup-spans');
const { describeMainEntry } = require('../services/main/startup-audit');
const { installIpcHandlerTiming } = require('../services/main/ipc-handler-timing');

test('createStartupSpanRecorder captures commit wait, named spans, inclusive total, and unattributed gap', () => {
  let clock = 100;
  const spans = createStartupSpanRecorder({ now: () => clock });
  spans.markWindowCreated();
  clock += 25;
  spans.startCommitBlock('commit');
  const v1 = spans.measure('postWindowServicesMs', () => {
    clock += 40;
    return 'svc';
  });
  clock += 10; // unattributed gap
  const v2 = spans.measure('backendServiceMs', () => {
    clock += 60;
    return 'backend';
  });
  clock += 5; // trailing unattributed gap
  const report = spans.finishCommitBlock();
  assert.equal(v1, 'svc');
  assert.equal(v2, 'backend');
  assert.deepEqual(report, {
    navCommitWaitMs: 25,
    navCommitReason: 'commit',
    postWindowTotalMs: 115,
    unattributedMs: 15,
    postWindowServicesMs: 40,
    backendServiceMs: 60,
  });
});

test('describeMainEntry parses bounded launcher stage env vars and omits invalid values', () => {
  const facts = describeMainEntry({
    mainModuleEntryAt: 5000,
    appStartupStartedAt: 5120,
    env: {
      JENNY_LAUNCHER_STARTED_AT_MS: '4500',
      JENNY_LAUNCHER_PREFLIGHT_MS: '42.4',
      JENNY_LAUNCHER_DEP_REFRESH_MS: '0',
      JENNY_LAUNCHER_DEP_REPAIRED: '0',
      JENNY_LAUNCHER_DISPATCH_MODE: 'direct',
    },
    processRef: { getCreationTime: () => 4900 },
  });
  assert.deepEqual(facts, {
    moduleLoadMs: 120,
    launcherToMainMs: 500,
    launcherPreflightMs: 42,
    launcherDepRefreshMs: 0,
    launcherDepRepaired: false,
    launcherDispatchMode: 'direct',
    processToMainMs: 100,
  });

  const invalid = describeMainEntry({
    mainModuleEntryAt: 5000,
    appStartupStartedAt: 5010,
    env: {
      JENNY_LAUNCHER_PREFLIGHT_MS: '-5',
      JENNY_LAUNCHER_DEP_REPAIRED: 'maybe',
      JENNY_LAUNCHER_DISPATCH_MODE: 'secret-path',
    },
    processRef: {},
  });
  assert.deepEqual(invalid, { moduleLoadMs: 10 });
});

test('installIpcHandlerTiming reports syncMs, asyncMs, and concurrentCallers for slow handlers', async () => {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  let clock = 1000;
  const logs = [];
  installIpcHandlerTiming(ipcMain, {
    log: (level, event, data) => logs.push({ level, event, data }),
    now: () => clock,
    thresholdMs: 50,
  });

  let releaseFirst;
  let releaseSecond;
  handlers.clear();
  ipcMain.handle('test:slow', () => {
    clock += 10;
    return new Promise((resolve) => {
      if (!releaseFirst) releaseFirst = resolve;
      else releaseSecond = resolve;
    });
  });

  const fn = handlers.get('test:slow');
  const p1 = fn();
  const p2 = fn();
  clock += 100;
  releaseFirst('ok1');
  releaseSecond('ok2');
  await Promise.all([p1, p2]);

  assert.equal(logs.length, 2);
  assert.equal(logs[0].data.channel, 'test:slow');
  assert.equal(logs[0].data.syncMs, 10);
  assert.equal(logs[0].data.concurrentCallers, 1);
  assert.equal(logs[1].data.concurrentCallers, 2);
  assert.ok(logs[0].data.asyncMs >= 90);
});
