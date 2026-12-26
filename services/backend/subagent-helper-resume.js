'use strict';

// Row 257 Wave 3: the owner follows up with a finished helper from its detail (`subagentControl.resumeHelper`, D4,
// Audit A2 and A4). The follow-up is a new attempt of the same helper: an owner-rooted background helper (2G's path)
// whose session starts as an exact copy of the latest attempt's transcript, chained to it by `helper_meta.attempt`.
//   mode 'auto'    -> runs when the continuation is exact; otherwise refuses with what the owner must decide:
//                     `settings_changed` (old and new provider, model, effort, and the digest to confirm) or
//                     `fresh_only` (why, and a bounded preview of the last report).
//   mode 'changed' -> runs after the owner confirmed the change; the digest must still match (else `stale`). Refused
//                     under Force local or the chat's lockdown (`changed_blocked`).
//   mode 'fresh'   -> runs with no transcript: the helper's first task and the follow-up text.
// The identity is compared twice: here on the chat's context, and inside the publication on the context the attempt
// really runs under. Nothing is acknowledged before the attempt is durable (A3); a refusal leaves nothing behind.
// Logs carry ids and reason codes only.

const { createHash } = require('node:crypto');
const { stableJson } = require('../session-runtime/contracts');
const { ownerLaunchEnabled } = require('../session-runtime/helper-root');
const { ownerIdentity, publishOwnerHelper, replayOwnerLaunch } = require('../session-runtime/owner-root');
const { validEffort, validModel } = require('../session-runtime/helper-batch');
const continuation = require('../session-runtime/helper-continuation');
const { assertHelperOptions, childRequest } = require('./runtime-child-publication');
const { hasClosedKeys } = require('./subagent-control-helpers');
const { validId } = require('./subagent-background-helpers');
const owner = require('./subagent-owner-launch');
const { lastAnswerText, lastTurnId } = require('./session-report-records');
const { firstTaskRow, ownMessages } = require('./helper-session-list');
const { boundedText } = require('../chat-workspace-linked-detail');
const { wakeAuthority } = require('../chat-messaging-wake');

const KEYS = new Set(['sessionId', 'helperSessionId', 'resumeId', 'text', 'mode', 'confirmDigest']);
const REQUIRED = ['sessionId', 'helperSessionId', 'resumeId', 'text', 'mode'];
const PREVIEW_KEYS = new Set(['sessionId', 'helperSessionId']);
const RESUME_ID_RE = /^[A-Za-z0-9_-]{8,128}$/u;
const DIGEST_RE = /^[0-9a-f]{32}$/u;
const MAX_TEXT_BYTES = 16000;
const MAX_REMEMBERED = 256;
const PREVIEW_CHARS = 1200;
const MODES = new Set(['auto', 'changed', 'fresh']);
// Refusals the owner can act on (owner launch's, with a resume id of its own); anything else is a store or runtime failure.
const REASON_BY_CODE = Object.freeze({ ...owner.REASON_BY_CODE, lineage_spawn_conflict: 'resume_id_conflict' });
const { codeOf } = owner;

const sha = value => createHash('sha256').update(stableJson(value)).digest('hex');
const refusal = (reason, extra = {}) => ({ ok: false, reason, ...extra });
// A coded continuation refusal names its reason; the identity's own words (`stale`, `authority_changed`, ...) pass.
const reasonOf = (error) => (error?.code === 'runtime_child_resume_refused' && typeof error.detail === 'string'
  ? (continuation.FRESH_REASONS.includes(error.detail) ? 'fresh_only' : error.detail)
  : REASON_BY_CODE[codeOf(error)] || 'unavailable');

function parse(raw) {
  if (!hasClosedKeys(raw, KEYS) || !REQUIRED.every((key) => Object.hasOwn(raw, key))) return null;
  const { sessionId, helperSessionId, resumeId, text, mode, confirmDigest } = raw;
  if (!validId(sessionId) || !validId(helperSessionId) || typeof resumeId !== 'string' || !RESUME_ID_RE.test(resumeId)
    || typeof text !== 'string' || !text.trim() || text.includes('\u0000') || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES
    || !MODES.has(mode) || (confirmDigest !== undefined && (typeof confirmDigest !== 'string' || !DIGEST_RE.test(confirmDigest)))
    || (mode === 'changed') !== (confirmDigest !== undefined)) return null;
  return { sessionId, helperSessionId, resumeId, text, mode, confirmDigest,
    argsSha256: sha({ helperSessionId, text, mode, confirmDigest: confirmDigest ?? null }) };
}

// `hold(sessionId, limit)`: owner launch's slot against the chat's cap of live owner helpers (a release, or null).
function createHelperResume({ backendService, emit = () => {}, log = () => {}, unavailable = () => false, hold = () => () => {} } = {}) {
  const remembered = new Map(); // `${sessionId}\n${resumeId}` -> { argsSha256, promise }
  const runtime = () => backendService?.sessionRuntime;
  const enabled = () => !unavailable() && ownerLaunchEnabled(backendService) && backendService.featureFlags?.subagent_resume === true;
  const refuse = (sessionId, reason, error = null, extra = {}) => {
    log('WARN', 'subagent.resume_refused', { sessionId, reason, ...(error ? { code: codeOf(error) } : {}) });
    return refusal(reason, extra);
  };

  const chatOf = (sessionId) => owner.chatOf(backendService, sessionId);
  const sourceOf = (sessionId, helperSessionId) => continuation.readSource({ runtime: runtime(),
    sessionStore: backendService.sessionStore, parentSessionId: sessionId, helperSessionId });
  const readSession = (id) => {
    try { return backendService.sessionStore.peekSession?.(id) || backendService.sessionStore.getSession(id); } catch { return null; }
  };
  // The last attempt's own answer, bounded: what `fresh` keeps of it is only this preview, never its hidden context.
  function reportPreview({ summary, turnId }) {
    const messages = ownMessages(readSession(summary.id));
    const text = lastAnswerText(messages, turnId || lastTurnId(messages));
    return boundedText(text, PREVIEW_CHARS, { lines: true })?.text || '';
  }
  // Start fresh: the helper's own first task and the follow-up. A fresh attempt's first prompt already carries an earlier
  // follow-up, so its chain says how much of it is the task (`task_chars`); a chain without one still starts with it.
  function freshPrompt(source, text) {
    const known = source.summary.helper_meta.attempt?.task_chars;
    const firstPrompt = (summary) => firstTaskRow(ownMessages(readSession(summary.id)))?.content;
    // An attempt that ended before its prompt was saved falls back to attempt 1, whose whole prompt is the task.
    const prompt = (known && firstPrompt(source.summary)) || firstPrompt(source.first || source.summary);
    if (!prompt) return { prompt: text };
    const firstTask = known ? prompt.slice(0, known) : prompt;
    return { prompt: `${firstTask}\n\n${text}`, taskChars: firstTask.length };
  }
  // Under Force local or the chat's lockdown a changed continuation never runs (D4).
  const changedBlocked = (chat) => chat?.lockdown === true
    || backendService.offlineIntelligenceService?.getMode?.() === 'local_only';

  // -> { ok, state: 'available' | 'fresh_only' | 'busy', reason?, attempt, source: { provider, model, effort }, report }
  function preview(raw) {
    if (!enabled()) return refusal('disabled');
    if (!hasClosedKeys(raw, PREVIEW_KEYS) || !validId(raw.sessionId) || !validId(raw.helperSessionId)) return refusal('invalid');
    if (!chatOf(raw.sessionId)) return refusal('not_found');
    let source;
    try { source = sourceOf(raw.sessionId, raw.helperSessionId); }
    catch (error) {
      const reason = reasonOf(error);
      return reason === 'busy' || reason === 'not_latest' || reason === 'too_many_attempts' ? { ok: true, state: 'busy', reason }
        : refusal(reason);
    }
    const { summary, work, chain } = source;
    const fresh = continuation.describeSource({ sessionStore: backendService.sessionStore, summary, work });
    const { route, model } = fresh.identity || { route: {}, model: {} };
    if (summary.helper_meta.write && !fresh.freshReason && !backendService.helperWorktrees?.takeOverOf(summary)) fresh.freshReason = 'worktree_gone';
    const ref = summary.helper_meta.specialist_ref;
    if (ref && !fresh.freshReason && !backendService.specialists?.registry.resolve(ref, summary.project_id || '').ok) fresh.freshReason = 'specialist_gone';
    return { ok: true, state: fresh.freshReason ? 'fresh_only' : 'available', ...(fresh.freshReason ? { reason: fresh.freshReason } : {}),
      attempt: chain.number, source: { provider: route.provider_id ?? null, model: model.model ?? null, effort: model.effort ?? null },
      report: reportPreview(source) };
  }

  // The context a turn in this chat would run under now (Force local, lockdown and the provider's configuration apply).
  async function captureParent(request, prompt, chat) {
    const { ids } = ownerIdentity(request.sessionId, `resume:${request.resumeId}`);
    return runtime().chatAdapter.prepareSubmission({ sessionId: request.sessionId, prompt, attachments: [],
      ...wakeAuthority(chat) }, {}, { workId: ids.workId, turnId: ids.turnId });
  }

  // The plan for this request, or a refusal answer: `{ plan }` | `{ answer }`.
  function planFor(request, source, described, parent, chat) {
    const { summary, chain } = source;
    // Wave 4: a writing helper's follow-up writes too: in its own worktree while that still waits, else only fresh.
    const write = continuation.targetWrite(backendService, summary, parent);
    if (write?.gone && !described.freshReason) described.freshReason = 'worktree_gone';
    const options = request.mode === 'fresh' || !described.identity ? {}
      : continuation.resumeOptions(described, parent, { validEffort, validModel });
    // Wave 5: a specialist that is no longer approved or on leaves only Start fresh, which then runs as an ordinary helper.
    const specialist = continuation.targetSpecialist(backendService, summary, parent, Boolean(write));
    if (specialist?.gone && !described.freshReason) described.freshReason = 'specialist_gone';
    const target = continuation.contextIdentity({ route: parent.route,
      request: { ...childRequest(parent, { session_id: summary.id }, request.text, null, options, write?.kind, specialist?.record),
        runtimePreferredEngineType: parent.route.engine_type },
      authority: write?.authority || parent.authority, fingerprint: null });
    if (write) options.write = true;
    if (specialist?.pick) options.specialist_ref = specialist.pick;
    const result = request.mode === 'fresh' ? { outcome: 'fresh' } : continuation.classify(described, target);
    const digest = continuation.confirmDigestOf(described, target);
    if (request.mode === 'auto' && result.outcome === 'changed') {
      return { answer: refusal('settings_changed', { changes: result.changes, change: continuation.changeSummary(described, target),
        confirmDigest: digest, blocked: changedBlocked(chat) }) };
    }
    if (request.mode !== 'fresh' && result.outcome === 'fresh') {
      return { answer: refusal('fresh_only', { why: result.reason, report: reportPreview(source) }) };
    }
    // A `changed` request whose settings now match again runs exact: nothing is left to confirm.
    const mode = request.mode === 'fresh' ? 'fresh' : result.outcome;
    if (request.mode === 'changed' && mode === 'changed') {
      if (changedBlocked(chat)) return { answer: refusal('changed_blocked') };
      if (request.confirmDigest !== digest) return { answer: refusal('stale') };
    }
    const plan = { mode, source: described, confirmDigest: digest };
    return { plan, options, chain, summary, takeOver: mode === 'fresh' ? null : write?.takeOver || null };
  }

  async function admit(request) {
    const { sessionId } = request;
    const current = runtime();
    if (!current?.children || !current.chatAdapter) return refuse(sessionId, 'unavailable');
    if (backendService.helperStorage?.isLow?.() === true) return refuse(sessionId, 'storage_low');
    let source;
    try { source = sourceOf(sessionId, request.helperSessionId); }
    catch (error) { return refuse(sessionId, reasonOf(error), error); }
    const chainKey = source.chain.helperId;
    const inFlight = current.children.continuations;
    if (inFlight.has(chainKey)) return refuse(sessionId, 'busy');
    inFlight.add(chainKey);
    let parent;
    let release = null;
    try {
      const chat = chatOf(sessionId);
      const described = continuation.describeSource({ sessionStore: backendService.sessionStore, summary: source.summary,
        work: source.work });
      const { prompt, taskChars } = request.mode === 'fresh' ? freshPrompt(source, request.text)
        : { prompt: request.text, taskChars: source.summary.helper_meta.attempt?.task_chars };
      try { parent = await captureParent(request, prompt, chat); }
      catch (error) { return refuse(sessionId, reasonOf(error) === 'not_found' ? 'not_found' : 'route_unavailable', error); }
      const planned = planFor({ ...request, text: prompt }, source, described, parent, chat);
      if (planned.answer) return refuse(sessionId, planned.answer.reason, null, planned.answer);
      const { plan, options, chain, summary, takeOver } = planned;
      assertHelperOptions(parent, options.model !== undefined ? { model: options.model } : null);
      // A follow-up is a live owner helper of the chat: it takes a slot under the same cap as a launch (2G).
      release = hold(sessionId, current.lanes.snapshot().configured[parent.route.resource_class].descendants);
      if (!release) return refuse(sessionId, 'capacity');
      const launchId = `resume:${request.resumeId}`;
      const work = await publishOwnerHelper(current, backendService, { sessionId, launchId, task: prompt,
        argsSha256: request.argsSha256, parent,
        assertParent: owner.parentCheck({ backendService, current, parent, sessionId, unavailable }),
        options: { schema_version: 2, batch: { call_id: launchId, ordinal: 1, count: 1 },
          title: continuation.titleOf(summary), background: true, ...options },
        continuation: continuation.continuationFor({ service: backendService, chain, sourceSessionId: summary.id, plan, taskChars,
          seed: plan.mode === 'fresh' ? null : described.seed, write: takeOver }) });
      emit({ kind: 'helper_launched', sessionId, helperSessionId: work.session_id });
      log('INFO', 'subagent.helper_resumed', { sessionId, helperSessionId: work.session_id, workId: work.work_id,
        mode: plan.mode, attempt: chain.number + 1 });
      return { ok: true, helperSessionId: work.session_id, workId: work.work_id, attempt: chain.number + 1, mode: plan.mode };
    } catch (error) {
      return refuse(sessionId, reasonOf(error), error);
    } finally {
      inFlight.delete(chainKey);
      release?.();
      if (parent) current.chatAdapter.discard(parent);
    }
  }

  // -> { ok: true, helperSessionId, workId, attempt, mode } or { ok: false, reason, ... }.
  async function resume(raw) {
    if (!enabled()) return refusal('disabled');
    const request = parse(raw);
    if (!request) return refusal('invalid');
    const key = `${request.sessionId}\n${request.resumeId}`;
    const known = remembered.get(key);
    if (known) return known.argsSha256 === request.argsSha256 ? known.promise : refusal('resume_id_conflict');
    if (!chatOf(request.sessionId)) return refusal('not_found');
    try {
      const work = replayOwnerLaunch(runtime(), { sessionId: request.sessionId, launchId: `resume:${request.resumeId}`,
        argsSha256: request.argsSha256 });
      if (work) return { ok: true, helperSessionId: work.session_id, workId: work.work_id, replayed: true };
    } catch (error) {
      return refuse(request.sessionId, reasonOf(error), error);
    }
    const promise = admit(request);
    remembered.set(key, { argsSha256: request.argsSha256, promise });
    const answer = await promise;
    if (answer.ok !== true) remembered.delete(key);
    else while (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
    return answer;
  }

  return { preview, resume };
}

module.exports = { createHelperResume };
