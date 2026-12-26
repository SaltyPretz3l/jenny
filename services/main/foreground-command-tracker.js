'use strict';

// Foreground long-running command tracker (row 259).
//
// Tracks in-flight foreground `run_command`, `run_temp_script`, and
// `python_execute` calls from existing chat-stream events (`tool.executing`,
// `tool.output_chunk`, `tool.result`) with zero disk polling. Once a call stays
// active past PROMOTE_DELAY_MS (4 s), it promotes into `backgroundJobs.onChanged`
// as a live Running entry (`jobId: "fg:<toolCallId>"`, `foreground: true`) with
// a bounded live output tail and a Stop button that cancels ONLY that call via
// `session.tool_call_cancelled` without cancelling the enclosing turn. When the
// call finishes or the stream terminates, the entry is removed cleanly so it
// never enters the Finished fold (the chat timeline row already owns its history).

const { isFeatureEnabledByDefault } = require('../feature-flags');
const { displayPartial } = require('../tools/progress-notice');

const FOREGROUND_JOB_PREFIX = 'fg:';
const PROMOTE_DELAY_MS = 4_000;
const MAX_COMMAND_CHARS = 400;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_ACTIVE_COMMANDS = 128; // past every chat's tools running at once: the oldest is dropped while it still runs
const TRACKED_FOREGROUND_TOOLS = new Set(['run_command', 'run_temp_script', 'python_execute']);

function isForegroundControlsEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env?.JENNY_ENABLE_FOREGROUND_COMMAND_CONTROLS, true);
}

function isForegroundJobId(jobId) {
  return typeof jobId === 'string' && jobId.startsWith(FOREGROUND_JOB_PREFIX) && jobId.length > FOREGROUND_JOB_PREFIX.length;
}

function summarizeForegroundCommand(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' && !Array.isArray(toolInput) ? toolInput : {};
  const name = String(toolName || '').trim();
  if (name === 'run_command') {
    return String(input.command || '').trim().slice(0, MAX_COMMAND_CHARS) || 'run_command';
  }
  const purpose = String(input.purpose || '').trim();
  if (purpose) {
    return purpose.slice(0, MAX_COMMAND_CHARS);
  }
  if (name === 'run_temp_script') {
    const firstLine = String(input.script || '').split(/\r?\n/).find((line) => line.trim()) || '';
    const lang = String(input.language || '').trim();
    const label = firstLine.trim() || (lang ? `${lang} script` : 'run_temp_script');
    return label.slice(0, MAX_COMMAND_CHARS);
  }
  if (name === 'python_execute') {
    const firstLine = String(input.code || '').split(/\r?\n/).find((line) => line.trim()) || '';
    return (firstLine.trim() || 'python_execute').slice(0, MAX_COMMAND_CHARS);
  }
  return name.slice(0, MAX_COMMAND_CHARS) || 'command';
}

const STOP_GRACE_MS = 10_000;

function createForegroundCommandTracker({
  onChange = () => {},
  cancelToolCall = () => false,
  log = () => {},
  nowImpl = () => Date.now(),
  setTimeoutImpl = (cb, ms) => {
    const timer = setTimeout(cb, ms);
    if (typeof timer?.unref === 'function') timer.unref();
    return timer;
  },
  clearTimeoutImpl = (timer) => clearTimeout(timer),
  promoteDelayMs = PROMOTE_DELAY_MS,
  stopGraceMs = STOP_GRACE_MS,
  enabledImpl = () => isForegroundControlsEnabled(),
} = {}) {
  /** @type {Map<string, Object>} toolCallId -> active foreground command record */
  const active = new Map();
  let disposed = false;

  function clearTimer(entry) {
    if (entry && entry.promoteTimer !== null) {
      clearTimeoutImpl(entry.promoteTimer);
      entry.promoteTimer = null;
    }
    if (entry && entry.stopTimer) {
      clearTimeoutImpl(entry.stopTimer);
      entry.stopTimer = null;
    }
  }

  function snapshotEntry(entry) {
    return {
      jobId: entry.jobId,
      sessionId: entry.sessionId,
      command: entry.command,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      foreground: true,
      state: entry.state,
      pid: null,
      exitCode: null,
      error: '',
      startedAtMs: entry.startedAtMs,
      endedAtMs: 0,
      outputTruncated: entry.outputTruncated === true,
      stopRequested: entry.stopRequested === true,
      stopRetryable: entry.stopRetryable === true,
      progress: null,
      serving: null,
    };
  }

  function startCommand({ sessionId, requestId, toolCallId, toolName, toolInput, command } = {}) {
    if (disposed || !enabledImpl()) return false;
    const normalizedTool = String(toolName || '').trim();
    if (!TRACKED_FOREGROUND_TOOLS.has(normalizedTool)) return false;
    if (normalizedTool === 'run_command' && toolInput && toolInput.run_in_background === true) {
      return false;
    }
    const callId = String(toolCallId || '').trim();
    const sid = String(sessionId || '').trim();
    if (!callId || !sid) return false;
    if (active.has(callId)) return true; // idempotent across legacy + canonical notifications

    let evictedSessionId = '';
    if (active.size >= MAX_ACTIVE_COMMANDS) {
      const oldestKey = active.keys().next().value;
      const oldest = active.get(oldestKey);
      if (oldest) {
        clearTimer(oldest);
        active.delete(oldestKey);
        if (oldest.promoted) evictedSessionId = oldest.sessionId;
      }
    }

    const label = String(command || '').trim().slice(0, MAX_COMMAND_CHARS)
      || summarizeForegroundCommand(normalizedTool, toolInput);
    const entry = {
      jobId: `${FOREGROUND_JOB_PREFIX}${callId}`,
      toolCallId: callId,
      toolName: normalizedTool,
      sessionId: sid,
      requestId: String(requestId || '').trim(),
      command: label,
      state: 'running',
      stopRequested: false,
      startedAtMs: nowImpl(),
      promoted: promoteDelayMs <= 0,
      promoteTimer: null,
      output: '',
      partial: '',
      outputTruncated: false,
    };
    active.set(callId, entry);

    if (entry.promoted) {
      onChange(evictedSessionId ? [evictedSessionId, sid] : [sid]);
    } else {
      if (evictedSessionId) onChange([evictedSessionId]);
      entry.promoteTimer = setTimeoutImpl(() => {
        entry.promoteTimer = null;
        if (disposed || !active.has(callId) || entry.promoted) return;
        entry.promoted = true;
        onChange([entry.sessionId]);
      }, promoteDelayMs);
    }
    return true;
  }

  function appendOutput({ toolCallId, lines, partial } = {}) {
    if (disposed) return false;
    const callId = String(toolCallId || '').trim();
    const entry = callId ? active.get(callId) : null;
    if (!entry) return false;
    let added = '';
    if (Array.isArray(lines) && lines.length) {
      for (const line of lines) {
        const text = typeof line === 'string' ? line : String(line?.text || '');
        if (text) added += `${text}\n`;
      }
    }
    if (added) {
      const combined = entry.output + added;
      if (combined.length > MAX_OUTPUT_CHARS) {
        entry.output = combined.slice(-MAX_OUTPUT_CHARS);
        entry.outputTruncated = true;
      } else {
        entry.output = combined;
      }
    }
    entry.partial = typeof partial === 'string' ? displayPartial(partial).slice(0, 4000) : '';
    return true;
  }

  function finishCommand(toolCallId) {
    const callId = String(toolCallId || '').trim();
    const entry = callId ? active.get(callId) : null;
    if (!entry) return false;
    clearTimer(entry);
    active.delete(callId);
    if (entry.promoted && !disposed) {
      onChange([entry.sessionId]);
    }
    return true;
  }

  function clearStream({ sessionId, requestId } = {}) {
    const sid = String(sessionId || '').trim();
    const rid = String(requestId || '').trim();
    if (!sid && !rid) return 0;
    const affected = new Set();
    let removed = 0;
    for (const [callId, entry] of [...active.entries()]) {
      const matchesSession = sid && entry.sessionId === sid;
      const matchesRequest = rid && entry.requestId === rid;
      if (rid ? (matchesRequest || (matchesSession && !entry.requestId)) : matchesSession) {
        clearTimer(entry);
        active.delete(callId);
        removed += 1;
        if (entry.promoted) affected.add(entry.sessionId);
      }
    }
    if (affected.size && !disposed) {
      onChange([...affected]);
    }
    return removed;
  }

  function stopCommand(jobId) {
    if (!isForegroundJobId(jobId)) {
      return { ok: false, reason: 'unknown_job' };
    }
    const callId = jobId.slice(FOREGROUND_JOB_PREFIX.length);
    const entry = active.get(callId);
    if (!entry) {
      return { ok: false, reason: 'unknown_job' };
    }
    if (entry.state === 'killing' && !entry.stopRetryable) {
      return { ok: true, reason: 'already_stopping' };
    }
    entry.state = 'killing';
    entry.stopRequested = true;
    entry.stopRetryable = false;
    if (entry.promoted && !disposed) {
      onChange([entry.sessionId]);
    }
    let sent = false;
    try {
      sent = Boolean(cancelToolCall({
        sessionId: entry.sessionId,
        toolCallId: entry.toolCallId,
        requestId: entry.requestId,
      }));
    } catch (error) {
      log('WARN', 'foreground_command.stop_failed', {
        toolCallId: entry.toolCallId,
        message: String((error && error.message) || error).slice(0, 200),
      });
    }
    if (!sent && active.has(callId)) {
      entry.state = 'running';
      entry.stopRequested = false;
      entry.stopRetryable = false;
      if (entry.promoted && !disposed) {
        onChange([entry.sessionId]);
      }
      return { ok: false, reason: 'cancel_failed' };
    }
    // If the sidecar silently drops the cancel or the child ignores it, allow retrying
    // Stop after stopGraceMs while keeping state as 'killing' (JB-120/JB-148).
    if (stopGraceMs > 0 && active.has(callId)) {
      if (entry.stopTimer) clearTimeoutImpl(entry.stopTimer);
      entry.stopTimer = setTimeoutImpl(() => {
        entry.stopTimer = null;
        if (disposed || !active.has(callId) || entry.state !== 'killing') return;
        entry.stopRetryable = true;
        if (entry.promoted) onChange([entry.sessionId]);
        log('WARN', 'foreground_command.stop_timed_out', {
          toolCallId: entry.toolCallId,
          sessionId: entry.sessionId,
        });
        if (entry.promoted) {
          onChange([entry.sessionId]);
        }
      }, stopGraceMs);
    }
    log('INFO', 'foreground_command.stop_dispatched', {
      toolCallId: entry.toolCallId,
      sessionId: entry.sessionId,
    });
    return { ok: true, reason: '' };
  }

  function readOutput(jobId) {
    if (!isForegroundJobId(jobId)) {
      return { ok: false, reason: 'not_found' };
    }
    const callId = jobId.slice(FOREGROUND_JOB_PREFIX.length);
    const entry = active.get(callId);
    if (!entry || !entry.promoted) {
      return { ok: false, reason: 'not_found' };
    }
    const text = entry.partial ? `${entry.output}${entry.partial}` : entry.output;
    return {
      ok: true,
      live: true,
      text: text.length > MAX_OUTPUT_CHARS ? text.slice(-MAX_OUTPUT_CHARS) : text,
      truncated: entry.outputTruncated === true || text.length > MAX_OUTPUT_CHARS,
      fullPath: '',
    };
  }

  function listPromoted(sessionId = '') {
    const wanted = String(sessionId || '').trim();
    const out = [];
    for (const entry of active.values()) {
      if (!entry.promoted) continue;
      if (wanted && entry.sessionId !== wanted) continue;
      out.push(snapshotEntry(entry));
    }
    return out;
  }

  function dispose() {
    disposed = true;
    for (const entry of active.values()) {
      clearTimer(entry);
    }
    active.clear();
  }

  return {
    startCommand,
    appendOutput,
    finishCommand,
    clearStream,
    stopCommand,
    readOutput,
    listPromoted,
    dispose,
  };
}

const TERMINAL_STREAM_TYPES = new Set(['complete', 'done', 'error', 'cancelled', 'stopped', 'stream_end']);

function wireForegroundCommandTracker(backendService, backgroundJobTracker, { log = () => {} } = {}) {
  const tracker = createForegroundCommandTracker({
    onChange: (sessionIds) => backgroundJobTracker.notifyForegroundChanged(sessionIds),
    cancelToolCall: (info) => backendService.sidecarClient?.notifyToolCallCancelled?.(info) === true,
    log,
  });
  backgroundJobTracker.attachForegroundTracker(tracker);
  backendService.foregroundCommandTracker = tracker;
  backendService.on('foreground-command-started', (info) => tracker.startCommand(info || {}));
  backendService.on('foreground-command-chunk', (info) => tracker.appendOutput(info || {}));
  backendService.on('foreground-command-ended', (info) => tracker.finishCommand(info?.toolCallId));
  backendService.on('chat-stream', (event) => {
    if (TERMINAL_STREAM_TYPES.has(String(event?.type || ''))) {
      tracker.clearStream({ sessionId: event?.sessionId, requestId: event?.streamId });
    }
  });
  return tracker;
}

module.exports = {
  FOREGROUND_JOB_PREFIX,
  PROMOTE_DELAY_MS,
  TRACKED_FOREGROUND_TOOLS,
  createForegroundCommandTracker,
  isForegroundControlsEnabled,
  isForegroundJobId,
  summarizeForegroundCommand,
  wireForegroundCommandTracker,
};
