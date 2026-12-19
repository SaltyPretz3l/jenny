/* Team tab: a shared conversation drawn as a channel (row 123, slice 3-10; row 171). The desktop chat pane cannot host
 * one: its approval buttons call the desktop backend. The frame's markup is renderer-team-project-channel.js's.
 *
 * Open: `conversationOpen` answers the snapshot (the last 20 messages); then the store hands on this conversation's
 * pushes: `conversation_event` (the stream, decisions, row 223's typing and GPU wait), `snapshot` (main reads one after a
 * resync, a saved prompt, a tool call or its result, an approval, a question, a rename, a teammate's message, a change of
 * Next up or a turn's end), `closed` and `rule_answered` (main's `viewers` push is not drawn). Leaving the page, the tab or the team disposes it,
 * which sends `conversationClose`.
 *
 * Member messages are #team rows; Jenny has one row per turn with her steps under her words and one line while it
 * runs (Stop on it for its prompter or a project admin; Send again after a failure). "Details" opens the turn's work in the right-hand column (renderer-team-project-side.js: Work, Files, Thread).
 * The running turn's row has its own region, patched in place: its words are parsed again at most every 100 ms, its
 * line each second while it shows a time. Questions stand in that row and in the popover; an approval is answered in the
 * dock above the box (row 221). A turn's state changes (not its clock) are said in a polite live region; the view stays pinned to the bottom unless scrolled up.
 *
 * Row 223 Phase 1 (C7-C9): no driver seat. Enter posts to the team (`conversationMessagePost`: the teammates picked from the
 * @ list as mentions, a fresh client id); Ctrl+Enter, Ask Jenny or `@Jenny` asks Jenny (`conversationSend`, with the files
 * staged for her); while her turn runs an ask joins the host's Next up, a tray above the box. Typing, reactions and the GPU
 * wait are renderer-team-project-queue.js's, and so are files pasted or dropped (C3). Every button and key asks one decision
 * first (renderer-team-project-send-state.js, audit 4a): nothing goes while its button is greyed.
 *
 * Every id this view draws starts with its own prefix (two views in one document never share one); dispose empties the root. The box is
 * the #team composer, built once (the field is never replaced: typing and IME survive); drafts are kept per conversation while the app
 * runs and on this PC (renderer-team-project-drafts.js, never the host); offline, Send waits, the text stays and nothing is sent later (D3).
 *
 * Caps: 400 messages, 16 drafts, 8 waiting asks, 64 answered questions and turn times. `createConversation({ root, teamId, projectId, sessionId, store, ctx(), clock,
 * timers, frames, renders, board })` -> { push, update, land({ messageId, panel, scope }), dispose, focusTarget, resources }; `land` loads back to a message and tints it (renderer-team-project-landing.js).
 * `board` (row 151 T7, the Board's conversation column): { id(), hint, viewers() }; there Send asks Jenny and carries `board_id`, the head is one line and the popover covers the column. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-box'), require('./renderer-team-project-column'), require('./renderer-team-message-row'), require('./renderer-team-store'),
      require('./renderer-team-project-timeline'), require('./renderer-team-project-conversation-parts'), require('./renderer-team-project-rows'), require('./renderer-team-project-queue'),
      require('./renderer-team-turn-pop'), require('./renderer-team-project-channel'), require('./renderer-team-conversation-controls'), require('./renderer-team-project-drafts'),
      require('./renderer-team-project-approvals'), require('./renderer-team-project-side'), require('./renderer-team-project-landing'), require('./renderer-team-project-conversation-intake'));
    return;
  }
  root.rendererTeamProjectConversation = factory(root.rendererTeamProjectBox, root.rendererTeamProjectColumn, root.rendererTeamMessageRow, root.rendererTeamStore, root.rendererTeamProjectTimeline,
    root.rendererTeamProjectConversationParts, root.rendererTeamProjectRows, root.rendererTeamProjectQueue, root.rendererTeamTurnPop, root.rendererTeamProjectChannel, root.rendererTeamConversationControls, root.rendererTeamProjectDrafts, root.rendererTeamProjectApprovals, root.rendererTeamProjectSide, root.rendererTeamProjectLanding, root.rendererTeamProjectConversationIntake);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (box, column, msgRow, teamStores, tl, parts, channelRows, room, turnPop, channel, controls, draftStore, approvalParts, sides, landings, intakes) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const CAPS = Object.freeze({ messages: tl.LIMITS.held, drafts: 16 }); const ENDS = tl.ENDS;
  const LIVE_EVERY_MS = 100; const TICK_MS = 1000; const PIN_SLACK = 24;
  const NO_EXEC = { take: () => false, settle() {}, noteMode() {}, mode: () => '', lastLine: () => '', decorate() {}, dispose() {}, size: () => 0 };
  const RENAME_ID = parts.RENAME_ID;
  const MESSAGE_MAX = 16_000; // a teammate's message (services/team/ipc-methods.js)
  const BOX_WRITES = ['above', 'next', 'staged', 'locked', 'left', 'bar', 'below'];
  const NO_BOX = Object.freeze({ above: '', next: '', staged: '', locked: '', composer: false, left: '', bar: '', below: '', lifecycle: 'idle' });
  // `@Jenny` as a word, anywhere in the text: Enter asks her (row 223 D1 A).
  const JENNY = /(^|[^\p{L}\p{N}_@])@jenny(?![\p{L}\p{N}_])/iu;
  // What was typed and not sent, per conversation, while the app runs.
  const drafts = new Map();

  const remember = parts.remember;
  const defaultFrames = { request: (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16)), cancel: (id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id)) };
  const defaultTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };
  const keyOf = (el) => el.id || [el.dataset.projectAction || '', el.dataset.turnId || el.dataset.queueId || el.dataset.messageId || ''].join('|');
  // The name the team engine answers under (server/team/pool-gateway.js POOL_MODEL_ALIAS): it names no model.
  const POOL_ALIAS = 'team-pool';
  function teamModule(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  // Row 175 item 8 (find): the app's global (the Team scripts load it), or under Node the file; without it the head has no find.
  const NO_FIND = { head: () => ({ open: false, html: '' }), attach() {}, focused: () => false, open: () => false, refresh() {}, dispose() {} };
  // Row 175 item 1: path chips, the Files button and @file (the app's global, or under Node the file); without it none of them is drawn.
  const NO_PATHS = { adopt: () => false, mark() {}, enabled: () => false, refresh() {}, headButton: () => '', dispose() {} };
  // Row 175 items 5, 6, 11, F13: the message menu, redo, branch, ask and placed receipts; without it none of them.
  const NO_ACTS = { headHtml: () => '', askHtml: () => '', under: () => '', underKey: () => '', placed: () => false, roleOf: () => '', mentionable: () => [], versionsOpen: () => false, mark() {}, refresh() {}, dispose() {} };
  // Row 175 item 7: plan mode (the app's global, or under Node the file); without it the Plan chip and the plan row are not drawn.
  const NO_PLAN = { visible: (x) => x, blank: (x) => x, join: (x) => x, box: () => ({}), on: () => false, version: () => 0, footHtml: () => '', popHtml: () => '', cardsHtml: () => '', click: () => false, key: () => false, blur() {}, decided: () => false };
  const sendState = teamModule('rendererTeamProjectSendState', './renderer-team-project-send-state');
  // OD-2: whether the project's rules are paused (renderer-team-project-rules.js); without it a card offers no always button.
  const NO_WATCH = { paused: () => true, check() {} };
  let instances = 0; // each view draws its ids under its own prefix
  const standingText = () => jt('team.conv.standing', 'The team host and the member whose PC answers can read this conversation.');
  const freshId = () => { const c = globalThis.crypto; return 'cm' + (c && typeof c.randomUUID === 'function' ? c.randomUUID().replace(/-/g, '') : Date.now().toString(36) + Math.random().toString(36).slice(2, 12)); };
  const authorOf = (m) => (m && m.author && m.author.kind === 'member' && typeof m.author.member_id === 'string' ? m.author.member_id : '');

  function createConversation({ root, teamId, projectId, sessionId, store, ctx, clock = Date.now, timers = defaultTimers, frames = defaultFrames, renders = { log: 0, live: 0, box: 0, head: 0, pop: 0 }, board = null }) {
    const ids = { team_id: teamId, session_id: sessionId };
    const idPrefix = 'tc' + (instances += 1) + '-';
    const draftKey = teamId + '\u0000' + sessionId;
    const s = { snapshot: null, error: '', closed: '', stream: null, answeredQ: new Map(), thought: new Map(), busy: new Set(), note: '',
      noteWait: false, disposed: false, popTurn: '', steps: new Map(), liveTurn: '', settling: false, lastEnd: '', announced: '', gpu: null, asked: false, seq: 0 };
    const last = { head: null, log: null, live: null };
    const lastBox = { above: null, next: null, staged: null, locked: null, left: null, bar: null, below: null };
    const liveCache = { text: null, at: -Infinity };
    let names = new Map(); // '@Name' as typed -> '<@member_id>' (a teammate picked from the @ list)
    let fastLane = null; let tick = null; let ticking = false;
    let opening = false;
    let retried = false;
    let pinned = true;

    const c = () => ctx();
    const boardNow = () => (board && typeof board.id === 'function' ? String(board.id() || '') : refsUi.boardId()); // the Board column's, else this member's Board chip
    const me = () => c().team.member_id;
    const projectRow = () => store.project(teamId, projectId);
    // A team read-only member reads everything and writes nothing, as a project reader (row 223).
    const role = () => { const r = (projectRow() || {}).role; return c().team.role === 'read_only' ? 'reader' : r === 'owner' ? 'admin' : (r || 'reader'); };
    const mayWrite = () => role() !== 'reader';
    const projectName = () => column.clean((projectRow() || {}).name);
    const named = () => column.clean((s.snapshot && s.snapshot.session.title) || ((store.conversationsOf(teamId, projectId) || []).find((r) => r.session_id === sessionId) || {}).title);
    const title = () => named() || jt('team.projects.untitled', 'Untitled conversation');
    const questionsIn = (snapshot) => (snapshot && Array.isArray(snapshot.pending_questions) ? snapshot.pending_questions : []);
    const asking = () => questionsIn(s.snapshot).filter((p) => !s.answeredQ.has(p.question_ref));
    const running = () => Boolean((s.stream && !s.stream.ended) || (s.snapshot && s.snapshot.active_turn && !ENDS.has(String(s.snapshot.active_turn.status || s.snapshot.active_turn.state || ''))));
    const streamId = () => (s.stream && !s.stream.ended && s.stream.id) || (s.snapshot && s.snapshot.active_turn && s.snapshot.active_turn.stream_id) || '';
    // Row 223 C4: a stop is the running turn's prompter's or a project admin's (the host decides; this keeps Stop off for others).
    function canStop() {
      if (!mayWrite()) return false;
      if (role() === 'admin') return true;
      const active = s.snapshot && s.snapshot.active_turn;
      const asked = active && active.user_message_id ? history.messages().find((m) => m.id === active.user_message_id) : null;
      return asked ? authorOf(asked) === me() : s.asked;
    }
    const markdown = (text, mentions, opts) => {
      const isOpts = mentions && !Array.isArray(mentions) && typeof mentions === 'object';
      const list = isOpts ? [] : (mentions || []);
      const extra = isOpts ? mentions : opts;
      return msgRow.bodyHtml(text, list, list.length ? mentionCtx : null, root.ownerDocument, extra);
    };
    const mentionCtx = { mentionName: (id) => c().nameOf(id), get me() { return me(); } };
    // The stream's words change ten times a second: they stay out of the shared markdown cache.
    const liveMarkdown = (text, opts) => msgRow.bodyHtml(text, [], null, root.ownerDocument, opts ? { ...opts, cachePolicy: 'bypass' } : { cachePolicy: 'bypass' });
    const errorText = (error) => c().errorText(error);
    const stores = () => teamStores || globalThis.rendererTeamStore;
    // A call for this conversation; null when the view was disposed before it answered.
    const call = async (method, payload) => { const answer = await store.call(method, { ...ids, ...payload }); return s.disposed ? null : answer; };
    const filesChanged = () => root.dispatchEvent(new (root.ownerDocument.defaultView.CustomEvent)('team:files-changed', { bubbles: true, detail: { teamId, projectId } }));
    const sendPayload = (prompt) => { const boardId = boardNow(); return boardId ? { prompt, board_id: boardId } : { prompt }; };
    const gpuWait = () => room.gpuWaitText(s.gpu, (id) => c().nameOf(id));

    // ------------------------------------------------------------ the controllers (the parts file says what each takes)
    // A saved answer names the pool's alias, not a model: the team's model stands in, else the one the shared GPUs offer.
    const modelName = (name) => (name === POOL_ALIAS ? parts.teamModel(stores(), teamId) || parts.oneModel(parts.poolNodes(stores(), teamId)) : name);
    const history = parts.createHistory({ cap: CAPS.messages, read: (cursor) => call('conversationOpen', { before_message_id: cursor }), errorText });
    const plan = (teamModule('rendererTeamProjectPlan', './renderer-team-project-plan') || { createPlan: () => NO_PLAN }).createPlan({ doc: root.ownerDocument, root, idPrefix, snapshot: () => s.snapshot, messages: () => history.messages(), me, role,
      running: () => running() || s.settling, nameOf: (id) => c().nameOf(id), time: () => msgRow.timeText(clock()), timeText: msgRow.timeText, errorText,
      decide: (payload) => call('conversationDecide', payload), send: (prompt) => ask(prompt, false), redraw: () => draw(), threadFoot: (id) => pop.footHtml(id, 'plan'), approvalFoot: (id) => pop.footHtml(id, 'approval', true), change: (patch) => run('prefs', 'conversationPreferences', patch),
      blocked: () => connection() || (prefs.offline() ? 'model' : prefs.unanswerable() ? 'nogpu' : ''), popOpen: () => composerPopOpen(), announce: (text) => { regions.announce.textContent = text; } });
    const approvals = approvalParts.createApprovals({ snapshot: () => plan.visible(s.snapshot), send: (payload) => call('conversationDecide', payload), me, mayAnswer: () => mayWrite() && !s.disposed,
      youOr: (id) => (id === me() ? jt('team.conv.you', 'You') : c().nameOf(id)), nameOf: (id) => c().nameOf(id), errorText, timeText: () => msgRow.timeText(clock()), receiptHtml: box.receiptHtml,
      outcomeHtml: box.outcomeHtml, offersAllow: box.offersAllow, acted: () => {}, redraw: () => draw(), clock, receiptFoot: (id) => pop.footHtml(id, 'approval', true), resume: (payload) => call('conversationResume', { project_id: projectId, ...payload }), prefill: (text, append) => { const had = boxEls.field.value; if (had && !append) return false; boxEls.field.value = had ? had + '\n' + text : text; saveDraft(true); drawBox(); return true; }, copy: (el, text) => copier.copy(el, text), say: (text) => { s.note = text; s.noteWait = false; if (text && !s.disposed) draw(); },
      cardHtml: (a, state) => box.cardHtml(a, { role: role(), planMode: s.snapshot.session.plan_mode === true, paused: rulesWatch.paused(), projectName: projectName(), prompter: a.prompter_member_id ? c().nameOf(a.prompter_member_id) : '', askHtml: acts.askHtml(a, state) + pop.footHtml(a.approval_id, 'approval'),
        ...state }),
      rules: async () => { const answer = await store.call('projectRules', { team_id: teamId, project_id: projectId }); return s.disposed ? null : answer; }, sessionId, projectName });
    const pending = approvals.pending;
    const rulesWatch = (teamModule('rendererTeamProjectRules', './renderer-team-project-rules') || { createPausedWatch: () => NO_WATCH }).createPausedWatch({ read: () => store.call('projectRules', { team_id: teamId, project_id: projectId }), clock, live: () => !s.disposed, redraw: () => draw() });
    // Row 172: the Tools chip and model pill (the conversation's preferences) and the quiet lines of their changes.
    const prefs = controls.createControls({ root, idPrefix, nameOf: (id) => c().nameOf(id), projectName, role, mayWrite, running: () => running() || s.settling, busy: () => s.busy.has('prefs'),
      session: () => (s.snapshot && s.snapshot.session) || null, pool: () => parts.poolRead(stores(), teamId), paused: () => rulesWatch.paused(), change: (patch) => run('prefs', 'conversationPreferences', patch), redraw: () => drawBox(), timeText: msgRow.timeText });
    const messageOf = (id) => { const m = history.messages().find((one) => one.id === id && one.kind === 'team_message'); return m ? { ...m, rev: s.seq } : null; };
    const refsUi = teamModule('rendererTeamProjectRefs', './renderer-team-project-refs').createProjectRefs({ root, teamId, projectId, sessionId, idPrefix, store, off: Boolean(board), field: () => boxEls.field, mayWrite,
      redraw: () => drawBox(), redrawLog: () => { ch.invalidate(); draw(); }, land: (what) => landing.land(what) }); // row 223 Phase 7 (C12, C14): # links, File chips, sent chips, the Board chip
    const stage = { teamId, key: sessionId, pick: (space) => store.call('chatAttachPick', { team_id: teamId, room: space }), upload: (file) => store.call('conversationAttach', { ...ids, ...file }), cancel: (uploadId) => store.call('conversationAttachCancel', { team_id: teamId, upload_id: uploadId }) }; // files for Jenny and for a thread reply
    const attachments = teamModule('rendererTeamProjectAttachments', './renderer-team-project-attachments').createAttachments({ teamId, projectId, sessionId, call: (method, payload) => store.call(method, payload), online: () => !connection(), changed: () => { if (!s.disposed) { ch.invalidate(); s.patchLog = true; draw(); s.patchLog = false; } } }); // row 223 L73, L74.2: the files of a sent ask and of a reply
    const rows = channelRows.createRows({ nameOf: (id) => c().nameOf(id), avatarOf: (id) => (c().avatarOf ? c().avatarOf(id) : null), markdown, liveMarkdown, timeText: msgRow.timeText, dayLabel: (key) => msgRow.dayLabel(key, clock()),
      roleOf: (id) => acts.roleOf(id), online: () => !connection(), marks: (m) => reactions.of(m), threads: () => pop, refChips: refsUi, files: attachments, versionsOpen: (id) => acts.versionsOpen(id) });
    // Row 145 C6, C7: what a running command's output brought, for its live line and the Work panel; painted once a window.
    const execLive = (teamModule('rendererTeamExecLive', './renderer-team-exec-live') || { createExecLive: () => NO_EXEC }).createExecLive();
    let execTimer = null;
    const execSoon = () => { if (execTimer === null && !s.disposed && !s.closed) execTimer = timers.set(() => { execTimer = null; if (!s.disposed) draw(); }, LIVE_EVERY_MS); };
    const ch = channel.createChannel({ s, history, approvals, rows, clock, me, nameOf: (id) => c().nameOf(id), role, mayWrite, canStop, gpuWait, running, streamId, asking, projectName, modelName, exec: execLive,
      liveText: () => liveCache.text, liveStreamKey: () => (fastLane ? fastLane.key() : ''), notes: () => prefs.notes(history.messages()), under: (item, noted) => acts.under(item, noted), underKey: () => acts.underKey(), placed: (id) => acts.placed(id), plan, idPrefix,
      stepNotes: (item) => acts.stepNotes(item) });

    // ------------------------------------------------------------ markup

    // Why this member cannot rename now (row 223 C11: every writer may).
    const renameBlock = () => (mayWrite() ? '' : jt('team.projects.renameReader', 'Only writers and admins can rename'));
    const headHtml = () => parts.headHtml({ board, projectId, projectName: projectName(), titleHtml: () => titles.html(), standing: standingText(), find: find.head(), files: paths.headButton(catchUp.buttonHtml()), acts: acts.headHtml(), list: c().showList || '' });

    // Nobody serves: connected, the GPU list read, none online and unpaused (an unread list claims nothing). The Board's column gets the sentence alone.
    function gpuState() {
      const team = c().team;
      const nodes = parts.poolNodes(stores(), teamId);
      if (!team || team.state !== 'online' || !nodes || nodes.some((n) => n && n.online === true && !n.paused)) return null;
      return { team: column.clean(team.team_name, 64) || jt('team.conv.thisTeam', 'this team'), canShare: !board && team.role !== 'read_only' };
    }
    // '' while the team is online; else the box says when it sends and Send waits (row 175 F7).
    const connection = () => { const state = c().team.state; return state === 'online' ? '' : state === 'offline' ? 'offline' : 'reconnecting'; };
    const boxText = () => (boxEls ? boxEls.field.value : '');
    function boxState() {
      return { connection: connection(), batch: approvals.batch(), role: role(), running: running() || s.settling, busy: s.busy.has('box'), note: s.note,
        boardHint: board && boardNow() ? String(board.hint || '') : '', gpu: gpuState(), board: Boolean(board), prefs: refsUi.join(plan.join(prefs.box())), files: paths.enabled(), idPrefix,
        jenny: !board && JENNY.test(boxText()), kept: approvals.keptHtml(), staged: staged.count(), stagedWhy: staged.blockReason(), canStop: canStop(), refsHint: refsUi.hint(), ...plan.box(),
        empty: !boxText().trim() };
    }
    // X3: a list or popover of the box is open (the @ or # list on the field, a chip's popover or the Board list): Shift+Tab and Escape are theirs.
    const composerPopOpen = () => Boolean(boxEls.field.hasAttribute('aria-controls') || boxEls.field.hasAttribute('aria-activedescendant') || regions.box.querySelector('[aria-expanded="true"], .team-menu:not([hidden])')); // a closed list stays in the box, hidden

    // ------------------------------------------------------------ drawing

    root.innerHTML = parts.channelShellHtml({ board, fieldHtml: box.composerFieldHtml(named(), idPrefix), standing: standingText(), hintId: idPrefix + box.HINT_ID, keysHtml: box.keysHtml(idPrefix) });
    const q = (selector) => root.querySelector(selector);
    const part = (name) => q('[data-conv-box="' + name + '"]');
    const region = (name) => q('[data-conv-region="' + name + '"]');
    const regions = { head: region('head'), log: region('log'), live: region('live'), pop: region('pop'), announce: region('announce'), box: region('box') };
    const boxEls = { above: part('above'), next: part('next'), staged: part('staged'), typing: part('typing'), shell: part('shell'), locked: part('locked'), composer: part('composer'),
      toolbar: part('toolbar'), left: part('left'), bar: part('bar'), below: part('below'), rule: part('rule'), field: q('[id="' + idPrefix + box.BOX_ID + '"]') };
    const scroller = q('.team-conv__scroll');
    const jump = q('.chat-jump-latest');
    // Row 221: a waiting approval is answered in the dock directly above the message box (renderer-team-project-approvals.js).
    approvals.mount({ timeline: regions.live, composer: q('.team-composer-root'), focus: () => focusBox(), shown: () => { drawBox(); follow(); } });
    const copier = parts.createCopy({ timers, view: root.ownerDocument.defaultView, say: (text) => { s.note = text; s.noteWait = true; drawBox(); } });
    const questions = parts.createQuestions({ log: root, asking, send: call, mayAnswer: mayWrite, errorText, answered: (ref) => { remember(s.answeredQ, ref, true); draw(); focusBox(); } });
    const titles = parts.createTitle({ head: regions.head, named, shown: title, reason: renameBlock, rename: (next) => call('conversationRename', { title: next }), errorText, redraw: () => { drawHead(); drawBox(); },
      timers, maxLength: column.TITLE_MAX, idPrefix,
      renamed: (next) => { if (s.snapshot) s.snapshot = { ...s.snapshot, session: { ...s.snapshot.session, title: next } }; } });
    let firstOpen = null; // the open's promise: a landing waits for the chat's first snapshot (row 223 Phase 7, C13)
    const landing = landings.createPage({ root, scroller, host: regions.box, timers, ready: () => Promise.resolve(firstOpen).then(() => !s.error && !s.disposed), messages: () => history.messages(),
      turns: () => ch.view().turns, more: () => history.more(), earlier, moved: () => onScroll(), changes: (opts) => pop.openChanges(opts) });
    const pop = sides.createSide({ s, ch, popper: () => popper, host: regions.pop, root, scroller, board, questions, asking, mayAnswer: mayWrite, draw, earlier, stop, focusBox, renders, tint: landing.tint,
      memoryKey: draftKey, teamId, projectId, sessionId, listen: (fn) => (typeof store.subscribe === 'function' ? store.subscribe(fn) : () => {}), projectName, call: (method, payload) => store.call(method, payload), filesOk: () => paths.enabled(), field: () => boxEls.field, onFindRefresh: (now) => find.refresh(now), redraw: () => { ch.invalidate(); s.patchLog = true; draw(); s.patchLog = false; }, threads: {
        files: attachments, stage, call: (method, payload) => call(method, { project_id: projectId, ...payload }), me, mayWrite, online: () => !connection(), nameOf: (id) => c().nameOf(id), avatarOf: (id) => (c().avatarOf ? c().avatarOf(id) : null), roleOf: (id) => acts.roleOf(id), timeText: msgRow.timeText,
        markdown: (text, mentions) => markdown(text, mentions), people: () => acts.mentionable(), errorText, messages: () => history.messages(), createReactions: (opts) => room.createReactions({ teamId, sessionId, ...opts }) } });
    // Row 223: the @ list holds Jenny, then the project's members who can read this conversation, then its files.
    const paths = (teamModule('rendererTeamProjectPaths', './renderer-team-project-paths') || { createPaths: () => NO_PATHS }).createPaths({ root, teamId, projectId, projectName, off: Boolean(board), call: (method, payload) => store.call(method, payload),
      files: () => typeof store.team === 'function' && Boolean((store.team(teamId) || {}).filesSupported), field: () => boxEls.field, shell: () => boxEls.shell,
      people: () => (board || !mayWrite() ? [] : acts.mentionable()), mentioned: (person) => { if (person.id !== 'jenny') names.set('@' + person.name, '<@' + person.id + '>'); }, picked: (path) => refsUi.filePicked(path) });
    const catchUp = (teamModule('rendererTeamCatchUp', './renderer-team-catch-up') || { createCatchUp: () => ({ buttonHtml: () => '', dispose() {} }) }).createCatchUp({ doc: root.ownerDocument, root, teamId, kind: 'conversation', projectId, sessionId, call: (method, payload) => store.call(method, payload), toastHost: () => q('.team-conv'), nameOf: (id) => c().nameOf(id), rights: () => ({ project: { name: projectName(), mayAsk: mayWrite() }, online: !connection() }), button: () => q('[data-catch-up="press"]'), slot: () => q('[data-conv-box="recap"]') });
    const popper = turnPop.createTurnPop({ host: pop.pane('work'), doc: root.ownerDocument, markdown, liveMarkdown, sessionKey: draftKey, onAction: (kind) => pop.action(kind), paths, idPrefix });
    // A match in Jenny's work opens its turn and that one row; the focus stays in the field (the popover is never focused here).
    const find = (teamModule('rendererTeamProjectFind', './renderer-team-project-find') || { createFind: () => NO_FIND }).createFind({ root, idPrefix, turns: () => ch.view().turns, markdown, toLocal: turnPop.toLocalMessages, more: () => history.more(), capped: () => history.hidden(), earlier,
      redrawHead: () => drawHead(), openTurn: (id, ref) => { if (s.popTurn !== id) pop.open(id, true); popper.revealRow(ref); } });
    const acts = (teamModule('rendererTeamProjectActions', './renderer-team-project-actions') || { createActions: () => NO_ACTS }).createActions({ root, teamId, projectId, sessionId, board: Boolean(board),
      onOpenConversation: board && typeof board.onOpenConversation === 'function' ? board.onOpenConversation : null, call: (method, payload) => store.call(method, payload), timers, me, role,
      running: () => running() || s.settling, online: () => !connection(), nameOf: (id) => c().nameOf(id), projectName, named, approvalFoot: (id) => pop.footHtml(id, 'approval', true), messages: () => history.messages(), view: () => ch.view(), snapshot: () => s.snapshot,
      openTurn: (id) => pop.open(id), thread: { may: () => pop.mayReply(), rootOf: (item) => pop.rootOfItem(item), open: (id, kind, from) => pop.openThread(id, kind, from) }, errorText, timeText: msgRow.timeText, receiptHtml: box.receiptHtml, promptMax: box.PROMPT_MAX, redraw: () => { ch.invalidate(); draw(); },
      react: (id, row) => reactions.picker(id, (row && row.querySelector('[data-team-msg-action="react-pick"]')) || row), askJennyBlock, askJennyMessage });
    // Row 223: #team's reaction chips and picker on a teammate's message; a record's `rev` is the snapshot's count.
    const reactions = room.createReactions({ host: q('.team-conv__stage'), teamId, sessionId, seq: () => s.seq, messageOf, redraw: () => { ch.invalidate(); draw(); },
      ctx: () => ({ me: me(), canWrite: mayWrite(), online: !connection(), nameOf: (id) => c().nameOf(id) }), root,
      react: (id, key, on) => store.call('conversationMessageReact', { ...ids, project_id: projectId, message_id: id, key, on }) });
    const nextUp = room.createNextUp({ queue: () => s.snapshot && s.snapshot.queue, me, admin: () => role() === 'admin', nameOf: (id) => c().nameOf(id), errorText, host: () => boxEls.next,
      call: (method, payload) => call(method, { project_id: projectId, ...payload }), redraw: () => drawBox(), focusBox, say: (text) => { s.note = text; } });
    const typing = room.createTyping({ timers, clock, me, send: () => call('conversationTyping', { project_id: projectId }), changed: () => drawTyping() });
    const staged = room.createStaged({ ...stage, changed: () => drawBox() });
    const intake = board ? null : staged.intake({ field: boxEls.field, host: q('.team-conv'), overlay: q('.team-conv__stage'), skip: regions.pop, ready: () => mayWrite() && !s.closed && !s.error, online: () => !connection(),
      offline: () => { s.note = jt('team.attach.dropOffline', 'Files need the team online'); s.noteWait = false; drawBox(); } }); // C3: paste and drop
    jump.toggleAttribute('inert', true);
    const kept = draftStore.createDrafts({ memory: drafts, key: draftKey, cap: CAPS.drafts, timers, call: (method, payload) => store.call(method, { ...ids, ...payload }) });
    boxEls.field.value = kept.text();
    void kept.restore((text) => { if (!boxEls.field.value) { boxEls.field.value = text; drawBox(); } });

    function focusTarget() {
      return (!boxEls.composer.hidden && boxEls.field) || Array.from(regions.box.querySelectorAll('button:not([disabled])')).find((b) => !b.closest('.approval-dock')) || q('.team-back');
    }
    function focusBox() { const el = focusTarget(); if (el && typeof el.focus === 'function') el.focus({ preventScroll: true }); }
    const focusedIn = (el) => { const active = root.ownerDocument.activeElement; const key = active && el.contains(active) ? keyOf(active) : ''; return key === '|' ? '' : key; };
    // A write that took the focused control away: the same control again, else the box; never the page.
    function refocus(el, had) {
      if (!had) return;
      const doc = root.ownerDocument;
      const active = doc.activeElement;
      if (active && active !== doc.body && root.contains(active) && !active.closest('[hidden]')) return;
      const same = had === idPrefix + box.BOX_ID ? null : Array.from(el.querySelectorAll('[id], [data-project-action], .team-msg')).find((one) => !one.disabled && keyOf(one) === had);
      const next = same || focusTarget();
      if (!next || typeof next.focus !== 'function') return;
      next.focus({ preventScroll: true });
      if (next.id === idPrefix + RENAME_ID && typeof next.setSelectionRange === 'function') next.setSelectionRange(next.value.length, next.value.length);
    }
    function write(name, html, counter) {
      if (last[name] === html) return;
      const had = focusedIn(regions[name]);
      // The running turn's row is patched in place: its buttons survive the stream's repaints.
      // A log that holds hydrated diagrams/math is also patched in place so settled drawings survive later turns.
      if (name === 'live' || (name === 'log' && (s.patchLog || msgRow.hasRichBlocks(regions.log)))) channel.patch(regions[name], html); else regions[name].innerHTML = html;
      last[name] = html;
      paths.mark(regions[name]);
      acts.mark(regions[name]);
      renders[counter] += 1;
      if (name === 'live') approvals.sync();
      if (name === 'live' && asking().length) questions.sync();
      if (name === 'log' || name === 'live') {
        rows.rove(scroller);
        attachments.hydrate(regions[name]);
        msgRow.hydrateRichBlocks(regions[name], { isStreaming: name === 'live' && Boolean(s.stream && !s.stream.ended) });
      }
      refocus(regions[name], had);
    }
    // The find field goes back into a head that was written again (its slot is new); an unchanged head keeps it.
    const drawHead = () => { const had = find.focused(); const html = headHtml(); const fresh = last.head !== html; write('head', html, 'head'); if (fresh) find.attach(regions.head, had); };
    const nextHtml = () => (board || s.error || s.closed ? '' : nextUp.html());
    function drawBox() {
      const made = s.error || s.closed ? NO_BOX : { ...box.composerParts(boxState()), next: nextHtml(), staged: board ? '' : box.stagedHtml(refsUi.stagedHtml(), staged.trayHtml()) };
      const had = focusedIn(regions.box);
      let wrote = false;
      for (const name of BOX_WRITES) {
        if (lastBox[name] === made[name]) continue;
        if (name === 'left' || name === 'bar') prefs.writeSlot(boxEls[name], made[name]);
        else boxEls[name].innerHTML = made[name];
        lastBox[name] = made[name];
        wrote = true;
        if (name === 'next') nextUp.written();
      }
      const shown = { composer: made.composer, toolbar: made.composer || made.toolbar === true, locked: Boolean(made.locked), shell: made.composer || Boolean(made.locked) };
      for (const name of Object.keys(shown)) if (boxEls[name].hidden === shown[name]) { boxEls[name].hidden = !shown[name]; wrote = true; }
      if (boxEls.shell.dataset.sendLifecycle !== made.lifecycle) boxEls.shell.dataset.sendLifecycle = made.lifecycle;
      parts.paintRule(boxEls, made);
      const placeholder = box.placeholderOf(named(), plan.on());
      if (boxEls.field.placeholder !== placeholder) { boxEls.field.placeholder = placeholder; boxEls.field.setAttribute('aria-label', placeholder); }
      drawTyping();
      if (!wrote) return;
      renders.box += 1;
      refocus(regions.box, had);
    }
    // #team's typing line above the box; its height is kept by CSS, so its words come and go without a jump.
    function drawTyping() { const text = typing.text((id) => c().nameOf(id)); if (boxEls.typing.textContent !== text) boxEls.typing.textContent = text; }
    function showJump() {
      const visible = String(!pinned);
      if (jump.dataset.visible === visible) return;
      jump.dataset.visible = visible;
      jump.toggleAttribute('inert', pinned);
    }
    function follow() { if (pinned) scroller.scrollTop = scroller.scrollHeight; }
    function onScroll() { pinned = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - PIN_SLACK; showJump(); }
    // While the running turn's line shows a time, its row (and an open popover) is drawn again each second.
    function armTick() {
      if (!ticking || s.disposed || s.closed || s.error) { if (tick !== null) { timers.clear(tick); tick = null; } return; }
      if (tick === null) tick = timers.set(() => { tick = null; if (!s.disposed) { const v = ch.view(); writeLive(v); pop.paint(v); follow(); } }, TICK_MS);
    }
    function writeLive(v) {
      if (s.stream && s.stream.text !== liveCache.text) { liveCache.text = s.stream.text; if (s.stream.text) liveCache.at = clock(); }
      write('live', ch.liveHtml(v), 'live');
      if (fastLane) fastLane.syncAfterWrite(v);
      ticking = Boolean(v.live && v.live.status === 'running' && ch.chipOf(v.live, v).elapsed);
      armTick();
      announce(v);
    }
    function writeLog(v) {
      write('log', ch.logHtml(v), 'log');
    }
    // A turn's state changes (not its clock), said once each.
    function announce(v) {
      const said = ch.announce(v, s.announced);
      if (said) { s.announced = said.key; regions.announce.textContent = said.text; }
    }
    function draw() {
      if (s.disposed) return;
      const v = ch.view();
      if (s.popTurn && !v.turns.some((t) => t.id === s.popTurn)) s.popTurn = '';
      drawHead();
      writeLog(v);
      writeLive(v);
      pop.paint(v);
      find.refresh();
      drawBox();
      follow();
    }
    fastLane = parts.createLiveFastLane({ s, ch, live: liveCache, regions, pop, follow, clock, timers, frames, liveMarkdown, every: LIVE_EVERY_MS });
    const painter = parts.createPainter({ s, live: liveCache, timers, frames, clock, draw, every: LIVE_EVERY_MS, fastLane });
    const { take, onEvent } = intakes.createIntake({ s, history, typing, nextUp, rulesWatch, approvals, pop, plan, titles, kept, staged, ch, painter, fastLane, clock, remember, filesChanged, questionsIn, running, authorOf, draw, stopClock, exec: execLive, execSoon });

    // ------------------------------------------------------------ data

    function push(payload) {
      if (s.disposed || !payload) return;
      switch (payload.kind) {
        case 'snapshot': if (payload.snapshot) { take(payload.snapshot); draw(); } return;
        case 'conversation_event': onEvent(payload); return;
        case 'closed': s.closed = errorText({ reason: payload.reason }); titles.close(); staged.discard(); stopClock(); draw(); return;
        case 'rule_answered': void approvals.ruleAnswered(payload); return;
        default:
      }
    }

    // ------------------------------------------------------------ actions

    // The open: its answer is the snapshot, or the sentence a failed one leaves (Try again opens it once more).
    function open() {
      if (opening) return null;
      opening = true;
      return store.call('conversationOpen', ids).then((answer) => {
        opening = false;
        // Closed before the open answered: the close already went, and this one covers an open that landed after it.
        if (s.disposed) { if (answer.ok) void store.call('conversationClose', ids); return; }
        if (answer.ok) { s.error = ''; retried = false; take(answer.snapshot); pinned = true; } else s.error = errorText(answer.error);
        draw();
      }, () => { opening = false; });
    }

    async function run(key, method, payload) {
      if (s.busy.has(key) || s.disposed) return null;
      s.busy.add(key);
      s.note = '';
      s.noteWait = false;
      draw();
      const answer = await store.call(method, { ...ids, ...payload });
      if (s.disposed) return answer;
      s.busy.delete(key);
      if (!answer.ok) s.note = errorText(answer.error);
      draw();
      return answer;
    }

    // One older page above what is held. The messages the person was reading stay where they are.
    async function earlier() {
      const reading = history.earlier();
      if (!reading) return false;
      writeLog(ch.view());
      if (!(await reading)) return false;
      const below = scroller.scrollHeight - scroller.scrollTop;
      draw();
      if (!pinned) scroller.scrollTop = Math.max(0, scroller.scrollHeight - below);
      follow();
      return true;
    }

    // `now`: the box was emptied by a send, which is written without the pause.
    const saveDraft = (now = false) => kept.save(boxEls.field.value, now);
    // The box emptied after a send, when nothing more was typed while it was out.
    function sent(text) {
      if (boxEls.field.value !== text) return;
      boxEls.field.value = '';
      names = new Map(); approvals.dropKept();
      saveDraft(true);
    }
    // What blocks an ask now (the team not online, the picked model offline), said in the box. A post waits only for the team (audit 4a).
    const held = () => Boolean(prefs.offline() || connection());
    // Enter: a message to the team (row 223 C2). Mentions are the teammates picked from the @ list whose names are still in the text.
    async function post() {
      const text = boxEls.field.value;
      if (!text.trim() || connection() || staged.count() || !mayWrite()) return;
      const writes = teamModule('rendererTeamChatWrites', './renderer-team-chat-writes');
      const wire = writes ? writes.toWire(text.trim(), names) : text.trim();
      if (wire.length > MESSAGE_MAX) { s.note = jt('team.conv.tooLong', 'That message is too long to send.'); drawBox(); return; }
      const mentions = writes ? writes.tokenIds(wire).filter((id) => id.startsWith('member_')).slice(0, 16) : [];
      const answer = await run('box', 'conversationMessagePost', { project_id: projectId, text: wire, ...(mentions.length ? { mentions } : {}), client_message_id: freshId(), ...refsUi.payload() });
      if (answer && answer.ok) { sent(text); refsUi.sent(); drawBox(); } // the host took the links: their chips go
    }
    // Ask Jenny: the box's text or `prompt` (a failed turn's, Build it's), with the staged files; while she runs it joins Next up (a full one is said, the text stays).
    // Row 249 D3: Send again carries the failed prompt's own files (`files`, its saved attachment records) by id, never the box's.
    async function ask(prompt, fromBox = true, again = []) {
      const text = fromBox ? boxEls.field.value : String(prompt || '');
      const trimmed = text.trim();
      if (!trimmed || !mayWrite()) return;
      if (held()) { if (!fromBox) { s.note = parts.sendAgainWhy(root.ownerDocument, connection(), prefs.box().above); s.noteWait = true; drawBox(); } return; }
      if (trimmed.length > box.PROMPT_MAX) { s.note = jt('team.conv.tooLong', 'That message is too long to send.'); drawBox(); return; }
      if ((running() || ((s.snapshot && s.snapshot.queue) || []).length) && nextUp.waitsTooLong(trimmed)) { s.note = nextUp.tooLongText(); drawBox(); return; }
      const files = fromBox ? (board ? [] : staged.ids()) : again.map((f) => f.id);
      if (fromBox && !board && staged.blockReason()) { s.note = staged.blockReason(); drawBox(); return; }
      const answer = await run('box', 'conversationSend', { ...sendPayload(trimmed), ...(files.length ? { attachment_ids: files } : {}) });
      if (!answer || !answer.ok) {
        if (answer && !fromBox && again.length && /^attachment_/.test(String((answer.error || {}).reason || ''))) { filesGone(text, again); return; }
        if (answer) { if (fromBox) staged.refused(answer.error); if (refsUi.refused(answer.error)) { s.note = ''; drawBox(); } }
        return; // a board gone: the chip says why
      }
      if (fromBox && files.length) staged.clearSent(files);
      if (answer.queued) nextUp.mine(answer.queue_id); else s.asked = true;
      if (fromBox) { sent(text); refsUi.askedWithChips(); } // an ask takes no links: they wait for the next team message
      pinned = true;
      draw();
    }
    // Row 259 F13: send an existing teammate message to Jenny without posting a duplicate.
    function askJennyBlock() { const st = sendState.decide({ ...boxState(), empty: false, staged: 0, stagedWhy: '' }).ask; return st.enabled ? '' : st.reason; }
    async function askJennyMessage(id) {
      if (!id || !mayWrite() || askJennyBlock()) return;
      const answer = await run('box', 'conversationMessageAskJenny', { project_id: projectId, message_id: id });
      if (!answer || !answer.ok) return;
      if (answer.queued) nextUp.mine(answer.queue_id); else s.asked = true;
      pinned = true;
      draw();
    }
    // Row 249 D3: the host no longer has a failed prompt's files for this device (expired after a day, or sent from another
    // PC). Nothing is sent without them: the prompt goes into an empty box (never over a draft) and the note names them.
    const filesOf = (m) => (Array.isArray(m.attachments) ? m.attachments : []).filter((f) => f && typeof f.id === 'string' && f.id).slice(0, 8);
    function filesGone(text, files) {
      if (!boxEls.field.value.trim()) { boxEls.field.value = text; saveDraft(true); }
      const names = files.map((f) => column.clean(f.display_name, 120)).filter(Boolean).join(', ') || jt('team.conv.againFilesSome', 'its files');
      s.note = jt('team.conv.againFiles', 'Not sent: {files} can no longer be sent from here. Attach them again, then send.', { files: names });
      s.noteWait = false;
      drawBox();
    }
    // Enter asks Jenny when the text names her, and always on the Board's column; Ctrl+Enter and Ask Jenny ask. The decision the buttons
    // are drawn from decides first: a held action sends nothing, and a held Ctrl+Enter says why (a held primary's reason is in the rule).
    function submit(askJenny) {
      const d = sendState.decide(boxState());
      const kind = askJenny ? 'ask' : d.primary;
      if (d[kind].enabled) return kind === 'ask' ? ask() : post();
      const why = sendState.keyNote(d, kind);
      if (why) { s.note = why; s.noteWait = false; drawBox(); }
      return null;
    }
    function stop() { const stream = streamId(); if (stream) { s.stoppedBy = me(); s.stoppedFor = s.liveTurn; void run('box', 'conversationCancel', { stream_id: stream }); } }

    function copyText(id) {
      const turn = ch.view().turns.find((t) => t.messages.some((one) => one.id === id));
      return turn ? (turn.finalText || turn.text) : (history.messages().find((one) => one.id === id) || {}).content || '';
    }

    function onClick(event) {
      const from = (selector) => (event.target && event.target.closest ? event.target.closest(selector) : null);
      if (refsUi.onClick(event) || approvals.click(event, root) || globalThis.rendererApprovalCardLayout?.toggleWhy?.(event.target) || plan.click(event) || questions.click(event) || prefs.click(event)) return;
      const mark = from('[data-team-msg-action]');
      if (mark && !mark.disabled && mark.getAttribute('aria-disabled') !== 'true' && root.contains(mark) && (mark.dataset.teamMsgAction === 'thread' ? pop.threadLink(mark) : reactions.click(mark))) return;
      const target = from('[data-project-action]');
      if (!target || target.disabled || !root.contains(target)) return;
      const action = target.dataset.projectAction;
      switch (action) {
        case 'send': void submit(false); return;
        case 'ask': void submit(true); return;
        case 'attach': void staged.pick(); return;
        case 'attach-remove': staged.remove(target.dataset.teamUpload); return;
        case 'stop': stop(); return;
        case 'allow-all': case 'deny-all': void approvals.decideBatch(action === 'allow-all'); return;
        case 'rename': if (!s.closed && !s.error) titles.start(); return;
        case 'turn-open': case 'steps-toggle': case 'turn-step': case 'thread-open': case 'thread-reply': case 'changes-open': pop.act(action, target); return;
        case 'reopen': if (target.closest('[data-conv-region="log"]')) void open(); return;
        case 'send-again': { const t = ch.view().turns.find((one) => one.id === target.dataset.turnId); if (t && t.prompt) void ask(String(t.prompt.content || ''), false, filesOf(t.prompt)); return; }
        case 'queue-edit': case 'queue-edit-save': case 'queue-edit-cancel': case 'queue-cancel': nextUp.click(action, target.dataset.queueId); return;
        case 'code': channel.fence(boxEls.field); saveDraft(); return;
        case 'copy': { const text = copyText(target.dataset.messageId || ''); if (text) void copier.copy(target, text); return; }
        case 'earlier': void earlier(); return;
        case 'find': find.open(); return;
        case 'latest': pinned = true; follow(); showJump(); focusBox(); return;
        default:
      }
    }
    // The box's field first; then the Next up editor, the title's field and a question card, each by its own controller.
    function onInput(event) {
      if (event.target === boxEls.field) {
        saveDraft(); refsUi.onInput();
        if (mayWrite() && boxEls.field.value.trim() && !connection()) typing.typed();
        drawBox();
        return;
      }
      if (!nextUp.input(event) && !plan.input(event) && !titles.handle(event)) questions.edit(event);
    }
    function onKeydown(event) {
      if (refsUi.onKeydown(event) || plan.key(event, boxEls.field) || prefs.key(event)) return;
      rows.key(event, scroller);
      if (event.target === boxEls.field) {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void submit(event.ctrlKey || event.metaKey); }
        return;
      }
      if (nextUp.key(event) || pop.key(event)) return; // Esc closes the work panel from the channel too
      if (!titles.handle(event)) questions.key(event);
    }

    function stopClock() {
      painter.stop(); if (fastLane) fastLane.reset();
      if (execTimer !== null) timers.clear(execTimer); execTimer = null;
      if (tick !== null) timers.clear(tick); tick = null;
    }

    const listeners = [['click', onClick], ['input', onInput], ['change', onInput], ['keydown', onKeydown], ['focusout', (event) => { titles.handle(event); plan.blur(event); }], ['focusin', (event) => rows.note(event, scroller)],
      ['submit', (event) => { event.preventDefault(); }]];
    for (const [type, handler] of listeners) root.addEventListener(type, handler);
    scroller.addEventListener('scroll', onScroll);
    // The GPU list changing (a GPU shared or gone) redraws the box's parts only; the text field is never replaced.
    const gpuStore = (stores() || {}).getTeamStore;
    const stopGpu = typeof gpuStore === 'function' ? gpuStore().subscribe(() => { if (!s.disposed) drawBox(); }) : null;
    draw();
    firstOpen = open();

    return {
      push,
      // The team's projects changing can change this member's role here; the roster changes names.
      update(change) {
        if (!change || change.team_id !== teamId || s.disposed) return;
        if (change.type === 'list') drawHead(); else if (change.type === 'board') { drawHead(); drawBox(); } else if (change.type === 'projects' || change.type === 'roster') { ch.invalidate(); if (change.type === 'roster') pop.refreshThread(); draw(); paths.refresh(); acts.refresh(); attachments.hydrate(); }
        // The team back online after a failed open: one more try (Try again stays for the next).
        if (change.type === 'roster' && s.error && !retried && c().team.state === 'online') { retried = true; void open(); }
      },
      focusTarget,
      openFind: () => find.open(), land: (what) => (s.disposed ? Promise.resolve('ignored') : landing.land(what)),
      resources: () => ({ timer: typing.armed(), frame: painter.pending() || tick !== null || execTimer !== null, listeners: s.disposed ? 0 : listeners.length, messages: history.messages().length,
        tools: s.stream ? s.stream.tools.length : 0, ...approvals.counts(), cached: rows.size(), queued: ((s.snapshot && s.snapshot.queue) || []).length, staged: staged.count() }),
      dispose() {
        if (s.disposed) return;
        s.disposed = true;
        stopClock();
        typing.stop();
        staged.stop(); if (intake) intake.dispose();
        copier.stop();
        titles.close();
        kept.dispose();
        for (const [type, handler] of listeners) root.removeEventListener(type, handler);
        scroller.removeEventListener('scroll', onScroll);
        if (stopGpu) stopGpu();
        prefs.dispose();
        approvals.dispose();
        pop.dispose(); popper.dispose(); landing.dispose(); execLive.dispose(); if (fastLane) fastLane.dispose();
        paths.dispose(); catchUp.dispose(); refsUi.dispose();
        find.dispose();
        acts.dispose();
        reactions.dispose();
        rows.clear(); attachments.dispose();
        ch.clear();
        root.textContent = '';
        void store.call('conversationClose', ids);
      },
    };
  }

  return { createConversation };
});
