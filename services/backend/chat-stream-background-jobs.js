'use strict';

// Background-job registration hook (cohesiveness QoL W2-2).
//
// A backgrounded `run_command` returns immediately with the job id in the
// tool result's `metadata.background_job_id`. This helper spots that marker
// on the tool.result notification (both the legacy path and the canonical
// bridge path route through it) and emits a `background-job-started` service
// event; services/main/backend-service-wiring.js forwards it to the
// background-job tracker. Kept out of chat-stream-tool-handling.js, which
// sits at the file-size cap.

// Mirrors shell_background.py's canonical job-id format (uuid4().hex[:12]); the
// one definition the tracker, the delete purges and the data-usage plans share.
const BACKGROUND_JOB_ID_PATTERN = /^[0-9a-f]{12}$/;
const JOB_READ_TOOLS = new Set(['check_background_job', 'stop_background_job']);
const FOREGROUND_TRACKED_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute']);
// The status JSON leads with its state; a router-truncated result keeps the head.
const SETTLED_STATE_PATTERN = /"state"\s*:\s*"(?:completed|failed)"/;

// A status read that reported the job settled: its result reached the model, so the
// background-job wake (services/background-job-wake.js) has nothing to bring it.
function noteBackgroundJobRead(service, params) {
  if (!JOB_READ_TOOLS.has(String(params?.tool_name || ''))) return false;
  const jobId = String(params.tool_input?.job_id || '').trim();
  if (!BACKGROUND_JOB_ID_PATTERN.test(jobId) || !SETTLED_STATE_PATTERN.test(String(params.output || '').slice(0, 4096))) {
    return false;
  }
  service.emit('background-job-read', { jobId });
  return true;
}

// The turn's session execution root as a reader (row 237): a mid-turn worktree_select rebinds the
// session authority, so a root captured once at turn start would register (and poll status.json for) a
// background job under the primary checkout. Verified once at creation (throws, like the capture it
// replaces, when the authority is not current); later reads take the binding's current root without the
// filesystem re-verification, since stream handlers read it on every streamed event. Once the authority
// is gone it keeps the last root it read.
function createLiveWorkspaceRoot(service, executionAuthority) {
  const authority = service.sessionExecutionAuthority;
  const verified = () => String(authority.requireCurrent(executionAuthority).root_path || '');
  let lastRoot = verified();
  const read = typeof authority.currentRootPath === 'function'
    ? () => authority.currentRootPath(executionAuthority) : verified;
  return () => {
    try { lastRoot = read() || lastRoot; } catch (_error) { /* closed authority: keep the last known root */ }
    return lastRoot;
  };
}

function noteForegroundCommandStart(service, ctx, params) {
  if (!service || typeof service.emit !== 'function') return false;
  const toolName = String(params?.tool_name || '').trim();
  if (!FOREGROUND_TRACKED_TOOLS.has(toolName)) return false;
  const toolInput = params?.tool_input && typeof params.tool_input === 'object' && !Array.isArray(params.tool_input)
    ? params.tool_input : {};
  if (toolName === 'run_command' && toolInput.run_in_background === true) return false;
  const toolCallId = String(params?.tool_call_id || '').trim();
  const sessionId = String(ctx?.resolvedSessionId || ctx?.sessionId || '').trim();
  if (!toolCallId || !sessionId) return false;
  service.emit('foreground-command-started', {
    sessionId,
    requestId: String(ctx?.streamId || ctx?.requestId || '').trim(),
    toolCallId,
    toolName,
    toolInput,
  });
  return true;
}

function noteForegroundCommandChunk(service, { toolCallId, lines, partial } = {}) {
  if (!service || typeof service.emit !== 'function') return false;
  const callId = String(toolCallId || '').trim();
  if (!callId) return false;
  service.emit('foreground-command-chunk', { toolCallId: callId, lines, partial });
  return true;
}

function noteForegroundCommandEnd(service, toolCallId) {
  if (!service || typeof service.emit !== 'function') return false;
  const callId = String(toolCallId || '').trim();
  if (!callId) return false;
  service.emit('foreground-command-ended', { toolCallId: callId });
  return true;
}

function noteBackgroundJobFromToolResult(service, ctx, params, workspaceRoot = '') {
  if (!service || typeof service.emit !== 'function') {
    return false;
  }
  noteForegroundCommandEnd(service, params?.tool_call_id);
  if (noteBackgroundJobRead(service, params)) {
    return false;
  }
  // Only the canonical shape registers: a background
  // run_command with run_in_background in its own input. Any other tool (or
  // an MCP server) echoing a plausible background_job_id must not feed the
  // process-control path or grow bogus chips.
  if (String(params?.tool_name || '') !== 'run_command') {
    return false;
  }
  const toolInput = params.tool_input && typeof params.tool_input === 'object'
    && !Array.isArray(params.tool_input)
    ? params.tool_input
    : {};
  if (toolInput.run_in_background !== true) {
    return false;
  }
  const metadata = params.metadata && typeof params.metadata === 'object'
    && !Array.isArray(params.metadata)
    ? params.metadata
    : null;
  const jobId = String(metadata?.background_job_id || '').trim();
  if (!BACKGROUND_JOB_ID_PATTERN.test(jobId)) {
    return false;
  }
  // The spawned PID rides the sidecar's tool result over the framed stdio
  // channel — the trusted registration path. The workspace-writable
  // status.json must never grant kill authority (a workspace writer could
  // retarget the kill at an unrelated process).
  const rawPid = metadata?.background_job_pid;
  const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  service.emit('background-job-started', {
    jobId,
    sessionId: String(ctx?.resolvedSessionId || '').trim(),
    command: String(toolInput.command || ''),
    toolCallId: String(params.tool_call_id || '').trim(),
    toolName: String(params.tool_name || '').trim(),
    pid,
    // The turn's session execution root, not the global tools root: a
    // project-bound job writes its status.json under the project.
    workspaceRoot: String(workspaceRoot || '').trim(),
  });
  return true;
}

module.exports = {
  BACKGROUND_JOB_ID_PATTERN,
  createLiveWorkspaceRoot,
  noteBackgroundJobRead,
  noteBackgroundJobFromToolResult,
  noteForegroundCommandChunk,
  noteForegroundCommandEnd,
  noteForegroundCommandStart,
};
