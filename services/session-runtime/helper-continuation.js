'use strict';

// Row 257 Wave 3: continuing a finished helper. A continuation is a new attempt with its own helper session whose
// history is an exact copy of the source attempt's committed transcript (written in the write that creates the
// session), chained to it by `helper_meta.attempt`. Nothing here writes: it reads the source, builds the seed and
// compares the six-part continuation identity (Audit A2, A4, D4):
//   1. helper id, source attempt (work id) and context revision (the copied rows and compaction snapshot);
//   2. route (provider, engine, configuration revision, resource class), model and model config;
//   3. project authority and the authority fingerprint (tool policy, run mode and read-only are inside it);
//   4. instructions (read-only, write plan, and the specialist: which one, its approved version, what it may use);
//   5. compaction snapshot;
//   6. attachments (a helper takes none).
// `exact` keeps 2-6; `changed` keeps 3 but not all of 2 and 4 (owner only, after confirmation); anything else, or a
// source that never committed its state, is `fresh` only. Ids, routes and authority come from durable records and
// the app's own captured contexts, never from a request.

const { createHash } = require('node:crypto');
const { stableJson, normalizeAuthority, validId } = require('./contracts');
const { TERMINAL } = require('./terminal-retention-contract');
const { MAX_FORK_BYTES } = require('./context-fork');
const { isHelperRooted, stopReasonOf } = require('./helper-root');
const { CHILD_WORK_ID_RE, attemptOf, isHelperSession, HELPER_MAX_ATTEMPTS } = require('../backend/session-type');
const { helpersOf } = require('../backend/helper-session-list');
const { MAX_SEED_MESSAGES } = require('../backend/session-store-create-record');
const { DEFAULT_CONTEXT_PREFERENCES, normalizeContextPreferences } = require('../backend/context-preferences');

const sha = value => createHash('sha256').update(stableJson(value)).digest('hex');
// Section 8.2: a copy is at most 512 KiB of serialized rows (128 retained copies stay near 64 MiB) and at most the
// rows the creating write accepts; a larger one offers Start fresh (`too_large`).
const MAX_SEED_BYTES = 512 * 1024; // of the helper's own; the copy of the chat it may have started with comes on top
const INTERRUPTED_BY = new Set(['restart_interrupted', 'app_shutdown']);
const FRESH_REASONS = Object.freeze(['pruned', 'not_committed', 'interrupted', 'authority_changed', 'too_large', 'unreadable', 'worktree_gone', 'specialist_gone']);

function refuse(detail) {
  return Object.assign(new Error('runtime_child_resume_refused'), { code: 'runtime_child_resume_refused', detail });
}

// The chain a helper session belongs to: `{ helperId, number }`. A first attempt carries no `attempt`.

// The rows a parent's note became in the helper's transcript (rendered as guidance at the wire, row 257 1D).
function isParentNote(row, parentSessionId) {
  const envelope = row?.role === 'context' && row.kind === 'session_message' ? row.session_message : null;
  return Boolean(envelope) && ['user_message', 'agent_message'].includes(envelope.kind)
    && envelope.source_session_id === parentSessionId;
}
const isToolStep = row => row?.role === 'tool' || Boolean(row?.tool_call) || Array.isArray(row?.tool_calls) && row.tool_calls.length > 0;

// The sidecar sends notes admitted ahead of a helper's prompt just after it (`_guidance_after_prompt`); the transcript
// keeps them before it. The copy is written in the order the source's model saw, so the continuation's prefix is the
// same on the wire (1D limit). Notes drained mid-run, after a tool step, keep their place.
function wireOrder(messages, parentSessionId) {
  let prompt = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { prompt = i; break; }
  }
  if (prompt < 0) return messages;
  let start = prompt;
  while (start > 0 && isParentNote(messages[start - 1], parentSessionId)) start -= 1;
  if (start === prompt || (start > 0 && isToolStep(messages[start - 1]))) return messages;
  return [...messages.slice(0, start), messages[prompt], ...messages.slice(start, prompt), ...messages.slice(prompt + 1)];
}

// The source attempt's copy and its revision, or `{ fresh }` when it cannot be copied.
function seedOf(session, parentSessionId) {
  const rows = Array.isArray(session?.messages) ? session.messages.filter(row => row?.kind !== 'memory_note') : null;
  if (!rows) return { fresh: 'unreadable' };
  if (rows.length > MAX_SEED_MESSAGES) return { fresh: 'too_large' };
  let messages;
  try { messages = structuredClone(wireOrder(rows, parentSessionId)); } catch (_error) { return { fresh: 'unreadable' }; }
  const compactionSnapshot = session.compaction_snapshot ? structuredClone(session.compaction_snapshot) : null;
  const limit = MAX_SEED_BYTES + (session.helper_meta?.fork ? MAX_FORK_BYTES : 0);
  if (Buffer.byteLength(JSON.stringify(messages), 'utf8') > limit) return { fresh: 'too_large' };
  return { messages, compactionSnapshot, contextRevision: sha({ messages, compactionSnapshot }),
    compactionSha256: sha(compactionSnapshot) };
}

function routePart(route) {
  return { provider_id: route?.provider_id ?? null, engine_type: route?.engine_type ?? null,
    configuration_revision: route?.configuration_revision ?? null, resource_class: route?.resource_class ?? null };
}
function modelPart(request, route) {
  const prefs = request?.normalizedPreferences || {};
  return { model: String(request?.runtimePreferredModel || ''), engine: String(route?.engine_type || ''),
    effort: prefs.reasoning_effort ?? null, plan_mode: prefs.plan_mode === true,
    context_preferences: normalizeContextPreferences(prefs.context_preferences) };
}
function authorityPart(authority, fingerprint) {
  return { authority_sha256: sha(normalizeAuthority(authority) || authority || null), fingerprint: fingerprint || null };
}
// Wave 5: which approved version of which specialist, and what it may use (its notes are not part of it).
const specialistPart = record => (record ? { ref: record.ref, sha256: record.sha256, access_sha256: sha({ tools: record.tools,
  skills: record.skills, max_turns: record.max_turns, memory_scope: record.memory?.scope || null }) } : null);
const instructionsPart = request => ({ read_only: request?.runtimeChildReadOnly === true,
  specialist_ref: specialistPart(request?.runtimeHelperSpecialist),
  ...(request?.runtimeChildWrite ? { write: request.runtimeChildWrite } : {}) });
const ATTACHMENTS_SHA256 = sha([]);

// The identity a context would continue under: `{ route, model, authority, instructions }` (parts 2-4).
function contextIdentity({ route, request, authority, fingerprint }) {
  return { route: routePart(route), model: modelPart(request, route), authority: authorityPart(authority, fingerprint),
    instructions: instructionsPart(request) };
}

// Why the source cannot be continued with its transcript, or '' when it can. `owner_stopped` sources qualify for the
// owner only (D12); the policy is applied by the caller.
function sourceFreshReason(summary, work) {
  if (summary.helper_pruned_at || !work) return 'pruned';
  if (work.status === 'completed') return '';
  if (work.status === 'cancelled' && stopReasonOf(work) === 'owner_stopped') return '';
  // An app exit (a quit cancels a running helper; a crash leaves it paused until the start settles it) interrupts it.
  return work.status === 'failed' || INTERRUPTED_BY.has(stopReasonOf(work)) ? 'interrupted' : 'not_committed';
}

// -> the source attempt, after proving it is the latest attempt of a helper of `parentSessionId`; throws a coded
// refusal otherwise. `work` is null when its record is gone or was compacted by terminal retention (then only
// `fresh` is possible).
function readSource({ runtime, sessionStore, parentSessionId, helperSessionId }) {
  if (!validId(helperSessionId)) throw refuse('not_found');
  let summary;
  try { summary = sessionStore.peekSessionSummary?.(helperSessionId) || sessionStore.getSessionSummary(helperSessionId); }
  catch (_error) { summary = null; }
  if (!isHelperSession(summary) || summary.helper_meta?.parent_session_id !== parentSessionId) throw refuse('not_found');
  const chain = attemptOf(summary);
  const readWork = id => { try { return CHILD_WORK_ID_RE.test(id || '') ? runtime.store.get(id) : null; } catch (_error) { return null; } };
  const work = readWork(summary.helper_meta.helper_id);
  if (!chain || (work && work.session_id !== summary.id)) throw refuse('not_found');
  const intact = Boolean(work) && work.input?.kind === 'child_chat' && isHelperRooted(work);
  const siblings = [];
  for (const other of helpersOf(sessionStore, parentSessionId)) {
    const link = attemptOf(other);
    if (link?.helperId === chain.helperId) siblings.push({ summary: other, number: link.number });
  }
  if (siblings.some(row => row.number > chain.number)) throw refuse('not_latest');
  // The runtime index keeps every work's status in memory: no record is read from disk for a sibling.
  const statusOf = id => runtime.store.index?.summaries?.find(entry => entry.work_id === id)?.status ?? readWork(id)?.status;
  for (const row of siblings) {
    const status = statusOf(row.summary.helper_meta.helper_id);
    if (status && !TERMINAL.has(status)) throw refuse('busy');
  }
  if (work && !TERMINAL.has(work.status)) throw refuse('busy');
  if (chain.number >= HELPER_MAX_ATTEMPTS) throw refuse('too_many_attempts');
  // `turnId`: the attempt's own turn, known even from a compacted record. `first`: attempt 1 when it is still listed.
  return { summary, work: intact ? work : null, turnId: work?.turn_id || null, chain, first: siblings.find(row => row.number === 1)?.summary || null };
}

// The source's identity, its seed and whether only `fresh` is possible.
function describeSource({ sessionStore, summary, work }) {
  const fresh = sourceFreshReason(summary, work);
  let session = null;
  if (!fresh) {
    try { session = sessionStore.peekSession?.(summary.id) || sessionStore.getSession(summary.id); } catch (_error) { session = null; }
  }
  const seed = fresh ? { fresh } : seedOf(session, summary.helper_meta.parent_session_id);
  const identity = work ? contextIdentity({ route: work.input.route, request: work.input.request, authority: work.authority,
    fingerprint: work.input.child_run?.authority_fingerprint }) : null;
  return { identity, seed, ownerStopped: stopReasonOf(work) === 'owner_stopped', freshReason: seed.fresh || '' };
}

// `{ outcome: 'exact' | 'changed' | 'fresh', changes, reason }` from the source and a target identity. A target with no
// fingerprint yet (before its context is prepared) compares the authority alone; the publication compares again.
function classify(source, target) {
  if (source.freshReason) return { outcome: 'fresh', reason: source.freshReason, changes: [] };
  // Plan mode is the run mode, which the fingerprint holds: comparing it here keeps the early check honest.
  const sameAuthority = source.identity.authority.authority_sha256 === target.authority.authority_sha256
    && source.identity.model.plan_mode === target.model.plan_mode
    && (target.authority.fingerprint === null || source.identity.authority.fingerprint === target.authority.fingerprint);
  if (!sameAuthority) return { outcome: 'fresh', reason: 'authority_changed', changes: [] };
  const changes = [];
  const was = source.identity;
  if (stableJson(was.route) !== stableJson(target.route)) changes.push('provider');
  if (was.model.model !== target.model.model) changes.push('model');
  if (was.model.effort !== target.model.effort) changes.push('effort');
  if (stableJson(was.model.context_preferences) !== stableJson(target.model.context_preferences)
    || was.model.engine !== target.model.engine) changes.push('settings');
  if (stableJson(was.instructions) !== stableJson(target.instructions)) changes.push('instructions');
  return changes.length ? { outcome: 'changed', changes, reason: '' } : { outcome: 'exact', changes, reason: '' };
}

// The digest an owner confirms for `changed`: both identities and the copied context, so a change to any of them
// after the confirmation is refused as `stale`.
function confirmDigestOf(source, target) {
  return sha({ source: source.identity, revision: source.seed.contextRevision || null, target }).slice(0, 32);
}

// Wave 4: the follow-up of a writing helper goes on in its worktree (or the shared folder). -> `{ kind, takeOver,
// authority }` to continue under, `{ gone: true }` when the worktree is gone or decided, null for a reading helper.
function targetWrite(service, summary, parent) {
  const kind = summary.helper_meta?.write?.kind;
  if (!kind) return null;
  if (!service.helperWorktrees?.offered()) throw Object.assign(new Error('runtime_child_write_disabled'), { code: 'runtime_child_write_disabled' });
  const takeOver = service.helperWorktrees.takeOverOf(summary);
  if (!takeOver) return { kind, gone: true };
  try {
    return { kind, takeOver, authority: takeOver.path ? service.helperWorktrees.authorityOf(parent.authority, takeOver.path) : parent.authority };
  } catch (_error) { return { kind, gone: true }; }
}

// Wave 5: a follow-up runs as the specialist its source ran as, in the version approved now. -> the pick and its
// record, `{ gone: true }` when it is no longer approved or on, null for a helper that ran as none.
function targetSpecialist(service, summary, parent, writes) {
  const pick = summary.helper_meta?.specialist_ref;
  if (!pick) return null;
  try {
    return { pick, record: service.specialists.issue({ pick, parent, chatId: summary.helper_meta.parent_session_id, writes }).record };
  } catch (_error) { return { gone: true }; }
}

// Every other difference `classify` calls `changed`, by name: `[{ key, from, to }]`. A chat preference and the engine show
// both values; the provider's connection settings (an opaque revision) and anything unnamed carry only their key.
function settingChanges(was, now) {
  const rows = [];
  const before = was.model.context_preferences;
  const after = now.model.context_preferences;
  for (const key of Object.keys(DEFAULT_CONTEXT_PREFERENCES)) {
    if (before[key] !== after[key]) rows.push({ key, from: before[key], to: after[key] });
  }
  if (was.model.engine !== now.model.engine) rows.push({ key: 'engine', from: was.model.engine, to: now.model.engine });
  if (was.route.provider_id === now.route.provider_id && (was.route.configuration_revision !== now.route.configuration_revision
    || was.route.resource_class !== now.route.resource_class)) rows.push({ key: 'connection' });
  if (stableJson(was.instructions) !== stableJson(now.instructions)) rows.push({ key: 'instructions' });
  return rows;
}
// What the owner is shown for `changed` (ids and labels only): old and new provider, model and effort, and every other
// changed setting. It is read from the two identities the confirmation digest covers, so the digest confirms exactly it.
function changeSummary(source, target) {
  const side = identity => ({ provider: identity.route.provider_id, engine: identity.route.engine_type,
    model: identity.model.model, effort: identity.model.effort });
  return { from: side(source.identity), to: side(target), settings: settingChanges(source.identity, target) };
}

// A source title fit for the new attempt: control and format characters out, at most 80 code points.
function titleOf(summary) {
  const line = String(summary?.title || '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim() || 'Helper';
  return Array.from(line).slice(0, 80).join('').trim();
}

// The spawn options a continuation asks for so that, where the route allows it, it runs on the source's own model and
// effort: a local route keeps the loaded model (row 257 1F) and an effort is named only when it differs. A model id
// means nothing on another provider, so after a provider change the chat's own model is the target (JB-308).
function resumeOptions(source, parent, { validEffort, validModel }) {
  const options = {};
  const { model, effort } = source.identity.model;
  const sameProvider = source.identity.route.provider_id === parent.route.provider_id;
  if (parent.route.resource_class !== 'local' && sameProvider && model && model !== parent.request.runtimePreferredModel && validModel(model)) {
    options.model = model;
  }
  const parentEffort = parent.request.normalizedPreferences?.reasoning_effort ?? null;
  if (effort !== parentEffort && typeof effort === 'string' && validEffort(effort)) options.effort = effort;
  return options;
}

// Checked inside the publication against the child's prepared context, before its work is submitted. Throws a coded
// refusal when the outcome is not one `allowed` takes, or when it moved since the plan was made.
function verifyPrepared(service, prepared, plan, authorityFingerprint) {
  if (plan.mode === 'fresh') return;
  const target = contextIdentity({ route: prepared.input.route, request: prepared.input.request,
    authority: prepared.authority, fingerprint: authorityFingerprint(service, prepared) });
  const result = classify(plan.source, target);
  if (result.outcome === 'fresh') throw refuse(result.reason);
  if (result.outcome !== plan.mode) throw refuse('stale');
  if (plan.mode === 'changed' && confirmDigestOf(plan.source, { ...target, authority: { ...target.authority, fingerprint: null } })
    !== plan.confirmDigest) throw refuse('stale');
}

// The `continuation` a publication takes: the new attempt's meta, the copy (none for `fresh`) and the check made
// inside the publication on the context the attempt really runs under.
function continuationFor({ service, chain, sourceSessionId, plan, seed, taskChars = null, write = null }) {
  const { authorityFingerprint } = require('./root-run-start');
  return { attempt: { helper_id: chain.helperId, number: chain.number + 1, source_session_id: sourceSessionId, mode: plan.mode,
    ...(taskChars ? { task_chars: taskChars } : {}) },
    seed, verify: prepared => verifyPrepared(service, prepared, plan, authorityFingerprint),
    ...(write ? { write, published: () => service.helperWorktrees.takenOver(sourceSessionId) } : {}) };
}

// Jenny's own resume of a helper of this chat (`helper_batch` spawn `continue_from`, D12): exact only, from a completed
// source, never one the owner stopped. -> `{ options, continuation, chainKey, title }`; throws a coded refusal.
function planModelResume({ runtime, service, parentSessionId, helperSessionId, parent, task }) {
  // Required here, not at the top: runtime-child-publication and helper-batch load this module's neighbours.
  const { childRequest } = require('../backend/runtime-child-publication');
  const { validEffort, validModel } = require('./helper-batch');
  const source = readSource({ runtime, sessionStore: service.sessionStore, parentSessionId, helperSessionId });
  const described = describeSource({ sessionStore: service.sessionStore, summary: source.summary, work: source.work });
  if (described.freshReason) throw refuse(described.freshReason);
  if (described.ownerStopped) throw refuse('owner_stopped');
  const options = resumeOptions(described, parent, { validEffort, validModel });
  const write = targetWrite(service, source.summary, parent);
  if (write?.gone) throw refuse('worktree_gone');
  if (write) options.write = true;
  const specialist = targetSpecialist(service, source.summary, parent, Boolean(write));
  if (specialist?.gone) throw refuse('specialist_gone');
  if (specialist) options.specialist_ref = specialist.pick;
  const target = contextIdentity({ route: parent.route, authority: write?.authority || parent.authority, fingerprint: null,
    request: { ...childRequest(parent, { session_id: source.summary.id }, task, null, options, write?.kind, specialist?.record),
      runtimePreferredEngineType: parent.route.engine_type } });
  const result = classify(described, target);
  if (result.outcome !== 'exact') throw refuse(result.outcome === 'changed' ? 'settings_changed' : result.reason);
  const plan = { mode: 'exact', source: described, confirmDigest: null };
  return { options, chainKey: source.chain.helperId, title: titleOf(source.summary),
    continuation: continuationFor({ service, chain: source.chain, sourceSessionId: source.summary.id, plan,
      seed: described.seed, taskChars: source.summary.helper_meta.attempt?.task_chars, write: write?.takeOver || null }) };
}

module.exports = { FRESH_REASONS, planModelResume, titleOf, changeSummary, classify, confirmDigestOf, contextIdentity,
  continuationFor, describeSource, readSource, refuse, resumeOptions, targetSpecialist, targetWrite,
  verifyPrepared, wireOrder };
