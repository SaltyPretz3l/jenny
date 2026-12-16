'use strict';

// A side thread on the phone (row 229, R4.2), as a screen of its own: the header says "Side thread", the line under it
// names the conversation and, in a project chat, that the thread is not sent to Jenny. Back returns to the conversation
// (the room keeps its scroll place). The same message field, with its own placeholder, replies in the thread; an unsent
// reply is kept in memory for that thread, and the field follows the team's live write access like the room's.
const { el, clear, button } = require('../remote-dom');
const { icon } = require('../remote-icons');
const { messageNode } = require('./team-room-view');
const {
  teamProblem, readerText, buildComposer, startSubmission, restoreDraft,
} = require('./team-room-composer');
const {
  draftKey, saveDraft, forgetTeamDrafts, unsealDrafts,
} = require('./team-room-drafts');
const { teamAccessible, createWriteAccess, dmHostNote } = require('./team-room-access');

const NEAR_BOTTOM_PX = 80;

function createTeamThreadView({
  state, transport, nav, jt,
}) {
  let container = null;
  let doc = null;
  let alive = false;
  let unsubscribe = null;
  let params = {};
  let nodes = {};
  let rows = [];
  let loaded = false;
  let failed = false;
  let reading = false;
  let readAgain = false;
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
    const root = rootFromServer || { author_name: (params.root && params.root.author) || '', text: (params.root && params.root.text) || '' };
    return { message_id: params.root_id, author_name: root.author_name || '', text: root.text || '' };
  }

  async function readOnce() {
    try {
      if (project()) {
        const data = await transport.command('team.project.thread.read', {
          team_id: params.team_id, project_id: params.project_id, session_id: params.session_id, root_id: params.root_id,
        });
        if (!alive) return;
        const replies = data && data.thread && Array.isArray(data.thread.replies) ? data.thread.replies : [];
        rows = [rootRow(null)].concat(replies.map((reply) => ({ message_id: reply.reply_id, author_name: reply.author_name || '', text: reply.text || '' })));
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

  // Reads never overlap: a request that arrives during a read asks for one more after it.
  async function requestRead() {
    if (!alive) return;
    if (reading) { readAgain = true; return; }
    reading = true;
    try {
      do { readAgain = false; await readOnce(); } while (readAgain && alive);
    } finally { reading = false; }
  }

  // ---- the page ----

  function updateJumpPill() {
    if (!nodes.jump || !nodes.body) return;
    const body = nodes.body;
    const scrollable = body.scrollHeight - body.clientHeight > NEAR_BOTTOM_PX;
    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    nodes.jump.hidden = !scrollable || nearBottom;
  }

  // The reply field, or the reader line a fresh open shows when this device may not write here (any more).
  function syncSend() {
    if (!nodes.composer || !container) return;
    const next = access() ? 'field' : 'reader';
    if (next !== mode) {
      mode = next;
      clear(nodes.composerHost);
      nodes.composerHost.appendChild(next === 'field'
        ? nodes.composer.node
        : el(doc, 'p', { className: 'rp-note rp-notice rp-team__readnote', data: { role: 'reader' }, text: readerText(roomKind(), jt) }));
    }
    const writable = mode === 'field';
    nodes.composer.control.disabled = !writable;
    nodes.composer.send.disabled = !writable || !connected() || sending || !nodes.composer.control.value.trim();
  }

  function render() {
    if (!container) return;
    const body = nodes.body;
    const stick = body.scrollHeight - body.scrollTop - body.clientHeight < NEAR_BOTTOM_PX;
    clear(nodes.list);
    if (!loaded) {
      nodes.list.appendChild(el(doc, 'p', { className: 'rp-note', data: { role: 'status' }, text: failed ? jt('remote.pwa.team.threadFailed', 'Could not load this thread.') : jt('remote.pwa.team.loading', 'Loading…') }));
      if (failed) {
        const retry = button(doc, { id: 'retry', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.retry', 'Try again') });
        retry.addEventListener('click', () => { failed = false; render(); void requestRead(); });
        nodes.list.appendChild(retry);
      }
      return;
    }
    for (const row of rows) {
      const node = messageNode(doc, row, jt);
      if (node) nodes.list.appendChild(node);
    }
    if (stick) body.scrollTop = body.scrollHeight;
    updateJumpPill();
  }

  async function deliver() {
    const composer = nodes.composer;
    const text = composer.control.value.trim();
    if (!text || sending || !connected() || !access()) return;
    const mine = mountToken;
    const here = () => alive && mine === mountToken;
    const submission = startSubmission(composer, draftKey(params), text, here);
    sending = true;
    composer.problem.textContent = '';
    syncSend();
    try {
      if (project()) {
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
      if (here()) void requestRead();
    } catch (error) {
      submission.failed();
      if (here()) composer.problem.textContent = teamProblem(error, jt);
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
    unsealDrafts();
    clear(host);
    access = createWriteAccess(state, params.team_id, params.can_write);
    const backButton = button(doc, {
      id: 'back-to-conversation', variant: 'ghost', size: 'sm', label: jt('remote.pwa.team.backToConversation', 'Back to the conversation'),
    });
    backButton.addEventListener('click', back);
    nodes.list = el(doc, 'div', { data: { role: 'messages' } });
    nodes.body = el(doc, 'div', { className: 'rp-body rp-chat' }, [el(doc, 'div', { className: 'rp-earlier' }, [backButton]), nodes.list]);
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
    const note = roomKind() === 'dm'
      ? el(doc, 'p', { className: 'rp-note rp-notice rp-team__dmnote', data: { role: 'dm-host-note' }, text: dmHostNote(jt) })
      : null;
    nodes.composer = buildComposer(doc, jt, jt('remote.pwa.team.replyInThread', 'Reply in the thread'), {
      note,
      onInput: syncSend,
      onSubmit: () => { void deliver(); },
    });
    nodes.composer.send.addEventListener('click', () => { void deliver(); });
    nodes.composerHost = el(doc, 'div', { data: { role: 'composer-host' } });
    container.appendChild(nodes.body);
    container.appendChild(nodes.jump);
    container.appendChild(nodes.composerHost);
    if (teamAccessible(state, params.team_id)) restoreDraft(nodes.composer, draftKey(params), syncSend);
    else forgetTeamDrafts(params.team_id);
    syncSend();
    const name = params.name || '';
    nav.setHeader({
      title: jt('remote.pwa.team.sideThread', 'Side thread'),
      sub: project() ? jt('remote.pwa.team.notSent', '{name} · not sent to Jenny', { name }) : name,
    });
    unsubscribe = state.subscribe(() => {
      if (!alive || !nodes.composer) return;
      if (!teamAccessible(state, params.team_id)) forgetTeamDrafts(params.team_id);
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
    if (container) clear(container);
    container = null;
    nodes = {};
  }

  return Object.freeze({ mount, unmount, onEvent });
}

module.exports = { createTeamThreadView };
