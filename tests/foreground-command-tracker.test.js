'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createBackgroundJobTracker } = require('../services/main/background-job-tracker');
const {
  createForegroundCommandTracker,
  FOREGROUND_JOB_PREFIX,
  isForegroundJobId,
} = require('../services/main/foreground-command-tracker');

test('foreground command promotes after threshold, exposes live output, stops via cancelToolCall, and clears on finish', async (t) => {
  const timers = [];
  const bridgeEvents = [];
  const cancelledCalls = [];

  const bgTracker = createBackgroundJobTracker({
    sendBridgeEvent: (event, payload) => bridgeEvents.push({ event, payload }),
    nowImpl: () => 1_700_000_000_000,
  });
  const fgTracker = createForegroundCommandTracker({
    onChange: (sessionIds) => bgTracker.notifyForegroundChanged(sessionIds),
    cancelToolCall: (info) => {
      cancelledCalls.push(info);
      return true;
    },
    nowImpl: () => 1_700_000_000_000,
    setTimeoutImpl: (cb, ms) => {
      const entry = { cb, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clearTimeoutImpl: (entry) => {
      if (entry) entry.cleared = true;
    },
    promoteDelayMs: 4000,
    enabledImpl: () => true,
  });
  bgTracker.attachForegroundTracker(fgTracker);
  t.after(() => bgTracker.dispose());

  // Background run_command is ignored by the foreground tracker.
  assert.equal(
    fgTracker.startCommand({
      sessionId: 'sess_1',
      requestId: 'stream_1',
      toolCallId: 'call_bg',
      toolName: 'run_command',
      toolInput: { command: 'sleep 10', run_in_background: true },
    }),
    false
  );

  // Foreground run_command starts unpromoted until 4 s elapse.
  assert.equal(
    fgTracker.startCommand({
      sessionId: 'sess_1',
      requestId: 'stream_1',
      toolCallId: 'call_fg_1',
      toolName: 'run_command',
      toolInput: { command: 'python -c "while True: pass"' },
    }),
    true
  );
  assert.equal(bgTracker.getState().jobs.length, 0);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 4000);

  // Append live output before promotion.
  fgTracker.appendOutput({
    toolCallId: 'call_fg_1',
    lines: [{ stream: 'stdout', text: 'line 1' }],
    partial: 'working...',
  });

  // Fire promotion timer.
  timers[0].cb();
  const stateAfterPromote = bgTracker.getState();
  assert.equal(stateAfterPromote.jobs.length, 1);
  const job = stateAfterPromote.jobs[0];
  assert.equal(job.jobId, `${FOREGROUND_JOB_PREFIX}call_fg_1`);
  assert.equal(isForegroundJobId(job.jobId), true);
  assert.equal(job.foreground, true);
  assert.equal(job.state, 'running');
  assert.equal(job.command, 'python -c "while True: pass"');

  // readOutput serves live output tail.
  const out = bgTracker.readOutput(job.jobId);
  assert.equal(out.ok, true);
  assert.equal(out.live, true);
  assert.equal(out.text, 'line 1\nworking...');

  // killJob routes to cancelToolCall without touching OS PIDs.
  const killRes = await bgTracker.killJob(job.jobId);
  assert.equal(killRes.ok, true);
  assert.deepEqual(cancelledCalls, [{
    sessionId: 'sess_1',
    toolCallId: 'call_fg_1',
    requestId: 'stream_1',
  }]);
  assert.equal(bgTracker.getState().jobs[0].state, 'killing');

  // finishCommand removes it completely (never enters Finished).
  assert.equal(fgTracker.finishCommand('call_fg_1'), true);
  assert.equal(bgTracker.getState().jobs.length, 0);
  assert.equal(bgTracker.readOutput(job.jobId).ok, false);
});

test('JB-120/JB-148: foreground stop stays killing after grace timeout while allowing a retry', (t) => {
  const timers = [];
  const changes = [];
  let cancelCount = 0;
  const fgTracker = createForegroundCommandTracker({
    onChange: (sessions) => changes.push(sessions),
    cancelToolCall: () => { cancelCount += 1; return true; },
    setTimeoutImpl: (cb, ms) => {
      const handle = { cb, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeoutImpl: (handle) => { if (handle) handle.cleared = true; },
    promoteDelayMs: 0,
    stopGraceMs: 5000,
    enabledImpl: () => true,
  });
  t.after(() => fgTracker.dispose());
  fgTracker.startCommand({
    sessionId: 'sess_1',
    requestId: 'req_1',
    toolCallId: 'call_stuck',
    toolName: 'run_command',
    toolInput: { command: 'sleep 60' },
  });
  const res = fgTracker.stopCommand(`${FOREGROUND_JOB_PREFIX}call_stuck`);
  assert.equal(res.ok, true);
  assert.equal(cancelCount, 1);
  assert.equal(fgTracker.listPromoted('sess_1')[0].state, 'killing');
  const graceTimer = timers.find((h) => h.ms === 5000 && !h.cleared);
  assert.ok(graceTimer, 'grace recovery timer should be armed');
  assert.equal(fgTracker.listPromoted('sess_1')[0].stopRetryable, false);
  graceTimer.cb();
  assert.equal(fgTracker.listPromoted('sess_1')[0].stopRetryable, true);
  assert.equal(fgTracker.listPromoted('sess_1')[0].state, 'killing');
  assert.equal(fgTracker.listPromoted('sess_1')[0].stopRequested, true);
  const retry = fgTracker.stopCommand(`${FOREGROUND_JOB_PREFIX}call_stuck`);
  assert.equal(retry.ok, true);
  assert.equal(retry.reason, '');
  assert.equal(cancelCount, 2);
});

test('foreground command tracker clears on stream end and honors kill switch', (t) => {
  let changes = 0;
  const disabled = createForegroundCommandTracker({
    enabledImpl: () => false,
    onChange: () => { changes += 1; },
  });
  t.after(() => disabled.dispose());
  assert.equal(
    disabled.startCommand({
      sessionId: 'sess_1',
      toolCallId: 'call_x',
      toolName: 'python_execute',
      toolInput: { code: 'print(1)' },
    }),
    false
  );
  assert.equal(changes, 0);

  const tracker = createForegroundCommandTracker({
    promoteDelayMs: 0,
    enabledImpl: () => true,
    onChange: () => { changes += 1; },
  });
  t.after(() => tracker.dispose());
  tracker.startCommand({
    sessionId: 'sess_2',
    requestId: 'stream_2',
    toolCallId: 'call_py',
    toolName: 'python_execute',
    toolInput: { code: 'import time\ntime.sleep(99)' },
  });
  assert.equal(tracker.listPromoted('sess_2').length, 1);
  assert.equal(tracker.clearStream({ sessionId: 'sess_2', requestId: 'stream_2' }), 1);
  assert.equal(tracker.listPromoted('sess_2').length, 0);
});

test('JB-274: the Background Jobs output view shows a coded waiting notice as plain text', () => {
  const fgTracker = createForegroundCommandTracker({
    onChange: () => {},
    cancelToolCall: () => true,
    setTimeoutImpl: () => null,
    clearTimeoutImpl: () => {},
    promoteDelayMs: 0,
    enabledImpl: () => true,
  });
  assert.equal(fgTracker.startCommand({
    sessionId: 'sess_n', requestId: 'stream_n', toolCallId: 'call_n',
    toolName: 'run_command', toolInput: { command: 'npm test' },
  }), true);
  fgTracker.appendOutput({
    toolCallId: 'call_n',
    lines: [],
    partial: 'jenny-notice:' + JSON.stringify({ code: 'workspace_busy_waiting', params: { tool: 'run_command' } }),
  });
  const out = fgTracker.readOutput(`${FOREGROUND_JOB_PREFIX}call_n`);
  assert.equal(out.ok, true);
  assert.equal(out.text, 'Waiting for another chat to finish a command in this folder.');
});
