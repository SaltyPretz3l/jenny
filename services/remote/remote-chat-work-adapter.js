'use strict';

// What runs beside one chat (row 277, G9 and G11): its helpers and background jobs with their Stop, and summarizing it
// so far. Titles, steps and commands come from the model or its tools, so each is cut and sent as plain words; no
// process id, no output and no file path is sent.
const { remoteError } = require('./remote-errors');
const { cleanText, word } = require('./remote-snapshot-projector');

const HELPERS_MAX = 64;
const JOBS_MAX = 50;
const TITLE_MAX = 160;
const COMMAND_MAX = 2000;
const COMPACT_KEPT = 20;
const LIVE_HELPER = new Set(['queued', 'running', 'waiting']);
const NOT_COMPACTED = Object.freeze({ state: '', reason: '' });

const line = (value, max) => cleanText(typeof value === 'string' ? value : '', max);

// Milliseconds, from a time the services keep as a number or as text; null when it has none.
function timeOf(value) {
  const at = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isFinite(at) && at > 0 ? at : null;
}

function projectHelper(helper) {
  const state = word(helper.state);
  return {
    helper_id: line(helper.helperSessionId, 128),
    title: line(helper.title, TITLE_MAX),
    state,
    model: line(helper.model, TITLE_MAX),
    step: line(helper.lastStep?.summary || helper.lastStep?.tool, TITLE_MAX),
    started_at: timeOf(helper.startedAt),
    ended_at: timeOf(helper.endedAt),
    can_stop: LIVE_HELPER.has(state),
  };
}

function projectJob(job) {
  const serving = job.serving && Number.isSafeInteger(job.serving.port) ? `localhost:${job.serving.port}` : '';
  return {
    job_id: line(job.jobId, 128),
    command: line(job.command, COMMAND_MAX),
    state: word(job.state) || 'unknown',
    started_at: timeOf(job.startedAtMs),
    ended_at: timeOf(job.endedAtMs),
    exit_code: Number.isSafeInteger(job.exitCode) ? job.exitCode : null,
    address: serving,
    can_stop: job.state === 'running',
  };
}

function createRemoteChatWorkAdapter({ backendService, sessionAccess } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the chat work adapter needs the backend and session access');
  // Summaries asked for from a phone, newest last. Desktop keeps no record of one either: this only tells the phone how
  // its own ended.
  const compacts = new Map();

  function helpersOf(sessionId) {
    let answer = null;
    try { answer = backendService.subagentControl?.listHelpers?.({ sessionId }); } catch { /* none to show */ }
    return answer?.ok === true && Array.isArray(answer.helpers) ? answer.helpers.slice(0, HELPERS_MAX) : [];
  }

  function jobsOf(sessionId) {
    let rows = null;
    try { rows = backendService.backgroundJobTracker?.getSessionJobs?.(sessionId); } catch { /* none to show */ }
    return Array.isArray(rows) ? rows.slice(0, JOBS_MAX) : [];
  }

  function work(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    return { helpers: helpersOf(id).map(projectHelper), jobs: jobsOf(id).map(projectJob), compact: compacts.get(id) || NOT_COMPACTED };
  }

  function note(sessionId, state, reason = '') {
    compacts.delete(sessionId);
    compacts.set(sessionId, Object.freeze({ state, reason }));
    while (compacts.size > COMPACT_KEPT) compacts.delete(compacts.keys().next().value);
  }

  // Answers at once: a long chat takes minutes to summarize.
  function compact(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    if (compacts.get(id)?.state === 'running') return { state: 'running' };
    note(id, 'running');
    void Promise.resolve().then(() => backendService.compactContextNow(id)).then((result) => {
      if (result?.status !== 'ok') { note(id, 'failed', word(result?.reason) || 'compaction_failed'); return; }
      // Nothing was long enough to shorten, or the chat changed under the summary and it was not kept.
      if (result.snapshot_persisted !== true) { note(id, 'failed', result.compacted === true ? 'not_kept' : 'nothing_to_do'); return; }
      note(id, 'done');
      backendService.emitSessionsChanged?.({ session_ids: [id], messages_changed: true });
    }).catch(() => note(id, 'failed', 'compaction_failed'));
    return { state: 'running' };
  }

  // Neither service asks which chat a helper or a job belongs to, so this does.
  async function stopHelper(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    if (!helpersOf(id).some((helper) => helper.helperSessionId === params.helper_id)) throw remoteError('not_found');
    const answer = await backendService.subagentControl.stopHelperSession({ helperSessionId: params.helper_id });
    if (answer?.ok !== true) throw answer?.reason === 'not_found' ? remoteError('invalid_request', 'not_running') : remoteError('not_reachable', 'backend');
    return { stopping: true };
  }

  async function stopJob(_actor, params) {
    const { id } = sessionAccess.requireVisible(params.session_id);
    if (!jobsOf(id).some((job) => job.jobId === params.job_id)) throw remoteError('not_found');
    const answer = await backendService.backgroundJobTracker.killJob(params.job_id);
    if (answer?.ok !== true) throw answer?.reason === 'not_running' ? remoteError('invalid_request', 'not_running') : remoteError('not_reachable', 'backend');
    return { stopped: true };
  }

  const handlers = Object.freeze({
    'chat.work': work, 'chat.compact': compact, 'chat.helper_stop': stopHelper, 'chat.job_stop': stopJob,
  });
  return Object.freeze({ handlers });
}

module.exports = { createRemoteChatWorkAdapter };
