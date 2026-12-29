'use strict';

// The chat room on the phone (row 229, phone C6/C7 + v1.1): keeps the snapshot and the live turn, sends what the person
// writes, and hands each part of the screen what to show. The conversation and the scroll place are in chat-messages.js,
// the live reply in chat-stream.js, the message field in chat-composer.js, unsent text and messages on their way in
// chat-drafts.js, the work line and its sheet in chat-activity.js, cards and header in chat-cards.js, and where a chat
// opens in chat-find-message.js.
const { oneAtATime } = require('../remote-state');
const { el, clear } = require('../remote-dom');
const { renderDiff } = require('./diff-view');
const { refusalText, toolWords } = require('./inbox-view');
const { createComposerMedia, modeLabel, modelLabel, shortModelLabel } = require('./composer-media');
const {
  createApprovalTray, openLightbox, createFilesEntry, chatProblemText, createChatMenu, buildChatHeader,
} = require('./chat-cards');
const { createQueue } = require('./chat-queue');
const { createMessageActions } = require('./message-actions');
const { createWorkLines } = require('./chat-activity');
const { shownMode, openPicture, createPcLine } = require('./chat-pc');
const { createMessageFinder } = require('./chat-find-message');
const {
  createMessageList, collectTurnSteps, finishedTurn, createHello, createWorkSlot, createScrollKeeper, buildChatDom,
} = require('./chat-messages');
const {
  newLive, applyStreamDelta, closePiece, noteStep, dropStored, discardDraft, liveLineModel, createRenderPacer, createLiveStreamRenderer,
} = require('./chat-stream');
const { createComposer } = require('./chat-composer');
const {
  keepChatDraft, readChatDraft, forgetChatDraft, draftKeeper, takeReturns, createOutbox,
} = require('./chat-drafts');

const PAGE = 30;
// Matches server TAIL_COALESCE_MS (50 ms) for smooth ~16–20 fps streaming instead of choppy 4 fps jumps.
const DELTA_RENDER_MS = 55;

function readWork(snap) {
  const row = snap.work && typeof snap.work === 'object' ? snap.work : {};
  return {
    id: typeof row.work_id === 'string' ? row.work_id : '',
    revision: Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : -1,
    paused: row.state === 'paused' && row.resumable !== false,
  };
}

function createChatRoomView({
  state, transport, nav, jt, env = {},
}) {
  let container = null;
  let doc = null;
  let alive = false;
  let gone = false;
  let clockTimer = null;
  const deltaRenderMs = Number.isSafeInteger(env.deltaRenderMs) && env.deltaRenderMs >= 0 ? env.deltaRenderMs : DELTA_RENDER_MS;
  const liveRenderer = createLiveStreamRenderer(jt);
  const pacer = createRenderPacer({
    getWindow: () => doc && doc.defaultView,
    delayMs: deltaRenderMs,
    render: () => { if (alive) renderTail(); },
  });
  let sessionId = '';
  let unsubscribe = null;
  let media = null;
  let closeOverlay = null;
  // The parts of the screen, made by build().
  let nodes = {};
  let composer = null;
  let keeper = null;
  let lines = null;
  let list = null;
  let slot = null;
  let hello = null;
  let tray = null;
  let outbox = null;
  let finder = null; // where the chat opens, when not at its end
  let files = null;
  let pcLine = null;
  let queueView = null;
  let menu = null; // the header's More button and its sheets
  let actions = null; // the sheet of one message
  // Snapshot truth
  let loaded = false;
  let failed = false;
  let messages = [];
  let proposals = [];
  let sessionChanges = [];
  let bookmarked = new Set(); // ids of this chat's bookmarked messages
  let hasMore = false;
  let session = null;
  let prefs = { model: '', run_mode: 'ask' };
  let active = null;
  let work = { id: '', revision: -1, paused: false };
  let queue = [];
  let hadFull = false;
  // Live streaming & UI state
  let live = null;
  let liveSteps = new Map();
  let finishedStream = '';
  let forcedRunning = false;
  const nextStepPicked = new Map();
  let sending = false;
  // A new message is on its way: the turn shows as working before the PC has answered.
  let posting = false;
  // The field's text while it is on its way as a steer: it is not a draft unless the steer fails.
  let steering = '';
  let stopTaking = null;
  let paging = null;
  let lastConnection = 'open';

  const connected = () => state.get().connection === 'open';
  const fullOn = () => state.get().full?.state === 'on';
  const problemText = (error) => chatProblemText(error, refusalText, jt);
  const running = () => active !== null || live !== null || forcedRunning;
  const hasDraft = () => Boolean((composer && composer.value().trim()) || (media && media.attachmentIds().length > 0));
  const assetUrl = (sid, aid) => (typeof transport.sessionAssetUrl === 'function'
    ? transport.sessionAssetUrl(sid, aid)
    : `/api/remote/v1/sessions/${encodeURIComponent(sid)}/assets/${encodeURIComponent(aid)}`);

  function clearOverlays() {
    if (closeOverlay) { closeOverlay(); closeOverlay = null; }
    for (const part of [lines, menu, actions, queueView]) part?.close();
  }

  function syncClockTimer() {
    const need = alive && running() && !work.paused;
    if (need && clockTimer === null) {
      clockTimer = setInterval(() => { if (alive) renderWorkSlot(); }, 1000);
      if (clockTimer && typeof clockTimer.unref === 'function') clockTimer.unref();
    } else if (!need && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  // ---- reading ----

  function applySnapshot(snap) {
    const recent = Array.isArray(snap.messages) ? snap.messages : [];
    const first = recent.length ? recent[0].message_id : '';
    // A page with nothing before it is the whole chat: rows held in front of it are ones the PC dropped.
    const at = loaded && first && snap.has_more === true ? messages.findIndex((row) => row.message_id === first) : -1;
    messages = at >= 0 ? messages.slice(0, at).concat(recent) : recent;
    hasMore = at >= 0 ? hasMore : snap.has_more === true;
    session = snap.session || session;
    proposals = Array.isArray(snap.proposals) ? snap.proposals : [];
    sessionChanges = Array.isArray(snap.session_changes) ? snap.session_changes : [];
    bookmarked = new Set(Array.isArray(snap.bookmarked) ? snap.bookmarked : []);
    const stored = snap.preferences || {};
    prefs = { ...stored, model: stored.model ?? (session && session.model) ?? '', run_mode: stored.run_mode ?? (session && session.run_mode) ?? 'ask' };
    active = snap.active_turn && snap.active_turn.stream_id !== finishedStream ? snap.active_turn : null;
    work = readWork(snap);
    queue = Array.isArray(snap.queue) ? snap.queue : [];
    forcedRunning = false;
    liveSteps = new Map();
    if (active) {
      if (!live || (active.stream_id && live.streamId !== active.stream_id)) {
        live = newLive(active.stream_id);
        const parsed = Date.parse(active.started_at);
        if (Number.isFinite(parsed)) live.startedAt = parsed;
      }
    } else {
      live = null;
    }
    loaded = true;
    failed = false;
    syncClockTimer();
  }

  async function readOnce() {
    const first = !loaded;
    try {
      const snap = await transport.command('sessions.snapshot', { session_id: sessionId, limit: PAGE });
      if (!alive) return;
      applySnapshot(snap);
    } catch (error) {
      if (!alive) return;
      failed = !loaded;
      if (loaded) setProblem(refusalText(error && error.reason, jt));
    }
    renderAll();
    if (!loaded) return;
    if (first) void finder.ready({ ...nodes, has: (id) => messages.some((row) => row.message_id === id), hasMore: () => hasMore, loadEarlier });
    files.ask();
  }

  const requestRead = oneAtATime(readOnce, () => alive);

  // One read at a time, a second ask joins it. Resolves false when the page could not be read.
  function loadEarlier(limit = PAGE) {
    if (messages.length) paging = paging || readEarlier(limit).finally(() => { paging = null; });
    return paging || Promise.resolve(false);
  }

  async function readEarlier(limit) {
    list.setLoadingEarlier(true);
    try {
      const snap = await transport.command('sessions.snapshot', { session_id: sessionId, limit, before_message_id: messages[0].message_id });
      if (!alive) return false;
      messages = (Array.isArray(snap.messages) ? snap.messages : []).concat(messages);
      hasMore = snap.has_more === true;
      keeper.holdAt(nodes.list.querySelector('[data-msg-id]'), () => renderMessages({ quiet: true }));
      return true;
    } catch (error) {
      if (alive) setProblem(refusalText(error && error.reason, jt));
      return false;
    } finally {
      if (alive) list.setLoadingEarlier(false);
    }
  }

  // ---- work line, messages & live reply ----

  function renderWorkSlot() {
    if (!container) return;
    const shown = loaded && (running() || work.paused || posting);
    const line = shown ? liveLineModel({
      live, work, jt, starting: posting && !running(), steps: collectTurnSteps(messages, liveSteps),
    }) : null;
    slot.render({ loaded, failed, line });
  }

  function renderTail() {
    pacer.drew();
    if (!container) return;
    if (live) dropStored(live, messages);
    renderWorkSlot();
    liveRenderer.render(doc, nodes.liveWrap, {
      loaded,
      active: running() || work.paused,
      text: live && live.text ? live.text : '',
    });
    keeper.stick();
  }

  // `quiet` draws an earlier page, where nothing arrives and the reader's place is the caller's to keep.
  function renderMessages({ quiet = false } = {}) {
    if (!container) return;
    const taken = outbox.settle(messages);
    list.render({
      messages,
      proposals,
      hasMore,
      loaded,
      running: running(),
      paused: work.paused,
      sending,
      connected: connected(),
      full: fullOn(),
      bookmarked,
      quiet,
      taken,
      hadLive: !nodes.liveWrap.hidden,
    });
    if (!quiet) keeper.stick();
  }

  // ---- composer, Quick Steer & Stop-to-Steer ----

  function setProblem(text, offer = false) {
    composer.setProblem(text, offer ? { steer: () => { void deliver('chat.steer'); }, queue: () => { void deliver('chat.queue_add'); } } : null);
  }

  function syncField() {
    if (!container) return;
    // Nothing said yet, nothing running and nothing on its way: the chat greets.
    const fresh = loaded && !messages.length && !running() && !work.paused && !sending && !nodes.pending.childElementCount;
    hello(fresh);
    composer.sync({
      connected: connected(),
      loaded,
      fresh,
      model: modelLabel(prefs.model, state.get().bootstrap?.models, jt),
      modelShort: shortModelLabel(prefs.model, state.get().bootstrap?.models, jt),
      mode: modeLabel(shownMode(prefs), jt),
      runMode: shownMode(prefs),
      running: running(),
      paused: work.paused,
      sending,
      posting,
      recording: Boolean(media && media.isRecording()),
      typed: hasDraft(),
      mediaBusy: media.isBusy(),
      queuesOnly: media.hasFiles(),
      voiceAvailable: media.voiceAvailable(),
      workId: work.id,
      workRevision: work.revision,
      // With Full control this phone may use them.
      desktopOnlyTools: prefs.pc_tools ? [] : session && session.desktop_only_tools,
    });
    pcLine.sync(prefs, connected());
    queueView.sync(queue, connected());
    actions.sync();
  }

  function turnStarted(reply) {
    finishedStream = '';
    keeper.pin();
    const streamId = reply && reply.stream_id;
    if (!live || !streamId || live.streamId !== streamId) live = newLive(streamId);
    active = { stream_id: live.streamId };
    syncClockTimer();
    renderAll();
    void requestRead();
  }

  // Sends the field's text (or `overrideText`) as a new message, a steer or a waiting message. Resolves true when the PC took it.
  async function deliver(operation, overrideText = null) {
    const typed = overrideText === null;
    const text = String(typed ? composer.value() : overrideText).trim();
    const ids = typed ? media.attachmentIds() : [];
    if (sending || !connected() || (!text && ids.length === 0) || (typed && media.isBusy())) return false; // nor while one uploads (JB-521)
    if (operation === 'chat.steer' && typed && media.hasFiles()) operation = 'chat.queue_add'; // only pictures steer (JB-485)
    finder.stop(); // sending goes to the end, so a message still being looked for is left
    sending = true;
    posting = operation === 'chat.send';
    setProblem('');
    const sent = posting ? outbox.post(text, { typed, messages, loaded }) : null;
    steering = typed && !posting ? text : '';
    const toDraft = steering ? draftKeeper(sessionId, text) : (sent && sent.toDraft);
    renderWorkSlot();
    syncField();
    keeper.stick();
    try {
      const reply = await transport.command(operation, { session_id: sessionId, text, ...(ids.length ? { attachment_ids: ids } : {}) });
      if (!alive) return true;
      if (sent) turnStarted(reply);
      else if (typed) outbox.steerTaken(text, ids);
      if (operation === 'chat.queue_add') void requestRead();
      return true;
    } catch (error) {
      if (alive) outbox.failed(error, { operation, sent, typed, ids });
      else if (toDraft && !(sent && sent.arrived())) toDraft(problemText(error));
      return false;
    } finally {
      sending = false;
      posting = false;
      steering = '';
      if (alive) { renderWorkSlot(); syncField(); }
    }
  }

  async function pickNextStep(callId, action) {
    if (sending || !connected() || running()) return;
    nextStepPicked.set(callId, action.label);
    renderMessages();
    const taken = await deliver('chat.send', action.message);
    if (taken || !alive) return;
    nextStepPicked.delete(callId);
    renderMessages();
  }

  async function stopTurn() {
    setProblem('');
    const streamId = (active && active.stream_id) || (live && live.streamId) || '';
    try {
      await transport.command('chat.stop', { session_id: sessionId, ...(streamId ? { stream_id: streamId } : {}) });
    } catch (error) {
      if (alive) { setProblem(problemText(error)); void requestRead(); }
    }
  }

  async function control(operation) {
    setProblem('');
    try {
      await transport.command(operation, { session_id: sessionId, work_id: work.id, expected_revision: work.revision });
    } catch (error) {
      if (alive) setProblem(problemText(error));
    }
    void requestRead();
  }

  async function disarm() {
    try {
      const answer = await transport.command('full_auto.disarm', { session_id: sessionId });
      prefs = { ...prefs, full_auto: answer.full_auto };
    } catch (error) {
      if (alive) setProblem(refusalText(error && error.reason, jt));
    }
    if (alive) syncField();
  }

  // ---- events ----

  function onDelta(data) {
    const applied = applyStreamDelta(live, data);
    if (!applied) return;
    live = applied.live;
    if (applied.gap) void requestRead();
    syncClockTimer();
    pacer.schedule();
  }

  function onEvent(event) {
    if (!alive) return;
    if (event.type === 'resync_required') { files.turnFinished(); void requestRead(); return; }
    const data = event.data || {};
    // Its settings or its waiting messages changed, here, at the PC or on another phone.
    if (event.type === 'sessions_changed' && data.session_ids?.includes(sessionId)) void requestRead();
    if (event.session_id !== sessionId) return;
    if (event.type === 'session_gone') {
      alive = false;
      gone = true;
      forgetChatDraft(sessionId);
      clearOverlays();
      if (media) media.dispose();
      return;
    }
    if (event.type === 'delta') onDelta(data);
    else if (event.type === 'draft_discarded') { discardDraft(live, data.stream_id); void requestRead(); }
    else if (event.type === 'turn_started') {
      finishedStream = '';
      if (!live || live.streamId !== data.stream_id) live = newLive(data.stream_id);
      syncClockTimer();
      syncField();
      void requestRead();
    } else if (event.type === 'tool_changed') {
      if (!live) { live = newLive(data.stream_id); void requestRead(); }
      noteStep(live, String(data.call_id));
      liveSteps.set(String(data.call_id), { call_id: String(data.call_id), tool_name: data.tool_name, status: data.status });
      renderWorkSlot();
      keeper.stick();
    } else if (event.type === 'turn_finished') {
      finishedStream = String(data.stream_id || '');
      files.turnFinished();
      void requestRead();
    } else if (event.type === 'pending_changed') tray.render();
    else if (event.type === 'steer_changed') { closePiece(live); void requestRead(); } else if (event.type === 'message_changed' && !running()) void requestRead();
  }

  // ---- header, build & lifecycle ----
  function updateHeader() {
    const snap = state.get();
    nav.setHeader(buildChatHeader(doc, {
      session,
      sessionId,
      sessions: snap.sessions,
      bootstrap: snap.bootstrap,
      loaded,
      sessionChanges,
      jt,
      more: fullOn() ? menu.node : null,
      ...files.header(session, sessionChanges),
    }));
  }

  // The finished reply replaces the live one here, in one task, so no frame shows both or neither.
  function renderAll() {
    if (!container) return;
    const restorePlace = keeper.holdReply(nodes);
    renderMessages();
    renderTail();
    restorePlace();
    tray.render();
    syncField();
    updateHeader();
  }

  function build() {
    media = createComposerMedia({
      doc,
      host: container,
      state,
      transport,
      jt,
      sessionId,
      env,
      getPreferences: () => prefs,
      getSession: () => session,
      onPreferences: (next) => { prefs = { ...prefs, ...next }; syncField(); },
      onProblem: (text) => setProblem(text),
      onChange: () => syncField(),
      isSending: () => sending,
      onVoiceSend: () => { void deliver(running() ? 'chat.steer' : 'chat.send'); },
    });
    nodes = buildChatDom(doc);
    queueView = createQueue(doc, {
      jt, transport, sessionId, host: container, wanted: () => alive, reread: requestRead, onProblem: (text) => setProblem(text), problemText,
    });
    menu = createChatMenu(doc, {
      jt, state, transport, nav, sessionId, host: container, env, beforeOpen: clearOverlays, busy: running,
      getSession: () => session, getPreferences: () => prefs, onPreferences: (next) => { prefs = { ...prefs, ...next }; syncField(); },
    });
    actions = createMessageActions(doc, {
      jt, transport, state, nav, sessionId, host: container, wanted: () => alive, running, onTurn: turnStarted, onProblem: (text) => setProblem(text), problemText,
      isMarked: (id) => bookmarked.has(id),
      onMarked: (id, on) => { if (on) bookmarked.add(id); else bookmarked.delete(id); keeper.hold(() => renderMessages({ quiet: true })); },
    });
    pcLine = createPcLine(doc, {
      jt,
      onDisarm: () => { void disarm(); },
      onLook: () => {
        clearOverlays();
        closeOverlay = openPicture(doc, container, { jt, transport, sessionId, canStop: running, onStop: () => { void stopTurn(); } });
      },
    });
    composer = createComposer(doc, {
      jt,
      pcLine: pcLine.node,
      queueLine: queueView.node,
      mediaNode: media.node,
      onPlus: () => media.openSheet(),
      onModel: () => media.openModels(),
      onMode: () => media.openModes(),
      onInput: () => { keeper.hold(() => composer.autosize()); syncField(); },
      onSend: () => { void deliver(running() ? 'chat.steer' : 'chat.send'); },
      onQueue: () => { void deliver('chat.queue_add'); },
      onStop: () => { void stopTurn(); },
      onResume: () => { void control('chat.resume'); },
      onVoice: () => { void media.startVoice(); },
      onSteer: (label) => { void deliver('chat.steer', label); },
    });
    keeper = createScrollKeeper(doc, {
      jt, body: nodes.body, watched: [nodes.earlier, nodes.list, nodes.proposals, nodes.pending, nodes.tail],
    });
    container.appendChild(el(doc, 'div', { className: 'rp-stage' }, [nodes.body, keeper.pill]));
    container.appendChild(composer.node);
    lines = createWorkLines(doc, {
      jt, toolWords, renderDiff, host: container, finished: () => finishedTurn(messages), onPause: () => { void control('chat.pause'); },
    });
    list = createMessageList(doc, {
      nodes,
      jt,
      sessionId,
      assetUrl,
      lines,
      menu: actions,
      picked: nextStepPicked,
      onPickNextStep: (callId, action) => { void pickNextStep(callId, action); },
      onOpenImage: ({ src, name }) => { clearOverlays(); closeOverlay = openLightbox(doc, container, { src, name, jt }); },
      onLoadEarlier: () => { void loadEarlier(); },
    });
    slot = createWorkSlot(doc, nodes.work, {
      jt, lines, onRetry: () => { failed = false; renderWorkSlot(); void requestRead(); },
    });
    hello = createHello(doc, nodes.body, jt);
    tray = createApprovalTray(doc, nodes.cards, {
      jt, state, transport, nav, sessionId, wanted: () => alive,
    });
    outbox = createOutbox(doc, nodes.pending, {
      jt, sessionId, composer, media, keeper, problemText, onProblem: setProblem, onChange: syncField, reread: requestRead, onBusy: () => { forcedRunning = true; },
    });
  }

  function mount(host, params = {}) {
    container = host;
    doc = host.ownerDocument;
    sessionId = String(params.session_id || '');
    alive = true;
    gone = false;
    nextStepPicked.clear();
    liveRenderer.reset();
    clear(host);
    build();
    finder = createMessageFinder({ doc, state, sessionId, jt, at: params.at });
    files = createFilesEntry({
      state, transport, nav, sessionId, wanted: () => alive, busy: running, onAnswer: updateHeader, beforeOpen: () => finder.keep(nodes),
    });
    const draft = readChatDraft(sessionId);
    if (draft) composer.setValue(draft);
    stopTaking = takeReturns(sessionId, outbox.takeBack);
    lastConnection = state.get().connection;
    hadFull = fullOn();
    unsubscribe = state.subscribe((next) => {
      if (!alive || !container) return;
      tray.follow(next.inbox);
      if (fullOn() !== hadFull) {
        // Which rows may be acted on is the PC's answer, so it is asked again.
        hadFull = fullOn();
        if (!hadFull) { menu.close(); actions.close(); }
        renderAll();
        void requestRead();
      }
      if (next.connection !== lastConnection) {
        const back = lastConnection !== 'open' && next.connection === 'open';
        lastConnection = next.connection;
        syncField();
        if (back) void requestRead();
      }
    });
    renderAll();
    void requestRead();
  }

  function unmount() {
    alive = false;
    if (finder) finder.dispose();
    pacer.cancel();
    if (clockTimer !== null) { clearInterval(clockTimer); clockTimer = null; }
    clearOverlays();
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (stopTaking) stopTaking();
    if (composer && !gone) keepChatDraft(sessionId, steering && composer.value().trim() === steering ? '' : composer.value());
    if (outbox) outbox.dispose();
    if (keeper) keeper.dispose();
    if (media) media.dispose();
    media = null;
    composer = null;
    if (container) clear(container);
    container = null;
    nodes = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createChatRoomView };
