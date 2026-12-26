'use strict';

// Row 257 section 8.2 (completed in Wave 3): finished helper transcripts are bounded per parent chat and per profile.
//
// - Past 32 full transcripts per chat or 128 per profile, the oldest finished helper is pruned, not deleted: the store's
//   pruneHelperTranscript keeps its first task and a compact report, and the helper offers only Start fresh after.
// - Past 256 compact reports per chat or 2,000 per profile, after 90 days idle, or when its parent chat is gone (an
//   orphan), a helper is deleted through the ordinary idle-only session delete, which refuses a helper that is running,
//   parked, waiting on a question or needing attention. A promoted helper is a chat and is never a candidate.
// - Under the storage floor (less than 512 MiB free on the profile volume), each pass also prunes every finished
//   transcript but each chat's newest, and new background helpers and resumes are refused (`createHelperStorageFloor`).
// - A deleted helper leaves its runtime work record behind (the deletion retires only the lineage, and terminal
//   retention never compacts or prunes a child with no lineage), so each pass removes finished helper records whose
//   session is gone, with a helper root none of whose sessions is left.
//
// No journal: every step is one durable store operation guarded by the row's updated_at, and the next pass recomputes
// what is left from the stores, so an interrupted pass simply continues.
const fs = require('fs');
const { CHILD_WORK_ID_RE, isHelperSession } = require('./session-type');
const { helperSummaries } = require('./helper-session-list');
const { isHelperRooted, turnRootsEnabled } = require('../session-runtime/helper-root');
const { lastAnswerText } = require('./session-report-records');
const { TERMINAL } = require('../session-runtime/terminal-retention-contract');

const HELPER_TRANSCRIPTS_PER_PARENT = 32;
const HELPER_TRANSCRIPTS_TOTAL = 128;
const HELPER_REPORTS_PER_PARENT = 256;
const HELPER_REPORTS_TOTAL = 2000;
const HELPER_IDLE_DELETE_MS = 90 * 24 * 60 * 60 * 1000;
const STORAGE_FLOOR_BYTES = 512 * 1024 * 1024;
const STORAGE_CACHE_MS = 30_000;
const PASS_OPERATION_LIMIT = 8;
const PASS_ATTEMPT_LIMIT = 16; // removals tried per pass, refused ones included
const REFUSED_RETRY_MS = 60 * 60 * 1000; // a refused removal waits an hour, so it cannot hold the head of the queue
const MAX_REFUSED = 256;
const PASS_MIN_INTERVAL_MS = 60_000;
const ORPHAN_SCAN_LIMIT = 32; // work records read per pass to find a deleted helper's
const DEFAULT_LIMITS = Object.freeze({ perParent: HELPER_TRANSCRIPTS_PER_PARENT, total: HELPER_TRANSCRIPTS_TOTAL,
  reportsPerParent: HELPER_REPORTS_PER_PARENT, reportsTotal: HELPER_REPORTS_TOTAL, idleMs: HELPER_IDLE_DELETE_MS });

// `summaries` is newest first (the store's order). -> { prune, remove }, each oldest first. `parentExists(id)` says
// whether the parent chat is still there; `lowStorage` prunes every full transcript past each chat's newest.
function planHelperRetention(summaries, { limits = DEFAULT_LIMITS, nowMs = Date.now(), parentExists = () => true,
  lowStorage = false } = {}) {
  const caps = { ...DEFAULT_LIMITS, ...limits };
  const full = { perParent: new Map(), total: 0 };
  const reports = { perParent: new Map(), total: 0 };
  const prune = [];
  const remove = [];
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (!isHelperSession(summary) || typeof summary.id !== 'string') continue;
    // Wave 4: a helper whose worktree still waits for the owner stays whole.
    if (summary.helper_meta?.write?.kind === 'worktree' && !summary.helper_write_state?.outcome) continue;
    const parent = summary.helper_meta?.parent_session_id || '';
    if (!parent || !parentExists(parent) || nowMs - Date.parse(summary.updated_at) > caps.idleMs) {
      remove.push(summary);
      continue;
    }
    const pruned = Boolean(summary.helper_pruned_at);
    const tally = pruned ? reports : full;
    const count = tally.perParent.get(parent) || 0;
    const over = pruned ? count >= caps.reportsPerParent || tally.total >= caps.reportsTotal
      : count >= caps.perParent || tally.total >= caps.total || (lowStorage && count >= 1);
    if (over) {
      (pruned ? remove : prune).push(summary);
      continue;
    }
    tally.perParent.set(parent, count + 1);
    tally.total += 1;
  }
  return { prune: prune.reverse(), remove: remove.reverse() };
}

// The runtime index's in-memory summaries by work id (made once per pass): a status and a turn without a disk read.
function workIndex(service) {
  const summaries = service.sessionRuntime?.store?.index?.summaries;
  return Array.isArray(summaries) ? new Map(summaries.map((entry) => [entry.work_id, entry])) : null;
}
// Whether the helper's runtime work is finished (or its record is gone): only then is its transcript pruned.
function workSettled(service, summary, index) {
  const workId = summary.helper_meta?.helper_id;
  if (!workId) return true;
  if (index) return !index.has(workId) || TERMINAL.has(index.get(workId).status);
  try {
    const work = service.sessionRuntime?.store?.get(workId);
    return !work || TERMINAL.has(work.status);
  } catch { return false; }
}

// Finished helper records whose session is gone, found from the stores alone, so one an app exit left between a
// deletion and this cleanup is found again. The lineage goes first (normally the deletion already retired it): a root
// with another helper's session, or with work that is not settled, stays and so do its records. A child of an approved
// run is left to terminal retention, which prunes a run's whole tree with its budget. `after`: the submission sequence
// the last pass stopped at. -> { removed, roots, after }.
function removeOrphanedWork(service, after = 0) {
  const runtime = service.sessionRuntime;
  const store = service.sessionStore;
  const lineage = runtime?.lineageStore;
  const none = { removed: 0, roots: 0, after: 0 };
  // A store that could not load every chat, or whose deletion is not on disk yet, proves no deletion.
  if (!lineage || lineage.readOnly || runtime.store.readOnly || store.hasNewerSchema() || store.hasPendingWrites()) return none;
  const orphans = runtime.store.index.summaries.filter((row) => row.submission_sequence > after && TERMINAL.has(row.status)
    && CHILD_WORK_ID_RE.test(row.work_id) && !store.peekSessionSummary(row.session_id))
    .sort((left, right) => left.submission_sequence - right.submission_sequence);
  const batch = orphans.slice(0, ORPHAN_SCAN_LIMIT);
  const removable = [];
  let roots = 0;
  for (const row of batch) {
    const work = runtime.store.get(row.work_id);
    const rootId = work?.input?.child_run?.root_run_id;
    if (!isHelperRooted(work) || !runtime._lineageWorkSettled(row.work_id)) continue;
    if (lineage.rootIds.has(rootId)) {
      if (lineage.get(rootId).children.some((child) => store.peekSessionSummary(child.session_id))
        || !lineage.retireRoot(rootId, (id) => runtime._lineageWorkSettled(id))) continue;
      roots += 1;
    }
    // A helper that asked for approval left some. One that cannot go now keeps its record: a later pass takes both.
    try { runtime.checkpointStore.discardWorkCheckpoints(row.work_id); } catch { continue; }
    removable.push(row.work_id);
  }
  if (removable.length) runtime.store.pruneWorkIds(removable, { canDropDetail: () => true });
  return { removed: removable.length, roots, after: orphans.length > batch.length ? batch.at(-1).submission_sequence : 0 };
}

// The storage floor: true while the profile volume has less than 512 MiB free. statfs is read at most every 30 s; a
// volume that cannot be read is not low (the floor refuses only on evidence).
function createHelperStorageFloor(directory, { statfs = fs.statfsSync, now = Date.now, floorBytes = STORAGE_FLOOR_BYTES } = {}) {
  let checkedAt = -Infinity;
  let low = false;
  return {
    isLow() {
      if (now() - checkedAt < STORAGE_CACHE_MS) return low;
      checkedAt = now();
      try {
        const info = statfs(directory);
        const free = Number(info?.bavail) * Number(info?.bsize);
        low = Number.isFinite(free) && free < floorBytes;
      } catch { low = false; }
      return low;
    },
  };
}

function createHelperSessionRetention(service, { now = Date.now, deleteSession = null, limits } = {}) {
  let running = false;
  let lastPassAt = -Infinity;
  let orphansAfter = 0;
  const refusedUntil = new Map(); // helper session id -> time its removal may be tried again
  const refused = (id) => {
    const until = refusedUntil.get(id);
    if (until === undefined) return false;
    if (until > now()) return true;
    refusedUntil.delete(id);
    return false;
  };
  const log = (level, event, details) => { try { service._emitServiceLog?.(level, event, details); } catch { /* diagnostics */ } };
  async function pass(store, remove) {
    const counts = { pruned: 0, deleted: 0, records: 0, roots: 0 };
    // JB-325: the same rule as removeOrphanedWork. A store that did not load every chat, or has writes still to
    // land, cannot show that a parent is gone, so no helper is removed as an orphan in this pass.
    const provesDeletion = !store.hasNewerSchema() && !store.hasPendingWrites();
    const plan = planHelperRetention(helperSummaries(store), { limits, nowMs: now(),
      lowStorage: service.helperStorage?.isLow?.() === true,
      parentExists: (id) => { try { return !provesDeletion || Boolean(store.peekSessionSummary(id)); } catch { return true; } } });
    // Removals and prunes each have their own budget; a refused removal is tried again only after an hour.
    let attempts = PASS_ATTEMPT_LIMIT;
    for (const summary of plan.remove) {
      if (counts.deleted >= PASS_OPERATION_LIMIT || attempts <= 0) break;
      if (refused(summary.id)) continue;
      attempts -= 1;
      const result = await remove(service, summary.id, { onlyIfIdle: true, expectedUpdatedAt: summary.updated_at });
      if (result?.deleted === true) counts.deleted += 1;
      else if (refusedUntil.size < MAX_REFUSED) refusedUntil.set(summary.id, now() + REFUSED_RETRY_MS);
    }
    const index = plan.prune.length ? workIndex(service) : null;
    for (const summary of plan.prune) {
      if (counts.pruned >= PASS_OPERATION_LIMIT) break;
      if (!workSettled(service, summary, index)) continue;
      // The store reads the transcript once and keeps its first task and this attempt's own answer (at most 4,000 characters).
      if (store.pruneHelperTranscript?.(summary.id, { expectedUpdatedAt: summary.updated_at,
        turnId: index?.get(summary.helper_meta?.helper_id)?.turn_id, report: lastAnswerText })) counts.pruned += 1;
      await new Promise((resolve) => { setImmediate(resolve); }); // one durable write per turn of the event loop
    }
    ({ removed: counts.records, roots: counts.roots, after: orphansAfter } = removeOrphanedWork(service, orphansAfter));
    return counts;
  }
  return async function pruneHelperSessions() {
    if (running || !turnRootsEnabled(service)) return 0;
    if (now() - lastPassAt < PASS_MIN_INTERVAL_MS) return 0;
    running = true;
    lastPassAt = now();
    let counts = { pruned: 0, deleted: 0, records: 0, roots: 0 };
    try {
      counts = await pass(service.sessionStore, deleteSession || require('./backend-session-delete-lifecycle').deleteSessionWithQuiescence);
    } catch (error) {
      log('WARN', 'lifecycle.helper_retention_deferred', { reason: error?.code || 'retention_unavailable' });
    } finally { running = false; }
    if (counts.pruned || counts.deleted || counts.records) log('INFO', 'lifecycle.helper_sessions_pruned', counts);
    return counts.pruned + counts.deleted;
  };
}

module.exports = { HELPER_REPORTS_PER_PARENT, HELPER_REPORTS_TOTAL, HELPER_TRANSCRIPTS_PER_PARENT, HELPER_TRANSCRIPTS_TOTAL,
  HELPER_IDLE_DELETE_MS, STORAGE_FLOOR_BYTES, createHelperSessionRetention, createHelperStorageFloor,
  planHelperRetention, removeOrphanedWork };
