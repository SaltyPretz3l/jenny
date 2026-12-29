'use strict';

// The state of Jenny's one kiwix-serve (row 288), over services/managed-server-state-machine.js. A crash is
// shown and answered with one restart; a second crash stays `crashed` until the owner changes something, or
// until a run has lasted long enough to count as healthy.

const path = require('node:path');

const { reconcileRecordedKiwixServer, startKiwixServer } = require('../kiwix-lifecycle');
const { inspectKiwixProgram } = require('../kiwix-program-check');
const { inspectZimFile } = require('../kiwix-zim-file');
const { createManagedServerStateMachine, exitReason } = require('../managed-server-state-machine');

const STABLE_RUN_MS = 10 * 60_000;
// Lifecycle errors are bounded codes; a raw spawn error names the program's path.
const ERROR_CODE_PATTERN = /^[a-z0-9_:.-]{1,96}$/i;

function errorCode(error) {
  const code = String(error?.reason || '');
  return ERROR_CODE_PATTERN.test(code) ? code : 'kiwix_start_failed';
}

function sameSpec(left, right) {
  return Boolean(left && right) && left.binaryPath === right.binaryPath && left.zimPath === right.zimPath;
}

function createKiwixManager({
  userDataPath, logger = () => {}, onStateChange = () => {}, now = Date.now,
  startServer = startKiwixServer, inspectFile = inspectZimFile, inspectProgram = inspectKiwixProgram,
  reconcileRecorded = reconcileRecordedKiwixServer,
} = {}) {
  let handle = null;
  let spec = null;
  let readyAt = 0;
  let restartUsed = false;

  const machine = createManagedServerStateMachine({
    kind: 'kiwix',
    initialStatus: { lastError: '', pid: 0, baseUrl: '', facts: null },
    downPatch: { pid: 0, baseUrl: '', facts: null },
    log: logger,
    now,
    onStateChange,
    reconcile: () => reconcileRecorded({ userDataPath, logger }),
    stopFailureDetail: false,
  });

  function crashed(info) {
    if (now() - readyAt >= STABLE_RUN_MS) restartUsed = false;
    handle = null;
    machine.setState('crashed', { lastError: `kiwix_exited:${exitReason(info)}` });
    if (restartUsed) return;
    restartUsed = true;
    const crashedSpec = spec;
    void machine.ensureRunning({
      needsRelaunch: () => machine.state === 'crashed' && spec === crashedSpec,
      stopCurrent,
      // The program and the file are checked before every start, this one too.
      relaunch: async () => {
        const checks = await Promise.all([inspectProgram(path.dirname(crashedSpec.binaryPath)), inspectFile(crashedSpec.zimPath)]);
        return checks.every(({ ok }) => ok) ? launch(crashedSpec) : machine.getStatus();
      },
    });
  }

  async function launch(nextSpec) {
    const refused = machine.admitLaunch();
    if (refused) return refused;
    spec = nextSpec;
    const generation = machine.beginLaunch();
    const controller = machine.beginStartup();
    machine.setState('starting', { lastError: '' });
    let started;
    try {
      started = await startServer({
        ...nextSpec, userDataPath, logger, abortSignal: controller.signal,
        onExit: (info) => { if (machine.exitIsCrash(generation, info, handle?.pid)) crashed(info); },
      });
    } catch (error) {
      machine.endStartup(controller);
      if (error?.cleanupUnconfirmed === true) machine.markCleanupUnconfirmed();
      const code = errorCode(error);
      logger('WARN', 'kiwix.server.start_failed', { reason: code });
      if (machine.isCurrent(generation)) machine.setState('stopped', { lastError: code });
      return machine.getStatus();
    }
    machine.endStartup(controller);
    // The quit path ran while this launch was in flight.
    if (!machine.isCurrent(generation)) {
      started.stopSync();
      return machine.getStatus();
    }
    readyAt = now();
    const early = machine.takeEarlyExit(started.pid);
    if (early) {
      crashed(early);
      return machine.getStatus();
    }
    handle = started;
    machine.setState('ready', { lastError: '', pid: started.pid, baseUrl: started.baseUrl, facts: started.facts });
    return machine.getStatus();
  }

  async function stopCurrent() {
    if (!handle) return machine.settleIdleStop('owner');
    const current = handle;
    handle = null;
    return machine.finishStop({ stopError: await machine.stopTrackedChild(current), stoppedBy: 'owner' });
  }

  // A request from the settings or the owner: it brings back the one restart.
  function ensureRunning({ binaryPath, zimPath }) {
    const nextSpec = { binaryPath, zimPath };
    return machine.ensureRunning({
      needsRelaunch: () => machine.state !== 'ready' || !sameSpec(spec, nextSpec),
      stopCurrent,
      relaunch: () => {
        restartUsed = false;
        return launch(nextSpec);
      },
    });
  }

  function stop() {
    machine.abortStartup();
    return machine.serialize(stopCurrent);
  }

  // Runs `task` with the server down and no launch able to start until it settles (replacing the program).
  function whileStopped(task) {
    machine.abortStartup();
    return machine.serialize(async () => {
      await stopCurrent();
      if (machine.cleanupUnconfirmed()) throw Object.assign(new Error('kiwix_stop_unconfirmed'), { reason: 'kiwix_stop_unconfirmed' });
      return task();
    });
  }

  function stopSync() {
    const current = handle;
    handle = null;
    machine.emergencyStop(current);
  }

  return { ensureRunning, stop, stopSync, whileStopped, getStatus: machine.getStatus };
}

module.exports = { STABLE_RUN_MS, createKiwixManager };
