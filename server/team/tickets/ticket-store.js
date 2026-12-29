'use strict';

// Row 272: the tickets of a team host's projects on disk, `<profile>/team-project-tickets/<project_id>/`:
//
//   t/<number>.json   one ticket (ticket-schema.js), the truth
//   counter.json      the last number given; written before the ticket it numbers, so a number is never used twice
//   index.json        a checkpoint of the rows kept in memory, never the truth
//   drafts.json       the tickets Jenny has drafted that nobody has answered, and which of her replies read the tickets (ticket-proposals.js)
//
// One change writes one ticket file (a create writes the counter too); nothing here rewrites the other tickets. The checkpoint is
// removed before the first write after it and written again when the project has been quiet for CHECKPOINT_MS, and at `flush`. When it
// is missing, broken, or names other tickets than the folder holds, the rows are read back from the ticket files in slices of
// SLICE_MS, with the event loop given back between them; `open` waits for that. The checkpoint's own rows are checked in the same slices.
//
// `open(projectId)` is the only wait. The handle it answers is synchronous: a caller that reads, decides and writes with no await in
// between cannot be interleaved with another change. After the wait the caller asks again whether the member may act.
//
// A ticket file refused for its content is set aside once (`<number>.refused-<ms>.json`, project-doc-store.js `readDocument`), its number
// stays used, and the rest still load. A newer schema or a passing fs error leaves everything as it is and the project answers
// unavailable; the next `open` tries again. Links are never followed. A deleted ticket is kept TICKET_TRASH_MS, then removed when its
// project is opened and by the daily sweep. The folder goes with its project (`remove`, `prune`) and rides the team export.
// Log lines carry a project id, a count or a reason word, never a title, a label, a name or a path.

const fs = require('node:fs');
const path = require('node:path');

const { hostFailure } = require('../../api-contract');
const { createDiskAdmission } = require('../../resource-limits');
const { logCode, writeText } = require('../../../services/host/durable-json');
const { isIso } = require('../../../services/host/team-chat-schema');
const { removeTreeSync } = require('../../../services/fs-remove-no-follow');
const { LIMITS, SCHEMA_VERSIONS, STORE_DIRS } = require('../collab-contract');
const { checkVersion, closed, fail, isCollabId } = require('../collab-schemas');
const { isId, isSessionId } = require('../ids');
const { isCount, isPlainObject, isProjectId } = require('../member-schema');
const { readDocument } = require('../project-doc-store');
const { safeLogger } = require('../safe-logger');
const { ticketStoragePreset } = require('../storage-presets');
const { NUMBER_MAX, isClosedState, isDay, isFollow, isNumber, isSource, isState, isTag, isTitle, rowOf, validateTicket } = require('./ticket-schema');

const TICKET_FILE = /^(\d{1,6})(\.refused-\d{1,16})?\.json$/u;
const CHECKPOINT_MS = 10_000; // the whole index is written: not after every comment of a busy hour
const CHECKPOINT_MAX_BYTES = 32 * 1024 * 1024;
const SMALL_MAX_BYTES = 4 * 1024;
const DRAFTS_MAX_BYTES = 2 * 1024 * 1024;
const SLICE_MS = 8;
const SWEEP_FIRST_MS = 5 * 60 * 1000;
const SWEEP_MS = 24 * 60 * 60 * 1000;
const PRUNE_MAX = 4096;
const VERSION = SCHEMA_VERSIONS.project_ticket;
const ROW_KEYS = ['number', 'rev', 'title', 'state', 'assignee', 'label', 'due', 'created_by', 'created_at', 'updated_at', 'closed_at', 'comments',
  'suggested', 'follows', 'source', 'chats', 'deleted_at'];

const yieldLoop = () => new Promise((resolve) => { setImmediate(resolve); });
// For a long loop: gives the event loop back whenever SLICE_MS have passed. Answers nothing to wait for in between.
function sliced() {
  let end = performance.now() + SLICE_MS;
  return () => (performance.now() < end ? undefined : yieldLoop().then(() => { end = performance.now() + SLICE_MS; }));
}
const isMember = (value) => isId('member', value);
const nullOr = (value, check) => value === null || check(value);

function isRow(row) {
  return closed(row, ROW_KEYS) && isNumber(row.number) && isCount(row.rev) && isTitle(row.title) && isState(row.state)
    && nullOr(row.assignee, isMember) && nullOr(row.label, isTag) && nullOr(row.due, isDay) && isMember(row.created_by)
    && isIso(row.created_at) && isIso(row.updated_at) && (isClosedState(row.state) ? isIso(row.closed_at) : row.closed_at === null)
    && isCount(row.comments) && nullOr(row.suggested, (value) => closed(value, ['id', 'at']) && isCollabId('sug_', value.id) && isIso(value.at)) && Array.isArray(row.follows) && row.follows.every(isFollow)
    && nullOr(row.source, isSource) && Array.isArray(row.chats) && row.chats.every(isSessionId) && nullOr(row.deleted_at, isIso);
}

const emptyUsage = () => ({ bytes: 0, members: new Map() });

function usageValid(usage) {
  return closed(usage, ['bytes', 'members']) && isCount(usage.bytes) && isPlainObject(usage.members)
    && Object.entries(usage.members).every(([id, size]) => isMember(id) && isCount(size));
}
const usageFromDoc = (usage) => ({ bytes: usage.bytes, members: new Map(Object.entries(usage.members)) });
const usageToDoc = (usage) => ({ bytes: usage.bytes, members: Object.fromEntries([...usage.members.entries()].filter(([, size]) => size > 0)) });

// Attributes each activity entry to its author, each follow row to its follower, and the rest to its creator (JB-730).
function ticketUsageOf(ticket, totalBytes) {
  const members = new Map();
  let attributed = 0;
  for (const entry of ticket.activity) {
    const size = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    attributed += size;
    members.set(entry.by, (members.get(entry.by) ?? 0) + size);
  }
  for (const follow of ticket.follows) {
    const size = Buffer.byteLength(JSON.stringify(follow), 'utf8');
    attributed += size;
    members.set(follow.member_id, (members.get(follow.member_id) ?? 0) + size);
  }
  const base = Math.max(0, totalBytes - attributed);
  if (base > 0) members.set(ticket.created_by, (members.get(ticket.created_by) ?? 0) + base);
  return { bytes: totalBytes, members };
}

function applyUsageDelta(target, prev, next) {
  target.bytes = Math.max(0, target.bytes - prev.bytes + next.bytes);
  for (const [id, size] of prev.members) {
    const left = (target.members.get(id) ?? 0) - size;
    if (left > 0) target.members.set(id, left);
    else target.members.delete(id);
  }
  for (const [id, size] of next.members) {
    if (size > 0) target.members.set(id, (target.members.get(id) ?? 0) + size);
  }
}

function resolveStorageCaps(storage, limits) {
  const base = ticketStoragePreset(storage);
  if (!limits || typeof limits !== 'object') return base;
  const pick = (key) => (Number.isSafeInteger(limits[key]) && limits[key] >= 1 ? limits[key] : base[key]);
  return Object.freeze({ projectBytes: pick('projectBytes'), teamBytes: pick('teamBytes'), memberBytes: pick('memberBytes') });
}

function checkpointValid(doc, projectId) {
  const version = checkVersion(doc, VERSION);
  if (version) return version;
  return closed(doc, ['schema_version', 'project_id', 'rows', 'usage']) && doc.project_id === projectId && Array.isArray(doc.rows) && usageValid(doc.usage)
    ? { ok: true } : fail('shape_invalid');
}

function counterValid(doc) {
  const version = checkVersion(doc, VERSION);
  if (version) return version;
  return closed(doc, ['schema_version', 'last']) && isCount(doc.last) && doc.last <= NUMBER_MAX ? { ok: true } : fail('shape_invalid');
}

/**
 * validateDrafts(doc, projectId): the drafts file's check (ticket-proposals.js). timers and clock are injected by tests.
 * Answers { open, remove, prune, start, flush, dispose }.
 */
function createTicketStore({
  userDataPath, logger = null, clock = Date.now, timers = { setTimeout, clearTimeout }, validateDrafts = () => ({ ok: true }),
  storage = null, limits = null, diskRoots = null, statfs = null,
} = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) throw new TypeError('createTicketStore requires userDataPath.');
  const root = path.join(userDataPath, STORE_DIRS.project_tickets);
  const log = safeLogger(logger);
  const caps = resolveStorageCaps(storage, limits);
  let diskExtra = 0;
  const admitDisk = createDiskAdmission(diskRoots ?? [userDataPath], { ...(statfs ? { statfs } : {}), logger: log, extraBytes: () => diskExtra });
  const held = new Map(); // project id -> its loaded state
  const totals = new Map(); // project id -> { bytes, members: Map } across loaded and cold projects (JB-730)
  let coldScanned = false;
  const loading = new Map(); // project id -> the load in flight
  const removals = new Map(); // project id -> how often it was removed: a load that began before a removal is not held
  let sweepTimer = null;
  let disposed = false;
  const unavailable = () => hostFailure('unavailable', 'team_tickets_unavailable', '', true);
  const writeFailed = () => hostFailure('persistence', 'team_ticket_write_failed', '', true);
  const folderOf = (projectId) => path.join(root, projectId);
  const fileOf = (projectId, name) => path.join(root, projectId, name);
  const ticketFile = (projectId, number) => path.join(root, projectId, 't', `${number}.json`);

  // A folder of ours that is really a folder: true, absent: false, a link or anything else: a throw.
  function realFolder(target) {
    let stat;
    try { stat = fs.lstatSync(target); } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Object.assign(new Error('ticket_folder_invalid'), { code: 'ENOTDIR' });
    return true;
  }

  function read(projectId, file, maxBytes, validate, setAside) {
    return readDocument({ file, maxBytes, validate, setAside,
      log: (event, fields) => log('WARN', `team_tickets.${event}`, { project_id: projectId, ...fields }) });
  }

  function setAsideTicket(projectId, number) {
    return (reason) => {
      try { fs.renameSync(ticketFile(projectId, number), path.join(root, projectId, 't', `${number}.refused-${clock()}.json`)); } catch (error) {
        log('WARN', 'team_tickets.set_aside_failed', { project_id: projectId, reason: logCode(error) });
        return false;
      }
      log('WARN', 'team_tickets.set_aside', { project_id: projectId, reason });
      return true;
    };
  }

  const readTicket = (projectId, number) => read(projectId, ticketFile(projectId, number), LIMITS.TICKET_FILE_MAX_BYTES,
    (doc) => validateTicket(doc, projectId, number), setAsideTicket(projectId, number));

  // The numbers in the folder: those with a ticket, and the highest ever seen there (a refused file keeps its number).
  function numbersIn(projectId) {
    const numbers = [];
    let last = 0;
    if (!realFolder(folderOf(projectId)) || !realFolder(path.join(folderOf(projectId), 't'))) return { numbers, last };
    for (const name of fs.readdirSync(path.join(folderOf(projectId), 't'))) {
      const match = TICKET_FILE.exec(name);
      const number = match ? Number(match[1]) : 0;
      if (!isNumber(number) || !name.startsWith(String(number))) continue;
      last = Math.max(last, number);
      if (!match[2]) numbers.push(number);
    }
    return { numbers, last };
  }

  // The checkpoint's rows when it is this folder's, else null. A bad one is only a missing one: it is removed.
  async function checkpointRows(projectId, numbers) {
    const file = fileOf(projectId, 'index.json');
    const got = read(projectId, file, CHECKPOINT_MAX_BYTES, (doc) => checkpointValid(doc, projectId),
      () => { fs.rmSync(file, { force: true }); return true; });
    if (!got.ok) throw Object.assign(new Error('checkpoint_unavailable'), { code: 'EAGAIN' });
    if (!got.doc || got.doc.rows.length !== numbers.length) return null;
    const rows = new Map();
    const pause = sliced();
    for (const row of got.doc.rows) {
      if (!isRow(row)) { fs.rmSync(file, { force: true }); return null; }
      rows.set(row.number, row);
      await pause();
    }
    return numbers.every((number) => rows.has(number)) ? { rows, usage: usageFromDoc(got.doc.usage), ticketUsage: new Map() } : null;
  }

  async function rebuilt(projectId, numbers) {
    const rows = new Map();
    const usage = emptyUsage();
    const ticketUsage = new Map();
    const pause = sliced();
    for (const number of numbers) {
      const got = readTicket(projectId, number);
      if (!got.ok) throw Object.assign(new Error('ticket_unavailable'), { code: 'EAGAIN' });
      if (got.doc) {
        rows.set(number, rowOf(got.doc));
        const entry = ticketUsageOf(got.doc, Buffer.byteLength(JSON.stringify(got.doc), 'utf8'));
        ticketUsage.set(number, entry);
        applyUsageDelta(usage, emptyUsage(), entry);
      }
      await pause();
    }
    log('INFO', 'team_tickets.index_rebuilt', { project_id: projectId, tickets: rows.size });
    return { rows, usage, ticketUsage };
  }

  async function load(projectId) {
    const { numbers, last } = numbersIn(projectId);
    const counter = read(projectId, fileOf(projectId, 'counter.json'), SMALL_MAX_BYTES, counterValid,
      () => { fs.rmSync(fileOf(projectId, 'counter.json'), { force: true }); return true; });
    if (!counter.ok) throw Object.assign(new Error('counter_unavailable'), { code: 'EAGAIN' });
    const drafts = read(projectId, fileOf(projectId, 'drafts.json'), DRAFTS_MAX_BYTES, (doc) => validateDrafts(doc, projectId),
      () => { fs.rmSync(fileOf(projectId, 'drafts.json'), { force: true }); return true; });
    if (!drafts.ok) throw Object.assign(new Error('drafts_unavailable'), { code: 'EAGAIN' });
    const kept = numbers.length > 0 ? await checkpointRows(projectId, numbers) : { rows: new Map(), usage: emptyUsage(), ticketUsage: new Map() };
    const loaded = kept ?? await rebuilt(projectId, numbers);
    return { projectId, rows: loaded.rows, usage: loaded.usage, ticketUsage: loaded.ticketUsage, last: Math.max(last, counter.doc?.last ?? 0), drafts: { drafts: drafts.doc?.drafts ?? [], read: drafts.doc?.read ?? [] }, clean: kept !== null, timer: null };
  }

  // ---- the checkpoint ----

  function checkpoint(state) {
    timers.clearTimeout(state.timer);
    state.timer = null;
    if (state.clean || held.get(state.projectId) !== state || state.rows.size === 0) return;
    try {
      writeText(fileOf(state.projectId, 'index.json'), JSON.stringify({
        schema_version: VERSION, project_id: state.projectId, rows: [...state.rows.values()], usage: usageToDoc(state.usage),
      }));
      state.clean = true;
    } catch (error) {
      log('WARN', 'team_tickets.checkpoint_failed', { project_id: state.projectId, reason: logCode(error) });
    }
  }

  function schedule(state) {
    timers.clearTimeout(state.timer);
    if (disposed) return;
    state.timer = timers.setTimeout(() => checkpoint(state), CHECKPOINT_MS);
    state.timer?.unref?.();
  }

  // Before a write: a checkpoint that will no longer be true must be gone first. A failure refuses the write.
  function soil(state) {
    if (state.clean) fs.rmSync(fileOf(state.projectId, 'index.json'), { force: true });
    state.clean = false;
    schedule(state);
  }

  // Deleted tickets past their time. One that cannot be removed now stays for the next sweep.
  function sweep(state) {
    const cutoff = clock() - LIMITS.TICKET_TRASH_MS;
    let removed = 0;
    for (const row of [...state.rows.values()]) {
      if (row.deleted_at === null || Date.parse(row.deleted_at) > cutoff) continue;
      try {
        const prev = prevUsageOf(state, row.number);
        soil(state);
        fs.rmSync(ticketFile(state.projectId, row.number), { force: true });
        state.rows.delete(row.number);
        state.ticketUsage.delete(row.number);
        applyUsageDelta(state.usage, prev, emptyUsage());
        removed += 1;
      } catch (error) {
        log('WARN', 'team_tickets.sweep_failed', { project_id: state.projectId, reason: logCode(error) });
        break;
      }
    }
    if (removed > 0) log('INFO', 'team_tickets.swept', { project_id: state.projectId, removed });
  }

  // ---- storage bounds (JB-730) ----

  function prevUsageOf(state, number) {
    if (state.ticketUsage.has(number)) return state.ticketUsage.get(number);
    if (!state.rows.has(number)) return emptyUsage();
    const got = readTicket(state.projectId, number);
    if (!got.ok || !got.doc) return emptyUsage();
    const entry = ticketUsageOf(got.doc, Buffer.byteLength(JSON.stringify(got.doc), 'utf8'));
    state.ticketUsage.set(number, entry);
    return entry;
  }

  // Fast cold-project measurement: reads checkpoint `usage` when valid; falls back to stat sizes without JSON parsing.
  // Returns null on a transient read error so a failed read is never cached as 0.
  function measureColdProject(projectId) {
    const index = read(projectId, fileOf(projectId, 'index.json'), CHECKPOINT_MAX_BYTES, (doc) => checkpointValid(doc, projectId), () => false);
    if (!index.ok) return null;
    if (index.doc) return usageFromDoc(index.doc.usage);
    const usage = emptyUsage();
    try {
      for (const number of numbersIn(projectId).numbers) {
        const stat = fs.lstatSync(ticketFile(projectId, number));
        if (stat.isFile() && !stat.isSymbolicLink()) usage.bytes += stat.size;
      }
      return usage;
    } catch {
      return null;
    }
  }

  function syncColdTotals() {
    if (coldScanned) return;
    let complete = true;
    for (const id of projectFolders()) {
      if (held.has(id) || totals.has(id)) continue;
      const measured = measureColdProject(id);
      if (measured) totals.set(id, measured);
      else complete = false;
    }
    if (complete) coldScanned = true;
  }

  function teamTotalBytes() {
    let total = 0;
    for (const usage of totals.values()) total += usage.bytes;
    return total;
  }

  function memberTotalBytes(memberId) {
    let total = 0;
    for (const usage of totals.values()) total += usage.members.get(memberId) ?? 0;
    return total;
  }

  function checkStorage(state, ticket, nextBytes, { by = null, bypassCap = false } = {}) {
    const prev = prevUsageOf(state, ticket.number);
    const next = ticketUsageOf(ticket, nextBytes);
    const delta = nextBytes - prev.bytes;
    if (delta <= 0 || bypassCap === true) return { ok: true, prev, next };
    diskExtra = delta;
    if (!admitDisk()) return { ok: false, failure: hostFailure('unavailable', 'disk_pressure', '', true) };
    if (state.usage.bytes + delta > caps.projectBytes) return { ok: false, failure: hostFailure('limit', 'team_ticket_limit') };
    syncColdTotals();
    if (teamTotalBytes() + delta > caps.teamBytes) return { ok: false, failure: hostFailure('limit', 'team_ticket_limit') };
    // Charge growth against the acting member so one capped creator cannot lock out teammates on their tickets.
    if (typeof by === 'string' && by) {
      if (memberTotalBytes(by) + delta > caps.memberBytes) return { ok: false, failure: hostFailure('limit', 'team_ticket_limit') };
    } else {
      for (const [memberId, nextMemberBytes] of next.members) {
        const memberDelta = nextMemberBytes - (prev.members.get(memberId) ?? 0);
        if (memberDelta > 0 && memberTotalBytes(memberId) + memberDelta > caps.memberBytes) {
          return { ok: false, failure: hostFailure('limit', 'team_ticket_limit') };
        }
      }
    }
    return { ok: true, prev, next };
  }

  // ---- the handle ----

  function handleOf(state) {
    const { projectId, rows } = state;
    const gone = () => held.get(projectId) !== state;
    // One guarded write: the checkpoint first, then `write`.
    function guarded(write) {
      if (gone()) return unavailable();
      try {
        soil(state);
        write();
        return { ok: true };
      } catch (error) {
        log('WARN', 'team_tickets.write_failed', { project_id: projectId, reason: logCode(error) });
        return writeFailed();
      }
    }
    function preparePut(ticket, options) {
      if (validateTicket(ticket, projectId, ticket?.number).ok !== true) {
        log('WARN', 'team_tickets.write_refused', { project_id: projectId, reason: 'shape_invalid' });
        return { ok: false, failure: writeFailed() };
      }
      const body = JSON.stringify(ticket);
      const nextBytes = Buffer.byteLength(body, 'utf8');
      if (nextBytes > LIMITS.TICKET_FILE_MAX_BYTES) return { ok: false, failure: hostFailure('limit', 'team_ticket_limit') };
      const checked = checkStorage(state, ticket, nextBytes, options);
      if (!checked.ok) return checked;
      return { ok: true, body, prev: checked.prev, next: checked.next };
    }
    function commitPut(ticket, prepared) {
      const written = guarded(() => writeText(ticketFile(projectId, ticket.number), prepared.body));
      if (written.ok) {
        rows.set(ticket.number, rowOf(ticket));
        state.ticketUsage.set(ticket.number, prepared.next);
        applyUsageDelta(state.usage, prepared.prev, prepared.next);
      }
      return written;
    }
    function put(ticket, options = {}) {
      if (gone()) return unavailable();
      const prepared = preparePut(ticket, options);
      if (!prepared.ok) return prepared.failure;
      if (typeof options.before === 'function') {
        const refused = options.before();
        if (refused) return refused;
      }
      return commitPut(ticket, prepared);
    }
    return Object.freeze({
      projectId,
      rows: () => rows.values(),
      row: (number) => rows.get(number) ?? null,
      /** The stored ticket, the caller's own copy; { ok: true, ticket: null } for a number with none. */
      get(number) {
        if (gone()) return unavailable();
        if (!rows.has(number)) return { ok: true, ticket: null };
        const got = readTicket(projectId, number);
        if (!got.ok) return unavailable();
        if (got.doc) {
          if (!state.ticketUsage.has(number)) state.ticketUsage.set(number, ticketUsageOf(got.doc, Buffer.byteLength(JSON.stringify(got.doc), 'utf8')));
          return { ok: true, ticket: got.doc };
        }
        // Set aside, or gone from under us: the row was not true.
        const prev = state.ticketUsage.get(number);
        guarded(() => rows.delete(number));
        if (prev) { state.ticketUsage.delete(number); applyUsageDelta(state.usage, prev, emptyUsage()); }
        return { ok: true, ticket: null };
      },
      put,
      /**
       * build(number) answers the new ticket for the next number, which is spent even when the ticket cannot be written. before(number),
       * when given, runs before anything is written and may answer a refusal.
       */
      add(build, before = () => null, options = {}) {
        if (gone()) return unavailable();
        const number = state.last + 1;
        if (number > NUMBER_MAX) return hostFailure('limit', 'team_ticket_limit');
        const ticket = build(number);
        const prepared = preparePut(ticket, options);
        if (!prepared.ok) return prepared.failure;
        const refused = before(number);
        if (refused) return refused;
        const counted = guarded(() => writeText(fileOf(projectId, 'counter.json'), JSON.stringify({ schema_version: VERSION, last: number })));
        if (!counted.ok) return counted;
        state.last = number;
        const written = commitPut(ticket, prepared);
        return written.ok ? { ok: true, ticket } : written;
      },
      drafts: () => structuredClone(state.drafts),
      /** { drafts, read }: ticket-proposals.js. */
      putDrafts({ drafts, read: given }) {
        const doc = { schema_version: VERSION, project_id: projectId, drafts, read: given };
        if (validateDrafts(doc, projectId).ok !== true) return writeFailed();
        if (gone()) return unavailable();
        try { writeText(fileOf(projectId, 'drafts.json'), JSON.stringify(doc)); } catch (error) {
          log('WARN', 'team_tickets.write_failed', { project_id: projectId, reason: logCode(error) });
          return writeFailed();
        }
        state.drafts = structuredClone({ drafts, read: given });
        return { ok: true };
      },
    });
  }

  /** `{ ok: true, project }`, the project's handle once its rows are in memory, or a failure to try again. */
  async function open(projectId) {
    if (disposed || !isProjectId(projectId)) return unavailable();
    let state = held.get(projectId);
    if (!state) {
      let flight = loading.get(projectId);
      if (!flight) {
        flight = load(projectId).finally(() => { if (loading.get(projectId) === flight) loading.delete(projectId); });
        loading.set(projectId, flight);
      }
      const before = removals.get(projectId) ?? 0;
      try { state = await flight; } catch (error) {
        log('WARN', 'team_tickets.open_failed', { project_id: projectId, reason: logCode(error) });
        return unavailable();
      }
      if (held.has(projectId)) state = held.get(projectId);
      else if (disposed || (removals.get(projectId) ?? 0) !== before) return unavailable();
      else {
        held.set(projectId, state);
        totals.set(projectId, state.usage);
        if (!state.clean) schedule(state);
        sweep(state);
      }
    }
    return { ok: true, project: handleOf(state) };
  }

  /** Forgets the project and deletes its folder; true when nothing of it is left. A load in flight ends with nothing held. */
  function remove(projectId) {
    if (!isProjectId(projectId)) return false;
    const state = held.get(projectId);
    if (state) timers.clearTimeout(state.timer);
    held.delete(projectId);
    totals.delete(projectId);
    loading.delete(projectId);
    removals.set(projectId, (removals.get(projectId) ?? 0) + 1);
    try { removeTreeSync(folderOf(projectId)); return true; } catch (error) {
      log('WARN', 'team_tickets.remove_failed', { project_id: projectId, reason: logCode(error) });
      return false;
    }
  }

  function projectFolders() {
    try { return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => isProjectId(entry.name)).map((entry) => entry.name).slice(0, PRUNE_MAX); } catch (error) {
      if (error?.code !== 'ENOENT') log('WARN', 'team_tickets.list_failed', { reason: logCode(error) });
      return [];
    }
  }

  /** Removes the folders of projects that no longer exist; a check that throws keeps the folder. Answers how many went. */
  function prune(isLive) {
    return projectFolders().filter((projectId) => {
      try { if (isLive(projectId) !== false) return false; } catch { return false; }
      return remove(projectId);
    }).length;
  }

  async function sweepAll() {
    for (const projectId of projectFolders()) {
      if (disposed) return;
      const state = held.get(projectId);
      if (state) sweep(state);
      else await open(projectId); // opening sweeps
    }
  }

  function arm(delay) {
    if (disposed) return;
    sweepTimer = timers.setTimeout(() => { void sweepAll().finally(() => arm(SWEEP_MS)); }, delay);
    sweepTimer?.unref?.();
  }

  const flush = () => { for (const state of held.values()) checkpoint(state); };

  return Object.freeze({
    open, remove, prune, flush, sweepAll,
    start: () => { if (sweepTimer === null) arm(SWEEP_FIRST_MS); },
    dispose() {
      timers.clearTimeout(sweepTimer);
      flush();
      disposed = true;
      for (const state of held.values()) timers.clearTimeout(state.timer);
      held.clear();
      totals.clear();
      coldScanned = false;
    },
  });
}

module.exports = { CHECKPOINT_MS, createTicketStore };
