'use strict';

// The personal read side of Remote Control (row 229): what a paired phone may
// read of Desktop's chats and the two small writes it may make (create a chat,
// change its model or run mode). BackendService stays the owner of every chat;
// this module reads from it, builds fresh answers from named fields, and
// refuses anything above the phone's ceiling.
const { remoteError, isRemoteError } = require('./remote-errors');
const { REMOTE_LIMITS, KIB } = require('./remote-limits');
const { runModeIntent, transportCapabilities } = require('./remote-policy');
const { NO_AUTHORITY, RAISES_RUN_MODE, WIDENS_AUTO } = require('./remote-authority');
const {
  cleanText, projectActiveTurn, projectMessage, projectModel, projectProject, projectProposalPreview,
  projectSessionChanges, projectSessionRow, editPathsOf,
} = require('./remote-snapshot-projector');
const { createChatProposalStore } = require('../backend/chat-proposal-store');
const { sessionRootPath } = require('../backend/parked-approval-gate');
const { readRuns } = require('./remote-queue-adapter');
const { isPlain } = require('./remote-replay');
const { placeOf } = require('./remote-files-changes');
const { resolveContained } = require('../workspace-git-change-summary');
const { buildReasoningEffortOptions, normalizeReasoningEffort } = require('../../shared/reasoning-effort-profiles');
const { resolveDefaultChatModel } = require('../backend/backend-chat-model-resolution');

const GENERAL_PROJECT_ID = 'project_general';
const DEFAULT_PAGE = 30;
const DEFAULT_MESSAGES = 30;
const PROPOSALS_MAX = 20;
// R5.2: a snapshot page also stops at this many bytes of projected rows (the row limit alone could not bound it).
const PAGE_BYTES_MAX = 512 * KIB;
const TITLE_MAX = 120;
const PROJECTS_MAX = 256;
const MODELS_MAX = 200;
const TEAM_MODEL_PREFIX = 'team/';
const PALETTE_ID_RE = /^[a-z][a-z-]*$/;
const PALETTE_ID_MAX = 32;

const NO_PENDING = Object.freeze({ approvals: Object.freeze([]), questions: Object.freeze([]), parked: Object.freeze([]) });
const NO_COUNTS = Object.freeze({ approvals: 0, questions: 0, parked: 0 });

// A backend failure becomes a code-only refusal; the message never travels.
function mapBackendError(err) {
  if (isRemoteError(err)) return err;
  const code = err && typeof err === 'object' ? err.code : '';
  if (code === 'session_busy') return remoteError('session_busy');
  if (code === 'not_found' || code === 'session_not_found') return remoteError('not_found');
  return remoteError('not_reachable', 'backend');
}

async function guard(fn) {
  try {
    return await fn();
  } catch (err) {
    throw mapBackendError(err);
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// Desktop's theme as a phone is told it: the palette and whether it follows the system, or null when unknown.
function projectAppearance(appearance) {
  const paletteId = appearance?.paletteId;
  if (typeof paletteId !== 'string' || paletteId.length > PALETTE_ID_MAX || !PALETTE_ID_RE.test(paletteId)) return null;
  return { palette_id: paletteId, follow_system: appearance.followSystemTheme === true };
}

function readLimit(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > REMOTE_LIMITS.LIST_LIMIT_MAX) throw remoteError('invalid_request', 'bad_params');
  return value;
}

function createRemotePersonalAdapter({
  backendService,
  sessionAccess,
  listPending = () => NO_PENDING,
  countPending = () => NO_COUNTS,
  getBootEpoch,
  getEventCursor,
  getTeamsSummary = () => [],
  // Whether phones may open project files, asked on each call.
  isFilesEnabled = () => true,
  // Full Auto and the tools that drive this PC (remote-pc-adapter.js), or null where there are none.
  pc = null,
  // Desktop's appearance preferences as the runtime holds them.
  getAppearance = () => null,
  now = Date.now,
  // Test seam: the byte budget of one snapshot page.
  pageByteBudget = PAGE_BYTES_MAX,
} = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the personal adapter needs the backend and session access');
  if (typeof getBootEpoch !== 'function' || typeof getEventCursor !== 'function') {
    throw new TypeError('the personal adapter needs the boot epoch and the event cursor');
  }

  // What each listed model can do, from the last time the models were read.
  let capabilities = null;

  function readCursor() {
    const cursor = getEventCursor();
    return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  }

  // The injected reader's answer is already safe data; only its shape is fixed here.
  async function readPending(sessionId, full) {
    const pending = await guard(() => listPending(sessionId, { full }));
    const lists = pending && typeof pending === 'object' ? pending : NO_PENDING;
    return {
      approvals: Array.isArray(lists.approvals) ? lists.approvals : [],
      questions: Array.isArray(lists.questions) ? lists.questions : [],
      parked: Array.isArray(lists.parked) ? lists.parked : [],
    };
  }

  function peekActiveTurn(sessionId) {
    const store = backendService.sessionStore;
    try {
      const read = typeof store?.peekActiveTurn === 'function' ? store.peekActiveTurn : store?.getActiveTurn;
      const turn = typeof read === 'function' ? read.call(store, sessionId) : null;
      return turn && typeof turn === 'object' ? turn : null;
    } catch {
      return null;
    }
  }

  // R5.2: a list row only needs how many wait, so it asks for the count and builds no card.
  async function rowFor(summary, turns) {
    const counts = await guard(() => countPending(summary.id));
    return projectSessionRow(summary, {
      isRunning: turnOf(turns, summary.id) !== null,
      waitingCount: count(counts?.approvals) + count(counts?.questions) + count(counts?.parked),
    });
  }

  // List rows for chats the caller has already checked, in the order given; every active turn is read once.
  async function projectRows(summaries) {
    const turns = summaries.length ? activeTurns() : null;
    const rows = [];
    for (const summary of summaries) {
      const row = await rowFor(summary, turns);
      if (row) rows.push(row);
    }
    return rows;
  }

  function readProjects() {
    const service = backendService.projectApplicationService;
    if (!service || typeof service.listProjects !== 'function') throw remoteError('not_reachable', 'backend');
    const result = service.listProjects();
    if (!result || result.ok !== true || !Array.isArray(result.projects)) throw remoteError('not_reachable', 'backend');
    return result.projects.slice(0, PROJECTS_MAX).map(projectProject).filter(Boolean);
  }

  async function readModels() {
    const result = await guard(() => backendService.listModels());
    const entries = Array.isArray(result?.data) ? result.data : [];
    // An empty list is an engine that is not up yet: it is asked again.
    if (entries.length) capabilities = new Map(entries.map((entry) => [entry?.id, entry?.capabilities || null]));
    return entries.map(projectModel)
      .filter((model) => model && !model.id.startsWith(TEAM_MODEL_PREFIX))
      .slice(0, MODELS_MAX);
  }

  // Every chat's active turn in one read (R5.2 review): a per-chat peek builds the whole map each time.
  function activeTurns() {
    const store = backendService.sessionStore;
    if (typeof store?.listSessionRecords !== 'function') return null;
    try {
      return new Map(store.listSessionRecords().map((record) => [record?.id, record?.active_turn || null]));
    } catch {
      return null;
    }
  }

  function turnOf(turns, sessionId) {
    if (!turns) return peekActiveTurn(sessionId);
    const turn = turns.get(sessionId);
    return turn && typeof turn === 'object' ? turn : null;
  }

  async function bootstrap(actor) {
    // The cursor first: an event published while the rest is read is replayed, not lost.
    const cursor = readCursor();
    const projects = await guard(() => readProjects());
    const models = await readModels();
    const activeRuns = [];
    const turns = activeTurns();
    for (const summary of sessionAccess.listVisible()) {
      const turn = turnOf(turns, summary.id);
      const active = projectActiveTurn(turn);
      if (active) activeRuns.push({ session_id: summary.id, stream_id: active.stream_id, state: active.state });
      if (activeRuns.length >= REMOTE_LIMITS.LIST_LIMIT_MAX) break;
    }
    const counts = await guard(() => countPending());
    const teams = await guard(() => getTeamsSummary());
    const teamRows = Array.isArray(teams) ? teams.slice(0, REMOTE_LIMITS.LIST_LIMIT_MAX) : [];
    return {
      boot_epoch: String(getBootEpoch() || ''),
      cursor,
      // A phone shows its Team stop only when Desktop has joined a team.
      capabilities: { ...transportCapabilities(actor), team: teamRows.length > 0, files: isFilesEnabled() === true },
      appearance: projectAppearance(getAppearance()),
      device: { device_id: actor.device_id, label: actor.label },
      projects,
      models,
      active_runs: activeRuns,
      inbox_counts: {
        approvals: count(counts?.approvals), questions: count(counts?.questions), parked: count(counts?.parked),
      },
      teams_summary: teamRows,
    };
  }

  async function sessionsList(_actor, params = {}) {
    const projectId = typeof params.project_id === 'string' ? params.project_id : '';
    // The Jenny chat leads the unfiltered list; pinned chats come before the rest.
    const place = (row) => (!projectId && row.session_role === 'primary' ? 0 : (row.pinned === true ? 1 : 2));
    return pageOf(sessionAccess.listVisible().filter((row) => !projectId || row.project_id === projectId)
      .sort((a, b) => place(a) - place(b)), params);
  }

  function chatsArchived(_actor, params = {}) {
    return pageOf(sessionAccess.listArchived(), params);
  }

  async function pageOf(rows, params) {
    const limit = readLimit(params.limit, DEFAULT_PAGE);
    const cursor = typeof params.cursor === 'string' ? params.cursor : '';
    const at = cursor ? rows.findIndex((row) => row.id === cursor) : -1;
    // A cursor chat that left the list (archived, locked down) is refused, never read as page one again.
    if (cursor && at < 0) throw remoteError('invalid_request', 'bad_cursor');
    const start = at >= 0 ? at + 1 : 0;
    const page = rows.slice(start, start + limit);
    const sessions = await projectRows(page);
    const more = start + limit < rows.length && page.length > 0;
    return { sessions, next_cursor: more ? page[page.length - 1].id : null };
  }

  async function sessionsCreate(_actor, params = {}, { authority = NO_AUTHORITY } = {}) {
    const projectId = typeof params.project_id === 'string' ? params.project_id : '';
    const known = projectId === GENERAL_PROJECT_ID
      || (await guard(() => readProjects())).some((project) => project.project_id === projectId);
    if (!known) throw remoteError('not_found');
    // Only a title and a project from the phone: no path, no preferences, no run mode. The chat gets the run mode
    // Desktop would give it, except Auto, which it may only make while it may also switch a chat to it (JB-363).
    const request = { projectId };
    if (String(backendService.configService?.getState?.()?.defaultRunMode || '').trim().toLowerCase() === 'auto') {
      if (authority.isChecked()) authority.demand(RAISES_RUN_MODE);
      else request.preferences = { run_mode: 'ask' };
    }
    const title = cleanText(typeof params.title === 'string' ? params.title : '', TITLE_MAX).replace(/\s+/g, ' ');
    if (title) request.title = title;
    const created = await guard(() => backendService.createSession(request));
    const session = created && created.data;
    const row = session && typeof session === 'object' && typeof session.id === 'string'
      ? projectSessionRow(session, { isRunning: false, waitingCount: 0 }) : null;
    if (!row) throw remoteError('not_reachable', 'backend');
    return { session: row };
  }

  function indexToolResultMeta(rawRows) {
    const map = new Map();
    for (const row of rawRows) {
      if (!row || typeof row !== 'object') continue;
      const result = row.tool_result && typeof row.tool_result === 'object' ? row.tool_result : null;
      if (!result || result.is_error === true || result.isError === true) continue;
      const callId = typeof result.call_id === 'string' ? result.call_id.trim()
        : (typeof result.tool_call_id === 'string' ? result.tool_call_id.trim() : '');
      if (callId && result.metadata && typeof result.metadata === 'object') map.set(callId, result.metadata);
    }
    return map;
  }

  function isLivePendingProposal(record, nowMs) {
    if (!record || record.decision_state !== 'pending') return false;
    if (typeof record.expires_at === 'string' && record.expires_at) {
      const exp = Date.parse(record.expires_at);
      if (Number.isFinite(exp) && exp <= nowMs) return false;
    }
    return true;
  }

  function readProposals(sessionId) {
    const store = backendService.sessionStore;
    if (!store || (typeof store.peekSession !== 'function' && typeof store.getSession !== 'function')) return [];
    try {
      const read = createChatProposalStore(store).read(sessionId);
      if (!read || read.ok !== true || !Array.isArray(read.records)) return [];
      const nowMs = now();
      return read.records
        .filter((record) => isLivePendingProposal(record, nowMs))
        .slice(-PROPOSALS_MAX)
        .map(projectProposalPreview)
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // The newest `limit` projected rows, or the `limit` rows before a row id, and never more than the byte
  // budget of rows: an older row that would pass it is left for the next page (`hasMore`), except that a
  // page always holds at least one row. Scanning from the end keeps a long chat's old tool diffs from being built.
  function pageMessages(rawRows, limit, beforeId, { rootPath = null, sensitiveMemo = null, insidePaths = null, plain = null } = {}) {
    let end = rawRows.length;
    if (beforeId !== undefined) {
      end = rawRows.findIndex((row) => row && row.id === beforeId);
      if (end < 0) throw remoteError('invalid_request', 'bad_cursor');
    }
    const resultMetaByCallId = indexToolResultMeta(rawRows);
    const picked = [];
    let bytes = 0;
    let index = end - 1;
    for (; index >= 0 && picked.length < limit; index -= 1) {
      const row = projectMessage(rawRows[index], {
        resultMetaByCallId, afterMessages: rawRows.slice(index + 1), rootPath, sensitiveMemo, insidePaths, plain,
      });
      if (!row) continue;
      const size = Buffer.byteLength(JSON.stringify(row), 'utf8');
      if (picked.length > 0 && bytes + size > pageByteBudget) return { messages: picked.reverse(), hasMore: true };
      picked.push(row);
      bytes += size;
    }
    let hasMore = false;
    for (; index >= 0 && !hasMore; index -= 1) hasMore = projectMessage(rawRows[index], { includeDiff: false }) !== null;
    return { messages: picked.reverse(), hasMore };
  }

  // JB-449: which of the chat's changed files are inside its own folder, by the two checks the files commands make
  // (JB-392): the path as written, then where it leads once links are followed.
  async function editsInside(rawRows, rootPath) {
    const inside = new Set();
    if (!rootPath) return inside;
    await Promise.all([...new Set(rawRows.flatMap((row) => editPathsOf(row?.tool_call)))].map(async (given) => {
      const place = placeOf(given, rootPath);
      if (place && (await resolveContained(rootPath, place)).ok) inside.add(given);
    }));
    return inside;
  }

  async function sessionsSnapshot(_actor, params = {}, { authority = NO_AUTHORITY } = {}) {
    const full = authority.isFull();
    sessionAccess.requireVisible(params.session_id);
    const limit = readLimit(params.limit, DEFAULT_MESSAGES);
    const before = typeof params.before_message_id === 'string' ? params.before_message_id : undefined;
    // Cursor first, so an event published while the page is built is replayed.
    const cursor = readCursor();
    const stored = await guard(() => backendService.getSessionMessages(params.session_id));
    const turn = await guard(() => backendService.getActiveTurnState(params.session_id));
    const pending = await readPending(params.session_id, full);
    const rawRows = Array.isArray(stored?.data) ? stored.data : [];
    const rootPath = sessionRootPath(backendService, params.session_id);
    const sensitiveMemo = rootPath ? { realRootRoot: null, realRoot: null, byPath: new Map() } : null;
    const insidePaths = await editsInside(rawRows, rootPath);
    const page = pageMessages(rawRows, limit, before, { rootPath, sensitiveMemo, insidePaths, plain: full ? isPlain : null });
    // Only the levels of thinking hang on it: a chat opens without them when the list cannot be read.
    if (full && !capabilities) await readModels().catch(() => {});
    // The chat may have been locked down while it was read.
    const summary = sessionAccess.requireVisible(params.session_id);
    const activeTurn = projectActiveTurn(turn);
    const session = projectSessionRow(summary, {
      isRunning: activeTurn !== null,
      waitingCount: pending.approvals.length + pending.questions.length + pending.parked.length,
    });
    return {
      boot_epoch: String(getBootEpoch() || ''),
      cursor,
      session,
      messages: page.messages,
      has_more: page.hasMore,
      active_turn: activeTurn,
      pending,
      preferences: projectPreferences(session, summary, full),
      ...readRuns(backendService, params.session_id, { full }),
      proposals: before === undefined ? readProposals(params.session_id) : [],
      session_changes: before === undefined ? projectSessionChanges(rawRows, { rootPath, sensitiveMemo, insidePaths }) : [],
    };
  }

  async function assertSelectableModel(model) {
    if (model === '') return;
    const models = await readModels();
    if (!models.some((entry) => entry.id === model && entry.available === true)) {
      throw remoteError('invalid_request', 'unknown_model');
    }
  }

  function projectPreferences(session, summary, full) {
    const fullAuto = pc?.fullAutoState(session.session_id) || null;
    return {
      model: session.model,
      run_mode: session.run_mode,
      plan_mode: session.plan_mode,
      ...(fullAuto ? { full_auto: fullAuto } : {}),
      ...(full && pc ? { pc_tools: pc.pcTools(summary), switches: pc.chatSwitches(summary) } : {}),
      ...(full ? readEffort(summary) : {}),
    };
  }

  // How hard Jenny thinks in this chat, and the levels its model takes (Default alone: none).
  function readEffort(summary) {
    let model = summary.preferred_model;
    try { model = model || resolveDefaultChatModel(backendService); } catch { /* an unknown model takes no level */ }
    const efforts = buildReasoningEffortOptions(model, capabilities?.get(model)).map((option) => option.value);
    const effort = normalizeReasoningEffort(summary.reasoning_effort);
    return { effort: efforts.includes(effort) ? effort : efforts[0], efforts };
  }

  async function sessionsPreferences(_actor, params = {}, { authority = NO_AUTHORITY } = {}) {
    const full = authority.isFull();
    const before = sessionAccess.requireVisible(params.session_id);
    if (before.run_mode === 'auto' && params.switches && Object.values(params.switches).includes(true)) authority.demand(WIDENS_AUTO);
    const prefs = {};
    if (params.run_mode !== undefined) {
      if (typeof params.run_mode !== 'string') throw remoteError('invalid_request', 'bad_params');
      // Desktop stores Plan as run mode `plan`.
      const intent = runModeIntent(params.run_mode, { full });
      prefs.run_mode = intent.plan_mode === true ? 'plan' : intent.run_mode;
    }
    if (params.preferred_model !== undefined) {
      if (typeof params.preferred_model !== 'string') throw remoteError('invalid_request', 'bad_params');
      await assertSelectableModel(params.preferred_model);
      prefs.preferred_model = params.preferred_model;
    }
    if (params.reasoning_effort !== undefined) {
      if (!capabilities) await readModels();
      const { efforts } = readEffort({ ...sessionAccess.requireVisible(params.session_id), ...prefs });
      if (!efforts.includes(params.reasoning_effort)) throw remoteError('invalid_request', 'effort_unavailable');
      prefs.reasoning_effort = params.reasoning_effort;
    }
    // The whole map of switches is written back, so it is read here, after the last wait.
    if ((params.tools || params.switches) && pc) {
      prefs.tool_category_overrides = pc.switchesFor(sessionAccess.requireVisible(params.session_id), params.tools, params.switches);
    }
    if (Object.keys(prefs).length === 0) throw remoteError('invalid_request', 'bad_params');
    const updated = await guard(() => backendService.setSessionPreferences(params.session_id, prefs));
    if (!updated) throw remoteError('not_found');
    // The open window and other phones draw the chat's mode and switches from this.
    backendService.emitSessionsChanged?.({ session_ids: [params.session_id] });
    const summary = sessionAccess.requireVisible(params.session_id);
    return { preferences: projectPreferences(projectSessionRow(summary, {}), summary, full) };
  }

  const handlers = Object.freeze({
    'remote.bootstrap': bootstrap,
    'sessions.list': sessionsList,
    'sessions.create': sessionsCreate,
    'sessions.snapshot': sessionsSnapshot,
    'sessions.preferences': sessionsPreferences,
    'chats.archived': chatsArchived,
  });
  return Object.freeze({ handlers, projectRows });
}

module.exports = { createRemotePersonalAdapter, projectAppearance };
