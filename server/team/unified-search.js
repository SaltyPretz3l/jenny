'use strict';

const crypto = require('node:crypto');

const { CHAT_CURSOR_MAX_CHARS, CHAT_CURSOR_PATTERN, hostFailure } = require('../api-contract');
const { BUDGET_MS, SCAN_MAX, WAITING_MAX, createTurnstile, excerptOf } = require('../../services/host/team-chat-search');
const { yieldToEventLoop } = require('../../services/host/team-chat-loader');
const { channelProject, projectIdVisible } = require('./project-visibility');
const { safeLogger } = require('./safe-logger');

/**
 * Row 223 Phase 7 (C3): `team.search`, one search over what a member can read on a team host. A case-insensitive
 * substring match, newest first:
 *
 *   messages   channel messages (thread replies included, deleted ones left out)
 *   chats      Project Chat rows: prompts, teammates' messages and Jenny's replies; never a tool row, thinking or a
 *              side-thread
 *   decisions  a project's decisions (title and body, archived ones left out) and its brief
 *   files      file names of a project's files (never their text); they carry no date and follow the dated rows:
 *              five at most, or `limit` when files are the only kind asked for
 *
 * { query, limit[, kinds, project_id, before] } answers { results, more, partial, next_before }.
 *
 * Who sees what (the registry row `search.unified` lets any active member ask): nothing is read before the caller's
 * device passes the source's own read row of the one authorization function, and the same row is asked again before
 * a hit is added, so access that ends while the search runs ends the results too:
 *   a channel -> `chat.read`; a conversation -> `session.read`; a brief and decisions -> `project.brain.read`;
 *   file names -> `project.files.read`. A project is listed only when project-visibility.js lets the caller see it.
 * A source the caller cannot read is passed over silently: no answer says it exists.
 *
 * Bounded: one time budget and one row count for the whole call (the budget starts at the first read), a yield to the
 * event loop every YIELD_ROWS rows, one search at a time on the host with at most eight waiting (a ninth answers
 * `team_chat_rate_limit`). When a bound stops the scan the answer is what was found, with `partial: true`. Only the
 * newest `limit` dated hits are kept; `more` says older ones exist (or may: a source is left early once it can only
 * hold older rows) and `next_before` continues before the last one. The cursor is opaque, fully validated and bound
 * to the query, the kinds and the project it was made for.
 *
 * The query, an excerpt, a title and a path never reach a log line.
 */
const YIELD_ROWS = 500;
const FILES_IN_ALL = 5;
const TITLE_MAX = 240;
// What a member's client takes (services/team/chat-answers.js `isExcerpt`): well formed, no control character but tab
// and line breaks. A model's reply and a stored title are not checked when they are written, so they are cleaned here.
const cleaned = (text) => text.toWellFormed().replace(/[^\P{Cc}\t\n\r]/gu, ' ');
// Cut first, then made well formed: a cut through a surrogate pair must not leave half of it (a client refuses the whole answer).
const oneLine = (text) => text.slice(0, TITLE_MAX).toWellFormed().replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
const KINDS = Object.freeze(['messages', 'chats', 'decisions', 'files']);
const OPERATION = 'team.search';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const CURSOR_KEYS = 'h,k,t,v';
const CURSOR_SHAPE = new RegExp(CHAT_CURSOR_PATTERN, 'u');

const digestOf = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const encodeCursor = (hit, digest) => Buffer.from(JSON.stringify({ v: 1, t: hit.at, k: hit.key, h: digest })).toString('base64url');

// The decoded cursor, or null when it is not exactly what this module writes for this search.
function decodeCursor(cursor, digest) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > CHAT_CURSOR_MAX_CHARS || !CURSOR_SHAPE.test(cursor)) return null;
  let value;
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== CURSOR_KEYS) return null;
  if (value.v !== 1 || value.h !== digest || typeof value.t !== 'string' || !ISO.test(value.t)) return null;
  return typeof value.k === 'string' && /^[a-f0-9]{16}$/u.test(value.k) ? { at: value.t, key: value.k } : null;
}

// Newest first; two hits of one instant keep one order by their key.
const newerFirst = (a, b) => (a.at === b.at ? (a.key < b.key ? 1 : -1) : (a.at < b.at ? 1 : -1));
const textOf = (value) => (typeof value === 'string' ? value : '');

function matchIn(text, needle) {
  const lower = text.toLowerCase();
  const index = lower.indexOf(needle);
  return index < 0 ? null : cleaned(excerptOf(text, lower, index, needle.length));
}

/**
 * authorize: the one authorization function. directory: the member directory. Ports, each read lazily and each allowed
 * to be absent (its kind then finds nothing): chat() the chat store; sessions() the session store; projects() the
 * host's project rows ({ project_id }); brainOf(projectId) -> { ok, brain }; fileNames(projectId) -> the listed files
 * ({ path }) or null. `clock`, `yieldTo`, `budgetMs` and `scanMax` are test seams.
 */
function createUnifiedSearch({
  authorize, directory, chat = () => null, sessions = () => null, projects = () => [], brainOf = () => null,
  fileNames = async () => null, clock = Date.now, yieldTo = yieldToEventLoop, budgetMs = BUDGET_MS, scanMax = SCAN_MAX,
  logger = null,
} = {}) {
  if (typeof authorize !== 'function') throw new TypeError('createUnifiedSearch requires authorize.');
  if (!directory || typeof directory.liveActor !== 'function') throw new TypeError('createUnifiedSearch requires a directory.');
  const log = safeLogger(logger);
  const turnstile = createTurnstile(WAITING_MAX);
  const attempt = (read, fallback = null) => { try { return read(); } catch { return fallback; } };

  async function scan({ params, deviceId }, cursor) {
    const needle = params.query.toLowerCase();
    const kinds = new Set(params.kinds ?? KINDS);
    const limit = params.limit;
    const can = (action, resource) => attempt(() => authorize({ device_id: deviceId }, action, resource)?.ok === true, false);
    // The caller as the directory has them now; asked again for every project listed.
    const live = () => attempt(() => directory.liveActor(deviceId));
    const hits = []; // sorted newest first, at most `limit` + 1
    const files = [];
    let scanned = 0;
    let deadline = null;
    let partial = false;
    let more = false;
    const spent = () => {
      if (deadline === null) deadline = clock() + budgetMs;
      if (scanned >= scanMax || clock() >= deadline) partial = true;
      return partial;
    };
    const tick = async () => { scanned += 1; if (scanned % YIELD_ROWS === 0) await yieldTo(); };
    const afterCursor = (hit) => !cursor || hit.at < cursor.at || (hit.at === cursor.at && hit.key < cursor.key);
    // True once the kept hits are full and `at` is older than all of them: the rest of a newest-first source is too.
    const tooOld = (at) => hits.length > limit && at < hits[hits.length - 1].at;
    function add(hit, action, resource) {
      hit.key = digestOf([hit.kind, hit.channel_id ?? hit.session_id ?? hit.project_id, hit.message_id ?? hit.decision_id ?? '']);
      if (!ISO.test(hit.at) || !afterCursor(hit)) return;
      if (tooOld(hit.at)) { more = true; return; }
      if (!can(action, resource)) return; // again, as of now
      // Binary insertion into the newest-first top `limit` + 1: a hit older than all of a full list is the one dropped.
      let low = 0;
      let high = hits.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (newerFirst(hit, hits[middle]) < 0) high = middle; else low = middle + 1;
      }
      if (low > limit) { more = true; return; }
      hits.splice(low, 0, hit);
      if (hits.length > limit + 1) { hits.pop(); more = true; }
    }

    const scope = params.project_id;
    // The projects this caller may see, read once per scan on first use.
    let shown = null;
    const shownProjects = () => {
      shown ??= attempt(() => projects(), []).map((row) => row?.project_id)
        .filter((id) => typeof id === 'string' && (scope === undefined || id === scope) && projectIdVisible(directory, live(), id));
      return shown;
    };

    if (kinds.has('decisions')) {
      for (const projectId of shownProjects()) {
        const resource = { kind: 'project', id: projectId };
        if (spent()) break;
        if (!can('project.brain.read', resource)) continue;
        const brain = attempt(() => brainOf(projectId))?.brain;
        if (!brain) continue;
        const brief = matchIn(textOf(brain.brief?.text), needle);
        await tick();
        if (brief !== null) add({ kind: 'brief', at: textOf(brain.brief.updated_at), project_id: projectId, excerpt: brief }, 'project.brain.read', resource);
        for (const item of Array.isArray(brain.decisions) ? brain.decisions : []) {
          await tick();
          if (item?.archived) continue;
          const title = matchIn(textOf(item.title), needle);
          const body = title === null ? matchIn(textOf(item.body), needle) : null;
          if (title === null && body === null) continue;
          add({ kind: 'decision', at: textOf(item.updated_at) || textOf(item.created_at), project_id: projectId, decision_id: item.id,
            author_member_id: item.created_by ?? null, title: oneLine(textOf(item.title)), excerpt: title ?? body }, 'project.brain.read', resource);
        }
      }
    }

    if (kinds.has('chats') && !partial) {
      const store = attempt(() => sessions());
      const shownIds = new Set(shownProjects());
      const listed = attempt(() => store?.listSessions?.(), []) || [];
      for (const summary of listed) {
        const sessionId = summary?.id;
        if (typeof sessionId !== 'string' || !shownIds.has(summary.project_id)) continue;
        if (spent()) break;
        const resource = { kind: 'session', id: sessionId };
        if (!can('session.read', resource)) continue;
        // Cache-neutral where the store offers it: a search over every chat must not push the live conversation out of the cache.
        const rows = attempt(() => (typeof store.peekSession === 'function' ? store.peekSession(sessionId)?.messages : store.peekSessionMessages(sessionId)), []) || [];
        for (let index = rows.length - 1; index >= 0; index -= 1) { // newest first
          const row = rows[index];
          await tick();
          if (partial || spent()) break;
          const own = row?.role === 'assistant' && !row.kind;
          const theirs = row?.role === 'user' && (!row.kind || (row.kind === 'team_message' && !row.deleted));
          if (!own && !theirs) continue;
          const at = textOf(row.timestamp);
          if (ISO.test(at) && tooOld(at)) { more = true; break; }
          const excerpt = matchIn(textOf(row.content), needle);
          if (excerpt === null) continue;
          add({ kind: 'chat', at, project_id: summary.project_id, session_id: sessionId, message_id: row.id,
            author: own ? { kind: 'jenny' } : { kind: 'member', member_id: row.author?.member_id ?? null },
            title: oneLine(textOf(summary.title)), excerpt }, 'session.read', resource);
        }
      }
    }

    if (kinds.has('messages') && !partial) {
      const store = attempt(() => chat());
      const listed = attempt(() => store?.listChannels?.());
      for (const info of listed?.ok === true ? listed.channels : []) {
        const channelId = info.channel_id;
        if (info.broken || (scope !== undefined && channelProject(channelId) !== scope)) continue;
        if (spent()) break;
        const resource = { kind: 'channel', id: channelId };
        if (!can('chat.read', resource)) continue;
        await store.ensureLoaded(channelId);
        if (!can('chat.read', resource)) continue; // again: the load awaited
        let beforeSeq = 0;
        scanning: for (;;) {
          const segment = attempt(() => store.segmentBefore(channelId, beforeSeq));
          if (segment?.ok !== true) { partial = true; break; }
          for (const message of segment.messages) {
            scanned += 1;
            if (tooOld(message.created_at)) { more = true; break scanning; }
            const excerpt = matchIn(textOf(message.text), needle);
            if (excerpt === null) continue;
            add({ kind: 'message', at: message.created_at, channel_id: channelId, message_id: message.id, seq: message.seq,
              root_id: message.root_id, author: message.author, excerpt }, 'chat.read', resource);
          }
          if (segment.next === null || spent()) break;
          beforeSeq = segment.next;
          await yieldTo();
        }
      }
    }

    // File names carry no date: they go with the first page only.
    if (kinds.has('files') && !cursor && !partial) {
      const room = kinds.size === 1 ? limit : FILES_IN_ALL;
      for (const projectId of shownProjects()) {
        const resource = { kind: 'project', id: projectId };
        if (files.length >= room || spent()) break;
        if (!can('project.files.read', resource)) continue;
        const names = await fileNames(projectId).catch(() => null);
        if (!Array.isArray(names) || !can('project.files.read', resource)) continue; // again: the walk awaited
        const before = files.length;
        for (const entry of names) {
          await tick();
          // Again, as of now (JB-470): a project the caller lost during the walk gives none of its names.
          if (!can('project.files.read', resource)) { files.length = before; break; }
          if (partial || spent() || files.length >= room) break;
          const filePath = textOf(entry?.path);
          const name = filePath.slice(filePath.lastIndexOf('/') + 1);
          if ((needle.includes('/') ? filePath : name).toLowerCase().includes(needle)) files.push({ kind: 'file', project_id: projectId, path: filePath });
        }
      }
    }

    const page = hits.slice(0, limit);
    const older = hits.length > limit || more;
    return { ok: true, results: [...page.map(({ key: _key, ...hit }) => hit), ...files], more: older, partial,
      next_before: older && page.length ? encodeCursor(page[page.length - 1], attempt(() => cursorDigest(params))) : null };
  }

  const cursorDigest = (params) => digestOf([params.query.toLowerCase(), params.project_id ?? null, [...(params.kinds ?? KINDS)].sort()]);

  async function search({ params, actor }) {
    if (!params.query.trim()) return hostFailure('invalid', 'invalid_command_parameters');
    let cursor = null;
    if (params.before !== undefined) {
      cursor = decodeCursor(params.before, cursorDigest(params));
      if (!cursor) return hostFailure('invalid', 'team_chat_cursor_invalid');
    }
    const turn = turnstile.enter();
    if (turn === null) return hostFailure('limit', 'team_chat_rate_limit');
    await turn;
    try {
      const answer = await scan({ params, deviceId: actor.device_id }, cursor);
      log('INFO', 'team_search.answered', { results: answer.results.length, partial: answer.partial, more: answer.more });
      return answer;
    } catch {
      return hostFailure('unavailable', 'team_unavailable', '', true);
    } finally {
      turnstile.leave();
    }
  }

  return Object.freeze({
    handles: (operation) => operation === OPERATION,
    isRead: () => true,
    dispatch: (_command, call) => search(call),
    search,
  });
}

module.exports = { BUDGET_MS, FILES_IN_ALL, KINDS, SCAN_MAX, createUnifiedSearch };
