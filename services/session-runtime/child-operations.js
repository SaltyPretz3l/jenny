'use strict';

const { createHash } = require('node:crypto');
const { stableJson, validId } = require('./contracts');
const { exact, fail, spawnIdentity } = require('./lineage-contracts');
const { assertRuntimeWork, childAccess, resolveChildLineage } = require('./runtime-work-authority');
const { assertHelperOptions, publishRuntimeChild } = require('../backend/runtime-child-publication');
const { isHelperRooted, isOwnerRooted, turnRoot, turnRootsEnabled } = require('./helper-root');
const { createHelperBatch, noteHelperWorkChange, settleLateReport, validEffort, validModel } = require('./helper-batch');
const { TERMINAL } = require('./terminal-retention-contract');
const { helpersOf } = require('../backend/helper-session-list');
const { owesHelperReport, reserveHelperReport } = require('../backend/runtime-helper-report');
const { isCancelledPausedWork } = require('../backend/runtime-paused-turn-backfill');
const { SPECIALIST_PICK_RE } = require('../specialists/specialist-definition');
const { planModelResume, refuse } = require('./helper-continuation');
const { forkEnabled } = require('./context-fork');

const HELPER_SESSION_RE = /^sess_child_[0-9a-f]{64}$/u;

// Spawn options a later wave adds; refused by name until then.
const CLOSED_OPTIONS = ['tool_subset'];

// Wave 4: a writing helper's receipt says where it writes, so the parent can tell its model.
function writeOf(service, work) {
  const write = childAccess(work.input?.request) === 'read' ? null : service?.sessionStore?.getSessionSummary?.(work.session_id)?.helper_meta?.write;
  return write ? { write: { kind: write.kind, branch: write.branch || '', parent_dirty: write.parent_dirty === true } } : {};
}
// Wave 3: a resumed helper keeps its source's model and effort; the receipt names whichever differs from the parent's
// so the sidecar labels the helper with the route it really runs on.
function receipt(root, work, { model, effort }, service) {
  return Object.freeze({ root_run_id: root.root_run_id, child_work_id: work.work_id, session_id: work.session_id, turn_id: work.turn_id,
    ...writeOf(service, work), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
}
function hasControlCharacter(text) {
  return [...text].some(character => {
    const code = character.codePointAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}
function plain(value) {
  return Boolean(value) && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
// Spawn arguments version 2: `{ task, options }` with options
// `{ schema_version: 2, batch, title?, background?, model?, effort?, continue_from? }` (`continue_from`, Wave 3: a
// helper session of this chat to resume exactly; never with `model` or `effort`, which it takes from the source).
// `specialist_ref` (Wave 5) names an approved specialist; which definition that is and what it may use is the app's
// decision (specialist-service.js). It never comes with `continue_from`, which keeps the source's own.
// `fork: true` (Wave 6) starts it with a copy of the chat (context-fork.js); never with `continue_from`.
// `write: true` (Wave 4) asks for a writing helper; where it writes is the app's decision (helper-worktree-service.js).
function spawnOptions(args, enabled) {
  if (!exact(args, ['task']) && !exact(args, ['options', 'task'])) fail('runtime_child_arguments_invalid');
  if (args.options === undefined) return null;
  const options = args.options;
  if (!enabled || !plain(options)) fail('runtime_child_arguments_invalid');
  if (CLOSED_OPTIONS.some(key => Object.hasOwn(options, key))) fail('runtime_child_option_unavailable');
  const { batch, title } = options;
  const optional = ['background', 'continue_from', 'effort', 'fork', 'in_turn', 'model', 'specialist_ref', 'title', 'write'].filter(key => Object.hasOwn(options, key));
  if (!exact(options, ['batch', 'schema_version', ...optional])
    || ['background', 'in_turn'].some(key => options[key] !== undefined && options[key] !== true)
    || ['fork', 'write'].some(key => options[key] !== undefined && (options[key] !== true || options.continue_from !== undefined))
    || (options.specialist_ref !== undefined && (typeof options.specialist_ref !== 'string'
      || !SPECIALIST_PICK_RE.test(options.specialist_ref) || options.continue_from !== undefined))
    || options.schema_version !== 2 || !exact(batch, ['call_id', 'count', 'ordinal']) || typeof batch.call_id !== 'string' || !/^[\x21-\x7e]{1,256}$/u.test(batch.call_id)
    || !Number.isSafeInteger(batch.ordinal) || !Number.isSafeInteger(batch.count)
    || batch.ordinal < 1 || batch.ordinal > batch.count || batch.count > 3
    || (options.model !== undefined && !validModel(options.model)) || (options.effort !== undefined && !validEffort(options.effort))
    || (title !== undefined && (typeof title !== 'string' || !title.length || [...title].length > 80
      || hasControlCharacter(title)))
    || (options.continue_from !== undefined && (typeof options.continue_from !== 'string' || !HELPER_SESSION_RE.test(options.continue_from)
      || options.model !== undefined || options.effort !== undefined))) fail('runtime_child_arguments_invalid');
  return options;
}

// Application-owned publication; model arguments cannot choose authority or IDs.
class RuntimeChildOperations {
  constructor(runtime, service) {
    this.runtime = runtime;
    this.service = service;
    this.publications = new Map();
    this.waits = new Map(); // parent work id -> its one pending helper_batch wait
    this.detached = new Set(); // work ids already read as detached (a stable fact; re-read from mail when dropped)
    this.continuations = new Set(); // helper chains (first work id) with a continuation being published (Wave 3)
  }
  noteWorkChange(work) {
    noteHelperWorkChange(this.runtime, this.waits, work);
    // A linked chat's paused turn that is denied, expires or is stopped never settles, so nothing else reports it.
    if (work?.input?.kind !== 'child_chat' && isCancelledPausedWork(work)) settleLateReport(this.runtime, this.service, work);
    // Row 257 1D: a finished helper turn settles the owner messages it never read.
    if (work?.input?.kind === 'child_chat' && TERMINAL.has(work.status)) {
      this.service?.subagentControl?.noteHelperEnded?.(work.session_id);
      if (isHelperRooted(work)) settleLateReport(this.runtime, this.service, work);
      if (childAccess(work.input.request) === 'worktree') setImmediate(() => { void this.service.helperWorktrees?.settle(work.session_id); });
    }
  }
  // Row 257 1C: a turn-rooted helper whose turn reports to its parent chat by mail, not through the
  // parent's wait. The parent's end, stop, deadline and attached slot no longer apply to it.
  isDetached(work) {
    if (work?.input?.kind !== 'child_chat' || !isHelperRooted(work)) return false;
    if (this.detached.has(work.work_id)) return true;
    if (!owesHelperReport(this.service.sessionStore, work.session_id, work.turn_id)) return false;
    if (this.detached.size >= 512) this.detached.clear();
    this.detached.add(work.work_id);
    return true;
  }
  // Moves a running foreground helper to the background. One mail write is the commit; the helper's
  // producer, attempt and leases are untouched, and the parent's pending wait answers `detached`.
  detach(childWorkId) {
    const rejected = reason => Object.freeze({ status: 'rejected', reason });
    const read = id => { try { return validId(id) ? this.runtime.store.get(id) : null; } catch (_error) { return null; } };
    const child = read(childWorkId);
    if (!child || child.input?.kind !== 'child_chat' || !isHelperRooted(child) || !turnRootsEnabled(this.service)) return rejected('not_found');
    if (this.service?.featureFlags?.subagent_background !== true) return rejected('disabled');
    if (this.isDetached(child)) return Object.freeze({ status: 'detached', changed: false });
    if (TERMINAL.has(child.status) || child.control_request?.kind === 'cancel'
      || this.runtime.scheduler.cancellationFences.has(child.work_id)) return rejected('already_settled');
    const parentId = child.input.child_run.parent_work_id;
    const parent = read(parentId);
    if (!parent) return rejected('not_found');
    const slot = reserveHelperReport(this.service, { sessionId: child.session_id, turnId: child.turn_id,
      parentSessionId: parent.session_id });
    if (!slot.ok) return rejected('unavailable');
    this.detached.add(child.work_id);
    this.waits.get(parentId)?.wake();
    this.runtime.scheduler.notifyLaneAvailability();
    return Object.freeze({ status: 'detached', changed: true });
  }
  bind({ work, context, assertCurrent }) {
    // Only an ordinary turn, under its turn root, and an approved run start helpers. A helper starts none (owner, 2026-12-22).
    const turn = work.input.kind === 'immediate_chat';
    if (turn ? !turnRootsEnabled(this.service) : (work.input.kind !== 'root_chat' || work.input.root_run?.schema_version !== 2)) return null;
    let closed = false;
    const check = () => {
      assertCurrent();
      const current = this.runtime.store.get(work.work_id);
      if (closed || !this.runtime.scheduler.enabled || this.runtime.scheduler.closing
        || current.status !== 'running' || current.control_request
        || current.turn_id !== work.turn_id || stableJson(current.attempt) !== stableJson(work.attempt)) {
        fail('runtime_child_parent_not_current');
      }
      if (turn) {
        if (!turnRootsEnabled(this.service)) fail('runtime_child_capability_required');
        return { work: current, root: turnRoot(this.service, current, context, this.runtime) };
      }
      const root = assertRuntimeWork(this.runtime.budgetStore, this.service, current, context);
      if (root?.schema_version !== 2) fail('runtime_child_root_grant_required');
      return { work: current, root };
    };
    const spawn = (args, callId) => this._spawn(args, callId, context, check);
    // Only an ordinary turn offers helper_batch; an approved run offers its model no helpers.
    const batch = turn ? createHelperBatch({ runtime: this.runtime, service: this.service, work, context, check, spawn,
      waits: this.waits }) : null;
    // Row 257 1F: `background` tells the send-fields builder whether the background switch was on for this turn.
    return Object.freeze({ assertCurrent: check, spawn, batch: batch?.handle || null,
      background: batch?.background === true, resume: batch?.resume === true, write: batch?.write === true, fork: batch?.fork === true, specialists: batch?.specialists || [],
      close: () => { closed = true; batch?.close(); } });
  }
  // JB-301: the helpers Jenny's turns started for this chat that have not finished, whichever turn started them. A
  // detached helper outlives its turn, so the per-turn count alone lets every new turn queue another full set. The
  // owner's own launches have their own cap (subagent-owner-launch.js).
  _unfinishedChatHelpers(chatId) {
    const open = new Set(this.runtime.store.index.summaries.filter(row => !TERMINAL.has(row.status)).map(row => row.work_id));
    return helpersOf(this.service.sessionStore, chatId).filter(({ helper_meta: meta }) => open.has(meta.helper_id)
      && !isOwnerRooted(this.runtime.store.get(meta.helper_id))).length;
  }
  _planResume(work, context, task, options) {
    if (this.service?.featureFlags?.subagent_resume !== true || this.service.featureFlags.subagent_model_resume !== true) {
      fail('runtime_child_option_unavailable');
    }
    const plan = planModelResume({ runtime: this.runtime, service: this.service, parentSessionId: work.session_id,
      helperSessionId: options.continue_from, parent: context, task });
    if (this.continuations.has(plan.chainKey)) {
      throw refuse('busy');
    }
    return plan;
  }
  async _spawn(args, callId, context, check) {
    const options = spawnOptions(args, turnRootsEnabled(this.service));
    if (typeof args.task !== 'string' || !args.task.trim()
      || Buffer.byteLength(args.task, 'utf8') > 65536 || !validId(callId)) fail('runtime_child_arguments_invalid');
    const task = args.task;
    const { work, root } = check();
    if (!options?.continue_from) assertHelperOptions(context, options);
    const argsSha256 = createHash('sha256').update(stableJson(args)).digest('hex');
    const identity = spawnIdentity({ rootRunId: root.root_run_id,
      parentWorkId: work.work_id, parentTurnId: work.turn_id, callId });
    const active = this.publications.get(identity.work_id);
    if (active) {
      if (active.argsSha256 !== argsSha256) fail('lineage_spawn_conflict');
      return active.promise;
    }
    if (this.publications.size >= 256) fail('runtime_child_publication_capacity');
    const { record: lineage } = this.runtime.lineageStore.create({ rootRunId: root.root_run_id,
      rootWorkId: work.work_id, rootSessionId: work.session_id, rootTurnId: work.turn_id,
      projectId: work.project_id, providerId: work.input.route.provider_id,
      authorityFingerprint: root.authority_fingerprint, limits: root.orchestration_limits });
    const existing = lineage.children.find(row => row.work_id === identity.work_id);
    // Wave 3: Jenny's resume of a helper of this chat, planned before anything is written (exact only). A replay of a
    // spawn already committed returns its receipt below: the first run's attempt is the chain's newest by then.
    const resumed = options?.continue_from && existing?.state !== 'committed'
      ? this._planResume(work, context, task, options) : null;
    const childOptions = resumed ? { ...options, ...resumed.options, title: options.title ?? resumed.title } : options;
    if (resumed) assertHelperOptions(context, childOptions);
    if (childOptions?.fork && !existing && !forkEnabled(this.service)) fail('runtime_child_option_unavailable');
    if (childOptions?.write && !existing) {
      if (!this.service?.helperWorktrees) fail('runtime_child_write_disabled');
      this.service.helperWorktrees.plan(context); // refused before anything is written
    }
    if (childOptions?.specialist_ref && !existing) {
      if (!this.service?.specialists) fail('runtime_child_specialist_disabled');
      this.service.specialists.issue({ pick: childOptions.specialist_ref, parent: context, chatId: work.session_id, writes: childOptions.write === true });
    }
    if (!existing) {
      // Wave 3 storage floor: no new background helper or resume while the profile volume is nearly full.
      if ((childOptions?.background === true || resumed) && this.service?.helperStorage?.isLow?.() === true) {
        fail('runtime_child_storage_low');
      }
      const lane = this.runtime.lanes.snapshot().configured[context.route.resource_class];
      if (lineage.children.length >= lane.descendants) fail('lineage_descendant_capacity');
      if (work.input.kind === 'immediate_chat'
        && this._unfinishedChatHelpers(work.session_id) >= lane.descendants) fail('runtime_child_chat_capacity');
    }
    const { child } = this.runtime.lineageStore.beginSpawn({ rootRunId: root.root_run_id,
      parentWorkId: work.work_id, parentTurnId: work.turn_id, callId, argsSha256 });
    if (child.state === 'committed') {
      const published = this.runtime.store.get(child.work_id);
      resolveChildLineage(this.runtime, published);
      return receipt(root, published, {}, this.service);
    }
    // Defer the first await until after registering the in-flight identity.
    if (resumed) this.continuations.add(resumed.chainKey);
    const promise = Promise.resolve().then(() => {
      check();
      return publishRuntimeChild(this, { work, context, root, child,
        task, options: childOptions, assertCurrent: check, continuation: resumed?.continuation || null });
    }).then(record => receipt(root, record, resumed?.options || {}, this.service)).finally(() => {
      this.publications.delete(identity.work_id);
      if (resumed) this.continuations.delete(resumed.chainKey);
    });
    this.publications.set(identity.work_id, { argsSha256, promise });
    return promise;
  }
}

module.exports = { RuntimeChildOperations };
