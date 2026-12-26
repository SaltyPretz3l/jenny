/* Team tab frame (row 201, OD-10 and C10.2), kept out of renderer-team-tab.js. A connected team gets one frame: the
 * column (switcher, search, lists), the header, banner, export and notice slots, made once per shown team. A channel
 * switch swaps the main pane only (the page roots after the notice slot: a channel's timeline and composer, a project
 * page or conversation, the Overview, the New message or New channel view) with its timeline, composer, writes, jumper,
 * thread and preview, so the search keeps its query and results, and the column its scroll and focus. The markup is
 * the tab view's own `frameHtml`, so a swapped pane is exactly what a fresh frame draws.
 *
 * `frame.key` is `teamId|channelId` (the pane shown), `frame.teamId` the team. A pane's callbacks act only while that
 * pane is still shown. `destroy({ clear })` ends the frame; `clear` (hiding the tab) also empties a project page or
 * conversation's region, so no hidden copy of its element ids stays in the document for the Board's conversation (C9.3).
 *
 * `createTabFrames(deps)`: the tab's modules and its controls (container(), live(), store(), chat(), render(),
 * viewModel(), timelineContext(), openSettings(), openThread(), openPreview, closePreview (row 221: a project
 * conversation's work panel and the Files column share the right-hand side, so `team:work-panel` closes Files),
 * showElsewhere(), startDirect(), closeNew(), channelUi).
 *
 * Row 223 Phase 3 (D2 A): after you ask @Jenny from a channel's main timeline, the thread under your message opens on your
 * screen only, once the post settles (renderer-team-channel-jenny.js `followAsk`); a pane that is no longer shown opens nothing.
 *
 * Row 221 (the list spec's C1, C6, C7): the frame puts the member's widths for this team on the shell and owns the drag
 * edges (the list's; the Files column's; a conversation's work panel's, made with its pane), and gives the search the
 * list's names for "Jump to". */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-list-rail'));
    return;
  }
  root.rendererTeamTabFrame = factory(root.rendererTeamListRail);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (rail) {
  'use strict';

  // The @Jenny module (resolved when used).
  const jenny = () => globalThis.rendererTeamChannelJenny || (typeof require === 'function' ? require('./renderer-team-channel-jenny') : null);
  // Row 272: My tickets (renderer-team-tickets-mine.js, resolved when used).
  const ticketsMine = () => globalThis.rendererTeamTicketsMine || (typeof require === 'function' ? require('./renderer-team-tickets-mine') : null);
  // Row 226: the channel box's controls (renderer-team-channel-controls.js, resolved when used): the composer reads the team's GPU list through it.
  const channelControls = () => globalThis.rendererTeamChannelControls || (typeof require === 'function' ? require('./renderer-team-channel-controls') : null);
  const channelFindApi = () => globalThis.rendererTeamChannelFind || (typeof require === 'function' ? (() => { try { return require('./renderer-team-channel-find'); } catch (_e) { return null; } })() : null);
  const PANE_PARTS = ['jumper', 'picker', 'project', 'panelGrip', 'overview', 'preview', 'thread', 'channelFind', 'composer', 'timeline', 'writes'];

  // Row 223 Phase 7 (C11): a search result of a Project Chat, a decision, the brief or a file arrives as a plain intent
  // (renderer-team-search-rows.js `intentOf`), not a channel message's match. It goes to the notify module's `request`
  // (the one door a conversation chip uses), which acts on `kind: 'conversation'`; `project` and `files` need its
  // `runIntent` to know them (the integrator's wiring).
  const INTENTS = new Set(['conversation', 'project', 'files']);
  const isIntent = (target) => Boolean(target && typeof target === 'object' && INTENTS.has(target.kind));
  function requestIntent(intent) {
    let notify = globalThis.rendererTeamNotify || null;
    if (!notify && typeof require === 'function') { try { notify = require('./renderer-team-notify'); } catch (_error) { notify = null; } }
    if (notify && typeof notify.request === 'function') notify.request(intent);
  }

  // The page roots after the notice slot: what a channel switch replaces.
  function paneNodes(main) {
    const kids = main ? [...main.children] : [];
    const at = kids.findIndex((el) => el.dataset && el.dataset.teamRegion === 'notice');
    return at < 0 ? [] : kids.slice(at + 1);
  }

  function createTabFrames(deps) {
    const { tabView, chatWrites, link, searches, timelines, composers, pickers, channelForm, overviewPage, exporting, glue, channels, rows, words } = deps;
    let frame = null;

    // A thread or preview screen goes with its pane (its thread's composer saves its draft first).
    function disposePane(own) {
      const live = deps.live();
      if (live.screen === 'thread' || live.screen === 'preview') live.screen = 'channel';
      for (const part of PANE_PARTS) {
        if (own[part]) own[part].dispose();
        own[part] = null;
      }
    }

    // The pane for `vm.channelId`: its markup (`swap`: in place of the shown pane's) and its parts.
    function mountPane(own, vm, key, swap) {
      if (swap) {
        const template = own.main.ownerDocument.createElement('template');
        template.innerHTML = tabView.frameHtml(vm);
        paneNodes(own.main).forEach((el) => el.remove());
        own.main.append(...paneNodes(template.content.querySelector('.team-main')));
      }
      const teamId = own.teamId;
      const q = (selector) => own.main.querySelector(selector);
      const shown = { teamId, channelId: vm.channelId, chat: deps.chat(), ctx: () => deps.timelineContext(teamId, vm.channelId) };
      const writes = chatWrites.createWrites({ teamId, onBusy: () => { if (here() && own.timeline) own.timeline.update({ type: 'busy' }); } });
      const here = () => frame === own && own.writes === writes; // this pane is still the one shown
      Object.assign(own, { key, shown, writes, openerId: '' });
      own.jumper = link.createJumper({ chat: shown.chat, teamId, channelId: vm.channelId, call: writes.call, timeline: () => (here() ? own.timeline : null),
        openThread: (message) => { if (!here()) return null; deps.openThread(message, message.id); return here() ? own.thread : null; },
        showScreen: (name) => { if (here() && deps.live().screen !== name) { deps.live().screen = name; deps.render(); } },
        holdEdit: () => Boolean(here() && own.timeline && own.timeline.backToEdit()), rowOf: rows.rowOf, elsewhere: (target) => deps.showElsewhere(teamId, target) });
      // Row 272: My tickets draws its own header in the project region, like a project page.
      if (vm.channelId === ticketsMine().PAGE) {
        own.project = ticketsMine().createPage({ root: q('[data-team-region="project"]'), teamId, team: () => deps.data().teams.find((t) => t.team_id === teamId), people: shown.ctx, showList: rail.showHtml(teamId) });
        return;
      }
      if (glue.isPage(vm.channelId)) {
        own.project = glue.mount(q('[data-team-region="project"]'), teamId, vm.channelId);
        // A conversation's work panel is a column of the conversation: its drag edge sits on that column's border.
        const conv = q('.team-conv--channel');
        if (conv) own.panelGrip = rail.sideGrip({ shell: own.shell, host: conv, teamId, column: () => (conv.hasAttribute('data-work') ? conv.querySelector('.team-turn-pop-host') : null) });
        return;
      }
      if (vm.channelId === channels.OVERVIEW) {
        own.overview = overviewPage.createOverview({ root: q('[data-team-region="overview"]'), teamId, store: deps.store(), viewNow: () => deps.viewModel(), openSettings: deps.openSettings, peopleRows: tabView.peopleRows });
        return;
      }
      if (channels.NEW === vm.channelId || channels.NEW_CHANNEL === vm.channelId) {
        own.picker = (vm.channelId === channels.NEW ? pickers.createPicker : channelForm.createForm)({ root: q('[data-team-region="picker"]'), ctx: shown.ctx,
          rows: () => (deps.chat().team(teamId) || {}).channels || [], lastSeen: rows.lastSeenText, onStart: (ids) => deps.startDirect(teamId, ids),
          create: (name, topic) => deps.channelUi.create(teamId, name, topic), onClose: () => deps.closeNew(teamId) });
        return;
      }
      const timelineRoot = q('[data-team-region="timeline"]');
      own.timeline = timelines.createTimeline({ ...shown, root: timelineRoot, writes, focusComposer: () => Boolean(here() && own.composer && own.composer.focus()),
        onReply: (message) => deps.openThread(message, message.id),
        onAfterPatch: () => { if (here() && own.channelFind) own.channelFind.refresh(); } });
      const findMod = deps.channelFind || channelFindApi();
      if (findMod && typeof findMod.createChannelFind === 'function' && timelineRoot) {
        const findHost = timelineRoot.ownerDocument.createElement('div');
        findHost.className = 'team-find-host';
        findHost.hidden = true;
        timelineRoot.prepend(findHost);
        own.channelFind = findMod.createChannelFind({
          mountEl: findHost,
          scrollEl: () => (here() ? [own.timeline && own.timeline.logRoot, own.thread && own.thread.logRoot].filter(Boolean) : []),
          onClose: (prev) => {
            if (prev && prev.isConnected && typeof prev.focus === 'function') { prev.focus({ preventScroll: true }); return; }
            const btn = own.regions.head && own.regions.head.querySelector('[data-team-tab-action="search"]');
            if (btn && typeof btn.focus === 'function') btn.focus({ preventScroll: true });
          },
        });
      }
      own.composer = composers.createComposer({ ...shown, root: q('[data-team-region="composer"]'), writes, onEditLast: () => own.timeline.editLast(), pool: () => channelControls().poolRead(teamId),
        onAsked: ({ entryId, messageId }) => jenny().followAsk({ chat: shown.chat, teamId, entryId, messageId,
          open: (id) => { if (here()) deps.openThread({ id, channel_id: vm.channelId, thread_root_id: null }, id); } }) });
    }

    // The whole frame for a team just shown (or shown again).
    function build(vm, key) {
      destroy();
      const container = deps.container();
      container.innerHTML = tabView.frameHtml(vm);
      const q = (selector) => container.querySelector(selector);
      const teamId = vm.team.team_id;
      const own = { teamId, key: '', shown: null, shell: q('.team-shell'), panel: q('nav.team-panel'), main: q('.team-main'), last: {}, search: null, openerId: '',
        regions: { panelHead: q('[data-team-region="panel-head"]'), lists: q('[data-team-region="lists"]'), head: q('[data-team-region="head"]'),
          banner: q('[data-team-region="banner"]'), notice: q('[data-team-region="notice"]') } };
      for (const part of PANE_PARTS) own[part] = null;
      frame = own;
      rail.applyWidths(own.shell, teamId);
      own.grips = [rail.listGrip(own.shell, teamId, own.panel),
        rail.sideGrip({ shell: own.shell, host: own.shell, teamId,
          column: () => (own.shell.dataset.preview === 'side' ? own.shell.querySelector('.team-preview')
            : own.shell.dataset.thread === 'side' ? own.shell.querySelector('aside.team-thread') : null) })];
      own.panel.after(own.grips[0].element); // reached right after the list it resizes
      exporting.tabLine().mount(q('[data-team-region="export"]'), teamId, () => (frame === own && own.timeline ? own.timeline.logRoot : null));
      own.shell.addEventListener('team:file-preview', deps.openPreview);
      own.shell.addEventListener('team:work-panel', deps.closePreview);
      mountPane(own, vm, key, false);
      own.search = searches.createSearch({ root: q('[data-team-region="search"]'), lists: own.regions.lists, panel: own.panel, ctx: () => own.shown.ctx(), teamId,
        call: (method, payload) => deps.store().call(method, { team_id: teamId, ...payload }),
        hostWords: () => { const team = deps.data().teams.find((t) => t.team_id === teamId); return team ? tabView.hostWords(team) || words.errorText({ reason: 'team_not_connected' }) : ''; },
        names: () => (frame === own ? tabView.jumpNames(deps.viewModel()) : []),
        onJump: (target) => { if (frame !== own) return; if (isIntent(target)) requestIntent(target); else if (own.jumper) own.jumper.jump(target); },
        onState: () => { void Promise.resolve().then(() => { if (frame === own) deps.render(); }); } });
      return own;
    }

    // The frame for this team and pane: kept when both are shown, the pane swapped for another page of the same team.
    function ensure(vm, key) {
      if (frame && frame.teamId === vm.team.team_id) {
        if (frame.key !== key) { disposePane(frame); mountPane(frame, vm, key, true); }
        return frame;
      }
      return build(vm, key);
    }

    function destroy({ clear = false } = {}) {
      const own = frame;
      if (!own) return null;
      frame = null;
      own.search.dispose();
      own.grips.forEach((grip) => grip.dispose());
      disposePane(own);
      own.shell.removeEventListener('team:file-preview', deps.openPreview);
      own.shell.removeEventListener('team:work-panel', deps.closePreview);
      const project = clear ? own.main.querySelector('[data-team-region="project"]') : null;
      if (project) project.textContent = '';
      return null;
    }

    return { ensure, destroy };
  }

  return { createTabFrames, paneNodes };
});
