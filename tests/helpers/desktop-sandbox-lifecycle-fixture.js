'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { DesktopSandboxService } = require('../../services/execution/desktop-sandbox-service');
const { ExecutionReceipts } = require('../../services/execution/execution-receipts');
const { digest, sandboxError } = require('../../services/execution/sandbox-errors');
const { SessionExecutionAuthority } = require('../../services/backend/session-execution-authority');
const { ResourceBroker } = require('../../services/session-runtime/resource-broker');
const { PhysicalPathResolver } = require('../../services/session-runtime/physical-paths');
const { ToolResourceOperations } = require('../../services/session-runtime/resource-operations');
const { createToolResourceClaim } = require('../../services/tools/tool-resource-execution');

const { deferred } = require('./deferred');

async function fixture(t, { enabled = false, root = null, getBackend = () => null } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'jenny-desktop-sandbox-lifecycle-'));
  const workspace = root || path.join(base, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  const config = Object.assign(new EventEmitter(), {
    state: { toolsWorkspaceRoot: workspace, commandSandbox: { enabled } },
    getState() { return this.state; },
    updateCommandSandbox(patch) {
      this.state = { ...this.state, commandSandbox: { ...this.state.commandSandbox, ...patch } };
      this.emit('changed');
    },
    setWorkspaceRoot(value) {
      this.state = { ...this.state, toolsWorkspaceRoot: value };
      this.emit('changed');
    },
  });
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return { base, workspace, config, getBackend };
}

function fakeLauncher({ detectError = null, cleanupError = null } = {}) {
  const calls = [];
  const launcher = {
    endpoint: 'unix:///var/run/docker.sock',
    calls,
    async detect() {
      calls.push(['detect']);
      if (detectError) throw detectError;
      return { engine: 'linux', architecture: 'amd64' };
    },
    async listOwned() { calls.push(['listOwned']); return []; },
    async build() { calls.push(['build']); return 'sha256:' + 'a'.repeat(64); },
    async ensureVolume() { calls.push(['ensureVolume']); },
    async ensureMirrorVolume(mirrorId) { calls.push(['ensureMirrorVolume', mirrorId]); return { name: 'jenny-mirror-' + mirrorId, created: false }; },
    async listMirrorVolumes() { calls.push(['listMirrorVolumes']); return []; },
    async removeMirrorVolume(mirrorId) { calls.push(['removeMirrorVolume', mirrorId]); },
    async create() { calls.push(['create']); return 'c'.repeat(64); },
    async stopAndRemove(id) {
      calls.push(['stopAndRemove', id]);
      if (cleanupError) throw cleanupError;
      return { cleanupConfirmed: true };
    },
  };
  return launcher;
}

function stagedSnapshot(base) {
  return async ({ stagingRoot }) => {
    await fs.mkdir(stagingRoot, { recursive: true });
    const id = randomUUID();
    const directory = path.join(stagingRoot, id);
    await fs.mkdir(directory);
    return { id, directory, digest: digest([]), root: base };
  };
}

async function readyService(t, options = {}) {
  const setup = await fixture(t, options);
  setup.authority = Object.freeze({ project_id: 'project_test', root_path: setup.workspace,
    root_id: 'root', root_revision: 0, device_id: null, inode: null });
  setup.currentAuthority = setup.authority;
  const projectAuthority = {
    captureSession: () => setup.currentAuthority,
    requireCurrent: authority => assert.deepEqual(authority, setup.currentAuthority),
  };
  const launcher = options.launcher || fakeLauncher();
  const service = new DesktopSandboxService({
    userDataPath: setup.base,
    sourceRoot: setup.base,
    configService: setup.config,
    getBackend: () => ({ ...setup.getBackend(), projectAuthority }),
    launcherFactory: () => launcher,
    snapshot: options.snapshot || stagedSnapshot(setup.workspace),
    buildContext: async () => ({ directory: setup.base, digest: 'b'.repeat(64) }),
    platform: 'win32',
  });
  service.enabled = true;
  service.state = 'ready';
  service.launcher = launcher;
  service.receipts = new ExecutionReceipts(service.directory);
  service.imageId = 'sha256:' + 'a'.repeat(64);
  t.after(() => service.close().catch(() => {}));
  return Object.assign(setup, { launcher, service });
}

function attachFakeWorker(service, { executeGate = null, validateError = null, result = null } = {}) {
  const workers = [];
  service._worker = async (_snapshot, binding) => {
    const transport = {
      admissionCheck: null,
      async request(operation) {
        assert.equal(operation, 'status');
        return { incarnation: '11111111-1111-4111-8111-111111111111' };
      },
      dispose() { this.disposed = true; },
    };
    Object.assign(binding, { container_id: 'c'.repeat(64), image_id: service.imageId });
    const worker = {
      containerId: binding.container_id,
      transport,
      broker: {
        async execute(_args, options = {}) {
          await options.beforeAdmission?.();
          await transport.admissionCheck?.();
          worker.commandCount = (worker.commandCount || 0) + 1;
          if (validateError) throw validateError;
          if (executeGate) await executeGate.promise;
          return result || { status: 'completed', exit_code: 0, stdout: 'ok', stderr: '', output_truncated: false };
        },
      },
    };
    workers.push(worker);
    return worker;
  };
  return workers;
}

function runtimeResources(setup) {
  const owner = new SessionExecutionAuthority({ projectAuthority: setup.service.getBackend().projectAuthority,
    permissionStore: { getSnapshot: () => ({ version: 2, legacy_policies: { run_command: 'auto' }, rules: [] }) },
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) },
    resolveProjectWorkspaceServices: () => ({}) });
  const binding = owner.captureSession('session', { requestId: 'stream' });
  const broker = new ResourceBroker({ limits: { native_processes: 1 } });
  const pathResolver = new PhysicalPathResolver();
  const gateway = new ToolResourceOperations({ broker, pathResolver, executionAuthority: owner,
    binding, sandboxCommands: true });
  const resourceClaim = createToolResourceClaim({ binding, operationId: 'call',
    toolName: 'run_command', input: { command: 'true' }, required: true });
  return { broker, pathResolver, gateway, resourceClaim };
}

// Row 214 S2: a scripted worker behind the real transport seam. The real service `_worker`, the real
// ExecutionBroker and the real receipts run; only the request to the container is faked. `hold` keeps a
// submitted job running until it is cancelled (`script.polling` settles once the broker waits on it); `fakeClock`
// lets a downed daemon pass the broker's cleanup deadline at once (the fake advances Date.now, no timer runs).
function scriptedWorker(t, { hold = false, fakeClock = false } = {}) {
  const { DockerWorkerTransport } = require('../../services/execution/docker-worker-transport');
  const script = { hold, down: false, worlds: [], now: Date.now(), polling: deferred() };
  if (fakeClock) t.mock.method(Date, 'now', () => script.now);
  let serial = 0;
  const nextIncarnation = () => `${String(++serial).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const finish = (world, status, extra) => {
    world.previous = { schema_version: 1, incarnation: world.job.incarnation, job_id: world.job.job_id, status,
      exit_code: null, stdout: '', stderr: '', output_truncated: false, ...extra };
    world.job = null;
    world.incarnation = nextIncarnation();
    world.wake.resolve();
    world.wake = deferred();
  };
  script.failDaemon = () => { script.down = true; for (const world of script.worlds) world.wake.resolve(); };
  t.mock.method(DockerWorkerTransport.prototype, 'request', async function request(operation, fields = {}) {
    let world = script.worlds.find(item => item.transport === this);
    if (!world) {
      world = { transport: this, incarnation: nextIncarnation(), job: null, previous: null,
        submits: [], cancels: 0, wake: deferred() };
      script.worlds.push(world);
    }
    const unreachable = () => {
      if (fakeClock) script.now += 3_600_000;
      throw sandboxError('docker_operation_failed');
    };
    if (script.down) unreachable();
    if (operation === 'submit') {
      world.submits.push(fields);
      world.job = { job_id: fields.job_id, incarnation: fields.incarnation };
      if (!script.hold) finish(world, 'completed', { exit_code: 0, stdout: 'ok' });
      return { ok: true };
    }
    if (operation === 'cancel') {
      world.cancels += 1;
      if (world.job && world.job.job_id === fields.job_id) finish(world, 'cancelled', { reason: 'cancelled' });
      return { ok: true };
    }
    // status: a running job answers only when it ends (or the daemon goes), so the broker never polls on a timer.
    if (world.job) { script.polling.resolve(); await world.wake.promise; if (script.down) unreachable(); }
    return { incarnation: world.incarnation, phase: world.job ? 'running' : 'ready', job_id: world.job?.job_id ?? null,
      previous_result: world.previous };
  });
  return script;
}

// The sidecar-facing bridge over a ready service: the real buildManagedSidecarChatSendOptions, command bridge and
// settlement, with the sidecar, the session store and the permission store faked.
function bridgeHarness(setup, { policy = 'auto', waitForToolApproval = async () => { throw new Error('unexpected approval'); } } = {}) {
  const { buildManagedSidecarChatSendOptions } = require('../../services/backend/electron-tool-bridge');
  const projectAuthority = setup.service.getBackend().projectAuthority;
  const permissionStore = { getSnapshot: () => ({ version: 1, legacy_policies: { run_command: policy }, rules: [] }) };
  const owner = new SessionExecutionAuthority({ projectAuthority, permissionStore,
    knowledgeService: { getSidecarConfig: () => ({ knowledge_roots: [] }) }, resolveProjectWorkspaceServices: () => ({}) });
  const process = {};
  const events = [];
  const listeners = new Set();
  const notifications = [];
  const rows = [];
  const service = { projectAuthority, commandSandbox: setup.service, sidecarManager: { process },
    _desktopPolicyProcess: process, activeStreams: new Map(), toolPermissionStore: permissionStore,
    configService: { getState: () => ({ commandSandbox: { enabled: true }, safetyMode: 'normal' }) },
    sessionExecutionAuthority: owner, pendingToolApprovals: new Map(), currentModel: 'test-model',
    sessionStore: { appendMessage: (_session, message) => { rows.push({ op: 'append', ...message }); },
      updateMessage: (_session, id, patch) => { rows.push({ op: 'update', id, ...patch }); } },
    emit: (_name, event) => { events.push(event); for (const listener of listeners) listener(event); } };
  const runtime = { handleNotification: notification => notifications.push(notification), persistToolBoundarySegment() {} };
  // One chat turn: its own stream, abort controller and execution authority.
  function turn(streamId) {
    const controller = new AbortController();
    service.activeStreams.set(streamId, controller);
    const executionAuthority = owner.captureSession('session', { requestId: streamId });
    const options = buildManagedSidecarChatSendOptions({ service, controller, streamId, requestId: streamId,
      resolvedSessionId: 'session', runtime, toolContext: {}, handleToolNotification() {}, waitForToolApproval,
      executionAuthority, turnEventCollector: null, normalizedPreferences: { plan_mode: false }, timeoutMs: 1_000 });
    const runCommand = callId => options.onElectronToolRequest({ tool_name: 'run_command', tool_call_id: callId,
      request_id: streamId, session_id: 'session', arguments: { command: 'echo ' + callId }, plan_mode: false, read_only: false });
    return { controller, runCommand, close: () => owner.close(executionAuthority) };
  }
  const eventOf = type => new Promise(resolve => {
    const hit = events.find(event => event.type === type);
    if (hit) return resolve(hit);
    const listener = event => { if (event.type === type) { listeners.delete(listener); resolve(event); } };
    listeners.add(listener);
  });
  return { service, notifications, rows, eventOf, turn };
}

module.exports = { deferred, fixture, fakeLauncher, stagedSnapshot, readyService, attachFakeWorker, runtimeResources,
  scriptedWorker, bridgeHarness };
