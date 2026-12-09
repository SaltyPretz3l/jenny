/* Main-owned run-task service. Runs each command in an isolated child process,
 * assigns taskId-stamped events, and enforces one active task per slot.
 *
 * Row 224 slice B7 (owner decision D8): two slots, `build` and `run`. One build and
 * one run may be active together; a second task in a slot that is in use is refused.
 * A caller that names no slot gets `run`, which is what every caller did before.
 */

const fs = require('node:fs');
const path = require('node:path');

const { startRunTask } = require('./backend/workspace-run-task-runner');
const { RUN_TASK_ERROR_CODES } = require('./backend/error-codes');
const { t } = require('./i18n-main');
const { createTerminalOutputQueue } = require('./workspace-terminal-output-queue');
const { createExecContextResolver, ENV_NAME_RE } = require('./workspace-exec-context');
const { JENNY_KEY_RE } = require('./backend/sanitize-spawn-env');

const MAX_CHUNK_BYTES = 64 * 1024; // per onData event, mirrors workspace-pty-service.js
const MAX_LABEL_CHARS = 200;
const SLOTS = Object.freeze(['build', 'run']);
// Row 224 B5: what a main-process caller may add to a target's environment.
const MAX_EXTRA_ENV = 64;
const MAX_EXTRA_ENV_VALUE = 8 * 1024;

// The names and values a caller may add: plain strings, bounded, never a JENNY_ name.
// Anything else is dropped without a word (values are never logged).
function cleanExtraEnv(extraEnv) {
  const out = {};
  if (!extraEnv || typeof extraEnv !== 'object' || Array.isArray(extraEnv)) return out;
  let count = 0;
  for (const [name, value] of Object.entries(extraEnv)) {
    if (count >= MAX_EXTRA_ENV) break;
    if (!ENV_NAME_RE.test(name) || JENNY_KEY_RE.test(name)) continue;
    if (typeof value !== 'string' || value.length > MAX_EXTRA_ENV_VALUE) continue;
    out[name] = value;
    count += 1;
  }
  return out;
}

// The root's environment with a target's own names over it. Windows reads a name without
// case, so an added `Path` replaces `PATH` there instead of sitting beside it.
function mergeExtraEnv(base, extra, platform) {
  const names = Object.keys(extra);
  if (!names.length) return base;
  const merged = { ...base };
  if (platform === 'win32') {
    const added = new Set(names.map((name) => name.toUpperCase()));
    for (const key of Object.keys(merged)) {
      if (added.has(key.toUpperCase())) delete merged[key];
    }
  }
  return Object.assign(merged, extra);
}

function isWithin(base, target) {
  const relative = path.relative(base, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

class WorkspaceRunTaskError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WorkspaceRunTaskError';
    this.code = code;
    this.error_code = code;
  }
}

class WorkspaceRunTaskService {
  constructor({
    configService,
    sendBridgeEvent,
    runnerImpl = startRunTask,
    spawnImpl,
    killTreeImpl,
    env = process.env,
    execContext = null,
    logger = null,
    scheduleOutputFlush,
    cancelOutputFlush,
  } = {}) {
    if (!configService) {
      throw new TypeError('WorkspaceRunTaskService requires configService');
    }
    this._configService = configService;
    this._sendBridgeEvent = typeof sendBridgeEvent === 'function' ? sendBridgeEvent : () => {};
    this._runner = typeof runnerImpl === 'function' ? runnerImpl : startRunTask;
    this._spawnImpl = spawnImpl;
    this._killTreeImpl = killTreeImpl;
    this._execContext = execContext && typeof execContext.resolve === 'function'
      ? execContext
      : createExecContextResolver({ baseEnv: env });
    this._logger = typeof logger === 'function' ? logger : null;
    this._scheduleOutputFlush = scheduleOutputFlush;
    this._cancelOutputFlush = cancelOutputFlush;
    // slot -> { id, slot, cwd, settled, outputQueue, controller, cleanupFailed?, killConfirmed? }
    this._slots = Object.fromEntries(SLOTS.map((slot) => [slot, null]));
    this._taskCounter = 0;
    this._disposed = false;
    this._disposePromise = null;
  }

  _log(level, event, details = {}) {
    if (this._logger) {
      try {
        this._logger(level, event, details);
      } catch (_error) {
        /* logging must never break a run */
      }
    }
  }

  _requireRoot() {
    const root = String(this._configService.getToolsWorkspaceRoot?.() || '').trim();
    if (!root) {
      throw new WorkspaceRunTaskError(
        RUN_TASK_ERROR_CODES.ROOT_MISSING,
        'No workspace root is configured; choose a workspace folder first.'
      );
    }
    return root;
  }

  _tasks() {
    return SLOTS.map((slot) => this._slots[slot]).filter(Boolean);
  }

  hasActiveTask() {
    return this._tasks().length > 0;
  }

  _release(task) {
    if (this._slots[task.slot] === task) this._slots[task.slot] = null;
  }

  _createOutputQueue(taskId) {
    return createTerminalOutputQueue({
      maxEventBytes: MAX_CHUNK_BYTES,
      schedule: this._scheduleOutputFlush,
      cancel: this._cancelOutputFlush,
      emit: (stream, chunk, droppedBytes) => {
        const payload = { taskId, stream, chunk };
        if (droppedBytes > 0) payload.droppedBytes = droppedBytes;
        try {
          this._sendBridgeEvent('workspaceRunTask.onData', payload);
        } catch (_error) {
          this._log('WARN', 'workspace_run_task.bridge_emit_failed', { event: 'data' });
        }
      },
      log: (droppedBytes) => this._log('WARN', 'workspace_run_task.output_dropped', { dropped_bytes: droppedBytes }),
    });
  }

  _settleTask(task, result) {
    if (!task || task.settled) {
      return;
    }
    task.settled = true;
    task.outputQueue.dispose({ flushPending: true });
    // An unconfirmed tree kill means a child may still be running under this
    // root: keep owning the slot (hasActiveTask stays true) until a retried
    // kill confirms it. A retry that already confirmed releases it as usual.
    if (result?.status === 'killed' && result.terminationConfirmed === false && !task.killConfirmed) {
      task.cleanupFailed = true;
      this._log('WARN', 'workspace_run_task.termination_unconfirmed', { task_id: task.id });
    } else {
      this._release(task);
    }
    const payload = {
      taskId: task.id,
      slot: task.slot,
      status: result?.status || 'exited',
      code: result && typeof result.exitCode === 'number' ? result.exitCode : null,
      signal: result?.signal ? String(result.signal) : '',
    };
    if (result?.errorCode) {
      payload.errorCode = result.errorCode;
    }
    try {
      this._sendBridgeEvent('workspaceRunTask.onExit', payload);
    } catch (_error) {
      this._log('WARN', 'workspace_run_task.bridge_emit_failed', { event: 'exit' });
    }
  }

  // The real folder a target asked to run in, when it is the root or below it and a
  // folder; null otherwise. Links are resolved first, so one cannot lead out.
  _containedFolder(root, cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
    try {
      const realRoot = fs.realpathSync(root);
      const realCwd = fs.realpathSync(cwd);
      if (!isWithin(realRoot, realCwd) || !fs.statSync(realCwd).isDirectory()) return null;
      return realCwd;
    } catch (_error) {
      return null;
    }
  }

  // Spawns ONE task as an isolated child process in its slot. Never reuses or
  // queues - a second call while that slot is in use is refused
  // (ALREADY_RUNNING), mirroring the renderer's own guard as defense in depth.
  // The IPC entry: only `{ command, label, slot }` are read, so a renderer can never
  // choose the folder or add to the environment.
  async start({ command, label, slot = 'run' } = {}) {
    return this._start({ command, label, slot });
  }

  // Row 224 B5: the main-process entry for a target. `cwd` (absolute) must be the
  // project root or below it once links are resolved; `extraEnv` is merged over the
  // environment resolved for the root. Never reachable from the renderer.
  async startResolved({ command, label, slot = 'run', cwd, extraEnv } = {}) {
    return this._start({ command, label, slot }, { cwd, extraEnv });
  }

  async _start({ command, label, slot }, resolved = null) {
    if (this._disposed) {
      throw new WorkspaceRunTaskError(RUN_TASK_ERROR_CODES.NO_TASK, 'The run-task service has been disposed.');
    }
    const cmd = String(command || '').trim();
    // A slot name outside the list is a caller bug, never the owner's input: same refusal.
    if (!cmd || !SLOTS.includes(slot)) {
      return { ok: false, code: RUN_TASK_ERROR_CODES.SPAWN_FAILED, message: t('main.workspaceTask.noCommand', 'No command to run.') };
    }
    if (this._slots[slot]?.cleanupFailed) {
      const retried = await this.kill({ taskId: this._slots[slot].id });
      if (retried.terminationConfirmed !== true) {
        return {
          ok: false,
          code: RUN_TASK_ERROR_CODES.ALREADY_RUNNING,
          message: t(
            'main.workspaceTask.previousStopUnconfirmed',
            'The previous task could not be confirmed stopped, so a new one was not started. Try again once it has ended.'
          ),
        };
      }
    }
    if (this._slots[slot]) {
      return {
        ok: false,
        code: RUN_TASK_ERROR_CODES.ALREADY_RUNNING,
        message: slot === 'build'
          ? t('main.workspaceTask.buildAlreadyRunning', 'A build is already running. Stop it, or wait for it to finish.')
          : t('main.workspaceTask.alreadyRunning', 'A task is already running.'),
      };
    }
    let root;
    try {
      root = this._requireRoot();
    } catch (error) {
      return { ok: false, code: error.code || RUN_TASK_ERROR_CODES.ROOT_MISSING, message: error.message };
    }
    let cwd = root;
    if (resolved && resolved.cwd !== undefined) {
      cwd = this._containedFolder(root, resolved.cwd);
      if (!cwd) {
        return {
          ok: false,
          code: RUN_TASK_ERROR_CODES.ROOT_MISSING,
          message: t('main.workspaceTask.cwdOutsideRoot', 'The target’s folder is not inside the project.'),
        };
      }
    }
    // The environment is always the root's; only the folder the process starts in moves.
    const context = this._execContext.resolve({ root, purpose: 'run-task' });
    const extra = resolved ? cleanExtraEnv(resolved.extraEnv) : {};
    // In an open dev container the CLI starts on this PC in the project, with the scrubbed base;
    // the target's folder and variables go inside with the command.
    const inContainer = context.location === 'devcontainer';
    const env = inContainer ? context.env : mergeExtraEnv(context.env, extra, process.platform);
    this._taskCounter += 1;
    const id = `${slot}-${this._taskCounter}`;
    const outputQueue = this._createOutputQueue(id);
    const task = { id, slot, cwd, settled: false, outputQueue, controller: null };
    this._slots[slot] = task;
    const controller = this._runner({
      command: cmd,
      cwd: inContainer ? context.cwd : cwd,
      env,
      envResolved: true,
      wrapSpawn: inContainer ? (file, args) => context.wrapSpawn(file, args, { cwd, remoteEnv: extra }) : null,
      spawnImpl: this._spawnImpl,
      killProcessTree: this._killTreeImpl,
      onData: (stream, chunk) => outputQueue.push(stream, chunk),
    });
    task.controller = controller;
    void controller.done.then((result) => this._settleTask(task, result));
    this._log('INFO', 'workspace_run_task.started', { label: String(label || '').slice(0, MAX_LABEL_CHARS) });
    return { ok: true, taskId: id, slot, cwd };
  }

  // Process-tree kill by taskId. Never throws across the IPC seam; an
  // unknown/stale/already-settled taskId is a structured no-op, not a reject
  // - this is exactly what makes a late-resolving start() after a renderer
  // timeout safe to clean up (kill an id that may already be gone).
  // With no taskId every active task is ended (shutdown, a root switch).
  async kill({ taskId } = {}) {
    const wanted = String(taskId || '');
    const tasks = this._tasks().filter((task) => !wanted || task.id === wanted);
    if (tasks.length === 0) {
      return { killed: false };
    }
    const confirmed = (await Promise.all(tasks.map((task) => this._killTask(task)))).every(Boolean);
    return { killed: confirmed, terminationConfirmed: confirmed };
  }

  async _killTask(task) {
    const outcome = await task.controller.kill();
    const confirmed = outcome?.terminated === true;
    if (confirmed) task.killConfirmed = true;
    // A retained cleanup-failed task has already settled, so nothing else will
    // release it: a confirmed retry does. (A task still settling releases itself
    // from _settleTask, which sees the confirmed result.)
    if (confirmed && task.cleanupFailed) this._release(task);
    return confirmed;
  }

  // Window close / app shutdown / workspace-root switch: never orphan a
  // running task's process tree.
  dispose() {
    this._disposed = true;
    if (!this._disposePromise) {
      this._disposePromise = (async () => {
        if (!this.hasActiveTask()) {
          return { disposed: true, terminationConfirmed: true };
        }
        const result = await this.kill();
        return {
          disposed: result.killed === true,
          terminationConfirmed: result.terminationConfirmed === true,
        };
      })();
      void this._disposePromise.then((result) => {
        if (!result.disposed) this._disposePromise = null;
      });
    }
    return this._disposePromise;
  }
}

module.exports = {
  WorkspaceRunTaskService,
  mergeExtraEnv,
};
