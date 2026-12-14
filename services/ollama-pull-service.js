'use strict';

const { EventEmitter } = require('events');
const { spawn: defaultSpawn } = require('child_process');
const { buildSanitizedOllamaEnv } = require('./backend/ollama-env');
const { t } = require('./i18n-main');
const { killProcessTree } = require('./backend/process-utils');
const { SETUP_ERROR_CODES } = require('./backend/error-codes');
const { normalizeString } = require('./backend/path-utils');
const { resolveOllamaCommand } = require('./ollama-runtime-paths');
const { aggregatePullStats, parsePullLine, stripAnsi } = require('./ollama-pull-progress');
const { createRequestId, normalizeRequestId, publicPullState } = require('./setup-service-helpers');
const { localOnlyMessage, readLocalOnly } = require('./ollama-local-only-gate');

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const PROGRESS_INTERVAL_MS = 250;
const PULL_INACTIVITY_MS = 5 * 60 * 1000;
const TERMINATION_TIMEOUT_MS = 5_000;
const DELETE_TIMEOUT_MS = 60_000;
const OUTPUT_TAIL_CHARS = 4_096;

function normalizeModelName(value) {
  const model = normalizeString(value);
  return model && !/[\r\n\0]/.test(model) && MODEL_PATTERN.test(model) ? model : '';
}

// Dedupe key only: `llama3` and `llama3:latest` are the same pull. The spawned
// command keeps the caller's string. Only the last path segment carries a tag.
function pullKey(model) {
  if (!model) return '';
  return model.slice(model.lastIndexOf('/') + 1).includes(':') ? model : `${model}:latest`;
}

function boundedError(value) {
  return stripAnsi(String(value || ''))
    .replace(/(?:[A-Za-z]:\\|\/)(?:[^\s:"']+[\\/])+[^\s:"']*/g, '[path]')
    .replace(/\b(api[_-]?key|token|secret|password)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .trim()
    .slice(0, 300);
}

class OllamaPullService extends EventEmitter {
  constructor({
    spawnImpl = defaultSpawn,
    requestIdProvider = createRequestId,
    nowProvider = () => new Date(),
    platform = process.platform,
    env = process.env,
    fileExists,
    killProcessTreeImpl = killProcessTree,
    inactivityMs = PULL_INACTIVITY_MS,
    deleteTimeoutMs = DELETE_TIMEOUT_MS,
    logger = null,
    ensureDaemon = null,
    isLocalOnly = () => false,
  } = {}) {
    super();
    this.isLocalOnly = isLocalOnly;
    // Ollama is lazy at boot (D2) and the `ollama` CLI starts the tray app when no daemon answers: a pull
    // or removal first starts Jenny's own. A late-bound function from the constructor's owner, which can reach
    // the backend service; null (no start attempt) when there is none.
    this.ensureDaemon = typeof ensureDaemon === 'function' ? ensureDaemon : null;
    this.spawnImpl = spawnImpl;
    this.requestIdProvider = requestIdProvider;
    this.nowProvider = nowProvider;
    this.platform = platform;
    this.env = env;
    this.fileExists = fileExists;
    this.killProcessTreeImpl = killProcessTreeImpl;
    this.inactivityMs = Math.max(1, Number(inactivityMs) || PULL_INACTIVITY_MS);
    this.deleteTimeoutMs = Math.max(1, Number(deleteTimeoutMs) || DELETE_TIMEOUT_MS);
    this.logger = typeof logger === 'function' ? logger : null;
    this.activeByModel = new Map();
    this.activeByRequestId = new Map();
  }

  // A promise that settles once the daemon is up (a failed start is logged by the start itself, and the
  // CLI then fails as it did before), or null when nothing needs starting.
  _ensureDaemon() {
    const pending = this.ensureDaemon ? this.ensureDaemon({ reason: 'pull' }) : null;
    return pending ? Promise.resolve(pending).catch(() => null) : null;
  }

  _nowIso() {
    const value = this.nowProvider();
    const parsed = value instanceof Date ? value : new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
  }

  _command() {
    return resolveOllamaCommand({
      platform: this.platform,
      env: this.env,
      ...(typeof this.fileExists === 'function' ? { fileExists: this.fileExists } : {}),
    });
  }

  _log(level, event, details) {
    try {
      this.logger?.(level, event, details);
    } catch (_error) {
      // Diagnostics must not change pull lifecycle behavior.
    }
  }

  _emit(entry, { terminal = false } = {}) {
    const now = Date.now();
    if (!terminal && entry.lastEmitAt && now - entry.lastEmitAt < PROGRESS_INTERVAL_MS) return;
    entry.lastEmitAt = now;
    this.emit('progress', publicPullState(entry));
  }

  _resetInactivity(entry) {
    if (entry.finished) return;
    if (entry.inactivityTimer) clearTimeout(entry.inactivityTimer);
    entry.inactivityTimer = setTimeout(() => {
      void this._cancelEntry(entry, 'pull_inactivity_timeout');
    }, this.inactivityMs);
    entry.inactivityTimer.unref?.();
  }

  _retire(entry) {
    if (entry.retired) return;
    entry.retired = true;
    if (this.activeByModel.get(entry.key) === entry) this.activeByModel.delete(entry.key);
    if (this.activeByRequestId.get(entry.requestId) === entry) this.activeByRequestId.delete(entry.requestId);
  }

  _finish(entry, patch = {}, { retainChild = false } = {}) {
    if (entry.finished) return publicPullState(entry);
    entry.finished = true;
    if (entry.inactivityTimer) clearTimeout(entry.inactivityTimer);
    entry.inactivityTimer = null;
    entry.status = patch.status || entry.status;
    entry.code = patch.code || entry.code || '';
    entry.summary = patch.summary || entry.summary;
    entry.percent = entry.status === 'completed' ? 100 : entry.percent;
    entry.updatedAt = this._nowIso();
    entry.exitCode = Object.hasOwn(patch, 'exitCode') ? patch.exitCode : entry.exitCode;
    entry.error = boundedError(patch.error);
    entry.terminationConfirmed = patch.terminationConfirmed === true;
    // Settlement must not discard ownership of a child that may still be alive.
    if (!retainChild) this._retire(entry);
    this._emit(entry, { terminal: true });
    entry.resolve?.(publicPullState(entry));
    entry.resolve = null;
    this._log(entry.status === 'completed' ? 'INFO' : 'WARN', 'setup.ollama_pull_finished', {
      request_id: entry.requestId,
      model: entry.model,
      status: entry.status,
      exit_code: entry.exitCode,
      termination_confirmed: entry.terminationConfirmed,
    });
    return publicPullState(entry);
  }

  start(payload = {}) {
    const model = normalizeModelName(payload.model);
    if (!model) throw Object.assign(new Error('A valid Ollama model name is required.'), { code: 'invalid_tag' });
    const key = pullKey(model);
    const active = this.activeByModel.get(key);
    if (active) return active;
    if (readLocalOnly(this.isLocalOnly)) return this._localOnlyRefusal(model);
    let requestId = normalizeRequestId(payload.requestId || payload.request_id)
      || normalizeRequestId(this.requestIdProvider()) || createRequestId();
    if (this.activeByRequestId.has(requestId)) {
      requestId = normalizeRequestId(this.requestIdProvider()) || createRequestId();
      while (this.activeByRequestId.has(requestId)) requestId = createRequestId();
    }
    const startedAt = this._nowIso();
    const entry = {
      requestId, model, key, status: 'running', summary: 'Starting Ollama model pull.',
      startedAt, updatedAt: startedAt, exitCode: null, error: '', finished: false,
      child: null, percent: 0, bytes: 0, totalBytes: 0, label: '', layers: new Map(),
      lastOutputLine: '', lastErrorLine: '', terminationConfirmed: false, lastEmitAt: 0, code: '',
      stdoutBuffer: '', stderrBuffer: '', cancelPromise: null,
      childExited: false, retired: false,
    };
    entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
    this.activeByModel.set(key, entry);
    this.activeByRequestId.set(requestId, entry);
    this._emit(entry);
    const daemon = this._ensureDaemon();
    if (!daemon) {
      this._launch(entry);
      return entry;
    }
    entry.awaitingDaemon = true;
    void daemon.then(() => {
      entry.awaitingDaemon = false;
      if (!entry.finished && entry.status === 'running') this._launch(entry);
    });
    return entry;
  }

  // A refused start never joins the active maps and has no promise: nothing was started.
  _localOnlyRefusal(model) {
    const message = localOnlyMessage();
    const now = this._nowIso();
    return {
      requestId: '', model, status: 'failed', code: 'local_only', reason: 'local_only', ok: false, message,
      summary: message, error: message, startedAt: now, updatedAt: now, exitCode: null, percent: 0, bytes: 0,
      totalBytes: 0, label: '', terminationConfirmed: true, finished: true,
    };
  }

  _launch(entry) {
    const { model, requestId } = entry;
    if (readLocalOnly(this.isLocalOnly)) { // turned on while Jenny's engine was still starting
      this._finish(entry, { status: 'failed', code: 'local_only', summary: localOnlyMessage(), terminationConfirmed: true });
      return;
    }
    try {
      entry.child = this.spawnImpl(this._command(), ['pull', model], {
        windowsHide: true,
        env: buildSanitizedOllamaEnv(this.env).env,
      });
    } catch (error) {
      this._finish(entry, { status: 'failed', summary: 'Failed to start Ollama pull.', error });
      return;
    }
    this._resetInactivity(entry);
    const consumeLine = (rawLine) => {
      if (entry.finished) return;
      // Local only turned on mid-pull: stop at this progress tick.
      if (readLocalOnly(this.isLocalOnly)) { void this._cancelEntry(entry, 'local_only'); return; }
      const line = stripAnsi(rawLine).trim();
      if (line) {
        entry.summary = boundedError(line);
        entry.lastOutputLine = entry.summary;
        if (/^error\b/i.test(line)) entry.lastErrorLine = boundedError(line);
        const parsed = parsePullLine(line);
        if (parsed?.label) entry.label = parsed.label;
        if (parsed?.kind === 'success') entry.percent = 100;
        if (parsed?.kind === 'layer' && parsed.digest) {
          const previous = entry.layers.get(parsed.digest) || {};
          entry.layers.set(parsed.digest, {
            percent: Number.isFinite(parsed.percent) ? parsed.percent : previous.percent || 0,
            bytes: Number.isFinite(parsed.bytes) ? parsed.bytes : previous.bytes || 0,
            total: Number.isFinite(parsed.total) ? parsed.total : previous.total || 0,
          });
          Object.assign(entry, aggregatePullStats(entry.layers));
        }
        entry.updatedAt = this._nowIso();
        this._emit(entry);
      }
    };
    const handleData = (bufferKey) => (chunk) => {
      if (entry.finished) return;
      this._resetInactivity(entry);
      const parts = `${entry[bufferKey]}${String(chunk || '')}`.split(/\r?\n|\r/);
      entry[bufferKey] = (parts.pop() || '').slice(-OUTPUT_TAIL_CHARS);
      parts.forEach(consumeLine);
    };
    const flushBuffers = () => {
      consumeLine(entry.stdoutBuffer);
      consumeLine(entry.stderrBuffer);
      entry.stdoutBuffer = '';
      entry.stderrBuffer = '';
    };
    entry.child?.stdout?.on?.('data', handleData('stdoutBuffer'));
    entry.child?.stderr?.on?.('data', handleData('stderrBuffer'));
    entry.child?.once?.('error', (error) => {
      this._finish(entry, { status: 'failed', summary: 'Ollama pull failed.', error });
    });
    entry.child?.once?.('exit', (code, signal) => {
      entry.childExited = true;
      if (entry.finished) {
        this._retire(entry);
        return;
      }
      if (entry.status === 'cancelling') {
        return;
      }
      flushBuffers();
      const succeeded = code === 0;
      const detail = entry.lastErrorLine || entry.lastOutputLine;
      this._finish(entry, {
        status: succeeded ? 'completed' : 'failed',
        summary: succeeded ? 'Ollama model pull completed.' : 'Ollama model pull failed.',
        exitCode: Number.isFinite(code) ? code : null,
        error: succeeded ? '' : `${detail ? `${detail} (` : ''}ollama pull exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? ')' : ''}`,
      });
    });
    this._log('INFO', 'setup.ollama_pull_started', { request_id: requestId, model });
  }

  async delete(payload = {}) {
    const model = normalizeModelName(payload.model);
    if (!model) return { status: 'failed', code: 'invalid_tag', message: t('main.ollamaPull.validTagRequired', 'A valid Ollama model tag is required.') };
    if (this.activeByModel.has(pullKey(model))) {
      return { status: 'failed', code: 'pull_in_progress', message: t('main.ollamaPull.downloadInProgress', 'This model is still downloading.') };
    }
    const daemon = this._ensureDaemon();
    if (daemon) await daemon;
    let child;
    try {
      child = this.spawnImpl(this._command(), ['rm', model], {
        windowsHide: true,
        env: buildSanitizedOllamaEnv(this.env).env,
      });
    } catch (_error) {
      return { status: 'failed', code: 'delete_failed', message: t('main.ollamaPull.removalStartFailed', 'Could not start model removal.') };
    }
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      let timedOut = false;
      let timer = null;
      const append = (chunk) => { output = `${output}${stripAnsi(String(chunk || ''))}`.slice(-OUTPUT_TAIL_CHARS); };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      // A stalled `ollama rm` must not leave the removal pending: stop it and report
      // a retryable failure, never a deletion.
      timer = setTimeout(() => {
        timedOut = true;
        void (async () => {
          let terminationConfirmed = false;
          const pid = Number(child?.pid);
          if (Number.isInteger(pid) && pid > 0) {
            try {
              const result = await this.killProcessTreeImpl(pid, {
                force: true, confirmExit: true, timeoutMs: TERMINATION_TIMEOUT_MS, platform: this.platform,
              });
              terminationConfirmed = result?.terminated === true;
            } catch (_error) { terminationConfirmed = false; }
          } else {
            try { child?.kill?.(); } catch (_error) { /* reported as unconfirmed */ }
          }
          finish({
            status: 'failed',
            code: 'delete_timeout',
            terminationConfirmed,
            message: t('main.ollamaPull.removalTimedOut', 'Model removal timed out. Check that Ollama is responding, then try again.'),
          });
        })();
      }, this.deleteTimeoutMs);
      timer.unref?.();
      child?.stderr?.on?.('data', append);
      child?.stdout?.on?.('data', append);
      child?.once?.('error', () => {
        if (timedOut) return;
        finish({ status: 'failed', code: 'delete_failed', message: 'Model removal failed.' });
      });
      child?.once?.('exit', (code) => {
        if (timedOut) return;
        if (code === 0) return finish({ status: 'deleted', model });
        const message = boundedError(output) || 'Model removal failed.';
        finish({ status: 'failed', code: /not found/i.test(message) ? 'not_found' : 'delete_failed', message });
      });
      if (!child?.once) finish({ status: 'failed', code: 'delete_failed', message: 'Model removal could not be observed.' });
    });
  }

  async _cancelEntry(entry, reason = 'cancelled') {
    if (!entry || entry.retired) return entry ? publicPullState(entry) : null;
    if (!entry.cancelPromise) {
      entry.cancelPromise = (async () => {
        if (!entry.finished) {
          entry.status = 'cancelling';
          entry.summary = reason === 'pull_inactivity_timeout'
            ? 'Ollama pull stalled; stopping it.'
            : 'Stopping Ollama model pull.';
          this._emit(entry, { terminal: true });
        }
        let terminationConfirmed = false;
        const pid = Number(entry.child?.pid);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            const result = await this.killProcessTreeImpl(pid, {
              force: true, confirmExit: true, timeoutMs: TERMINATION_TIMEOUT_MS, platform: this.platform,
            });
            terminationConfirmed = result?.terminated === true;
          } catch (_error) { terminationConfirmed = false; }
        } else if (entry.awaitingDaemon) {
          terminationConfirmed = true; // nothing was spawned yet
        } else {
          try { entry.child?.kill?.(); } catch (_error) { /* surfaced below */ }
        }
        if (!terminationConfirmed && !entry.finished) {
          this._finish(entry, {
            status: 'failed', code: 'termination_failed',
            summary: 'Ollama pull could not be confirmed stopped.',
            error: 'Process termination was not confirmed.',
            terminationConfirmed: false,
          }, { retainChild: !entry.childExited });
        } else if (!entry.finished) {
          const stalled = reason === 'pull_inactivity_timeout';
          this._finish(entry, reason === 'local_only'
            ? { status: 'failed', code: 'local_only', summary: localOnlyMessage(), terminationConfirmed: true }
            : stalled
            ? {
                status: 'failed', code: 'pull_inactivity',
                summary: 'Ollama pull stalled and was stopped.',
                error: 'No model download progress was received for five minutes.',
                terminationConfirmed: true,
              }
            : {
                status: 'cancelled', code: 'cancelled',
                summary: 'Ollama model pull cancelled.', terminationConfirmed: true,
              });
        }
        if (terminationConfirmed) entry.terminationConfirmed = true;
        if (terminationConfirmed || entry.childExited) this._retire(entry);
        return publicPullState(entry);
      })().finally(() => { entry.cancelPromise = null; });
    }
    return entry.cancelPromise;
  }

  async cancel(payload = {}) {
    const requestId = normalizeString(payload.requestId || payload.request_id);
    const model = normalizeModelName(payload.model);
    const entry = requestId ? this.activeByRequestId.get(requestId) : this.activeByModel.get(pullKey(model));
    if (!entry) {
      return { cancelled: false, termination_confirmed: false, request_id: requestId, status: 'not_found', code: 'not_found', error_code: '' };
    }
    const state = await this._cancelEntry(entry);
    return {
      ...state,
      cancelled: state.status === 'cancelled',
      termination_confirmed: entry.terminationConfirmed === true,
      request_id: entry.requestId,
      status: state.status,
      code: state.status === 'cancelled' ? 'cancelled' : (state.code || 'termination_failed'),
      error_code: state.terminationConfirmed === false && state.status !== 'cancelled'
        ? SETUP_ERROR_CODES.TERMINATION_FAILED : '',
    };
  }

  signalActive() {
    for (const entry of this.activeByRequestId.values()) {
      if (!entry.finished) entry.status = 'cancelling';
      try { entry.child?.kill?.(); } catch (_error) { /* emergency best effort */ }
    }
    return this.activeByRequestId.size;
  }

  async drainActive() {
    const entries = [...this.activeByRequestId.values()];
    await Promise.all(entries.map((entry) => this._cancelEntry(entry)));
    return entries.length;
  }
}

module.exports = { OllamaPullService };
