'use strict';

// The chat room on the phone (row 229, phone C6/C7 + v1.1 polish): coordinates snapshot sync, SSE streaming,
// composer (Quick Steer + Stop-to-Steer + offline drafting), header (Model/Mode + Changes), and inline cards.
// Presentational card/sheet renderers live in chat-cards.js; keyed messages and settled-block streaming live in chat-messages.js.
const { clear, button } = require('../remote-dom');
const { renderDiff } = require('./diff-view');
const { describeItem, answerRequest, sendAnswer, noticeText, refusalText, toolWords } = require('./inbox-view');
const { createComposerMedia, modeLabel, modelLabel } = require('./composer-media');
const {
  renderWorkLine, renderApprovalTray, openChangesSheet, chatProblemText, buildChatHeader,
} = require('./chat-cards');
const {
  renderMessageList, createLiveStreamRenderer, collectTurnSteps, buildChatDom, renderWorkSlotNode, syncComposerField, applyStreamDelta,
} = require('./chat-messages');

const PAGE = 30;
const MAX_FIELD_PX = 144;
const NEAR_BOTTOM_PX = 80;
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
  let tailTimer = null;
  let tailRaf = null;
  let tailDrawnAt = -Infinity;
  let clockTimer = null;
  const deltaRenderMs = Number.isSafeInteger(env.deltaRenderMs) && env.deltaRenderMs >= 0 ? env.deltaRenderMs : DELTA_RENDER_MS;
  const liveRenderer = createLiveStreamRenderer(jt);
  let sessionId = '';
  let unsubscribe = null;
  let media = null;
  let closeOverlay = null;
  let nodes = {};
  // Snapshot truth
  let loaded = false;
  let failed = false;
  let messages = [];
  let proposals = [];
  let sessionChanges = [];
  let hasMore = false;
  let session = null;
  let prefs = { model: '', run_mode: 'ask' };
  let active = null;
  let work = { id: '', revision: -1, paused: false };
  // Live streaming & UI state
  let live = null;
  let liveSteps = new Map();
  let finishedStream = '';
  let forcedRunning = false;
  let pinnedToBottom = true;
  const expanded = new Set();
  const answering = new Set();
  const nextStepPicked = new Map();
  const msgNodeCache = new Map();
  let cardNote = '';
  let sending = false;
  let reading = false;
  let readAgain = false;
  let paging = false;
  let shownInbox = null;
  let lastConnection = 'open';

  const connected = () => state.get().connection === 'open';
  const running = () => active !== null || live !== null || forcedRunning;
  const hasDraft = () => Boolean((nodes.control && nodes.control.value.trim()) || (media && media.attachmentIds().length > 0));
  const assetUrl = (sid, aid) => (typeof transport.sessionAssetUrl === 'function'
    ? transport.sessionAssetUrl(sid, aid)
    : `/api/remote/v1/sessions/${encodeURIComponent(sid)}/assets/${encodeURIComponent(aid)}`);
  const newLive = (streamId) => ({ streamId: streamId || '', text: '', thinking: '', seq: null, startedAt: Date.now() });

  function clearOverlays() {
    if (closeOverlay) { closeOverlay(); closeOverlay = null; }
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

  function cancelTailSchedule() {
    if (tailTimer !== null) { clearTimeout(tailTimer); tailTimer = null; }
    const win = doc && doc.defaultView;
    if (tailRaf !== null && win && typeof win.cancelAnimationFrame === 'function') {
      win.cancelAnimationFrame(tailRaf);
    }
    tailRaf = null;
  }

  // ---- reading ----

  function applySnapshot(snap) {
    const recent = Array.isArray(snap.messages) ? snap.messages : [];
    const first = recent.length ? recent[0].message_id : '';
    const at = loaded && first ? messages.findIndex((row) => row.message_id === first) : -1;
    messages = at >= 0 ? messages.slice(0, at).concat(recent) : recent;
    hasMore = at >= 0 ? hasMore : snap.has_more === true;
    session = snap.session || session;
    proposals = Array.isArray(snap.proposals) ? snap.proposals : [];
    sessionChanges = Array.isArray(snap.session_changes) ? snap.session_changes : [];
    const stored = snap.preferences || {};
    prefs = { model: stored.model ?? (session && session.model) ?? '', run_mode: stored.run_mode ?? (session && session.run_mode) ?? 'ask' };
    active = snap.active_turn && snap.active_turn.stream_id !== finishedStream ? snap.active_turn : null;
    work = readWork(snap);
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
      liveRenderer.reset();
    }
    loaded = true;
    failed = false;
    syncClockTimer();
  }

  async function readOnce() {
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
  }

  async function requestRead() {
    if (!alive) return;
    if (reading) { readAgain = true; return; }
    reading = true;
    try {
      do { readAgain = false; await readOnce(); } while (readAgain && alive);
    } finally { reading = false; }
  }

  async function loadEarlier() {
    if (paging || !messages.length) return;
    paging = true;
    try {
      const snap = await transport.command('sessions.snapshot', { session_id: sessionId, limit: PAGE, before_message_id: messages[0].message_id });
      if (!alive) return;
      messages = (Array.isArray(snap.messages) ? snap.messages : []).concat(messages);
      hasMore = snap.has_more === true;
      renderMessages(true);
    } catch (error) {
      if (alive) setProblem(refusalText(error && error.reason, jt));
    } finally { paging = false; }
  }

  // ---- scroll management ----

  function isNearBottom() {
    if (!nodes.body) return true;
    return nodes.body.scrollHeight - nodes.body.scrollTop - nodes.body.clientHeight < NEAR_BOTTOM_PX;
  }

  function updateJumpPill() {
    if (!nodes.jump || !nodes.body) return;
    const scrollable = nodes.body.scrollHeight - nodes.body.clientHeight > NEAR_BOTTOM_PX;
    nodes.jump.hidden = !scrollable || isNearBottom();
  }

  function stickScroll() {
    if (pinnedToBottom && nodes.body) nodes.body.scrollTop = nodes.body.scrollHeight;
    updateJumpPill();
  }

  // ---- work line, messages & live tail ----

  function workLine(steps, { key, current, thinking = '' }) {
    const elapsedSec = live && live.startedAt ? Math.max(0, Math.floor((Date.now() - live.startedAt) / 1000)) : 0;
    return renderWorkLine(doc, {
      steps,
      current,
      thinking,
      open: expanded.has(key),
      elapsedSec,
      hasLiveText: Boolean(live && live.text),
      hasLiveThinking: Boolean(live && live.thinking),
      pauseDisabled: !work.id || work.revision < 0,
      pauseAriaDesc: work.id ? '' : jt('remote.pwa.chat.pauseOff', 'Pausing is not available for this turn.'),
      jt,
      toolWords,
      renderDiff,
      onToggle: () => {
        if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
        if (key === 'live') renderWorkSlot();
        else renderMessages();
      },
      onPause: () => { void control('chat.pause'); },
    });
  }

  async function pickNextStep(callId, action) {
    if (sending || !connected() || running()) return;
    nextStepPicked.set(callId, action.label);
    renderMessages();
    try {
      const reply = await transport.command('chat.send', { session_id: sessionId, text: action.message });
      if (!alive) return;
      finishedStream = '';
      live = newLive(reply && reply.stream_id);
      active = { stream_id: live.streamId };
      syncClockTimer();
      renderAll();
      void requestRead();
    } catch (error) {
      if (!alive) return;
      nextStepPicked.delete(callId);
      setProblem(chatProblemText(error, refusalText, jt));
      renderMessages();
    }
  }

  function renderMessages(keepScroll = false) {
    if (!container) return;
    const body = nodes.body;
    const before = body.scrollHeight;
    renderMessageList(doc, {
      listNode: nodes.list,
      earlierNode: nodes.earlier,
      proposalsNode: nodes.proposals,
      container,
      messages,
      proposals,
      hasMore,
      loaded,
      running: running(),
      paused: work.paused,
      sending,
      connected: connected(),
      sessionId,
      assetUrl,
      jt,
      expanded,
      nextStepPicked,
      msgNodeCache,
      workLine,
      onLoadEarlier: () => { void loadEarlier(); },
      onPickNextStep: (callId, action) => { void pickNextStep(callId, action); },
      onOpenLightbox: (close) => { clearOverlays(); closeOverlay = close; },
    });
    if (keepScroll) body.scrollTop += body.scrollHeight - before;
    else stickScroll();
  }

  function renderWorkSlot() {
    if (!container) return;
    renderWorkSlotNode(doc, nodes.work, {
      loaded,
      failed,
      running: running(),
      paused: work.paused,
      steps: collectTurnSteps(messages, liveSteps),
      thinking: live && live.thinking ? live.thinking : '',
      jt,
      workLine,
      onRetry: () => { failed = false; renderWorkSlot(); void requestRead(); },
    });
  }

  function renderTail() {
    cancelTailSchedule();
    tailDrawnAt = Date.now();
    if (!container) return;
    renderWorkSlot();
    liveRenderer.render(doc, nodes.liveWrap, {
      loaded,
      active: running() || work.paused,
      text: live && live.text ? live.text : '',
    });
    renderCards();
    stickScroll();
  }

  function scheduleTailRender() {
    const wait = tailDrawnAt + deltaRenderMs - Date.now();
    const fire = () => { tailTimer = null; tailRaf = null; if (alive) renderTail(); };
    const win = doc && doc.defaultView;
    const raf = win && typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : null;
    if (wait <= 0) {
      if (deltaRenderMs === 0 || !raf) { renderTail(); return; }
      if (tailRaf === null) tailRaf = raf(fire);
    } else if (tailTimer === null && tailRaf === null) {
      tailTimer = setTimeout(() => {
        tailTimer = null;
        if (raf) tailRaf = raf(fire);
        else fire();
      }, wait);
    }
  }

  // ---- approval cards ----

  async function answer(item, info, decision) {
    if (answering.has(info.key)) return;
    answering.add(info.key);
    cardNote = '';
    renderCards();
    const outcome = await sendAnswer({ state, transport }, item, answerRequest(item, decision));
    answering.delete(info.key);
    if (!alive) return;
    if (outcome.stale) cardNote = noticeText('answered', jt);
    else if (!outcome.ok) cardNote = refusalText(outcome.reason, jt);
    else nav.refresh(['inbox', 'sessions']);
    renderCards();
  }

  function renderCards() {
    if (!container) return;
    const items = state.get().inbox.filter((item) => item.session_id === sessionId);
    shownInbox = state.get().inbox;
    renderApprovalTray(doc, nodes.cards, {
      items,
      answering,
      cardNote,
      jt,
      describeItem,
      onOpenItem: (info) => nav.go(info.route, { key: info.key }),
      onAnswer: (item, info, decision) => { void answer(item, info, decision); },
    });
  }

  // ---- composer, Quick Steer & Stop-to-Steer ----

  function setProblem(text, offer = false) {
    nodes.problem.textContent = text;
    if (nodes.offer) { nodes.offer.remove(); nodes.offer = null; }
    if (offer && text) {
      nodes.offer = button(doc, { id: 'steer-offer', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.steerInstead', 'Send it as a change of course') });
      nodes.offer.addEventListener('click', () => { void deliver('chat.steer'); });
      nodes.problem.after(nodes.offer);
    }
  }

  function autosize() {
    const control = nodes.control;
    control.style.height = '';
    if (control.value && control.scrollHeight > 0) {
      control.style.height = `${Math.min(control.scrollHeight, MAX_FIELD_PX)}px`;
    }
    syncField();
  }

  function syncField() {
    if (!container) return;
    syncComposerField(doc, nodes, {
      connected: connected(),
      running: running(),
      paused: work.paused,
      sending,
      recording: Boolean(media && media.isRecording()),
      typed: hasDraft(),
      mediaBusy: media.isBusy(),
      voiceAvailable: media.voiceAvailable(),
      workId: work.id, workRevision: work.revision, desktopOnlyTools: session && session.desktop_only_tools,
      jt,
      onResume: () => { void control('chat.resume'); },
      onStop: () => { void stopTurn(); },
      onVoice: () => { void media.startVoice(); },
      onSteer: (label) => { void deliver('chat.steer', label); },
    });
  }

  async function deliver(operation, overrideText = null) {
    const text = overrideText !== null ? String(overrideText).trim() : nodes.control.value.trim();
    const ids = overrideText !== null ? [] : media.attachmentIds();
    if (sending || !connected() || (!text && ids.length === 0)) return;
    sending = true;
    setProblem('');
    syncField();
    try {
      const reply = await transport.command(operation, { session_id: sessionId, text, ...(ids.length ? { attachment_ids: ids } : {}) });
      if (!alive) return;
      if (overrideText === null) {
        nodes.control.value = '';
        nodes.control.style.height = '';
        media.clearAttachments();
      }
      if (operation === 'chat.send') {
        finishedStream = '';
        pinnedToBottom = true;
        live = newLive(reply && reply.stream_id);
        active = { stream_id: live.streamId };
        syncClockTimer();
        renderAll();
        void requestRead();
      }
    } catch (error) {
      if (!alive) return;
      const busy = error && error.reason === 'session_busy';
      if (busy) { forcedRunning = true; void requestRead(); }
      if (ids.length && !['network', 'session_busy'].includes(error && error.reason)) media.clearAttachments();
      setProblem(chatProblemText(error, refusalText, jt), busy && operation === 'chat.send');
      if (error && error.reason === 'stale_approval') void requestRead();
    } finally {
      sending = false;
      syncField();
    }
  }

  async function stopTurn() {
    setProblem('');
    const streamId = (active && active.stream_id) || (live && live.streamId) || '';
    try {
      await transport.command('chat.stop', { session_id: sessionId, ...(streamId ? { stream_id: streamId } : {}) });
    } catch (error) {
      if (alive) { setProblem(chatProblemText(error, refusalText, jt)); void requestRead(); }
    }
  }

  async function control(operation) {
    setProblem('');
    try {
      await transport.command(operation, { session_id: sessionId, work_id: work.id, expected_revision: work.revision });
    } catch (error) {
      if (alive) setProblem(chatProblemText(error, refusalText, jt));
    }
    void requestRead();
  }

  // ---- events ----

  function onDelta(data) {
    const applied = applyStreamDelta(live, data);
    if (!applied) return;
    live = applied.live;
    if (applied.gap) void requestRead();
    syncClockTimer();
    scheduleTailRender();
  }

  function onEvent(event) {
    if (!alive) return;
    if (event.type === 'resync_required') { void requestRead(); return; }
    if (event.session_id !== sessionId) return;
    const data = event.data || {};
    if (event.type === 'session_gone') { alive = false; clearOverlays(); if (media) media.dispose(); return; }
    if (event.type === 'delta') onDelta(data);
    else if (event.type === 'turn_started') {
      finishedStream = '';
      if (!live || live.streamId !== data.stream_id) live = newLive(data.stream_id);
      syncClockTimer();
      syncField();
      void requestRead();
    } else if (event.type === 'tool_changed') {
      if (!live) { live = newLive(data.stream_id); void requestRead(); }
      liveSteps.set(String(data.call_id), { call_id: String(data.call_id), tool_name: data.tool_name, status: data.status });
      renderWorkSlot();
      stickScroll();
    } else if (event.type === 'turn_finished') {
      finishedStream = String(data.stream_id || '');
      void requestRead();
    } else if (event.type === 'pending_changed') renderCards();
    else if (event.type === 'steer_changed' || (event.type === 'message_changed' && !running())) void requestRead();
  }

  // ---- header, build & lifecycle ----

  function updateHeader() {
    const snap = state.get();
    nav.setHeader(buildChatHeader(doc, {
      session,
      sessionId,
      sessions: snap.sessions,
      bootstrap: snap.bootstrap,
      prefs,
      loaded,
      sessionChanges,
      jt,
      modelLabel,
      modeLabel,
      onOpenModelMode: () => media.openModelModeSheet(),
      onOpenChanges: () => {
        clearOverlays();
        closeOverlay = openChangesSheet(doc, container, sessionChanges, { jt, renderDiff });
      },
    }));
  }

  function renderAll() {
    if (!container) return;
    renderMessages();
    renderTail();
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
      onPreferences: (next) => { prefs = { ...prefs, ...next }; updateHeader(); },
      onProblem: (text) => setProblem(text),
      onChange: () => syncField(),
      onVoiceSend: () => { void deliver(running() ? 'chat.steer' : 'chat.send'); },
    });
    const sendNow = () => { void deliver(running() ? 'chat.steer' : 'chat.send'); };
    nodes = buildChatDom(doc, container, {
      jt,
      mediaNode: media.node,
      onScroll: () => { pinnedToBottom = isNearBottom(); updateJumpPill(); },
      onJump: () => { pinnedToBottom = true; nodes.body.scrollTop = nodes.body.scrollHeight; updateJumpPill(); },
      onPlus: () => media.openSheet(),
      onInput: autosize,
      onSubmit: sendNow,
      onSend: sendNow,
    });
  }

  function mount(host, params = {}) {
    container = host;
    doc = host.ownerDocument;
    sessionId = String(params.session_id || '');
    alive = true;
    pinnedToBottom = true;
    msgNodeCache.clear();
    nextStepPicked.clear();
    liveRenderer.reset();
    clear(host);
    build();
    shownInbox = state.get().inbox;
    lastConnection = state.get().connection;
    unsubscribe = state.subscribe((next) => {
      if (!alive || !container) return;
      if (next.inbox !== shownInbox) renderCards();
      if (next.connection !== lastConnection) {
        const back = lastConnection !== 'open' && next.connection === 'open';
        lastConnection = next.connection;
        syncField();
        if (back) void requestRead();
      }
    });
    renderAll();
    const vv = doc && doc.defaultView && doc.defaultView.visualViewport;
    if (vv && typeof vv.addEventListener === 'function') {
      const onVv = () => { if (alive) stickScroll(); };
      vv.addEventListener('resize', onVv);
      nodes.unbindVv = () => vv.removeEventListener('resize', onVv);
    }
    void requestRead();
  }

  function unmount() {
    alive = false;
    if (nodes.unbindVv) nodes.unbindVv();
    cancelTailSchedule();
    if (clockTimer !== null) { clearInterval(clockTimer); clockTimer = null; }
    clearOverlays();
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (media) media.dispose();
    media = null;
    msgNodeCache.clear();
    if (container) clear(container);
    container = null;
    nodes = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createChatRoomView, readWork };
