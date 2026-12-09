'use strict';

// A Project Chat's attachments for one team in the Electron main process (row 223 ledger L73 and L74.2). Built by
// team-projects.js per team and stopped with it (leave, remove, revoke, a recovery, the app's stop), which ends every read
// in flight and sends nothing more. The host serves one file of a conversation the member can read:
// `GET /api/v1/sessions/:session_id/attachments/:id` (authorized as `session.read`), where `:id` is a sent ask's attachment
// id (the `attachments[]` of a snapshot's message) or a side-thread reply's file id (`tfile_` and 32 hex). The route
// names the conversation, so nothing else travels with the request; the project id's shape is checked by the method table and it is not sent (the host authorizes the read on the conversation).
//
// - `conversationAttachmentImage { team_id, project_id, session_id, attachment_id }` -> `{ ok: true, data_url }` only
//   when the host served PNG, JPEG or WebP, its first bytes match, and its header declares the same pixel bounds the
//   channel read allows (chat-attachments.js `isDrawable`: 8192 px a side, 40 megapixels). Anything else, a GIF too (the
//   Project Chat store takes none), is `team_attachment_not_image`.
// - `conversationAttachmentText { ..., peek?, name? }` -> the channel read's answers: `{ ok, text, truncated, total_bytes }`
//   (at most 512,000 bytes, cut on a whole character) or, with `peek`, `{ ok, lines }` (a file of at most 64 KiB, three
//   non-blank lines of at most 200 characters); `team_attachment_not_text`, `team_attachment_too_large_for_peek`.
// - A file is at most 4 MiB (a larger answer is refused by the http client, not cut). At most 3 reads are in flight; the rest
//   wait their turn. A team that is not online answers `team_not_connected`; a stopped one `team_connection_stopped`.
// - A host refusal passes through with only its checked code and reason (`failureAnswer`).
// Logs carry the team id and reason words only: never a file name, a path, an id or a byte.

const { DOWNLOADS_AT_ONCE, MAX_BYTES, PEEK_MAX_BYTES, decodeText, isDrawable, isTextual, peekLines, servedPicture } = require('./chat-attachments');
const { failureAnswer, invalidRequest, teamFailure } = require('./team-errors');
const { liveLink } = require('./transfer-common');
const { isSessionId } = require('../../server/team/ids');

// The host's id rule for a sent ask's attachment (server/api-contract.js `id`, server/asset-routes.js ID_PATTERN) and a
// side-thread reply's file id (server/team/conversation-thread-files.js FILE_ID, a subset of the first).
const ASK_FILE = /^[A-Za-z0-9_-]{1,128}$/u;
const REPLY_FILE = /^tfile_[0-9a-f]{32}$/u;
const isConversationAttachmentId = (value) => typeof value === 'string' && (ASK_FILE.test(value) || REPLY_FILE.test(value));
const OCTET = 'application/octet-stream';

function createProjectAttachments({ teamId, manager, log = () => {}, online = () => true }) {
  const downloads = new Set(); // AbortControllers of the reads in flight
  const waiting = []; // resolvers of reads waiting for one of the DOWNLOADS_AT_ONCE slots
  let fetching = 0;
  let stopped = false;
  const say = (level, event, fields = {}) => { try { log(level, event, { team_id: teamId, ...fields }); } catch { /* best effort */ } };
  const live = () => {
    if (stopped || !online()) return false;
    try { return manager.snapshot().state === 'online'; } catch { return false; }
  };
  const notConnected = () => teamFailure('CONNECTION_FAILED', 'team_not_connected');
  const stoppedFailure = () => teamFailure('HOST_STOPPED', 'team_connection_stopped');

  // One raw call on the live link; a call with no answer (or a stop meanwhile) is not connected.
  async function rawCall(run, signal) {
    if (stopped) return stoppedFailure();
    const link = live() ? await liveLink(manager) : null;
    if (!link || stopped || signal.aborted) return stopped ? stoppedFailure() : notConnected();
    // The call ends when its signal does, whether or not the transport has noticed yet.
    let onAbort = null;
    const ended = new Promise((resolve, reject) => { onAbort = () => reject(new Error('aborted')); signal.addEventListener('abort', onAbort, { once: true }); });
    ended.catch(() => {});
    try {
      const answer = await Promise.race([run(link.session, link.client), ended]);
      return stopped ? stoppedFailure() : answer;
    } catch {
      if (stopped) return stoppedFailure();
      return signal.aborted ? invalidRequest('team_request_aborted') : notConnected();
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  // A read slot; false once stopped while waiting.
  function slot() {
    if (fetching < DOWNLOADS_AT_ONCE) { fetching += 1; return Promise.resolve(true); }
    return new Promise((resolve) => { waiting.push(resolve); });
  }
  function release() {
    const next = waiting.shift();
    if (next) next(!stopped); else fetching -= 1;
  }

  // One attached file's bytes and served type, or a failure.
  async function fetchFile(sessionId, attachmentId) {
    if (!live()) return notConnected();
    if (!await slot()) return stoppedFailure();
    if (stopped) { release(); return stoppedFailure(); }
    const controller = new AbortController();
    downloads.add(controller);
    try {
      const answer = await rawCall((session, client) => session.conversationFile(client, { sessionId, attachmentId, signal: controller.signal }),
        controller.signal);
      if (answer?.ok !== true) return failureAnswer(answer);
      if (!Buffer.isBuffer(answer.bytes) || answer.bytes.length < 1 || answer.bytes.length > MAX_BYTES) return invalidRequest('team_answer_invalid');
      return { ok: true, bytes: answer.bytes, type: answer.type || OCTET };
    } finally {
      downloads.delete(controller);
      release();
    }
  }

  // The file of a checked payload, or the closed refusal; the reason of a refusal is the only thing logged.
  async function read(value) {
    if (!value || !isSessionId(value.session_id) || !isConversationAttachmentId(value.attachment_id)) return invalidRequest('team_request_invalid');
    const got = await fetchFile(value.session_id, value.attachment_id);
    if (got.ok !== true) say('WARN', 'team.project_attachment.read_refused', { reason: got.error.reason });
    return got;
  }

  async function image(value) {
    const got = await read(value);
    if (got.ok !== true) return got;
    const type = servedPicture(got);
    if (type === 'image/gif' || !isDrawable(type, got.bytes)) return invalidRequest('team_attachment_not_image');
    return { ok: true, data_url: `data:${type};base64,${got.bytes.toString('base64')}` };
  }

  async function text(value) {
    const got = await read(value);
    if (got.ok !== true) return got;
    if (!isTextual(got.type, value.name)) return invalidRequest('team_attachment_not_text');
    if (value.peek === true && got.bytes.length > PEEK_MAX_BYTES) return invalidRequest('team_attachment_too_large_for_peek');
    const decoded = decodeText(got.bytes);
    if (!decoded) return invalidRequest('team_attachment_not_text');
    if (value.peek === true) return { ok: true, lines: peekLines(decoded.text) };
    return { ok: true, text: decoded.text, truncated: decoded.truncated, total_bytes: got.bytes.length };
  }

  const METHODS = { conversationAttachmentImage: image, conversationAttachmentText: text };

  return {
    handle(method, value) {
      if (!Object.hasOwn(METHODS, method)) return Promise.resolve(invalidRequest('team_request_invalid'));
      if (stopped) return Promise.resolve(stoppedFailure());
      return Promise.resolve().then(() => METHODS[method](value));
    },
    /** Ends every read in flight and waiting; nothing more is sent. */
    stop() {
      stopped = true;
      for (const resolve of waiting.splice(0)) resolve(false);
      for (const controller of downloads) controller.abort();
      downloads.clear();
    },
    inFlight: () => downloads.size,
  };
}

const ATTACHMENT_READ_METHODS = Object.freeze(['conversationAttachmentImage', 'conversationAttachmentText']);

module.exports = { ATTACHMENT_READ_METHODS, createProjectAttachments, isConversationAttachmentId };
