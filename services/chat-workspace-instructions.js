'use strict';

/* services/chat-workspace-instructions.js - chatWorkspace.getInstructionFile and
 * chatWorkspace.writeInstructionFile (row 206, C36) behind ChatWorkspaceService,
 * which keeps a one-line method for each.
 *
 * Authority. The renderer names the session and a file by a closed word; the
 * root is the session's bound workspace, never a path from the request. The
 * read serves `agentj.md` and the three `BOOTSTRAP` files; the write serves
 * `agentj.md` only (D18 B) and carries the fingerprint its read returned, so a
 * file changed since then answers `file_changed` and is not overwritten. The
 * path checks and the write itself live in chat-workspace-instruction-files.js.
 * File text is never logged: a refusal logs its reason, a write logs whether it
 * created the file. Desktop only: there is no hosted operation.
 */

const {
  FINGERPRINT_PATTERN,
  SCHEMA_VERSION,
  fail,
  hasExactKeys,
  isPlainObject,
  succeed,
  validSessionId,
} = require('./chat-workspace-contract');
const { boundRoot } = require('./chat-workspace-change-reads');
const {
  INSTRUCTION_FILE_WORDS,
  MAX_AGENTJ_BYTES,
  WRITABLE_FILE_WORDS,
  readInstructionFile,
  writeInstructionFile,
} = require('./chat-workspace-instruction-files');

const READ_KEYS = ['file', 'schema_version', 'session_id'];
const WRITE_KEYS = ['file', 'schema_version', 'session_id', 'text'];
const REFUSALS_LOGGED = new Set(['file_refused', 'io_failed']);

function validateInstructionFileRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, READ_KEYS) || raw.schema_version !== SCHEMA_VERSION
    || !validSessionId(raw.session_id) || !INSTRUCTION_FILE_WORDS.includes(raw.file)) {
    return { ok: false, reason: 'invalid_request' };
  }
  return { ok: true, value: { session_id: raw.session_id, file: raw.file } };
}

// `fingerprint` may be left out or null only to create a file that is not there.
function validateInstructionFileWriteRequest(raw) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, WRITE_KEYS, ['fingerprint']) || raw.schema_version !== SCHEMA_VERSION
    || !validSessionId(raw.session_id) || !WRITABLE_FILE_WORDS.includes(raw.file) || typeof raw.text !== 'string') {
    return { ok: false, reason: 'invalid_request' };
  }
  const fingerprint = raw.fingerprint ?? null;
  if (fingerprint !== null && !FINGERPRINT_PATTERN.test(String(fingerprint))) return { ok: false, reason: 'invalid_request' };
  // A UTF-16 unit is at least one UTF-8 byte: a longer string is over the cap before it is encoded.
  if (raw.text.length > MAX_AGENTJ_BYTES) return { ok: false, reason: 'text_too_large' };
  return { ok: true, value: { session_id: raw.session_id, file: raw.file, text: raw.text, fingerprint } };
}

function refuse(service, event, reason) {
  if (REFUSALS_LOGGED.has(reason)) service._log('WARN', event, { reason });
  return fail(reason);
}

async function getInstructionFile(service, raw, { read = readInstructionFile } = {}) {
  const checked = validateInstructionFileRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const bound = boundRoot(service, checked.value.session_id);
  if (!bound.ok) return bound.envelope;
  const result = await read(bound.authority.root_path, checked.value.file);
  if (result.ok !== true) return refuse(service, 'chat_workspace.instruction_file_refused', result.reason);
  return succeed({
    session_id: checked.value.session_id,
    file: result.file,
    name: result.name,
    text: result.text,
    truncated: result.truncated,
    size_bytes: result.size_bytes,
    max_bytes: result.max_bytes,
    modified_at: result.modified_at,
    fingerprint: result.fingerprint,
  });
}

async function writeInstructionFileFor(service, raw, { write = writeInstructionFile } = {}) {
  const checked = validateInstructionFileWriteRequest(raw);
  if (!checked.ok) return fail(checked.reason);
  const { session_id: sessionId, file, text, fingerprint } = checked.value;
  const bound = boundRoot(service, sessionId);
  if (!bound.ok) return bound.envelope;
  const result = await write(bound.authority.root_path, file, { text, fingerprint });
  if (result.ok !== true) return refuse(service, 'chat_workspace.instruction_write_refused', result.reason);
  service._log('INFO', 'chat_workspace.instruction_file_written', { created: result.created === true });
  return succeed({
    session_id: sessionId,
    file: result.file,
    name: result.name,
    size_bytes: result.size_bytes,
    max_bytes: result.max_bytes,
    modified_at: result.modified_at,
    fingerprint: result.fingerprint,
    created: result.created === true,
  });
}

module.exports = {
  getInstructionFile,
  validateInstructionFileRequest,
  validateInstructionFileWriteRequest,
  writeInstructionFile: writeInstructionFileFor,
};
