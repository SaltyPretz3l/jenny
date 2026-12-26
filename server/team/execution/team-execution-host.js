'use strict';

// Row 145 E1 (TEAM_SHARED_EXECUTION_2026-12-07.md 3.1, TEAM_DOCKER_CONTROL_SPEC_2026-12-12.md C1): the team host's
// Docker coordinator. It decides whether commands may run in a team project inside the offline command worker, and
// owns the switchboard around that decision: the owner's two switches (execution-store.js), the host's Docker state,
// restart reconciliation, the per-project mirror and dependency volumes, and the job slots. It runs no command: the
// later run slice calls `admit()` before it creates any container, and `oneOffApproval()` before it lets one run.
//
// Security boundary, fail closed:
// - Both switches start off; a broken or newer document reads as off. A host inside a container never gets a Docker
//   socket: its state is `unavailable` (`team_host_in_container`) and it never builds a launcher.
// - The only process this module ever causes is a `docker` CLI call through services/execution/docker-launcher.js,
//   which is the only code allowed to spawn. A launcher that cannot be built, a daemon that does not answer, any thrown
//   error, is a state with a closed reason word, never a host subprocess fallback.
// - A crash or restart never replays a job: every pending receipt is appended as reconciled/interrupted after every
//   owned container is confirmed stopped and removed; a removal that is not confirmed is `recovery-required`.
// - Every doubt in `admit` refuses: unreadable project settings, an unknown surface, mode or review mode.
// Logs carry ids, counts and reason words only: never a path, a command, a project or a person's name.
//
// The model for state, reconcile and prepare is services/execution/desktop-sandbox-service.js. This slice starts no
// probe container in `prepare` (the run slice adds the first real worker start).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const { hostFailure } = require('../../api-contract');
const { EXECUTION_MODES, LIMITS } = require('../collab-contract');
const { EXECUTION_STATUS_EVENT: STATUS_EVENT } = require('../event-scope');
const { isProjectId } = require('../member-schema');
const { safeLogger } = require('../safe-logger');
const { DockerLauncher } = require('../../../services/execution/docker-launcher');
const { ExecutionReceipts } = require('../../../services/execution/execution-receipts');
const { DEPS_STATES, createExecutionStore } = require('./execution-store');

const CONTROL = /\p{Cc}/u;
const REASON = /^[a-z_]{1,100}$/u;
const SURFACES = Object.freeze(['jenny', 'runner']);
const RUN_MODES = Object.freeze(['copy', 'synced']);
const SET_KEYS = Object.freeze(['enabled', 'allow_dep_prepare', 'retry']);
const PROJECTS_VIEW_MAX = 64;
// What the team approval flow records for a person's one-off Allow (server/command-router-decisions.js `approval_decided`).
const PERSON_ALLOW = 'approved';
const RUN_TOOL = 'run_command';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const idOf = (label, projectId) => createHash('sha256').update(`${label}\n${projectId}`).digest('hex').slice(0, 16);
/** The launcher's 16-hex mirror volume id of a team project (the volume is `jenny-mirror-<owner>-<id>`). */
const mirrorIdOf = (projectId) => idOf('team-mirror', projectId);
/** The launcher's 16-hex dependency volume id of a team project (the volume is `jenny-deps-<owner>-<id>`). */
const depsIdOf = (projectId) => idOf('team-deps', projectId);

function defaultIsContainer(platform = process.platform) {
  if (platform === 'win32') return false;
  return ['/.dockerenv', '/run/.containerenv'].some((marker) => fs.existsSync(marker));
}

// Where the worker image context is read from: the packaged command-worker folder when it is there, else the checkout.
function defaultSourceRoot() {
  const packaged = typeof process.resourcesPath === 'string' ? path.join(process.resourcesPath, 'command-worker') : null;
  return packaged && fs.existsSync(packaged) ? packaged : path.resolve(__dirname, '../../..');
}

const reasonError = (reason) => Object.assign(new Error(reason), { reason });
const reasonOf = (error, fallback = 'docker_unavailable') => (typeof error?.reason === 'string' && REASON.test(error.reason) ? error.reason : fallback);

function createTeamExecutionHost({
  profileDir, projectsRoot = null, seed, isContainer = defaultIsContainer, launcherFactory = (options) => new DockerLauncher(options),
  buildContext = null, sourceRoot = null, store = null, projects = () => [], settingsOf = () => ({ ok: false }),
  depsOf = () => null, depPrepare = () => null, publish = null, audit = null, audience = () => new Set(), logger = null,
  clock = Date.now, platform = process.platform,
} = {}) {
  if (typeof profileDir !== 'string' || !profileDir) throw new TypeError('createTeamExecutionHost requires profileDir.');
  const log = safeLogger(logger);
  const settings = store || createExecutionStore({ profileDir, seed, logger, clock });
  const directory = path.join(profileDir, 'team-execution');
  const unavailable = () => hostFailure('unavailable', 'team_execution_unavailable');
  const off = () => hostFailure('unavailable', 'team_execution_off');
  const invalid = () => hostFailure('invalid', 'team_execution_invalid');
  const busy = () => hostFailure('conflict', 'team_execution_busy');

  let started = false;
  let disposed = false;
  let transition = null;
  let removals = Promise.resolve();
  let receipts = null;
  let launcher = null;
  let reached = false; // Docker answered at least once in this run (volumes can be removed)
  let imageId = null; // the worker image of the last prepare
  const slots = new Map(); // projectId -> the admission holding it

  const attempt = (read, fallback) => { try { return read(); } catch { return fallback; } };
  const inContainer = () => attempt(() => isContainer(platform) === true, true); // a check that throws reads as a container
  const switches = () => attempt(() => settings.read(), { enabled: false, allow_dep_prepare: false, leftover: [] });
  // The dependency prepare (dep-prepare.js), read lazily; a port that throws while asked if it is busy is busy.
  const deps = () => attempt(() => depPrepare(), null);
  const depsBusy = () => attempt(() => deps()?.busy?.() === true, true);

  let state = 'disabled';
  let reason = '';
  if (inContainer()) [state, reason] = ['unavailable', 'team_host_in_container'];
  else if (switches().enabled) state = 'preparing';

  function baseView() {
    const { enabled, allow_dep_prepare: allow } = switches();
    return { enabled: enabled === true, allow_dep_prepare: enabled === true && allow === true, state, reason };
  }

  function setState(next, why = '') {
    state = next;
    reason = REASON.test(why) ? why : '';
    if (typeof publish !== 'function') return;
    try {
      publish(STATUS_EVENT, baseView(), { audience: new Set(audience()), ephemeral: true });
    } catch {
      log('WARN', 'team_execution.publish_failed', {});
    }
  }

  // A live project's own settings, or { ok: false } on any doubt (an unknown id, a store that throws, an unknown mode).
  function settingsFor(projectId) {
    if (!isProjectId(projectId)) return { ok: false };
    const read = attempt(() => settingsOf(projectId), null);
    return read?.ok === true && EXECUTION_MODES.includes(read.execution_mode) ? read : { ok: false };
  }

  // The live team projects, or null when they cannot be listed (then no volume is removed: removal waits).
  function liveProjects() {
    const list = attempt(() => projects(), null);
    if (!Array.isArray(list)) return null;
    return list.filter((row) => isProjectId(row?.project_id)).slice(0, PROJECTS_VIEW_MAX);
  }

  function depsState(projectId) {
    const raw = attempt(() => depsOf(projectId), null);
    return DEPS_STATES.includes(raw?.state) ? raw.state : 'none';
  }

  // True while this project's dependency prepare is reserved or running; a report that cannot be read is true.
  function prepareRunning(projectId) {
    return attempt(() => {
      const port = deps();
      if (typeof port?.busyFor === 'function') return port.busyFor(projectId) === true;
      return depsOf(projectId)?.state === 'running';
    }, true);
  }

  function view({ owner = false } = {}) {
    const answer = baseView();
    if (owner === true) {
      answer.projects = (liveProjects() || []).map((row) => ({ project_id: row.project_id,
        name: typeof row.name === 'string' && row.name && row.name.length <= 200 && !CONTROL.test(row.name) ? row.name : row.project_id, mode: settingsFor(row.project_id).execution_mode ?? 'off',
        deps: depsState(row.project_id) }));
    }
    return answer;
  }

  // ---- Docker: resources, reconcile, prepare (desktop-sandbox-service.js `_resources`, `_reconcile`, `_prepare`) ----

  async function resources() {
    if (inContainer()) throw reasonError('team_host_in_container');
    if (!receipts) receipts = new ExecutionReceipts(directory);
    if (!launcher) launcher = launcherFactory({ ownerId: receipts.ownerId, platform });
    await launcher.detect();
    reached = true;
  }

  const pendingCommands = () => attempt(() => launcher?.hasPendingCommands?.() === true, true);

  async function removeVolume(kind, id) {
    try {
      await (kind === 'mirror' ? launcher.removeMirrorVolume(id) : launcher.removeDepsVolume(id));
      return true;
    } catch (error) {
      log('WARN', 'team_execution.volume_remove_failed', { kind, reason: reasonOf(error) });
      return false;
    }
  }

  // Both volumes of one project; true when both are gone (each is tried even when the other fails).
  async function removeProjectVolumes(projectId) {
    const mirror = await removeVolume('mirror', mirrorIdOf(projectId));
    const depsGone = await removeVolume('deps', depsIdOf(projectId));
    return mirror && depsGone;
  }

  // Mirror volumes of projects that are deleted, `off` or `copy`; dependency volumes of deleted projects; both volumes
  // of every leftover id. A project list that cannot be read removes nothing; an unreadable project keeps its mirror.
  async function removeStaleVolumes() {
    const live = liveProjects();
    if (live) {
      const liveMirrors = new Map(live.map((row) => [mirrorIdOf(row.project_id), row.project_id]));
      const liveDeps = new Set(live.map((row) => depsIdOf(row.project_id)));
      for (const mirrorId of await launcher.listMirrorVolumes()) {
        const projectId = liveMirrors.get(mirrorId);
        const read = projectId ? settingsFor(projectId) : null;
        if (!projectId || (read.ok && read.execution_mode !== 'synced')) await removeVolume('mirror', mirrorId);
      }
      for (const depsId of await launcher.listDepsVolumes()) if (!liveDeps.has(depsId)) await removeVolume('deps', depsId);
    }
    const leftover = switches().leftover;
    const cleared = [];
    for (const projectId of leftover) if (await removeProjectVolumes(projectId)) cleared.push(projectId);
    if (cleared.length) settings.removeLeftover(cleared);
  }

  async function reconcile() {
    if (pendingCommands()) throw reasonError('sandbox_cleanup_unconfirmed');
    await resources();
    for (const id of await launcher.listOwned()) {
      try { await launcher.stopAndRemove(id); } catch { throw reasonError('sandbox_cleanup_unconfirmed'); }
    }
    if (receipts.invalid) receipts.recoverCorrupt({ cleanupConfirmed: true });
    // No replay and no invented result after a crash.
    for (const item of receipts.pending()) receipts.append('reconciled', item.binding, { status: 'interrupted', cleanup_confirmed: true });
    await removeStaleVolumes();
    receipts.compact();
    if (pendingCommands()) throw reasonError('sandbox_cleanup_unconfirmed');
  }

  async function prepare() {
    await resources();
    if (receipts.invalid || receipts.pending().length) throw reasonError('receipt_recovery_required');
    const build = buildContext || require('../../../scripts/packaging/build-command-worker-context').buildWorkerContext;
    const context = await build({ sourceRoot: sourceRoot || defaultSourceRoot(), outputDirectory: path.join(directory, 'image-context') });
    imageId = await launcher.build(context.directory, context.digest);
    await launcher.ensureVolume();
  }

  // Detect, reconcile and, with the switch on, prepare. Every failure ends in a state (never a throw).
  async function refresh() {
    if (inContainer()) { setState('unavailable', 'team_host_in_container'); return; }
    await reconcile();
    await reconcileDeps();
    const { enabled } = switches();
    if (!enabled) setState('disabled');
    else if (!projectsRoot) setState('unavailable', 'team_execution_no_projects_root');
    else { await prepare(); setState('ready'); }
  }

  function runTransition(body) {
    const run = Promise.resolve().then(body).catch((error) => {
      const why = reasonOf(error);
      const uncertain = why === 'sandbox_cleanup_unconfirmed' || receipts?.invalid === true || (receipts?.pending().length ?? 0) > 0;
      if (uncertain) setState('recovery-required', why);
      else if (inContainer()) setState('unavailable', 'team_host_in_container');
      else if (switches().enabled) setState('unavailable', why);
      else setState('disabled');
      log('WARN', 'team_execution.transition_failed', { reason: why });
    }).finally(() => { if (transition === run) transition = null; });
    transition = run;
    return run;
  }

  // A dependency prepare left running by a crash reads as interrupted, never re-run (dep-prepare.js). Its failure is
  // logged: it holds no container (the sweep above removed any), only its own state and staging files.
  async function reconcileDeps() {
    const port = deps();
    if (!port || typeof port.reconcile !== 'function') return;
    const answer = await Promise.resolve().then(() => port.reconcile()).catch(() => null);
    if (answer?.ok !== true) log('WARN', 'team_execution.deps_reconcile_failed', { reason: answer?.error?.reason ?? 'error_uncoded' });
  }

  async function recoveryPending() {
    if (switches().leftover.length) return true;
    const journal = await fsp.stat(path.join(directory, 'execution.jsonl')).then(() => true, (error) => error?.code !== 'ENOENT');
    if (!journal) return false;
    return attempt(() => { const found = new ExecutionReceipts(directory); return found.invalid || found.pending().length > 0; }, true);
  }

  async function start() {
    if (started || disposed) return baseView();
    started = true;
    try {
      if (inContainer()) { setState('unavailable', 'team_host_in_container'); return baseView(); }
      // A switch that is off on a profile with nothing to recover needs no Docker at all.
      // Its dependency prepare's interrupted states are files only (no Docker), so they are settled here too.
      if (!switches().enabled && !(await recoveryPending())) {
        await reconcileDeps();
        // The owner may have turned the switch on while this waited: its transition owns the state then.
        if (!transition && !switches().enabled) { state = 'disabled'; reason = ''; }
        return baseView();
      }
      // The owner may have turned the switch on while the check above waited: its refresh is the one that runs.
      if (transition) {
        await transition;
        return baseView();
      }
      if (switches().enabled) setState('preparing');
      await runTransition(refresh);
    } catch (error) {
      log('WARN', 'team_execution.start_failed', { reason: reasonOf(error) });
    }
    return baseView();
  }

  // "Check again" / "Clean up and check again": only from `unavailable` or `recovery-required`; otherwise the view.
  function retry(actor) {
    const answer = () => ({ ok: true, execution: view({ owner: actor?.owner === true }) });
    if (disposed) return unavailable();
    if (transition || depsBusy()) return busy();
    if ((state !== 'unavailable' && state !== 'recovery-required') || inContainer()) return answer();
    if (switches().enabled) setState('preparing');
    runTransition(refresh);
    return answer();
  }

  // The owner's switches: validate, busy check, team audit FIRST, write, apply, publish, answer. No await comes before
  // the transition is installed, so a second call always sees this one.
  async function set(params, actor) {
    if (!isPlainObject(params)) return invalid();
    const keys = Object.keys(params);
    if (!keys.length || keys.some((key) => !SET_KEYS.includes(key))) return invalid();
    if (['enabled', 'allow_dep_prepare'].some((key) => params[key] !== undefined && typeof params[key] !== 'boolean')) return invalid();
    if (params.retry !== undefined) return params.retry === true && keys.length === 1 ? retry(actor) : invalid();
    if (disposed) return unavailable();
    const memberId = actor?.member_id;
    if (typeof memberId !== 'string' || !memberId) return hostFailure('forbidden', 'role_forbidden');
    const before = switches();
    const enabled = params.enabled ?? before.enabled;
    const allow = params.allow_dep_prepare ?? (enabled ? before.allow_dep_prepare : false);
    if (allow && !enabled) return invalid();
    const turningOn = enabled && !before.enabled;
    if (turningOn && inContainer()) return unavailable();
    if (turningOn && !projectsRoot) return hostFailure('unavailable', 'team_execution_no_projects_root');
    if (transition || slots.size > 0 || depsBusy()) return busy();
    const answer = () => ({ ok: true, execution: view({ owner: actor?.owner === true }) });
    if (enabled === before.enabled && allow === before.allow_dep_prepare) return answer();
    let audited;
    try {
      audited = audit?.({ kind: 'execution_changed', actor_member_id: memberId,
        detail: `enabled=${enabled ? 1 : 0} dep_prepare=${allow ? 1 : 0}` });
    } catch {
      audited = null;
    }
    if (audited?.ok !== true) return hostFailure('unavailable', 'team_audit_unavailable');
    const written = settings.write({ enabled, allow_dep_prepare: allow, updated_by: memberId });
    if (written?.ok !== true) return written?.ok === false ? written : hostFailure('persistence', 'team_execution_write_failed', '', true);
    log('INFO', 'team_execution.changed', { enabled: enabled ? 1 : 0, dep_prepare: allow ? 1 : 0 });
    if (turningOn) {
      setState('preparing');
      runTransition(refresh);
    } else if (!enabled && before.enabled) {
      if (launcher) await runTransition(async () => { await reconcile(); setState('disabled'); });
      else setState('disabled');
    } else {
      setState(state, reason);
    }
    return answer();
  }

  // The one gate before any container is created. Every rule fails closed, in order.
  function admit({ projectId, surface, mode } = {}) {
    if (switches().enabled !== true) return off();
    if (state !== 'ready' || transition || disposed || inContainer()) return unavailable();
    const project = settingsFor(projectId);
    if (!project.ok || !RUN_MODES.includes(project.execution_mode)) return off();
    if (!SURFACES.includes(surface)) return unavailable();
    let admitted = project.execution_mode;
    if (surface === 'runner') {
      if (mode === undefined || mode === 'copy') admitted = 'copy';
      else if (mode !== 'synced') return invalid();
      else if (project.execution_mode !== 'synced' || project.review_mode !== 'any_writer') {
        return hostFailure('conflict', 'team_runner_copy_only');
      }
    }
    if (slots.has(projectId) || slots.size >= LIMITS.HOST_CONCURRENT_PROJECT_JOBS_MAX) return busy();
    // A prepare empties and refills this project's /deps volume: no command starts under it.
    if (prepareRunning(projectId)) return busy();
    const token = Object.freeze({ projectId });
    slots.set(projectId, token);
    let released = false;
    const release = () => {
      if (released) return false;
      released = true;
      if (slots.get(projectId) === token) slots.delete(projectId);
      return true;
    };
    return Object.freeze({ ok: true, mode: admitted, release });
  }

  // True only for a person's one-off Allow of this exact run_command call: never a rule's answer, an "always" decision,
  // another tool or, under Second Eyes, the prompter allowing their own turn.
  function oneOffApproval(record) {
    if (!isPlainObject(record) || record.tool_name !== RUN_TOOL || record.decision !== PERSON_ALLOW) return false;
    const approver = record.approver_member_id;
    if (typeof approver !== 'string' || !approver) return false;
    if ((record.rule_seq !== undefined && record.rule_seq !== null) || (record.always !== undefined && record.always !== null)) return false;
    if (record.source !== undefined && record.source !== 'person') return false;
    if (record.review_mode === undefined || record.review_mode === 'any_writer') return true;
    if (record.review_mode !== 'second_eyes') return false;
    const prompter = record.prompter_member_id;
    return typeof prompter === 'string' && prompter.length > 0 && prompter !== approver;
  }

  // A deleted project's volumes: recorded first (durable), then removed when Docker has been reached; the record goes
  // once both are gone, else the next reconcile removes them. Never throws.
  function removeProject(projectId) {
    try {
      if (!isProjectId(projectId)) return false;
      attempt(() => deps()?.removeProject?.(projectId), false);
      // A host whose owner never turned commands on has no volume to remove, and must not start calling Docker for one.
      const now = switches();
      if (!now.enabled && now.updated_at === null && !reached) return true;
      if (settings.addLeftover(projectId)?.ok !== true) return false;
      if (reached && launcher && !disposed) {
        removals = removals.then(() => (transition || Promise.resolve())).then(async () => {
          if (await removeProjectVolumes(projectId)) settings.removeLeftover([projectId]);
        }).catch(() => { log('WARN', 'team_execution.project_volumes_kept', { project_id: projectId }); });
      }
      return true;
    } catch {
      return false;
    }
  }

  // A project's mode changed (project-settings.js). A mirror of a project now `off` or `copy` goes at the next reconcile.
  function noteProjectMode(projectId, mode) {
    if (isProjectId(projectId) && EXECUTION_MODES.includes(mode)) log('INFO', 'team_execution.project_mode', { project_id: projectId, mode });
  }

  async function whenSettled() {
    while (transition) await transition;
    await removals;
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    await whenSettled();
    // The dependency prepare stops its build container first, so the reconcile below finds nothing of it running.
    await Promise.resolve().then(() => deps()?.dispose?.()).catch(() => { log('WARN', 'team_execution.deps_dispose_failed', {}); });
    if (!launcher || !reached) return;
    try { await reconcile(); } catch (error) { log('WARN', 'team_execution.dispose_reconcile_failed', { reason: reasonOf(error) }); }
  }

  // The receipt of one dependency build, durable before its container and closed only once that is confirmed gone: a
  // build not confirmed gone stops admission, and the reconcile (now, or after a restart) removes it (JB-499).
  function trackBuild() {
    const binding = { request_id: `dep-${randomUUID()}` };
    receipts.append('admitted', binding);
    return (confirmed) => {
      if (!confirmed) setState('recovery-required', 'sandbox_cleanup_unconfirmed');
      else receipts.append('terminal', binding, { cleanup_confirmed: true });
    };
  }

  // The checks a dependency prepare passes before it starts, in order: the host switch, the prepare switch, a ready
  // host, a project with commands on (unreadable settings refuse).
  function prepareGate(projectId) {
    const current = switches();
    if (current.enabled !== true) return off();
    if (current.allow_dep_prepare !== true) return hostFailure('unavailable', 'team_dep_prepare_off');
    if (state !== 'ready' || transition || disposed || inContainer()) return unavailable();
    const project = settingsFor(projectId);
    if (!project.ok || !RUN_MODES.includes(project.execution_mode)) return off();
    // The prepare rebuilds the /deps volume a running command of this project has mounted.
    return slots.has(projectId) ? busy() : { ok: true, track: trackBuild };
  }

  // The live launcher and worker image for the dependency prepare: null unless the host is ready.
  const liveLauncher = () => (state === 'ready' && !transition && !disposed ? launcher : null);
  const liveImage = () => (liveLauncher() ? imageId : null);

  return Object.freeze({
    start, view, set, retry, admit, oneOffApproval, removeProject, noteProjectMode, dispose, whenSettled, prepareGate,
    launcher: liveLauncher, imageId: liveImage, enabled: () => switches().enabled === true,
  });
}

module.exports = { STATUS_EVENT, createTeamExecutionHost, depsIdOf, mirrorIdOf };
