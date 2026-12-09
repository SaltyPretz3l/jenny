'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRuntimeStoreIO } = require('./store-io');

// Durable records of tool-approval requests that wait for an answer (row 186).
// A pure data store: one validated JSON file, compare-and-set status changes,
// hard caps. It never looks outside its own file and starts no work.

const CURRENT_SCHEMA = 2;
const FILE_NAME = 'parked-decisions.json';
const PARKED_DECISION_LIMITS = Object.freeze({ total: 32, perSession: 4, recordBytes: 16 * 1024,
  previewChars: 240, labelChars: 120, guidanceChars: 2400, idChars: 256, lifetimeMs: 7 * 24 * 60 * 60 * 1000,
  fileBytes: 1024 * 1024 });
const PARKED_STATUSES = Object.freeze(['parking', 'parked', 'approved', 'closing']);
const OPEN_STATUSES = Object.freeze(['parking', 'parked', 'approved']);
// `changed`: the owner allowed it, and the resumed turn found its subject no longer what was asked about.
const CLOSING_AS = Object.freeze(['denied', 'expired', 'changed']);
const APPLICATION_TURNS = Object.freeze(['', 'scheduled_check', 'wake', 'digest']);
// `guidance` (schema 2, row 229 R5.3): set only on an `approved` record, it makes the stored answer a Deny with
// guidance instead of an Allow: the resumed turn is told what to do instead of running the call.
const PRIVATE_KEYS = Object.freeze(['checkpoint_id', 'decision_id', 'visible_input_sha256',
  'effective_args_sha256', 'granted_at', 'guidance']);
const BEGIN_KEYS = Object.freeze(['trigger', 'session_id', 'project_id', 'work_id', 'turn_id', 'call_id',
  'tool_name', 'policy_decision_id', 'decision_id', 'visible_input_sha256', 'preview', 'origin']);
const RECORD_KEYS = Object.freeze(['schema_version', 'parked_id', 'kind', 'status', 'closing_as', 'trigger',
  'session_id', 'work_id', 'turn_id', 'call_id', 'tool_name', 'project_id', 'policy_decision_id',
  'decision_id', 'checkpoint_id', 'visible_input_sha256', 'effective_args_sha256', 'preview', 'origin',
  'parked_at', 'expires_at', 'granted_at', 'guidance']);
const UNAVAILABLE_COUNTS = Object.freeze({ total: PARKED_DECISION_LIMITS.total, session: PARKED_DECISION_LIMITS.perSession });
const SHA256 = /^[0-9a-f]{64}$/u;

class ParkedDecisionStoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message || code);
    this.name = 'ParkedDecisionStoreError';
    this.code = code;
    if (extra.scope !== undefined) this.scope = extra.scope;
    if (extra.oldest !== undefined) this.oldest = extra.oldest;
  }
}
const fail = (code, message, extra) => { throw new ParkedDecisionStoreError(code, message, extra); };

// Ids reject every control character; text may keep tab, newline and carriage return.
function hasControl(value, allowWhitespace) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (allowWhitespace && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, keys) => plain(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const safeTime = value => Number.isSafeInteger(value) && value >= 0;
const validId = (value, allowEmpty = false) => typeof value === 'string'
  && (allowEmpty || value.length > 0) && value.length <= PARKED_DECISION_LIMITS.idChars && !hasControl(value, false);
const validText = (value, max) => typeof value === 'string' && value.length <= max && !hasControl(value, true);
const validOrigin = value => hasExactKeys(value, ['application_turn', 'label'])
  && APPLICATION_TURNS.includes(value.application_turn)
  && validText(value.label, PARKED_DECISION_LIMITS.labelChars);

function clip(value, max) {
  if (typeof value !== 'string' || value.length <= max) return value;
  const end = /[\ud800-\udbff]/u.test(value[max - 1]) ? max - 1 : max;
  return value.slice(0, end);
}
function deepFreeze(record) {
  Object.freeze(record.origin);
  return Object.freeze(record);
}
const copyOut = record => deepFreeze({ ...record, origin: { ...record.origin } });
const byAge = (left, right) => left.parked_at - right.parked_at
  || (left.parked_id < right.parked_id ? -1 : left.parked_id > right.parked_id ? 1 : 0);

// Returns the name of the first invalid field, or null when the record is valid.
function invalidField(record) {
  if (!hasExactKeys(record, RECORD_KEYS)) return 'record';
  const checks = [
    ['schema_version', record.schema_version === CURRENT_SCHEMA],
    ['parked_id', validId(record.parked_id) && record.parked_id.startsWith('parked_')],
    ['kind', record.kind === 'tool_approval'],
    ['status', PARKED_STATUSES.includes(record.status)],
    ['closing_as', record.status === 'closing' ? CLOSING_AS.includes(record.closing_as) : record.closing_as === null],
    ['trigger', record.trigger === 'away' || record.trigger === 'timeout'],
    ['session_id', validId(record.session_id)], ['work_id', validId(record.work_id)],
    ['turn_id', validId(record.turn_id)], ['call_id', validId(record.call_id)],
    ['tool_name', validId(record.tool_name)],
    ['project_id', record.project_id === null || validId(record.project_id)],
    ['policy_decision_id', validId(record.policy_decision_id, true)],
    ['decision_id', validId(record.decision_id)],
    // A record closed straight from `parking` never got a checkpoint, so `closing` may still carry empty proofs.
    ['checkpoint_id', record.status === 'parking' ? record.checkpoint_id === ''
      : validId(record.checkpoint_id, record.status === 'closing')],
    ['visible_input_sha256', typeof record.visible_input_sha256 === 'string' && SHA256.test(record.visible_input_sha256)],
    ['effective_args_sha256', record.status === 'parking' || (record.status === 'closing' && record.effective_args_sha256 === '')
      ? record.effective_args_sha256 === ''
      : typeof record.effective_args_sha256 === 'string' && SHA256.test(record.effective_args_sha256)],
    ['preview', validText(record.preview, PARKED_DECISION_LIMITS.previewChars)],
    ['origin', validOrigin(record.origin)],
    ['parked_at', safeTime(record.parked_at)],
    ['expires_at', safeTime(record.expires_at) && record.expires_at === record.parked_at + PARKED_DECISION_LIMITS.lifetimeMs],
    ['granted_at', record.status === 'approved' ? Number.isSafeInteger(record.granted_at) : record.granted_at === null],
    ['guidance', record.guidance === null || (record.status === 'approved' && record.guidance !== ''
      && validText(record.guidance, PARKED_DECISION_LIMITS.guidanceChars))],
  ];
  const bad = checks.find(([, ok]) => !ok);
  if (bad) return bad[0];
  return Buffer.byteLength(JSON.stringify(record), 'utf8') > PARKED_DECISION_LIMITS.recordBytes ? 'record_bytes' : null;
}

// One step per version; version N's step turns a version N document into N + 1.
const UPGRADE_STEPS = Object.freeze({
  // 1 -> 2: every record gains `guidance`, unset. A record that is not an object is left for _sanitize to drop.
  1: document => ({ ...document, schema_version: 2,
    records: document.records.map(record => (plain(record) ? { ...record, schema_version: 2, guidance: null } : record)) }),
});
function upgradeDocument(document) {
  let current = document;
  while (current.schema_version < CURRENT_SCHEMA) {
    const step = UPGRADE_STEPS[current.schema_version];
    if (typeof step !== 'function') throw new Error('parked_decisions_unknown_version');
    current = step(current);
  }
  return current;
}

class ParkedDecisionStore {
  constructor(directory, { io = createRuntimeStoreIO(), now = Date.now, randomUUID = crypto.randomUUID, logger = null } = {}) {
    if (typeof directory !== 'string' || !directory || typeof io?.readJson !== 'function'
      || typeof io?.writeJsonAtomic !== 'function') throw new TypeError('parked_decisions_dependencies_invalid');
    this.directory = path.resolve(directory);
    this.file = path.join(this.directory, FILE_NAME);
    this.io = io;
    this.now = now;
    this.randomUUID = randomUUID;
    this.logger = logger;
    this.records = [];
    this.loaded = false;
    this.usable = true;
  }

  available() { this._load(); return this.usable; }

  begin(input) {
    this._writable();
    if (!hasExactKeys(input, BEGIN_KEYS)) fail('invalid', 'fields');
    const bad = [['trigger', input.trigger === 'away' || input.trigger === 'timeout'],
      ['session_id', validId(input.session_id)], ['project_id', input.project_id === null || validId(input.project_id)],
      ['work_id', validId(input.work_id)], ['turn_id', validId(input.turn_id)], ['call_id', validId(input.call_id)],
      ['tool_name', validId(input.tool_name)], ['policy_decision_id', validId(input.policy_decision_id, true)],
      ['decision_id', validId(input.decision_id)],
      ['visible_input_sha256', typeof input.visible_input_sha256 === 'string' && SHA256.test(input.visible_input_sha256)],
      ['preview', typeof input.preview === 'string'],
      ['origin', hasExactKeys(input.origin, ['application_turn', 'label'])
        && APPLICATION_TURNS.includes(input.origin.application_turn) && typeof input.origin.label === 'string']]
      .find(([, ok]) => !ok);
    if (bad) fail('invalid', bad[0]);
    if (this.records.some(r => r.work_id === input.work_id && r.call_id === input.call_id)) fail('duplicate', 'call');
    const { total, perSession } = PARKED_DECISION_LIMITS;
    if (this.records.length >= total) fail('capacity', 'total', { scope: 'total' });
    // A `closing` record is leaving (its cancel waits for the chat to go idle) and holds no place in the chat's four.
    const mine = this.records.filter(r => r.session_id === input.session_id && r.status !== 'closing').sort(byAge);
    // `oldest` is the oldest one still waiting: one the owner has allowed is never pushed out by a fifth.
    const waiting = mine.find(r => r.status === 'parked');
    if (mine.length >= perSession) fail('capacity', 'session', { scope: 'session', oldest: waiting ? copyOut(waiting) : null });
    const parkedAt = this.now();
    if (!safeTime(parkedAt)) fail('invalid', 'now');
    const parkedId = `parked_${this.randomUUID()}`;
    if (this.records.some(r => r.parked_id === parkedId)) fail('duplicate', 'parked_id');
    const record = { schema_version: CURRENT_SCHEMA, parked_id: parkedId, kind: 'tool_approval', status: 'parking',
      closing_as: null, trigger: input.trigger, session_id: input.session_id, work_id: input.work_id,
      turn_id: input.turn_id, call_id: input.call_id, tool_name: input.tool_name, project_id: input.project_id,
      policy_decision_id: input.policy_decision_id, decision_id: input.decision_id, checkpoint_id: '',
      visible_input_sha256: input.visible_input_sha256, effective_args_sha256: '',
      preview: clip(input.preview, PARKED_DECISION_LIMITS.previewChars),
      origin: { application_turn: input.origin.application_turn, label: clip(input.origin.label, PARKED_DECISION_LIMITS.labelChars) },
      parked_at: parkedAt, expires_at: parkedAt + PARKED_DECISION_LIMITS.lifetimeMs, granted_at: null, guidance: null };
    const field = invalidField(record);
    if (field) fail('invalid', field);
    this._commit([...this.records, record]);
    return copyOut(record);
  }

  confirm(parkedId, proof) {
    this._writable();
    if (!hasExactKeys(proof, ['checkpoint_id', 'effective_args_sha256']) || !validId(proof.checkpoint_id)
      || typeof proof.effective_args_sha256 !== 'string' || !SHA256.test(proof.effective_args_sha256)) fail('invalid', 'proof');
    return this._transition(parkedId, ['parking'], () => ({ status: 'parked', checkpoint_id: proof.checkpoint_id,
      effective_args_sha256: proof.effective_args_sha256 }));
  }

  // `guidance` makes the stored answer a Deny with guidance (see PRIVATE_KEYS); omitted, it is an Allow.
  approve(parkedId, { guidance = null } = {}) {
    this._writable();
    if (guidance !== null && (typeof guidance !== 'string' || !guidance)) fail('invalid', 'guidance');
    const at = this.now();
    return this._transition(parkedId, ['parked'], record => (at >= record.expires_at ? null
      : { status: 'approved', granted_at: at, guidance: guidance === null ? null : clip(guidance, PARKED_DECISION_LIMITS.guidanceChars) }));
  }

  revert(parkedId) {
    this._writable();
    return this._transition(parkedId, ['approved'], () => ({ status: 'parked', granted_at: null, guidance: null }));
  }

  close(parkedId, closingAs) {
    this._writable();
    if (!CLOSING_AS.includes(closingAs)) fail('invalid', 'closing_as');
    const existing = this._find(parkedId);
    if (existing?.status === 'closing' && existing.closing_as === closingAs) return copyOut(existing);
    return this._transition(parkedId, OPEN_STATUSES, () => ({ status: 'closing', closing_as: closingAs, granted_at: null, guidance: null }));
  }

  remove(parkedId) {
    this._writable();
    if (!this._find(parkedId)) return false;
    this._commit(this.records.filter(r => r.parked_id !== parkedId));
    return true;
  }

  removeForSession(sessionId) {
    this._writable();
    const kept = this.records.filter(r => r.session_id !== sessionId);
    const removed = this.records.length - kept.length;
    if (removed) this._commit(kept);
    return removed;
  }

  get(parkedId) {
    this._load();
    const record = this.usable ? this._find(parkedId) : null;
    return record ? copyOut(record) : null;
  }

  findForCall({ work_id: workId, call_id: callId } = {}) {
    this._load();
    const record = this.usable ? this.records.find(r => r.work_id === workId && r.call_id === callId) : null;
    return record ? copyOut(record) : null;
  }

  list({ session_id: sessionId, statuses = ['parked'] } = {}) {
    this._load();
    if (!Array.isArray(statuses) || !statuses.every(status => PARKED_STATUSES.includes(status))) fail('invalid', 'statuses');
    if (!this.usable) return [];
    return this.records.filter(r => statuses.includes(r.status) && (sessionId === undefined || r.session_id === sessionId))
      .sort(byAge).map(copyOut);
  }

  expired(nowMs = this.now()) {
    this._load();
    if (!this.usable) return [];
    return this.records.filter(r => OPEN_STATUSES.includes(r.status) && r.expires_at <= nowMs).sort(byAge).map(copyOut);
  }

  counts(sessionId) {
    this._load();
    if (!this.usable) return { ...UNAVAILABLE_COUNTS };
    return { total: this.records.length,
      session: this.records.filter(r => r.session_id === sessionId && r.status !== 'closing').length };
  }

  _find(parkedId) {
    return typeof parkedId === 'string' ? this.records.find(r => r.parked_id === parkedId) : undefined;
  }

  // Compare-and-set: `change` returns the fields to merge, or null to refuse.
  _transition(parkedId, fromStatuses, change) {
    if (!validId(parkedId)) fail('invalid', 'parked_id');
    const current = this._find(parkedId);
    if (!current || !fromStatuses.includes(current.status)) return null;
    const patch = change(current);
    if (!patch) return null;
    const next = { ...current, ...patch, origin: { ...current.origin } };
    const field = invalidField(next);
    if (field) fail('invalid', field);
    this._commit(this.records.map(r => (r === current ? next : r)));
    return copyOut(next);
  }

  _writable() {
    this._load();
    if (!this.usable) fail('unavailable', 'parked_decisions_unavailable');
  }

  _commit(next) {
    const previous = this.records;
    this.records = next;
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      this.io.writeJsonAtomic(this.file, { schema_version: CURRENT_SCHEMA, records: next });
    } catch (_error) {
      this.records = previous;
      fail('write_failed', 'parked_decisions_write_failed');
    }
  }

  _load() {
    if (this.loaded) return;
    this.loaded = true;
    const result = this.io.readJson(this.file, { maxBytes: PARKED_DECISION_LIMITS.fileBytes });
    if (result.status === 'missing') return;
    try {
      if (result.status !== 'ok' || !plain(result.value) || !Array.isArray(result.value.records)
        || !Number.isSafeInteger(result.value.schema_version) || result.value.schema_version < 1
        || result.value.schema_version > CURRENT_SCHEMA) throw new Error('parked_decisions_unreadable');
      this.records = this._sanitize(upgradeDocument(result.value).records);
    } catch (_error) {
      this.records = [];
      this.usable = false;
    }
  }

  _sanitize(records) {
    const kept = [];
    const ids = new Set();
    const calls = new Set();
    for (const record of records) {
      const callKey = JSON.stringify([record?.work_id, record?.call_id]);
      const reason = invalidField(record) ? 'invalid' : ids.has(record.parked_id) ? 'duplicate_id'
        : calls.has(callKey) ? 'duplicate_call' : kept.length >= PARKED_DECISION_LIMITS.total ? 'over_capacity' : null;
      if (reason) {
        const parkedId = validId(record?.parked_id) ? record.parked_id : '';
        if (typeof this.logger?.warn === 'function') this.logger.warn('parked_decisions.record_dropped', { parked_id: parkedId, reason });
        continue;
      }
      ids.add(record.parked_id);
      calls.add(callKey);
      kept.push({ ...record, origin: { ...record.origin } });
    }
    return kept;
  }
}

function toParkedView(record) {
  const view = { ...record, origin: { ...record.origin } };
  for (const key of PRIVATE_KEYS) delete view[key];
  return deepFreeze(view);
}

module.exports = { ParkedDecisionStore, ParkedDecisionStoreError, toParkedView, PARKED_DECISION_LIMITS,
  PARKED_STATUSES, upgradeDocument };
