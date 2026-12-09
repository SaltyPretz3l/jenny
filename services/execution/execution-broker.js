'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { workerError, UUID, validateCommand, validateEnv, decodeOutputChunks } = require('./worker-protocol');
const { HOST_ERROR_CODES } = require('../backend/error-codes');

// Application-owned admission and reconciliation. Never executes commands or
// accesses the Docker daemon. Only the separate worker may launch a job.
class ExecutionBroker {
  constructor({ userDataPath, request, readReceiptImpl,
    writeReceiptImpl, wait = delay, now = Date.now, cleanupTimeoutMs = 45_000,
    logger = () => {}, workspace = 'disposable_copy' }) {
    // Row 106: 'synced' for a desktop synced-workspace worker; the hosted bridge stays a disposable copy.
    this.workspace = workspace === 'synced' ? 'synced' : 'disposable_copy';
    this.filePath = path.join(userDataPath, 'sandbox-admission.json');
    this.request = request;
    this.writeReceipt = writeReceiptImpl;
    this.wait = wait;
    this.now = now;
    this.cleanupTimeoutMs = cleanupTimeoutMs;
    this.logger = logger;
    this.receipt = readReceiptImpl(this.filePath);
    this.active = null;
    this.ready = false;
    this.closing = false;
    this.blocked = Boolean(this.receipt.pending);
  }
  _log(event, fields = {}) {
    try { this.logger('INFO', event, fields); } catch { /* no authority in logs */ }
  }
  _persist(pending) {
    // On an uncertain write keep the conservative pending state in memory.
    if (pending) this.receipt = { schema_version: 1, pending };
    this.writeReceipt(this.filePath, { schema_version: 1, pending });
    this.receipt = { schema_version: 1, pending };
  }
  async _statusUntil(predicate, timeoutMs = this.cleanupTimeoutMs, signal = null, afterStatus = null) {
    const deadline = this.now() + timeoutMs;
    do {
      if (signal?.aborted) throw workerError('sandbox_cancelled_before_admission');
      let status;
      try { status = await this.request('status'); }
      catch (error) {
        if (['worker_authentication_failed', 'worker_response_invalid', 'worker_status_invalid',
          'worker_result_invalid', 'worker_control_permissions_invalid', 'worker_key_invalid'].includes(error.reason)) throw error;
      }
      if (status) {
        if (afterStatus) await afterStatus(status);
        const result = predicate(status);
        if (result) return result;
      }
      if (this.now() >= deadline) break;
      await this.wait(250);
    } while (this.now() <= deadline);
    throw workerError('sandbox_cleanup_unconfirmed');
  }
  async _cancel(pending) {
    try { await this.request('cancel', pending); }
    catch (error) {
      // A recycled incarnation rejects stale cancellation. Reconciliation,
      // never that rejection alone, proves the old namespace is gone.
      this._log('host.sandbox_cancel_reconcile', { reason: error.reason || 'worker_transport_unavailable' });
    }
  }
  // Opt-in live view: after a status poll that shows the admitted job's incarnation still up, pull
  // the output chunks after the last seen seq and hand them to onOutput in order. Any failure (an older
  // worker answering unknown_operation, a transport fault, a throwing consumer) stops streaming for this
  // job without touching settlement, which still comes from previous_result alone.
  _outputPump(pending, onOutput) {
    let afterSeq = 0;
    let stopped = false;
    return async (status) => {
      if (stopped || status.incarnation !== pending.incarnation || !['running', 'recycling'].includes(status.phase)) return;
      try {
        const reply = await this.request('output', { incarnation: pending.incarnation, job_id: pending.job_id,
          after_seq: afterSeq });
        for (const chunk of decodeOutputChunks(reply)) {
          afterSeq = chunk.seq;
          onOutput({ seq: chunk.seq, stream: chunk.stream, bytes: chunk.bytes });
        }
        if (reply.done) stopped = true;
      } catch { stopped = true; }
    };
  }
  async _settled(pending, timeoutMs = this.cleanupTimeoutMs, onOutput = null) {
    const afterStatus = onOutput ? this._outputPump(pending, onOutput) : null;
    return this._statusUntil((status) => {
      if (status.incarnation === pending.incarnation || status.phase !== 'ready' || status.job_id !== null) return null;
      const result = status.previous_result;
      if (!result || result.job_id !== pending.job_id || result.incarnation !== pending.incarnation) {
        throw workerError('sandbox_receipt_mismatch');
      }
      return result;
    }, timeoutMs, null, afterStatus);
  }
  async prepare() {
    if (this.closing) throw workerError('sandbox_closed');
    this.ready = false;
    const pending = this.receipt.pending;
    if (pending) {
      await this._cancel(pending);
      await this._settled(pending);
      this._persist(null);
      this._log('host.sandbox_recovered', { job_id: pending.job_id });
    }
    await this._statusUntil((status) => status.phase === 'ready' && status.job_id === null ? status : null);
    this.blocked = false;
    this.ready = true;
    return { ready: true };
  }
  status() {
    return { enabled: true, available: this.ready && !this.blocked && !this.closing,
      busy: Boolean(this.active), workspace: this.workspace, network: 'none' };
  }
  execute(input, { signal = null, sessionId = '', streamId = '', jobId = null, expectedIncarnation = null,
    beforeAdmission = null, onOutput = null, env = null } = {}) {
    // onOutput({ seq, stream, bytes }) is optional: only a caller that supplies it makes the broker send
    // `output` requests while the job runs; without it the worker sees exactly the requests it always did.
    const args = validateCommand(input);
    // The job's extra variables ride the one submit request and are kept nowhere else:
    // not in the persisted admission, the receipts or a log line.
    let jobEnv = null;
    if (env !== null) {
      try { jobEnv = validateEnv(env); } catch (error) { return Promise.reject(error); }
    }
    if ((jobId !== null && !UUID.test(jobId)) || (expectedIncarnation !== null && !UUID.test(expectedIncarnation))) {
      return Promise.reject(workerError('sandbox_identity_invalid'));
    }
    if (this.closing || this.blocked || !this.ready) return Promise.reject(workerError('sandbox_unavailable'));
    if (this.active) return Promise.reject(workerError('sandbox_busy', HOST_ERROR_CODES.CONFLICT));
    if (signal?.aborted) return Promise.reject(workerError('sandbox_cancelled_before_admission'));
    const operation = { streamId, sessionId, jobId, expectedIncarnation, beforeAdmission, promise: null, pending: null, env: jobEnv,
      onOutput: typeof onOutput === 'function' ? onOutput : null };
    this.active = operation;
    operation.promise = this._execute(args, signal, operation).finally(() => {
      if (this.active === operation) this.active = null;
    });
    return operation.promise;
  }
  async _execute(args, signal, operation) {
    let cancelRequested = false;
    const abort = () => {
      cancelRequested = true;
      if (operation.pending) void this._cancel(operation.pending);
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const status = await this._statusUntil((value) => value.phase === 'ready' && value.job_id === null ? value : null, this.cleanupTimeoutMs, signal);
      if (signal?.aborted || this.closing) throw workerError('sandbox_cancelled_before_admission');
      if (operation.expectedIncarnation && operation.expectedIncarnation !== status.incarnation) throw workerError('sandbox_stale_incarnation');
      await operation.beforeAdmission?.();
      if (signal?.aborted || this.closing) throw workerError('sandbox_cancelled_before_admission');
      const pending = { job_id: operation.jobId || randomUUID(), incarnation: status.incarnation };
      operation.pending = pending;
      this._persist(pending);
      this._log('host.sandbox_admitted', { job_id: pending.job_id, stream_id: operation.streamId });
      try {
        await this.request('submit', { ...pending, command: args.command, cwd: args.cwd, input_root: args.inputRoot,
          timeout_seconds: args.timeoutSeconds, ...(operation.env ? { env: operation.env } : {}) });
      } catch {
        // The request may have crossed admission. Consume the incarnation even
        // if its current status looks idle; a delayed request cannot run later.
        cancelRequested = true;
        await this._cancel(pending);
      }
      if (signal?.aborted || this.closing || cancelRequested) await this._cancel(pending);
      const result = await this._settled(pending, args.timeoutSeconds * 1000 + this.cleanupTimeoutMs, operation.onOutput);
      this._persist(null);
      this._log('host.sandbox_settled', { job_id: pending.job_id, status: result.status });
      return { ...result, success: result.status === 'completed' && args.expectedExitCodes.includes(result.exit_code),
        workspace: this.workspace, cleanup_confirmed: true };
    } catch (error) {
      if (this.receipt.pending) {
        this.blocked = true;
        this.ready = false;
        this._log('host.sandbox_blocked', { reason: error.reason || 'sandbox_persistence_failed' });
      }
      throw error;
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async drainStream(streamId) {
    const operation = this.active;
    if (operation?.streamId === streamId) {
      try { await operation.promise; } catch { /* outcome is distinct from confirmed cleanup */ }
    }
    if (this.receipt.pending || this.blocked) throw workerError('sandbox_cleanup_unconfirmed');
  }
  async close() {
    this.closing = true;
    const operation = this.active;
    if (operation?.pending) await this._cancel(operation.pending);
    if (operation) {
      try { await operation.promise; } catch (error) { if (this.receipt.pending) throw error; }
    }
    if (this.receipt.pending) throw workerError('sandbox_cleanup_unconfirmed');
    this.ready = false;
  }
}

module.exports = { ExecutionBroker, validateCommand };
