'use strict';

// new-test-file: tests/chat-workspace-service.test.js sits at the 600-line cap; this covers one new case, a switched-off activity monitor in the Background tasks coverage.

const test = require('node:test');
const assert = require('node:assert/strict');

const { ChatWorkspaceService } = require('../services/chat-workspace-service');
const {
  authorityOf,
  fakeChanges,
  fakeStore,
  fakeViewStore,
  makeClock,
  req,
} = require('./helpers/chat-workspace-fixtures');

test('background tasks: a switched-off activity monitor is not a broken source, a failed read still is', async () => {
  const wiring = (extra) => new ChatWorkspaceService({
    viewStore: fakeViewStore(),
    getStore: () => ({ ...fakeStore(), listSessions: () => [] }),
    captureAuthority: () => authorityOf(),
    resolveGitService: () => ({}),
    getBackgroundJobTracker: () => ({ getSessionJobs: () => [] }),
    getRuntimeStore: () => ({ listSummaries: () => ({ items: [], next_cursor: null }) }),
    changeSummary: fakeChanges(),
    now: makeClock().now,
    notifierOptions: { intervalMs: 0 },
    ...extra,
  });
  const off = (await wiring({ isActivityEnabled: () => false }).getSummary(req())).summary.background_tasks;
  assert.equal(off.data.coverage, 'complete');
  assert.deepEqual(off.data.unsupported_sources, []);
  assert.equal(off.reason, null);
  assert.deepEqual(off.data.counts, { active: 0, waiting: 0, failed: 0, completed: 0 });

  const broken = wiring({
    isActivityEnabled: () => true,
    getWorkspaceTestSource: () => ({ getActivityRuns: () => { throw new Error('boom'); }, subscribeActivity: () => () => {} }),
  });
  const failed = (await broken.getSummary(req())).summary.background_tasks;
  assert.equal(failed.reason, 'source_read_failed');
  assert.deepEqual(failed.data.failed_sources, ['workspace_test']);
  assert.equal(failed.data.coverage, 'partial');
});
