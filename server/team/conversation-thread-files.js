'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { MAX_FILE_SIZE_BYTES } = require('../../services/attachment-service');
const { removeTreeSync } = require('../../services/fs-remove-no-follow');
const { createAttachmentContentStore } = require('../../services/host/attachment-content-store');
const { hasImageSignature, MAX_STAGED_IMAGE_BYTES } = require('../../services/host/asset-commands');
const { logCode, readBytes, writeBytes } = require('../../services/host/durable-json');
const { LIMITS, STORE_DIRS } = require('./collab-contract');
const { validateThreadsDoc } = require('./collab-schemas');
const { isSessionId } = require('./ids');
const { safeLabel } = require('./review-text');

/**
 * Row 223 L73: the files of side-thread replies on a team host. A reply's post names files its device staged for an
 * ask (`POST /api/v1/attachments`, services/host/asset-commands.js); the thread module resolves them with the ask's own
 * resolver and ownership rule, then `keep` copies their bytes here, before the reply is recorded:
 *
 *   `<profile>/team-conv-threads/<session_id>.files/<file id>`
 *
 * beside the conversation's thread file. A file id is made here (`tfile_` and 32 hex characters), never taken from a
 * client or from the staged id, so no client string becomes a path. The staged copy keeps its own 24-hour life.
 *
 * - The bounds are the staged store's own: the type allowlist, 4 MiB a picture and the text store's size a text file,
 *   the picture signature check (asset-commands.js `hasImageSignature`); the bytes of one conversation's live replies at
 *   most `LIMITS.THREAD_ATTACHMENT_BYTES_MAX` (`bytesMax`, injectable for tests; checked by conversation-threads.js).
 * - What a client sees of a file is its public record `{ id, kind, display_name, mime_type, size_bytes }`, the fields a
 *   sent prompt's attachment shows viewers (server/session-snapshots.js `projectMessage`); the name goes through
 *   `safeLabel` and loses line and paragraph separators, so it is one clean line.
 * - Removed with their reply (`drop`), with the conversation (`dropAll`, from the thread store's `remove`), and by the
 *   store's start prune when the conversation is gone. A file is served (`readReplyFile`) only while a live reply of
 *   that conversation names it.
 *
 * Log lines carry a reason word, a count and a session id; never a file name, a path or any content.
 */
const DIR_SUFFIX = '.files';
const FILE_ID = /^tfile_[0-9a-f]{32}$/u;
const NAME_MAX = 240;
const TYPES = Object.freeze({ 'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'text/plain': 'text' });

const newFileId = () => `tfile_${crypto.randomBytes(16).toString('hex')}`;
const maxBytesOf = (kind) => (kind === 'image' ? MAX_STAGED_IMAGE_BYTES : MAX_FILE_SIZE_BYTES);
const cleanName = (value) => safeLabel(value, NAME_MAX).replace(/[\p{Zl}\p{Zp}]/gu, ' ').trim() || 'attachment';

/** The bytes of all live replies' files in a thread document. */
function liveFileBytes(doc) {
  let total = 0;
  for (const thread of doc.threads) {
    for (const reply of thread.replies) {
      if (reply.deleted === null) for (const file of reply.attachments ?? []) total += file.size_bytes;
    }
  }
  return total;
}

// The checked bytes of one resolved attachment (the resolver's internal shape), or null.
function bytesOf(item, readText) {
  const kind = TYPES[item?.mimeType];
  if (!kind || item.kind !== kind || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 1 || item.sizeBytes > maxBytesOf(kind)) return null;
  let bytes;
  try { bytes = kind === 'image' ? readBytes(String(item.assetPath || ''), { maxBytes: item.sizeBytes }) : readText(item.id, item.sizeBytes).bytes; }
  catch { return null; } // gone, linked, changed or a different size since it was resolved
  if (!bytes || bytes.length !== item.sizeBytes || (kind === 'image' && !hasImageSignature(bytes, item.mimeType))) return null;
  return { kind, bytes };
}

function createThreadFiles({ root, userDataPath, log, bytesMax = LIMITS.THREAD_ATTACHMENT_BYTES_MAX }) {
  const textStore = createAttachmentContentStore(userDataPath);
  const dirOf = (sessionId) => path.join(root, `${sessionId}${DIR_SUFFIX}`);

  /** Removes the named files of a conversation; a missing one is already gone. */
  function drop(sessionId, ids) {
    if (!isSessionId(sessionId)) return;
    let failed = 0;
    for (const id of ids) {
      if (!FILE_ID.test(id)) continue;
      try { fs.unlinkSync(path.join(dirOf(sessionId), id)); } catch (error) { if (error?.code !== 'ENOENT') failed += 1; }
    }
    if (failed) log('WARN', 'team_threads.files_drop_failed', { session_id: sessionId, count: failed });
  }

  /**
   * Copies resolved attachments into the conversation's folder: { ok: true, attachments, undo } (the public records, in
   * the order given) or { ok: false, kind, reason } with nothing left behind.
   */
  function keep(sessionId, resolved) {
    if (!isSessionId(sessionId) || !Array.isArray(resolved)) return { ok: false, kind: 'invalid', reason: 'attachment_resolution_failed' };
    const written = [];
    const refuse = (kind, reason) => { drop(sessionId, written); return { ok: false, kind, reason }; };
    const attachments = [];
    try {
      const dir = dirOf(sessionId);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const item of resolved) {
        const checked = bytesOf(item, (id, size) => textStore.read(id, size));
        if (!checked) return refuse('invalid', 'attachment_file_invalid');
        const id = newFileId();
        writeBytes(path.join(dir, id), checked.bytes);
        written.push(id);
        attachments.push({ id, kind: checked.kind, display_name: cleanName(item.displayName), mime_type: item.mimeType,
          size_bytes: checked.bytes.length });
      }
    } catch (error) {
      log('WARN', 'team_threads.files_write_failed', { session_id: sessionId, reason: logCode(error) });
      return refuse('persistence', 'team_thread_write_failed');
    }
    return { ok: true, attachments, undo: () => drop(sessionId, written) };
  }

  /**
   * Removes the files in a conversation's folder that no live reply of `doc` names: what a crash between the copy and
   * the reply's write, or a failed removal, left behind. Called before a post keeps new files, so leftovers do not build up.
   */
  function sweep(sessionId, doc) {
    if (!isSessionId(sessionId)) return;
    const live = new Set(doc.threads.flatMap((thread) => thread.replies).filter((reply) => reply.deleted === null)
      .flatMap((reply) => (reply.attachments ?? []).map((file) => file.id)));
    let names;
    try { names = fs.readdirSync(dirOf(sessionId)); } catch { return; }
    drop(sessionId, names.filter((name) => FILE_ID.test(name) && !live.has(name)));
  }

  /** Removes a conversation's whole folder; true when none is left. */
  function dropAll(sessionId) {
    if (!isSessionId(sessionId)) return false;
    try { removeTreeSync(dirOf(sessionId)); return true; }
    catch (error) { log('WARN', 'team_threads.files_remove_failed', { session_id: sessionId, reason: logCode(error) }); return false; }
  }

  return Object.freeze({ bytesMax, drop, dropAll, keep, liveFileBytes, sweep });
}

/** The session id a folder name of this store belongs to, or null. */
function folderSession(name) {
  if (!name.endsWith(DIR_SUFFIX)) return null;
  const sessionId = name.slice(0, -DIR_SUFFIX.length);
  return isSessionId(sessionId) ? sessionId : null;
}

/**
 * A reply's file for the asset route: { attachment, bytes } when a live reply of this conversation names `fileId`
 * and its bytes are there and unchanged in size (and signature, for a picture); null for anything else. Reads the thread
 * file afresh (no cache, no write, nothing set aside), so a delete is seen at once.
 */
function readReplyFile(userDataPath, sessionId, fileId) {
  if (typeof userDataPath !== 'string' || !userDataPath || !isSessionId(sessionId) || !FILE_ID.test(String(fileId))) return null;
  const root = path.join(userDataPath, STORE_DIRS.conv_threads);
  try {
    const raw = readBytes(path.join(root, `${sessionId}.json`), { maxBytes: LIMITS.THREADS_FILE_MAX_BYTES });
    if (raw === null) return null;
    const doc = JSON.parse(raw.toString('utf8'));
    if (validateThreadsDoc(doc, sessionId).ok !== true) return null;
    const file = doc.threads.flatMap((thread) => thread.replies).filter((reply) => reply.deleted === null)
      .flatMap((reply) => reply.attachments ?? []).find((entry) => entry.id === fileId);
    if (!file) return null;
    const bytes = readBytes(path.join(root, `${sessionId}${DIR_SUFFIX}`, fileId), { maxBytes: file.size_bytes });
    if (!bytes || bytes.length !== file.size_bytes || (file.kind === 'image' && !hasImageSignature(bytes, file.mime_type))) return null;
    return { attachment: { ...file }, bytes };
  } catch { return null; }
}

module.exports = { FILE_ID, createThreadFiles, folderSession, readReplyFile };
