'use strict';

// Row 271 (TEAM_LIVE_VIEW_SPEC_2026-12-22.md, H1): the whole-file read behind a Team Project Chat's Live tab,
// `team.project.files.read` with `raw: true`. A page, picture or 3D model is drawn on the member's own PC, so the member
// needs the file's exact bytes; the reader view's 256 KiB of text is not enough. Everything around it is the reader
// view's own (project-files.js `readView`): the same authorization row, project gate, path rules, confined read
// (`readListed`: no link, no hard link, no sensitive name) and second look after the wait. A member who may read a file
// may already download it, so this shows nothing new and writes no audit entry.
//
// The answer is { path, size, raw: { sha256, data_base64 } } with all of the file's bytes, up to 4 MiB, or
// { path, size, too_large: true } and no bytes. A file that changed size while it was read is refused, never cut.

const crypto = require('node:crypto');

const RAW_MAX_BYTES = 4 * 1024 * 1024;

/** readListed's `limitFor`: the whole file up to the cap, nothing past it. */
const rawLimit = (_head, size) => (size <= RAW_MAX_BYTES ? size : 0);

/** The raw answer for a successful `readListed`, or null when the bytes are not the whole file. */
function rawAnswer(path, read) {
  if (read.size > RAW_MAX_BYTES) return { ok: true, path, size: read.size, too_large: true };
  if (read.bytes.length !== read.size) return null;
  return { ok: true, path, size: read.size,
    raw: { sha256: crypto.createHash('sha256').update(read.bytes).digest('hex'), data_base64: read.bytes.toString('base64') } };
}

module.exports = { RAW_MAX_BYTES, rawAnswer, rawLimit };
