/* renderer/shell/renderer-command-palette-providers.js — UMD
 *
 * Owns every result source for the ⌘K / Ctrl+K palette and the scope table that
 * decides which groups a scope shows.
 *
 * snapshot() is called ONCE per open(), not per keystroke: nothing any provider
 * reads can change while the palette is up (it closes before running an item).
 *
 * Absent-safe throughout: a missing callback, a missing globalThis seam, or a
 * throwing provider yields [] for that source rather than breaking the palette.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererCommandPaletteProviders = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  /* ── Scopes ──
     `groups: null` means "every group". Tab cycles this list in order; the
     prefix characters below jump straight to one. */
  const SCOPES = [
    { id: 'all', label: '', groups: null },
    { id: 'chats', label: jt('commandPalette.scopes.chats', 'Chats'), groups: ['Sessions'] },
    {
      id: 'commands',
      label: jt('commandPalette.scopes.commands', 'Commands'),
      groups: ['Undo', 'Navigate', 'Actions', 'Workspace', 'Skills', jt('commandPalette.groups.slashCommands', 'Slash commands'), 'Help'],
    },
    { id: 'settings', label: jt('commandPalette.scopes.settings', 'Settings'), groups: ['Settings'] },
  ];

  const SCOPE_PREFIXES = { '#': 'chats', '>': 'commands', '@': 'settings' };

  // Empty-query display order. Also the group order for the grouped view.
  const GROUP_ORDER = [
    'Undo', 'Navigate', 'Team', 'Actions', 'Workspace', 'Sessions', 'Settings', 'Skills', jt('commandPalette.groups.slashCommands', 'Slash commands'), 'Help',
  ];

  // Row type word shown on the trailing edge. Sentence case, singular.
  const GROUP_TAGS = {
    Undo: 'Undo',
    Navigate: 'View',
    Team: 'Action', // team rows set their own word: Channel, Direct, Person, Action
    Actions: 'Action',
    Workspace: 'Command',
    Sessions: 'Chat',
    Settings: 'Setting',
    Skills: 'Skill',
    'Slash commands': 'Slash',
    Help: 'Help',
  };

  const GROUP_ICONS = {
    Undo: 'undo',
    Navigate: 'arrow',
    Team: 'chat',
    Actions: 'action',
    Workspace: 'code',
    Sessions: 'chat',
    Settings: 'gear',
    Skills: 'action',
    'Slash commands': 'slash',
    Help: 'help',
  };
  GROUP_TAGS[jt('commandPalette.groups.slashCommands', 'Slash commands')] = GROUP_TAGS['Slash commands']; GROUP_ICONS[jt('commandPalette.groups.slashCommands', 'Slash commands')] = GROUP_ICONS['Slash commands'];

  function groupOrder(groupName) {
    const index = GROUP_ORDER.indexOf(groupName);
    return index < 0 ? GROUP_ORDER.length : index;
  }

  // A row may also name the scopes it belongs to (`scopes`): team channels and conversations are in Chats.
  function scopeAllows(scope, groupName, item) {
    if (!scope || !scope.groups) return true;
    return scope.groups.indexOf(groupName) !== -1 || Boolean(item && Array.isArray(item.scopes) && item.scopes.indexOf(scope.id) !== -1);
  }

  function decorate(item) {
    const group = item.group || 'Actions';
    return Object.assign({}, item, {
      group,
      tag: item.tag || GROUP_TAGS[group] || '',
      icon: item.icon || GROUP_ICONS[group] || 'action',
    });
  }

  function safeList(fn) {
    try {
      const value = fn();
      return Array.isArray(value) ? value : [];
    } catch (_err) {
      return [];
    }
  }

  function createPaletteProviders(deps) {
    const {
      state = {},
      callbacks = {},
      globalRef = (typeof globalThis !== 'undefined' ? globalThis : {}),
    } = deps || {};

    const {
      setActiveView = function noop() {},
      focusDestinationView = function noop() {},
      activateWorkspaceSession = async function noop() {},
      listSlashCommands = function noop() { return []; },
      tryExecuteSlashCommand = function noop() { return false; },
      insertSlashCommand = function noop() { return false; },
      clickNewChat = function noop() {},
      focusConversationSearch = function noop() {},
      searchMessages = function noop() {},
      toggleSidebarCollapsed = function noop() {},
      togglePinActiveSession = function noop() {},
      toggleArchiveActiveSession = function noop() {},
      toggleArchivedView = function noop() {},
      sweepEmptyChats = function noop() {},
      listPendingUndos = function noop() { return []; },
      getIdeCommandItems = function noop() { return []; },
      openKeyboardShortcuts = function noop() {},
      openSettingsSection = function noop() {},
      ensureSettingsPage = function noop() {},
      showToastMessage = null,
      getProjectSwitcher = null,
    } = callbacks;

    // Built once on first use, then reused: the settings index is derived from
    // the static section registry + field-copy map, neither of which changes
    // at runtime (see renderer-settings-search.js's own header).
    let settingsIndexCache = null;

    // Every palette navigation must pair setActiveView with the UIUX-020 focus
    // landing; building the pair here means one can't drift from the other.
    function navigateTo(viewId) {
      return () => { setActiveView(viewId); focusDestinationView(viewId); };
    }

    function getNavigateItems() {
      return [
        { id: 'nav:home', group: 'Navigate', label: jt('commandPalette.navigation.home', 'Home'), description: jt('commandPalette.navigation.homeDescription', 'Companion home view'), hint: jt('commandPalette.navigation.homeHint', 'Ctrl 1'), run: navigateTo('home') },
        { id: 'nav:chat', group: 'Navigate', label: jt('commandPalette.navigation.chat', 'Chat'), description: jt('commandPalette.navigation.chatDescription', 'Active conversation'), hint: jt('commandPalette.navigation.chatHint', 'Ctrl 2'), run: navigateTo('chat') },
        { id: 'nav:ide', group: 'Navigate', label: jt('commandPalette.navigation.workspace', 'Workspace'), description: jt('commandPalette.navigation.workspaceDescription', 'File editor and Jenny change review'), hint: jt('commandPalette.navigation.workspaceHint', 'Ctrl 3'), run: navigateTo('ide') },
        { id: 'nav:logs', group: 'Navigate', label: jt('commandPalette.navigation.logs', 'Logs'), description: jt('commandPalette.navigation.logsDescription', 'Client and backend logs'), hint: jt('commandPalette.navigation.logsHint', 'Ctrl 4'), run: navigateTo('logs') },
        { id: 'nav:settings', group: 'Navigate', label: jt('commandPalette.navigation.settings', 'Settings'), description: jt('commandPalette.navigation.settingsDescription', 'Models, personality, features'), hint: jt('commandPalette.navigation.settingsHint', 'Ctrl 5'), run: navigateTo('settings') },
      ];
    }

    function getActionItems() {
      const items = [
        { id: 'action:new-chat', group: 'Actions', label: jt('commandPalette.actions.newChat', 'New chat'), description: jt('commandPalette.actions.newChatDescription', 'Start a fresh session'), hint: null, run: () => { try { clickNewChat(); } catch (_err) { /* noop */ } } },
        { id: 'action:search-recents', group: 'Actions', label: jt('commandPalette.actions.searchRecentChats', 'Search recent chats'), description: jt('commandPalette.actions.searchRecentChatsDescription', 'Focus the sidebar search input'), hint: null, run: () => { try { focusConversationSearch(); } catch (_err) { /* noop */ } } },
        { id: 'action:workspace', group: 'Actions', label: jt('commandPalette.actions.openWorkspace', 'Open workspace'), description: jt('commandPalette.actions.openWorkspaceDescription', 'Jump to the Workspace editor'), hint: null, run: navigateTo('ide') },
        { id: 'action:toggle-sidebar', group: 'Actions', label: jt('commandPalette.actions.toggleSidebar', 'Toggle sidebar'), description: jt('commandPalette.actions.toggleSidebarDescription', 'Collapse or expand the sidebar rail'), hint: null, run: () => { try { toggleSidebarCollapsed(); } catch (_err) { /* noop */ } } },
      ];
      // Row 257 (2E): shown greyed with its reason when no foreground helper of this chat can be moved, never hidden.
      const promoter = globalRef.rendererSubagentPromoteShortcut;
      const canBackground = (promoter?.eligibleFor?.({ controls: globalRef.rendererSubagentControls, sessionId: state.currentSessionId }) || []).length > 0;
      items.push({
        id: 'action:background-helper', group: 'Actions', label: jt('commandPalette.actions.backgroundHelper', 'Background running helper'),
        description: jt('commandPalette.actions.backgroundHelperDescription', 'Keep a running helper going while Jenny continues'), hint: null,
        disabled: !canBackground, unavailableReason: jt('commandPalette.actions.backgroundHelperUnavailable', 'No helper in this chat is running in the foreground.'),
        run: () => { try { promoter?.runPalette?.({ documentRef: globalRef.document, state }); } catch (_err) { /* noop */ } },
      });
      if(state.features?.featureFlags?.activity_monitor === true) items.push({id:'action:activity',group:'Actions',
        label:jt('activity.open','Open Activity'),description:jt('activity.title','Activity'),run:()=>{
          if(state.ui?.activeView === 'ide')globalRef.document?.querySelector('[data-wb-tab="activity"], [data-wb-strip="activity"]')?.click();
          else {setActiveView('chat');const button=globalRef.document?.querySelector('[data-activity-open]');if(button?.getAttribute('aria-pressed')!=='true')button?.click();}
        }});
      // Labels resolve against live state at snapshot time, so Pin/Unpin and
      // Archive/Unarchive stay truthful for the session the palette opened over.
      const sessions = Array.isArray(state.sessions) ? state.sessions : [];
      const currentSession = sessions.find((session) => session && session.id === state.currentSessionId) || null;
      if (currentSession) {
        items.push({
          id: 'action:pin-session',
          group: 'Actions',
          label: currentSession.pinned === true ? jt('commandPalette.actions.unpinCurrentChat', 'Unpin current chat') : jt('commandPalette.actions.pinCurrentChat', 'Pin current chat'),
          description: currentSession.pinned === true ? jt('commandPalette.actions.unpinCurrentChatDescription', 'Drop the active chat out of PINNED') : jt('commandPalette.actions.pinCurrentChatDescription', 'Keep the active chat at the top of the panel'),
          hint: null,
          run: () => { try { togglePinActiveSession(); } catch (_err) { /* noop */ } },
        });
        const transcriptViewController = globalThis.rendererTranscriptViewController;
        const transcriptViewUtils = globalThis.rendererTranscriptViewUtils;
        if (typeof transcriptViewController?.cycle === 'function' && typeof transcriptViewUtils?.cycleTranscriptView === 'function') {
          const currentView = transcriptViewController.getView(currentSession.id);
          items.push({
            id: 'action:transcript-view',
            group: 'Actions',
            label: jt('commandPalette.actions.cycleTranscriptView', 'Cycle transcript view'),
            description: jt('commandPalette.actions.cycleTranscriptViewDescription', 'Now {current}; next {next}', {
              current: transcriptViewUtils.transcriptViewLabel(currentView),
              next: transcriptViewUtils.transcriptViewLabel(transcriptViewUtils.cycleTranscriptView(currentView)),
            }),
            hint: null,
            run: () => { try { transcriptViewController.cycle(currentSession.id, { source: 'palette' }); } catch (_err) { /* noop */ } },
          });
        }
        const su = globalRef.rendererSkillsUtils;
        if (su?.canSaveChatSkill?.(state, currentSession, globalRef)) {
          items.push({
            id: 'action:save-as-skill', group: 'Actions',
            label: jt('commandPalette.actions.saveChatAsSkill', 'Save chat as skill…'),
            description: jt('commandPalette.actions.saveChatAsSkillDescription', 'Turn what worked in this chat into a reusable /command'),
            hint: jt('commandPalette.actions.saveChatAsSkillHint', '/save-skill'),
            run: () => { void su.openSkillFromChat({ windowRef: globalRef, state, sessionId: currentSession.id, showToastMessage }); },
          });
        }
        items.push({
          id: 'action:archive-session',
          group: 'Actions',
          label: currentSession.archived_at ? jt('commandPalette.actions.unarchiveCurrentChat', 'Unarchive current chat') : jt('commandPalette.actions.archiveCurrentChat', 'Archive current chat'),
          description: currentSession.archived_at ? jt('commandPalette.actions.unarchiveCurrentChatDescription', 'Bring the active chat back to recents') : jt('commandPalette.actions.archiveCurrentChatDescription', 'Move the active chat into Archived'),
          hint: null,
          run: () => { try { toggleArchiveActiveSession(); } catch (_err) { /* noop */ } },
        });
      }
      items.push({
        id: 'action:show-archived',
        group: 'Actions',
        label: (state.ui && state.ui.sidebarArchivedView === true) ? jt('commandPalette.actions.backToRecentChats', 'Back to recent chats') : jt('commandPalette.actions.showArchivedChats', 'Show archived chats'),
        description: jt('commandPalette.actions.toggleArchivedViewDescription', 'Toggle the archived view in the chats panel'),
        hint: null,
        run: () => { try { toggleArchivedView(); } catch (_err) { /* noop */ } },
      });
      items.push({
        id: 'action:sweep-empty',
        group: 'Actions',
        label: jt('commandPalette.actions.sweepEmptyChats', 'Sweep empty chats'),
        description: jt('commandPalette.actions.sweepEmptyChatsDescription', 'Clean up untitled chats with no messages (confirms first)'),
        hint: null,
        run: () => { try { sweepEmptyChats(); } catch (_err) { /* noop */ } },
      });
      // Quick-settings modal resolves off the same absent-safe globalThis seam
      // the shell stashes it on; no controller means the row never appears.
      const quickSettings = globalRef.rendererQuickSettingsModalController || null;
      if (quickSettings && typeof quickSettings.toggle === 'function') {
        items.push({
          id: 'action:quick-settings',
          group: 'Actions',
          label: jt('commandPalette.actions.openQuickSettings', 'Open quick settings'),
          description: jt('commandPalette.actions.openQuickSettingsDescription', 'Theme, model, and display settings in a compact overlay'),
          hint: null,
          run: () => { try { quickSettings.toggle(); } catch (_err) { /* noop */ } },
        });
      }
      // The guarded reload (exit preflight first), the same route as
      // Ctrl+Shift+R; the title bar has no reload tile.
      const windowControls = globalRef.rendererWindowControlsUtils || null;
      if (windowControls && typeof windowControls.reloadWindow === 'function') {
        items.push({
          id: 'action:reload-window',
          group: 'Actions',
          label: jt('commandPalette.actions.reloadWindow', 'Reload window'),
          description: jt('commandPalette.actions.reloadWindowDescription', 'Restart the interface; unsaved work is checked first'),
          hint: jt('commandPalette.actions.reloadWindowHint', 'Ctrl Shift R'),
          run: () => { void windowControls.reloadWindow({ windowRef: globalRef }); },
        });
      }
      return items;
    }

    function getSlashItems() {
      return safeList(listSlashCommands).filter((entry) => entry.action !== 'attach').map((entry) => ({
        id: 'slash:' + String(entry.name || ''),
        group: jt('commandPalette.groups.slashCommands', 'Slash commands'),
        label: String(entry.name || ''),
        description: entry.available === false
          ? String(entry.description || '') + ' — ' + String(entry.unavailableReason || jt('commandPalette.unavailableMessage', 'Command unavailable.'))
          : String(entry.description || ''),
        ...(entry.tag ? { tag: entry.tag } : { hint: entry.action === 'insert' ? jt('commandPalette.hints.insert', 'Insert') : jt('commandPalette.hints.run', 'Run') }),
        disabled: entry.available === false,
        unavailableReason: String(entry.unavailableReason || jt('commandPalette.unavailableMessage', 'Command unavailable.')),
        run: () => { try { (entry.action === 'insert' ? insertSlashCommand : tryExecuteSlashCommand)(String(entry.name || '')); } catch (_err) { /* noop */ } },
      }));
    }

    function getSkillItems() {
      return safeList(listSlashCommands).filter((entry) => entry.action === 'attach' && entry.skill).map((entry) => ({
        id: 'skill:' + String(entry.skill.id || ''),
        group: 'Skills',
        label: String(entry.name || ''),
        description: [entry.skill.name, entry.description].filter(Boolean).join(' \u2014 '),
        hint: jt('commandPalette.hints.attach', 'Attach'),
        run: () => { try { tryExecuteSlashCommand(String(entry.name || '')); } catch (_err) { /* noop */ } },
      }));
    }

    /* Every loaded session, not a pre-filtered slice. The old code sorted by
       updated_at and sliced to 8 BEFORE any query ran, so a chat outside the
       eight most recent was unreachable by title — the headline "go anywhere"
       use case. state.sessions already holds the full list (the sidebar
       filters the same array), so the cap belongs on the RENDER, not here. */
    // A preview is one line of plain words: the reply's markdown marks are not shown.
    function plainPreview(text) {
      return String(text || '')
        .replace(/```[\w+-]*/g, ' ')
        .replace(/`/g, '')
        .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
        .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
        .replace(/\*\*/g, '') // a pair cut off by the preview's own length limit
        .replace(/(^|[\s([])\*(?=\S)([^*\n]*?\S)\*(?=$|[\s).,;:!?\]])/g, '$1$2')
        .replace(/(^|\n)[ \t]*(?:#{1,6}|>|[-*+])[ \t]+/g, '$1')
        .replace(/(^|\s)#{1,6}[ \t]+/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
    }

    function getSessionItems() {
      const sessions = Array.isArray(state.sessions) ? state.sessions : [];
      const sorted = sessions
        .filter((session) => session && session.id)
        .slice()
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      return sorted.map((session) => {
        const preview = plainPreview(session.last_message_preview).slice(0, 140);
        return {
          id: 'session:' + String(session.id),
          group: 'Sessions',
          label: String(session.title || jt('commandPalette.sessions.untitledChat', 'Untitled chat')),
          description: session.archived_at ? (preview ? jt('commandPalette.sessions.archivedPreview', '{preview} · archived', { preview }) : jt('commandPalette.sessions.archived', 'archived')) : preview,
          hint: null,
          recencyTimestamp: session.updated_at || session.created_at || '',
          run: () => { Promise.resolve().then(() => activateWorkspaceSession(session.id)).catch(() => {}); },
        };
      });
    }

    function getPendingUndoItems() {
      const pendings = safeList(listPendingUndos);
      return pendings.map((pending) => ({
        id: 'undo:' + String(pending.kind || 'pending') + ':' + String(pending.key || ''),
        group: 'Undo',
        label: jt('commandPalette.undo.label', 'Undo: {label}', { label: String(pending.label || 'recent action') }),
        // No countdown: it was computed once at render and never ticked, so it
        // was wrong the moment it was read.
        description: jt('commandPalette.undo.description', 'Reverse this action'),
        hint: null,
        run: () => { try { if (typeof pending.undo === 'function') pending.undo(); } catch (_err) { /* noop */ } },
      }));
    }

    /* Settings sections and fields, off the pure index renderer-settings-search
       already builds for the Settings page search box. Navigation reuses the
       shell's openSettingsSection seam rather than re-implementing the jump. */
    function getSettingsItems() {
      const search = globalRef.rendererSettingsSearch || null;
      if (settingsIndexCache === null) {
        if (!search) {
          Promise.resolve(ensureSettingsPage()).catch(() => {});
          return [];
        }
        settingsIndexCache = (search && typeof search.buildSettingsSearchIndex === 'function')
          ? safeList(() => search.buildSettingsSearchIndex())
          : [];
      }
      // The index is cached; the flag is tested at each build, by the test the Settings search box uses.
      const navItems = typeof search?.listNavItems === 'function' ? safeList(() => search.listNavItems(globalRef.document)) : [];
      const offered = settingsIndexCache.filter((entry) => !entry.featureFlag
        || (typeof search?.isFlagOn === 'function' && search.isFlagOn(entry.featureFlag, navItems) === true));
      return offered.map((entry) => ({
        id: 'setting:' + String(entry.id || ''),
        group: 'Settings',
        label: String(entry.label || ''),
        description: String(entry.sectionLabel || entry.description || ''),
        hint: null,
        run: () => { try { openSettingsSection(String(entry.sectionId || '')); } catch (_err) { /* noop */ } },
      }));
    }

    /* Team rows (row 123 slice 2a-6c): only while the `team` flag is on and the gate has loaded the team rows,
       which it does only while this Jenny is in a team; else nothing, so the palette is exactly as without Team. */
    function getTeamItems() {
      if (state.features?.featureFlags?.team !== true) return [];
      const team = globalRef.rendererTeamPalette;
      if (!team || typeof team.paletteItems !== 'function') return [];
      return safeList(() => team.paletteItems({ navigate: navigateTo('team') }));
    }

    /* Boards by name (row 150 slice B5): only while `project_boards` is on. The rows come from a module loaded the first
       time the palette opens with the flag on (it is in no startup list); until it has read the list there are none. */
    function getBoardItems() {
      if (state.features?.featureFlags?.project_boards !== true) return [];
      const boards = globalRef.rendererBoardPalette;
      if (typeof boards?.paletteItems !== 'function') {
        Promise.resolve(globalRef.scriptLoaderUtils?.ensureScript?.({ src: 'renderer/features/board/board-palette.js', isReady: () => Boolean(globalRef.rendererBoardPalette) })).catch(() => {});
        return [];
      }
      return safeList(() => boards.paletteItems({ navigate: navigateTo('board'), getProjectSwitcher, windowRef: globalRef }));
    }

    /* One array, built once per open. Order here is only the tie-break for
       equal-scoring rows; display order comes from groupOrder()/the ranking. */
    function snapshot() {
      return []
        .concat(getPendingUndoItems())
        .concat(getNavigateItems())
        .concat(getTeamItems())
        .concat(getBoardItems())
        .concat(getActionItems())
        .concat(safeList(getIdeCommandItems))
        .concat(getSessionItems())
        .concat(getSettingsItems())
        .concat(getSkillItems())
        .concat(getSlashItems())
        .concat([{
          id: 'help:keyboard',
          group: 'Help',
          label: jt('commandPalette.help.keyboardShortcuts', 'Keyboard shortcuts'),
          description: jt('commandPalette.help.keyboardShortcutsDescription', 'Every shortcut in Jenny, searchable'),
          hint: null,
          run: () => { try { openKeyboardShortcuts(); } catch (_err) { /* noop */ } },
        }])
        .map(decorate);
    }

    /* Row 278: the last row while something is typed. It hands the query to the Chats search box, which
       looks inside messages; null where this app cannot. */
    function queryItem(query) {
      if (query.length < 2 || typeof globalRef.jennyShell?.sessions?.searchMessages !== 'function') return null;
      return decorate({
        id: 'query:search-messages',
        group: 'Sessions',
        tag: 'Action',
        label: jt('commandPalette.searchMessages', 'Search messages for “{query}”', { query }),
        description: '',
        hint: null,
        run: () => searchMessages(query),
      });
    }

    return { snapshot, queryItem };
  }

  return {
    createPaletteProviders,
    GROUP_ORDER,
    GROUP_TAGS,
    GROUP_ICONS,
    SCOPES,
    SCOPE_PREFIXES,
    groupOrder,
    scopeAllows,
  };
});
