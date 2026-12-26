'use strict';

const assert = require('node:assert/strict');
const { authorityProjectRoot } = require('../../services/skills-project-scope');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAdapterHarness, waitFor } = require('./session-runtime-chat-adapter-harness');
const { initializeSessionRuntimeComposition } = require('../../services/session-runtime/composition');
const { RuntimeApplicationService } = require('../../services/session-runtime/application-service');
const { ensureSessionTurnActorRegistry } = require('../../services/backend/session-turn-actor');
const { SessionExecutionAuthority } = require('../../services/backend/session-execution-authority');
const { initializeApplicationProjects } = require('../../services/projects/application-project-scope');
const { WorktreeRegistryService } = require('../../services/worktree-registry-service');
const { WorktreeService } = require('../../services/worktree-service');
const { retainManagedRuntimeController } = require('../../services/backend/chat-lifecycle-contracts');

// `project: { root, runMode, worktrees }` puts the chat in a real project bound to that folder, with the application's own
// project authority and (unless `worktrees: false`) the worktree service, instead of a fixed authority (row 257 Wave 4).
function bindProject(h, userDataPath, { root, runMode = 'auto', worktrees = true }) {
  const { service } = h;
  if (worktrees) {
    service.worktreeService = new WorktreeService({
      registryService: new WorktreeRegistryService(path.join(userDataPath, 'worktrees.json')) });
  }
  service.featureFlags.subagent_write_helpers = true;
  service.projectAuthority = null;
  initializeApplicationProjects(service, { userDataPath, hostMode: 'desktop' });
  const created = service.projectService.create({ name: 'Helpers' });
  const bound = service.projectService.bindRoot(created.project.id, root);
  assert.equal(bound.ok, true, JSON.stringify(bound));
  h.project = bound.project;
  h.sessionId = service.sessionStore.createSession({ title: 'Writer', projectId: bound.project.id, preferences: { run_mode: runMode } }).id;
  service.sessionExecutionAuthority = new SessionExecutionAuthority({ projectAuthority: service.projectAuthority,
    permissionStore: { getSnapshot: () => ({ version: 3, legacy_policies: {}, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ tools_knowledge_enabled: false, knowledge_roots: [] }) },
    // As services/skills-service.js: a project's skills live under its own root, so a worktree helper's snapshot differs there.
    skillsService: { getSidecarConfig: ({ authority } = {}) => ({ skills_bundled_root: null, skills_user_root: null,
      skills_project_root: authorityProjectRoot(authority) || null, skills_bundled_enabled: false, skills_user_enabled: false, skills_project_enabled: true,
      skills_disabled_ids: [], skills_auto_index: 'auto' }) },
    resolveProjectWorkspaceServices: service.resolveProjectWorkspaceServices });
}

// `turn: true` starts an ordinary chat turn (not an approved run) as the parent, with the
// unified runtime flag on unless `unified: false`.
async function fixture(t, { workspace = false, turn = false, unified = turn, background = unified, resume = false, model, project = null, before = null } = {}) {
  const h = createAdapterHarness(t, { registerTeardown: false });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-runtime-children-'));
  if (project) bindProject(h, root, project);
  else {
    const authority = { ...h.service.projectAuthority.captureSession(h.sessionId),
      ...(workspace ? { root_path: root, root_id: 'root_fixture', root_revision: 1 } : {}) };
    h.service.projectAuthority.requireCurrent = current => { assert.deepEqual(current, authority); return current; };
    h.service.projectAuthority.captureSession = id => {
      assert.equal(h.service.sessionStore.getSessionSummary(id).project_id, authority.project_id);
      return authority;
    };
  }
  h.service.options = { userDataPath: root };
  h.service.featureFlags.session_runtime = true;
  if (unified) h.service.featureFlags.subagent_unified_runtime = true;
  if (background) h.service.featureFlags.subagent_background = true;
  // Row 257 Wave 3: the turn's helpers may be resumed by the model (read when the turn binds its helpers).
  if (resume) Object.assign(h.service.featureFlags, { subagent_resume: true, subagent_model_resume: true });
  h.service.turnEventJournal = { list: () => [] };
  const logs = [];
  h.service._emitServiceLog = (...args) => logs.push(args);
  ensureSessionTurnActorRegistry(h.service);
  const runtime = initializeSessionRuntimeComposition(h.service);
  const starts = [];
  h.service.cancelChatStream = streamId => {
    starts.find(entry => entry.request.turnLease.identity.streamId === streamId)?.complete('cancelled');
  };
  h.service._startManagedSidecarChatStream = async request => {
    const lease = request.turnLease;
    if (!h.service.sessionStore.getSession(request.sessionId).messages.some(row => row.id === lease.identity.userMessageId)) {
      h.service.sessionStore.appendMessage(request.sessionId, { id: lease.identity.userMessageId,
        role: 'user', kind: 'message', content: request.prompt, turn_id: lease.identity.turnId,
        timestamp: new Date().toISOString() });
    }
    const controller = new AbortController();
    h.service.sessionTurnActors.attachController(lease, controller);
    let finish;
    controller._runtimeCompletion = new Promise(resolve => { finish = resolve; });
    const complete = (status = 'completed') => {
      h.service.sessionTurnActors.release(lease, { status });
      finish({ status, producerSettled: true, canonicalSettled: true });
    };
    controller.signal.addEventListener('abort', () => complete('cancelled'), { once: true });
    starts.push({ request, complete, settle: finish });
    return retainManagedRuntimeController({ sessionId: request.sessionId, streamId: lease.identity.streamId }, controller);
  };
  t.after(async () => {
    const schedulers = new Set([runtime.scheduler, h.service.sessionRuntime?.scheduler].filter(Boolean));
    for (const scheduler of schedulers) scheduler.beginClosing();
    for (const entry of starts) entry.complete();
    await Promise.allSettled([...schedulers].flatMap(scheduler => scheduler.cleanupPromises()));
    await h.disposeHarness();
    fs.rmSync(root, { recursive: true, force: true });
  });
  before?.(h); // what must stand before the parent turn starts
  const app = new RuntimeApplicationService({ getRuntime: () => runtime });
  const started = turn
    ? await runtime.submit({ sessionId: h.sessionId, prompt: 'Inspect', ...(model ? { preferredModel: model } : {}) },
      { idempotencyKey: 'turn_1' })
    : await app.start({ session_id: h.sessionId, prompt: 'Inspect', idempotency_key: 'root_1',
      purpose: 'Inspect project', limits: { inference_requests: 3, input_tokens: 96, output_tokens: 96 } });
  assert.equal(started.ok, true);
  await waitFor(() => starts.length === 1, () => JSON.stringify(logs));
  // A helper_batch request on behalf of a started turn (`entry`, default the parent).
  const batch = (params, entry = starts[0]) => {
    const inference = entry.request.runtimeOperationGateway.inference;
    return entry.request.runtimeOperationGateway.children.batch({ schema_version: 1, api_version: '2026-10-15',
      kind: 'helper_batch', request_id: inference.requestId, session_id: entry.request.sessionId,
      authority_revision: inference.authorityRevision, operation_id: `delegate:req-1:call_1:task:1:${params.action}`, ...params });
  };
  return { ...h, runtime, app, started, starts, logs, batch,
    spawn: (task = 'Read the project', call = 'spawn_1') => starts[0].request.runtimeOperationGateway.children.spawn({ task }, call) };
}

module.exports = { fixture };
