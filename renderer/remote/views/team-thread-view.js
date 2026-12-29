'use strict';

// A side thread on the phone (row 229, R4.2), as a screen of its own: the header says "Side thread", the line under it
// names the conversation and, in a project chat, that the thread is not sent to Jenny. Back returns to the conversation
// (the room keeps its scroll place). The same message field, with its own placeholder, replies in the thread; an unsent
// reply is kept in memory for that thread, and the field follows the team's live write access like the room's.
const { oneAtATime } = require('../remote-state');
const { el, clear, button } = require('../remote-dom');
const { enter } = require('../remote-motion');
const { createMessageList, createLoadState, createFollow } = require('./team-room-messages');
const {
  teamProblem, roomProblem, readerText, buildComposer, createComposerHost, markBusy, startSubmission, restoreDraft,
} = require('./team-room-composer');
const { createReactions } = require('./team-room-reactions');
const { createRoomFiles } = require('./team-room-files');
const { fullOn } = require('./files-parts');
const {
  draftKey, saveDraft, forgetTeamDrafts, unsealDrafts,
} = require('./team-room-drafts');
const { teamAccessible, createWriteAccess, dmHostNote } = require('./team-room-access');

function createTeamThreadView({
  state, transport, nav, jt,
}) {
  let container = null;
  let doc = null;
  let alive = false;
  let unsubscribe = null;
  let params = {};
  let nodes = {};
  // The parts that live as long as the mount: the message list, the loading shape and the scroll keeper. A channel's
  // thread also has reactions and files.
  let parts = {};
  let filled = false;
  let rows = [];
  let loaded = false;
  let failed = false;
  let sending = false;
  let mountToken = 0;
  let access = () => true;
  let mode = '';

  const project = () => params.kind === 'project';
  const connected = () => state.get().connection === 'open';
  // A thread in a direct message is still a direct message: the room's kind travels with it.
  const roomKind = () => params.room_kind || params.kind;

  // ---- reading ----

  function rootRow(rootFromServer) {
    const root = rootFromServer || { ...params.root, author_name: (params.root && params.root.author) || '', text: (params.root && params.root.text) || '' };
    return {
      message_id: params.root_id, author_name: root.author_name || '', text: root.text || '', reactions: root.reactions, files: root.files,
      edited: root.edited, ran_on: root.ran_on,
    };
  }

  async function readOnce() {
    try {
      if (project()) {
        const data = await transport.command('team.project.thread.read', {
          team_id: params.team_id, project_id: params.project_id, session_id: params.session_id, root_id: params.root_id,
        });
        if (!alive) return;
        const replies = data && data.thread && Array.isArray(data.thread.replies) ? data.thread.replies : [];
        rows = [rootRow(null)].concat(replies.map((reply) => ({ message_id: reply.reply_id, author_name: reply.author_name || '', text: reply.text || '', edited: reply.edited })));
      } else {
        const data = await transport.command('team.channel.messages', { team_id: params.team_id, channel_id: params.channel_id, root_id: params.root_id });
        if (!alive) return;
        rows = [rootRow(data.root)].concat(Array.isArray(data.messages) ? data.messages : []);
      }
      loaded = true;
      failed = false;
    } catch (error) {
      if (!alive) return;
      failed = !loaded;
      if (loaded) nodes.composer.problem.textContent = teamProblem(error, jt);
    }
    render();
  }

  const requestRead = oneAtATime(readOnce, () => alive);

  // ---- the page ----

  // The reply field, or the reader line a fresh open shows when this device may not write here (any more).
  function syncSend() {
    if (!nodes.composer || !container) return;
    const next = access() ? 'field' : 'reader';
    if (next !== mode) {
      mode = next;
      parts.composerHost.show(next === 'field'
        ? nodes.composer.node
        : el(doc, 'p', { className: 'rp-note rp-notice rp-team__readnote', data: { role: 'reader' }, text: readerText(roomKind(), jt) }));
    }
    const writable = mode === 'field';
    nodes.composer.control.disabled = !writable;
    nodes.composer.send.disabled = !writable || !connected() || sending || !nodes.composer.control.value.trim();
    markBusy(nodes.composer.send, sending);
    if (parts.files) parts.files.sync(sending);
  }

  function render() {
    if (!container) return;
    parts.follow.change(() => {
      let loadState = 'none';
      if (!loaded) loadState = failed ? 'failed' : 'loading';
      parts.load.show(loadState);
      if (loaded) parts.list.render(rows);
    });
    if (loaded && !filled) {
      // The first fill moves in as one.
      filled = true;
      enter(parts.list.node, 'fade');
    }
  }

  async function deliver() {
    const composer = nodes.composer;
    const text = composer.control.value.trim();
    if (!text || sending || !connected() || !access()) return;
    const mine = mountToken;
    const here = () => alive && mine === mountToken;
    const submission = startSubmission(composer, draftKey(params), text, here);
    const files = parts.files;
    const withFiles = Boolean(files && files.picked());
    sending = true;
    composer.problem.textContent = '';
    syncSend();
    try {
      if (withFiles) {
        await files.send(text, { thread_root_id: params.root_id }, (step) => { if (here()) composer.problem.textContent = step; });
      } else if (project()) {
        await transport.command('team.project.thread.post', {
          team_id: params.team_id, project_id: params.project_id, session_id: params.session_id, root_id: params.root_id, root_kind: params.root_kind || 'message', text,
        });
      } else {
        await transport.command('team.channel.post', {
          team_id: params.team_id, channel_id: params.channel_id, text, thread_root_id: params.root_id,
        });
      }
      // Only the text that was sent, still unedited in this thread's own field, is cleared.
      submission.succeeded();
      if (here()) {
        if (withFiles) { files.clear(); composer.problem.textContent = ''; }
        void requestRead();
      }
    } catch (error) {
      submission.failed();
      if (here()) composer.problem.textContent = roomProblem(error, jt);
    } finally {
      if (mine === mountToken) {
        sending = false;
        syncSend();
      }
    }
  }

  function onEvent(event) {
    if (!alive) return;
    if (event.type === 'resync_required') { void requestRead(); return; }
    const data = event.data || {};
    if (data.team_id !== params.team_id) return;
    if (project()) {
      if (data.session_id === params.session_id && (event.type === 'team_conversation' || event.type === 'team_activity')) void requestRead();
    } else if (event.type === 'team_messages' && data.channel_id === params.channel_id) {
      void requestRead();
    }
  }

  function back() {
    const to = params.backTo;
    if (to && to.route) nav.go(to.route, to.params); else nav.back();
  }

  function mount(host, given = {}) {
    container = host;
    doc = host.ownerDocument;
    params = given;
    alive = true;
    mountToken += 1;
    sending = false;
    mode = '';
    loaded = false;
    filled = false;
    failed = false;
    rows = [];
    unsealDrafts();
    clear(host);
    access = createWriteAccess(state, params.team_id, params.can_write);
    const backButton = button(doc, {
      id: 'back-to-conversation', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.backToConversation', 'Back to the conversation'),
    });
    backButton.addEventListener('click', back);
    parts.load = createLoadState(doc, jt, {
      failedText: jt('remote.pwa.team.threadFailed', 'Could not load this thread.'),
      onRetry: () => { failed = false; render(); void requestRead(); },
    });
    if (!project()) {
      const where = () => ({ team_id: params.team_id, channel_id: params.channel_id });
      parts.files = createRoomFiles(doc, {
        jt, state, transport, host: () => container, where,
      });
      parts.reactions = createReactions(doc, {
        jt,
        state,
        transport,
        host: () => container,
        where,
        canPress: () => access(),
        readOnlyText: () => readerText(roomKind(), jt),
        find: (id) => rows.find((row) => row.message_id === id),
        redraw: render,
        say: (text) => { if (nodes.composer) nodes.composer.problem.textContent = text; },
      });
    }
    parts.list = createMessageList(doc, jt, parts.files ? {
      decorate: parts.reactions.decorate, filesOf: parts.files.filesOf, fileRow: parts.files.fileRow,
    } : {});
    const top = el(doc, 'div', { className: 'rp-earlier' }, [backButton]);
    nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [top, parts.load.node, parts.list.node]);
    parts.follow = createFollow(doc, jt, nodes.body, { list: parts.list.node, watched: [parts.list.node] });
    const note = roomKind() === 'dm'
      ? el(doc, 'p', { className: 'rp-note rp-notice rp-team__dmnote', data: { role: 'dm-host-note' }, text: dmHostNote(jt) })
      : null;
    nodes.composer = buildComposer(doc, jt, jt('remote.pwa.team.replyInThread', 'Reply in the thread'), {
      note,
      onInput: syncSend,
      onSubmit: () => { void deliver(); },
    });
    nodes.composer.send.addEventListener('click', () => { void deliver(); });
    if (parts.files) parts.files.attach(nodes.composer, syncSend);
    parts.composerHost = createComposerHost(doc);
    container.appendChild(el(doc, 'div', { className: 'rp-team__stream' }, [nodes.body, parts.follow.pill]));
    container.appendChild(parts.composerHost.node);
    if (teamAccessible(state, params.team_id)) restoreDraft(nodes.composer, draftKey(params), syncSend);
    else forgetTeamDrafts(params.team_id);
    syncSend();
    const name = params.name || '';
    nav.setHeader({
      title: jt('remote.pwa.team.sideThread', 'Side thread'),
      sub: project() ? jt('remote.pwa.team.notSent', '{name} · not sent to Jenny', { name }) : name,
    });
    let drawnFor = `${fullOn(state)} ${access()}`;
    unsubscribe = state.subscribe(() => {
      if (!alive || !nodes.composer) return;
      if (!teamAccessible(state, params.team_id)) forgetTeamDrafts(params.team_id);
      // Files, reactions and what may be pressed follow both.
      const now = `${fullOn(state)} ${access()}`;
      if (now !== drawnFor) { drawnFor = now; render(); }
      syncSend();
    });
    render();
    void requestRead();
  }

  function unmount() {
    alive = false;
    // The unsent reply waits for this thread's next mount, unless the team is gone.
    if (nodes.composer) {
      if (teamAccessible(state, params.team_id)) saveDraft(draftKey(params), nodes.composer.control.value);
      else forgetTeamDrafts(params.team_id);
    }
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (parts.follow) parts.follow.dispose();
    // Their sheets lie outside this screen, so they do not go with it.
    parts.reactions?.close();
    parts.files?.close();
    if (container) clear(container);
    container = null;
    nodes = {};
    parts = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createTeamThreadView };
