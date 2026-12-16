/* Team tab controller (row 123, slice 1g-2; the team's channel since slice 2a-5a): shows one joined team in the
 * `#teamView` panel. The host state, the teams and the rosters come from the shared team store; the chat from the
 * chat store. This file keeps the tab's own state: which team is shown (kept for the session), the people set aside
 * from the join notice (for this run of the app), the open menus, the narrow-width screen, busy keys and one error
 * sentence per place.
 *
 * Drawing: a connected team gets one frame (row 201, OD-10: renderer-team-tab-frame.js; the column with its search, and the
 * header, banner, export and notice slots) whose main pane a channel switch swaps (the timeline and composer, a project
 * page or conversation, the Overview, the New message view; one set of writes per pane since slice 2a-5b). The column, the
 * header, the banner and the notice are rewritten only when their markup changed; the timeline patches itself by
 * message id; none of it replaces another region, so a push never resets scroll, selection or focus. A team behind a
 * gate is one whole-view state. Nothing destructive runs from here: Invite, Team settings and Join open Settings >
 * Team. The exceptions are the two answers a person can only give while locked out (Cancel request, Remove this
 * team) and the owner's Admit and Decline. While hidden it holds no listener and writes nothing. Loaded on the tab's
 * first activation.
 *
 * Threads (slice 2a-6a): one thread column per frame (renderer-team-thread.js), opened from a message's replies
 * button, Reply in thread or R, replaced when another opens (its draft saved first), closed by Close or Esc. The
 * focus goes back to the row that opened it, else to the channel composer. A lock, a `cleared` team, another team or
 * channel close it; a root the host no longer has closes it with one quiet line in the channel.
 * `data-screen="thread"` says a thread is open; under 720 px that is a third screen, and its Back closes the thread.
 * File previews (row 167, renderer-team-preview.js): `team:file-preview` from a file name or peek opens one column per
 * frame (`data-preview="side"`, `data-screen="preview"` under 720 px); it hides an open thread, never closes it, and
 * closing it shows that thread again. Opening a thread closes it; a frame change, a lock and `cleared` close it too.
 *
 * Search and jump: the column's search region (renderer-team-search.js) lives with the team's frame, so a channel switch
 * and a jump into another channel keep its query and results (C10.2); a team change, a lock and hiding end it; a
 * `cleared` team resets it. Ctrl+F anywhere in the view and the header's search button
 * focus its field (under 720 px on the list screen). Results and message-link chips jump through one jumper per
 * frame (renderer-team-link.js); a jump shows the channel screen, or the thread; a `cleared` team cancels a jump in
 * flight; a jump into another channel of the team shows that channel first.
 * Slice 2d: the shown channel per team (renderer-team-channels.js) keys the main pane; the New message view
 * (renderer-team-dm-picker.js) is a pane of its own whose Start shows the conversation chatDmOpen answers.
 * Slice 2a-6c: Export ends the team menu, its line fills the export slot; the tab runs palette and toast intents.
 * Slice 3-10: shared projects (renderer-team-project-tab.js): the project store is held while the tab is shown; the
 * column's Projects section, the project page and a shared conversation (frames keyed by `proj:` and `conv:`) follow
 * its changes only, so a chat push repaints no project view and a project push no timeline.
 * Row 168: with no team the view is the start page (renderer-team-start.js); the Overview (renderer-team-overview.js) is a
 * page of the column with a frame of its own (the pseudo id `channels.OVERVIEW`), where a solo owner's tab opens. Row 173: `channelUi` (channel-menu.js) holds the options menu, edits and delete dialog.
 * Row 175: the notify-level menu is renderer-team-tab-notify-menu.js; toasts, palette rows and links open a project conversation
 * through the intents' `openConversation` (renderer-team-project-tab.js). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shell/renderer-settings-team-strings'), require('./renderer-team-tab-view'), require('./renderer-team-store'),
      require('./renderer-team-chat-store'), require('./renderer-team-timeline'), require('./renderer-team-notice'), require('./renderer-team-message-row'),
      require('./renderer-team-chat-writes'), require('./renderer-team-composer'), require('./renderer-team-thread'), require('./renderer-team-search'), require('./renderer-team-link'),
      require('./renderer-team-channels'), require('./renderer-team-dm-picker'), require('./renderer-team-gpus'),
      require('./renderer-team-notify'), require('./renderer-team-export'), require('./renderer-team-tab-focus'), require('./renderer-team-project-tab'), require('./renderer-team-preview'), require('./renderer-team-start'), require('./renderer-team-overview'), require('./renderer-team-channel-form'), require('./renderer-team-channel-menu'), require('./renderer-team-tab-notify-menu'), require('./renderer-team-tab-frame'), require('./renderer-team-list-prefs'));
    return;
  }
  root.rendererTeamTab = factory(root.rendererSettingsTeamStrings, root.rendererTeamTabView, root.rendererTeamStore,
    root.rendererTeamChatStore, root.rendererTeamTimeline, root.rendererTeamNotice, root.rendererTeamMessageRow,
    root.rendererTeamChatWrites, root.rendererTeamComposer, root.rendererTeamThread, root.rendererTeamSearch, root.rendererTeamLink,
    root.rendererTeamChannels, root.rendererTeamDmPicker, root.rendererTeamGpus, root.rendererTeamNotify, root.rendererTeamExport, root.rendererTeamTabFocus,
    root.rendererTeamProjectTab, root.rendererTeamPreview, root.rendererTeamStart, root.rendererTeamOverview, root.rendererTeamChannelForm, root.rendererTeamChannelMenu, root.rendererTeamTabNotifyMenu, root.rendererTeamTabFrame, root.rendererTeamListPrefs);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, tabView, teamStore, chatStore, timelines, notices, rows, chatWrites, composers, threads, searches, link, channels, pickers, gpus, intents, exporting, focuser, projectTab, previews, startPage, overviewPage, channelForm, channelMenu, notifyMenus, tabFrames, listPrefs) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { SWITCH_ID, CONTROLS } = focuser;
  const CHANNEL = chatStore.CHANNEL_TEAM;

  // `owedFocus`: the control that had the keyboard focus when a redraw disabled it (see `restoreFocus`).
  const freshLive = () => ({ busy: new Set(), errors: {}, menuOpen: false, notifyOpen: false, owedFocus: null, screen: 'channel', noticeId: '', noticeIndex: 0, noticeErrorId: '', wholeHtml: null });

  // The team shown is remembered for the session, also while the tab is hidden; so are the people set aside.
  let selectedTeamId = '';
  let teamTurn = 0; // counts team switches: an answer asked before one writes nothing into the team shown (R13-F02)
  const asideByTeam = new Map();
  let live = freshLive();
  let container = null;
  let openSettings = null;
  let frame = null;
  let releases = [];
  let gpuPop = null; // the GPU row popover while the tab is shown (renderer-team-gpus.js)

  function store() { return teamStore.getTeamStore(); }
  function chat() { return chatStore.getChatStore(); }
  function data() { return store().snapshot(); }
  function alive(s) { return s === live && container !== null; }
  function menuApi() { return (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null; }
  function aside(teamId) { if (!asideByTeam.has(teamId)) asideByTeam.set(teamId, new Set()); return asideByTeam.get(teamId); }
  // A message this frame holds (the window, the thread, the results), for a chip's words.
  function heldMessage(teamId, id) {
    const own = frame && frame.shown.teamId === teamId ? frame : null;
    return chat().timeline(teamId, own ? own.shown.channelId : CHANNEL).list.find((m) => m.id === id) || (own && own.thread && own.thread.messageOf(id))
      || (own && own.search && own.search.messageOf(id)) || null;
  }

  // The teams this tab offers: a needs_repair row (a saved file that does not load) is only in Settings.
  const offered = (team) => Boolean(team) && team.state !== 'needs_repair';
  function offeredTeams() { return data().teams.filter(offered); }

  // The team a join just asked for, once it is listed (row 218, finding 9: it replaces the remembered one); else the
  // remembered team while it is still joined; else the team hosted here, else the first one.
  function selectedTeam() {
    const teams = offeredTeams();
    const preferred = typeof store().preferredTeam === 'function' ? store().preferredTeam() : '';
    if (preferred && teams.some((team) => team.team_id === preferred)) { selectedTeamId = preferred; store().preferTeam(''); }
    return teams.find((team) => team.team_id === selectedTeamId) || store().hostedTeam() || teams[0] || null;
  }

  // ---------------------------------------------------------------- people

  function rosterOf(team) { const own = team ? data().lists[team.team_id] || {} : {}; return own.roster ? own.roster.filter((m) => m.state === 'active') : null; }
  function presenceOf(team, roster) { return channels.withPresence(team ? (chat().team(team.team_id) || {}).members : null, roster); }

  // What a frame's timeline, actions, composer, thread and search read about its team and shown channel
  // (renderer-team-channels.js). A team that left the list reads as locked: no chat call for it.
  function timelineContext(teamId, channelId) {
    const team = data().teams.find((t) => t.team_id === teamId) || null;
    const state = team ? chat().team(teamId) : null;
    return channels.frameContext({ team, teamId, people: team ? presenceOf(team, rosterOf(team)) || rosterOf(team) || [] : [], loaded: Boolean(state && state.loaded),
      channelId, rows: state ? state.channels : [], pending: channels.awaited(teamId, channelId), heldMessage: (id) => heldMessage(teamId, id),
      projectNameOf: (id) => glue.projectNameOf(teamId, id), projectOf: (id) => glue.projectOf(teamId, id),
      conversationTitleOf: (id) => glue.conversationTitleOf(teamId, id), openConversation: (id, options) => glue.openConversation(teamId, id, null, options) });
  }

  // Slice 3-10: the tab's shared-project part (renderer-team-project-tab.js).
  const glue = projectTab.createProjectTab({ data, store, chat, words, teamStore, rows, rosterOf, timelineContext, selectedTeam, CHANNEL,
    tab: { container: () => container, frame: () => frame, live: () => live, turn: () => teamTurn, render: (options) => render(options), renderLists: () => renderLists() } });
  const channelUi = channelMenu.createChannelUi({ container: () => container, frame: () => frame, live: () => live, chat, team: selectedTeam, channels, show: (teamId, id) => showChannel(teamId, id),
    render: () => render(), exportChannel: (teamId, id) => startExport(teamId, 'one', id), syncHead: () => { if (frame) frame.last.head = tabView.headHtml(viewModel()); } });
  // Slice 6-7: the notice's model offers (renderer-team-notice.js), from the gate's model store, held here while shown. Row 201 H24:
  // a join request and an offer each have their own card in the notice slot, the join card first; one never hides the other.
  const modelStore = () => (globalThis.rendererTeamModelStore ? globalThis.rendererTeamModelStore.getModelStore() : null);
  const offers = notices.createOffers({ models: modelStore, openSettings: () => openSettings, render: () => render() });

  function viewModel() {
    const { host } = data();
    const teams = offeredTeams();
    const team = selectedTeam();
    const owned = store().ownedHostedTeam();
    let state = team ? team.state : 'stopped';
    if (!team && host && host.state === 'running' && host.team_id) state = 'lost_owner';
    const roster = rosterOf(team);
    overviewPage.applyDefault(team, roster); // a solo owner's tab opens on Overview, before the shown channel is read below
    const presence = presenceOf(team, roster);
    const waiting = team ? notices.askedOrder(store().waitingOf(team.team_id)) : [];
    const set = team ? aside(team.team_id) : new Set();
    const own = team ? data().lists[team.team_id] || {} : {};
    const listing = glue.listing(team, channels.listing({ team, chatState: team ? chat().team(team.team_id) : null, contextOf: (id) => timelineContext(team.team_id, id) }));
    const kept = listPrefs.read(team ? team.team_id : ''); // this member's own view of the list on this PC
    return {
      host, team, state, listFolds: kept.folds, listHidden: kept.hidden, teamCount: teams.length, projects: glue.columnView(team, listing.channelId),
      canAdmit: Boolean(team && owned && owned.team_id === team.team_id), waiting, waitingCount: team && owned && owned.team_id === team.team_id ? waiting.length : 0,
      hostedHere: store().isHostedHere(team), aside: waiting.filter((m) => set.has(m.member_id)), queue: waiting.filter((m) => !set.has(m.member_id)),
      people: roster, presence, channelName: (id) => (team && glue.projectNameOf(team.team_id, id)) || channels.channelName(id), ...listing,
      memberCount: presence ? presence.length : (roster ? roster.length : 0), gpus: gpus.viewOf(team, data().pools, presence || roster, data().sharing),
      lastSeen: (value) => rows.lastSeenText(value),
      rosterError: team && team.state === 'online' && own.rosterRead ? own.rosterRead.error : null, restart: startPage.restart(store()), forceLocal: store().forceLocal(),
      errors: live.errors, menuOpen: live.menuOpen, notifyOpen: live.notifyOpen, screen: live.screen, searching: Boolean(frame && frame.search && frame.search.active()), channelUi: channelUi.read(team, listing.channelId, listing.row),
      isBusy: (key) => live.busy.has(key), confirm: live.declineId ? 'decline:' + live.declineId : '',
    };
  }

  function noticeState(vm) {
    if (!vm.canAdmit) return { person: null };
    const { person, index } = notices.pick(vm.queue, live.noticeId, live.noticeIndex);
    live.noticeId = person ? person.member_id : '';
    live.noticeIndex = index;
    const error = person && live.noticeErrorId === person.member_id ? live.errors.notice : '';
    return { person, index, total: vm.queue.length, isBusy: vm.isBusy, error, declining: Boolean(person) && live.declineId === person.member_id };
  }

  // ------------------------------------------------------------- focus keys

  // The focus across redraws and the view's keys (renderer-team-tab-focus.js).
  const focus = focuser.createTabFocus({ container: () => container, live: () => live, frame: () => frame,
    openMenu: () => openMenu(), focusSearch: (from) => focusSearch(from), isNew: (id) => id === channels.NEW || id === channels.NEW_CHANNEL });
  const captureFocus = () => focus.capture();
  const restoreFocus = (state) => focus.restore(state);

  // ---------------------------------------------------------------- render

  // `change`: the chat change that closed the menu, carried into the render that follows (the thread column
  // lives on its records). The flags drop first, so the menu's own onHide renders nothing on its own.
  function closeMenus(restoreFocusTo, change = null) {
    const open = live.menuOpen || live.notifyOpen;
    live.menuOpen = false;
    live.notifyOpen = false;
    const menu = menuApi();
    if (menu && typeof menu.hide === 'function') menu.hide({ restoreFocus: restoreFocusTo });
    if (open) render({ change });
  }

  // The team's frame and its swappable main pane (renderer-team-tab-frame.js).
  const frames = tabFrames.createTabFrames({ tabView, chatWrites, link, searches, timelines, composers, pickers, channelForm, overviewPage, exporting, glue, channels, rows, words,
    channelUi, container: () => container, live: () => live, store, chat, data, render: () => render(), viewModel: () => viewModel(), timelineContext, openSettings: () => openSettings,
    openThread: (message, openerId) => openThread(message, openerId), openPreview, closePreview: () => closePreview(), showElsewhere, startDirect, closeNew });

  // Writes only what changed. A change to the region that holds an open menu's button, a team change, or a pane change
  // under the notify menu (its level is the shown channel's) closes the menu first; a presence or unread push only writes
  // the lists, so an open menu stays open with its focus (row 201 H23.2).
  function render({ keepMenu = false, change = null } = {}) {
    if (!container) return;
    const vm = viewModel();
    store().setShownTeam(vm.team ? vm.team.team_id : '');
    const focus = captureFocus();
    const page = startPage.phase(data());
    if (page || tabView.isWhole(vm)) {
      const html = page ? startPage.html(store(), page) : tabView.shellHtml(vm);
      if (frame || html !== live.wholeHtml) {
        if ((live.menuOpen || live.notifyOpen) && !keepMenu) { closeMenus(false, change); return; }
        frame = frames.destroy();
        container.innerHTML = html;
        live.wholeHtml = html;
        startPage.fill(container, () => render()); // the start page's typed text, back in its new fields; the server page's facts
      }
      restoreFocus(focus);
      return;
    }
    live.wholeHtml = null;
    const key = vm.team.team_id + '|' + vm.channelId;
    const next = { panelHead: tabView.panelHeadHtml(vm), lists: tabView.panelHtml(vm), head: tabView.headHtml(vm), banner: tabView.bannerHtml(vm), notice: notices.noticeHtml(noticeState(vm)) + offers.html(offeredTeams(), vm.team.team_id) };
    const anchor = live.menuOpen ? 'panelHead' : live.notifyOpen ? 'head' : '';
    if (frame && anchor && !keepMenu && (frame.teamId !== vm.team.team_id || next[anchor] !== frame.last[anchor] || (live.notifyOpen && frame.key !== key))) {
      closeMenus(false, change);
      return;
    }
    // A page switch in the same team swaps the main pane only: the column keeps its scroll, search and focus.
    frame = frames.ensure(vm, key);
    if (frame.preview && (frame.shown.ctx().locked || (change && change.type === 'cleared'))) closePreview({ render: false });
    if (frame.thread && (frame.shown.ctx().locked || (change && change.type === 'cleared'))) closeThread({ render: false });
    if (change && change.type === 'cleared') frame.jumper.cancel();
    // `live.screen`, not `vm.screen`: a close just above may have moved it.
    if (frame.shell.dataset.screen !== live.screen) frame.shell.dataset.screen = live.screen;
    if (vm.listHidden && frame.shell.dataset.list !== 'hidden') frame.shell.dataset.list = 'hidden'; else if (!vm.listHidden) delete frame.shell.dataset.list;
    if (frame.thread && frame.shell.dataset.thread !== 'side') frame.shell.dataset.thread = 'side';
    else if (!frame.thread && frame.shell.dataset.thread) delete frame.shell.dataset.thread;
    if (frame.shell.dataset.teamState !== vm.state) frame.shell.dataset.teamState = vm.state;
    for (const [name, html] of Object.entries(next)) {
      if (frame.last[name] === html) continue;
      frame.regions[name].innerHTML = html;
      frame.last[name] = html;
      if (name === 'lists') glue.afterWrite(frame.regions.lists);
    }
    // A project page or conversation draws member names: a roster change reaches it.
    if (frame.project && (!change || change.type === 'members' || change.type === 'team')) frame.project.update({ type: 'roster', team_id: vm.team.team_id });
    if (frame.overview && (!change || change.type !== 'typing')) frame.overview.update(vm);
    // Presence changes the people column only; typing the composer's line only.
    if (frame.timeline && (!change || (change.type !== 'presence' && change.type !== 'typing'))) frame.timeline.update(change || { type: 'team' });
    if (frame.composer) frame.composer.update();
    // The picker's list follows the people and the conversations, never a redraw of its own focus.
    if (frame.picker && change && ['team', 'members', 'presence', 'channels'].includes(change.type)) frame.picker.update();
    if (frame.thread) frame.thread.update(change || { type: 'team' });
    frame.search.update(change || { type: 'team' });
    restoreFocus(focus);
  }

  // Slice 3-10: a project list, activity or request change writes the column's lists (and the head when no menu is
  // open), so an open switcher or notify menu stays open.
  function renderLists() {
    if (!container || !frame) { render(); return; }
    const vm = viewModel();
    if (tabView.isWhole(vm) || frame.key !== vm.team.team_id + '|' + vm.channelId) { render(); return; }
    const focus = captureFocus();
    const next = { lists: tabView.panelHtml(vm), ...(live.menuOpen || live.notifyOpen ? {} : { head: tabView.headHtml(vm) }) };
    for (const [name, html] of Object.entries(next)) {
      if (frame.last[name] === html) continue;
      frame.regions[name].innerHTML = html;
      frame.last[name] = html;
      if (name === 'lists') glue.afterWrite(frame.regions.lists);
    }
    restoreFocus(focus);
  }

  // ---------------------------------------------------------------- threads

  // Threads are one level deep: a reply opens its root's thread. `openerId`: the channel row it came from
  // (null keeps the one already noted). The shown thread is focused again, not read again.
  function openThread(message, openerId) {
    if (!frame || !message) return;
    closePreview({ render: false });
    const rootId = message.thread_root_id || message.id;
    if (openerId) frame.openerId = openerId;
    live.screen = 'thread';
    if (frame.thread && frame.thread.rootId === rootId) { render(); frame.thread.focus(); return; }
    if (frame.thread) frame.thread.dispose(); // its composer saves its draft first
    frame.timeline.setNote('');
    const own = frame;
    frame.thread = threads.createThreadColumn({ ...frame.shown, rootId, shell: frame.shell, writes: frame.writes,
      onClose: () => { if (frame === own) closeThread(); },
      onGone: () => {
        if (frame !== own) return;
        closeThread();
        if (frame === own) frame.timeline.setNote(jt('team.thread.gone', 'That thread is no longer on the host.')); // the render may have replaced it
      },
      onReply: (next) => openThread(next, null) });
    render();
    if (frame === own && frame.thread) frame.thread.focus();
  }

  // The focus goes back to the row that opened the thread, else to the channel composer, when it was in the thread.
  function closeThread({ render: draw = true } = {}) {
    if (!frame || !frame.thread) return;
    const doc = container.ownerDocument;
    const had = frame.thread.root.contains(doc.activeElement);
    frame.thread.dispose();
    frame.thread = null;
    if (live.screen === 'thread') live.screen = 'channel';
    if (draw) render();
    if (!had || !frame) return;
    const row = rows.rowOf(frame.timeline.logRoot, frame.openerId);
    if (row) row.focus(); else frame.composer.focus();
  }

  // ------------------------------------------------------------ file previews

  // `team:file-preview` bubbles from a file name or peek in the channel or an open thread. The column is built once per frame.
  function openPreview(event) {
    if (!frame || !event.detail) return;
    const own = frame;
    if (!own.preview) {
      own.preview = previews.createPreview({ shell: own.shell, teamId: own.shown.teamId, ctx: own.shown.ctx, call: (method, payload) => store().call(method, payload),
        thread: () => (own.thread ? own.thread.root : null), onClose: () => { if (frame === own) closePreview(); } });
    }
    if (!own.preview.open(event.detail, event.target)) return;
    live.screen = 'preview';
    render();
  }

  // The focus goes back to the control that opened it (renderer-team-preview.js); the screen to the thread it covered, else the channel.
  function closePreview({ render: draw = true } = {}) {
    if (!frame || !frame.preview || !frame.preview.isOpen()) return;
    frame.preview.close();
    if (live.screen === 'preview') live.screen = frame.thread ? 'thread' : 'channel';
    if (draw) render();
  }

  // ---------------------------------------------------------------- actions

  // One call per key at a time; a failure shows its sentence in `place` and gives the control back. After
  // a success the key stays busy until the lists are read again, so the person answered cannot be answered twice.
  async function run(key, place, method, payload, refresh, memberId = '') {
    const s = live;
    if (s.busy.has(key)) return;
    s.busy.add(key);
    s.errors[place] = '';
    render();
    const answer = await store().call(method, payload);
    if (!alive(s)) return;
    if (!answer.ok) {
      s.busy.delete(key);
      s.errors[place] = words.errorText(answer.error || teamStore.NO_ANSWER);
      if (place === 'notice') s.noticeErrorId = memberId;
      render();
      return;
    }
    try { await (refresh === 'all' ? store().refreshAll() : store().refreshLists()); } finally {
      if (alive(s)) { s.busy.delete(key); render(); }
    }
  }

  // ------------------------------------------------------- direct messages

  // A row in the column, the New message view, a jump's target, or (`others` given) a conversation Start opened, its
  // composer focused: shown in this team (the frame follows). Closing the New message view focuses the composer too.
  function showChannel(teamId, channelId, others = null, from = null) {
    focus.newView.track(channels.shownOf(teamId), channelId, from); // the control that opened a New view gets the focus back on close
    overviewPage.decide(teamId); // a pick: the solo owner's default no longer applies to this team
    glue.leavePage(teamId);
    channels.select(teamId, channelId, others);
    live.screen = 'channel';
    render();
    if (others && frame && frame.composer) frame.composer.focus();
  }
  function closeNew(teamId) { channels.closeNew(teamId); render(); if (!focus.newView.close() && frame && frame.composer) frame.composer.focus(); }
  // A person's row in the column: their conversation when one is listed, else the one chatDmOpen answers (one request per person
  // at a time). The last person asked for wins, and only while the member is still on the page they asked from; a refusal is
  // one sentence in the head's note.
  async function messagePerson(teamId, memberId) {
    const s = live;
    s.asked = memberId;
    const have = tabView.directWith(viewModel(), memberId);
    if (have) { showChannel(teamId, have.channel_id); return; }
    const key = 'message:' + memberId;
    if (s.busy.has(key)) return;
    s.busy.add(key);
    const from = channels.shownOf(teamId);
    const wanted = () => alive(s) && s.asked === memberId && channels.shownOf(teamId) === from;
    const answer = await startDirect(teamId, [memberId], wanted);
    s.busy.delete(key);
    if (!answer.ok && wanted() && (selectedTeam() || {}).team_id === teamId) { s.errors.head = words.errorText(answer.error || teamStore.NO_ANSWER); render(); }
  }

  // The list's own view per team (renderer-team-list-prefs.js): hide, show, fold a section. The focus goes to the control that
  // undoes it (a project page or conversation draws "Show the list" in its own head: it is told first).
  function listAction(action, team, section) {
    const fold = action === 'section-fold';
    if (fold && !listPrefs.SECTIONS.includes(section)) return;
    listPrefs.write(team.team_id, fold ? { folds: { [section]: !listPrefs.read(team.team_id).folds[section] } } : { hidden: action === 'list-hide' });
    render();
    if (!fold) glue.listChanged(team.team_id, true);
    const again = frame && frame.shell.querySelector('[data-team-tab-action="' + (fold ? 'section-fold"][data-section="' + section : action === 'list-hide' ? 'list-show' : 'list-hide') + '"]');
    if (again) again.focus();
  }
  // Start: the conversation answered (new or existing) is shown while its New message view still is (closed, left or
  // another team shown meanwhile: nothing moves; its row still arrives in the list). A refusal is the picker's to say.
  // `still()`: whether the answer is still wanted (by default: while the New message view this request was sent from is shown).
  async function startDirect(teamId, ids, still = null) {
    const sent = focus.newView.session(); // closing and opening the view again is another session: its answer is not this one's
    const wanted = still || (() => channels.shownOf(teamId) === channels.NEW && focus.newView.session() === sent);
    const answer = await store().call('chatDmOpen', { team_id: teamId, member_ids: ids });
    const team = container ? selectedTeam() : null;
    if (answer.ok && team && team.team_id === teamId && wanted()) showChannel(teamId, answer.channel_id, ids);
    return answer;
  }
  // A search result or chip in #team, a channel, a project channel (OD-8) or a listed conversation of this team: that channel
  // first, then the jump there.
  function showElsewhere(teamId, target) {
    const state = chat().team(teamId);
    const id = target.channel_id;
    if (!state || !(id === CHANNEL || state.channels.some((c) => channels.isShowable(c) && c.channel_id === id))) return false;
    showChannel(teamId, id);
    if (frame && frame.shown.channelId === id) frame.jumper.jump(target);
    return true;
  }

  function selectTeam(teamId) {
    if (!container) return;
    const before = selectedTeam();
    if (before && before.team_id !== teamId) channels.closeNew(before.team_id);
    selectedTeamId = teamId;
    teamTurn += 1;
    live.errors = {};
    live.screen = 'channel';
    render();
  }

  // The switcher's menu: each team with its mention or unread mark, then Invite someone (owners), Team settings, Join.
  function openMenu() {
    const menu = menuApi();
    const current = selectedTeam();
    if (!menu || typeof menu.show !== 'function' || !current) return;
    live.menuOpen = true;
    render({ keepMenu: true });
    const anchor = container.querySelector('#' + SWITCH_ID);
    const s = live;
    const settings = () => { if (openSettings) openSettings('team'); };
    const mark = (team) => {
      const fact = tabView.teamFact(team, store().isHostedHere(team));
      const channels = (chat().team(team.team_id) || {}).channels || [];
      if (channels.some((c) => c.mention)) return jt('team.tab.menuMention', '{fact} · mentions you', { fact });
      if (channels.some((c) => c.unread > 0 || c.unread_capped)) return jt('team.tab.menuUnread', '{fact} · unread', { fact });
      return fact;
    };
    const items = offeredTeams().map((team) => ({ label: words.teamName(team), description: mark(team), checked: team.team_id === current.team_id,
      value: team.team_id, action: () => selectTeam(team.team_id) })).concat({ separator: true });
    if (current.role === 'owner') items.push({ label: jt('settings.team.invite.heading', 'Invite someone'), value: 'invite', action: settings });
    if (!gpus.viewOf(current, data().pools, null)) items.push({ label: jt('team.gpus.share', 'Share this PC’s GPU…'), value: 'share-gpu', action: () => gpus.openShareSettings(openSettings) });
    items.push({ label: jt('team.tab.teamSettings', 'Team settings'), value: 'settings', action: settings },
      { label: jt('team.tab.joinInvite', 'Join a team with an invite'), value: 'join-invite', action: settings },
      ...exporting.menuItems({ team: current, channelId: viewModel().channelId, onPick: (scope, id) => startExport(current.team_id, scope, id) }));
    menu.show({
      anchorEl: anchor, rootEl: anchor, restoreFocusTo: anchor, focusChecked: true, className: 'team-switch-menu',
      ariaLabel: jt('team.tab.switch', 'Switch team'), items,
      onHide: () => { if (alive(s) && s.menuOpen) { s.menuOpen = false; render(); } },
    });
  }

  // The shown channel's notification level menu (renderer-team-tab-notify-menu.js).
  const notifyMenu = notifyMenus.createNotifyMenu({ container: () => container, frame: () => frame, live: () => live, alive, selectedTeam, viewModel, chat,
    render: (options) => render(options), menuApi, words, teamStore, tabView });

  function noticeAction(action, memberId) {
    const vm = viewModel();
    if (!vm.canAdmit) return;
    if (action === 'later') {
      if (memberId) aside(vm.team.team_id).add(memberId);
    } else if (vm.queue.length > 1) {
      const step = action === 'prev' ? -1 : 1;
      const index = (live.noticeIndex + step + vm.queue.length) % vm.queue.length;
      live.noticeIndex = index;
      live.noticeId = vm.queue[index].member_id;
    }
    live.errors.notice = '';
    render();
  }

  // Ctrl+F and the header's search button. Under 720 px (Back is shown) the list screen comes first.
  function focusSearch(from) {
    if (!frame) return;
    if (viewModel().listHidden) listAction('list-show', selectedTeam()); // the search is in the list: a hidden list comes back
    const back = frame.regions.head.querySelector('.team-back');
    if ((!back || typeof back.checkVisibility !== 'function' || back.checkVisibility()) && live.screen !== 'list') { live.screen = 'list'; render(); }
    if (frame) frame.search.focus(from);
  }

  function onClick(event) {
    const chip = event.target && event.target.closest ? event.target.closest('.team-msglink') : null;
    if (chip && frame && frame.shell.contains(chip)) { frame.jumper.jump(link.chipTarget(chip)); return; }
    if ((frame && frame.overview && frame.overview.click(event)) || (frame && rows.sentClick(event, frame.teamId))) return; // the overview's links; a sent message's chips
    const target = event.target && event.target.closest ? event.target.closest(CONTROLS) : null;
    if (!target || target.disabled || !container.contains(target)) return;
    const { teamTabAction, teamAction, teamId, memberId, teamChannel, teamNotice } = target.dataset;
    const team = selectedTeam();
    if (teamChannel) { if (team) showChannel(team.team_id, teamChannel); return; }
    if ((team && channelUi.click(teamTabAction, target, team)) || startPage.action(teamTabAction, { store: store(), render: () => render(), target })) return;
    if (teamNotice) { if (!offers.action(teamNotice, target.dataset)) noticeAction(teamNotice, memberId); return; }
    if (teamAction === 'confirm-cancel' && live.declineId) { live.declineId = ''; render(); return; }
    if (teamAction === 'admit' || teamAction === 'decline' || teamAction === 'confirm-decline') {
      if (!team || !memberId) return;
      if (teamAction === 'decline') { live.declineId = memberId; render(); return; }
      live.declineId = '';
      const place = target.closest('[data-team-region="notice"]') ? 'notice' : 'wants';
      void run(teamAction + ':' + memberId, place, teamAction === 'admit' ? 'memberAdmit' : 'memberRevoke', { team_id: team.team_id, member_id: memberId }, 'lists', memberId);
      return;
    }
    switch (teamTabAction) {
      case 'switch': if (live.menuOpen) closeMenus(true); else openMenu(); return;
      case 'notify': if (live.notifyOpen) closeMenus(true); else notifyMenu.open(); return;
      case 'back': live.screen = 'list'; render(); return;
      case 'overview': if (team) showChannel(team.team_id, channels.OVERVIEW); return;
      case 'dm-new': if (team) { showChannel(team.team_id, channels.NEW, null, target); if (frame && frame.picker) frame.picker.focus(); } return;
      case 'dm-close': if (team) closeNew(team.team_id); return;
      case 'search': focusSearch(container.ownerDocument.activeElement); return;
      case 'list-hide': case 'list-show': case 'section-fold': if (team) listAction(teamTabAction, team, target.dataset.section); return;
      case 'person-message': if (team && memberId) void messagePerson(team.team_id, memberId); return;
      case 'gpu': if (gpuPop) gpuPop.toggle(target.dataset.teamGpu); return;
      case 'share-settings': gpus.openShareSettings(openSettings); return;
      case 'invite':
      case 'open-settings': if (openSettings) openSettings('team'); return;
      case 'cancel-request': if (teamId) void run('leave:' + teamId, 'state', 'leave', { team_id: teamId }, 'all'); return;
      case 'remove-team': if (teamId) void run('remove:' + teamId, 'state', 'removeTeam', { team_id: teamId }, 'all'); return;
      case 'start-server': { const named = startPage.restart(store()); if (named && !store().forceLocal()) void run('start-server', 'state', 'hostDeploy', named, 'all'); return; }
      default: if (team && teamTabAction) glue.action(teamTabAction, target, team);
    }
  }

  // ------------------------------------------------------------- lifecycle

  let holdChat = null;
  function onTeams() {
    if (holdChat) holdChat(); chat().sync(data().teams);
    glue.sync();
    render();
  }

  function onChat(change) {
    const team = selectedTeam();
    if (team && change && change.team_id && change.team_id !== team.team_id) return;
    // A Jenny stream frame (row 223 Phase 3, up to four a second): the shown channel's timeline and thread only, never a full pass.
    if (change && change.type === 'jenny') { if (frame && frame.shown.channelId === change.channel_id) { if (frame.timeline) frame.timeline.update(change); if (frame.thread) frame.thread.update(change); } return; }
    render(team && change && change.team_id === team.team_id ? { change } : {});
  }

  // One export at a time (renderer-team-export.js); the New message view exports #team. Row 201 C10.3: `id` is the target named;
  // without one, what the frame shows for this team (a project conversation by its page id), never a channel shown before it.
  // A project page has no conversation to export.
  function startExport(teamId, scope, id = frame && frame.shown.teamId === teamId ? frame.shown.channelId : channels.shownOf(teamId)) {
    if (scope === 'one' && String(id).startsWith('proj:')) return;
    void exporting.getExporter().start({ teamId, scope, channelId: channels.asChannel(id) });
  }

  // `quiet` (E50, no team data yet): nothing is asked of main and the chat push listener waits for the first team (`holdChat`).
  function showTeamTab({ container: next, openSettings: open, quiet = false } = {}) {
    if (!next || typeof next.querySelector !== 'function') return;
    openSettings = typeof open === 'function' ? open : null;
    if (next === container) return;
    if (container) hideTeamTab();
    container = next;
    for (const [type, handler] of [['click', onClick], ['keydown', focus.onKeydown], ['keydown', glue.onField], ['keydown', (event) => rows.sentKey(event, frame && frame.teamId)], ['input', glue.onField], ['input', startPage.onInput], ['keydown', channelUi.onKey], ['input', channelUi.onInput]]) {
      next.addEventListener(type, handler);
      releases.push(() => next.removeEventListener(type, handler));
    }
    holdChat = () => { if (!quiet || data().teams.length) { holdChat = null; releases.push(chat().use()); } }; holdChat();
    releases.push(store().use({ rosters: 'all' }), store().subscribe(onTeams), chat().subscribe(onChat), rows.onRefNames(() => render()), ...glue.hold(), () => store().setShownTeam(''), () => { holdChat = null; },
      () => exporting.tabLine().dispose(), () => offers.reset(), () => startPage.reset(), channelUi.dispose);
    const models = modelStore();
    if (models) releases.push(models.use(), models.subscribe((change) => { if (change && (change.type === 'state' || change.type === 'gone')) render(); }));
    gpuPop = gpus.mount(next, { viewNow: () => viewModel().gpus, subscribe: (fn) => store().subscribe(fn) }); releases.push(() => { gpuPop.release(); gpuPop = null; });
    chat().sync(data().teams);
    render();
    // Palette and toast intents attach once the tab has drawn, so one asked before it opened finds its frame.
    releases.push(intents.attachTab(intents.tabIntents({ selectTeam, selectedTeamId: () => selectedTeam()?.team_id, showChannel, frame: () => frame,
      focusSearch, teams: () => data().teams, offeredTeams, call: (m, p) => store().call(m, p), exportStart: startExport, openConversation: glue.openConversation, openProject: glue.openProject,
      headNote: (text) => { live.errors.head = text; render(); } })));
    if (!quiet) void store().refreshAll();
  }

  // Hiding drops the listeners, the store holds, the timeline and the page state; the markup stays as it was, except a project
  // page or conversation's, which is emptied so no hidden copy of its element ids is left for the Board (row 201 C9.3).
  function hideTeamTab() {
    if (!container) return;
    const menu = menuApi();
    const menuOpen = live.menuOpen || live.notifyOpen;
    container = null;
    if (menuOpen && menu && typeof menu.hide === 'function') menu.hide({ restoreFocus: false });
    frame = frames.destroy({ clear: true });
    channels.closeAllNew();
    releases.splice(0).forEach((fn) => { try { fn(); } catch (_error) { /* best effort */ } });
    live = freshLive();
  }

  return { showTeamTab, hideTeamTab };
});
