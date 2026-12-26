'use strict';

// Bounded, append-only audit log of membership changes: team-audit.json,
// schema 9, read with a 2 MiB cap. Entries carry ids and a display-name
// snapshot, never a key, an address or an invite string. Project entries
// (schema 2, TEAM_PROJECTS_SPEC slice 3-1) carry a `project_id` and ids only:
// no display name, project name or path. Schema 3 adds the kind
// `audit_log_reset`, schema 4 the kind `member_profile_changed` (row 170) and
// schema 5 the chat channel kinds (row 173), schema 6 the pairing kinds (row 218), schema 7 the daily channel
// brief kinds (row 226), schema 8 the execution kind and schema 9 scoped channels and invite handovers. An older host refuses a newer
// schema and never sets it aside. Schema 1
// to 8 files are upgraded explicitly on load (schema 1 entries gain `project_id: null`) and
// written as schema 9 by the next append or reconcile.
//
// At host start the member store reads `startState()`. A file refused for its
// content is set aside (`setAsideAndReset`) and the fresh log's first entry,
// `audit_log_reset` (actor null: the host itself), carries the member store's
// revision and names the kept file; a log missing beside a committed member
// store starts the same way (`resetMissing`).
//
// Audit first: the member store appends the entry before its mutation commits
// and stamps it with `store_rev`, the revision the store will hold once the
// commit lands. `reconcile(storeRev)` runs on open and marks tail entries
// above the store's revision `applied: false` (a crash left an entry for a
// change that did not happen, never a change with no entry); when its write
// fails, the store runs it again before its next audited append.
//
// `floor_seq` is the lowest sequence number that may still be present: every
// entry with a smaller seq was dropped to stay inside the bounds. It starts at
// 1 and only moves forward. The strict load, the bounds and the durable write
// are the shared mechanics in `bounded-log.js`.

const { hostFailure } = require('../api-contract');
const {
  BoundedLogFile, LOG_DOCUMENT_KEYS, boundLogDocument, emptyLogDocument, validLogDocument,
} = require('./bounded-log');
const { isId } = require('./ids');
const {
  hasExactKeys, isCleanText, isCount, isPlainObject, isProjectId,
} = require('./member-schema');
const { safeLogger } = require('./safe-logger');
const { channelKind, channelProject } = require('../../services/host/team-chat-schema');

const AUDIT_SCHEMA_VERSION = 9;
const AUDIT_LIMITS = Object.freeze({
  MAX_ENTRIES: 5000,
  MAX_BYTES: 2 * 1024 * 1024,
  MAX_PAGE: 100,
  MAX_BATCH: 8,
  RECONCILE_SCAN: 256,
  MAX_DETAIL_CHARS: 160,
});

// `invite_name_taken` (owner decision E79): a join refused for a taken name, its detail the invite id and the
// count, never the name tried. `member_profile_changed` (row 170): a member changed their own name or this device's
// label; `name` is the new name when it changed, never the old one.
const AUDIT_KINDS = Object.freeze([
  'invite_created', 'invite_redeemed', 'invite_revoked', 'member_admitted', 'role_changed',
  'member_revoked', 'member_left', 'device_added', 'device_revoked', 'owner_transferred', 'recovery_used',
  'team_renamed', 'audit_log_reset', 'invite_name_taken', 'member_profile_changed',
]);

// Row 173: a custom team chat channel archived, unarchived or deleted (services/host/team-chat-host.js
// `chatAudit`). The actor is the member who did it; `name` is the channel's name when it is clean text, else null;
// the detail is `channel_id=<id>`. Not membership kinds: kept apart as the project kinds are.
const CHAT_AUDIT_KINDS = Object.freeze(['chat_channel_archived', 'chat_channel_unarchived', 'chat_channel_deleted']);

// Row 218: a pairing code opened, its invite handed over and redeemed, or keys without the code refused
// (server/team/pairing/pair-host.js). The actor is the owner; the detail is `pair_id=<id>`, plus
// `invite_id=<id>` (used) or `count=<n>` (refused, once per pairing). Never the code or a key.
const PAIR_AUDIT_KINDS = Object.freeze(['pair_opened', 'pair_used', 'pair_refused', 'pair_handed_over']);

// Row 226: a daily channel brief set or changed, run, or paused because its setter lost the right
// (server/team/channel-briefs.js, written through services/host/team-chat-host.js `chatAuditWriter`), on every channel
// kind, project channels included. The actor is the member who set it (the setter for a run or a pause); the detail is
// `channel_id=<id>,on=0|1` (set), `channel_id=<id>,result=<word>,chats=N,channels=N,decisions=N,projects=N,dropped=N`
// (run) or `channel_id=<id>` (paused): counts and a result word, never a name, a model or a word of what was read.
const BRIEF_AUDIT_KINDS = Object.freeze(['channel_brief_set', 'channel_brief_run', 'channel_brief_paused']);

// Row 145 E1: the owner turned commands in Docker on or off, or dependency prepare
// (server/team/execution/team-execution-host.js, written through `chatAuditWriter`). The actor is the owner; the detail
// is `enabled=0|1 dep_prepare=0|1`; no path, image or project.
const EXECUTION_AUDIT_KINDS = Object.freeze(['execution_changed']);

// The schema that brought each kind added after schema 2: an older file holding one is refused on upgrade.
const KIND_SINCE = Object.freeze({ audit_log_reset: 3, member_profile_changed: 4,
  ...Object.fromEntries(CHAT_AUDIT_KINDS.map((kind) => [kind, 5])),
  ...Object.fromEntries(PAIR_AUDIT_KINDS.map((kind) => [kind, 6])),
  pair_handed_over: 9,
  ...Object.fromEntries(BRIEF_AUDIT_KINDS.map((kind) => [kind, 7])),
  ...Object.fromEntries(EXECUTION_AUDIT_KINDS.map((kind) => [kind, 8])) });

// Kinds about one shared project: `project_id` set, `name` always null.
// `project_reconciled` is produced by slice 3-4's start-up reconcile.
const PROJECT_AUDIT_KINDS = Object.freeze([
  'project_created', 'project_member_added', 'project_role_changed', 'project_member_removed',
  'project_owner_self_added', 'project_deleting', 'project_deleted', 'project_reconciled',
]);

const ALL_KINDS = Object.freeze([...AUDIT_KINDS, ...CHAT_AUDIT_KINDS, ...PAIR_AUDIT_KINDS, ...BRIEF_AUDIT_KINDS,
  ...EXECUTION_AUDIT_KINDS, ...PROJECT_AUDIT_KINDS]);
const READ_ORDERS = Object.freeze(['oldest', 'newest']);

const ENTRY_KEYS_V1 = ['seq', 'at', 'kind', 'actor_member_id', 'subject_member_id', 'subject_device_id', 'name',
  'detail', 'store_rev', 'applied'];
const ENTRY_KEYS = [...ENTRY_KEYS_V1, 'project_id'];

// A detail is a short machine-readable note ("role=read_only"). It may not look
// like a key (a long base64url run) or an invite or address code.
const DETAIL_PATTERN = new RegExp(`^[A-Za-z0-9_=,.: -]{0,${AUDIT_LIMITS.MAX_DETAIL_CHARS}}$`, 'u');
const KEY_LIKE = /[A-Za-z0-9_-]{32,}/u;
const SECRET_PREFIX = /jteam(addr)?1_/iu;

function isNullOrId(kind, value) {
  return value === null || isId(kind, value);
}

// A chat entry naming a project's channel or sub-channel (row 223, row 226): `channel_id=<chan_project_...>` or
// `channel_id=<chan_psub_...>`, then optionally `,` and more fields. Such an id is a run of 40 or more id characters,
// which reads as a key, so a detail that opens with `channel_id=` and a valid channel id of those two kinds is checked
// without the id; what follows it is checked as any detail is. Nothing else is widened.
const CHANNEL_DETAIL = /^channel_id=(chan_(?:psub_)?project_[A-Za-z0-9_-]+?)((?:,.*)?)$/u;
const LONG_CHANNEL_KINDS = new Set(['project', 'project_sub']);

function keyFreeText(value) {
  const found = CHANNEL_DETAIL.exec(value);
  return found && LONG_CHANNEL_KINDS.has(channelKind(found[1])) ? `channel_id=${found[2]}` : value;
}

function isDetail(value) {
  return value === null || (typeof value === 'string' && DETAIL_PATTERN.test(value)
    && !KEY_LIKE.test(keyFreeText(value)) && !SECRET_PREFIX.test(value));
}

function auditChannelProject(entry) {
  if (!CHAT_AUDIT_KINDS.includes(entry.kind) && !BRIEF_AUDIT_KINDS.includes(entry.kind)) return null;
  const match = CHANNEL_DETAIL.exec(entry.detail);
  return match ? channelProject(match[1]) : null;
}

function validProjectFields(entry) {
  if (!PROJECT_AUDIT_KINDS.includes(entry.kind)) return entry.project_id === auditChannelProject(entry);
  return isProjectId(entry.project_id) && entry.name === null && entry.subject_device_id === null;
}

function validEntry(entry) {
  return isPlainObject(entry) && hasExactKeys(entry, ENTRY_KEYS)
    && Number.isSafeInteger(entry.seq) && entry.seq >= 1 && isCount(entry.at)
    && ALL_KINDS.includes(entry.kind) && validProjectFields(entry)
    && isNullOrId('member', entry.actor_member_id) && isNullOrId('member', entry.subject_member_id)
    && isNullOrId('device', entry.subject_device_id)
    && (entry.name === null || isCleanText(entry.name))
    && isDetail(entry.detail) && isCount(entry.store_rev) && typeof entry.applied === 'boolean';
}

function validDocument(doc) {
  return validLogDocument(doc, { schemaVersion: AUDIT_SCHEMA_VERSION, maxEntries: AUDIT_LIMITS.MAX_ENTRIES, validEntry });
}

function broughtLater(entry, version) {
  return isPlainObject(entry) && typeof entry.kind === 'string' && Object.hasOwn(KIND_SINCE, entry.kind)
    && KIND_SINCE[entry.kind] > version;
}

// The explicit migration to schema 9: a schema 1 document whose entries all
// have exactly the schema 1 keys gains `project_id: null` on every entry; a
// schema 2 to 8 document gains channel scope. None may hold a kind a later schema
// brought (KIND_SINCE). Each becomes a fresh schema 9 document held to every
// schema 9 rule. Returns null for anything else.
function upgradeDocument(doc) {
  if (!isPlainObject(doc) || !hasExactKeys(doc, LOG_DOCUMENT_KEYS)) return null;
  if (!Array.isArray(doc.entries) || doc.entries.length > AUDIT_LIMITS.MAX_ENTRIES) return null;
  if (![1, 2, 3, 4, 5, 6, 7, 8].includes(doc.schema_version)) return null;
  if (doc.entries.some((entry) => broughtLater(entry, doc.schema_version))) return null;
  let entries = doc.entries;
  if (doc.schema_version === 1) {
    if (!doc.entries.every((entry) => isPlainObject(entry) && hasExactKeys(entry, ENTRY_KEYS_V1))) return null;
    entries = doc.entries.map((entry) => ({ ...entry, project_id: null }));
  }
  // Schema 9 scopes historical channel events before the first audit read.
  entries = entries.map((entry) => entry?.project_id === null ? { ...entry, project_id: auditChannelProject(entry) } : entry);
  const upgraded = { ...doc, schema_version: AUDIT_SCHEMA_VERSION, entries };
  return validDocument(upgraded) ? upgraded : null;
}

function unavailable() {
  return hostFailure('unavailable', 'team_unavailable');
}

class AuditLog {
  constructor({
    filePath, clock = Date.now, logger = null, assertSafePath = null,
    readJson, writeJson, renameFile,
    maxEntries = AUDIT_LIMITS.MAX_ENTRIES, maxBytes = AUDIT_LIMITS.MAX_BYTES,
  } = {}) {
    if (typeof filePath !== 'string' || filePath.length === 0) throw new TypeError('AuditLog requires a filePath.');
    this.filePath = filePath;
    this._clock = clock;
    this._log = safeLogger(logger);
    this._maxEntries = Math.min(maxEntries, AUDIT_LIMITS.MAX_ENTRIES);
    this._maxBytes = Math.min(maxBytes, AUDIT_LIMITS.MAX_BYTES);
    // A failed write is logged once per failing stretch: the member store
    // retries an owed reconcile on request traffic.
    this._writeFailing = false;
    const fileLog = safeLogger(logger);
    this._file = new BoundedLogFile({
      filePath,
      readCapBytes: AUDIT_LIMITS.MAX_BYTES,
      parse: (stored) => (validDocument(stored) ? stored : upgradeDocument(stored)),
      emptyDocument: () => emptyLogDocument(AUDIT_SCHEMA_VERSION),
      events: { rejected: 'team_audit.rejected', writeFailed: 'team_audit.write_failed' },
      logger: (level, event, fields) => {
        if (event === 'team_audit.write_failed') {
          if (this._writeFailing) return;
          this._writeFailing = true;
        }
        fileLog(level, event, fields);
      },
      assertSafePath,
      readJson,
      writeJson,
      renameFile,
    });
  }

  // Strict load. An unreadable or invalid file marks the log broken and is
  // never rewritten.
  _load() {
    return this._file.load();
  }

  floorSeq() {
    const doc = this._load();
    return doc ? doc.floor_seq : null;
  }

  // The highest `store_rev` any entry carries (0 for an empty or absent log),
  // or null when the log cannot be read, busy or refused (`startState()` says
  // which).
  highestStoreRev() {
    const doc = this._load();
    if (!doc) return null;
    return doc.entries.reduce((high, entry) => Math.max(high, entry.store_rev), 0);
  }

  // The log at host start: 'ok', 'absent' (no file yet), 'busy' (a passing read
  // failure), or why it is refused: 'content', 'newer_schema', 'unsafe_path', 'os'.
  startState() {
    if (this._load()) return this._file.wasAbsent() ? 'absent' : 'ok';
    return this._file.readFailing() ? 'busy' : this._file.refusal();
  }

  // Sets a file refused for its content aside and writes the fresh log's first
  // entry. Answers { ok: true }, or { ok: false } with `stage` 'busy' when the
  // rename was refused for a moment (the file is where it was) or 'write' when
  // the entry could not be written; no stage when the rename is refused for good.
  setAsideAndReset(storeRev) {
    const moved = this._file.setAside({ now: this._clock() });
    if (!moved.ok) return moved.passing ? { ok: false, stage: 'busy' } : { ok: false };
    const detail = `kept=${moved.keptName}`;
    return this._writeReset(storeRev, isDetail(detail) ? detail : null);
  }

  // A log missing beside a member store that has committed (audit first means
  // it had entries): the fresh log says so instead of reading as healthy.
  resetMissing(storeRev) {
    return this._writeReset(storeRev, 'log=missing');
  }

  _writeReset(storeRev, detail) {
    const written = this.append([{ kind: 'audit_log_reset', store_rev: storeRev, detail }]);
    return written.ok ? { ok: true } : { ok: false, stage: 'write' };
  }

  // Marks tail entries whose store_rev is above the member store's revision as
  // not applied. Bounded: it stops at the first entry the store already holds.
  reconcile(storeRev) {
    const doc = this._load();
    if (!doc) return unavailable();
    let marked = 0;
    const stop = Math.max(0, doc.entries.length - AUDIT_LIMITS.RECONCILE_SCAN);
    const next = doc.entries.map((entry) => ({ ...entry }));
    for (let index = next.length - 1; index >= stop; index -= 1) {
      if (next[index].store_rev <= storeRev) break;
      if (next[index].applied) {
        next[index].applied = false;
        marked += 1;
      }
    }
    if (marked === 0) return { ok: true, marked };
    // Bounded like an append: an upgraded schema 1 file near the cap grows by
    // `project_id` on every entry, and a write past the read cap would leave the
    // log unreadable for good.
    const written = this._persist(this._bounded({ ...doc, entries: next }));
    if (!written.ok) return written;
    this._log('WARN', 'team_audit.unapplied_marked', { count: marked });
    return { ok: true, marked };
  }

  _persist(candidate) {
    if (!this._file.persist(candidate)) return hostFailure('persistence', 'team_store_failed');
    this._writeFailing = false;
    return { ok: true };
  }

  // Appends one to eight entries in a single durable write. Nothing is held in
  // memory unless the write succeeded.
  append(inputs) {
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > AUDIT_LIMITS.MAX_BATCH) {
      throw new TypeError('append takes one to eight entries.');
    }
    const doc = this._load();
    if (!doc) return unavailable();
    const at = this._clock();
    let seq = doc.next_seq;
    const added = inputs.map((input) => ({
      seq: seq++,
      at,
      kind: input.kind,
      actor_member_id: input.actor_member_id ?? null,
      subject_member_id: input.subject_member_id ?? null,
      subject_device_id: input.subject_device_id ?? null,
      name: input.name ?? null,
      detail: input.detail ?? null,
      store_rev: input.store_rev,
      applied: true,
      project_id: input.project_id ?? auditChannelProject(input),
    }));
    if (!added.every(validEntry)) throw new TypeError('Invalid audit entry.');
    const candidate = this._bounded({
      schema_version: AUDIT_SCHEMA_VERSION,
      floor_seq: doc.floor_seq,
      next_seq: seq,
      entries: [...doc.entries, ...added],
    });
    const written = this._persist(candidate);
    if (!written.ok) return written;
    return { ok: true, seqs: added.map((entry) => entry.seq) };
  }

  // Drops the oldest entries until the document fits both bounds, and records
  // the new floor.
  _bounded(candidate) {
    return boundLogDocument(candidate, { maxEntries: this._maxEntries, maxBytes: this._maxBytes });
  }

  // Pages at most 100 entries. Oldest first (the default): entries with seq
  // greater than `cursor`. Newest first (`order: 'newest'`): entries with seq
  // below `cursor`, where cursor 0 starts at the newest entry.
  read({ cursor = 0, limit = AUDIT_LIMITS.MAX_PAGE, order = 'oldest' } = {}) {
    const doc = this._load();
    if (!doc) return unavailable();
    if (!isCount(cursor) || !Number.isSafeInteger(limit) || limit < 1 || !READ_ORDERS.includes(order)) {
      return hostFailure('invalid', 'team_cursor_invalid');
    }
    const size = Math.min(limit, AUDIT_LIMITS.MAX_PAGE);
    const rest = order === 'oldest'
      ? doc.entries.filter((entry) => entry.seq > cursor)
      : doc.entries.filter((entry) => cursor === 0 || entry.seq < cursor).reverse();
    const page = rest.slice(0, size).map((entry) => ({ ...entry }));
    return {
      ok: true,
      entries: page,
      next_cursor: rest.length > size ? page[page.length - 1].seq : null,
      floor_seq: doc.floor_seq,
    };
  }
}

module.exports = {
  AUDIT_SCHEMA_VERSION, AUDIT_LIMITS, AUDIT_KINDS, BRIEF_AUDIT_KINDS, CHAT_AUDIT_KINDS, EXECUTION_AUDIT_KINDS, PAIR_AUDIT_KINDS,
  PROJECT_AUDIT_KINDS,
  AuditLog,
};
