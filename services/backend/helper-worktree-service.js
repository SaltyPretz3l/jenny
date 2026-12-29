'use strict';

// Row 257 Wave 4: where a writing helper writes, and what becomes of its worktree.
//
// A writing helper of a Git project works in a worktree this service issues before the helper is published; the write
// that creates its session binds it (`worktree_path`, `helper_meta.write`). Anything else writes in the project folder
// itself (`shared`, D8), after the owner's confirmation. `helper_write_state` on the session keeps the outcome:
//   outcome null, files null    the helper has not been settled yet
//   outcome null, files n       its edits wait for the owner (`needs_attention`)
//   unchanged | merged | kept | discarded | taken_over | missing    over
// Settling removes only a worktree with nothing in it. Edits are lost only by Discard or by deleting the chat with
// "Discard edits", both confirmed by the owner. The outcome is written before a worktree is removed, and the start-up
// pass retries a removal only while the worktree still holds nothing. Logs carry ids and reasons, never paths or text.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runGit } = require('../git-runner');
const { createCheckoutGitExec } = require('../workspace-git-neutralize');
const { helperCommandsOn } = require('../session-runtime/helper-commands');
const { TERMINAL } = require('../session-runtime/terminal-retention-contract');
const { COMMIT_RE, ReviewError, copyState, git, inspectWorktree, mergeWorktree, onBranch, previewMerge, reviewWorktree } = require('./helper-worktree-review');
const { HELPER_BRANCH_RE, MAX_KEPT_HELPER_WORKTREES, MAX_LIVE_HELPER_WORKTREES } = require('./helper-worktree-authority');
const { startTypedEdits } = require('./helper-typed-edits');
const { helperSummaries, helpersOf } = require('./helper-session-list');
const { isHelperSession } = require('./session-type');
const { resolveGitCommonDirSync, verifyLinkedWorktreeSync } = require('../worktree-git-link');
const { workspaceRootId } = require('../workspace-root-identity');
const { comparableRealPath, normalizeComparablePath } = require('../worktree-path-policy');
const { hasClosedKeys } = require('./subagent-control-helpers');
const { parkedApprovalsEnabled } = require('./parked-approval-gate');

const HELPER_SESSION_RE = /^sess_child_[0-9a-f]{64}$/u;
const REQUEST_KEYS = new Set(['sessionId', 'helperSessionId']);
// Taking a worktree back starts no program the repository names: not for the files `reset` writes, the `status` that
// `worktree remove` runs itself, or the hooks a deleted branch calls (JB-426, JB-501). What it writes goes, so no LFS.
const neutralGit = createCheckoutGitExec(runGit, { ownerLfs: false });
async function clear(root, args, options = {}) {
  const result = await neutralGit(root, args, options);
  if (!result.success) throw new ReviewError('git_failed', { message: result.message });
}
// What an install leaves: folders past Windows' 260 characters, and more files than Git's usual 30 seconds delete.
const LONG_PATHS = ['-c', 'core.longpaths=true'];
const CLEAN_OPTIONS = { timeoutMs: 10 * 60_000 };
const MAX_MERGED_RECORDS = 256;
const TYPED_EDITS = new Set(['write_file', 'edit_file']);
const COPIES_READ_MS = 4000; // the branch menu waits this long for what is in the copies; a slower one shows without a delete
const DISCARD_KEYS = new Set(['sessionId', 'helperSessionId', 'confirmed']);
const MERGE_KEYS = new Set(['sessionId', 'helperSessionId', 'reviewed', 'confirmedUnseen']); // `reviewed`: the review's `merge.digest`

const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });
const coded = (code) => Object.assign(new Error(code), { code });
const writeOf = (summary) => (isHelperSession(summary) ? summary.helper_meta?.write || null : null);
// The files a transcript's finished edits, deletes and moves name; `pathsCut` when one names none.
function changedFiles(messages) {
  const paths = new Set();
  let pathsCut = false;
  for (const { tool_result: result } of messages) {
    if (!result || !(TYPED_EDITS.has(result.tool_name) || ['delete_file', 'move_file'].includes(result.tool_name))) continue;
    // A move can stop half way: each entry says whether it moved, whatever the call's own outcome.
    const moves = result.tool_name === 'move_file' ? result.metadata?.moves : null;
    const named = Array.isArray(moves) ? moves.filter((move) => move?.status === 'moved').flatMap((move) => [move.source, move.destination])
      : result.is_error === true ? [] : [result.metadata?.path];
    for (const file of named) {
      if (typeof file === 'string' && file) paths.add(file.replace(/\\/gu, '/'));
      else pathsCut = true;
    }
  }
  return { paths: [...paths], pathsCut };
}
const slug = (title) => String(title || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-')
  .replace(/^-+|-+$/gu, '').slice(0, 32).replace(/-+$/u, '') || 'helper';

/** Settings > Chat > Helpers "Let helpers edit files". On unless turned off; unreadable settings read as off. */
function helpersMayWrite(service) {
  try { return service?.configService?.getChatUiState?.()?.helpersWrite !== false; } catch { return false; }
}

function createHelperWorktrees(service) {
  const busy = new Map(); // worktree id -> the promise of the one operation on it
  const issuing = new Map(); // parent chat id -> worktrees being created for it
  const claimed = new Set(); // worktree ids a follow-up is taking over right now
  const making = new Set(); // helper sessions whose worktree exists before they do
  let fresh = new Set(); // helper sessions given a worktree before the start-up pass ended; it leaves those alone
  const store = () => service.sessionStore;
  const worktrees = () => (service.hostMode === 'server' ? null : service.worktreeService || null);
  const log = (level, event, details) => { try { service._emitServiceLog?.(level, event, details); } catch { /* diagnostics */ } };
  const peek = (id) => { try { return store().peekSessionSummary(id); } catch { return null; } };
  const changed = (summary) => {
    service.chatProposals?.helperWorktreeChanged?.(summary.helper_meta.parent_session_id); // the chat's merge card follows
    try {
      service.subagentControl?.noteHelperWorktree?.({ kind: 'helper_worktree', sessionId: summary.helper_meta.parent_session_id, helperSessionId: summary.id });
    } catch { /* advisory */ }
  };
  // `enabled`: a helper that already writes may go on. `offered`: a new one may start (the owner's Settings switch too).
  const enabled = () => service.hostMode !== 'server' && service.featureFlags?.subagent_unified_runtime === true
    && service.featureFlags.subagent_write_helpers === true;
  // A helper's request for approval can only reach the owner parked, so without parking none starts.
  const offered = () => enabled() && helpersMayWrite(service) && parkedApprovalsEnabled(service);

  // One operation at a time per worktree: a settle, a merge and a delete never overlap.
  async function exclusive(id, operation) {
    while (busy.has(id)) await busy.get(id).catch(() => {});
    const promise = Promise.resolve().then(operation);
    busy.set(id, promise);
    try { return await promise; } finally { if (busy.get(id) === promise) busy.delete(id); }
  }

  // ---------- plan and issue ----------

  /** 'worktree' or 'shared' for a helper of this turn; throws a coded refusal when the turn may not write. */
  function plan(context) {
    if (!offered()) throw coded('runtime_child_write_disabled');
    const { trusted, authority } = context;
    if (trusted.readOnly !== false || trusted.mode === 'plan' || trusted.handoffPreparation) throw coded('runtime_child_write_mode');
    if (!authority.root_path) throw coded('runtime_child_write_no_folder');
    return worktrees() && resolveGitCommonDirSync(authority.root_path).ok ? 'worktree' : 'shared';
  }

  // `plan` with the one fact that needs git: a repository without a commit has nothing to branch from.
  async function planned(context) {
    if (plan(context) === 'shared') return 'shared';
    try { return COMMIT_RE.test(await headOf(context.authority.root_path)) ? 'worktree' : 'shared'; } catch { return 'shared'; }
  }
  const headOf = async (root) => (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();

  const isLive = (summary) => {
    const work = workOf(summary);
    return Boolean(work) && !TERMINAL.has(work.status);
  };
  function workOf(summary) {
    try {
      const work = service.sessionRuntime?.store?.get(summary.helper_meta.helper_id);
      return work?.session_id === summary.id ? work : null;
    } catch { return null; }
  }

  // The rule of one checkout: at most 3 live worktrees per chat and 9 that wait in the repository. `issuing` already
  // counts the caller, so launches made together cannot all pass.
  async function assertRoom(parentSessionId, root) {
    const live = helpersOf(store(), parentSessionId)
      .filter((summary) => writeOf(summary)?.kind === 'worktree' && isLive(summary)).length;
    if (live + issuing.get(parentSessionId) > MAX_LIVE_HELPER_WORKTREES) throw coded('runtime_child_write_capacity');
    const listed = await worktrees().listWorktrees({ workspaceRoot: root });
    const kept = (listed?.worktrees || []).filter((row) => row.status === 'available' && HELPER_BRANCH_RE.test(String(row.branch || '')));
    if (kept.length >= MAX_KEPT_HELPER_WORKTREES) throw coded('runtime_child_write_backlog');
  }

  function authorityOf(parentAuthority, worktreePath) {
    const verified = verifyLinkedWorktreeSync(parentAuthority.root_path, worktreePath);
    if (!verified.ok || verified.isPrimary) throw coded('runtime_child_write_unavailable');
    return { project_id: parentAuthority.project_id, root_path: verified.worktreeRoot, root_id: workspaceRootId(verified.worktreeRoot),
      root_revision: parentAuthority.root_revision, device_id: verified.device_id, inode: verified.inode };
  }

  /**
   * What a write helper is published with: `{ write, path, authority }`. `write` goes into its lineage, `authority` is
   * the only one its grant may name. A worktree is made from the parent folder's own HEAD; nothing uncommitted is copied.
   */
  async function issue({ context, sessionId, parentSessionId, title, takeOver = null }) {
    const kind = plan(context);
    const parent = context.authority;
    const shared = { write: { kind: 'shared' }, path: null, authority: parent, issued: false };
    if (takeOver && kind !== takeOver.write.kind) throw coded('runtime_child_write_unavailable');
    if (kind === 'shared') return shared;
    if (takeOver) return claim(takeOver, parent);
    let base;
    try { base = await headOf(parent.root_path); } catch { return shared; } // no commit yet
    if (!COMMIT_RE.test(base)) throw coded('runtime_child_write_unavailable');
    issuing.set(parentSessionId, (issuing.get(parentSessionId) || 0) + 1);
    fresh?.add(sessionId);
    making.add(sessionId);
    let entry = null;
    try {
      await assertRoom(parentSessionId, parent.root_path);
      const dirty = (await git(parent.root_path, ['status', '--porcelain', '--untracked-files=normal', '--', ':(exclude).jenny'])).trim() !== '';
      const name = `${slug(title)}-${crypto.randomBytes(4).toString('hex')}`;
      const created = await worktrees().createWorktree({ workspaceRoot: parent.root_path, name, branch: `jenny-helper/${name}`,
        baseRef: base, owner: { session_id: sessionId } });
      if (!created?.success) {
        entry = created?.worktree || null; // made, but its registry row was not written: taken back below
        log('WARN', 'helper_worktree.create_failed', { sessionId, reason: String(created?.reason || 'unknown').slice(0, 80) });
        throw coded('runtime_child_write_unavailable');
      }
      entry = created.worktree;
      startTypedEdits(entry.worktree_path);
      return { write: { kind: 'worktree', worktree_id: entry.id, branch: entry.branch, base_commit: base, parent_dirty: dirty,
        ...(helperCommandsOn(service) ? { commands: true } : {}) },
        path: entry.worktree_path, authority: authorityOf(parent, entry.worktree_path), issued: true };
    } catch (error) {
      if (entry) await removeUnpublished(entry, base).catch(() => {});
      making.delete(sessionId);
      throw error instanceof ReviewError ? coded('runtime_child_write_unavailable') : error;
    } finally {
      const left = issuing.get(parentSessionId) - 1;
      if (left > 0) issuing.set(parentSessionId, left); else issuing.delete(parentSessionId);
    }
  }

  // A follow-up takes the worktree over: from here on nobody decides about the edits as the source's. `source` is null
  // when a publication is retried: its session exists and `successorOf` finds it.
  function claim({ write, path, source }, parent) {
    return exclusive(write.worktree_id, async () => {
      if (source && (claimed.has(write.worktree_id) || !waits(peek(source)))) throw coded('runtime_child_write_unavailable');
      const authority = authorityOf(parent, path);
      if (source) claimed.add(write.worktree_id);
      return { write: { ...write }, path, authority, issued: false };
    });
  }

  /** Takes back a worktree whose helper was never published, or gives one a follow-up claimed back to its source. */
  async function release(issued) {
    if (issued?.issued !== true) { claimed.delete(issued?.write.worktree_id); return; }
    const entry = entryOf(issued.write);
    making.delete(entry?.owner?.session_id);
    if (entry) await exclusive(entry.id, () => removeIfUnchanged({ base: issued.write.base_commit, entry })).catch(() => {});
  }

  // ---------- the worktree behind a helper ----------

  // The registry row of an issued worktree while it is still the one that was issued, else null.
  function entryOf(write) {
    if (write?.kind !== 'worktree') return null;
    let rows;
    try { rows = worktrees()?._registryService?.listAll?.() || []; } catch { return null; }
    const entry = rows.find((row) => row.id === write.worktree_id);
    if (!entry || entry.branch !== write.branch || !HELPER_BRANCH_RE.test(entry.branch)) return null;
    const verified = verifyLinkedWorktreeSync(entry.repository_root, entry.worktree_path);
    return verified.ok && !verified.isPrimary ? entry : null;
  }

  // Removes a verified worktree and its branch. Without `force` one that holds anything but ignored files is refused; the
  // caller has just looked (`inspectWorktree`), so those are a command's leftovers.
  async function remove(entry, base, force) {
    const at = entry.worktree_path;
    if (force) {
      // By name, never through HEAD: a branch the owner checked out here meanwhile keeps its commits (JB-598).
      await clear(at, ['update-ref', `refs/heads/${entry.branch}`, base]);
      await clear(at, ['reset', '--hard', '--quiet']);
      await clear(at, [...LONG_PATHS, 'clean', '-ffdxq'], CLEAN_OPTIONS);
    } else {
      await clear(at, ['clean', '-ffdxq', '--', '.jenny']); // the app's own state for the helper
      await clear(at, [...LONG_PATHS, 'clean', '-ffdXq'], CLEAN_OPTIONS);
    }
    const removed = await worktrees().deleteWorktree({ workspaceRoot: entry.repository_root, worktreeId: entry.id });
    if (removed?.success !== true) {
      log('WARN', 'helper_worktree.remove_failed', { worktreeId: entry.id, reason: String(removed?.reason || 'unknown').slice(0, 80) });
      return false;
    }
    const branch = await neutralGit(entry.repository_root, ['branch', '-D', '--', entry.branch]);
    if (!branch.success) log('WARN', 'helper_worktree.branch_remove_failed', { worktreeId: entry.id });
    return true;
  }
  // One just made for a helper that will not start: also when its registry row is missing, which `remove` needs.
  async function removeUnpublished(entry, base) {
    if (entryOf({ kind: 'worktree', worktree_id: entry.id, branch: entry.branch })) { await removeIfUnchanged({ base, entry }); return; }
    if ((await neutralGit(entry.repository_root, ['worktree', 'remove', '--', entry.worktree_path], { configRoot: entry.worktree_path })).success) {
      await neutralGit(entry.repository_root, ['branch', '-d', '--', entry.branch]);
    }
  }
  async function removeIfUnchanged({ base, entry }) {
    return (await inspectWorktree(entry.worktree_path, base)).changed ? false : remove(entry, base, false);
  }

  // Durably records an outcome (or that edits wait). -> whether it stuck.
  function record(summary, patch) {
    const result = store().setHelperWriteState?.(summary.id, patch);
    if (result) changed(summary);
    return Boolean(result);
  }

  // ---------- settle ----------

  async function settleNow(helperSessionId) {
    const summary = peek(helperSessionId);
    const write = writeOf(summary);
    if (write?.kind !== 'worktree' || summary.helper_write_state?.outcome || isLive(summary)) return;
    const entry = entryOf(write);
    if (!entry) {
      // Gone only when its registry row or its folder is: an unreadable registry throws and the edits go on waiting.
      const row = worktrees()._registryService.listAll().find((item) => item.id === write.worktree_id);
      // JB-346: with the folder around it gone too, the drive or share may only be away, so the edits go on waiting.
      const there = (at) => fs.promises.access(at).then(() => true, () => false); // a share that is away can take seconds
      if (!row || (!await there(row.worktree_path) && await there(path.dirname(row.worktree_path)))) record(summary, { outcome: 'missing' });
      return;
    }
    if (successorOf(summary)) { record(summary, { outcome: 'taken_over' }); return; } // the exit came between the two writes
    if (Number.isInteger(summary.helper_write_state?.files)) return; // already known to wait
    const found = await inspectWorktree(entry.worktree_path, write.base_commit);
    if (found.changed) { record(summary, { files: found.files }); return; }
    if (record(summary, { outcome: 'unchanged', files: 0 })) await remove(entry, write.base_commit, false);
  }
  /** After a writing helper ended: removes an unchanged worktree, else leaves its edits for the owner. Never throws. */
  async function settle(helperSessionId) {
    making.delete(helperSessionId);
    const write = writeOf(peek(helperSessionId));
    if (write?.kind !== 'worktree') return;
    try { await exclusive(write.worktree_id, () => settleNow(helperSessionId)); }
    catch (error) {
      // Its state cannot be read: it stays, and reads as waiting for the owner.
      log('WARN', 'helper_worktree.settle_failed', { helperSessionId, reason: String(error?.reason || error?.code || 'error').slice(0, 80) });
    }
  }

  /** At start: settles helpers an exit cut short, and removes empty worktrees no helper names. Never throws. */
  async function reconcile() {
    try {
      const summaries = helperSummaries(store()).filter((summary) => writeOf(summary)?.kind === 'worktree');
      const named = new Set();
      for (const summary of summaries) {
        const { outcome } = summary.helper_write_state || {};
        named.add(summary.helper_meta.write.worktree_id);
        if (!outcome) await settle(summary.id);
        else if (['unchanged', 'merged', 'discarded'].includes(outcome)) await removeLeftover(summary.helper_meta.write, outcome !== 'unchanged');
      }
      for (const row of worktrees()?._registryService?.listAll?.() || []) {
        const owner = row.owner?.session_id || '';
        if (named.has(row.id) || !HELPER_SESSION_RE.test(owner) || fresh.has(owner) || peek(owner)) continue;
        await removeLeftover({ kind: 'worktree', worktree_id: row.id, branch: row.branch, base_commit: row.base_ref });
      }
    } catch (error) {
      log('WARN', 'helper_worktree.reconcile_failed', { reason: String(error?.code || error?.reason || 'error').slice(0, 80) });
    } finally { fresh = null; }
  }
  // `decided`: the owner merged or discarded these edits and only the removal failed, so they go. Else only an empty one does.
  async function removeLeftover(write, decided = false) {
    const entry = COMMIT_RE.test(write.base_commit) ? entryOf(write) : null;
    if (!entry) return;
    try { await exclusive(entry.id, () => (decided ? remove(entry, write.base_commit, true) : removeIfUnchanged({ base: write.base_commit, entry }))); }
    catch { log('WARN', 'helper_worktree.leftover_kept', { worktreeId: entry.id }); }
  }

  // ---------- what the owner sees and decides ----------

  /** The helper's write state for a list row, or null for a helper that reads only. */
  function describe(summary) {
    const write = writeOf(summary);
    if (!write) return null;
    const state = summary.helper_write_state || {};
    const live = isLive(summary);
    return { kind: write.kind, branch: write.branch || '', parentDirty: write.parent_dirty === true,
      confirmed: Boolean(state.confirmed_at), files: state.files ?? null, outcome: state.outcome || '',
      needsAttention: write.kind === 'worktree' && !state.outcome && !live, ...writtenPaths(summary, live) };
  }
  // What a merge wrote is left out of the summary, so it is read from the record, once: a merged record does not
  // change, and the store reads it from disk each time. An older record has none.
  const mergedRecords = new Map(); // helper session id -> { paths, pathsCut }
  function mergedPaths(helperSessionId) {
    const kept = mergedRecords.get(helperSessionId);
    if (kept) return { ...kept };
    let state = null;
    try { state = store().peekSession(helperSessionId)?.helper_write_state; } catch { /* unknown */ }
    if (state?.outcome !== 'merged' || !Array.isArray(state.paths)) return {};
    if (mergedRecords.size >= MAX_MERGED_RECORDS) mergedRecords.delete(mergedRecords.keys().next().value);
    mergedRecords.set(helperSessionId, Object.freeze({ paths: Object.freeze([...state.paths]), pathsCut: state.paths_cut === true }));
    return { ...mergedRecords.get(helperSessionId) };
  }
  // A helper that edits the project folder itself: the files its own finished edits name. Read again after it moved on.
  const sharedRecords = new Map(); // helper session id -> { at, paths, pathsCut }
  function sharedPaths(summary, live) {
    const kept = sharedRecords.get(summary.id);
    if (kept?.at === summary.updated_at && !live) return { paths: [...kept.paths], pathsCut: kept.pathsCut };
    let messages = null;
    try { if (!summary.helper_pruned_at) messages = store().peekSession(summary.id)?.messages; } catch { /* unknown */ }
    if (!Array.isArray(messages)) return { paths: [], pathsCut: true };
    const found = changedFiles(messages);
    if (sharedRecords.size >= MAX_MERGED_RECORDS) sharedRecords.delete(sharedRecords.keys().next().value);
    sharedRecords.set(summary.id, { at: summary.updated_at, ...found });
    return { ...found, paths: [...found.paths] };
  }
  /** What a helper wrote in the project folder: `{ paths, pathsCut }`, or {} when it wrote nothing or it is not known. */
  function writtenPaths(summary, live) {
    if (summary.helper_write_state?.outcome === 'merged') return mergedPaths(summary.id);
    return writeOf(summary)?.kind === 'shared' && summary.helper_write_state?.confirmed_at ? sharedPaths(summary, live) : {};
  }
  /** Before a helper's session is deleted: its files, to be kept on its chat afterwards, or null for none. */
  function leaves(sessionId) {
    const summary = peek(sessionId);
    if (summary?.promoted_from) {
      // Opened as a chat since: what it wrote as a helper is not known any more, unless its work says it only read.
      const work = service.sessionRuntime?.store?.get(summary.promoted_from.helper_id);
      return work && !work.input?.request?.runtimeChildWrite ? null : { chatId: summary.promoted_from.origin_session_id, paths: [], pathsCut: true };
    }
    if (!isHelperSession(summary)) return null;
    const merged = summary.helper_write_state?.outcome === 'merged';
    const wrote = writtenPaths(summary, isLive(summary));
    if (!merged && !wrote.paths) return null;
    return { chatId: summary.helper_meta?.parent_session_id || '', paths: wrote.paths || [], pathsCut: !wrote.paths || wrote.pathsCut === true };
  }
  const waits = (summary) => writeOf(summary)?.kind === 'worktree' && !summary.helper_write_state?.outcome;
  // The later attempt that works in this helper's worktree, or undefined.
  function successorOf(summary) {
    const attempt = (item) => item.helper_meta.attempt?.number || 1;
    return helpersOf(store(), summary.helper_meta.parent_session_id).find((other) => other.id !== summary.id
      && writeOf(other)?.worktree_id === summary.helper_meta.write.worktree_id && attempt(other) > attempt(summary));
  }
  /** The worktrees a delete of this chat (or of one helper) would leave behind or drop. */
  function waitingFor(sessionId) {
    const own = peek(sessionId);
    return (isHelperSession(own) ? [own] : helpersOf(store(), sessionId)).filter(waits).map((summary) => ({
      helperSessionId: summary.id, title: String(summary.title || '').slice(0, 120), branch: summary.helper_meta.write.branch,
      path: entryOf(summary.helper_meta.write)?.worktree_path || '', files: summary.helper_write_state?.files ?? null, live: isLive(summary) }));
  }

  // -> { summary, write, entry } or { refusal }.
  function target(raw, keys) {
    if (!hasClosedKeys(raw, keys) || typeof raw.sessionId !== 'string' || typeof raw.helperSessionId !== 'string') return { refusal: refuse('invalid') };
    if (service.hostMode === 'server') return { refusal: refuse('disabled') };
    const summary = peek(raw.helperSessionId);
    const write = writeOf(summary);
    if (!write || summary.helper_meta.parent_session_id !== raw.sessionId) return { refusal: refuse('not_found') };
    if (write.kind !== 'worktree') return { refusal: refuse('shared_folder') };
    if (summary.helper_write_state?.outcome) return { refusal: refuse('already_settled', { outcome: summary.helper_write_state.outcome }) };
    if (claimed.has(write.worktree_id) || successorOf(summary)) return { refusal: refuse('already_settled', { outcome: 'taken_over' }) };
    const entry = entryOf(write);
    return entry ? { summary, write, entry } : { summary, refusal: refuse('worktree_missing') };
  }
  // The parent chat's folder now, when it is a checkout of the worktree's own repository.
  function projectRoot(summary, entry) {
    let authority;
    try { authority = service.projectAuthority.captureSession(summary.helper_meta.parent_session_id); } catch { return null; }
    if (!authority?.root_path) return null;
    const verified = verifyLinkedWorktreeSync(authority.root_path, entry.worktree_path);
    return verified.ok && !verified.isPrimary ? authority.root_path : null;
  }
  async function guarded(name, raw, keys, { allowLive = false } = {}, operation) {
    const first = target(raw, keys);
    if (first.refusal) return first.refusal;
    return exclusive(first.entry.id, async () => {
      const found = target(raw, keys); // again: an operation this one waited for may have settled it
      if (found.refusal) return found.refusal;
      if (!allowLive && isLive(found.summary)) return refuse('still_running');
      try { return await operation(found); }
      catch (error) {
        if (!(error instanceof ReviewError)) throw error;
        log('WARN', 'helper_worktree.operation_refused', { operation: name, helperSessionId: found.summary.id, reason: error.reason });
        const { conflicts, diverged, path, paths } = error.extra;
        return refuse(error.reason, { ...(conflicts ? { conflicts, diverged } : {}), ...(path ? { path } : {}), ...(paths ? { paths } : {}) });
      }
    });
  }

  /** The worktree's edits (live or final) and, once the helper ended, how they would merge. */
  const review = (raw) => guarded('review', raw, REQUEST_KEYS, { allowLive: true }, async ({ summary, write, entry }) => {
    const live = isLive(summary);
    const found = await reviewWorktree(entry.worktree_path, write.base_commit);
    const { changes, left: _left, ...edits } = found; // `merge.unseen` says it
    const root = live ? null : projectRoot(summary, entry);
    let merge = null;
    if (!live) {
      if (!root) merge = { ready: false, reason: 'project_unavailable' };
      else {
        try {
          const preview = await previewMerge(root, entry.worktree_path, found);
          merge = { ready: preview.files > 0 && !preview.conflicts.length, diverged: preview.diverged, conflicts: preview.conflicts,
            digest: preview.digest, unseen: preview.unseen,
            reason: preview.conflicts.length ? 'conflict' : preview.files === 0 && changes.length ? 'mode_only' : '' };
        } catch (error) {
          if (!(error instanceof ReviewError)) throw error;
          merge = { ready: false, reason: error.reason };
        }
      }
    }
    return { ok: true, live, branch: write.branch, parentDirty: write.parent_dirty === true, ...edits, merge };
  });
  /** Applies the edits the owner reviewed to the project folder, all or none, then removes the worktree. */
  const merge = (raw) => guarded('merge', raw, MERGE_KEYS, {}, async ({ summary, write, entry }) => {
    const root = projectRoot(summary, entry);
    if (!root) return refuse('project_unavailable');
    const result = await mergeWorktree(root, entry.worktree_path, write.base_commit,
      { digest: raw.reviewed, acceptUnseen: raw.confirmedUnseen === true });
    // No tool wrote these files, so the chat's Changes list would keep its last reading.
    try { service.chatWorkspace?.notifyWorktreeChanged?.(summary.helper_meta.parent_session_id); } catch { /* advisory */ }
    if (!record(summary, { outcome: 'merged', files: result.files, paths: result.paths })) return refuse('not_recorded');
    const removed = await remove(entry, write.base_commit, true).catch(() => false);
    log('INFO', 'helper_worktree.merged', { helperSessionId: summary.id, files: result.files, diverged: result.diverged.length });
    return { ok: true, files: result.files, diverged: result.diverged, removed };
  });
  /** Leaves the worktree and its branch to the owner as an ordinary worktree. */
  const keep = (raw) => guarded('keep', raw, REQUEST_KEYS, {}, async ({ summary, entry }) => (
    record(summary, { outcome: 'kept' }) ? { ok: true, branch: entry.branch } : refuse('not_recorded')));
  /** Drops the edits, the worktree and its branch. The owner confirmed. */
  const discard = (raw) => {
    // Its copy cannot be reached: the owner stops waiting for it, and nothing on disk is touched.
    const gone = target(raw, DISCARD_KEYS);
    if (gone.refusal?.reason === 'worktree_missing' && raw.confirmed === true && !isLive(gone.summary)) {
      return Promise.resolve(record(gone.summary, { outcome: 'missing' }) ? { ok: true, removed: false } : refuse('not_recorded'));
    }
    return discardCopy(raw);
  };
  const discardCopy = (raw) => guarded('discard', raw, DISCARD_KEYS, {}, async ({ summary, write, entry }) => {
    if (raw.confirmed !== true) return refuse('confirmation_required');
    if (!record(summary, { outcome: 'discarded' })) return refuse('not_recorded');
    const removed = await remove(entry, write.base_commit, true).catch(() => false);
    log('INFO', 'helper_worktree.discarded', { helperSessionId: summary.id });
    return { ok: true, removed };
  });

  /** For the delete of a helper session: what to do with its worktree once the session is gone, or null. */
  function beforeDelete(sessionId, choice) {
    const summary = peek(sessionId);
    if (!waits(summary)) return null;
    const { write } = summary.helper_meta;
    return async () => {
      const entry = entryOf(write);
      if (!entry) return;
      try {
        await exclusive(entry.id, () => (choice === 'discard' ? remove(entry, write.base_commit, true)
          : removeIfUnchanged({ base: write.base_commit, entry })));
      } catch (error) {
        log('WARN', 'helper_worktree.delete_kept', { worktreeId: entry.id, reason: String(error?.reason || error?.code || 'error').slice(0, 80) });
      }
    };
  }

  /** The write a follow-up of this helper takes over: `{ write, path, source }`, or null when its worktree is gone or decided. */
  function takeOverOf(summary) {
    const write = writeOf(summary);
    if (!write) return null;
    if (write.kind === 'shared') return { write: { kind: 'shared' }, path: null };
    const entry = waits(summary) ? entryOf(write) : null;
    return entry ? { write: { ...write }, path: entry.worktree_path, source: summary.id } : null;
  }
  const takenOver = (helperSessionId) => {
    const summary = peek(helperSessionId);
    // The follow-up runs already: a record that fails is made good at the next start, and `successorOf` guards until then.
    try { if (waits(summary)) record(summary, { outcome: 'taken_over' }); }
    catch { log('WARN', 'helper_worktree.take_over_unrecorded', { helperSessionId }); }
    finally { claimed.delete(writeOf(summary)?.worktree_id); }
  };

  /** The owner allowed this helper to edit the project folder itself (D8). */
  function confirmShared(helperSessionId) {
    const summary = peek(helperSessionId);
    if (writeOf(summary)?.kind !== 'shared') return false;
    return Boolean(summary.helper_write_state?.confirmed_at) || record(summary, { confirmed_at: new Date().toISOString() });
  }

  // ---------- copies left on disk ----------

  // Read once for a whole menu: the registry, the helpers, and the folders a chat or a project works in. The public
  // list only says that a chat has a folder of its own, so the folder itself is read from the store.
  function inUse() {
    const folders = new Set((service.projectService?.list?.() || []).filter((project) => project.root_path)
      .map((project) => normalizeComparablePath(project.root_path)));
    for (const chat of store().listSessions()) {
      if (!isHelperSession(chat) && chat.worktree_active) folders.add(comparableRealPath(store().getSessionWorktreePath(chat.id)));
    }
    return { rows: worktrees()?._registryService?.listAll?.() || [], helpers: helperSummaries(store()), folders };
  }
  // The registry row of a copy nobody works in or decides about any more (its helper's chat is gone, or its edits were
  // kept), when it belongs to the repository of `root`; else null.
  function leftCopy(root, worktreeId, { rows, helpers, folders } = inUse()) {
    const row = rows.find((item) => item.id === worktreeId);
    if (!row || !HELPER_BRANCH_RE.test(String(row.branch || ''))) return null;
    const entry = entryOf({ kind: 'worktree', worktree_id: row.id, branch: row.branch });
    if (!entry || claimed.has(entry.id)) return null;
    const link = verifyLinkedWorktreeSync(root, entry.worktree_path);
    if (!link.ok || link.isPrimary) return null;
    if (helpers.some((summary) => writeOf(summary)?.worktree_id === entry.id
      && (!summary.helper_write_state?.outcome || isLive(summary)))) return null;
    if (folders.has(comparableRealPath(entry.worktree_path)) || folders.has(normalizeComparablePath(entry.worktree_path))) return null;
    const owner = entry.owner?.session_id || '';
    if (making.has(owner) && !peek(owner)) return null; // its helper is being published right now
    // An older helper's own chat still works there while its turn runs.
    const { isSessionBusy } = require('../projects/application-execution-composition'); // here: that module loads this one's callers
    return owner && !HELPER_SESSION_RE.test(owner) && peek(owner) && isSessionBusy(service, owner) ? null : entry;
  }
  // -> { base, files, ignored, digest }, or null when the copy no longer has its own branch checked out: taking it back
  // would move the other one.
  async function contentOf(entry) {
    const base = COMMIT_RE.test(entry.base_ref) ? entry.base_ref
      : (await git(entry.worktree_path, ['merge-base', 'HEAD', await headOf(entry.repository_root)])).trim();
    const found = await copyState(entry.worktree_path, entry.branch, base);
    return found && { base, ...found };
  }
  /** The copies of this repository the owner may delete: worktree id -> `{ files, ignored, digest }` (`files` null = not countable). */
  async function leftCopies(root, worktreeIds) {
    const used = inUse();
    const entries = worktreeIds.map((id) => leftCopy(root, id, used)).filter(Boolean);
    if (!entries.length) return new Map();
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, COPIES_READ_MS, null); });
    const found = await Promise.all(entries.map((entry) => Promise.race([contentOf(entry).catch(() => null), late])));
    clearTimeout(timer);
    return new Map(entries.flatMap((entry, index) => {
      const { files, ignored, digest } = found[index] || {};
      return digest ? [[entry.id, { files, ignored, digest }]] : [];
    }));
  }
  /** Deletes a copy and its branch. The owner saw what `digest` stands for; a copy that holds anything else is refused. */
  async function deleteLeftCopy(root, { worktreeId, digest }) {
    return exclusive(worktreeId, async () => {
      let started = false;
      try {
        const entry = leftCopy(root, worktreeId);
        if (!entry) return refuse('copy_in_use');
        const found = await contentOf(entry);
        if (!found || found.digest !== digest) return refuse('copy_changed');
        if (!await onBranch(entry.worktree_path, entry.branch)) return refuse('copy_changed'); // the read takes seconds
        if (!leftCopy(root, worktreeId)) return refuse('copy_in_use'); // a chat may have moved in while it was read
        started = true;
        if (!await remove(entry, found.base, true)) return refuse('copy_half_deleted');
      } catch (error) {
        log('WARN', 'helper_worktree.copy_delete_failed', { worktreeId, started, reason: String(error?.reason || error?.code || 'error').slice(0, 80) });
        return refuse(started ? 'copy_half_deleted' : 'copy_not_deleted');
      }
      log('INFO', 'helper_worktree.copy_deleted', { worktreeId });
      return { ok: true };
    });
  }

  return { leftCopies, deleteLeftCopy, plan, planned, issue, release, settle, reconcile, describe, waitingFor, review, merge, keep, discard, beforeDelete, leaves,
    takeOverOf, takenOver, authorityOf, confirmShared, enabled, offered };
}

module.exports = { TYPED_EDITS, createHelperWorktrees, helpersMayWrite };
