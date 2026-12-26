'use strict';

// Row 257 Wave 2 checkpoint 2G: the owner launches a read-only background helper of a chat from its Helpers panel
// (`subagentControl.launchHelper`). No model is involved: Electron starts the helper directly under a new owner
// lineage root (services/session-runtime/owner-root.js), on the route, authority and settings a turn in that chat
// would use now, with the owner's model and effort picks applied as a turn's helper applies them (1F). It reports
// back like any background helper. Authority and route come only from the chat's own binding and Jenny's configured
// routes, never from the request. Nothing is acknowledged before the helper's work is durable (Audit A3); a refused
// launch leaves nothing behind. Logs carry ids and reason codes only, never the task, title or model.

const { createHash } = require('node:crypto');
const { SPECIALIST_PICK_RE } = require('../specialists/specialist-definition');
const { stableJson } = require('../session-runtime/contracts');
const { TERMINAL } = require('../session-runtime/terminal-retention-contract');
const { isOwnerRooted, ownerLaunchEnabled } = require('../session-runtime/helper-root');
const { ownerIdentity, publishOwnerHelper, replayOwnerLaunch } = require('../session-runtime/owner-root');
const { validEffort, validModel } = require('../session-runtime/helper-batch');
const { forkEnabled } = require('../session-runtime/context-fork');
const { assertSessionRuntimeProviderRouteCurrent } = require('./session-runtime-provider-route');
const { assertHelperOptions } = require('./runtime-child-publication');
const { helpersOf } = require('./helper-session-list');
const { sessionAllowsChatSend } = require('./session-type');
const { hasClosedKeys } = require('./subagent-control-helpers');
const { validId } = require('./subagent-background-helpers');
const { wakeAuthority } = require('../chat-messaging-wake');

const KEYS = new Set(['sessionId', 'launchId', 'task', 'title', 'model', 'effort', 'mode', 'confirmedShared', 'sharedFolder', 'specialist', 'fork']);
const REQUIRED = ['sessionId', 'launchId', 'task', 'mode'];
const LAUNCH_ID_RE = /^[A-Za-z0-9_-]{8,128}$/u;
const MAX_TASK_BYTES = 16000;
const MAX_TITLE_CODE_POINTS = 80;
const CONTROL_RE = /\p{Cc}/u;
const FORMAT_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const MAX_REMEMBERED = 256;
// Publication failures the owner can act on; anything else is a store or runtime failure.
const REASON_BY_CODE = Object.freeze({
  runtime_child_option_unavailable: 'model_unavailable',
  runtime_child_grant_expanded: 'route_unavailable',
  runtime_child_capability_required: 'disabled',
  lineage_spawn_conflict: 'launch_id_conflict',
  lineage_descendant_capacity: 'capacity',
  runtime_child_publication_capacity: 'capacity',
  runtime_child_write_backlog: 'write_backlog',
  runtime_child_write_capacity: 'write_capacity',
  runtime_child_write_disabled: 'write_unavailable',
  runtime_child_write_mode: 'write_mode',
  runtime_child_write_no_folder: 'write_no_folder',
  runtime_child_write_unavailable: 'write_worktree_failed',
  // Row 257 Wave 5: the specialist the owner picked.
  ...Object.fromEntries(['disabled', 'not_found', 'not_approved', 'changed', 'off', 'unusable', 'read_only', 'no_tools', 'copy']
    .map((why) => [`runtime_child_specialist_${why}`, `specialist_${why}`])),
  runtime_session_unavailable: 'not_found',
  session_deleting: 'not_found',
});

const refusal = (reason, extra = {}) => ({ ok: false, reason, ...extra });
const codeOf = (error) => {
  const code = error?.code || error?.message;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : 'error';
};

// The chat's summary when it is an ordinary, unarchived chat; a helper, a plugin session or nothing reads null.
function chatOf(backendService, sessionId) {
  try {
    const summary = backendService.sessionStore.getSessionSummary(sessionId);
    return summary && sessionAllowsChatSend(summary) && !summary.archived_at ? summary : null;
  } catch { return null; }
}

// The publication's re-check of the chat and the context captured for it (launch and Wave 3 resume share it).
function parentCheck({ backendService, current, parent, sessionId, unavailable }) {
  return () => {
    if (unavailable() || !chatOf(backendService, sessionId)) {
      throw Object.assign(new Error('runtime_session_unavailable'), { code: 'runtime_session_unavailable' });
    }
    current.chatAdapter.assertSubmissionSession(sessionId);
    parent.trusted.assertCurrent();
    assertSessionRuntimeProviderRouteCurrent(backendService, parent.route);
  };
}

// The first line of the task with control and format characters taken out, clipped to 80 code points.
function defaultTitle(task) {
  const line = task.split(/\r?\n/u).map((row) => row.replace(FORMAT_RE, ' ').trim()).find(Boolean) || 'Helper';
  return Array.from(line).slice(0, MAX_TITLE_CODE_POINTS).join('').trim();
}

// -> { request } or { reason }. A closed key set. `confirmedShared` (Wave 4): the owner confirmed that a writing helper
// may edit the project folder itself; without it such a launch answers `confirm_shared` and starts nothing.
// `fork: true` (Wave 6): it starts with a copy of the chat. `sharedFolder` is the folder that question named: a chat that has moved to another one since is asked again.
function parse(raw) {
  if (!hasClosedKeys(raw, KEYS) || !REQUIRED.every((key) => Object.hasOwn(raw, key))) return { reason: 'invalid' };
  const { sessionId, launchId, task, title, model, effort, mode, confirmedShared, sharedFolder, specialist, fork } = raw;
  if (!validId(sessionId) || typeof launchId !== 'string' || !LAUNCH_ID_RE.test(launchId)
    || typeof task !== 'string' || !task.trim() || task.includes('\u0000') || Buffer.byteLength(task, 'utf8') > MAX_TASK_BYTES
    || (title !== undefined && (typeof title !== 'string' || !title.trim() || Array.from(title).length > MAX_TITLE_CODE_POINTS
      || CONTROL_RE.test(title)))
    || (fork !== undefined && fork !== true)
    || (specialist !== undefined && (typeof specialist !== 'string' || !SPECIALIST_PICK_RE.test(specialist)))
    || (model !== undefined && !validModel(model)) || (effort !== undefined && !validEffort(effort))) return { reason: 'invalid' };
  if (!['read', 'write'].includes(mode) || (confirmedShared !== undefined && (confirmedShared !== true || mode !== 'write'))
    || (sharedFolder !== undefined && (typeof sharedFolder !== 'string' || !sharedFolder || confirmedShared !== true))) return { reason: 'invalid' };
  const argsSha256 = createHash('sha256').update(stableJson({ task, title: title ?? null, model: model ?? null,
    effort: effort ?? null, mode, ...(specialist ? { specialist } : {}), ...(fork ? { fork } : {}) })).digest('hex');
  return { request: { sessionId, launchId, task, title: title ?? defaultTitle(task), model, effort, specialist, fork, argsSha256,
    write: mode === 'write', confirmedShared: confirmedShared === true, sharedFolder } };
}

function createOwnerLaunch({ backendService, emit = () => {}, log = () => {}, unavailable = () => false } = {}) {
  const remembered = new Map(); // `${sessionId}\n${launchId}` -> { argsSha256, promise }: answered or in flight
  const launching = new Map(); // chat id -> launches in flight (held against the chat's cap)
  const runtime = () => backendService?.sessionRuntime;
  const refuse = (sessionId, reason, error = null) => {
    log('WARN', 'subagent.owner_launch_refused', { sessionId, reason, ...(error ? { code: codeOf(error) } : {}) });
    return refusal(reason);
  };

  // The helpers the owner launched from this chat that have not finished, plus the launches still being admitted.
  function liveLaunches(sessionId) {
    let count = launching.get(sessionId) || 0;
    for (const summary of helpersOf(backendService.sessionStore, sessionId)) {
      try {
        const work = validId(summary.helper_meta?.helper_id) ? runtime().store.get(summary.helper_meta.helper_id) : null;
        if (work && isOwnerRooted(work) && !TERMINAL.has(work.status)) count += 1;
      } catch { /* an unreadable record counts as nothing */ }
    }
    return count;
  }

  // The context a turn in this chat would run under now: the chat's stored model, effort and run mode, through the
  // ordinary submission preparation (Force local, offline lockdown and the provider's configuration all apply).
  // A slot against the chat's cap of live owner helpers (launches and Wave 3 resumes alike): a release function, or
  // null when the chat is full. A live resumed attempt is owner-rooted, so it counts as a launch does.
  function hold(sessionId, limit) {
    if (liveLaunches(sessionId) >= limit) return null;
    launching.set(sessionId, (launching.get(sessionId) || 0) + 1);
    return () => {
      const left = (launching.get(sessionId) || 1) - 1;
      if (left > 0) launching.set(sessionId, left); else launching.delete(sessionId);
    };
  }

  async function captureParent(request, summary) {
    const { ids } = ownerIdentity(request.sessionId, request.launchId);
    return runtime().chatAdapter.prepareSubmission({ sessionId: request.sessionId, prompt: request.task, attachments: [],
      ...wakeAuthority(summary) }, {}, { workId: ids.workId, turnId: ids.turnId });
  }

  async function admit(request) {
    const { sessionId } = request;
    const current = runtime();
    if (!current?.children || !current.chatAdapter) return refuse(sessionId, 'unavailable');
    if (backendService.helperStorage?.isLow?.() === true) return refuse(sessionId, 'storage_low');
    let parent;
    try { parent = await captureParent(request, chatOf(backendService, sessionId)); }
    catch (error) { return refuse(sessionId, REASON_BY_CODE[codeOf(error)] === 'not_found' ? 'not_found' : 'route_unavailable', error); }
    try {
      assertHelperOptions(parent, request.model !== undefined ? { model: request.model } : null);
      if (request.fork && !forkEnabled(backendService)) return refuse(sessionId, 'fork_unavailable');
      if (request.write) {
        if (!backendService.helperWorktrees) return refuse(sessionId, 'write_unavailable');
        if (await backendService.helperWorktrees.planned(parent) === 'shared'
          && !(request.confirmedShared && (request.sharedFolder ?? parent.authority.root_path) === parent.authority.root_path)) {
          return refusal('confirm_shared', { folder: parent.authority.root_path });
        }
      }
      const release = hold(sessionId, current.lanes.snapshot().configured[parent.route.resource_class].descendants);
      if (!release) return refuse(sessionId, 'capacity');
      const assertParent = parentCheck({ backendService, current, parent, sessionId, unavailable });
      try {
        const work = await publishOwnerHelper(current, backendService, { sessionId, launchId: request.launchId,
          task: request.task, argsSha256: request.argsSha256, parent, assertParent,
          options: { schema_version: 2, batch: { call_id: request.launchId, ordinal: 1, count: 1 }, title: request.title,
            background: true, ...(request.model !== undefined ? { model: request.model } : {}),
            ...(request.effort !== undefined ? { effort: request.effort } : {}), ...(request.write ? { write: true } : {}),
            ...(request.specialist ? { specialist_ref: request.specialist } : {}), ...(request.fork ? { fork: true } : {}) } });
        if (request.confirmedShared) backendService.helperWorktrees.confirmShared(work.session_id);
        emit({ kind: 'helper_launched', sessionId, helperSessionId: work.session_id });
        log('INFO', 'subagent.owner_launched', { sessionId, helperSessionId: work.session_id, workId: work.work_id });
        return { ok: true, helperSessionId: work.session_id, workId: work.work_id };
      } finally {
        release();
      }
    } catch (error) {
      return refuse(sessionId, REASON_BY_CODE[codeOf(error)] || 'unavailable', error);
    } finally {
      current.chatAdapter.discard(parent);
    }
  }

  // -> { ok: true, helperSessionId, workId } or { ok: false, reason }.
  async function launch(raw) {
    if (unavailable() || !ownerLaunchEnabled(backendService)) return refusal('disabled');
    const parsed = parse(raw);
    if (parsed.reason) return refusal(parsed.reason);
    const { request } = parsed;
    const key = `${request.sessionId}\n${request.launchId}`;
    const known = remembered.get(key);
    if (known) return known.argsSha256 === request.argsSha256 ? known.promise : refusal('launch_id_conflict');
    if (!chatOf(backendService, request.sessionId)) return refusal('not_found');
    try {
      const work = replayOwnerLaunch(runtime(), request);
      if (work) return { ok: true, helperSessionId: work.session_id, workId: work.work_id };
    } catch (error) {
      return refuse(request.sessionId, REASON_BY_CODE[codeOf(error)] || 'unavailable', error);
    }
    const promise = admit(request);
    remembered.set(key, { argsSha256: request.argsSha256, promise });
    const answer = await promise;
    // Only an admitted launch is an answer to keep; a refused one may be tried again under the same id.
    if (answer.ok !== true) remembered.delete(key);
    else while (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
    return answer;
  }

  return { launch, hold };
}

module.exports = { REASON_BY_CODE, chatOf, codeOf, createOwnerLaunch, defaultTitle, parentCheck };
