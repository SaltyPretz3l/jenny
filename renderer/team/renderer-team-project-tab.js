/* Team tab: the shared-project part of the tab controller (row 123, slice 3-10), kept out of renderer-team-tab.js.
 * It holds the project store while the tab is shown, puts the column's Projects section into the view model, keeps
 * the shown page (`proj:` or `conv:`) while what it shows is listed (a page just opened waits for its row), mounts
 * the page or conversation in a project frame, and routes the column's actions and the project store's changes:
 * a conversation's push goes to that conversation alone, a list, activity or request change writes the column's lists
 * only (an open menu stays open), a transfer or this project's rules move the page only. A conversation just created
 * mounts with the project id its create named, so its writer has the box before the list names it. Force local closes
 * a shown page (its timers stop with it).
 *
 * `createProjectTab({ data, store, chat, words, teamStore, rows, rosterOf, timelineContext, selectedTeam, CHANNEL, tab })`,
 * `tab`: { container(), frame(), live(), render(options), renderLists() }. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-list-rail'), require('./renderer-team-project-store'), require('./renderer-team-project-column'), require('./renderer-team-project-page'),
      require('./renderer-team-project-conversation'), require('./renderer-team-project-lifecycle'));
    return;
  }
  root.rendererTeamProjectTab = factory(root.rendererTeamListRail, root.rendererTeamProjectStore, root.rendererTeamProjectColumn, root.rendererTeamProjectPage, root.rendererTeamProjectConversation,
    root.rendererTeamProjectLifecycle);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (rail, projectStores, column, pages, conversations, lifecycle) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const COLUMN_CHANGES = new Set(['projects', 'activity', 'unjoined', 'requests']);
  const BORN_MAX = 8;
  const LIST_WAIT_MS = 10_000;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  function createProjectTab({ data, store, chat, words, teamStore, rows, rosterOf, timelineContext, selectedTeam, CHANNEL, tab, exportConversation = null, newSubChannel = null }) {
    const projects = () => projectStores.getProjectStore();
    const render = () => tab.render();
    const born = new Map(); // session id -> project id, for a conversation created here and not listed yet
    const creating = new Set(); // C23: teams with a conversationCreate out; both "New conversation" buttons are disabled meanwhile
    const forceLocalText = () => (typeof store().forceLocal === 'function' && store().forceLocal() ? words.forceLocalText() : '');
    const errorText = (error) => words.errorText(error || teamStore.NO_ANSWER);
    let modal = null;
    let modalDoc = null;
    let modalMeta = null;

    // A project channel's name (`chan_<project id>`); '' for any other channel.
    function projectNameOf(teamId, channelId) {
      const row = String(channelId).startsWith('chan_') ? projects().project(teamId, String(channelId).slice(5)) : null;
      return row ? column.clean(row.name) : '';
    }

    // Row 223 Phase 3: the project a project channel (`chan_<project_id>`) or sub-channel (`chan_psub_<project_id>_<16>`)
    // belongs to, as the composer, the header and the reply line need it; null for any other channel or an unlisted project.
    function projectOf(teamId, channelId) {
      const id = String(channelId);
      const match = /^chan_psub_(project_[A-Za-z0-9_-]{1,128})_[a-z2-7]{16}$/.exec(id) || /^chan_(project_[A-Za-z0-9_-]{1,128})$/.exec(id);
      const row = match ? projects().project(teamId, match[1]) : null;
      return row ? { id: row.id, name: column.clean(row.name), role: row.role || null, files: Boolean((projects().team(teamId) || {}).filesSupported) } : null;
    }

    // Whether a project page can be shown: the project is listed, or an owner's unjoined one.
    function projectListed(team, projectId) {
      const state = projects().team(team.team_id);
      return Boolean(projects().project(team.team_id, projectId) || (team.role === 'owner' && state && state.unjoined && state.unjoined.some((r) => r.project_id === projectId)));
    }
    // The page shown for this team while what it shows is listed; a page that is not drops back to the channel.
    function shownPage(team) {
      const page = team ? column.viewOf(team.team_id) : '';
      if (page && forceLocalText()) { column.show(team.team_id, ''); return ''; }
      const state = page ? projects().team(team.team_id) : null;
      if (!page || !state || !state.projects) return '';
      const id = column.idOf(page);
      const listed = page.startsWith(column.PROJECT) ? projectListed(team, id) : state.conversations.some((r) => r.session_id === id);
      if (listed) { column.settle(team.team_id, page); born.delete(id); }
      if (listed || column.isFresh(team.team_id, page)) return page;
      column.show(team.team_id, '');
      return '';
    }

    // Row 175 F16: the shown conversation is kept in the shown-channel preference (renderer-team-channels.js) and opened once per
    // app start, when the list is read and it is still listed; leaving it puts the channel back. Nothing is said when it is gone.
    const channelsModule = () => { if (globalThis.rendererTeamChannels) return globalThis.rendererTeamChannels; try { return require('./renderer-team-channels'); } catch (_error) { return null; } };
    const CONVERSATION = column.conversationPage('');
    const kept = new Map(); // team id -> the session id this tab kept
    function restore(team) {
      const state = team ? projects().team(team.team_id) : null;
      const channels = state && state.projects ? channelsModule() : null;
      const was = channels ? channels.takeConversation(team.team_id) : null;
      if (!was || column.viewOf(team.team_id)) return;
      if (state.conversations.some((r) => r.session_id === was.sessionId && r.project_id === was.projectId)) column.show(team.team_id, column.conversationPage(was.sessionId));
      else channels.forgetConversation(team.team_id);
    }
    function keep(team, page) {
      const channels = team ? channelsModule() : null;
      if (!channels) return;
      const sessionId = page.startsWith(CONVERSATION) ? column.idOf(page) : '';
      // Left for a channel or a project page (row 201 H22.4): the channel is what is kept again.
      if (!sessionId) { if (kept.delete(team.team_id)) channels.forgetConversation(team.team_id); return; }
      if (kept.get(team.team_id) === sessionId) return; // already kept: no walk over the list
      const projectId = (listedConversation(team.team_id, sessionId) || {}).project_id || born.get(sessionId);
      if (projectId) { kept.set(team.team_id, sessionId); channels.rememberConversation(team.team_id, projectId, sessionId); }
    }

    function listing(team, base) {
      restore(team);
      const page = shownPage(team);
      keep(team, page);
      return page ? { ...base, channelId: page, direct: null, notifyReady: false } : base;
    }

    // A project page or conversation draws "Show the list" in its own head: told when the list is hidden or shown, or
    // the approvals waiting in it change (after the current pass, since that is asked from inside the tab's draw; `now`
    // from a click, so the focus can go to the button).
    function listChanged(teamId, now = false) {
      const tell = () => { const frame = tab.frame(); if (frame && frame.project && frame.teamId === teamId) frame.project.update({ type: 'list', team_id: teamId }); };
      if (now) tell(); else void Promise.resolve().then(tell);
    }
    // The view of the Projects section. It also tells the rail how many approvals wait in the list (row 221 C2: the
    // dot on "Show the list"), so every head drawn after it has the number.
    function columnView(team, current) {
      const view = column.columnView({ team, state: team ? projects().team(team.team_id) : null, current: column.isPage(current) ? current : '',
        channelRows: team ? (chat().team(team.team_id) || {}).channels : [], errorText, making: Boolean(team) && creating.has(team.team_id) });
      if (team && rail.setWaiting(team.team_id, column.waitingIn(view))) listChanged(team.team_id);
      syncModal(team, view);
      return view;
    }

    function ctxOf(teamId) {
      const team = data().teams.find((t) => t.team_id === teamId) || { team_id: teamId, role: 'member', member_id: '' };
      const ctx = timelineContext(teamId, CHANNEL);
      const avatarOf = (id) => { const m = (ctx.people || []).find((x) => x.member_id === id); return m ? { icon: m.avatar_icon ?? null, color: m.avatar_color ?? null } : null; };
      return { team, roster: rosterOf(team) || [], nameOf: (id) => column.clean(ctx.nameOf(id), 64), avatarOf, timeText: (ms) => rows.timeText(ms), errorText };
    }

    function focusShown() {
      const frame = tab.frame();
      const target = frame && frame.project ? frame.project.focusTarget() : null;
      if (target) target.focus();
    }
    function showPage(teamId, page, fresh = false) { column.show(teamId, page, fresh); tab.live().screen = 'channel'; render(); focusShown(); }
    // Asked from inside a page's own draw (left, removed, deleted): after the current pass.
    function closePage(teamId, page) {
      void Promise.resolve().then(() => { if (tab.container() && column.viewOf(teamId) === page) { column.show(teamId, ''); render(); } });
    }

    function mount(region, teamId, page) {
      const id = column.idOf(page);
      const ctx = () => ({ ...ctxOf(teamId), fresh: () => column.isFresh(teamId, page), creating: () => creating.has(teamId), showList: rail.showHtml(teamId) });
      if (page.startsWith(column.PROJECT)) {
        return pages.createProjectPage({ root: region, teamId, projectId: id, store: projects(), ctx, onShow: (what) => void newConversation(teamId, what.newConversation),
          onClose: () => closePage(teamId, page) });
      }
      const row = ((projects().team(teamId) || { conversations: [] }).conversations || []).find((r) => r.session_id === id) || {};
      // Never with an empty project id: the role, the box and the rules all hang on it.
      const projectId = row.project_id || born.get(id) || '';
      if (!projectId) { closePage(teamId, page); return null; }
      region.dataset.projectId = projectId;
      return conversations.createConversation({ root: region, teamId, sessionId: id, projectId, store: projects(), ctx });
    }

    // Taken before a call: true afterwards while the same team is still shown in the same opening of the tab, with no
    // team switch between (a switch away and back counts). Only then may the answer write the shown team's head note,
    // screen, page or focus (R13-F02); its per-team parts (born, the re-read, the create field) do not need it.
    function shownNow(teamId) {
      const live = tab.live();
      const turn = tab.turn();
      return () => Boolean(tab.container()) && tab.live() === live && tab.turn() === turn && (selectedTeam() || {}).team_id === teamId;
    }

    // Both buttons are drawn from `creating`: the column's through its view, the page's through its ctx.
    function paintNew(teamId) {
      if (tab.container()) render();
      const frame = tab.frame();
      if (frame && frame.project && String(frame.key).startsWith(teamId + '|' + column.PROJECT)) frame.project.update({ type: 'roster', team_id: teamId });
    }
    async function newConversation(teamId, projectId) {
      if (creating.has(teamId)) return;
      creating.add(teamId);
      paintNew(teamId);
      try { await createIn(teamId, projectId); } finally { creating.delete(teamId); paintNew(teamId); }
    }
    async function createIn(teamId, projectId) {
      const still = shownNow(teamId);
      const answer = await projects().call('conversationCreate', { team_id: teamId, project_id: projectId });
      if (!tab.container()) return;
      if (answer.ok) {
        born.set(answer.session.session_id, projectId);
        while (born.size > BORN_MAX) born.delete(born.keys().next().value);
        projects().reread(teamId);
        if (still()) showPage(teamId, column.conversationPage(answer.session.session_id), true);
        return;
      }
      if (!still()) return;
      tab.live().errors.head = errorText(answer.error);
      render();
    }

    const closeModal = (restore = false, reason = 'close') => { if (modal) modal.close({ restore, reason }); modalMeta = null; };
    const focusModalField = (id) => modal?.mount()?.querySelector('[id="' + id + '"]')?.focus({ preventScroll: true });
    function focusAfterDelete(teamId, projectId, deletedId) {
      const root = tab.container();
      if (!root || (selectedTeam() || {}).team_id !== teamId) return null;
      const links = [...root.querySelectorAll('[data-team-project]')].filter((el) => el.dataset.teamProject === projectId)
        .flatMap((el) => [...el.querySelectorAll('[data-team-tab-action="conv-open"]')]);
      const at = links.findIndex((el) => el.dataset.sessionId === deletedId);
      const keep = (el) => el && el.dataset.sessionId !== deletedId && Boolean(listedConversation(teamId, el.dataset.sessionId));
      return (at >= 0 && (links.slice(at + 1).find(keep) || links.slice(0, at).reverse().find(keep))) || links.find(keep) || projectOpenerOf(projectId);
    }
    function restoreModalFocus(meta) {
      const root = tab.container();
      if (!root || !meta || (selectedTeam() || {}).team_id !== meta.teamId) return null;
      if (meta.kind === 'create') return root.querySelector('[data-team-tab-action="project-new"]');
      return listedConversation(meta.teamId, meta.sessionId) ? controlOf('conv-open', meta.sessionId) : focusAfterDelete(meta.teamId, meta.projectId, meta.sessionId);
    }
    const modalHandlers = {
      onCreate: (teamId) => void createProject(teamId),
      onRename: (teamId) => void renameConversation(teamId),
      onDelete: (teamId, sessionId) => void deleteConversation(teamId, sessionId),
      onClosed: () => { modalMeta = null; },
      restoreFocus: restoreModalFocus,
    };
    function syncModal(team, view) {
      const root = tab.container();
      if (!root) { closeModal(false, 'hidden'); return; }
      const built = column.modalSpec(view, modalHandlers);
      const prev = modalMeta;
      if (prev && (!team || team.team_id !== prev.teamId)) { column.clearIdle(prev.teamId); closeModal(false, 'team-switch'); }
      if (!built) {
        if (team && view && view.loaded) column.clearIdle(team.team_id);
        closeModal(Boolean(view && view.loaded && prev && team && team.team_id === prev.teamId), 'sync');
        return;
      }
      if (!modal) {
        const mod = teamModal();
        if (!mod || !root.ownerDocument) return;
        modalDoc = root.ownerDocument;
        modal = mod.createModalHost({ id: 'team-project-create', doc: () => tab.container()?.ownerDocument || modalDoc });
      }
      modalMeta = built.meta;
      modal.open(built.spec);
    }

    async function createProject(teamId) {
      const field = column.createOf(teamId);
      if (!field || field.busy) return;
      const checked = column.checkName(field.name);
      if (!checked.ok) { field.error = errorText({ reason: checked.reason }); render(); focusModalField(column.CREATE_ID); return; }
      field.busy = true;
      field.error = '';
      render();
      const still = shownNow(teamId);
      const answer = await projects().call('projectCreate', { team_id: teamId, name: checked.name });
      field.busy = false;
      if (!tab.container() || column.createOf(teamId) !== field) return;
      if (!answer.ok) { field.error = errorText(answer.error); render(); if (still()) focusModalField(column.CREATE_ID); return; }
      column.closeCreate(teamId);
      if (still()) closeModal(false, 'created');
      projects().note(teamId, answer.project_id, 'created');
      projects().reread(teamId);
      if (still()) showPage(teamId, column.projectPage(answer.project_id), true);
    }

    function action(name, target, team) {
      const teamId = team.team_id;
      const { projectId, sessionId } = target.dataset;
      switch (name) {
        case 'project-fold': column.toggle(teamId, team.member_id, projectId, Number(target.dataset.projectIndex) || 0); render(); return true;
        case 'project-open': showPage(teamId, column.projectPage(projectId)); return true;
        case 'conv-open': showPage(teamId, column.conversationPage(sessionId)); return true;
        case 'resolved-fold': column.toggleResolved(teamId, team.member_id, projectId); render(); focusFold(projectId); return true;
        case 'conv-new': void newConversation(teamId, projectId); return true;
        case 'project-new': column.clearIdle(teamId); column.openCreate(teamId); render(); return true;
        case 'conv-menu': if ((menuFor === sessionId || target.getAttribute('aria-expanded') === 'true') && menuApi()) menuApi().hide(); else openMenu(team, sessionId, { anchorEl: target }); return true;
        default: return false;
      }
    }

    // ---------------------------------------------- the conversation row's menu, rename and delete (row 169)

    const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;
    let menuFor = ''; // the session id or 'proj:<id>' whose menu is open
    const linkModule = () => {
      if (globalThis.rendererTeamLink) return globalThis.rendererTeamLink;
      try { return typeof require === 'function' ? require('./renderer-team-link') : null; } catch (_error) { return null; }
    };
    async function copyToClipboard(text) {
      if (!text) return false;
      const root = tab.container();
      const win = (root && root.ownerDocument && root.ownerDocument.defaultView) || (typeof window !== 'undefined' ? window : null);
      const clipboard = win && win.jennyShell && win.jennyShell.clipboard;
      try { return Boolean(clipboard && typeof clipboard.writeText === 'function') && (await clipboard.writeText(text), true); } catch (_error) { return false; }
    }
    const TEAM_ID_RE = /^team_[A-Za-z0-9_-]{1,64}$/;
    const SESSION_ID_RE = /^sess_[A-Za-z0-9_-]{1,123}$/;
    function conversationLink(teamId, sessionId) {
      if (!linkModule()) return '';
      return TEAM_ID_RE.test(String(teamId || '')) && SESSION_ID_RE.test(String(sessionId || '')) ? 'jenny-team:' + teamId + '/conv/' + sessionId : '';
    }
    function projectOpenerOf(projectId) {
      const root = tab.container();
      return root ? [...root.querySelectorAll('[data-team-tab-action="project-open"]')].find((el) => el.dataset.projectId === projectId) || null : null;
    }
    function startSubChannel(teamId, projectId) {
      if (typeof newSubChannel === 'function') { newSubChannel(teamId, projectId); return; }
      const root = tab.container();
      const btn = root ? [...root.querySelectorAll('[data-team-tab-action="psub-new"]')].find((el) => el.dataset.projectId === projectId && !el.disabled) : null;
      if (btn) btn.click();
    }
    // A control of one conversation row, by its action; session ids are host text, so they are compared, not put in a selector.
    function controlOf(name, sessionId) {
      const root = tab.container();
      return root ? [...root.querySelectorAll('[data-team-tab-action="' + name + '"]')].find((el) => el.dataset.sessionId === sessionId) || null : null;
    }
    // The Resolved row of a project (host ids are compared, not put in a selector); it is drawn again when it folds.
    function focusFold(projectId) {
      const root = tab.container();
      const el = root ? [...root.querySelectorAll('[data-team-tab-action="resolved-fold"]')].find((node) => node.dataset.projectId === projectId) : null;
      if (el) el.focus();
    }
    // Row 223 Phase 3: a listed Project Chat's title, for a channel's milestone row and its link; '' when not listed or untitled.
    function conversationTitleOf(teamId, sessionId) {
      const row = listedConversation(teamId, sessionId);
      return row ? column.clean(row.title) : '';
    }
    function listedConversation(teamId, sessionId) {
      const state = projects().team(teamId);
      return state && state.conversations ? state.conversations.find((r) => r.session_id === sessionId) || null : null;
    }
    // Rename opens the centered rename modal (selected); Delete opens the danger confirm modal (Cancel focused).
    function startRow(teamId, sessionId, conversation, rename) {
      column.clearIdle(teamId);
      column.openRow(teamId, sessionId, rename ? 'rename' : 'confirm', rename ? column.clean(conversation.title) : '');
      render();
    }
    function openMenu(team, sessionId, where, { fromRightClick = false } = {}) {
      const menu = menuApi();
      const teamId = team.team_id;
      if (!menu || !tab.container()) return;
      const noted = column.rowOf(teamId);
      if (noted && noted.mode === 'note') { column.closeRow(teamId); render(); }
      const conversation = listedConversation(teamId, sessionId);
      const project = conversation ? projects().project(teamId, conversation.project_id) : null;
      const button = controlOf('conv-menu', sessionId);
      const link = controlOf('conv-open', sessionId);
      if (!project || !button) return;
      const activity = (projects().team(teamId).activity || {})[sessionId];
      const title = column.clean(conversation.title) || jt('team.projects.untitled', 'Untitled conversation');
      // Row 223 Phase 7 (C10): Pin, Needs review and Resolve come before Rename.
      const status = lifecycle.menu({ row: conversation, role: project.role, owner: team.role === 'owner', teamRole: team.role })
        .map((item) => ({ label: item.label, description: item.description, disabled: item.disabled, action: () => void changeStatus(teamId, sessionId, item.change) }));
      const rowEntries = column.rowMenu({ role: project.role, owner: team.role === 'owner', running: Boolean(activity && activity.running), teamRole: team.role })
        .map((item) => ({ value: item.id, label: item.label, description: item.description, disabled: item.disabled, danger: item.danger,
          action: () => startRow(teamId, sessionId, conversation, item.id === 'rename') }));
      const renameEntry = rowEntries.find((e) => e.value === 'rename');
      const deleteEntry = rowEntries.find((e) => e.value === 'delete');
      const utilities = [{ value: 'copy-name', label: jt('team.projects.copyName', 'Copy name'), action: () => { void copyToClipboard(title); } }];
      const token = conversationLink(teamId, sessionId);
      if (token) utilities.push({ value: 'copy-link', label: jt('team.link.copyLabel', 'Copy link'), action: () => { void copyToClipboard(token); } });
      const doExport = typeof exportConversation === 'function' ? exportConversation : (tab && typeof tab.exportConversation === 'function' ? tab.exportConversation : null);
      if (doExport) utilities.push({ value: 'export', label: jt('team.channels.rowMenu.export', 'Export conversation…'), action: () => doExport(teamId, column.conversationPage(sessionId), sessionId) });
      const items = [...status, ...(renameEntry ? [renameEntry] : []), { separator: true }, ...utilities, ...(deleteEntry ? [{ separator: true }, deleteEntry] : [])];
      const restoreTarget = fromRightClick && link ? link : button;
      menuFor = sessionId;
      button.setAttribute('aria-expanded', 'true');
      menu.show({ ...where, rootEl: restoreTarget, items, ariaLabel: button.getAttribute('aria-label'), restoreFocusTo: restoreTarget, onHide: () => {
        if (menuFor === sessionId) menuFor = '';
        const againBtn = controlOf('conv-menu', sessionId);
        if (againBtn) againBtn.setAttribute('aria-expanded', 'false');
        const fallback = fromRightClick ? (controlOf('conv-open', sessionId) || againBtn) : againBtn;
        if (fallback && !restoreTarget.isConnected && fallback.ownerDocument.activeElement === fallback.ownerDocument.body) fallback.focus();
      } });
    }
    function openProjectMenu(team, projectId, where, opener) {
      const menu = menuApi();
      const teamId = team.team_id;
      const state = projects().team(teamId);
      const project = projects().project(teamId, projectId);
      if (!menu || !tab.container() || !state || !project) return false;
      const name = column.clean(project.name) || jt('team.projects.unnamed', 'A project');
      const deleting = Boolean(state.deleting && state.deleting.has(projectId));
      const writes = team.role !== 'read_only' && (project.role === 'admin' || project.role === 'writer' || project.role === 'owner');
      const liveSubs = ((chat().team(teamId) || {}).channels || []).filter((r) => r && r.kind === 'project_sub' && r.project_id === projectId && !r.archived).length;
      const chatWhy = deleting ? jt('team.projects.deletingReason', 'This project is being deleted.')
        : (!writes ? jt('team.projects.chatReaderReason', 'Only {project}’s writers and admins can start chats.', { project: name })
          : (creating.has(teamId) ? jt('team.projects.creatingConversation', 'A conversation is being created.') : ''));
      const subWhy = deleting ? jt('team.projects.deletingReason', 'This project is being deleted.')
        : (!writes ? jt('team.psub.readerReason', 'Only {project}’s writers and admins can add channels.', { project: name })
          : (liveSubs >= column.PSUB_MAX ? jt('settings.team.reason.psubCap', 'This project has 16 channels, the most it can have.') : ''));
      const ids = (state.projects || []).map((p) => p.id);
      const collapse = column.anyOpen(teamId, team.member_id, ids);
      const off = (why) => (why ? { disabled: true, description: why } : {});
      const items = [
        { value: 'conv-new', label: jt('team.projects.menuNewChat', 'New Project Chat'), ...off(chatWhy), action: () => { void newConversation(teamId, projectId); } },
        { value: 'psub-new', label: jt('team.projects.menuNewSub', 'New sub-channel'), ...off(subWhy), action: () => { startSubChannel(teamId, projectId); } },
        { value: 'project-home', label: jt('team.projects.menuHome', 'Open Project Home'), action: () => { void openProject(teamId, projectId, { view: 'home' }); } },
        { value: 'project-settings', label: jt('team.projects.menuSettings', 'Project Settings'), action: () => { void openProject(teamId, projectId, { view: 'settings' }); } },
        { separator: true },
        { value: 'copy-name', label: jt('team.projects.menuCopyName', 'Copy project name'), action: () => { void copyToClipboard(name); } },
        { value: 'toggle-all', label: collapse ? jt('team.projects.collapseAll', 'Collapse all projects') : jt('team.projects.expandAll', 'Expand all projects'),
          action: () => { column.setAllOpen(teamId, team.member_id, ids, !collapse); render(); } },
      ];
      const key = column.projectPage(projectId);
      const anchor = opener || projectOpenerOf(projectId);
      menuFor = key;
      menu.show({ ...where, rootEl: anchor, heading: name, items, ariaLabel: jt('team.projects.headerMenuLabel', 'Project options for {project}', { project: name }), restoreFocusTo: anchor, onHide: () => {
        if (menuFor === key) menuFor = '';
        const again = projectOpenerOf(projectId);
        if (again && anchor && !anchor.isConnected && again.ownerDocument.activeElement === again.ownerDocument.body) again.focus();
      } });
      return true;
    }
    // Right-click on a conversation row or project header. The keyboard's own contextmenu event (not button 2) after the key opened the menu is the same ask.
    function onContextMenu(event) {
      const team = tab.container() ? selectedTeam() : null;
      const target = event.target && event.target.closest ? event.target : null;
      if (!team || !target || target.closest('input, textarea')) return;
      const row = target.closest('[data-conv-row]');
      if (row) {
        if (event.button !== 2 && menuFor === row.dataset.convRow) { event.preventDefault(); return; }
        event.preventDefault();
        openMenu(team, row.dataset.convRow, { anchorX: event.clientX, anchorY: event.clientY }, { fromRightClick: event.button === 2 });
        return;
      }
      const proj = target.closest('[data-team-tab-action="project-open"]');
      if (proj && proj.dataset.projectId && proj.dataset.projectUnjoined !== 'true') {
        const key = column.projectPage(proj.dataset.projectId);
        if (event.button !== 2 && menuFor === key) { event.preventDefault(); return; }
        if (openProjectMenu(team, proj.dataset.projectId, { anchorX: event.clientX, anchorY: event.clientY }, proj)) event.preventDefault();
      }
    }
    function onMenuKey(event, team) {
      if (!event.target || !event.target.closest || event.target.closest('input, textarea') || !((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu')) return false;
      const row = event.target.closest('[data-conv-row]');
      if (row) {
        event.preventDefault();
        const button = controlOf('conv-menu', row.dataset.convRow);
        if (button) openMenu(team, row.dataset.convRow, { anchorEl: button });
        return true;
      }
      const proj = event.target.closest('[data-team-tab-action="project-open"]');
      if (proj && proj.dataset.projectId && proj.dataset.projectUnjoined !== 'true') {
        if (openProjectMenu(team, proj.dataset.projectId, { anchorEl: proj }, proj)) { event.preventDefault(); return true; }
      }
      return false;
    }
    async function renameConversation(teamId) {
      const state = column.rowOf(teamId);
      if (!state || state.mode !== 'rename' || state.busy) return;
      const { sessionId } = state;
      const title = state.value.trim();
      const listed = listedConversation(teamId, sessionId);
      if (!title || !listed || title === column.clean(listed.title)) { column.closeRow(teamId); closeModal(true, 'save-noop'); return; }
      Object.assign(state, { busy: true, note: '' });
      render();
      const still = shownNow(teamId);
      const answer = await projects().call('conversationRename', { team_id: teamId, session_id: sessionId, title });
      if (!tab.container()) return;
      if (answer.ok) projects().reread(teamId);
      if (column.rowOf(teamId) !== state) return;
      if (answer.ok) { column.closeRow(teamId); if (still()) closeModal(true, 'saved'); else render(); return; }
      Object.assign(state, { busy: false, note: errorText(answer.error) });
      render();
      if (still()) focusModalField(column.RENAME_ID);
    }

    // Pin, Needs review, Resolve and their undoing: one call with only the field it changes. The row is not patched: the list
    // is read again and the rows follow it. A refusal, or a host without the operation (`unsupported_operation`), is the
    // store's sentence under the row, as the other menu actions say theirs; the row stays as it was.
    const changing = new Set(); // session ids with a status call out
    async function changeStatus(teamId, sessionId, change) {
      const listed = listedConversation(teamId, sessionId);
      if (!listed || changing.has(sessionId)) return;
      changing.add(sessionId);
      let answer;
      try { answer = await projects().call('conversationStatus', { team_id: teamId, project_id: listed.project_id, session_id: sessionId, ...change }); } finally { changing.delete(sessionId); }
      if (!tab.container()) return;
      if (answer && answer.ok) { projects().reread(teamId); return; }
      column.openRow(teamId, sessionId, 'note');
      column.rowOf(teamId).note = errorText(answer && answer.error);
      render();
    }

    async function deleteConversation(teamId, sessionId) {
      const state = column.rowOf(teamId);
      if (!state || state.sessionId !== sessionId || state.mode !== 'confirm' || state.busy) return;
      const listed = listedConversation(teamId, sessionId);
      const project = listed && projects().project(teamId, listed.project_id);
      const team = selectedTeam();
      const running = Boolean(projects().team(teamId)?.activity?.[sessionId]?.running);
      if (!project || team?.team_id !== teamId || column.rowMenu({ role: project.role, owner: team.role === 'owner', running, teamRole: team.role })[1].disabled) {
        column.closeRow(teamId); render(); return;
      }
      Object.assign(state, { busy: true, note: '' });
      render();
      const still = shownNow(teamId);
      const answer = await projects().call('conversationDelete', { team_id: teamId, session_id: sessionId });
      if (!tab.container()) return;
      const mine = column.rowOf(teamId) === state;
      if (answer.ok) {
        if (mine) column.closeRow(teamId);
        if (still()) closeModal(false, 'deleted');
        projects().reread(teamId);
        if (column.viewOf(teamId) === column.conversationPage(sessionId)) column.show(teamId, '');
        render();
        const next = still() ? focusAfterDelete(teamId, listed.project_id, sessionId) : null;
        if (next) next.focus();
        return;
      }
      if (!mine) return;
      Object.assign(state, { busy: false, note: errorText(answer.error) });
      render();
    }

    const onField = (event) => {
      const team = tab.container() ? selectedTeam() : null;
      if (team && event.target && event.type === 'keydown') onMenuKey(event, team);
    };

    // Row 175 F1: a toast, a palette row or a link asks for a conversation from outside the tab (renderer-team-notify.js).
    // The team is selected first (the intent does it). A list not read yet is waited for (at most LIST_WAIT_MS); then the
    // conversation opens if it is listed. Answers true when it was shown, false when it is no longer listed.
    function whenListed(teamId) {
      const read = () => { const state = projects().team(teamId); return !state || Boolean(state.projects || state.error); };
      if (read()) return Promise.resolve();
      return new Promise((resolve) => {
        let off = () => {};
        const done = () => { clearTimeout(timer); off(); resolve(); };
        const timer = setTimeout(done, LIST_WAIT_MS);
        off = projects().subscribe((change) => { if (change && change.team_id === teamId && (change.type === 'projects' || change.type === 'gone')) done(); });
      });
    }
    // Row 223 Phase 7 (C13): `landing` ({ messageId?, panel?, scope? }) is handed to the conversation shown: it loads back to the
    // message and tints it, or opens its Changes tab on the project scope.
    // `options.projectId`: the chat was made here a moment ago (Continue in Project Chat) and the list does not hold it yet. It is shown
    // at once as a fresh page, like a New conversation, and the list is read again; it settles when the list names it.
    async function openConversation(teamId, sessionId, landing = null, options = null) {
      await whenListed(teamId);
      if (!tab.container()) return false;
      if (!listedConversation(teamId, sessionId)) {
        const projectId = options && typeof options.projectId === 'string' && projects().project(teamId, options.projectId) ? options.projectId : '';
        if (!projectId || (selectedTeam() || {}).team_id !== teamId) return false;
        born.set(sessionId, projectId);
        while (born.size > BORN_MAX) born.delete(born.keys().next().value);
        projects().reread(teamId);
        showPage(teamId, column.conversationPage(sessionId), true);
        return true;
      }
      showPage(teamId, column.conversationPage(sessionId));
      const frame = tab.frame();
      if (landing && frame && frame.project && typeof frame.project.land === 'function' && frame.key === teamId + '|' + column.conversationPage(sessionId)) void frame.project.land(landing);
      return true;
    }
    // A project's page for an intent: shown, then `place` ({ view, section, decisionId }) opened on it. Answers { name } (the project's
    // clean name, '' for an unjoined one), or null when the project is no longer listed.
    async function openProject(teamId, projectId, place = null) {
      await whenListed(teamId);
      const team = data().teams.find((t) => t.team_id === teamId);
      if (!tab.container() || !team || !projectListed(team, projectId)) return null;
      showPage(teamId, column.projectPage(projectId));
      const frame = tab.frame();
      if (place && frame && frame.project && frame.key === teamId + '|' + column.projectPage(projectId)) frame.project.open(place);
      const row = projects().project(teamId, projectId);
      return { name: row ? column.clean(row.name) : '' };
    }

    function onProjects(change) {
      if (!tab.container() || !change) return;
      if (change.type === 'gone') column.forgetTeam(change.team_id);
      const team = selectedTeam();
      if (!team || change.team_id !== team.team_id) return;
      const frame = tab.frame();
      if (change.type === 'conversation') {
        if (frame && frame.project && frame.project.push && frame.key === team.team_id + '|' + column.conversationPage(change.session_id)) frame.project.push(change.push);
        return;
      }
      if (change.type === 'projects') {
        const state = projects().team(team.team_id);
        if (state && state.projects) column.pruneFolds(team.team_id, team.member_id, state.projects.map((row) => row.id));
      }
      if (frame && frame.project) frame.project.update(change);
      if (change.type === 'gone') render();
      else if (COLUMN_CHANGES.has(change.type)) tab.renderLists();
    }

    return {
      projectNameOf, projectOf, conversationTitleOf, listing, columnView, listChanged, mount, action, onField, openConversation, openProject, isPage: column.isPage, afterWrite: column.afterWrite,
      leavePage: (teamId) => column.show(teamId, ''),
      sync: () => projects().sync(data().teams),
      hold: () => {
        const root = tab.container();
        if (root) root.addEventListener('contextmenu', onContextMenu);
        return [projects().use(), projects().subscribe(onProjects), ...(root ? [() => root.removeEventListener('contextmenu', onContextMenu)] : []),
          () => {
            if (menuFor) { menuFor = ''; menuApi()?.hide?.({ restoreFocus: false }); }
            if (modalMeta) column.clearIdle(modalMeta.teamId);
            modalMeta = null;
            if (modal) { modal.dispose(); modal = null; }
          }];
      },
    };
  }

  return { createProjectTab };
});
