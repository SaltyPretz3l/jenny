'use strict';

// Coded progress notices the sidecar's built-in MCP server puts in a tool's
// first output chunk (sidecar/ai/mcp/builtin_server_protocol.py, _report_wait).
// The desktop live tail decodes them itself (renderer-stream-tool-live-tail.js);
// this helper gives every other output view (Background Jobs, the CLI) the same
// plain text instead of the raw JSON.

const PROGRESS_NOTICE_PREFIX = 'jenny-notice:';
const NOTICE_TEXT = Object.freeze({
  workspace_busy_waiting: 'Waiting for another chat to finish a command in this folder.',
});

function plainProgressNotice(partial) {
  if (typeof partial !== 'string' || !partial.startsWith(PROGRESS_NOTICE_PREFIX)) return null;
  let notice;
  try {
    notice = JSON.parse(partial.slice(PROGRESS_NOTICE_PREFIX.length));
  } catch (_error) {
    return null;
  }
  const code = notice && typeof notice === 'object' ? notice.code : '';
  return typeof code === 'string' && Object.hasOwn(NOTICE_TEXT, code) ? NOTICE_TEXT[code] : null;
}

/** The partial text an output view should show: a known notice as plain text, otherwise unchanged. */
function displayPartial(partial) {
  return plainProgressNotice(partial) ?? partial;
}

module.exports = { displayPartial };
