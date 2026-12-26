'use strict';
// new-test-file: a writing helper's approval card (row 257 Wave 4) is a new surface; chat-stream-tool-approval-parked.test.js is at its line cap
const test = require('node:test');
const assert = require('node:assert/strict');

const { listParkedApprovals, parkedApprovalCounts } = require('../services/backend/parked-approval-service');
const { SESSION, WORK, createService, storeRecord, ask, cardShown } = require('./helpers/parked-approval-fixture');

// Row 257 Wave 4: a helper's card. The run against the real sidecar is session-runtime/helper-approval-stdio.test.js.
function helperService(t, { kind = 'shared', confirmed = false, runMode = 'ask' } = {}) {
  const service = createService(t);
  service.runtime.run(undefined, { request: { approvalMode: runMode === 'auto' ? 'auto_run' : 'prompt' } });
  const summary = { id: SESSION, session_type: 'helper', title: 'Editor', run_mode: runMode,
    helper_meta: { helper_id: WORK, parent_session_id: 'session_parent', write: { kind, branch: kind === 'worktree' ? 'jenny-helper/x' : '' } },
    helper_write_state: confirmed ? { confirmed_at: '2026-12-21T00:00:00.000Z' } : {} };
  service.sessionStore.peekSessionSummary = () => summary;
  service.configService = { getChatUiState: () => ({ safetyMode: 'normal' }) };
  service.confirmed = [];
  service.helperWorktrees = { confirmShared: (id) => service.confirmed.push(id) };
  return service;
}

test('a helper edits its confirmed folder, or its Auto worktree, without a card; everything else still asks', (t) => {
  const { helperEditApproves } = require('../services/backend/helper-approval-gate');
  const ask1 = { toolName: 'write_file', sessionId: SESSION, streamId: 'stream_1' };
  const confirmed = helperService(t, { confirmed: true });
  assert.equal(helperEditApproves(confirmed, ask1), true);
  for (const patch of [{ toolName: 'delete_file' }, { toolName: 'move_file' }, { toolName: 'run_command' }, { oneOffOnly: true },
    { sensitive: true }, { controller: { unattendedPauseRequested: true } }]) {
    assert.equal(helperEditApproves(confirmed, { ...ask1, ...patch }), false, JSON.stringify(patch));
  }
  confirmed.configService.getChatUiState = () => ({ safetyMode: 'paranoid' });
  assert.equal(helperEditApproves(confirmed, ask1), false);
  assert.equal(helperEditApproves(helperService(t), ask1), false);
  assert.equal(helperEditApproves(helperService(t, { kind: 'worktree', runMode: 'auto' }), ask1), true);
  assert.equal(helperEditApproves(helperService(t, { kind: 'worktree', runMode: 'ask' }), ask1), false);
  assert.equal(helperEditApproves(createService(t), ask1), false, 'not a helper');
  const off = helperService(t, { confirmed: true });
  off.configService.getChatUiState = () => ({ safetyMode: 'normal', helpersWrite: false });
  assert.equal(helperEditApproves(off, ask1), false, 'JB-342: with the setting off, a running helper asks again');
});

test('an allowed first edit confirms the folder; the answered turn never asks again', async (t) => {
  const service = helperService(t);
  storeRecord(service, { status: 'approved' });
  const asked = ask(service);
  assert.equal((await asked.promise) !== false, true);
  assert.deepEqual(service.confirmed, [SESSION]);
  assert.equal(cardShown(service), false);
});

test('a helper\'s card is listed under the chat it works for', (t) => {
  const service = helperService(t);
  service.runtime.pauseOn(WORK, 'cp_1');
  storeRecord(service);
  service.sessionStore.peekSession = () => ({ turn_events: [{ kind: 'tool_use', tool_call_id: 'call_1', payload: { reason: 'Edits the folder.' } }] });
  const [view] = listParkedApprovals(service).parked;
  assert.deepEqual(view.helper, { parent_session_id: 'session_parent', title: 'Editor', write: 'shared', branch: '', reason: 'Edits the folder.' });
  assert.deepEqual([...parkedApprovalCounts(service)], [['session_parent', 1]]);
});
