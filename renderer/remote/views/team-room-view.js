'use strict';

// One team conversation on the phone (row 229, R4.2): a channel, a project chat or a direct message. The messages show
// the writer's name and then the text; Jenny's replies are Markdown. The one message field says what it is for in its
// placeholder and nothing else; a reader sees "You can read this project." in its place. A project chat also shows Next
// up, the team approval tray (Deny and Allow once, bound to the ids the row carried) and the links to side threads.
// The host decides every write: its refusal is shown as it came. Team text lives in this closure and the DOM only; the
// scroll place of a conversation is kept in memory (never stored) while its side thread is open, and so is an unsent
// draft (team-room-drafts.js).
const {
  el, clear, button,
} = require('../remote-dom');
const { renderMarkdown } = require('../remote-markdown');
const { icon } = require('../remote-icons');
const { noticeText } = require('./inbox-view');
const {
  teamProblem, readerText, buildComposer, startSubmission, restoreDraft,
} = require('./team-room-composer');
const { allowBlocked, approvalTitle } = require('./team-room-approvals');
const {
  draftKey, keepDraftOnLeave, forgetDraft, forgetTeamDrafts, clearDrafts, unsealDrafts,
} = require('./team-room-drafts');
const {
  teamRow, teamAccessible, createWriteAccess, placeholderFor, subLineFor, dmHostNote,
} = require('./team-room-access');

const PAGE = 30;
const NEAR_BOTTOM_PX = 80;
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

function initialOf(name) {
  const clean = String(name || '').trim();
  return clean ? clean[0].toUpperCase() : '?';
}

// A message: circular avatar + writer's name, then the text. Jenny's reply is Markdown with who asked and whose PC served it.
function messageNode(doc, row, jt) {
  const jenny = Boolean(row.jenny) || row.role === 'assistant';
  if (row.role === 'system_note') return el(doc, 'p', { className: 'rp-note', data: { role: 'msg', from: 'note' }, text: row.text });
  if (!row.text && row.deleted !== true) return null;
  const parts = [];
  const who = jenny ? jt('remote.pwa.team.jenny', 'Jenny') : (row.author_name || '');
  if (who) {
    parts.push(el(doc, 'div', { className: 'rp-tmsg__head' }, [
      el(doc, 'span', { className: jenny ? 'rp-avatar rp-avatar--jenny' : 'rp-avatar', aria: { hidden: 'true' }, text: initialOf(who) }),
      el(doc, 'p', { className: 'rp-tmsg__who', text: who }),
    ]));
  }
  if (row.jenny && (row.jenny.asked_by || row.jenny.served_by)) {
    const how = row.jenny.asked_by && row.jenny.served_by
      ? jt('remote.pwa.team.askedServed', 'asked by {asker} · served by {server}’s PC', { asker: row.jenny.asked_by, server: row.jenny.served_by })
      : (row.jenny.asked_by ? jt('remote.pwa.team.askedBy', 'asked by {asker}', { asker: row.jenny.asked_by })
        : jt('remote.pwa.team.servedBy', 'served by {server}’s PC', { server: row.jenny.served_by }));
    parts.push(el(doc, 'p', { className: 'rp-note rp-tmsg__how', text: how }));
  }
  if (row.deleted === true) {
    parts.push(el(doc, 'p', { className: 'rp-note', text: jt('remote.pwa.team.deleted', 'This message was deleted.') }));
  } else if (jenny) {
    const body = el(doc, 'div', { className: 'rp-md' });
    body.appendChild(renderMarkdown(doc, row.text, { jt }));
    parts.push(body);
  } else {
    parts.push(el(doc, 'p', { className: 'rp-tmsg__text', text: row.text }));
  }
  return el(doc, 'div', { className: 'rp-tmsg', data: { role: 'msg', from: jenny ? 'jenny' : 'member' } }, parts);
}

function repliesText(count, jt) {
  return count === 1
    ? jt('remote.pwa.team.oneReply', '1 reply in a side thread ›')
    : jt('remote.pwa.team.replies', '{count} replies in a side thread ›', { count });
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
  let loaded = false;
  let failed = false;
  let messages = [];
  let hasMore = false;
  let cursor = '';
  let snap = null;
  let closed = false;
  let jennyBusy = false;
  let reading = false;
  let readAgain = false;
  let paging = false;
  let sending = false;
  let approvalNote = '';
  let pendingScroll = null;
  let composerMode = '';
  let lastConnection = 'open';
  // A new mount of this view is a new room: a send that started in an earlier one must not touch this one's field.
  let mountToken = 0;
  let access = () => true;
  let lastWritable = true;
  let lastHeader = '';
  let discardDraft = false;
  const answering = new Set();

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
    // The contract rejects an empty cursor: the oldest message on screen stands in for a missing one.
    const before = cursor || messages[0].message_id || '';
    if (project() && !before) return;
    paging = true;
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
      renderMessages(true);
    } catch (error) {
      if (alive) setProblem(teamProblem(error, jt));
    } finally { paging = false; }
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
      root: { author: row.author_name || '', text: row.text || '' },
      root_id: row.message_id,
    };
    nav.go('team-thread', project()
      ? { ...base, kind: 'project', ...room(), root_kind: (entry && entry.root_kind) || 'message' }
      : {
        ...base, kind: 'channel', channel_id: params.channel_id, ...(params.channel_kind ? { channel_kind: params.channel_kind } : {}),
      });
  }

  function renderMessages(keepScroll = false) {
    if (!container) return;
    const body = nodes.body;
    const before = body.scrollHeight;
    const stick = body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    clear(nodes.earlier);
    if (hasMore) {
      const more = button(doc, { id: 'earlier', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.earlier', 'Earlier messages') });
      more.addEventListener('click', () => { void loadEarlier(); });
      nodes.earlier.appendChild(more);
    }
    clear(nodes.list);
    for (const row of messages) {
      // A reply in a channel thread is read in its thread, not in the channel.
      if (row.tool_calls || row.thread_root_id) continue;
      const node = messageNode(doc, row, jt);
      if (!node) continue;
      const count = threadCount(row);
      if (count > 0) {
        const link = button(doc, { id: 'open-thread', plain: true, className: 'rp-threadlink', label: repliesText(count, jt) });
        link.addEventListener('click', () => openThread(row));
        node.appendChild(link);
      }
      nodes.list.appendChild(node);
    }
    if (keepScroll) body.scrollTop += body.scrollHeight - before;
    else if (stick) body.scrollTop = body.scrollHeight;
    updateJumpPill();
  }

  function updateJumpPill() {
    if (!nodes.jump || !nodes.body) return;
    const body = nodes.body;
    const scrollable = body.scrollHeight - body.clientHeight > NEAR_BOTTOM_PX;
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    nodes.jump.hidden = !scrollable || nearBottom;
  }

  // ---- the tail: the quiet lines and the approval tray ----

  async function decide(row, decision) {
    if (answering.has(row.approval_id)) return;
    answering.add(row.approval_id);
    approvalNote = '';
    renderTail();
    try {
      await transport.command('team.project.approval.resolve', {
        team_id: params.team_id,
        session_id: params.session_id,
        stream_id: row.stream_id,
        approval_id: row.approval_id,
        decision_revision: row.decision_revision,
        decision,
      });
    } catch (error) {
      approvalNote = error && error.reason === 'stale_approval' ? noticeText('answered', jt) : teamProblem(error, jt);
    }
    answering.delete(row.approval_id);
    if (!alive) return;
    renderTail();
    void requestRead();
  }

  function approvalCard(row) {
    const busy = answering.has(row.approval_id);
    const parts = [el(doc, 'p', { className: 'rp-what', text: approvalTitle(row, jt) })];
    if (row.exact && Array.isArray(row.exact.fields) && row.exact.fields.length) {
      for (const item of row.exact.fields) {
        if (row.exact.fields.length > 1) parts.push(el(doc, 'p', { className: 'rp-note', text: item.name }));
        parts.push(el(doc, 'pre', { className: 'rp-code', text: item.text }));
      }
    } else if (row.summary) {
      parts.push(el(doc, 'p', { className: 'rp-why', text: row.summary }));
    }
    const member = row.asked_by || jt('remote.pwa.team.someone', 'someone');
    parts.push(el(doc, 'p', {
      className: 'rp-note',
      data: { role: 'asked-by' },
      // Under Second Eyes not any writer can answer, so the line says only who asked.
      text: row.second_eyes ? jt('remote.pwa.team.askedByOnly', 'Asked by {member}', { member }) : jt('remote.pwa.team.askedByAny', 'Asked by {member} · any writer can answer', { member }),
    }));
    if (row.second_eyes) {
      parts.push(el(doc, 'p', { className: 'rp-note', data: { role: 'second-eyes' }, text: jt('remote.pwa.team.secondEyes', 'A second person has to answer this one.') }));
    } else if (row.can_answer !== false) {
      const deny = button(doc, { id: 'deny', label: jt('remote.pwa.inbox.deny', 'Deny'), size: 'sm', disabled: busy });
      const allow = button(doc, {
        id: 'allow-once',
        label: jt('remote.pwa.inbox.allowOnce', 'Allow once'),
        variant: 'primary',
        size: 'sm',
        disabled: busy || allowBlocked(row),
        ariaDescription: allowBlocked(row) ? jt('remote.pwa.team.allowOnPc', 'This one can only be allowed on your PC.') : '',
      });
      deny.addEventListener('click', () => { void decide(row, 'deny'); });
      allow.addEventListener('click', () => { void decide(row, 'approve_once'); });
      parts.push(el(doc, 'div', { className: 'rp-tray__acts' }, [deny, allow]));
    }
    return el(doc, 'div', { className: 'rp-tray rp-team__approval', data: { role: 'approval', 'approval-id': row.approval_id } }, parts);
  }

  function renderTail() {
    if (!container) return;
    const stick = nodes.body.scrollHeight - nodes.body.scrollTop - nodes.body.clientHeight < NEAR_BOTTOM_PX;
    clear(nodes.tail);
    if (!loaded) {
      nodes.tail.appendChild(el(doc, 'p', { className: 'rp-note', data: { role: 'status' }, text: failed ? jt('remote.pwa.team.loadFailed', 'Could not load this conversation.') : jt('remote.pwa.team.loading', 'Loading…') }));
      if (failed) {
        const retry = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.retry', 'Try again') });
        retry.addEventListener('click', () => { failed = false; renderTail(); void requestRead(); });
        nodes.tail.appendChild(retry);
      }
      return;
    }
    const working = jennyBusy || Boolean(snap && snap.active_turn && snap.active_turn.running);
    if (working) {
      nodes.tail.appendChild(el(doc, 'p', { className: 'rp-note rp-team__work', data: { role: 'working' } }, [
        el(doc, 'span', { className: 'rp-dot', data: { tone: 'running' } }),
        el(doc, 'span', { text: jt('remote.pwa.team.working', 'Jenny is working') }),
      ]));
    }
    const waiting = snap && Array.isArray(snap.queue) ? snap.queue.length : 0;
    if (waiting > 0) {
      nodes.tail.appendChild(el(doc, 'p', {
        className: 'rp-note',
        data: { role: 'next-up' },
        text: waiting === 1
          ? jt('remote.pwa.team.nextUpOne', 'Next up: 1 question waiting for Jenny')
          : jt('remote.pwa.team.nextUp', 'Next up: {count} questions waiting for Jenny', { count: waiting }),
      }));
    }
    for (const row of (snap && Array.isArray(snap.approvals) ? snap.approvals : [])) nodes.tail.appendChild(approvalCard(row));
    if (approvalNote) nodes.tail.appendChild(el(doc, 'p', { className: 'rp-note rp-notice', data: { role: 'approval-note' }, attrs: { role: 'status' }, text: approvalNote }));
    if (stick) nodes.body.scrollTop = nodes.body.scrollHeight;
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
      clear(nodes.composerHost);
      if (mode === 'field') {
        nodes.composerHost.appendChild(nodes.composer.node);
      } else {
        const text = mode === 'closed' ? jt('remote.pwa.team.closed', 'This conversation was closed.') : readerText(params.kind, jt);
        nodes.composerHost.appendChild(el(doc, 'p', { className: 'rp-note rp-notice rp-team__readnote', data: { role: mode }, text }));
      }
    }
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
    sending = true;
    setProblem('');
    syncComposer();
    try {
      if (!project()) {
        await transport.command('team.channel.post', { team_id: params.team_id, channel_id: params.channel_id, text });
      } else if (isAsk(text)) {
        await transport.command('team.project.ask_jenny', { ...room(), prompt: text });
      } else {
        await transport.command('team.project.message.post', { ...room(), text });
      }
      // Only the text that was sent, still unedited in this room's own field, is cleared.
      submission.succeeded();
      if (here()) void requestRead();
    } catch (error) {
      submission.failed();
      if (here()) setProblem(teamProblem(error, jt));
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
    if (loaded && pendingScroll !== null) {
      nodes.body.scrollTop = pendingScroll;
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
    nodes.list = el(doc, 'div', { data: { role: 'messages' } });
    nodes.tail = el(doc, 'div', { data: { role: 'tail' } });
    nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [nodes.earlier, nodes.list, nodes.tail]);
    nodes.body.addEventListener('scroll', updateJumpPill);
    nodes.jump = button(doc, {
      id: 'jump-latest',
      plain: true,
      className: 'rp-jump',
      ariaLabel: jt('remote.pwa.chat.jumpLatest', 'Jump to latest'),
      children: [icon(doc, 'arrowDown'), el(doc, 'span', { text: jt('remote.pwa.chat.latest', 'Latest') })],
    });
    nodes.jump.hidden = true;
    nodes.jump.addEventListener('click', () => {
      nodes.body.scrollTop = nodes.body.scrollHeight;
      updateJumpPill();
    });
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
    nodes.composerHost = el(doc, 'div', { data: { role: 'composer-host' } });
    container.appendChild(nodes.body);
    container.appendChild(nodes.jump);
    container.appendChild(nodes.composerHost);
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
    unsubscribe = state.subscribe((next) => {
      if (!alive || !container) return;
      if (!teamAccessible(state, params.team_id)) forgetTeamDrafts(params.team_id);
      const back = lastConnection !== 'open' && next.connection === 'open';
      lastConnection = next.connection;
      const writableNow = access();
      const changed = writableNow !== lastWritable;
      lastWritable = writableNow;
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
    if (container) clear(container);
    container = null;
    nodes = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = {
  createTeamRoomView, isAsk, teamProblem, readerText, buildComposer, messageNode, rememberScroll, takeScroll, clearScrollMemory, allowBlocked, approvalTitle,
};
