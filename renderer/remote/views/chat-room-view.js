'use strict';

// The chat room on the phone (row 229, phone C6 and C7): the messages (the person's in a soft bubble, Jenny's as
// Markdown), the quiet work line (owner pick D3 A), cards for what Jenny waits on, and the one rounded message field
// with send, steer, stop, pause and resume. Chat text lives in this closure and the DOM only.
//
// Streaming: a delta carries a chat, a stream, a channel and text, and no position, so the page cannot prove it saw
// every one. It therefore re-reads the snapshot on every completion, on a resync, on a reconnect, on a stream it did
// not see start, and (for a later lossy lane that adds a `seq`) on any gap or out-of-order delta. The snapshot is
// the truth; the live text is only what is shown until it arrives.
const {
  el, clear, button, field, rowButton,
} = require('../remote-dom');
const { renderMarkdown } = require('../remote-markdown');
const { renderDiff } = require('./diff-view');
const {
  describeItem, answerRequest, sendAnswer, noticeText, refusalText, toolWords,
} = require('./inbox-view');
const {
  createComposerMedia, modeLabel, modelLabel,
} = require('./composer-media');

const PAGE = 30;
const MAX_FIELD_PX = 144;
const NEAR_BOTTOM_PX = 80;
const BAD_STATUS = new Set(['denied', 'cancelled', 'timeout', 'error']);
// Deltas arrive about every 50 ms and the tail renders Markdown over the whole reply: redraw it at most this often.
const DELTA_RENDER_MS = 250;

function stepsText(count, jt) {
  return count === 1 ? jt('remote.pwa.chat.oneStep', '1 step') : jt('remote.pwa.chat.steps', '{count} steps', { count });
}

// The pause handle of a running turn. The phone never guesses one: without an id and a revision Pause and Resume stay off.
// The snapshot's `work` is { work_id, revision, state, resumable } or null; a paused turn has no active_turn, so read it here.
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
  let tailTimer = null; let tailDrawnAt = -Infinity;
  const deltaRenderMs = Number.isSafeInteger(env.deltaRenderMs) && env.deltaRenderMs >= 0 ? env.deltaRenderMs : DELTA_RENDER_MS;
  let sessionId = '';
  let unsubscribe = null;
  let media = null;
  let nodes = {};
  // what the last snapshot said
  let loaded = false;
  let failed = false;
  let messages = [];
  let hasMore = false;
  let session = null;
  let prefs = { model: '', run_mode: 'ask' };
  let active = null;
  let work = { id: '', revision: -1, paused: false };
  // what the page has seen since
  let live = null;
  let liveSteps = new Map();
  let finishedStream = '';
  let forcedRunning = false;
  const expanded = new Set();
  const answering = new Set();
  let cardNote = '';
  let sending = false;
  let reading = false;
  let readAgain = false;
  let paging = false;
  let shownInbox = null;
  let lastConnection = 'open';

  const connected = () => state.get().connection === 'open';
  const running = () => active !== null || live !== null || forcedRunning;

  // ---- reading ----

  function newLive(streamId) {
    return { streamId: streamId || '', text: '', seq: null };
  }

  function applySnapshot(snap) {
    const recent = Array.isArray(snap.messages) ? snap.messages : [];
    const first = recent.length ? recent[0].message_id : '';
    const at = loaded && first ? messages.findIndex((row) => row.message_id === first) : -1;
    // Pages loaded earlier stay when the new window joins them; otherwise the new window replaces them.
    messages = at >= 0 ? messages.slice(0, at).concat(recent) : recent;
    hasMore = at >= 0 ? hasMore : snap.has_more === true;
    session = snap.session || session;
    const stored = snap.preferences || {};
    prefs = { model: stored.model ?? (session && session.model) ?? '', run_mode: stored.run_mode ?? (session && session.run_mode) ?? 'ask' };
    active = snap.active_turn && snap.active_turn.stream_id !== finishedStream ? snap.active_turn : null;
    work = readWork(snap);
    forcedRunning = false;
    liveSteps = new Map();
    if (active) {
      if (!live || (active.stream_id && live.streamId !== active.stream_id)) live = newLive(active.stream_id);
    } else {
      live = null;
    }
    loaded = true;
    failed = false;
  }

  async function readOnce() {
    try {
      const snap = await transport.command('sessions.snapshot', { session_id: sessionId, limit: PAGE });
      if (!alive) return;
      applySnapshot(snap);
    } catch {
      if (!alive) return;
      failed = !loaded;
    }
    renderAll();
  }

  // Reads never overlap: a request that arrives during a read asks for one more after it.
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

  // ---- messages ----

  function stepList() {
    const base = new Map();
    let from = 0;
    messages.forEach((row, index) => { if (row.role === 'user') from = index + 1; });
    for (const row of messages.slice(from)) for (const call of row.tool_calls || []) base.set(call.call_id, call);
    for (const [id, over] of liveSteps) base.set(id, { ...(base.get(id) || {}), ...over });
    return [...base.values()];
  }

  function stepLabel(step) {
    const parts = [step.summary || toolWords(step.tool_name)];
    if (BAD_STATUS.has(step.status)) parts.push(step.status);
    return parts.join(' · ');
  }

  // One quiet line; tapping it shows the steps under it.
  function workLine(steps, { key, current }) {
    const open = expanded.has(key);
    const label = current
      ? [current === 'paused' ? jt('remote.pwa.chat.paused', 'Paused') : jt('remote.pwa.chat.working', 'Working'), ...(steps.length ? [stepsText(steps.length, jt)] : [])]
      : [stepsText(steps.length, jt)];
    const latest = steps.filter((step) => step.status === 'running' || step.status === 'pending_approval').at(-1) || steps.at(-1);
    if (current === 'working' && latest) label.push(stepLabel(latest));
    const toggle = button(doc, {
      id: 'work-toggle',
      plain: true,
      className: 'rp-work',
      ariaExpanded: open,
      children: [current ? el(doc, 'span', { className: 'rp-dot', data: { tone: current === 'paused' ? 'waiting' : 'running' } }) : null, el(doc, 'span', { text: label.join(' · ') })],
    });
    toggle.addEventListener('click', () => {
      if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
      renderMessages();
      renderTail();
    });
    const parts = [toggle];
    if (current === 'working') {
      const pause = button(doc, {
        id: 'pause', plain: true, className: 'rp-work__act', label: jt('remote.pwa.chat.pause', 'Pause'), disabled: !work.id || work.revision < 0,
        ariaDescription: work.id ? '' : jt('remote.pwa.chat.pauseOff', 'Pausing is not available for this turn.'),
      });
      pause.addEventListener('click', () => { void control('chat.pause'); });
      parts.push(pause);
    }
    const wrap = el(doc, 'div', { data: { role: 'work' } }, [el(doc, 'div', { className: 'rp-workrow' }, parts)]);
    if (open) {
      wrap.appendChild(el(doc, 'div', { data: { role: 'steps' } }, steps.map((step) => el(doc, 'div', { data: { role: 'step' } }, [
        el(doc, 'p', { className: 'rp-step', text: stepLabel(step) }),
        step.diff ? renderDiff(doc, step.diff, jt) : null,
      ]))));
    }
    return wrap;
  }

  function messageNode(row) {
    const parts = [];
    if (row.role === 'user') {
      parts.push(el(doc, 'p', { className: 'rp-msg rp-msg--you', data: { role: 'msg', from: 'you' }, text: row.text }));
    } else if (row.role === 'assistant') {
      const body = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'msg', from: 'jenny' } });
      body.appendChild(renderMarkdown(doc, row.text));
      parts.push(body);
    } else {
      parts.push(el(doc, 'p', { className: 'rp-note', data: { role: 'msg', from: 'note' }, text: row.text }));
    }
    if (row.attachments && row.attachments.length) {
      parts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.chat.attached', 'Attached: {names}', { names: row.attachments.map((item) => item.name).join(', ') }) }));
    }
    if (row.truncated) parts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.chat.cut', 'The rest of this message is not shown.') }));
    return parts;
  }

  function renderMessages(keepScroll = false) {
    if (!container) return;
    const body = nodes.body;
    const before = body.scrollHeight;
    const stick = body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    clear(nodes.earlier);
    if (hasMore) {
      const more = button(doc, { id: 'earlier', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.earlier', 'Earlier messages') });
      more.addEventListener('click', () => { void loadEarlier(); });
      nodes.earlier.appendChild(more);
    }
    clear(nodes.list);
    let lastUser = -1;
    messages.forEach((row, index) => { if (row.role === 'user') lastUser = index; });
    let group = [];
    const flush = () => {
      if (group.length) nodes.list.appendChild(workLine(group, { key: group[0].call_id, current: '' }));
      group = [];
    };
    messages.forEach((row, index) => {
      if (row.tool_calls) {
        // While Jenny works, the steps of this turn live in the one work line below the messages.
        if (!((running() || work.paused) && index > lastUser)) group.push(...row.tool_calls);
        return;
      }
      flush();
      for (const node of messageNode(row)) nodes.list.appendChild(node);
    });
    flush();
    if (keepScroll) body.scrollTop += body.scrollHeight - before;
    else if (stick) body.scrollTop = body.scrollHeight;
  }

  function renderTail() {
    if (tailTimer !== null) { clearTimeout(tailTimer); tailTimer = null; }
    tailDrawnAt = Date.now();
    if (!container) return;
    const stick = nodes.body.scrollHeight - nodes.body.scrollTop - nodes.body.clientHeight < NEAR_BOTTOM_PX;
    clear(nodes.tail);
    if (!loaded) {
      nodes.tail.appendChild(el(doc, 'p', { className: 'rp-note', data: { role: 'status' }, text: failed ? jt('remote.pwa.chat.loadFailed', 'Could not load this chat.') : jt('remote.pwa.chat.loading', 'Loading…') }));
      if (failed) {
        const retry = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.retry', 'Try again') });
        retry.addEventListener('click', () => { failed = false; renderTail(); void requestRead(); });
        nodes.tail.appendChild(retry);
      }
    } else if (running() || work.paused) {
      nodes.tail.appendChild(workLine(stepList(), { key: 'live', current: work.paused ? 'paused' : 'working' }));
      if (live && live.text) {
        const reply = el(doc, 'div', { className: 'rp-msg rp-md', data: { role: 'live' } });
        reply.appendChild(renderMarkdown(doc, live.text));
        nodes.tail.appendChild(reply);
      }
    }
    nodes.tail.appendChild(nodes.cards);
    renderCards();
    if (stick) nodes.body.scrollTop = nodes.body.scrollHeight;
  }

  // ---- cards: what Jenny waits on in this chat ----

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
    clear(nodes.cards);
    if (items.length) {
      nodes.cards.appendChild(el(doc, 'div', { className: 'rp-tray' }, [el(doc, 'ul', { className: 'rp-list' }, items.map((item) => {
        const info = describeItem(item, jt);
        const row = rowButton(doc, { title: info.what, fact: info.fact, tone: 'waiting' });
        row.addEventListener('click', () => nav.go(info.route, { key: info.key }));
        const parts = [row];
        if (info.canAnswerInline) {
          const busy = answering.has(info.key);
          const deny = button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny'), size: 'sm', disabled: busy });
          const allow = button(doc, {
            id: 'allow-once', label: jt('remote.pwa.inbox.allowOnce', 'Allow once'), variant: 'primary', size: 'sm', disabled: busy || item.can_allow === false,
            ariaDescription: item.can_allow === false ? jt('remote.pwa.inbox.allowOnPc', 'This one can only be allowed on your PC.') : '',
          });
          deny.addEventListener('click', () => { void answer(item, info, 'deny'); });
          allow.addEventListener('click', () => { void answer(item, info, 'approve_once'); });
          parts.push(el(doc, 'div', { className: 'rp-tray__acts' }, [deny, allow]));
        }
        return el(doc, 'li', { data: { 'item-key': info.key } }, parts);
      }))]));
    }
    if (cardNote) nodes.cards.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', attrs: { role: 'status' }, text: cardNote }));
  }

  // ---- the message field ----

  function setProblem(text, offer = false) {
    nodes.problem.textContent = text;
    if (nodes.offer) { nodes.offer.remove(); nodes.offer = null; }
    if (offer && text) {
      nodes.offer = button(doc, { id: 'steer-offer', variant: 'ghost', size: 'sm', label: jt('remote.pwa.chat.steerInstead', 'Send it as a change of course') });
      nodes.offer.addEventListener('click', () => { void deliver('chat.steer'); });
      nodes.problem.after(nodes.offer);
    }
  }

  function problemFor(error) {
    const reason = (error && error.reason) || '';
    const detail = (error && error.detail) || '';
    if (reason === 'session_busy') return jt('remote.pwa.chat.busy', 'Jenny is already working on this chat.');
    if (reason === 'payload_too_large') return jt('remote.pwa.chat.tooLong', 'That message is too long.');
    if (reason === 'stale_approval' && detail === 'no_live_turn') return jt('remote.pwa.chat.finished', 'Jenny had already finished.');
    if (reason === 'stale_approval') return jt('remote.pwa.chat.changed', 'That changed on your PC. Try again.');
    if (reason === 'invalid_request' && detail === 'steer_unavailable') return jt('remote.pwa.chat.noSteer', 'Jenny cannot take a change of course on this turn.');
    if (reason === 'invalid_request' && detail === 'empty_prompt') return jt('remote.pwa.chat.empty', 'Type a message first.');
    return refusalText(reason, jt);
  }

  function autosize() {
    const control = nodes.control;
    control.style.height = 'auto';
    control.style.height = `${Math.min(control.scrollHeight || 0, MAX_FIELD_PX)}px`;
  }

  function round(id, label, glyph, extra = '') {
    return button(doc, {
      id, plain: true, className: `rp-round${extra}`, ariaLabel: label, children: [glyph],
    });
  }

  // The control beside Send: the microphone, Stop while Jenny works, Resume while she is paused.
  function sideControl() {
    if (work.paused) {
      const resume = round('resume', jt('remote.pwa.chat.resume', 'Resume'), '▶');
      resume.disabled = !work.id || work.revision < 0;
      resume.addEventListener('click', () => { void control('chat.resume'); });
      return ['resume', resume];
    }
    if (running()) {
      const stop = round('stop', jt('remote.pwa.chat.stop', 'Stop'), '■');
      stop.addEventListener('click', () => { void stopTurn(); });
      return ['stop', stop];
    }
    const mic = round('mic', jt('remote.pwa.chat.voiceNote', 'Voice note'), jt('remote.pwa.chat.micGlyph', 'Mic'));
    if (!media.voiceAvailable()) {
      mic.disabled = true;
      mic.setAttribute('aria-description', jt('remote.pwa.chat.voiceDisabled', 'Needs Tailscale. Use your keyboard’s dictation.'));
    }
    mic.addEventListener('click', () => { void media.startVoice(); });
    return ['mic', mic];
  }

  function syncField() {
    if (!container) return;
    const on = connected();
    const [kind, side] = sideControl();
    if (!on) side.disabled = true;
    if (nodes.sideKind !== kind || nodes.sideDisabled !== side.disabled) {
      if (nodes.side) nodes.side.replaceWith(side); else nodes.send.before(side);
      nodes.side = side;
      nodes.sideKind = kind;
      nodes.sideDisabled = side.disabled;
    }
    nodes.control.disabled = !on;
    nodes.control.placeholder = !on ? jt('remote.pwa.chat.offline', 'Not connected.')
      : (running() ? jt('remote.pwa.chat.steerHint', 'Tell Jenny to change course…') : jt('remote.pwa.chat.hint', 'Message Jenny'));
    nodes.plus.disabled = !on;
    nodes.send.disabled = !on || sending || media.isBusy();
    nodes.send.setAttribute('aria-label', running() ? jt('remote.pwa.chat.steer', 'Steer') : jt('remote.pwa.chat.send', 'Send'));
  }

  // Sends the typed text as a new message, or as a steer while a turn runs. The text stays until the PC accepts it.
  async function deliver(operation) {
    const text = nodes.control.value.trim();
    const ids = media.attachmentIds();
    if (sending || !connected() || (!text && ids.length === 0)) return;
    sending = true;
    setProblem('');
    syncField();
    try {
      const reply = await transport.command(operation, { session_id: sessionId, text, ...(ids.length ? { attachment_ids: ids } : {}) });
      if (!alive) return;
      nodes.control.value = '';
      autosize();
      media.clearAttachments();
      if (operation === 'chat.send') {
        finishedStream = '';
        live = newLive(reply && reply.stream_id);
        active = { stream_id: live.streamId };
        renderAll();
        void requestRead();
      }
    } catch (error) {
      if (!alive) return;
      const busy = error && error.reason === 'session_busy';
      if (busy) { forcedRunning = true; void requestRead(); }
      // The PC may have taken the attachments for a turn that did not start: send them again fresh. A busy refusal comes first, a network failure may be either.
      if (ids.length && !['network', 'session_busy'].includes(error && error.reason)) media.clearAttachments();
      setProblem(problemFor(error), busy && operation === 'chat.send');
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
      if (alive) { setProblem(problemFor(error)); void requestRead(); }
    }
  }

  async function control(operation) {
    setProblem('');
    try {
      await transport.command(operation, { session_id: sessionId, work_id: work.id, expected_revision: work.revision });
    } catch (error) {
      if (alive) setProblem(problemFor(error));
    }
    void requestRead();
  }

  // ---- events ----
  function onDelta(data) {
    if (data.channel !== 'text' || typeof data.text !== 'string') return;
    const stream = String(data.stream_id || '');
    let gap = false;
    if (!live || (stream && live.streamId && stream !== live.streamId)) {
      // A turn this page did not see start: show what arrives and read the whole truth.
      live = newLive(stream);
      gap = true;
    } else if (!live.streamId) {
      live.streamId = stream;
    }
    if (Number.isSafeInteger(data.seq)) {
      if (live.seq !== null && data.seq !== live.seq + 1) gap = true;
      live.seq = data.seq;
    }
    live.text = gap && live.text ? '' : live.text;
    live.text += data.text;
    if (gap) void requestRead();
    // A delta after a quiet spell draws at once; the rest wait for one trailing redraw (R5.2 review).
    const wait = tailDrawnAt + deltaRenderMs - Date.now();
    if (wait <= 0) renderTail();
    else if (tailTimer === null) tailTimer = setTimeout(() => { tailTimer = null; if (alive) renderTail(); }, wait);
    syncField();
  }

  function onEvent(event) {
    if (!alive) return;
    if (event.type === 'resync_required') { void requestRead(); return; }
    if (event.session_id !== sessionId) return;
    const data = event.data || {};
    if (event.type === 'session_gone') { alive = false; if (media) media.dispose(); return; }
    if (event.type === 'delta') onDelta(data);
    else if (event.type === 'turn_started') {
      finishedStream = '';
      if (!live || live.streamId !== data.stream_id) live = newLive(data.stream_id);
      void requestRead();
    } else if (event.type === 'tool_changed') {
      if (!live) { live = newLive(data.stream_id); void requestRead(); }
      liveSteps.set(String(data.call_id), { call_id: String(data.call_id), tool_name: data.tool_name, status: data.status });
      renderTail();
    } else if (event.type === 'turn_finished') {
      finishedStream = String(data.stream_id || '');
      void requestRead();
    } else if (event.type === 'pending_changed') renderCards();
    else if (event.type === 'steer_changed' || (event.type === 'message_changed' && !running())) void requestRead();
  }

  // ---- the page ----
  function modeSub() {
    const models = (state.get().bootstrap && state.get().bootstrap.models) || [];
    return `${modelLabel(prefs.model, models, jt)} · ${modeLabel(prefs.run_mode, jt)}`;
  }

  function updateHeader() {
    const row = state.get().sessions.find((item) => item.session_id === sessionId);
    const title = session && session.is_primary_jenny ? jt('remote.pwa.chat.jenny', 'Jenny') : ((session && session.title) || (row && row.title) || jt('remote.pwa.chat.chat', 'Chat'));
    nav.setHeader({ title, sub: loaded ? modeSub() : '' });
  }

  function renderAll() {
    if (!container) return;
    renderMessages();
    renderTail();
    syncField();
    updateHeader();
  }

  function build() {
    nodes.earlier = el(doc, 'div', { className: 'rp-earlier' });
    nodes.list = el(doc, 'div', { data: { role: 'messages' } });
    nodes.tail = el(doc, 'div', { data: { role: 'tail' } });
    nodes.cards = el(doc, 'div', { data: { role: 'cards' } });
    nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [nodes.earlier, nodes.list, nodes.tail]);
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
    });
    nodes.plus = round('plus', jt('remote.pwa.chat.plus', 'Attach, model and mode'), '+');
    nodes.plus.addEventListener('click', () => media.openSheet());
    const input = field(doc, { id: 'rp-message', ariaLabel: jt('remote.pwa.chat.message', 'Message'), multiline: true, rows: 1 });
    nodes.control = input.control;
    nodes.control.addEventListener('input', autosize);
    nodes.send = round('send', jt('remote.pwa.chat.send', 'Send'), '↑', ' rp-round--go');
    nodes.send.addEventListener('click', () => { void deliver(running() ? 'chat.steer' : 'chat.send'); });
    nodes.problem = el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'field-error' }, attrs: { role: 'status' } });
    nodes.offer = null;
    nodes.side = null;
    nodes.sideKind = '';
    const fieldRow = el(doc, 'div', { className: 'rp-field', data: { role: 'field' } }, [nodes.plus, input.root, nodes.send]);
    container.appendChild(nodes.body);
    container.appendChild(el(doc, 'div', { className: 'rp-composer' }, [media.node, nodes.problem, fieldRow]));
  }

  function mount(host, params = {}) {
    container = host;
    doc = host.ownerDocument;
    sessionId = String(params.session_id || '');
    alive = true;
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
    void requestRead();
  }

  function unmount() {
    alive = false;
    if (tailTimer !== null) clearTimeout(tailTimer);
    tailTimer = null;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (media) media.dispose();
    media = null;
    if (container) clear(container);
    container = null;
    nodes = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createChatRoomView, readWork };
