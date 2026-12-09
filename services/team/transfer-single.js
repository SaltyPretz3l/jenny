'use strict';

// Row 223 Phase 6 (TEAM_PROJECT_CHANGES_SPEC_2026-12-07.md C13, C15): one file into a team project's folder, from the
// Files pane's Upload a file or a drop. The page sends the file's bytes (it read the File the member picked or dropped;
// no local path crosses into main, as the chat attachment upload); main checks them, hashes them and sends one
// `PUT /api/v1/projects/<id>/files/single` (server/team/project-file-single-route.js) with the path, the body's
// SHA-256 and, unless the member chose Replace, `X-Jenny-Expected-Sha256: absent` (the file must not exist yet).
// One such upload per team at a time (`team_transfer_busy`); a stop (revoke, leave, Force local, the app's stop)
// ends it at once. A request that got no answer is `team_not_connected`: whether the host wrote the file is not known,
// and the Files pane reads the tree again. The answer is closed: { sha256, size, snapshot_id }. Logs carry the team and
// project ids, the byte count and a reason word.
// A text save from the Files pane (`team.project.files.write`) is a JSON command, whose body the host caps at 1 MiB; text
// that JSON escapes (quotes, backslashes, control characters) can pass that cap before it passes its own 512 KiB. Such a
// save goes through this route instead (`saveText`), with the file's expected hash as the precondition, and answers in
// the text save's own shape. The host records it as an upload, not an inline edit.

const crypto = require('node:crypto');

const { LIMITS } = require('../../server/team/collab-contract');
const { singleFileTimeoutMs } = require('./http-client');
const { isSha, isSnapshotId } = require('./ipc-methods-changes');
const { failureAnswer, invalidRequest, isFailureAnswer } = require('./team-errors');
const { COMMAND_LIMITS } = require('./team-session');
const { liveLink } = require('./transfer-common');

// What the command's envelope (ids, request id, boot epoch) adds around the params; the board batch sizes it under 4 KiB.
const COMMAND_ENVELOPE_MARGIN = 8 * 1024;
const ANSWER_KEYS = ['ok', 'sha256', 'size', 'snapshot_id'];

// ipc-methods.js admitted a byte container (an ArrayBuffer or a view of one).
const bufferOf = (value) => (ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value));

/** True when `{ project_id, path, text, expected_sha256 }` as a files.write command would pass the command body cap. */
function textSaveTooLarge(params) {
  const cap = COMMAND_LIMITS['team.project.files.write'].maxRequestBytes;
  return Buffer.byteLength(JSON.stringify(params)) + COMMAND_ENVELOPE_MARGIN > cap;
}

/** The host's success answer, closed; null for anything else. */
function writtenOf(json) {
  if (!json || json.ok !== true || Object.keys(json).some((key) => !ANSWER_KEYS.includes(key))) return null;
  if (!isSha(json.sha256) || !Number.isSafeInteger(json.size) || json.size < 1) return null;
  if (json.snapshot_id !== null && !isSnapshotId(json.snapshot_id)) return null;
  return { ok: true, sha256: json.sha256, size: json.size, snapshot_id: json.snapshot_id };
}

function createSingleUpload({ manager, teamId, log = () => {} }) {
  let running = null; // the AbortController of the upload in flight
  let stopped = false;
  const say = (level, event, fields = {}) => { try { log(level, event, { team_id: teamId, ...fields }); } catch { /* best effort */ } };

  // `value` passed ipc-methods.js: { project_id, path, bytes, replace }.
  const upload = ({ project_id: projectId, path, bytes, replace }) => put({ projectId, path, body: bufferOf(bytes), replace: replace === true });

  // `value` passed ipc-methods.js: { project_id, path, text, expected_sha256 } (a null hash is a new file).
  const saveText = ({ project_id: projectId, path, text, expected_sha256: expected }) =>
    put({ projectId, path, body: Buffer.from(text, 'utf8'), replace: false, expected: expected === null ? 'absent' : expected });

  async function put({ projectId, path, body, replace, expected = null }) {
    if (stopped) return invalidRequest('team_disposed');
    if (running) return invalidRequest('team_transfer_busy');
    if (body.length === 0 || body.length > LIMITS.SINGLE_FILE_MAX_BYTES) return invalidRequest('team_upload_size_limit');
    const controller = new AbortController();
    running = controller;
    try {
      const link = await liveLink(manager);
      if (!link || controller.signal.aborted) return invalidRequest(stopped ? 'team_disposed' : 'team_not_connected');
      const sha256 = crypto.createHash('sha256').update(body).digest('hex');
      let answer;
      try {
        answer = await link.session.putSingleFile(link.client, { projectId, path, bytes: body, sha256, replace, expected,
          timeoutMs: singleFileTimeoutMs(body.length), signal: controller.signal });
      } catch {
        say('WARN', 'team.single_upload.no_answer', { project_id: projectId });
        return invalidRequest(stopped ? 'team_disposed' : 'team_not_connected');
      }
      if (isFailureAnswer(answer)) {
        const refused = failureAnswer(answer);
        say('INFO', 'team.single_upload.refused', { project_id: projectId, reason: refused.error.reason });
        return refused;
      }
      const written = writtenOf(answer);
      if (!written) return invalidRequest('team_answer_invalid');
      say('INFO', 'team.single_upload.done', { project_id: projectId, bytes: written.size });
      return written;
    } finally {
      if (running === controller) running = null;
    }
  }

  return {
    upload, saveText,
    stop() { stopped = true; running?.abort(); },
    busy: () => running !== null,
  };
}

module.exports = { createSingleUpload, textSaveTooLarge, writtenOf };
