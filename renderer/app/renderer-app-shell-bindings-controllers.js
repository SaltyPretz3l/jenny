(function (root) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const noop = () => {};

  // Delete all chats (row 95) removes sessions behind the renderer's back: reload the list, then run the
  // single-delete teardown for every chat that went (the Jenny chat stays; unsent local drafts are not backend chats).
  function createDeleteAllRefresh({ state, loadSessions, teardown }) {
    const ids = () => new Set((state.sessions || []).filter((s) => s && s.id && s.session_role !== 'primary' && s.optimistic_local !== true).map((s) => s.id));
    return async function refreshAfterDeleteAll() {
      const before = ids();
      await loadSessions?.(state.currentSessionId);
      const after = new Set((state.sessions || []).map((s) => s && s.id));
      for (const id of before) {
        if (!after.has(id)) await teardown?.()?.forgetDeletedSession?.(id);
      }
    };
  }

  // Row 94: the primary chat changed other chats (list, rail, header, composer). Row 229: a turn started outside this
  // window (a paired phone) stored its prompt row, so each chat shown (the open one, a second split pane's) re-reads it.
  function createSessionsChangedRefresh({ state, windowRef, refreshSummaries, renderSessions, reloadMessages, openSession, getPaneComposition = () => null, renderHeader, renderComposerState }) {
    return async function refreshSessionsChanged(sessionIds, flags) {
      const before = state.currentSessionId;
      await refreshSummaries?.(before, { preserveCurrentSession: true });
      renderSessions?.();
      // Row 277: the chat on screen was deleted from a phone, so the list has moved on to another one.
      if (before && state.currentSessionId && state.currentSessionId !== before) void Promise.resolve(openSession?.(state.currentSessionId)).catch(() => {});
      // Row 94 P2: the Jenny chat may also have created a project or removed one with Undo; the switcher re-reads.
      if (flags?.projectsChanged) {
        try { windowRef.dispatchEvent(new windowRef.CustomEvent('jenny:projects-changed', { detail: { source: 'primary_chat' } })); } catch (_error) { /* best-effort */ }
      }
      // The header does not wait for the reads; a chat in no pane re-reads when it is opened.
      const panes = getPaneComposition();
      const shown = new Set([state.currentSessionId]);
      const count = panes?.getPaneCount?.() || 0;
      for (let paneId = 0; count > 1 && paneId < count; paneId += 1) shown.add(panes.getPaneSessionId?.(paneId));
      for (const id of (Array.isArray(flags?.messageSessionIds) ? flags.messageSessionIds : []).filter((chat) => shown.has(chat))) {
        void Promise.resolve(reloadMessages?.(id)).then((read) => { if (read && id !== state.currentSessionId) panes?.renderMessagesForSession?.(id); }, () => {});
      }
      for (const id of (flags?.queueSessionIds || []).filter((chat) => shown.has(chat))) void state.runtimeSendController?.refreshSessionRows?.(id, { fresh: true });
      if (!sessionIds.includes(state.currentSessionId)) return;
      renderHeader?.();
      renderComposerState?.();
    };
  }

  function bindShellEventControllers(ctx) {
    const { state, constants, dom, controllers, callbacks, windowRef } = ctx;
    const { chatShellController, multiStreamController } = controllers;
    const {
      activateWorkspaceSession,
      appendClientLog,
      dismissToast,
      escapeHtml,
      getCurrentRuntimePreferences,
      getIdeCommandItems: getIdeCommandItemsCb = () => [],
      ensureLogRowMounted = () => false,
      handleDeleteSessionWithWorkspace,
      handleLinkedSessionPopover = () => {},
      handleRenameSession,
      handleStopActiveStream = async () => null,
      handleWorkspaceShortcut,
      isSendPreflightPending,
      loadSessions,
      navigateToDiagnosticsTrace,
      openIdeHelpOverlay = noop,
      openSettingsSection = noop,
      registerCleanup,
      renderAll,
      renderLogs,
      renderSessions,
      refreshPhasePercentiles,
      resetAttachmentQueue,
      resetPhasePercentiles,
      resetLogsViewState,
      scrollLogsToBottom,
      setActiveView,
      setRovingChatSession,
      showSessionActionError,
      showToastMessage,
      toggleChatsScope,
    } = callbacks;

    // Addressed messaging (row 59 cp4): the row menu's "Send to chat..." and the sidebar unread
    // count between summary refreshes. Both are absent where the bridge is (hosted browser).
    const chatMessagesBridge = windowRef.jennyShell?.chatMessages || null;
    const sendToChatReady = Boolean(chatMessagesBridge && root.rendererChatSendModal && root.inventoryStepModal);
    if (chatMessagesBridge) {
      root.rendererChatMessagesReview?.getDefaultReview?.({ appendClientLog, openSession: (sessionId) => activateWorkspaceSession(sessionId, { mode: 'replace' }) });
      registerCleanup(root.rendererSessionUnread?.bindUnreadSync?.({
        bridge: chatMessagesBridge,
        apply: (sessionId, unread, failed) => {
          const next = root.rendererSessionUnread.patchMailCounts(state.sessions, sessionId, unread, failed);
          if (!next) return;
          state.sessions = next;
          state.sessionsRevision = (state.sessionsRevision || 0) + 1;
          renderSessions();
        },
      }) || noop);
    }

    // Row 94: the primary chat changed other chats (rename, pin, archive, move, model, mode). Re-read the
    // list (which also re-derives the open chat's pickers) and repaint the rail, the header and the composer.
    const sessionsBridge = windowRef.jennyShell?.sessions || null;
    if (sessionsBridge && typeof sessionsBridge.onChanged === 'function') {
      registerCleanup(root.rendererSessionUnread?.bindSessionsChangedSync?.({
        bridge: sessionsBridge,
        refresh: createSessionsChangedRefresh({
          state, windowRef, renderSessions,
          refreshSummaries: (...args) => callbacks.refreshSessionSummaries?.(...args),
          reloadMessages: (id) => controllers.lifecycleController?.reloadSessionMessages?.(id),
          openSession: (id) => activateWorkspaceSession?.(id),
          getPaneComposition: () => root.rendererAppPaneComposition?.getPaneComposition?.() || null,
          renderHeader: () => callbacks.renderHeader?.(),
          renderComposerState: () => callbacks.renderComposerState?.(),
        }),
      }) || noop);
    }

    // Primary Jenny chat controls (row 76): the shared paused-state store behind the row tag, the row menu
    // and the composer notice. The Activity / Reset / Forget dialogs arrive as late globals, so a missing one is a no-op.
    const primaryChatStore = root.rendererPrimaryChatStore?.getDefaultPrimaryChatStore?.({ getBridge: () => windowRef.jennyShell?.primaryChat || null, state, onChanged: () => { callbacks.renderSessions?.(); root.rendererRunModeControl?.syncFullAutoChips?.(); }, appendClientLog,
      // Row 144: held-check toast.
      showToast: showToastMessage, dismissToast, openSettings: openSettingsSection }) || null;
    if (windowRef.jennyShell?.primaryChat) primaryChatStore?.start();
    if (primaryChatStore) registerCleanup(() => primaryChatStore.dispose());
    const primaryDialogDeps = () => ({ documentRef: windowRef.document, stepModal: root.inventoryStepModal, overlayManager: controllers.overlayManager || null, appendClientLog, state, getBridge: () => windowRef.jennyShell?.primaryChat || null });
    // Row 94 P3: app_view. Main pushes each request once; the controller opens it at once only while the user is
    // idle on the Jenny chat, else shows the chip above the composer. IDE, split and preview openers come from app.js.
    if (windowRef.jennyShell?.appView && root.rendererAppViewController) {
      const more = callbacks.appViewOpeners || {};
      const isShown = (el) => Boolean(el && (typeof el.checkVisibility === 'function' ? el.checkVisibility() : el.offsetParent)); // style only, no layout
      const appView = root.rendererAppViewController.createAppViewController({
        windowRef, documentRef: windowRef.document, appendClientLog, escapeHtml,
        getChipHost: () => dom.composerWrap || null,
        getActiveView: () => state.ui?.activeView || '',
        getCurrentSessionId: () => state.currentSessionId || '',
        getPrimarySessionId: () => primaryChatStore?.getSnapshot?.()?.session_id || (state.sessions || []).find((s) => s?.session_role === 'primary')?.id || '',
        sessionTitle: (id) => String((state.sessions || []).find((s) => s?.id === id)?.title || ''),
        sectionLabel: (id) => (root.rendererSettingsSectionRegistry?.SETTINGS_SECTION_DEFINITIONS || []).find((def) => def.id === id)?.label || id,
        openers: {
          ...more,
          openSettings: (section) => openSettingsSection(section) !== false,
          openChat: async (sessionId) => { await activateWorkspaceSession(sessionId, { mode: 'replace' }); return state.currentSessionId === sessionId; },
          openActivity: (pane) => {
            const dialog = state.features?.featureFlags?.primary_activity_log !== false ? root.rendererPrimaryActivity?.getDefaultPrimaryActivity?.(primaryDialogDeps()) : null;
            return Boolean(dialog) && dialog.open({ sessionId: primaryChatStore?.getSnapshot?.()?.session_id || '', pane }) !== false;
          },
          // The context ring and project pill belong to the visible composer, and clicking them toggles.
          openChatPanel: (sessionId, surface) => {
            const detail = root.rendererChatWorkspaceDetail;
            const popover = surface === 'context' || surface === 'environment';
            if (popover && sessionId !== state.currentSessionId) return false;
            if (popover && detail?.getCurrent?.()?.surface === surface) return true;
            return detail?.open?.({ surface, ownerSessionId: sessionId }) === true;
          },
          close: (pane) => (pane === 'chat_panel' ? (root.rendererChatWorkspaceDetail?.close?.(), true) : more.close?.(pane) === true),
          readLayout: () => ({ ...(more.readLayout?.() || {}), active_view: state.ui?.activeView || 'other', current_session_id: state.currentSessionId || null,
            chat_panel_open: Boolean(root.rendererChatWorkspaceDetail?.getCurrent?.()), terminal_open: isShown(windowRef.document?.getElementById?.('wbView-terminal')) }),
        },
      });
      registerCleanup(() => appView.dispose());
    }
    // Row 94 P4: terminal_run. Main pushes an approved command once; the IDE runs it in a terminal of its own.
    if (windowRef.jennyShell?.terminalTools && root.rendererAppViewController?.createTerminalRunHandler) {
      const terminalRun = root.rendererAppViewController.createTerminalRunHandler({ appendClientLog,
        getBridge: () => windowRef.jennyShell?.terminalTools || null, runInTerminal: callbacks.appViewOpeners?.runInTerminal });
      registerCleanup(() => terminalRun.dispose());
    }
    // Row 137: files opened from outside the Workspace (Open with, second launch, the picker, the restored set).
    if (windowRef.jennyShell?.outsideFiles && root.rendererAppViewController?.createOutsideFileRequestHandler) {
      const outsideRequests = root.rendererAppViewController.createOutsideFileRequestHandler({ appendClientLog, showShellErrorToast: callbacks.showShellErrorToast, documentRef: windowRef.document,
        getBridge: () => windowRef.jennyShell?.outsideFiles || null, setActiveView, getActiveView: () => state.ui?.activeView || '', openers: callbacks.appViewOpeners || {} });
      registerCleanup(() => outsideRequests.dispose());
    }
    // After a Reset: drop the pane's cached transcript, re-read the sessions list and repaint the (now empty) chat.
    const afterPrimaryReset = (result) => {
      const sessionId = String(result?.session_id || primaryChatStore?.getSnapshot?.().session_id || '');
      if (sessionId) root.rendererChatMessageEditUtils?.purgeChatSessionCaches?.(state, sessionId, callbacks.clearProjectionContextCacheForSession);
      Promise.resolve(loadSessions?.(state.currentSessionId, { skipOpenCurrent: true })).then(() => {
        if (sessionId && state.currentSessionId === sessionId) activateWorkspaceSession(sessionId, { mode: 'replace' });
        callbacks.renderAll?.();
        showToastMessage?.(result?.forgotten ? jt('chat.primary.forget.done', 'The Jenny chat was reset and its memories removed.') : jt('chat.primary.reset.done', 'The Jenny chat was reset.'));
      }).catch((error) => appendClientLog?.('WARN', 'primary_chat.reset_reload_failed', { reason: (error && (error.code || error.name)) || 'error' }));
    };
    // The dialog's script loads with the first confirm; /reset and /forget-chat (row 90) ask through this same object.
    const confirmPrimary = (method) => async (request) => {
      await root.scriptLoaderUtils?.ensureScript?.({ src: 'renderer/chat/renderer-primary-reset-dialog.js', isReady: () => Boolean(root.rendererPrimaryResetDialog), log: appendClientLog });
      const dialog = root.rendererPrimaryResetDialog?.getDefaultPrimaryResetDialog?.({ ...primaryDialogDeps(), afterReset: afterPrimaryReset });
      return dialog ? dialog[method](request) : { ok: false, reason: 'unavailable' };
    };
    const primaryReset = { confirmReset: confirmPrimary('confirmReset'), confirmForget: confirmPrimary('confirmForget') };
    if (windowRef.jennyShell?.primaryChat) root.rendererPrimaryReset = primaryReset;

    // Session row actions (nav overhaul W7): context menu, inline rename,
    // pin/archive meta, and undo-windowed delete. Created before the event
    // bindings (which surface its menu) and the palette (which lists its
    // pending undos).
    const sessionActionsController = (root.rendererSessionActionsUtils || {}).createSessionActionsController?.({
      state,
      windowRef,
      constants: { TOAST_SOURCE: constants.TOAST_SOURCE },
      callbacks: {
        hardDeleteSession: (...a) => handleDeleteSessionWithWorkspace(...a),
        renameSession: (...a) => handleRenameSession(...a),
        refreshSessions: () => loadSessions(state.currentSessionId, { skipOpenCurrent: true }),
        renderSessions,
        renderAll,
        setActiveView,
        activateWorkspaceSession: (...a) => activateWorkspaceSession(...a),
        showToastMessage,
        dismissToast,
        showSessionActionError,
        appendClientLog,
        registerCleanup,
        setRovingChatSession,
        // Locking a streaming session stops it through the Stop path so the
        // outbox hold keeps a queued send from starting a replacement turn.
        stopSessionStream: (sessionId) => handleStopActiveStream(sessionId),
        // "Move to project ›" (row menu) and the selection menu's Move open the
        // shared project switcher's move menu.
        getProjectSwitcher: (...a) => callbacks.getProjectSwitcher?.(...a),
        // "Link sessions…" (row menu) opens the rail's linked-session popover
        // anchored on the row's ⋯, so linking works with a single open chat.
        openLinkedSessions: (sessionId, anchor) => handleLinkedSessionPopover(sessionId, anchor),
        getPrimaryChatStore: () => primaryChatStore,
        openPrimaryActivity: (request) => root.rendererPrimaryActivity?.getDefaultPrimaryActivity?.(primaryDialogDeps())?.open(request),
        confirmPrimaryReset: primaryReset.confirmReset,
        confirmPrimaryForget: primaryReset.confirmForget,
        openYourData: () => openSettingsSection?.('account'), // the degraded-delete toast's link (row 95)
        openSendToChat: sendToChatReady
          ? (sessionId, trigger) => root.rendererChatSendModal.getDefaultModal({ showToast: showToastMessage, toastSource: constants.TOAST_SOURCE?.sessionAction, appendClientLog }).open({
            sourceSessionId: sessionId,
            sourceProjectId: (state.sessions || []).find((session) => session?.id === sessionId)?.project_id || '',
            trigger,
          })
          : undefined,
      },
    }) || null;

    // Chats-panel overflow menu. Search is always visible; the inventory
    // action-button keeps new raw primitives out of the shell document.
    const chatsPanelTools = ctx.documentRef.getElementById('chatsPanelTools');
    const inventoryActionButtonRef = root.inventoryActionButton;
    if (
      chatsPanelTools
      && typeof inventoryActionButtonRef === 'function'
      && !chatsPanelTools.querySelector('[data-action]')
    ) {
      chatsPanelTools.insertAdjacentHTML('beforeend',
        inventoryActionButtonRef({
          id: 'chats-overflow',
          plain: true,
          className: 'icon-button chats-tool-button',
          domId: 'chatsOverflowButton',
          ariaLabel: jt('app.shell.chatsPanelActions', 'Chats panel actions'),
          title: jt('app.shell.chatsPanelActions', 'Chats panel actions'),
          trustedHtml: '<svg viewBox="0 0 16 16" aria-hidden="true" class="chats-tool-icon chats-tool-icon--dots"><circle cx="3.25" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="12.75" cy="8" r="1.25" /></svg>',
        }));
    }

    const shellEventBindings = (root.rendererShellEventUtils || {}).createShellEventBindings?.({
      state,
      constants: {
        TOAST_SOURCE: constants.TOAST_SOURCE,
      },
      dom: {
        searchInput: dom.searchInput,
        chatsOverflowButton: ctx.documentRef.getElementById('chatsOverflowButton'),
        conversationGroups: dom.conversationGroups,
        sessionActionButton: dom.sessionActionButton,
        localProfileSettingsMount: dom.localProfileSettingsMount,
        checkUpdatesButton: ctx.documentRef.getElementById('checkUpdatesButton'),
        updateSettingsSummary: ctx.documentRef.getElementById('updateSettingsSummary'),
        aboutVersionLine: ctx.documentRef.getElementById('aboutVersionLine'),
        copyLogsReportButton: dom.copyLogsReportButton,
        logList: dom.logList,
        chatInput: dom.chatInput,
      },
      callbacks: {
        renderSessions,
        setRovingChatSession,
        renderAll,
        showToastMessage,
        appendClientLog: (...a) => appendClientLog(...a),
        resetLogsViewState,
        renderLogs,
        showSessionActionError,
        getCurrentRuntimePreferences,
        openSessionRowMenu: (...a) => sessionActionsController?.openSessionRowMenu?.(...a) || false,
        openPanelOverflowMenu: (...a) => sessionActionsController?.openPanelOverflowMenu?.(...a) || false,
        toggleArchivedView: () => toggleChatsScope(),
        openSession: (...a) => activateWorkspaceSession(...a),
        setActiveView,
        openSetupTile: (...args) => callbacks.openSetupTile?.(...args),
        openSettingsSection: (...args) => callbacks.openSettingsSection?.(...args),
        getActiveStreamIdForCancel: () => (
          multiStreamController?.getActiveStreamIdForCancel?.(state.currentSessionId)
          || state.activeStreamId
          || ''
        ),
        isSendPreflightPending,
        resetAttachmentQueue,
        ensureLogRowMounted,
        scrollLogsToBottom,
        navigateToDiagnosticsTrace: (...a) => navigateToDiagnosticsTrace(...a),
        refreshPhasePercentiles: (...a) => refreshPhasePercentiles?.(...a),
        resetPhasePercentiles: (...a) => resetPhasePercentiles?.(...a),
        // Passed through unwrapped: Diagnostics publishes its presence as the folder-picker action flag.
        chooseWorkspaceRoot: callbacks.chooseWorkspaceRoot,
        handleWorkspaceShortcut: (...a) => handleWorkspaceShortcut(...a),
      },
    }) || null;
    if (shellEventBindings) {
      shellEventBindings.bind();
      registerCleanup(() => shellEventBindings.dispose?.());
    }

    const commandPaletteController = (root.rendererCommandPaletteUtils || {}).createCommandPaletteController?.({
      state,
      // Injected so the palette won't open over a manager-registered overlay
      // (e.g. the quick-settings modal, next wave); see isAnotherOverlayOpen
      // in renderer-command-palette.js. Absent-safe if unbound.
      overlayManager: controllers.overlayManager,
      dom: {
        commandPaletteOverlay: dom.commandPaletteOverlay,
        commandPaletteInput: dom.commandPaletteInput,
        commandPaletteList: dom.commandPaletteList,
        commandPaletteScope: dom.commandPaletteScope,
        commandPaletteCount: dom.commandPaletteCount,
        commandPaletteLegend: dom.commandPaletteLegend,
        commandPaletteStatus: dom.commandPaletteStatus,
        commandPaletteFieldIcon: dom.commandPaletteFieldIcon,
        titlebarPalettePill: dom.titlebarPalettePill,
      },
      callbacks: {
        setActiveView: (...a) => setActiveView(...a),
        activateWorkspaceSession: (...a) => activateWorkspaceSession(...a),
        listSlashCommands: () => chatShellController?.listSlashCommands?.() || [],
        tryExecuteSlashCommand: (prompt) => chatShellController?.startPromptSend?.(prompt)
          ?? chatShellController?.tryExecuteSlashCommand?.(prompt) ?? false,
        insertSlashCommand: (prompt) => chatShellController?.insertSlashCommand?.(prompt) || false,
        clickNewChat: () => { try { dom.newChatButton?.click?.(); } catch (_err) { /* noop */ } },
        focusConversationSearch: () => { try { dom.searchInput?.focus?.(); } catch (_err) { /* noop */ } },
        // Row 278: the Chats sidebar comes up if it is hidden, holding the query, with the cursor in its box.
        searchMessages: (query) => {
          if (!dom.searchInput) return;
          setActiveView('chat');
          root.rendererChatWorkbenchController?.revealView?.('chats');
          dom.searchInput.value = query;
          dom.searchInput.dispatchEvent(new root.Event('input', { bubbles: true }));
          dom.searchInput.focus();
        },
        // The palette's "Toggle sidebar" folds or reopens Chat's Chats stack, as Ctrl+B does there (row 190).
        toggleSidebarCollapsed: () => state?.ui?.activeView === 'chat' && root.rendererChatWorkbenchController?.toggle?.('chats') === true,
        appendClientLog: (...a) => appendClientLog(...a),
        showToastMessage: (...a) => showToastMessage(...a),
        escapeHtml,
        listPendingUndos: () => sessionActionsController?.listPendingUndos?.() || [],
        // Session hygiene commands (nav overhaul W11). The async controller
        // paths surface their own error toasts; swallow the rejections here.
        togglePinActiveSession: () => { Promise.resolve(sessionActionsController?.togglePinSession?.(state.currentSessionId)).catch(() => {}); },
        toggleArchiveActiveSession: () => { Promise.resolve(sessionActionsController?.toggleArchiveSession?.(state.currentSessionId)).catch(() => {}); },
        toggleArchivedView: () => toggleChatsScope(),
        sweepEmptyChats: () => { Promise.resolve(sessionActionsController?.sweepEmptyChats?.()).catch(() => {}); },
        // Workspace IDE palette commands (Tier 1.5). Gated on the active view so
        // the IDE controller is never force-created off-IDE (it already exists
        // once you're on the IDE view); empty elsewhere keeps the palette scoped.
        getIdeCommandItems: () => (state.ui?.activeView === 'ide' ? getIdeCommandItemsCb() : []),
        getProjectSwitcher: (...a) => callbacks.getProjectSwitcher?.(...a), // the palette's board rows (row 150)
        // Settings rows ride the same navigate-to-section seam the Settings
        // page's own search box uses, so the palette never re-implements the
        // jump (or drifts from it).
        openSettingsSection: (...a) => openSettingsSection?.(...a),
        ensureSettingsPage: () => controllers.settingsShellController?.ensureSettingsPage?.(),
        // "Keyboard shortcuts" routes to the IDE overlay on the IDE view, else
        // the chat shortcuts overlay (replaces the prior no-op hint toast).
        openKeyboardShortcuts: () => {
          if (state.ui?.activeView === 'ide') {
            openIdeHelpOverlay();
          } else {
            try { chatShellController?.openKeyboardShortcuts?.(); } catch (_err) { /* noop */ }
          }
        },
      },
    }) || null;
    if (commandPaletteController) {
      commandPaletteController.bind();
      registerCleanup(() => commandPaletteController.dispose?.());
      // This bind ran on placeholder flags (command_palette absent, so the
      // gate failed); bootstrapAppShell re-binds once real flags are loaded.
      ctx.controllers.commandPaletteController = commandPaletteController;
    }

    // Scratchpad quick-capture (Phase 3 "capture from anywhere"): a global popover
    // backed by a lightweight, capture-only scratchpad-actions instance, so
    // Ctrl+Shift+Space saves a thought to the active Home note from any view
    // without opening Home. Bound here (always-alive) rather than in the lazy
    // dashboard controller so the chord works even before Home is first rendered.
    // The instance shares the single source of truth in state.homeConfig.scratchpad
    // and writes immediately (no debounce / no timer).
    let scratchpadCaptureController = null;
    {
      const captureActions = (root.rendererDashboardScratchpadActions || {}).createScratchpadActions?.({
        shell: windowRef?.jennyShell || root.jennyShell || null,
        appendClientLog: (...a) => appendClientLog(...a),
        getScratchpad: () => (state.homeConfig ? state.homeConfig.scratchpad : null),
        getHomeConfig: () => state.homeConfig,
        onHomeConfig: (config) => {
          if (config && typeof config === 'object') {
            state.homeConfig = config;
          }
          renderAll();
        },
      }) || null;
      if (captureActions) {
        scratchpadCaptureController = (root.rendererScratchpadCapture || {}).createScratchpadCaptureController?.({
          documentRef: ctx.documentRef,
          textField: root.inventoryTextField,
          showToastMessage,
          appendClientLog: (...a) => appendClientLog(...a),
          onCapture: (text, options) => captureActions.captureToScratchpad(text, options),
        }) || null;
      }
      if (scratchpadCaptureController) {
        registerCleanup(() => scratchpadCaptureController.dispose?.());
      }
    }

    // Row 154: the source card and "Also searched" toggle bind on the body: chat panes can move into the Workspace.
    const sourceCardController = root.rendererSourceCard?.createSourceCardController?.({
      root: ctx.documentRef?.body || dom.chatView,
      chipsUtils: root.rendererCitationChipsUtils,
      appendClientLog: (...a) => appendClientLog(...a),
    });
    if (sourceCardController) registerCleanup(() => sourceCardController.dispose());

    // Row 92: the one Wide transcript toggle (every pane's button and Ctrl+Alt+W), through the
    // same appearance apply as Settings; Settings repaints its Chat width row when it is open.
    const chatWidthToggle = (root.rendererTranscriptViewUtils || {}).createChatWidthToggle?.({
      documentRef: ctx.documentRef,
      getAppearance: () => state?.ui?.appearance || {},
      applyAppearance: (preferences) => callbacks.applyAppearancePreferences?.(preferences),
      onApplied: () => { if (state?.ui?.activeView === 'settings') callbacks.renderSettings?.(); },
      appendClientLog: (...a) => appendClientLog(...a),
    }) || null;
    if (chatWidthToggle) {
      // Quick settings reads the one Wide toggle through here at click time (it binds first).
      controllers.chatWidthToggle = chatWidthToggle;
      registerCleanup(() => {
        chatWidthToggle.dispose();
        if (controllers.chatWidthToggle === chatWidthToggle) controllers.chatWidthToggle = null;
      });
    }

    // Team view helpers for Ctrl+B (toggle left list rail) and Ctrl+N (new Project Chat or DM).
    const toggleTeamList = () => {
      const shell = ctx.documentRef?.querySelector?.('#teamView .team-shell');
      const btn = shell?.querySelector?.(`[data-team-tab-action="${shell?.dataset?.list === 'hidden' ? 'list-show' : 'list-hide'}"]`);
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    };
    const clickTeamNew = () => {
      const teamEl = ctx.documentRef?.getElementById?.('teamView');
      const activeProj = teamEl?.querySelector?.('.team-proj[data-current="true"]') || teamEl?.querySelector?.('.team-proj [aria-current="true"]')?.closest?.('.team-proj');
      (activeProj?.querySelector?.('[data-team-tab-action="conv-new"]:not([disabled])')
        || teamEl?.querySelector?.('[data-project-action="conv-new"]:not([disabled]), [data-team-tab-action="dm-new"]:not([disabled])'))?.click?.();
    };
    const globalShortcutsController = (root.rendererGlobalShortcuts || {}).createGlobalShortcutsController?.({
      windowRef,
      // The startup curtain owns the keyboard until it is removed, like a modal.
      isOverlayOpen: () => Boolean(ctx.documentRef?.getElementById?.('startupOverlay'))
        || (controllers.overlayManager?.getDepth?.() || 0) > 0,
      overlayManager: controllers.overlayManager || null,
      // The palette is a launcher, not a modal: the capture chord dismisses it.
      captureYieldingOverlayIds: [(root.rendererCommandPaletteUtils || {}).COMMAND_PALETTE_OVERLAY_ID],
      callbacks: {
        setActiveView: (...a) => setActiveView(...a),
        newChat: () => { try { if (state?.ui?.activeView === 'team') clickTeamNew(); else dom.newChatButton?.click?.(); } catch (_err) { /* noop */ } },
        // Ctrl+B: Workspace Files (row 40 W3), Chat's Chats stack (row 190), Board's list, or Team's list rail.
        togglePanel: () => (state?.ui?.activeView === 'ide' && root.rendererIdeWorkbenchWiring?.getActive?.()?.togglePrimarySide?.() === true)
          || (state?.ui?.activeView === 'chat' && root.rendererChatWorkbenchController?.toggle?.('chats') === true)
          || (state?.ui?.activeView === 'board' && root.rendererBoardPage?.toggleBoardsList?.() === true)
          || (state?.ui?.activeView === 'team' && toggleTeamList()),
        // Row 257 (2E): Ctrl+B first moves the focused foreground helper to the background (Chat only).
        promoteHelper: () => state?.ui?.activeView === 'chat' && root.rendererSubagentPromoteShortcut?.handleShortcut?.({ documentRef: ctx.documentRef, state }) === true,
        togglePaneSplit: () => root.rendererAppPaneComposition?.getPaneComposition?.()?.toggleSplit?.() === true,
        toggleChatWidth: () => chatWidthToggle?.toggle('shortcut'),
        // Ctrl+\: the Chat workbench folds and reopens its right stack (row 190).
        closeFocusedPanel: () => state?.ui?.activeView === 'chat' && root.rendererChatWorkbenchController?.toggle?.('right') === true,
        appendClientLog: (...a) => appendClientLog(...a),
        openCapture: () => {
          // Respect the per-user opt-out (Settings ▸ Home ▸ Quick-capture
          // shortcut). Defaults on when the setting is absent/not yet loaded.
          if (state?.homeConfig?.scratchpad?.settings?.globalCapture === false) {
            return;
          }
          try { scratchpadCaptureController?.open?.(); } catch (_err) { /* noop */ }
        },
      },
    }) || null;
    // The Team tab's buttons that manage a team open Settings > Team (row 123, slice 1g-2).
    root.rendererTopNavShellController?.setTeamTabActions?.({ openSettings: (...a) => openSettingsSection?.(...a) });
    if (globalShortcutsController) { globalShortcutsController.bind(); registerCleanup(() => globalShortcutsController.dispose?.()); }

    const textFieldContextMenuController = root.rendererChatEventInteractiveBindings?.bindTextFieldContextMenu?.({
      delegateRoot: ctx.documentRef, addCleanup: registerCleanup,
      spellcheckApi: windowRef?.jennyShell?.spellcheck || null,
      appendClientLog: (...a) => appendClientLog(...a), showActionError: showSessionActionError,
      isEnabled: () => state?.features?.featureFlags?.text_spellcheck !== false,
    }) || null;
    if (textFieldContextMenuController) registerCleanup(() => textFieldContextMenuController.dispose?.());

    // Push-to-talk dictation (row 84): the mic beside Send and the Ctrl+Space hold.
    const dictationController = (root.rendererDictationController || {}).createDictationController?.({
      windowRef, documentRef: ctx.documentRef, state,
      appendClientLog: (...a) => appendClientLog(...a),
      getPrimaryComposerInput: () => dom.chatInput || null,
      getPaneComposition: () => root.rendererAppPaneComposition?.getPaneComposition?.() || null,
      isOverlayOpen: () => Boolean(ctx.documentRef?.getElementById?.('startupOverlay')) || (controllers.overlayManager?.getDepth?.() || 0) > 0,
      openSettingsSection: (...a) => openSettingsSection?.(...a),
    }) || null;
    if (dictationController) {
      dictationController.bind();
      root.rendererDictationLive = dictationController;
      registerCleanup(() => { dictationController.dispose(); if (root.rendererDictationLive === dictationController) root.rendererDictationLive = null; });
    }

    // Enhance prompt (row 247): loads after boot and puts its button beside the mic of each composer.
    const enhanceDeps = { windowRef, documentRef: ctx.documentRef, state, appendClientLog, getPrimaryComposerInput: () => dom.chatInput || null, multiStreamController };
    let unmountEnhance = () => { unmountEnhance = null; }; // a teardown before the script arrives cancels the mount
    void root.scriptLoaderUtils?.ensureScript({ src: 'renderer/features/renderer-prompt-enhance.js', isReady: () => Boolean(root.rendererPromptEnhance), log: appendClientLog })
      .then((ready) => { if (ready && unmountEnhance) unmountEnhance = root.rendererPromptEnhance.mount(enhanceDeps); });
    registerCleanup(() => unmountEnhance?.());

    // Settings > Your data (row 95): sizes, folder links and the guarded clear flow.
    const dataStorageController = (root.rendererDataStorage || {}).createDataStorageController?.({
      windowRef, documentRef: ctx.documentRef, state,
      appendClientLog: (...a) => appendClientLog(...a), openSettingsSection: (...a) => openSettingsSection?.(...a),
      // The reload also opens the chat that took the open one's place.
      refreshSessions: createDeleteAllRefresh({ state, loadSessions: (...a) => loadSessions?.(...a), teardown: () => root.rendererSessionTeardown }),
      overlayManager: controllers.overlayManager || null,
    }) || null;
    if (dataStorageController) { dataStorageController.bind(); registerCleanup(() => dataStorageController.dispose()); }
  }

  function bindAttachments(ctx) {
    const { state, constants, dom, refs, callbacks } = ctx;
    const {
      appendClientLog,
      closeComposerPopover,
      openComposerPopover,
      escapeHtml,
      getDroppedFilePaths,
      beginAttachmentToken,
      cancelAttachmentToken,
      handleAttachmentPicker,
      prepareDroppedAttachments,
      queueInlineImageAttachment,
      registerCleanup,
      removeQueuedAttachment,
      renderAttachmentTray,
      resetAttachmentQueue,
      setDropActive,
      showToastMessage,
      suppressFileDropNavigation,
      toErrorMessage,
      updateComposerSafeOffset,
    } = callbacks;

    const attachmentEventBindings = (root.rendererAttachmentEventUtils || {}).createAttachmentEventBindings?.({
      state,
      constants: { TOAST_SOURCE: constants.TOAST_SOURCE },
      dom: {
        attachmentTray: dom.attachmentTray,
        composerAttachMenu: dom.composerAttachMenu,
        composerAttachShortcut: dom.composerAttachShortcut,
        chatInput: dom.chatInput,
        chatView: dom.chatView,
        attachFilesButton: dom.attachFilesButton,
        captureScreenButton: dom.captureScreenButton,
      },
      callbacks: {
        resetAttachmentQueue,
        removeQueuedAttachment,
        renderAttachmentTray,
        suppressFileDropNavigation,
        setDropActive,
        prepareDroppedAttachments,
        getDroppedFilePaths,
        beginAttachmentToken,
        cancelAttachmentToken,
        renderComposerPopover: (...args) => refs.getRenderComposerPopover()(...args),
        updateComposerSafeOffset,
        closeComposerPopover: (...args) => closeComposerPopover(...args),
        openComposerPopover: (...args) => openComposerPopover(...args),
        appendClientLog: (...a) => appendClientLog(...a),
        queueInlineImageAttachment,
        handleAttachmentPicker,
        showToastMessage,
        toErrorMessage,
      },
    }) || null;
    if (attachmentEventBindings) {
      attachmentEventBindings.bind();
      registerCleanup(() => attachmentEventBindings.dispose?.());
    }

  }

  root.rendererAppShellBindingsControllers = {
    bindShellEventControllers,
    bindAttachments,
    createDeleteAllRefresh,
    createSessionsChangedRefresh,
  };
})(window);
