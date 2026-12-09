'use strict';

const { hostFailure } = require('../api-contract');
const { LIMITS, PULSE_EVENTS } = require('./collab-contract');
const { PROJECT_BUCKET } = require('./event-scope');
const { validateProtectedPaths } = require('./protected-paths');
const { CARRIABLE_NAMES, carriedKeys, isCarriedNames } = require('./path-segments');
const { projectAudience } = require('./project-visibility');
const { safeLogger } = require('./safe-logger');

// Row 223 Phase 3: the two project settings operations, `team.project.settings.get` and `team.project.settings.set`.
// Phase 5 widens `set` from the milestone pulse to the review policy: `review_mode`, `protected_paths`,
// `approval_ttl_ms` and `default_model`, any of them with the pulse, and a change touches only the fields it carries.
// The router has already authorized the row (project.settings.read for a reader, project.settings for a project
// admin); the store (project-settings-store.js) keeps the document. A write runs with no await between its read and its
// write, so nothing can come between them; `expected_rev` refuses a change made from an out-of-date copy.
//
// The policy is a security setting: a change to any of its four fields, or to `carried_names` (row 225 wave 4), is audited (`review_policy_changed`, counts
// only) BEFORE the write, and an audit that does not answer `{ ok: true }` refuses the change. Switching Second Eyes on
// needs two writers in the project (`writersOf`), or no second person could ever approve. A pulse-only change is not
// audited. `policyOf` is what the approval flow reads; any failure reads as the defaults with `ok: false`.
// `pulseOf` is what the milestone pulse reads (milestone-pulse.js): any failure reads as no pulse. Logs and audit
// entries carry ids, counts and reason words only: never a path, a model name or a person's name.

const OPERATIONS = Object.freeze({ get: 'team.project.settings.get', set: 'team.project.settings.set' });
const CHANGED_EVENT = 'team_project_settings_changed';
const noPulse = () => ({ enabled: false, events: [] });
const SECOND_EYES = 'second_eyes';
const MODEL_MAX_CHARS = 200;
const CONTROL = /\p{Cc}/u;
const sameList = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);

// A default model: null, or a trimmed label of 1 to 200 code points with no control character; else undefined.
function modelLabel(value) {
  if (value === null) return null;
  const label = typeof value === 'string' ? value.trim() : '';
  const length = [...label].length;
  return length >= 1 && length <= MODEL_MAX_CHARS && !CONTROL.test(label) ? label : undefined;
}

function createProjectSettings({ store, directory, logger = null, clock = Date.now, audit = null, writersOf = () => 0 } = {}) {
  if (!store || typeof store.read !== 'function' || typeof store.write !== 'function') {
    throw new TypeError('createProjectSettings requires a store.');
  }
  const log = safeLogger(logger);

  const handles = (operation) => operation === OPERATIONS.get || operation === OPERATIONS.set;
  const isRead = (operation) => operation === OPERATIONS.get;
  const publicView = ({ schema_version: _version, ...rest }) => rest;

  function announce(call, projectId, rev) {
    try {
      call.publish?.(CHANGED_EVENT, { project_id: projectId, rev },
        { audience: projectAudience(directory, projectId), bucket: `${PROJECT_BUCKET}${projectId}` });
    } catch {
      log('WARN', 'team_project_settings.publish_failed', { project_id: projectId });
    }
  }

  function get(params) {
    const read = store.read(params.project_id);
    return read.ok ? { ok: true, settings: publicView(read.settings) } : read;
  }

  // The next document: the current one with only the fields the params carry changed, or a refusal.
  function nextDocument(current, params, call) {
    const next = { ...current, rev: current.rev + 1, updated_by: call.actor.member_id, updated_at: new Date(clock()).toISOString() };
    if (params.pulse !== undefined) {
      next.pulse = { enabled: params.pulse.enabled, events: PULSE_EVENTS.filter((event) => params.pulse.events.includes(event)) };
    }
    if (params.review_mode !== undefined) next.review_mode = params.review_mode;
    if (params.protected_paths !== undefined) {
      if (!validateProtectedPaths(params.protected_paths).ok) return { refusal: hostFailure('invalid', 'team_protected_path_invalid') };
      next.protected_paths = [...params.protected_paths];
    }
    if (params.approval_ttl_ms !== undefined) next.approval_ttl_ms = params.approval_ttl_ms;
    // Row 225 wave 4 (owner decision D4): which of `.github` and `.vscode` this project's uploads and listings carry.
    if (params.carried_names !== undefined) {
      if (!isCarriedNames(params.carried_names)) return { refusal: hostFailure('invalid', 'invalid_command_parameters') };
      next.carried_names = CARRIABLE_NAMES.filter((name) => params.carried_names.includes(name));
    }
    if (params.default_model !== undefined) {
      const label = modelLabel(params.default_model);
      if (label === undefined) return { refusal: hostFailure('invalid', 'invalid_command_parameters') };
      next.default_model = label;
    }
    return { next };
  }

  const policyChanged = (current, next) => current.review_mode !== next.review_mode
    || !sameList(current.protected_paths, next.protected_paths) || current.approval_ttl_ms !== next.approval_ttl_ms
    || current.default_model !== next.default_model || !sameList(current.carried_names, next.carried_names);

  // The audit entry for a policy change, written before the document; null when it is durable, else the refusal.
  function auditPolicy(call, projectId, next) {
    const unavailable = hostFailure('unavailable', 'team_audit_unavailable');
    if (typeof audit !== 'function') return unavailable;
    try {
      const answer = audit({ kind: 'review_policy_changed', project_id: projectId, actor_member_id: call.actor.member_id,
        detail: { rev: next.rev, second_eyes: next.review_mode === SECOND_EYES ? 1 : 0, protected_paths: next.protected_paths.length,
          approval_ttl_minutes: Math.round(next.approval_ttl_ms / 60000), default_model: next.default_model === null ? 0 : 1,
          carried: next.carried_names.length } });
      return answer && answer.ok === true ? null : unavailable;
    } catch {
      return unavailable;
    }
  }

  function writerCount(projectId) {
    try {
      const count = writersOf(projectId);
      return Number.isSafeInteger(count) ? count : 0;
    } catch {
      return 0;
    }
  }

  function set(params, call) {
    const read = store.read(params.project_id);
    if (!read.ok) return read;
    const current = read.settings;
    if (params.expected_rev !== current.rev) return hostFailure('conflict', 'team_settings_conflict');
    const { next, refusal } = nextDocument(current, params, call);
    if (refusal) return refusal;
    if (next.review_mode === SECOND_EYES && current.review_mode !== SECOND_EYES && writerCount(params.project_id) < 2) {
      return hostFailure('conflict', 'team_policy_needs_two_writers');
    }
    if (policyChanged(current, next)) {
      const refused = auditPolicy(call, params.project_id, next);
      if (refused) return refused;
    }
    const written = store.write(params.project_id, next);
    if (!written.ok) return written;
    announce(call, params.project_id, next.rev);
    log('INFO', 'team_project_settings.changed', { project_id: params.project_id, rev: next.rev });
    return { ok: true, settings: publicView(next) };
  }

  async function dispatch(command, call) {
    if (command.operation === OPERATIONS.get) return get(call.params);
    return command.operation === OPERATIONS.set ? set(call.params, call) : hostFailure('invalid', 'unsupported_operation');
  }

  /** What the milestone pulse may do in this project; any failure reads as no pulse. */
  function pulseOf(projectId) {
    try {
      const read = store.read(projectId);
      if (read.ok !== true) return noPulse();
      return { enabled: read.settings.pulse.enabled === true, events: [...read.settings.pulse.events] };
    } catch {
      return noPulse();
    }
  }

  /** The review policy of a project for the approval flow; any failure reads as the defaults with `ok: false`. */
  function policyOf(projectId) {
    const defaults = { review_mode: 'any_writer', protected_paths: [], approval_ttl_ms: LIMITS.APPROVAL_TTL_DEFAULT_MS, default_model: null };
    try {
      const read = store.read(projectId);
      if (read.ok !== true) return { ok: false, ...defaults };
      const { review_mode: mode, protected_paths: paths, approval_ttl_ms: ttl, default_model: model } = read.settings;
      return { ok: true, review_mode: mode, protected_paths: [...paths], approval_ttl_ms: ttl, default_model: model };
    } catch {
      return { ok: false, ...defaults };
    }
  }

  /** The sensitive names this project carries, and their fold keys (path-segments.js); any failure is none. */
  function carriedNamesOf(projectId) {
    try {
      const read = store.read(projectId);
      return read.ok === true && isCarriedNames(read.settings.carried_names) ? [...read.settings.carried_names] : [];
    } catch {
      return [];
    }
  }
  const carriedOf = (projectId) => carriedKeys(carriedNamesOf(projectId));

  return Object.freeze({ handles, isRead, dispatch, pulseOf, policyOf, carriedOf, carriedNamesOf });
}

module.exports = { createProjectSettings };
