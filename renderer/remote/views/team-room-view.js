'use strict';

// One team conversation on the phone (row 229, R4.2): a channel, a project chat or a direct message. The messages show
// the writer's name and then the text; Jenny's replies are Markdown. The one message field says what it is for in its
// placeholder and nothing else; a reader sees "You can read this project." in its place. A project chat also shows Next
// up, the team approval tray (Deny and Allow once, bound to the ids the row carried) and the links to side threads.
// The host decides every write: its refusal is shown as it came. Team text lives in this closure and the DOM only; the
// scroll place of a conversation is kept in memory (never stored) while its side thread is open, and so is an unsent
// draft (team-room-drafts.js).
const { oneAtATime } = require('../remote-state');
const {
  el, clear, button,
} = require('../remote-dom');
const { reconcileList } = require('../remote-list');
const { enter } = require('../remote-motion');
const {
  teamProblem, roomProblem, readerText, buildComposer, createComposerHost, markBusy, startSubmission, restoreDraft,
} = require('./team-room-composer');
const { createReactions } = require('./team-room-reactions');
const { createRoomFiles } = require('./team-room-files');
const { fullOn } = require('./files-parts');
const { createApprovalTray } = require('./team-room-approvals');
const {
  createMessageList, createLoadState, createFollow,
} = require('./team-room-messages');
const {
  draftKey, keepDraftOnLeave, forgetDraft, forgetTeamDrafts, clearDrafts, unsealDrafts,
} = require('./team-room-drafts');
const {
  teamRow, teamAccessible, createWriteAccess, placeholderFor, subLineFor, dmHostNote,
} = require('./team-room-access');

const PAGE = 30;
const SCROLL_MEMORY_MAX = 24;
// The server's own rule for typing her name: at a word start, not inside an address or a longer name.
const TYPED_JENNY = /(?<![\p{L}\p{N}_@])@jenny(?![\p{L}\p{N}_])/iu;
const scrollMemory = new Map();

function isAsk(text) {
  return TYPED_JENNY.test(String(text));
}

function rememberScroll(key, top) {
  scrollMemory.delete(key);
  scrollMemory.set(key, top);
  while (scrollMemory.size > SCROLL_MEMORY_MAX) scrollMemory.delete(scrollMemory.keys().next().value);
}

// Sign-out empties it, and the unsent drafts with it, so no conversation id or text outlives the pairing.
function clearScrollMemory() {
  scrollMemory.clear();
  clearDrafts();
}

function takeScroll(key) {
  if (!scrollMemory.has(key)) return null;
  const top = scrollMemory.get(key);
  scrollMemory.delete(key);
  return top;
}

function createTeamRoomView({
  state, transport, nav, jt,
}) {
  let container = null;
  let doc = null;
  let alive = false;
  let unsubscribe = null;
  let params = {};
  let nodes = {};
  // The parts that live as long as the mount: the message list, the approval tray, the loading shape and the scroll keeper.
  let parts = {};
  let filled = false;
  let loaded = false;
  let failed = false;
  let messages = [];
  let hasMore = false;
  let cursor = '';
  let snap = null;
  let closed = false;
  let jennyBusy = false;
  let paging = false;
  let sending = false;
  let pendingScroll = null;
  let composerMode = '';
  let lastConnection = 'open';
  // A new mount of this view is a new room: a send that started in an earlier one must not touch this one's field.
  let mountToken = 0;
  let access = () => true;
  let lastWritable = true;
  let lastHeader = '';
  let discardDraft = false;

  const project = () => params.kind === 'project';
  const connected = () => state.get().connection === 'open';
  const conversationKey = () => `${params.team_id}\n${project() ? params.session_id : params.channel_id}`;
  // The live team row decides for a channel or a direct message; a project chat adds the role its last read carried.
  const readerNow = () => !access() || (project() && snap !== null && snap.role === 'reader');
  const room = () => ({
    team_id: params.team_id,
    project_id: params.project_id || (snap && snap.session && snap.session.project_id) || '',
    session_id: params.session_id,
  });

  // ---- reading ----

  function apply(data) {
    const recent = Array.isArray(data.messages) ? data.messages : [];
    const first = recent.length ? recent[0].message_id : '';
    const at = loaded && first ? messages.findIndex((row) => row.message_id === first) : -1;
    // Pages loaded earlier stay when the newest window joins them; otherwise the window replaces them.
    messages = at >= 0 ? messages.slice(0, at).concat(recent) : recent;
    if (at < 0) {
      hasMore = data.has_more === true;
      cursor = typeof data.next_before_message_id === 'string' ? data.next_before_message_id : '';
    }
    if (project()) snap = data;
    loaded = true;
    failed = false;
  }

  async function readOnce() {
    try {
      const data = project()
        ? await transport.command('team.project.conversation.snapshot', { team_id: params.team_id, session_id: params.session_id })
        : await transport.command('team.channel.messages', { team_id: params.team_id, channel_id: params.channel_id, limit: PAGE });
      if (!alive) return;
      apply(data);
    } catch (error) {
      if (!alive) return;
      failed = !loaded;
      if (loaded) setProblem(teamProblem(error, jt));
    }
    renderAll();
  }

  const requestRead = oneAtATime(readOnce, () => alive);

  async function loadEarlier() {
    if (paging || !messages.length) return;
    // The contract rejects an empty cursor: the oldest message on screen stands in for a missing one.
    const before = cursor || messages[0].message_id || '';
    if (project() && !before) return;
    paging = true;
    syncEarlier();
    try {
      const data = project()
        ? await transport.command('team.project.conversation.snapshot', { team_id: params.team_id, session_id: params.session_id, before_message_id: before })
        : await transport.command('team.channel.messages', {
          team_id: params.team_id, channel_id: params.channel_id, before_seq: messages[0].seq, limit: PAGE,
        });
      if (!alive) return;
      messages = (Array.isArray(data.messages) ? data.messages : []).concat(messages);
      hasMore = data.has_more === true;
      cursor = typeof data.next_before_message_id === 'string' ? data.next_before_message_id : '';
      renderMessages({ earlier: true });
    } catch (error) {
      if (alive) setProblem(teamProblem(error, jt));
    } finally {
      paging = false;
      if (alive) syncEarlier();
    }
  }

  // ---- messages ----

  function threadCount(row) {
    if (row.reply_count > 0) return row.reply_count;
    const entry = snap && Array.isArray(snap.threads) ? snap.threads.find((item) => item.root_id === row.message_id) : null;
    return entry ? entry.reply_count : 0;
  }

  function openThread(row) {
    rememberScroll(conversationKey(), nodes.body.scrollTop);
    const entry = snap && Array.isArray(snap.threads) ? snap.threads.find((item) => item.root_id === row.message_id) : null;
    const base = {
      team_id: params.team_id,
      name: params.name || '',
      can_write: !readerNow(),
      room_kind: params.kind,
      backTo: { route: 'team-room', params },
      root: {
        author: row.author_name || '', text: row.text || '', ...(row.edited ? { edited: true } : {}), ...(row.ran_on ? { ran_on: row.ran_on } : {}),
      },
      root_id: row.message_id,
    };
    nav.go('team-thread', project()
      ? { ...base, kind: 'project', ...room(), root_kind: (entry && entry.root_kind) || 'message' }
      : {
        ...base, kind: 'channel', channel_id: params.channel_id, ...(params.channel_kind ? { channel_kind: params.channel_kind } : {}),
      });
  }

  // "Earlier messages" is one button for the whole visit: there while there is more, busy while it loads.
  function syncEarlier() {
    if (!loaded || !hasMore) { if (nodes.more) nodes.more.remove(); return; }
    markBusy(nodes.more, paging);
    if (!nodes.more.isConnected) nodes.earlier.appendChild(nodes.more);
  }

  // `earlier`: rows put in above the reader, who stays where they are; they do not move in.
  function renderMessages({ earlier = false } = {}) {
    if (!container || !loaded) return;
    parts.follow.change(() => {
      syncEarlier();
      // A reply in a channel thread is read in its thread, not in the channel.
      parts.list.render(messages.filter((row) => !row.tool_calls && !row.thread_root_id), { motion: !earlier });
    }, { keepPlace: earlier });
  }

  // ---- the tail: the quiet lines and the approval tray ----

  function sendDecision(row, decision, guidance) {
    return transport.command('team.project.approval.resolve', {
      team_id: params.team_id,
      session_id: params.session_id,
      stream_id: row.stream_id,
      approval_id: row.approval_id,
      decision_revision: row.decision_revision,
      decision,
      ...(guidance ? { guidance } : {}),
      // JB-240: the digest of the text this card showed; the host checks it again before an Allow is spent.
      ...(row.display_digest ? { display_digest: row.display_digest } : {}),
    });
  }

  function afterDecision() {
    if (!alive) return;
    renderTail();
    void requestRead();
  }

  function quietLine({ key, count }) {
    if (key === 'working') {
      return el(doc, 'p', { className: 'rp-note rp-team__work', data: { role: 'working' } }, [
        el(doc, 'span', { className: 'rp-dot', data: { tone: 'running' } }),
        el(doc, 'span', { text: jt('remote.pwa.team.working', 'Jenny is working') }),
      ]);
    }
    return el(doc, 'p', {
      className: 'rp-note',
      data: { role: 'next-up' },
      text: count === 1
        ? jt('remote.pwa.team.nextUpOne', 'Next up: 1 question waiting for Jenny')
        : jt('remote.pwa.team.nextUp', 'Next up: {count} questions waiting for Jenny', { count }),
    });
  }

  function renderTail() {
    if (!container) return;
    parts.follow.change(() => {
      let loadState = 'none';
      if (!loaded) loadState = failed ? 'failed' : 'loading';
      parts.load.show(loadState);
      if (!loaded) return;
      const lines = [];
      if (jennyBusy || Boolean(snap && snap.active_turn && snap.active_turn.running)) lines.push({ key: 'working' });
      const waiting = snap && Array.isArray(snap.queue) ? snap.queue.length : 0;
      if (waiting > 0) lines.push({ key: 'next-up', count: waiting });
      reconcileList(nodes.lines, lines, { key: (line) => line.key, signature: (line) => line.count || 0, build: quietLine });
      parts.tray.render(snap && Array.isArray(snap.approvals) ? snap.approvals : []);
    });
  }

  // ---- the message field ----

  function setProblem(text) {
    if (nodes.composer) nodes.composer.problem.textContent = text;
  }

  function syncComposer() {
    if (!container) return;
    const mode = closed ? 'closed' : (readerNow() ? 'reader' : 'field');
    if (mode !== composerMode) {
      composerMode = mode;
      if (mode === 'field') {
        parts.composerHost.show(nodes.composer.node);
      } else {
        const text = mode === 'closed' ? jt('remote.pwa.team.closed', 'This conversation was closed.') : readerText(params.kind, jt);
        parts.composerHost.show(el(doc, 'p', { className: 'rp-note rp-notice rp-team__readnote', data: { role: mode }, text }));
      }
    }
    markBusy(nodes.composer.send, sending);
    if (parts.files) parts.files.sync(sending);
    if (mode !== 'field') {
      // A field that is no longer for writing keeps its text out of reach, and nothing it dispatches goes anywhere.
      nodes.composer.control.disabled = true;
      nodes.composer.send.disabled = true;
      return;
    }
    const on = connected();
    const typed = Boolean(nodes.composer.control.value.trim());
    nodes.composer.control.disabled = false;
    nodes.composer.send.disabled = !on || sending || !typed;
  }

  async function deliver() {
    const composer = nodes.composer;
    const text = composer.control.value.trim();
    if (!text || sending || !connected() || readerNow() || closed) return;
    const mine = mountToken;
    const here = () => alive && mine === mountToken;
    const submission = startSubmission(composer, draftKey(params), text, here);
    const files = parts.files;
    const withFiles = Boolean(files && files.picked());
    sending = true;
    setProblem('');
    syncComposer();
    try {
      if (withFiles) {
        await files.send(text, {}, (step) => { if (here()) setProblem(step); });
      } else if (!project()) {
        await transport.command('team.channel.post', { team_id: params.team_id, channel_id: params.channel_id, text });
      } else if (isAsk(text)) {
        await transport.command('team.project.ask_jenny', { ...room(), prompt: text });
      } else {
        await transport.command('team.project.message.post', { ...room(), text });
      }
      // Only the text that was sent, still unedited in this room's own field, is cleared.
      submission.succeeded();
      if (here()) {
        if (withFiles) { files.clear(); setProblem(''); }
        void requestRead();
      }
    } catch (error) {
      submission.failed();
      if (here()) setProblem(roomProblem(error, jt));
    } finally {
      if (mine === mountToken) {
        sending = false;
        syncComposer();
      }
    }
  }

  // ---- events ----

  function onEvent(event) {
    if (!alive) return;
    // A Jenny frame missed while away is never replayed, so "working" is re-learned from what comes next.
    if (event.type === 'resync_required') { jennyBusy = false; void requestRead(); return; }
    const data = event.data || {};
    if (data.team_id !== params.team_id) return;
    if (project()) {
      if (data.session_id !== params.session_id) return;
      if (event.type === 'team_conversation_closed') {
        closed = true;
        discardDraft = true;
        forgetDraft(draftKey(params));
        syncComposer();
        renderMessages();
        return;
      }
      if (event.type === 'team_conversation' || event.type === 'team_activity') void requestRead();
      return;
    }
    if (data.channel_id !== params.channel_id) return;
    if (event.type === 'team_messages') {
      const incoming = Array.isArray(data.messages) ? data.messages : [];
      if (data.reset === true || incoming.some((row) => row.thread_root_id)) { void requestRead(); return; }
      for (const row of incoming) {
        const at = messages.findIndex((item) => item.message_id === row.message_id);
        if (at >= 0) messages[at] = row; else messages.push(row);
      }
      messages.sort((left, right) => (left.seq || 0) - (right.seq || 0));
      renderMessages();
    } else if (event.type === 'team_jenny') {
      jennyBusy = ['waiting', 'reading', 'writing'].includes(data.state);
      renderTail();
      if (!jennyBusy) void requestRead();
    }
  }

  // ---- the page ----

  function renderAll() {
    if (!container) return;
    renderMessages();
    renderTail();
    syncComposer();
    if (loaded && !filled) {
      // The first fill moves in as one.
      filled = true;
      for (const node of [parts.list.node, nodes.tail]) enter(node, 'fade');
    }
    if (loaded && pendingScroll !== null) {
      parts.follow.restore(pendingScroll);
      pendingScroll = null;
    }
    lastHeader = '';
    updateHeader();
  }

  // The room's name and, under it, the team and who the room reaches. It follows the team's name as the page hears it.
  function updateHeader() {
    const title = params.name || (snap && snap.session && snap.session.title) || jt('remote.pwa.team.conversation', 'Conversation');
    const sub = subLineFor(params, teamRow(state, params.team_id), jt);
    const signature = `${title}\n${sub}`;
    if (signature === lastHeader) return;
    lastHeader = signature;
    nav.setHeader({ title, sub });
  }

  function build() {
    nodes.earlier = el(doc, 'div', { className: 'rp-earlier' });
    nodes.more = button(doc, { id: 'earlier', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.earlier', 'Earlier messages') });
    nodes.more.addEventListener('click', () => { void loadEarlier(); });
    parts.load = createLoadState(doc, jt, {
      failedText: jt('remote.pwa.team.loadFailed', 'Could not load this conversation.'),
      onRetry: () => { failed = false; renderTail(); void requestRead(); },
    });
    // A project chat takes no files.
    parts.files = project() ? null : createRoomFiles(doc, {
      jt, state, transport, host: () => container, where: () => ({ team_id: params.team_id, channel_id: params.channel_id }),
    });
    parts.reactions = createReactions(doc, {
      jt,
      state,
      transport,
      host: () => container,
      project: project(),
      where: () => (project() ? room() : { team_id: params.team_id, channel_id: params.channel_id }),
      canPress: () => !closed && !readerNow(),
      readOnlyText: () => readerText(params.kind, jt),
      find: (id) => messages.find((row) => row.message_id === id),
      redraw: () => renderMessages(),
      say: setProblem,
      threadOf: (row) => (threadCount(row) > 0 ? () => openThread(row) : null),
    });
    parts.list = createMessageList(doc, jt, {
      countOf: threadCount,
      onOpenThread: openThread,
      decorate: parts.reactions.decorate,
      ...(parts.files ? { filesOf: parts.files.filesOf, fileRow: parts.files.fileRow } : {}),
    });
    parts.tray = createApprovalTray(doc, jt, { send: sendDecision, redraw: afterDecision, host: () => container });
    nodes.lines = el(doc, 'div', { data: { role: 'lines' } });
    nodes.tail = el(doc, 'div', { data: { role: 'tail' } }, [nodes.lines, parts.tray.cards, parts.tray.note]);
    nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [nodes.earlier, parts.load.node, parts.list.node, nodes.tail]);
    parts.follow = createFollow(doc, jt, nodes.body, { list: parts.list.node, watched: [nodes.earlier, parts.list.node, nodes.tail] });
    // The host reads direct messages: the line stays above the field whatever is typed.
    const note = params.kind === 'dm'
      ? el(doc, 'p', { className: 'rp-note rp-notice rp-team__dmnote', data: { role: 'dm-host-note' }, text: dmHostNote(jt) })
      : null;
    nodes.composer = buildComposer(doc, jt, placeholderFor(params, jt), {
      note,
      onInput: () => syncComposer(),
      onSubmit: () => { void deliver(); },
    });
    nodes.composer.send.addEventListener('click', () => { void deliver(); });
    if (parts.files) parts.files.attach(nodes.composer, syncComposer);
    parts.composerHost = createComposerHost(doc);
    container.appendChild(el(doc, 'div', { className: 'rp-team__stream' }, [nodes.body, parts.follow.pill]));
    container.appendChild(parts.composerHost.node);
  }

  function mount(host, given = {}) {
    container = host;
    doc = host.ownerDocument;
    params = given;
    alive = true;
    mountToken += 1;
    // A view mounted again is a new room: nothing of the last one carries over.
    sending = false;
    discardDraft = false;
    composerMode = '';
    closed = false;
    loaded = false;
    filled = false;
    failed = false;
    messages = [];
    snap = null;
    hasMore = false;
    cursor = '';
    jennyBusy = false;
    unsealDrafts();
    clear(host);
    access = createWriteAccess(state, params.team_id, params.can_write);
    lastWritable = access();
    build();
    if (teamAccessible(state, params.team_id)) restoreDraft(nodes.composer, draftKey(params), syncComposer);
    else forgetTeamDrafts(params.team_id);
    pendingScroll = takeScroll(conversationKey());
    lastConnection = state.get().connection;
    let lastFull = fullOn(state);
    unsubscribe = state.subscribe((next) => {
      if (!alive || !container) return;
      if (!teamAccessible(state, params.team_id)) forgetTeamDrafts(params.team_id);
      const back = lastConnection !== 'open' && next.connection === 'open';
      lastConnection = next.connection;
      const writableNow = access();
      const changed = writableNow !== lastWritable;
      lastWritable = writableNow;
      // Files, reactions and what may be pressed follow both.
      const fullNow = fullOn(state);
      if (changed || fullNow !== lastFull) renderMessages();
      lastFull = fullNow;
      syncComposer();
      updateHeader();
      if (back) { jennyBusy = false; void requestRead(); } else if (changed && project()) void requestRead();
    });
    renderAll();
    void requestRead();
  }

  function unmount() {
    alive = false;
    // The unsent text waits for this room's next mount, unless the room or the team is gone.
    if (nodes.composer) {
      if (!teamAccessible(state, params.team_id)) forgetTeamDrafts(params.team_id);
      else if (discardDraft) forgetDraft(draftKey(params));
      else keepDraftOnLeave(draftKey(params), nodes.composer.control.value);
    }
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (parts.follow) {
      parts.follow.dispose();
      // Their sheets lie outside this screen, so they do not go with it.
      for (const part of [parts.reactions, parts.files, parts.tray]) part?.close();
    }
    if (container) clear(container);
    container = null;
    nodes = {};
    parts = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = {
  createTeamRoomView, rememberScroll, takeScroll, clearScrollMemory,
};
