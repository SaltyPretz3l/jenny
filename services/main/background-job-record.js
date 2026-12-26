'use strict';

/*
 * background-job-record.js — the servers and commands that were running when Jenny closed.
 *
 * The tracker (background-job-tracker.js) lives in memory, and closing Jenny ends every background
 * job. This file remembers the live ones, so the next start can list them as "Stopped when Jenny
 * closed" until the person clears them or starts them again. A finished job is never kept here.
 *
 * `hold()` freezes the file when quitting starts: the jobs that quitting itself ends must stay in it.
 * A crash needs no such step, since the file always names what is running. Versioned: a file from a
 * newer Jenny reads as empty and is never overwritten; a damaged one reads as empty and the next
 * save replaces it. Only the tracker writes it, and a chat's rows leave with the chat.
 */

const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const path = require('node:path');
const { BACKGROUND_JOB_ID_PATTERN } = require('../backend/chat-stream-background-jobs');

const BACKGROUND_JOB_RECORD_SCHEMA_VERSION = 1;
const BACKGROUND_JOB_RECORD_FILENAME = 'background-jobs.json';
const MAX_RECORDS = 128;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 1024;

const text = (value) => (typeof value === 'string' && value.length <= MAX_TEXT_CHARS ? value : '');
const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);

function readRow(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = {
    jobId: text(raw.job_id),
    sessionId: text(raw.session_id),
    command: text(raw.command),
    commandCut: raw.command_cut === true,
    toolCallId: text(raw.tool_call_id),
    workspaceRoot: text(raw.workspace_root),
    pid: count(raw.pid),
    processStartTime: text(raw.process_start_time),
    startedAtMs: count(raw.started_at_ms),
    endedAtMs: count(raw.ended_at_ms),
  };
  return BACKGROUND_JOB_ID_PATTERN.test(row.jobId) && row.sessionId && path.isAbsolute(row.workspaceRoot) ? row : null;
}

const writeRow = (job) => ({
  job_id: job.jobId,
  session_id: job.sessionId,
  command: job.command,
  command_cut: job.commandCut === true,
  tool_call_id: job.toolCallId,
  workspace_root: job.workspaceRoot,
  pid: job.pid || 0,
  process_start_time: job.processStartTime,
  started_at_ms: job.startedAtMs,
  ended_at_ms: job.endedAtMs, // 0 while it runs
});

function createBackgroundJobRecord({ userDataPath, fs = nodeFs, log = () => {} } = {}) {
  if (typeof userDataPath !== 'string' || userDataPath === '') throw new TypeError('userDataPath is required');
  const filePath = path.join(userDataPath, BACKGROUND_JOB_RECORD_FILENAME);
  let written = '[]'; // the rows on disk, so an unchanged list is not written again
  let frozen = false;

  function load() {
    let raw;
    try {
      if (fs.statSync(filePath).size > MAX_FILE_BYTES) return [];
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      return [];
    }
    if (Number.isSafeInteger(raw?.schema_version) && raw.schema_version > BACKGROUND_JOB_RECORD_SCHEMA_VERSION) {
      frozen = true;
      return [];
    }
    if (raw?.schema_version !== BACKGROUND_JOB_RECORD_SCHEMA_VERSION || !Array.isArray(raw.jobs)) return [];
    written = JSON.stringify(raw.jobs);
    const rows = new Map();
    for (const row of raw.jobs.map(readRow)) if (row && rows.size < MAX_RECORDS) rows.set(row.jobId, row);
    return [...rows.values()];
  }

  function save(jobs) {
    if (frozen) return false;
    const rows = jobs.map(writeRow);
    const next = JSON.stringify(rows);
    if (next === written) return true;
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(userDataPath, { recursive: true });
      fs.writeFileSync(tempPath, `${JSON.stringify({ schema_version: BACKGROUND_JOB_RECORD_SCHEMA_VERSION, jobs: rows }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch { /* nothing to remove */ }
      log('WARN', 'background_jobs.record_write_failed', { code: String(error?.code || 'unknown') });
      return false;
    }
    written = next;
    return true;
  }

  return { load, save, hold: () => { frozen = true; } };
}

module.exports = {
  BACKGROUND_JOB_RECORD_FILENAME,
  BACKGROUND_JOB_RECORD_SCHEMA_VERSION,
  createBackgroundJobRecord,
};
