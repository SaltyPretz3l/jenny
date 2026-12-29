'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ProjectRecapService } = require('../services/project-recap-service');

function makeBackend(overrides = {}) {
  const sessions = overrides.sessions || [
    { id: 's_open', project_id: 'project_alpha', title: 'Open work', updated_at: '2026-12-27T06:40:00.000Z', message_count: 2, lockdown: false },
    { id: 's_lock', project_id: 'project_alpha', title: 'Locked private chat', updated_at: '2026-12-27T06:50:00.000Z', message_count: 2, lockdown: true },
  ];
  const fullById = overrides.fullById || {
    s_open: { id: 's_open', messages: [{ role: 'user', content: 'Fix CSV dates' }, { role: 'assistant', content: 'Done.' }] },
    s_lock: {
      id: 's_lock',
      messages: [
        { role: 'user', content: 'LOCKED_SECRET_NOTE' },
        { timestamp: '2026-12-27T06:49:00.000Z', tool_result: { call_id: 'cl1', tool_name: 'run_command', exit_code: 2 } },
      ],
    },
  };
  return {
    hostMode: overrides.hostMode || 'desktop',
    featureFlags: { project_recap: true, ...(overrides.featureFlags || {}) },
    offlineIntelligenceService: overrides.offlineIntelligenceService || { getMode: () => 'standard' },
    _teamEngineSelection: overrides._teamEngineSelection || null,
    currentEngineType: overrides.currentEngineType ?? 'anthropic-api',
    currentModel: overrides.currentModel ?? 'claude-sonnet',
    currentStatus: { model_loaded: overrides.modelLoaded !== false },
    sidecarClient: overrides.sidecarClient !== undefined ? overrides.sidecarClient : {},
    sidecarManager: { getStatus: () => ({ phase: overrides.sidecarPhase || 'ready' }) },
    activeStreams: new Set(overrides.activeStreams || []),
    projectService: {
      get: (id) => (id === 'project_alpha' ? { id, name: 'budget-tracker', root_path: null, root_id: null } : null),
    },
    projectWorkspacePool: { capture: (id) => ({ ok: true, authority: { project_id: id, root_path: null, root_id: null } }) },
    sessionStore: { listSessions: () => sessions, getSession: (id) => fullById[id] || { id, messages: [] } },
    projectNotesService: overrides.projectNotesService || { get: () => ({ ok: true, note: { text: '' } }) },
    listParkedApprovals: () => [{ session_id: 's_lock', status: 'pending' }],
  };
}

test('ProjectRecapService fails closed when disabled or on hosted server', async () => {
  const off = new ProjectRecapService({ backendService: makeBackend({ featureFlags: { project_recap: false } }) });
  assert.deepEqual(await off.getFacts('project_alpha'), { ok: false, reason: 'feature_disabled' });
  assert.deepEqual(await off.summarize('project_alpha'), { ok: false, reason: 'feature_disabled' });

  const hosted = new ProjectRecapService({ backendService: makeBackend({ hostMode: 'server' }) });
  assert.deepEqual(await hosted.getFacts('project_alpha'), { ok: false, reason: 'feature_disabled' });
});

test('ProjectRecapService reports disabled summary reasons honestly in getFacts', async () => {
  const noModel = new ProjectRecapService({ backendService: makeBackend({ currentModel: '', modelLoaded: false }) });
  const r1 = await noModel.getFacts('project_alpha');
  assert.equal(r1.ok, true);
  assert.equal(r1.facts.summaryAvailability.available, false);
  assert.equal(r1.facts.summaryAvailability.reason, 'no_model_loaded');

  const forced = new ProjectRecapService({
    backendService: makeBackend({
      offlineIntelligenceService: { getMode: () => 'local_only' },
      currentEngineType: 'anthropic-api',
    }),
  });
  const r2 = await forced.getFacts('project_alpha');
  assert.equal(r2.ok, true);
  assert.equal(r2.facts.summaryAvailability.available, false);
  assert.equal(r2.facts.summaryAvailability.reason, 'force_local_blocked');

  const teamModel = new ProjectRecapService({
    backendService: makeBackend({
      featureFlags: { project_recap: true, team: true },
      currentEngineType: 'openai-compatible',
      currentModel: 'team/team1/node1/qwen4',
      _teamEngineSelection: { id: 'team/team1/node1/qwen4', teamId: 'team1', engineType: 'openai-compatible', model: 'qwen4', baseUrl: 'http://127.0.0.1:9999' },
    }),
  });
  const r3 = await teamModel.getFacts('project_alpha');
  assert.equal(r3.ok, true);
  assert.equal(r3.facts.summaryAvailability.available, false);
  assert.equal(r3.facts.summaryAvailability.reason, 'team_model_active');
});

test('ProjectRecapService excludes locked chats on cloud engines and includes them on local engines', async () => {
  const sentCloud = [];
  const logs = [];
  const cloudSvc = new ProjectRecapService({
    backendService: makeBackend({ currentEngineType: 'anthropic-api', currentModel: 'claude-sonnet' }),
    logger: (...args) => logs.push(args),
    requestInference: async (_svc, method, params) => {
      sentCloud.push({ method, params });
      return {
        status: 'ok',
        summary: '## Goal\n- Fix CSV dates\n\n## Decisions\n- Keep UTC\n\n## Pick up next\n- Run tests',
        sections: { goal: ['Fix CSV dates'], decisions: ['Keep UTC'], next_up: ['Run tests'] },
        truncated: false,
      };
    },
  });
  const res = await cloudSvc.summarize('project_alpha', { requestId: 'req_cloud_1' });
  assert.equal(res.ok, true);
  assert.equal(res.scope.excludedLockedChats, 1);
  assert.equal(res.scope.chatsRead, 1);
  assert.equal(sentCloud[0].method, 'project.generate_recap');
  const cloudJson = JSON.stringify(sentCloud[0].params);
  assert.doesNotMatch(cloudJson, /LOCKED_SECRET_NOTE|Locked private chat/, 'locked chat content and metadata never leave PC');
  assert.doesNotMatch(JSON.stringify(logs), /Fix CSV dates|Keep UTC/, 'summary prose is never logged');

  const sentLocal = [];
  const localSvc = new ProjectRecapService({
    backendService: makeBackend({ currentEngineType: 'openai-compatible', currentModel: 'Qwen4-35B-A3B' }),
    requestInference: async (_svc, _method, params) => {
      sentLocal.push(params);
      return { status: 'ok', summary: '## Goal\n- Audit\n\n## Decisions\n- None\n\n## Pick up next\n- Review', sections: null };
    },
  });
  const localRes = await localSvc.summarize('project_alpha', { requestId: 'req_local_1' });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.scope.excludedLockedChats, 0);
  assert.match(JSON.stringify(sentLocal[0]), /LOCKED_SECRET_NOTE/);
});

test('ProjectRecapService refuses cloud summary when all chats are locked and nothing else exists', async () => {
  const svc = new ProjectRecapService({
    backendService: makeBackend({
      currentEngineType: 'anthropic-api',
      sessions: [{ id: 's_lock', project_id: 'project_alpha', title: 'Locked only', updated_at: '2026-12-27T06:50:00.000Z', message_count: 2, lockdown: true }],
    }),
  });
  const res = await svc.summarize('project_alpha');
  assert.deepEqual(res, { ok: false, reason: 'all_chats_locked' });
});

test('ProjectRecapService cancelSummary aborts cancelSignal cleanly', async () => {
  let capturedSignal = null;
  let release;
  const svc = new ProjectRecapService({
    backendService: makeBackend({ currentEngineType: 'openai-compatible', currentModel: 'Qwen4-35B-A3B' }),
    requestInference: (_svc, _method, _params, opts) => {
      capturedSignal = opts.cancelSignal;
      return new Promise((_resolve, reject) => {
        release = () => reject(Object.assign(new Error('preempted'), { reason: 'auxiliary_preempted' }));
        opts.cancelSignal.addEventListener('abort', release, { once: true });
      });
    },
  });
  const pending = svc.summarize('project_alpha', { requestId: 'req_cancel_1' });
  await new Promise((r) => setTimeout(r, 10));
  const cancelRes = svc.cancelSummary('req_cancel_1');
  assert.deepEqual(cancelRes, { ok: true, cancelled: true });
  assert.equal(capturedSignal.aborted, true);
  assert.deepEqual(await pending, { ok: false, reason: 'cancelled' });
  svc.dispose();
});

test('ProjectRecapService cancels or rejects before inference if Stop/dispose/duplicate lands during fact assembly', async () => {
  let releaseGit;
  let inferenceCalls = 0;
  const backend = makeBackend({ currentEngineType: 'openai-compatible', currentModel: 'Qwen4-35B-A3B' });
  backend.projectService = { get: (id) => ({ id, name: 'budget-tracker', root_path: 'G:/proj/budget', root_id: 'r1' }) };
  backend.projectWorkspacePool = { capture: (id) => ({ ok: true, authority: { project_id: id, root_path: 'G:/proj/budget', root_id: 'r1' } }) };
  backend.resolveProjectWorkspaceServices = () => ({ workspaceGitService: { getStatus: async () => ({ ok: true }) } });
  const svc = new ProjectRecapService({
    backendService: backend,
    changeSummary: {
      listChanges: () => new Promise((resolve) => {
        releaseGit = () => resolve({ state: 'available', data: { branch: 'main', file_count: 0, files: [] } });
      }),
    },
    requestInference: async () => { inferenceCalls += 1; return { status: 'ok', summary: 'nope' }; },
  });
  const p1 = svc.summarize('project_alpha', { requestId: 'req_assemble_race' });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await svc.summarize('project_alpha', { requestId: 'req_assemble_race' }), { ok: false, reason: 'request_in_flight' });
  assert.deepEqual(svc.cancelSummary('req_assemble_race'), { ok: true, cancelled: true });
  releaseGit();
  assert.deepEqual(await p1, { ok: false, reason: 'cancelled' });
  assert.equal(inferenceCalls, 0, 'cancelled during assembly never dispatches inference');

  svc.dispose();
  assert.deepEqual(await svc.summarize('project_alpha', { requestId: 'req_after_dispose' }), { ok: false, reason: 'cancelled' });
});

const localBackend = (overrides = {}) => makeBackend({ currentEngineType: 'openai-compatible', currentModel: 'Qwen4-35B-A3B', ...overrides });
const agentTask = (id, sessionId, status = 'active') => ({ id, projectId: 'project_alpha', sourceKind: 'agent_task', status, title: `TASK_${id}`, sessionId });

test('JB-663: a cloud model gets no task that a locked or deleted chat made; a local one gets them all', async () => {
  const sessions = [
    { id: 's_open', project_id: 'project_alpha', title: 'Open', updated_at: '2026-12-27T06:40:00.000Z', message_count: 2 },
    { id: 's_old_lock', project_id: 'project_alpha', title: 'Archived', archived_at: '2026-12-01T00:00:00.000Z', message_count: 2, lockdown: true },
  ];
  const shellConfigService = { getState: () => ({ followUps: [agentTask('mine', ''), agentTask('open', 's_open'),
    agentTask('locked', 's_old_lock'), agentTask('done', 's_old_lock', 'resolved'), agentTask('gone', 's_deleted')] }) };
  const sentBy = async (backendService) => {
    let sent = '';
    const svc = new ProjectRecapService({ backendService, shellConfigService,
      requestInference: async (_svc, _method, params) => { sent = params.packet.facts_lines.join('\n'); return { status: 'ok', summary: 'x' }; } });
    assert.equal((await svc.summarize('project_alpha')).ok, true);
    return sent;
  };
  const cloud = await sentBy(makeBackend({ sessions }));
  assert.match(cloud, /TASK_mine/);
  assert.match(cloud, /TASK_open/);
  assert.doesNotMatch(cloud, /TASK_(locked|done|gone)/);
  const local = await sentBy(localBackend({ sessions }));
  for (const id of ['mine', 'open', 'locked', 'done', 'gone']) assert.match(local, new RegExp(`TASK_${id}`));
});

test('JB-665: a model chosen since the prompt named one gets nothing', async () => {
  let calls = 0;
  const svc = new ProjectRecapService({ backendService: makeBackend(), requestInference: async () => { calls += 1; return { status: 'ok', summary: 'x' }; } });
  assert.deepEqual(await svc.summarize('project_alpha', { expectedModel: 'Qwen4-35B-A3B' }), { ok: false, reason: 'model_changed' });
  assert.equal(calls, 0);
  assert.equal((await svc.summarize('project_alpha', { expectedModel: 'claude-sonnet' })).ok, true);
  // JB-690: the same name, but shown as local.
  assert.deepEqual(await svc.summarize('project_alpha', { expectedModel: 'claude-sonnet', expectedLocal: true }), { ok: false, reason: 'model_changed' });
  assert.equal(calls, 1);
  assert.equal((await svc.summarize('project_alpha', { expectedModel: 'claude-sonnet', expectedLocal: false })).ok, true);
});

test('JB-671, JB-672: a stopped summary counts until its generation ends, and one pushed aside is not called cancelled', async () => {
  const ends = [];
  const svc = new ProjectRecapService({ backendService: localBackend(),
    requestInference: () => new Promise((_resolve, reject) => { ends.push(() => reject(Object.assign(new Error('x'), { reason: 'auxiliary_preempted' }))); }) });
  const running = [];
  for (let n = 0; n < 8; n += 1) {
    running.push(svc.summarize('project_alpha', { requestId: `r${n}` }));
    svc.cancelSummary(`r${n}`);
  }
  assert.deepEqual(svc.cancelSummary('r0'), { ok: true, cancelled: false });
  assert.deepEqual(await svc.summarize('project_alpha', { requestId: 'r8' }), { ok: false, reason: 'too_many_requests' });
  for (const result of await Promise.all(running)) assert.equal(result.reason, 'cancelled');
  const pushed = svc.summarize('project_alpha', { requestId: 'r9' });
  while (!ends.length) await new Promise((r) => setTimeout(r, 5));
  ends[0]();
  assert.deepEqual(await pushed, { ok: false, reason: 'preempted' });
});

test('JB-674: empty chats are not opened, each other one once, and never more than twenty', async () => {
  const sessions = Array.from({ length: 60 }, (_, n) => ({ id: `s${n}`, project_id: 'project_alpha', title: `C${n}`,
    updated_at: new Date(Date.UTC(2026, 11, 27) - n * 60_000).toISOString(), message_count: n < 10 ? 0 : 3 }));
  const opened = [];
  const backendService = localBackend({ sessions });
  let ticks = 0;
  backendService.sessionStore.getSession = (id) => {
    opened.push(id);
    setImmediate(() => { ticks += 1; });
    return { id, messages: [{ tool_result: { call_id: 'c', tool_name: 'read_file' } }] };
  };
  const svc = new ProjectRecapService({ backendService, requestInference: async () => { assert.fail('nothing to sum up'); } });
  assert.equal((await svc.summarize('project_alpha')).ok, false);
  assert.equal(opened.length, 20);
  assert.equal(new Set(opened).size, 20);
  assert.ok(opened.every((id) => Number(id.slice(1)) >= 10));
  assert.ok(ticks >= 19, 'the window gets its turn between two chats');
});
