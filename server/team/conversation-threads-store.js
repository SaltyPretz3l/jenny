'use strict';

const path = require('node:path');

const { LIMITS, STORE_DIRS } = require('./collab-contract');
const { emptyThreadsDoc, validateThreadsDoc } = require('./collab-schemas');
const { createThreadFiles, folderSession } = require('./conversation-thread-files');
const { isSessionId } = require('./ids');
const { createKeyedJsonStore } = require('./project-doc-store');
const { safeLogger } = require('./safe-logger');

/**
 * Row 223 Phase 2: the side-threads of the team host's project conversations,
 * one file per conversation (`<profile>/team-conv-threads/<session_id>.json`),
 * backed by the shared `createKeyedJsonStore` mechanics in project-doc-store.js.
 */
const CACHE_MAX = 32;
const FILE = /^(sess_[A-Za-z0-9_-]{1,123})(?:\.refused-\d{1,16})?\.json$/u;

function createConversationThreadStore({
  userDataPath, logger = null, now = Date.now, attachmentBytesMax = LIMITS.THREAD_ATTACHMENT_BYTES_MAX,
} = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) {
    throw new TypeError('createConversationThreadStore requires userDataPath.');
  }
  const root = path.join(userDataPath, STORE_DIRS.conv_threads);
  const log = safeLogger(logger);
  const files = createThreadFiles({ root, userDataPath, log, bytesMax: attachmentBytesMax });
  const summaryCache = new WeakMap(); // doc object -> frozen summaries list

  const store = createKeyedJsonStore({
    userDataPath,
    dir: STORE_DIRS.conv_threads,
    maxBytes: LIMITS.THREADS_FILE_MAX_BYTES,
    validate: validateThreadsDoc,
    empty: emptyThreadsDoc,
    isId: isSessionId,
    idLogKey: 'session_id',
    filePattern: FILE,
    cacheMax: CACHE_MAX,
    cloneOnAccess: false,
    logName: 'team_threads',
    logger,
    now,
  });

  function read(sessionId) {
    return store.readDoc(sessionId);
  }

  /** The conversation's thread summaries (frozen, one list per document); [] while the file cannot be used. */
  function summaries(sessionId) {
    const loaded = read(sessionId);
    if (!loaded.ok) return [];
    const cached = summaryCache.get(loaded.doc);
    if (cached) return cached;
    const built = Object.freeze(
      loaded.doc.threads
        .filter((thread) => thread.replies.length > 0)
        .map((thread) => Object.freeze({
          root_id: thread.root_id,
          root_kind: thread.root_kind,
          reply_count: thread.reply_count,
          last_reply_at: thread.last_reply_at,
          rev: loaded.doc.rev,
        }))
    );
    summaryCache.set(loaded.doc, built);
    return built;
  }

  /** True only when the thread document was read cleanly and confirms `rootId` has no replies (row 259 RC-02). */
  function confirmedNoReplies(sessionId, rootId) {
    const loaded = read(sessionId);
    if (!loaded || loaded.ok !== true) return false;
    return !loaded.doc.threads.some((thread) => thread.root_id === rootId && (thread.reply_count > 0 || thread.replies.length > 0));
  }

  /** `'ok'`, `'too_large'` (nothing written) or `'failed'`. The caller has validated the changed thread. */
  function write(sessionId, doc) {
    if (!isSessionId(sessionId) || doc?.session_id !== sessionId) return 'failed';
    return store.writeDoc(sessionId, doc, { checkValidate: false, enforceMaxBytes: true });
  }

  /** Removes a conversation's threads and their reply files; true when none are left. */
  function remove(sessionId) {
    if (!isSessionId(sessionId)) {
      store.evict(sessionId);
      return false;
    }
    const filesGone = files.dropAll(sessionId);
    const docGone = store.remove(sessionId, { includeSetAside: false });
    return docGone && filesGone;
  }

  /** Drops every file (set-aside ones too) and reply folder of a conversation `exists(id)` denies. */
  function prune(exists) {
    return store.prune(exists, {
      listEvent: 'team_threads.prune_failed',
      extraEntry(entry, isLive, evict) {
        const folder = entry.isDirectory() ? folderSession(entry.name) : null;
        if (!folder) return { handled: false };
        if (isLive(folder)) return { handled: true, removed: 0 };
        evict(folder);
        return { handled: true, removed: files.dropAll(folder) ? 1 : 0 };
      },
    });
  }

  return Object.freeze({ read, write, remove, prune, summaries, confirmedNoReplies, files });
}

module.exports = { createConversationThreadStore };
