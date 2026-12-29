'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assembleProjectFacts } = require('../services/project-recap-facts');
const { createWorkspaceTestRunnerWiring } = require('../services/main/workspace-test-runner-wiring');

function makeDeps(overrides = {}) {
  const projects = overrides.projects || {
    project_alpha: { id: 'project_alpha', name: 'budget-tracker', root_path: 'G:/proj/budget', root_id: 'root_alpha' },
    project_general: { id: 'project_general', name: 'General', root_path: null, root_id: null },
  };
  const sessions = overrides.sessions || [
    {
      id: 'sess_1', project_id: 'project_alpha', title: 'Add Q3 rollover check',
      updated_at: '2026-12-27T06:40:00.000Z', message_count: 6, lockdown: false,
      pending_plan_proposal: { id: 'plan_1' },
    },
    {
      id: 'sess_2', project_id: 'project_alpha', title: 'Secret audit',
      updated_at: '2026-12-27T06:10:00.000Z', message_count: 4, lockdown: true,
    },
    {
      id: 'sess_helper', project_id: 'project_alpha', title: 'Helper run',
      session_type: 'helper', updated_at: '2026-12-27T06:50:00.000Z', message_count: 2,
    },
    {
      id: 'sess_archived', project_id: 'project_alpha', title: 'Old archived chat',
      archived_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-27T06:55:00.000Z', message_count: 2,
    },
    {
      id: 'sess_other', project_id: 'project_general', title: 'General chat',
      updated_at: '2026-12-27T06:59:00.000Z', message_count: 2,
    },
  ];
  const fullById = overrides.fullById || {
    sess_1: {
      id: 'sess_1',
      messages: [
        {
          timestamp: '2026-12-27T06:35:00.000Z',
          tool_result: {
            call_id: 'c1',
            tool_name: 'run_command',
            exit_code: 1,
            is_error: false,
            output_text: 'SECRET_TOKEN=supersecret\n=== 1 failed, 42 passed in 1.23s ===',
            metadata: { command: 'pytest --api-key=secret123' },
          },
        },
        {
          timestamp: '2026-12-27T06:20:00.000Z',
          tool_result: {
            call_id: 'c2',
            tool_name: 'edit_file',
            is_error: false,
            metadata: { status: 'refused', path: 'C:/secret/file.txt' },
          },
        },
      ],
    },
  };
  const turnEventsById = overrides.turnEventsById || {
    sess_1: [
      {
        kind: 'assistant_error',
        timestamp: '2026-12-27T06:15:00.000Z',
        payload: {
          error_code: 'CMP-AI-0010',
          promoted_observations: [{ event_type: 'agent.stopped_due_to_loop', error_code: 'CMP-AI-0010' }],
        },
      },
    ],
  };
  return {
    projectService: { get: (id) => projects[id] || null },
    projectWorkspacePool: overrides.projectWorkspacePool || {
      capture: (id) => {
        const p = projects[id];
        if (!p) return { ok: false, reason: 'project_not_found' };
        if (!p.root_path) return { ok: true, authority: { project_id: id, root_path: null, root_id: null } };
        return { ok: true, authority: { project_id: id, root_path: p.root_path, root_id: p.root_id } };
      },
    },
    sessionStore: {
      listSessions: () => sessions,
      getSession: (id) => fullById[id] || { id, messages: [] },
      getSessionTurnEvents: (id) => turnEventsById[id] || [],
    },
    projectNotesService: overrides.projectNotesService || {
      get: (id) => (id === 'project_alpha'
        ? { ok: true, note: { text: 'Keep UTC dates.', updatedAt: '2026-12-27T05:00:00.000Z', updatedBy: 'user' } }
        : { ok: true, note: { text: '', updatedAt: null, updatedBy: null } }),
    },
    shellConfigService: overrides.shellConfigService || {
      getState: () => ({
        followUps: [
          { id: 't1', projectId: 'project_alpha', sourceKind: 'agent_task', status: 'active', title: 'Fix DST boundary', createdAt: '2026-12-26T10:00:00.000Z' },
          { id: 't2', projectId: 'project_alpha', sourceKind: 'agent_task', status: 'deferred', title: 'Due task', deferredUntil: '2026-12-26T00:00:00.000Z' },
          { id: 't3', projectId: 'project_alpha', sourceKind: 'agent_task', status: 'resolved', title: 'Shipped parser', resolvedAt: '2026-12-27T01:00:00.000Z' },
          { id: 't4', projectId: 'project_general', sourceKind: 'agent_task', status: 'active', title: 'Unrelated task' },
        ],
      }),
    },
    resolveGitServiceForRoot: () => ({ getStatus: async () => ({ ok: true }) }),
    changeSummary: overrides.changeSummary || {
      listChanges: async () => ({
        state: 'available',
        data: { branch: 'main', file_count: 2, additions: 30, deletions: 5, files: [{ path: 'csv_dates.py' }] },
      }),
    },
    testRunnerWiring: overrides.testRunnerWiring || {
      readHistoryForRoot: () => ({
        configs: [{ id: 'pytest', name: 'pytest' }],
        latestRuns: [{ runId: 'r1', configId: 'pytest', configName: 'pytest', status: 'failed', exitCode: 1, passedCount: 42, failedCount: 1, finishedAt: '2026-12-27T06:35:00.000Z' }],
      }),
    },
    listParkedApprovals: overrides.listParkedApprovals || (() => [
      { session_id: 'sess_1', status: 'pending' },
      { session_id: 'sess_helper', status: 'parked', helper: { parent_session_id: 'sess_1' } },
      { session_id: 'sess_other', status: 'pending' },
    ]),
    now: () => new Date('2026-12-27T07:00:00.000Z'),
  };
}

test('assembleProjectFacts aggregates waiting, Git, checks, tasks, chats, notes, and redaction-free snags', async () => {
  const res = await assembleProjectFacts({ projectId: 'project_alpha', ...makeDeps() });
  assert.equal(res.ok, true);
  const f = res.facts;
  assert.equal(f.projectName, 'budget-tracker');
  assert.equal(f.isEmpty, false);
  assert.equal(f.totalChats, 2, 'excludes helper, archived, and other-project chats');
  assert.equal(f.lockedChatCount, 1);
  assert.equal(f.waiting.length, 2, '1 approval + 1 plan for project_alpha only');
  assert.equal(f.waiting[0].kind, 'approval');
  assert.equal(f.waiting[0].count, 2, 'counts both direct and helper-parked approvals on sess_1');
  assert.equal(f.waiting[1].kind, 'plan');
  assert.equal(f.changes.available, true);
  assert.equal(f.changes.fileCount, 2);
  assert.equal(f.checks.latestRuns[0].failedCount, 1);
  assert.equal(f.tasks.openCount, 2);
  assert.equal(f.tasks.open[0].title, 'Due task', 'due task sorts first');
  assert.equal(f.tasks.doneCount, 1);
  assert.equal(f.notes.hasContent, true);
  assert.equal(f.snags.items.length, 3);
  assert.equal(f.snags.items[0].kind, 'exit');
  assert.deepEqual(f.snags.items[0].testCounts, { passed: 42, failed: 1, runner: 'pytest' });
  assert.equal(f.snags.items[1].kind, 'refused');
  assert.equal(f.snags.items[2].kind, 'stuck_loop');
  const serialized = JSON.stringify(f);
  assert.doesNotMatch(serialized, /supersecret|secret123|C:\/secret\/file/, 'never leaks raw args or stdout into facts');
});

test('assembleProjectFacts omits Changes and Checks for General and flags missing folders honestly', async () => {
  const gen = await assembleProjectFacts({ projectId: 'project_general', ...makeDeps() });
  assert.equal(gen.ok, true);
  assert.equal(gen.facts.isGeneral, true);
  assert.equal(gen.facts.folder.hasFolder, false);
  assert.equal(gen.facts.changes, null);
  assert.equal(gen.facts.checks, null);

  const missing = await assembleProjectFacts({
    projectId: 'project_alpha',
    ...makeDeps({ projectWorkspacePool: { capture: () => ({ ok: false, reason: 'root_unavailable' }) } }),
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.facts.folder.hasFolder, true);
  assert.equal(missing.facts.folder.folderMissing, true);
  assert.equal(missing.facts.changes, null);
  assert.equal(missing.facts.checks, null);
});

test('assembleProjectFacts detects a brand-new empty project cleanly', async () => {
  const res = await assembleProjectFacts({
    projectId: 'project_general',
    ...makeDeps({
      sessions: [],
      shellConfigService: { getState: () => ({ followUps: [] }) },
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.facts.isEmpty, true);
});

test('workspaceTestRunnerWiring.readHistoryForRoot reads a non-active root without switching active root', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-recap-tr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rootA = path.join(dir, 'rootA');
  const rootB = path.join(dir, 'rootB');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  let activeRoot = rootA;
  const runner = {
    calls: [],
    async runTestCommand(req) {
      runner.calls.push(req);
      return { status: 'passed', exitCode: 0, durationMs: 12, finishedAt: '2026-12-27T06:00:00.000Z' };
    },
  };
  const wiring = createWorkspaceTestRunnerWiring({
    userDataDir: path.join(dir, 'userData'),
    shellConfigService: { getToolsWorkspaceRoot: () => activeRoot },
    runner,
    featureFlagProvider: () => ({ workspace_test_runner: true }),
    now: () => new Date('2026-12-27T06:00:00.000Z'),
    makeRunId: () => 'run_a1',
  });
  wiring.saveConfigs([{ id: 'unit_fast', label: 'Unit tests (fast)', command: 'echo ok' }]);
  await wiring.run({ configId: 'unit_fast' });
  activeRoot = rootB;
  assert.equal(wiring.getState().configs.length, 0, 'active root B has no configs');
  const histA = wiring.readHistoryForRoot(rootA);
  assert.equal(histA.configs.length, 1);
  assert.equal(histA.configs[0].name, 'Unit tests (fast)');
  assert.equal(histA.latestRuns.length, 1);
  assert.equal(histA.latestRuns[0].runId, 'run_a1');
  assert.equal(histA.latestRuns[0].configName, 'Unit tests (fast)');
  assert.equal(wiring.getState().configs.length, 0, 'active root B remained untouched');
});
