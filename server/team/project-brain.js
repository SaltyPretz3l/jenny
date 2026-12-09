'use strict';

const crypto = require('node:crypto');

const { hostFailure } = require('../api-contract');
const { isFeatureEnabledByDefault } = require('../../services/feature-flags');
const { LIMITS } = require('./collab-contract');
const { isBodyText, isLabel, newCollabId, validateBrainDoc } = require('./collab-schemas');
const { PROJECT_BUCKET } = require('./event-scope');
const { brainBlockText } = require('./project-brain-block');
const { projectAudience } = require('./project-visibility');
const { safeLogger } = require('./safe-logger');
const { channelProject } = require('../../services/host/team-chat-schema');

// Row 223 Phase 4 (decision C10, plan section 3.4): the shared project brain's operations on a team host. The router
// has already authorized the row (the one function: `project.brain.read` for a reader, `project.brain` for a writer
// or admin, `project.brain.admin` for a project admin), on an active team project only.
//
// | operation                         | row                 | who                     |
// |-----------------------------------|---------------------|-------------------------|
// | team.project.brief.get            | project.brain.read  | readers, writers, admins |
// | team.project.decisions.list       | project.brain.read  | readers, writers, admins |
// | team.project.brief.set            | project.brain       | writers, admins          |
// | team.project.decisions.add        | project.brain       | writers, admins          |
// | team.project.decisions.update     | project.brain       | writers, admins          |
// | team.project.decisions.archive    | project.brain       | writers, admins          |
// | team.project.decisions.delete     | project.brain.admin | project admins (archived only) |
// | team.project.decisions.restore    | project.brain.admin | project admins           |
//
// Every write names the document's `expected_rev` (`team_brain_conflict` when it moved), runs with no await between
// its read and its write, is audited before it is written (the project audit: kind and the new rev, ids only; an audit
// that cannot be written refuses the change), and tells the project's audience `team_project_brain_changed` (ids and
// the rev). A decision's `source_ref` is checked again here: a message of one of this project's channels the saver may
// read now, or a row of one of this project's conversations the saver may read now (`team_brain_source_invalid`).
// At most DECISIONS_MAX decisions, archived ones included, and the file bound (`team_brain_full`).
//
// `blockFor(projectId)` is what Jenny reads (project-brain-block.js): the brief, JENNY.md when asked for and the host
// offers project files (the confined project read, folders.readListed, at most JENNY_MD_MAX_BYTES: no link, no hard
// link, no path outside the folder), and the active decisions. Any failure is no block, never a throw. JENNY.md is read
// when it changed, not on every turn: a turn looks the file up (no bytes read) and compares its identity (device, inode,
// size, modification time) with the one remembered for the project; at most JENNY_MD_PROJECTS_MAX projects are remembered.
//
// Off: `JENNY_ENABLE_TEAM_PROJECT_BRAIN=0` or `JENNY_ENABLE_TEAM_COLLAB=0` answers `team_brain_off` and Jenny reads
// nothing. Logs carry ids, counts and reason words only, never a brief, a title, a body, a name or a path.

const OPERATIONS = Object.freeze({
  briefGet: 'team.project.brief.get', decisionsList: 'team.project.decisions.list', briefSet: 'team.project.brief.set',
  add: 'team.project.decisions.add', update: 'team.project.decisions.update', archive: 'team.project.decisions.archive',
  remove: 'team.project.decisions.delete', restore: 'team.project.decisions.restore',
});
const READS = new Set([OPERATIONS.briefGet, OPERATIONS.decisionsList]);
const ALL = new Set(Object.values(OPERATIONS));
const CHANGED_EVENT = 'team_project_brain_changed';
const JENNY_MD = 'JENNY.md';
const JENNY_MD_PROJECTS_MAX = 32;

/** Whether the project brain is on (the kill switches, default on). */
function projectBrainEnabled(env = process.env) {
  return isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_PROJECT_BRAIN, true)
    && isFeatureEnabledByDefault(env.JENNY_ENABLE_TEAM_COLLAB, true);
}

const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };
// A file's identity as one comparable string, or null when the confined read gave none.
const identityKey = (identity) => {
  const parts = identity && typeof identity === 'object' ? [identity.dev, identity.ino, identity.size, identity.mtimeNs] : [];
  return parts.length === 4 && parts.every((part) => part !== undefined) ? parts.join(':') : null;
};
const invalid = () => hostFailure('invalid', 'invalid_command_parameters');

/**
 * store: project-brain-store.js. directory: the member directory (the project audience). audit(entry): the project
 * audit's append ({ ok }). chat(): the chat store (getMessage). backend(): the application backend (sessionStore).
 * authorize(actor, action, resource): the one authorization function. folders: { readListed } (the confined read).
 * fileTools(projectId): whether this host offers project files for that project now. nameOf(memberId): a name or null.
 */
function createProjectBrain({
  store, directory, audit, chat = () => null, backend = () => null, authorize, folders = null,
  fileTools = () => false, nameOf = () => null, logger = null, clock = Date.now, randomBytes = crypto.randomBytes,
  enabled = projectBrainEnabled(),
} = {}) {
  if (!store || typeof store.read !== 'function' || typeof audit !== 'function' || typeof authorize !== 'function') {
    throw new TypeError('createProjectBrain requires a store, audit and authorize.');
  }
  const log = safeLogger(logger);
  const off = () => hostFailure('unavailable', 'team_brain_off');
  const sourceInvalid = () => hostFailure('invalid', 'team_brain_source_invalid');
  const jennyMdAvailable = (projectId) => attempt(() => fileTools(projectId) === true, false) && typeof folders?.readListed === 'function';

  function announce(call, projectId, rev) {
    try {
      call.publish?.(CHANGED_EVENT, { project_id: projectId, rev },
        { audience: projectAudience(directory, projectId), bucket: `${PROJECT_BUCKET}${projectId}` });
    } catch {
      log('WARN', 'team_project_brain.publish_failed', { project_id: projectId });
    }
  }

  const allowed = (deviceId, action, resource) => attempt(() => authorize({ device_id: deviceId }, action, resource)?.ok === true, false);

  // Whether `ref` names something in this project that this device may read now.
  function sourceReadable(ref, projectId, deviceId) {
    if (ref === undefined || ref === null) return true;
    if (ref.kind === 'message') {
      if (channelProject(ref.channel_id) !== projectId || !allowed(deviceId, 'chat.read', { kind: 'channel', id: ref.channel_id })) return false;
      const read = attempt(() => chat()?.getMessage?.(ref.channel_id, ref.message_id));
      return read?.ok === true && read.message?.deleted === null;
    }
    const sessions = attempt(() => backend()?.sessionStore);
    if (attempt(() => sessions?.peekSessionSummary?.(ref.session_id)?.project_id) !== projectId) return false;
    if (!allowed(deviceId, 'session.read', { kind: 'session', id: ref.session_id })) return false;
    const rows = attempt(() => sessions.peekSessionMessages(ref.session_id), []);
    return Array.isArray(rows) && rows.some((row) => (row?.id === ref.message_id || row?.turn_id === ref.message_id)
      && row.kind !== 'team_message_rejected' && !(row.kind === 'team_message' && row.deleted));
  }

  // Row 223 Phase 7 (C6): whether a decision's source is known to be gone now (a deleted or pruned message, a deleted
  // conversation or row), so its link can say so. What cannot be read for another reason is not called gone. One list
  // call reads a conversation's rows once.
  function sourceGone(projectId) {
    const ids = new Map(); // session id -> the ids of its standing rows, or null
    const standing = (sessionId) => {
      if (!ids.has(sessionId)) {
        const sessions = attempt(() => backend()?.sessionStore);
        const inProject = attempt(() => sessions?.peekSessionSummary?.(sessionId)?.project_id) === projectId;
        const rows = inProject ? attempt(() => (typeof sessions.peekSession === 'function' ? sessions.peekSession(sessionId)?.messages : sessions.peekSessionMessages(sessionId))) : []; // cache-neutral
        ids.set(sessionId, !sessions || !Array.isArray(rows) ? null : new Set(rows.filter((row) => row && row.kind !== 'team_message_rejected'
          && !(row.kind === 'team_message' && row.deleted)).flatMap((row) => [row.id, row.turn_id])));
      }
      return ids.get(sessionId);
    };
    return (ref) => {
      if (ref.kind === 'message') {
        const read = attempt(() => chat()?.getMessage?.(ref.channel_id, ref.message_id));
        return read?.ok === true && (read.message === null || read.message.deleted !== null);
      }
      const known = standing(ref.session_id);
      return known !== null && !known.has(ref.message_id);
    };
  }

  const view = (doc) => ({ rev: doc.rev, brief: { ...doc.brief }, decisions: doc.decisions.map((item) => ({ ...item,
    source_ref: item.source_ref ? { ...item.source_ref } : null })) });

  // One write: read, rev check, the change, the bounds, audit first, the write, the event.
  function change(params, call, kind, mutate) {
    const read = store.read(params.project_id);
    if (!read.ok) return read;
    const doc = read.brain;
    if (params.expected_rev !== doc.rev) return hostFailure('conflict', 'team_brain_conflict');
    const now = new Date(clock()).toISOString();
    const next = structuredClone(doc);
    const refused = mutate(next, now);
    if (refused) return refused;
    next.rev = doc.rev + 1;
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > LIMITS.BRAIN_FILE_MAX_BYTES) return hostFailure('limit', 'team_brain_full');
    if (validateBrainDoc(next, params.project_id).ok !== true) return invalid();
    const audited = attempt(() => audit({ kind, project_id: params.project_id, actor_member_id: call.actor.member_id,
      detail: { rev: next.rev } }));
    if (audited?.ok !== true) return hostFailure('unavailable', 'team_audit_unavailable', '', true);
    const written = store.write(params.project_id, next);
    if (!written.ok) return written;
    announce(call, params.project_id, next.rev);
    log('INFO', 'team_project_brain.changed', { project_id: params.project_id, rev: next.rev, kind,
      decisions: next.decisions.length });
    return { ok: true, ...view(next) };
  }

  const decisionAt = (doc, id) => doc.decisions.findIndex((item) => item.id === id);

  const handlers = {
    [OPERATIONS.briefGet]: (params) => {
      const read = store.read(params.project_id);
      return read.ok ? { ok: true, rev: read.brain.rev, brief: { ...read.brain.brief },
        jenny_md_available: jennyMdAvailable(params.project_id) } : read;
    },
    [OPERATIONS.decisionsList]: (params) => {
      const read = store.read(params.project_id);
      if (!read.ok) return read;
      const { rev, decisions } = view(read.brain);
      const gone = sourceGone(params.project_id);
      return { ok: true, rev, decisions: decisions.map((item) => (item.source_ref && gone(item.source_ref) ? { ...item, source_gone: true } : item)) };
    },
    [OPERATIONS.briefSet]: (params, call) => {
      if (!isBodyText(params.text, LIMITS.BRIEF_MAX_CHARS)) return invalid();
      return change(params, call, 'brain_brief_changed', (doc, now) => {
        doc.brief = { text: params.text, updated_by: call.actor.member_id, updated_at: now, rev: doc.brief.rev + 1,
          include_jenny_md: params.include_jenny_md === true };
      });
    },
    [OPERATIONS.add]: (params, call) => {
      const title = typeof params.title === 'string' ? params.title.trim() : '';
      if (!isLabel(title, 1, LIMITS.DECISION_TITLE_MAX_CHARS) || !isBodyText(params.body, LIMITS.DECISION_BODY_MAX_CHARS)) return invalid();
      if (!sourceReadable(params.source_ref, params.project_id, call.actor.device_id)) return sourceInvalid();
      return change(params, call, 'brain_decision_added', (doc, now) => {
        if (doc.decisions.length >= LIMITS.DECISIONS_MAX) return hostFailure('limit', 'team_brain_full');
        doc.decisions.push({ id: newCollabId('dec_', clock(), randomBytes), title, body: params.body,
          created_by: call.actor.member_id, created_at: now, updated_at: now, source_ref: params.source_ref ?? null,
          archived: false });
        return null;
      });
    },
    [OPERATIONS.update]: (params, call) => {
      const title = typeof params.title === 'string' ? params.title.trim() : undefined;
      if (title !== undefined && !isLabel(title, 1, LIMITS.DECISION_TITLE_MAX_CHARS)) return invalid();
      if (params.body !== undefined && !isBodyText(params.body, LIMITS.DECISION_BODY_MAX_CHARS)) return invalid();
      return change(params, call, 'brain_decision_changed', (doc, now) => {
        const at = decisionAt(doc, params.decision_id);
        if (at < 0 || doc.decisions[at].archived) return hostFailure('forbidden', 'team_decision_not_found');
        doc.decisions[at] = { ...doc.decisions[at], ...(title === undefined ? {} : { title }),
          ...(params.body === undefined ? {} : { body: params.body }), updated_at: now };
        return null;
      });
    },
    [OPERATIONS.archive]: (params, call) => flag(params, call, 'brain_decision_archived', true),
    [OPERATIONS.restore]: (params, call) => flag(params, call, 'brain_decision_restored', false),
    [OPERATIONS.remove]: (params, call) => change(params, call, 'brain_decision_deleted', (doc) => {
      const at = decisionAt(doc, params.decision_id);
      if (at < 0) return hostFailure('forbidden', 'team_decision_not_found');
      if (!doc.decisions[at].archived) return hostFailure('conflict', 'team_decision_not_archived');
      doc.decisions.splice(at, 1);
      return null;
    }),
  };

  // Archive (a writer) or restore (an admin): the decision must be in the other state.
  function flag(params, call, kind, archived) {
    return change(params, call, kind, (doc, now) => {
      const at = decisionAt(doc, params.decision_id);
      if (at < 0 || doc.decisions[at].archived === archived) return hostFailure('forbidden', 'team_decision_not_found');
      doc.decisions[at] = { ...doc.decisions[at], archived, updated_at: now };
      return null;
    });
  }

  async function dispatch(command, call) {
    if (!enabled) return off();
    const handler = handlers[command.operation];
    return handler ? handler(call.params, call) : hostFailure('invalid', 'unsupported_operation');
  }

  // The text of a project's JENNY.md (null: absent, refused, binary) by project, least recently used first, with the file identity it was read at.
  const jennyMds = new Map();

  // The project's JENNY.md text: the one remembered while the file is the same, else read again.
  async function jennyMdOf(projectId) {
    const look = await folders.readListed(projectId, JENNY_MD, 0);
    if (look?.ok !== true) { jennyMds.delete(projectId); return null; }
    const key = identityKey(look.identity);
    const held = jennyMds.get(projectId);
    if (key !== null && held?.key === key) { jennyMds.delete(projectId); jennyMds.set(projectId, held); return held.text; }
    const file = await folders.readListed(projectId, JENNY_MD, LIMITS.JENNY_MD_MAX_BYTES);
    const text = file?.ok === true && Buffer.isBuffer(file.bytes) && !file.bytes.includes(0)
      ? new TextDecoder('utf-8').decode(file.bytes, { stream: file.size > file.bytes.length }) : null;
    jennyMds.delete(projectId);
    // Kept by the identity of the file the bytes came from (it may have changed since the look).
    const readKey = file?.ok === true ? identityKey(file.identity) : null;
    if (readKey !== null) {
      jennyMds.set(projectId, { key: readKey, text });
      while (jennyMds.size > JENNY_MD_PROJECTS_MAX) jennyMds.delete(jennyMds.keys().next().value);
    }
    return text;
  }

  /** The block Jenny reads for this project, or null (off, nothing in it, or anything failed). */
  async function blockFor(projectId) {
    if (!enabled) return null;
    try {
      const read = store.read(projectId);
      if (read.ok !== true) return null;
      const jennyMd = read.brain.brief.include_jenny_md === true && jennyMdAvailable(projectId) ? await jennyMdOf(projectId) : null;
      return brainBlockText({ brain: read.brain, jennyMd, nameOf });
    } catch {
      log('WARN', 'team_project_brain.block_failed', { project_id: projectId });
      return null;
    }
  }

  return Object.freeze({
    handles: (operation) => ALL.has(operation),
    isRead: (operation) => READS.has(operation),
    dispatch,
    blockFor,
  });
}

module.exports = { createProjectBrain, projectBrainEnabled };
