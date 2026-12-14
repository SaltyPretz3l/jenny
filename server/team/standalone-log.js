'use strict';

// Rotating operational file log for a standalone headless team host (no desktop parent).
// Mirrors the host's structured log lines through the exact E51 filter and 1 MiB x 3
// rotation sink (`services/team/host/host-log.js`) into `<logPath>/host.log`, while
// preserving stdout for live terminal / systemd viewing.

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const { createHostLogSink } = require('../../services/team/host/host-log');

function createStandaloneHostLogger({
  logsDir,
  baseLogger = () => {},
  now = Date.now,
  fsImpl = fs,
} = {}) {
  let closed = false;
  let sink = null;
  let feed = null;
  let resolvedDir = null;

  if (typeof logsDir === 'string' && logsDir) {
    try {
      let existing = null;
      try { existing = fsImpl.lstatSync(logsDir); } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
        throw Object.assign(new Error('folder'), { reason: 'team_host_log_folder_invalid' });
      }
      if (!existing) fsImpl.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      resolvedDir = logsDir;
      feed = new EventEmitter();
      sink = createHostLogSink({ stream: feed, logsDir, say: baseLogger, now, fsImpl });
    } catch (error) {
      try { baseLogger('WARN', 'team.host.log_stopped', { reason: error?.reason || 'team_host_log_open_failed' }); }
      catch { /* best effort */ }
      sink = null;
      feed = null;
      resolvedDir = null;
    }
  }

  function log(level, event, fields = {}) {
    try { baseLogger(level, event, fields); } catch { /* best effort */ }
    if (closed || !feed) return;
    try {
      const payload = fields && typeof fields === 'object' ? fields : {};
      feed.emit('data', `${JSON.stringify({ ...payload, timestamp: new Date(now()).toISOString(), level, event })}\n`);
    } catch { /* best effort */ }
  }

  function close() {
    if (closed) return;
    closed = true;
    try { sink?.end(); } catch { /* best effort */ }
    sink = null;
    feed = null;
  }

  return Object.freeze({
    log,
    close,
    logFile: resolvedDir ? path.join(resolvedDir, 'host.log') : null,
    stats: () => (sink ? sink.stats() : null),
    resources: () => (sink ? sink.resources() : { reading: false, open: false, pending_bytes: 0 }),
  });
}

module.exports = { createStandaloneHostLogger };
