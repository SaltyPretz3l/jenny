'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { logCode, readBytes, writeText } = require('../../services/host/durable-json');
const { LIMITS, STORE_DIRS } = require('./collab-contract');
const { emptyThreadsDoc, validateThreadsDoc } = require('./collab-schemas');
const { createThreadFiles, folderSession } = require('./conversation-thread-files');
const { isSessionId } = require('./ids');
const { safeLogger } = require('./safe-logger');

/**
 * Row 223 Phase 2: the side-threads of the team host's project conversations, one file per conversation:
 * `<profile>/team-conv-threads/<session_id>.json` (collab-contract.js STORE_DIRS.conv_threads, schema conv_threads 1,
 * validated by collab-schemas.js validateThreadsDoc). Kept apart from the session store, so a side-thread never
 * reaches a session snapshot's history, a model prompt or a compaction (decision C6).
 *
 * - Bounded: the contract's per-conversation and per-thread counts, and a whole file of at most
 *   LIMITS.THREADS_FILE_MAX_BYTES (read with that cap; a write past it is refused, the caller answers
 *   `team_thread_limit`).
 * - Atomic: every write is temp file, fsync, rename (services/host/durable-json.js); a link or a hard-linked file is
 *   never read.
 * - A file refused for its content is set aside once (renamed `<session_id>.refused-<ms>.json`, never rewritten in
 *   place) and the conversation starts an empty document; a schema newer than this build is never touched and the
 *   conversation's threads stay unavailable until a build that knows it.
 * - Deleted with its conversation (`remove`, called by the router's one conversation delete, which a project delete
 *   runs for each of its conversations); `prune` drops the files of conversations that no longer exist, once at start.
 * - Row 223 L73: the bytes of reply files sit beside the thread file in `<session_id>.files/` (`files`,
 *   conversation-thread-files.js); `remove` and `prune` take that folder with the thread file.
 *
 * - `summaries` answers the conversation's thread summaries (each thread with replies: its root, kind, reply count, last
 *   reply time and the document's revision) from the same cache entry as the document, built once per change, so a
 *   snapshot's cost does not grow with the number of threads.
 *
 * The store decides nothing about who may act: conversation-threads.js does, through the one authorization function.
 * Log lines carry a reason word and a session id, never a reply's text or a member's name.
 */
const CACHE_MAX = 32;
const PRUNE_MAX = 4096;
const FILE = /^(sess_[A-Za-z0-9_-]{1,123})(?:\.refused-\d{1,16})?\.json$/u;

function createConversationThreadStore({ userDataPath, logger = null, now = Date.now, attachmentBytesMax = LIMITS.THREAD_ATTACHMENT_BYTES_MAX } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createConversationThreadStore requires userDataPath.');
  const root = path.join(userDataPath, STORE_DIRS.conv_threads);
  const log = safeLogger(logger);
  const files = createThreadFiles({ root, userDataPath, log, bytesMax: attachmentBytesMax });
  const cache = new Map(); // sessionId -> { doc, summaries } (summaries built on first ask), most recent last

  const fileOf = (sessionId) => path.join(root, `${sessionId}.json`);
  function remember(sessionId, entry) {
    cache.delete(sessionId);
    cache.set(sessionId, entry);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  function setAside(sessionId, reason) {
    try { fs.renameSync(fileOf(sessionId), path.join(root, `${sessionId}.refused-${now()}.json`)); }
    catch (error) { log('WARN', 'team_threads.set_aside_failed', { session_id: sessionId, reason: logCode(error) }); return false; }
    log('WARN', 'team_threads.set_aside', { session_id: sessionId, reason });
    return true;
  }

  /** { ok: true, doc } (an empty document when there is none), or { ok: false } while the file cannot be used. */
  function read(sessionId) {
    if (!isSessionId(sessionId)) return { ok: false };
    const held = cache.get(sessionId);
    if (held) { remember(sessionId, held); return { ok: true, doc: held.doc }; }
    let doc;
    try {
      const bytes = readBytes(fileOf(sessionId), { maxBytes: LIMITS.THREADS_FILE_MAX_BYTES });
      doc = bytes === null ? emptyThreadsDoc(sessionId) : JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      // An fs error (busy, denied) or a file that changed while read is passing: nothing moves, the next read retries.
      // Broken JSON, a link, a hard link or an oversized file is the content's fault: it is set aside.
      if ((typeof error?.code === 'string' && error.code !== 'ELOOP') || error?.message === 'metadata_changed_during_read') {
        log('WARN', 'team_threads.read_failed', { session_id: sessionId, reason: logCode(error) });
        return { ok: false };
      }
      return setAside(sessionId, 'unreadable') ? { ok: true, doc: emptyThreadsDoc(sessionId) } : { ok: false };
    }
    const verdict = validateThreadsDoc(doc, sessionId);
    if (verdict.ok !== true) {
      if (verdict.schema) { log('WARN', 'team_threads.schema_newer', { session_id: sessionId }); return { ok: false }; }
      return setAside(sessionId, verdict.reason || 'shape_invalid') ? { ok: true, doc: emptyThreadsDoc(sessionId) } : { ok: false };
    }
    remember(sessionId, { doc, summaries: null });
    return { ok: true, doc };
  }

  /** The conversation's thread summaries (frozen, one list per document); [] while the file cannot be used. */
  function summaries(sessionId) {
    const loaded = read(sessionId);
    if (!loaded.ok) return [];
    const held = cache.get(sessionId);
    if (held?.summaries) return held.summaries;
    const built = Object.freeze(loaded.doc.threads.filter((thread) => thread.replies.length > 0).map((thread) => Object.freeze({
      root_id: thread.root_id, root_kind: thread.root_kind, reply_count: thread.reply_count, last_reply_at: thread.last_reply_at,
      rev: loaded.doc.rev })));
    if (held) held.summaries = built;
    return built;
  }

  /** 'ok', 'too_large' (nothing written) or 'failed'. The caller has validated the changed thread. */
  function write(sessionId, doc) {
    if (!isSessionId(sessionId) || doc?.session_id !== sessionId) return 'failed';
    const text = JSON.stringify(doc); // once: measured, then written
    if (Buffer.byteLength(text, 'utf8') > LIMITS.THREADS_FILE_MAX_BYTES) return 'too_large';
    try { writeText(fileOf(sessionId), text); }
    catch (error) {
      cache.delete(sessionId);
      log('WARN', 'team_threads.write_failed', { session_id: sessionId, reason: logCode(error) });
      return 'failed';
    }
    remember(sessionId, { doc, summaries: null });
    return 'ok';
  }

  /** Removes a conversation's threads and their reply files; true when none are left. */
  function remove(sessionId) {
    cache.delete(sessionId);
    if (!isSessionId(sessionId)) return false;
    const filesGone = files.dropAll(sessionId); // a folder left behind goes at the next start's prune
    try { fs.unlinkSync(fileOf(sessionId)); }
    catch (error) {
      if (error?.code === 'ENOENT') return filesGone;
      log('WARN', 'team_threads.remove_failed', { session_id: sessionId, reason: logCode(error) });
      return false;
    }
    return filesGone;
  }

  /** Drops every file (set-aside ones too) of a conversation `exists(id)` denies; answers the count removed. */
  function prune(exists) {
    let names;
    try { names = fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) {
      if (error?.code !== 'ENOENT') log('WARN', 'team_threads.prune_failed', { reason: logCode(error) });
      return 0;
    }
    let removed = 0;
    for (const entry of names.slice(0, PRUNE_MAX)) {
      const folder = entry.isDirectory() ? folderSession(entry.name) : null;
      const match = entry.isFile() ? FILE.exec(entry.name) : null;
      const sessionId = folder ?? match?.[1];
      if (!sessionId || exists(sessionId)) continue;
      cache.delete(sessionId);
      if (folder) { if (files.dropAll(sessionId)) removed += 1; continue; }
      try { fs.unlinkSync(path.join(root, entry.name)); removed += 1; } catch { /* the next start tries again */ }
    }
    if (removed) log('INFO', 'team_threads.pruned', { count: removed });
    return removed;
  }

  return Object.freeze({ read, write, remove, prune, summaries, files });
}

module.exports = { createConversationThreadStore };
