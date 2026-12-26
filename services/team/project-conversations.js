'use strict';

// The member's open shared conversations for one team (row 123 slice 3-9; TEAM_PROJECTS_SPEC "Approvals"). It holds
// no history: `open` reads the host's snapshot and answers it, then forwards that conversation's live events
// (`chat_stream`, `session_changed`, `decision_changed`, `approval_unattended`, and row 223's `team_conv_typing`,
// `team_conv_queue_changed` and `team_conv_gpu_wait`, and row 145's `team_exec_output`), each rebuilt (project-answers.js), on the `team.onProject` push. Nothing of a conversation
// is written to disk. At most eight are open per team; an event for one that is not open is not forwarded.
//
// Viewing: while a conversation is open, `session.view` goes every 20 s (the host keeps a record 45 s) and once at
// open and at once after a reconnect (the 3-6b limit: a device is not viewing between a reconnect and its next
// heartbeat). Each answer's viewer list is pushed. A view the host refuses as not readable (VIEW_ENDING) forgets the
// conversation and pushes `closed` with the reason; a rate refusal changes nothing.
//
// Row 223 C4: a team host has no driver seat. A send, cancel, rename, delete or preference change goes as it is, with
// no lease; the host decides who may on every call (a stop: the turn's prompter or a project admin). A send during a
// running turn joins the shared Next up queue (its answer says `queued`). A rename or delete from the list's row menu
// needs no open conversation. A refusal is answered as it is, never retried.
//
// Row 223 Phase 1: a teammate's message (post, edit, delete, react), the typing hint and the queue's edit, remove and
// reorder are plain host calls on the conversation (project id and session id in the params, the session id in the
// envelope); they need no open conversation either. `team_conv_queue_changed` reads the snapshot again (it carries the
// queue); typing and the GPU wait are forwarded as they are.
//
// Row 223 Phase 1: `conversationAttach` stages a picture (PNG, JPEG, WebP) or a text file, 4 MiB at most (1 MB of text),
// with the host's asset upload, bound to this device; the next `conversationSend` names it in `attachment_ids`. At
// most four uploads in flight; `conversationAttachCancel` ends one by its renderer-chosen id. The answer is the host's
// attachment, checked: { id, kind, display_name, mime_type, size_bytes }. No name or byte reaches a log.
// `conversationOpen` with `before_message_id` reads the page of messages before that one for an open conversation
// (the host's own paging; the answer's `has_more` and `next_before_message_id` lead on); it is not pushed.
//
// The project list's roles (`reconcile`, after each projects read): an open conversation whose project this member no
// longer has is forgotten and pushed `closed`.
//
// Every timer is the injected facility's, cleared by close, `stopAll` and the team's drop; a tick sends only while the
// team is online and not held by Force local (E64). Logs carry team ids and reason words only.
//
// Slice 3-10: the screen needs what only a snapshot carries. A live `tool_approval_needed` has no decision revision
// (approval.resolve requires it) and no prompter; another member's prompt reaches no event; a finished reply is
// saved without one; a rename carries no title (row 169). So after a forwarded `session_changed` with reason `chat_saved` or `renamed`, and a `chat_stream` of type
// `tool_approval_needed`, `question_batch`, `complete` or `error`, one `sessions.snapshot` (20 messages) is read and
// pushed whole as `snapshot`, as after a resync. One read per conversation is in flight; a trigger meanwhile reads once
// more after it. A refused read changes nothing (logged by reason word).
//
// Slice 3-10 fix list (M4): opening a conversation this client already has open is not an error: the snapshot is read
// again and answered, viewing is renewed, and the one entry stays (the renderer reads a snapshot this way when a shown
// lease passes its expiry). `conversationCloseAll` closes every open conversation of the team:
// the renderer's project store sends it once per team when it is built, so a reload, a renderer crash or a closed
// window does not leave the member viewing and a slot of the eight used.
//
// Row 223: the client holds the newest page it last pushed (project-conversation-copy.js). A teammate's message that the
// host's `session_changed` carries as one closed row is put in that copy and the page pushed again with no read; when the
// copy cannot take it (no row came, a read is in flight, the revision moved, a row it does not hold) the page is read as
// before. A thread's reply counts heard while a read was in flight are kept over the older counts that read answers.

const { EXEC_EVENTS, checkedEvent, projectAnswer } = require('./project-answers');
const { noteThreadChange, patchedSnapshot, withNewerCounts } = require('./project-conversation-copy');
const { forceLocalFailure } = require('./force-local-hold');
const { failureAnswer, invalidRequest, teamFailure } = require('./team-errors');
const { liveLink } = require('./transfer-common');

const MAX_OPEN = 8;
const VIEW_INTERVAL_MS = 20_000;
const SNAPSHOT_MESSAGES = 20;
// Row 223: a staged attachment (server/asset-routes.js: its types and sizes).
const ATTACH_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'text/plain']);
const ATTACH_MAX_BYTES = 4 * 1024 * 1024;
const ATTACH_TEXT_MAX_BYTES = 1_000_000;
const ATTACH_IN_FLIGHT = 4;
const ATTACHMENT_ID = /^[A-Za-z0-9_-]{1,128}$/u;
// The conversation's own commands (no lease since row 223 C4). Row 172: `conversationPreferences` is one of them.
const WRITES = Object.freeze({ conversationSend: 'chat.send', conversationCancel: 'chat.cancel',
  conversationRename: 'sessions.rename', conversationDelete: 'sessions.delete', conversationPreferences: 'sessions.preferences' });
// Row 223 Phase 1: plain host calls on a conversation (the validated payload, less the team id, is the params).
const ROOM = Object.freeze({ conversationMessagePost: 'team.project.message.post', conversationMessageEdit: 'team.project.message.edit',
  conversationMessageDelete: 'team.project.message.delete', conversationMessageReact: 'team.project.message.react',
  conversationMessageAskJenny: 'team.project.message.ask_jenny',
  conversationTyping: 'team.project.typing', conversationQueueEdit: 'team.project.queue.edit',
  conversationQueueRemove: 'team.project.queue.remove', conversationQueueReorder: 'team.project.queue.reorder',
  // Row 223 Phase 2: a side-thread on one row of the conversation (human talk the model never sees).
  conversationThreadRead: 'team.project.thread.read', conversationThreadPost: 'team.project.thread.post',
  conversationThreadEdit: 'team.project.thread.edit', conversationThreadDelete: 'team.project.thread.delete',
  conversationThreadReact: 'team.project.thread.react',
  // Row 223 Phase 7: a conversation's status (active, needs review, resolved) and its pin; the answer names the conversation.
  conversationStatus: 'team.project.conversation.status' });
const DECISIONS = Object.freeze({ conversationDecide: 'approval.resolve', conversationAnswer: 'questions.answer',
  conversationDecline: 'questions.decline', conversationResume: 'team.project.approval.resume' }); // row 223 Phase 5: Resume now
const FORWARDED = new Set(['chat_stream', 'session_changed', 'decision_changed', 'approval_unattended', 'team_conv_typing',
  'team_conv_queue_changed', 'team_conv_gpu_wait', 'team_conv_thread_changed', ...Object.keys(EXEC_EVENTS)]); // row 145 E1: live command output
// Slice 3-10: the forwarded events after which the snapshot is read again (see above).
// `started` too (2026-11-16): the prompt is saved when its turn starts, so every viewer sees it then, not at the end;
// and every way a turn ends, so a stopped or failed turn's saved row replaces the running one. Row 171: each tool call
// and result too, so the turn's transcript shows the saved tool rows while it runs (one read in flight, one after it).
// Row 175: `stream_reset` too, so a discarding reset's deleted drafts leave the popover with the snapshot.
const REREAD_STREAM = new Set(['started', 'tool_use', 'tool_result', 'tool_approval_needed', 'question_batch', 'stream_reset', 'complete', 'error', 'cancelled', 'canceled', 'failed']);
// Row 172: `preferences` too, so every viewer reads the conversation's new model, effort, switches and change log.
// Row 223: `message` too, so every viewer reads a teammate's new, edited, deleted or reacted-to message.
// Row 223 Phase 5: `review` too (a card parked, answered while it waited, or tagged with a reviewer).
// Row 223 Phase 7: `status` too, so every viewer reads the conversation's new team_status and team_pinned.
const REREAD_SESSION = new Set(['chat_saved', 'renamed', 'preferences', 'message', 'review', 'status']);
const rereads = (type, checked) => type === 'team_conv_queue_changed' || (type === 'session_changed' && REREAD_SESSION.has(checked.reason))
  || (type === 'chat_stream' && REREAD_STREAM.has(checked.event.type)
    // Row 175: a reset that discards nothing (a tool continuation) has nothing for a re-read to remove.
    && !(checked.event.type === 'stream_reset' && checked.event.discard_scope === 'none'));
// The view refusals that close a conversation (fix 1c): it is gone, or this member may no longer read it.
const VIEW_ENDING = Object.freeze(new Set(['team_not_found', 'session_not_found', 'project_not_found', 'role_forbidden',
  'member_revoked', 'member_pending', 'device_revoked']));

// The validated payload's preference keys, rebuilt field by field (ipc-methods.js checked each one).
function preferenceParams({ preferred_model: model, reasoning_effort: effort, team_tools: tools, plan_mode: plan }) {
  return { ...(model !== undefined ? { preferred_model: model } : {}), ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    ...(typeof plan === 'boolean' ? { plan_mode: plan } : {}), // row 175 item 7
    ...(tools ? { team_tools: Object.fromEntries(['read', 'write'].filter((name) => typeof tools[name] === 'boolean')
      .map((name) => [name, tools[name]])) } : {}) };
}

// Who holds an open conversation: Remote Control names itself; every other caller is Desktop's own window.
const holderOf = (holder) => (holder === 'remote' ? 'remote' : 'desktop');

function createProjectConversations({
  manager, teamId, push = () => {}, log = () => {}, isHeld = () => false, online = () => false,
  timers = { setInterval, clearInterval }, projectOf = () => null,
}) {
  // session id -> { projectId, revision, viewTimer, reading, again, holders }. `holders` names who has the conversation
  // open: Desktop's own window ('desktop') and Remote Control's phones ('remote'). The entry, its view timer and its
  // pushes last until the last holder closes it (JB-004), so a phone leaving does not close Desktop's view, or the reverse.
  const open = new Map();
  const uploads = new Map(); // upload id -> AbortController
  let stopped = false;
  const say = (level, event, fields = {}) => { try { log(level, event, { team_id: teamId, ...fields }); } catch { /* best effort */ } };
  const tell = (payload) => { if (!stopped) { try { push({ team_id: teamId, ...payload }); } catch { say('WARN', 'team.conversation.push_failed'); } } };
  const live = () => !stopped && !isHeld() && online();

  function every(ms, fn) {
    const handle = timers.setInterval(fn, ms);
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  function command(sessionId, operation, params, envelope = {}) {
    return manager.command(operation, params, { envelope: { session_id: sessionId, ...envelope } });
  }

  function noteRevision(entry, answer) {
    if (entry && answer?.ok === true && typeof answer.revision === 'string') entry.revision = answer.revision;
  }

  async function view(sessionId) {
    const entry = open.get(sessionId);
    if (!entry || !live()) return;
    const answer = projectAnswer('session.view', await command(sessionId, 'session.view', {}));
    if (open.get(sessionId) !== entry) return;
    if (answer.ok === true) { tell({ kind: 'viewers', session_id: sessionId, viewers: answer.viewers }); return; }
    if (VIEW_ENDING.has(answer.error.reason)) {
      forget(sessionId, entry);
      tell({ kind: 'closed', session_id: sessionId, reason: answer.error.reason });
    }
  }

  async function openConversation(sessionId, before, holder) {
    if (before !== undefined && !open.has(sessionId)) return invalidRequest('team_conversation_not_open');
    if (!open.has(sessionId) && open.size >= MAX_OPEN) return invalidRequest('team_conversation_limit');
    const startedSeq = open.get(sessionId)?.threadSeq ?? 0;
    // While a fresh look at an open conversation is out, a teammate's small change is not patched into the page it replaces:
    // it asks for one more read after this one (`again`), so the newer message cannot be lost behind the older page.
    const held = before === undefined ? open.get(sessionId) : null;
    const mine = Boolean(held) && !held.reading;
    if (mine) held.reading = true;
    let answer;
    try {
      answer = snapshotOf(sessionId, await command(sessionId, 'sessions.snapshot',
        { max_messages: SNAPSHOT_MESSAGES, ...(before !== undefined ? { before_message_id: before } : {}) }));
    } finally {
      if (mine) held.reading = false;
    }
    if (mine && held.again && open.get(sessionId) === held) { held.again = false; setImmediate(() => { void reread(sessionId); }); }
    if (answer.ok !== true || stopped) return answer.ok === true ? invalidRequest('team_disposed') : answer;
    const known = open.get(sessionId);
    if (known) {
      if (before === undefined) known.holders.add(holder);
      known.revision = answer.snapshot.session.revision;
      // An older page is not a new look at the conversation.
      if (before === undefined) {
        void view(sessionId);
        const page = withNewerCounts(known, answer.snapshot, startedSeq);
        known.snapshot = page;
        known.snapshotSeq = startedSeq;
        return page === answer.snapshot ? answer : { ...answer, snapshot: page };
      }
      return answer;
    }
    if (open.size >= MAX_OPEN) return invalidRequest('team_conversation_limit');
    const entry = { projectId: projectOf(sessionId), revision: answer.snapshot.session.revision, viewTimer: null,
      reading: false, again: false, snapshot: before === undefined ? answer.snapshot : null, snapshotSeq: 0,
      holders: new Set([holder]) };
    entry.viewTimer = every(VIEW_INTERVAL_MS, () => { void view(sessionId); });
    open.set(sessionId, entry);
    void view(sessionId);
    return answer;
  }

  // A snapshot answer, rebuilt, and of the conversation asked for (an answer naming another is refused).
  function snapshotOf(sessionId, raw) {
    const answer = projectAnswer('sessions.snapshot', raw);
    if (answer.ok === true && answer.snapshot.session.session_id !== sessionId) return invalidRequest('team_answer_invalid');
    return answer;
  }

  function forget(sessionId, entry) {
    if (entry.viewTimer !== null) timers.clearInterval(entry.viewTimer);
    entry.viewTimer = null;
    open.delete(sessionId);
  }

  // One holder lets go; the conversation stays open while another still holds it.
  function closeConversation(sessionId, holder) {
    const entry = open.get(sessionId);
    if (entry) {
      entry.holders.delete(holder);
      if (entry.holders.size === 0) forget(sessionId, entry);
    }
    return { ok: true };
  }

  // Every open conversation of the team that this holder has, let go at once (a renderer reload lets go of Desktop's;
  // a phone's stay open). Nothing a later open does is undone.
  function closeAll(holder) {
    for (const sessionId of [...open.keys()]) closeConversation(sessionId, holder);
    return { ok: true };
  }

  // The newest page as read (its read began when `startedSeq` thread changes had been heard), with the newer thread
  // counts over it, kept as the copy and pushed whole.
  function pushPage(sessionId, entry, page, startedSeq) {
    const shown = withNewerCounts(entry, page, startedSeq);
    entry.snapshot = shown;
    entry.snapshotSeq = startedSeq;
    tell({ kind: 'snapshot', session_id: sessionId, snapshot: shown });
  }

  // A teammate's message change the copy can take is pushed with no read; false when the page must be read instead.
  function applyMessage(sessionId, entry, change) {
    if (entry.reading) return false;
    const patched = patchedSnapshot(entry.snapshot, change, SNAPSHOT_MESSAGES);
    if (!patched) return false;
    pushPage(sessionId, entry, patched, entry.snapshotSeq);
    return true;
  }

  // Slice 3-10: one snapshot read for an open conversation, pushed whole; one in flight, one more after it if asked.
  async function reread(sessionId) {
    const entry = open.get(sessionId);
    if (!entry || !live()) return;
    if (entry.reading) { entry.again = true; return; }
    entry.reading = true;
    try {
      const startedSeq = entry.threadSeq ?? 0;
      const answer = snapshotOf(sessionId, await command(sessionId, 'sessions.snapshot', { max_messages: SNAPSHOT_MESSAGES }));
      if (open.get(sessionId) !== entry) return;
      if (answer.ok === true) {
        entry.revision = answer.snapshot.session.revision;
        pushPage(sessionId, entry, answer.snapshot, startedSeq);
      } else say('WARN', 'team.conversation.reread_failed', { reason: failureAnswer(answer).error.reason });
    } finally {
      entry.reading = false;
      if (entry.again && open.get(sessionId) === entry) { entry.again = false; void reread(sessionId); }
    }
  }

  // A conversation command (no lease). A send, cancel and preference change need the conversation open; a rename or
  // delete may come from the list's row menu.
  async function write(method, value) {
    const sessionId = value.session_id;
    const entry = open.get(sessionId) || null;
    if (!entry && method !== 'conversationRename' && method !== 'conversationDelete') return invalidRequest('team_conversation_not_open');
    const operation = WRITES[method];
    const params = method === 'conversationSend' ? { prompt: value.prompt, ...(value.board_id ? { board_id: value.board_id } : {}),
      ...(value.attachment_ids ? { attachment_ids: value.attachment_ids } : {}) }
      : method === 'conversationCancel' ? { stream_id: value.stream_id }
        : method === 'conversationRename' ? { title: value.title }
          : method === 'conversationPreferences' ? preferenceParams(value) : {};
    const answer = projectAnswer(operation, await command(sessionId, operation, params));
    noteRevision(entry, answer);
    if (method === 'conversationDelete' && answer.ok === true && entry) forget(sessionId, entry);
    return answer;
  }

  // Row 223 Phase 1: a teammate's message, typing and the shared queue (see the header).
  async function room(method, value) {
    const operation = ROOM[method];
    const { team_id: _team, ...params } = value;
    const answer = projectAnswer(operation, await command(value.session_id, operation, params));
    if (method === 'conversationMessageAskJenny') noteRevision(open.get(value.session_id), answer);
    // A status answer names its conversation: another one is refused, as a snapshot of another conversation is.
    return method === 'conversationStatus' && answer.ok === true && answer.session_id !== value.session_id ? invalidRequest('team_answer_invalid') : answer;
  }

  // The host's attachment, checked: the fields the box and the row show, or null.
  function staged(item) {
    if (!item || typeof item !== 'object' || !ATTACHMENT_ID.test(item.id)) return null;
    if (!['image', 'text'].includes(item.kind) || typeof item.display_name !== 'string' || item.display_name.length > 255) return null;
    if (!ATTACH_TYPES.includes(item.mime_type) || !Number.isSafeInteger(item.size_bytes) || item.size_bytes < 1) return null;
    return { id: item.id, kind: item.kind, display_name: item.display_name, mime_type: item.mime_type, size_bytes: item.size_bytes };
  }

  // Row 223: one file staged for the next ask (see the header).
  async function attach(value) {
    const bytes = ArrayBuffer.isView(value.bytes) ? Buffer.from(value.bytes.buffer, value.bytes.byteOffset, value.bytes.byteLength)
      : Buffer.from(value.bytes);
    if (bytes.length > (value.type === 'text/plain' ? ATTACH_TEXT_MAX_BYTES : ATTACH_MAX_BYTES)) return invalidRequest('attachment_size_limit');
    if (uploads.has(value.upload_id)) return invalidRequest('team_request_invalid');
    if (uploads.size >= ATTACH_IN_FLIGHT) return teamFailure('CHAT_RETRY_LATER', 'team_upload_limit');
    const controller = new AbortController(); // held before the first wait, so the limit counts uploads not yet linked
    uploads.set(value.upload_id, controller);
    try {
      const link = live() ? await liveLink(manager) : null;
      if (!link || stopped) return invalidRequest('team_not_connected');
      if (controller.signal.aborted) return invalidRequest('team_request_aborted');
      const answer = await link.session.sessionUpload(link.client, { name: value.name, type: value.type, bytes,
        signal: controller.signal });
      if (answer?.ok !== true) return failureAnswer(answer);
      const attachment = staged(answer.attachment);
      return attachment ? { ok: true, attachment } : invalidRequest('team_answer_invalid');
    } catch {
      return invalidRequest(controller.signal.aborted ? 'team_request_aborted' : 'team_not_connected');
    } finally {
      uploads.delete(value.upload_id);
    }
  }

  async function call(method, value, { holder: who } = {}) {
    if (isHeld()) return forceLocalFailure();
    const holder = holderOf(who);
    if (method === 'conversationAttach') return attach(value);
    if (method === 'conversationAttachCancel') { uploads.get(value.upload_id)?.abort(); return { ok: true }; }
    const sessionId = value.session_id;
    if (method === 'conversationOpen') return openConversation(sessionId, value.before_message_id, holder);
    if (method === 'conversationClose') return closeConversation(sessionId, holder);
    if (method === 'conversationCloseAll') return closeAll(holder);
    if (Object.hasOwn(WRITES, method)) return write(method, value);
    if (Object.hasOwn(ROOM, method)) return room(method, value);
    if (Object.hasOwn(DECISIONS, method)) {
      const operation = DECISIONS[method];
      const params = method === 'conversationDecide'
        ? { stream_id: value.stream_id, approval_id: value.approval_id, decision_revision: value.decision_revision,
          approved: value.approved, ...(value.always ? { always: value.always } : {}),
          ...(value.plan_decision ? { plan_decision: value.plan_decision } : {}), // row 175 (D14)
          ...(typeof value.feedback === 'string' ? { feedback: value.feedback } : {}),
          ...(typeof value.guidance === 'string' ? { guidance: value.guidance } : {}) } // row 223 Phase 5: a note for Jenny with a Deny
        : method === 'conversationResume'
          ? { approval_id: value.approval_id, decision_revision: value.decision_revision }
        : method === 'conversationAnswer'
          ? { stream_id: value.stream_id, question_ref: value.question_ref, answers: value.answers }
          : { stream_id: value.stream_id, question_ref: value.question_ref };
      const answer = projectAnswer(operation, await command(sessionId, operation, params));
      noteRevision(open.get(sessionId), answer);
      return answer;
    }
    return invalidRequest();
  }

  // A team host event: an open conversation's are rebuilt and forwarded in order.
  function onEvent(event) {
    if (stopped || !event || !FORWARDED.has(event.event_type)) return;
    const type = event.event_type;
    const entry = typeof event.session_id === 'string' ? open.get(event.session_id) : null;
    if (!entry) return;
    const checked = checkedEvent(type, event);
    if (!checked) { say('WARN', 'team.conversation.event_refused', { type }); return; }
    const sessionId = checked.session_id;
    if (type === 'session_changed' && typeof checked.revision === 'string') entry.revision = checked.revision;
    if (type === 'team_conv_thread_changed') noteThreadChange(entry, checked);
    // The row a message change carries is for the copy below; the renderer is told the change without it.
    let forwarded = checked;
    if (type === 'session_changed') { const { message: _row, ...rest } = checked; forwarded = rest; }
    tell({ kind: 'conversation_event', session_id: sessionId, event_type: type, event: forwarded });
    if (type === 'session_changed' && checked.state === 'deleted') { forget(sessionId, entry); return; }
    if (type === 'session_changed' && checked.reason === 'message' && applyMessage(sessionId, entry, checked)) return;
    if (rereads(type, checked)) void reread(sessionId);
  }

  // After a reconnect: viewing at once, and the page read again. A turn may have ended while the link was down, and an
  // event heard before the team was back online read nothing.
  function reconnected() {
    for (const sessionId of open.keys()) { void view(sessionId); void reread(sessionId); }
  }

  // After a resync: each open conversation's snapshot is read again and pushed whole.
  async function resync() {
    for (const [sessionId, entry] of [...open]) {
      if (!live()) return;
      const startedSeq = entry.threadSeq ?? 0;
      const answer = snapshotOf(sessionId, await command(sessionId, 'sessions.snapshot',
        { max_messages: SNAPSHOT_MESSAGES }));
      if (open.get(sessionId) !== entry) continue;
      if (answer.ok === true) {
        entry.revision = answer.snapshot.session.revision;
        pushPage(sessionId, entry, answer.snapshot, startedSeq);
      } else say('WARN', 'team.conversation.resync_failed', { reason: failureAnswer(answer).error.reason });
    }
  }

  // Closes every conversation `test` names (its project deleted); no network.
  function closeWhere(test, reason) {
    for (const [sessionId, entry] of [...open]) {
      if (test(sessionId)) { forget(sessionId, entry); tell({ kind: 'closed', session_id: sessionId, reason }); }
    }
  }

  // After a projects read: `rows` are this member's projects with its effective role (fix 5).
  function reconcile(rows) {
    const roles = new Map(rows.map((row) => [row.id, row.role]));
    for (const [sessionId, entry] of [...open]) {
      // A conversation opened before its project's conversations were listed learns its project here.
      if (entry.projectId === null) entry.projectId = projectOf(sessionId);
      if (entry.projectId === null) continue;
      if (!roles.has(entry.projectId)) {
        forget(sessionId, entry);
        tell({ kind: 'closed', session_id: sessionId, reason: 'project_not_found' });
      }
    }
  }

  function stop() {
    stopped = true;
    for (const controller of uploads.values()) controller.abort();
    uploads.clear();
    for (const [sessionId, entry] of [...open]) forget(sessionId, entry);
  }

  return {
    call, onEvent, reconnected, resync, closeWhere, reconcile, stop,
    isOpen: (sessionId) => open.has(sessionId),
    resources: () => {
      let count = 0;
      for (const entry of open.values()) count += entry.viewTimer !== null ? 1 : 0;
      return { conversations: open.size, timers: count };
    },
  };
}

module.exports = { CONVERSATION_LIMITS: Object.freeze({ MAX_OPEN, VIEW_INTERVAL_MS }), ROOM_METHODS: Object.keys(ROOM),
  VIEW_ENDING, createProjectConversations };
