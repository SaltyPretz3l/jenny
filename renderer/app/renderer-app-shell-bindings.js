(function (root) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const noop = () => {};

  // The failed-send notice of ONE pane: pane 0's #composerV2FailedSendNotice at
  // boot and, split view W3-1, pane 1's template node at mount (through the
  // pane composition). It scans the session `getSessionId` names and retries
  // or dismisses through that pane's shell controller. null when the composer
  // v2 render module or a node is missing.
  function mountFailedSendNotice({
    noticeNode, chatThread, getSessionId, getShellController,
    getSessionMessages, setSessionMessages, renderAll, appendClientLog = noop,
  } = {}) {
    const composerV2RenderModule = root.rendererComposerV2Render;
    if (
      !noticeNode
      || !chatThread
      || !composerV2RenderModule
      || typeof composerV2RenderModule.createComposerFailedSendNoticeRenderer !== 'function'
    ) {
      return null;
    }
    try {
      const renderer = composerV2RenderModule.createComposerFailedSendNoticeRenderer({
        noticeNode,
        chatThread,
        getCurrentSessionId: getSessionId,
        getMessagesForSession: (sessionId) => getSessionMessages(sessionId),
        getRetryAvailability: ({ failure }) =>
          getShellController()?.getFailedPayloadRetryAvailability?.(failure?.payload_id)
            || { available: false, reason: jt('app.shellBindings.failedPayloadUnavailable', 'The original failed payload is unavailable.') },
        onRetry: ({ failure }) => {
          Promise.resolve(getShellController()?.retryFailedPayload?.(failure?.payload_id))
            .catch(() => { /* startPromptSend surfaces its own send errors */ });
        },
        onDismiss: ({ sessionId, messageId, failure }) => {
          getShellController()?.dismissFailedPayload?.(failure?.payload_id);
          if (!sessionId || !messageId) return;
          const current = getSessionMessages(sessionId);
          if (!Array.isArray(current) || !current.length) return;
          let changed = false;
          const next = current.map((msg) => {
            if (!msg || String(msg.id || '').trim() !== messageId) return msg;
            if (!msg.send_failure || msg.send_failure.dismissed === true) return msg;
            changed = true;
            return { ...msg, send_failure: { ...msg.send_failure, dismissed: true } };
          });
          if (changed) {
            setSessionMessages(sessionId, next, `session_${sessionId}`);
            try { renderAll?.(); } catch (_err) { /* noop */ }
          }
        },
      });
      noticeNode.setAttribute('data-composer-v2', 'on');
      return renderer;
    } catch (error) {
      appendClientLog('WARN', 'composer.failed_send_notice_mount_failed', {
        message: String(error?.message || error || ''),
      });
      return null;
    }
  }

  function bindComposerV2Decorations(ctx) {
    const {
      state,
      documentRef,
      dom,
      controllers,
      callbacks,
    } = ctx;
    const {
      chatShellController,
      multiStreamController,
    } = controllers;
    const {
      appendClientLog,
      getSessionMessages,
      setSessionMessages,
      renderAll,
      registerCleanup,
    } = callbacks;

    if (!chatShellController?.composerV2) {
      return;
    }
    const composerV2RenderModule = root.rendererComposerV2Render;
    const composerModeChipsContainer = documentRef.querySelector('#composerModeChips');
    if (
      composerModeChipsContainer
      && composerV2RenderModule
      && typeof composerV2RenderModule.createComposerModeChipsRenderer === 'function'
    ) {
      try {
        const composerModeChipsAnnouncer = composerModeChipsContainer.querySelector('#composerModeChipsAnnouncer');
        const composerModeChipsRenderer = composerV2RenderModule.createComposerModeChipsRenderer({
          container: composerModeChipsContainer,
          controller: chatShellController.composerV2,
          getSessionId: () => state.currentSessionId,
          announcer: composerModeChipsAnnouncer,
          // Wave G: plan-mode chip state = the active session's persisted
          // plan_mode, falling back to the sticky runtime draft. Click is
          // delegated by renderer-chat-event-settings-bindings (the
          // runtime-prefs owner); render-pipeline-chrome keeps it synced.
          getPlanMode: () => {
            const active = (Array.isArray(state.sessions) ? state.sessions : [])
              .find((session) => session?.id === state.currentSessionId) || null;
            return active ? active.plan_mode === true : state.runtimeDraft?.planMode === true;
          },
        });
        registerCleanup(() => composerModeChipsRenderer?.destroy?.());
      } catch (error) {
        appendClientLog('WARN', 'composer.mode_chip_mount_failed', {
          message: String(error?.message || error || ''),
        });
      }
    }

    /* D3: model pill — chip trigger for the static #composerModelPopover
     * (which hosts the real model/effort selects, so all existing
     * population/sync/change wiring keeps working). insertAdjacentHTML so
     * the popover markup inside the slot survives the mount. */
    const composerModelPillSlot = documentRef.querySelector('#composerModelPillSlot');
    const inventoryRef = root.inventory || null;
    if (
      composerModelPillSlot
      && inventoryRef?.chip
      && !composerModelPillSlot.querySelector('[data-inv-chip="composer-model"]')
    ) {
      try {
        composerModelPillSlot.insertAdjacentHTML('afterbegin', inventoryRef.chip({
          id: 'composer-model',
          domId: 'composerModelPill',
          label: jt('app.shell.model', 'Model'),
          hasPopup: true,
          ariaControls: 'composerModelPopover',
          ariaLabel: jt('app.shell.modelAndReasoningEffort', 'Model and reasoning effort'),
          title: jt('app.shell.modelAndReasoningEffort', 'Model and reasoning effort'),
          className: 'composer-model-pill',
        }));
      } catch (error) {
        appendClientLog('WARN', 'composer.model_pill_mount_failed', {
          message: String(error?.message || error || ''),
        });
      }
    }

    /* The picker drives the hidden model and effort carrier selects, keeping
     * the existing save and reconciliation wiring untouched while it owns
     * the composer pill and popover presentation. */
    const composerModelPickerModule = root.rendererComposerModelPicker || null;
    const modelFailureActionDeps = { documentRef, windowRef: ctx.windowRef, state, reader: root.jennyModelLoadFailure, registerCleanup,
      openSettingsSection: (...a) => callbacks.openSettingsSection?.(...a), openLogs: () => callbacks.setActiveView?.('logs'),
      loadModel: (payload) => ctx.windowRef.jennyShell?.models?.load?.(payload),
      persistContext: (payload) => ctx.windowRef.jennyShell?.modelTuning?.update?.(payload),
      startPull: (tag) => controllers.modelLibrarySectionController?.startPull?.(tag), cancelPull: (tag) => controllers.modelLibrarySectionController?.cancelPull?.(tag),
    };
    root.rendererComposerModelFailureActions?.bindComposerModelFailureActions?.(modelFailureActionDeps);
    root.rendererHeroModelState?.bindHeroActions?.(modelFailureActionDeps);
    if (composerModelPickerModule && typeof composerModelPickerModule.createComposerModelPicker === 'function') {
      try {
        const composerModelPicker = composerModelPickerModule.createComposerModelPicker({ state, documentRef });
        composerModelPicker.bind();
        composerModelPicker.syncPill();
        registerCleanup(() => composerModelPicker.dispose());
      } catch (error) {
        appendClientLog('WARN', 'composer.model_picker_mount_failed', { message: String(error?.message || error || '') });
      }
    }

    /* Split view W3-3: pane 0's toolbar fit and settings summary pill (pane 1's
     * rail mounts the same pair). After the model pill, whose label it shows. */
    const composerSettingsGroup = composerModelPillSlot?.closest?.('.composer-settings-group') || null;
    if (composerSettingsGroup && typeof root.rendererPaneComposerRail?.createComposerSettingsFit === 'function') {
      try {
        const composerSettingsFit = root.rendererPaneComposerRail.createComposerSettingsFit({
          groupEl: composerSettingsGroup,
          paneRoot: documentRef.getElementById('chatPane0'),
          documentRef,
        });
        if (composerSettingsFit) {
          const recheckComposerSettingsFit = () => composerSettingsFit.recheck();
          root.addEventListener('chat-surface:rehost', recheckComposerSettingsFit);
          registerCleanup(() => {
            root.removeEventListener('chat-surface:rehost', recheckComposerSettingsFit);
            composerSettingsFit.dispose();
          });
        }
      } catch (error) {
        appendClientLog('WARN', 'composer.settings_fit_mount_failed', { message: String(error?.message || error || '') });
      }
    }
    // Row 38 item 5: a pull transition or a new recommendation repaints once per
    // microtask. A running pull's byte ticks (detail.pullProgress, 4 Hz for the
    // whole download) repaint at most once a second: the first at once, the rest
    // in one trailing paint. Settings patches its own row per tick.
    const MODEL_PROGRESS_REPAINT_MS = 1000;
    let modelRepaintQueued = false;
    let modelRepaintDisposed = false;
    let progressRepaintTimer = null;
    let progressRepaintOwed = false;
    const queueModelRepaint = () => {
      if (modelRepaintQueued || modelRepaintDisposed) return;
      modelRepaintQueued = true;
      Promise.resolve().then(() => { modelRepaintQueued = false; if (!modelRepaintDisposed) callbacks.renderAll?.(); });
    };
    const openProgressRepaintWindow = () => {
      progressRepaintTimer = ctx.windowRef.setTimeout(() => {
        progressRepaintTimer = null;
        if (!progressRepaintOwed || modelRepaintDisposed) return;
        progressRepaintOwed = false;
        queueModelRepaint();
        openProgressRepaintWindow();
      }, MODEL_PROGRESS_REPAINT_MS);
    };
    const onModelStateChanged = (event) => {
      if (modelRepaintDisposed) return;
      if (event?.detail?.pullProgress !== true) {
        progressRepaintOwed = false;
        queueModelRepaint();
        return;
      }
      if (progressRepaintTimer) {
        progressRepaintOwed = true;
        return;
      }
      queueModelRepaint();
      openProgressRepaintWindow();
    };
    ctx.windowRef.addEventListener('jenny:model-state-changed', onModelStateChanged);
    registerCleanup(() => {
      modelRepaintDisposed = true;
      if (progressRepaintTimer) ctx.windowRef.clearTimeout(progressRepaintTimer);
      ctx.windowRef.removeEventListener('jenny:model-state-changed', onModelStateChanged);
    });

    const composerV2FailedSendNotice = documentRef.querySelector('#composerV2FailedSendNotice');
    // Split view W3-1: pane 0's notice reads the session pane 0 shows (one pane:
    // currentSessionId); pane 1 mounts its own through mountFailedSendNotice.
    const composerV2FailedSendNoticeRenderer = mountFailedSendNotice({
      noticeNode: composerV2FailedSendNotice,
      chatThread: dom.chatTimeline,
      getSessionId: () => root.rendererPaneVisibilityUtils?.resolvePaneSessionId?.(state, 0) ?? state.currentSessionId,
      getShellController: () => chatShellController,
      getSessionMessages,
      setSessionMessages,
      renderAll,
      appendClientLog,
    });
    if (composerV2FailedSendNoticeRenderer) registerCleanup(() => composerV2FailedSendNoticeRenderer?.destroy?.());

    if (
      dom.sendButton
      && composerV2RenderModule
      && typeof composerV2RenderModule.createComposerBlockedSendTooltipRenderer === 'function'
    ) {
      try {
        const composerBlockedSendTooltipRenderer = composerV2RenderModule.createComposerBlockedSendTooltipRenderer({
          sendButton: dom.sendButton,
          getReason: () => {
            const reasons = composerV2RenderModule.BLOCKED_SEND_REASONS || {};
            const runtimeHelper = root.jennyModelLoadFailure
              || (typeof require === 'function' ? require('../shared/model-load-failure') : null);
            const cloudOrTeamImmediate = Boolean(runtimeHelper?.isImmediateSendAllowedWhileModelLoads?.(state, state.currentSessionId));
            // A model load is the reason Send is off for local chats, session or not (F6).
            const modelLoading = !cloudOrTeamImmediate && composerV2RenderModule.describeModelLoading?.(state.backend);
            if (modelLoading) return modelLoading;
            const heroView = root.rendererHeroModelState?.deriveHeroView(state);
            if (heroView?.kind === 'noModel' || heroView?.kind === 'downloading') return root.rendererHeroModelState.heroCopy(heroView).composerLine;
            const sessionId = String(state.currentSessionId || '').trim();
            if (!sessionId) return reasons.NO_SESSION;
            if (!state.auth?.authenticated) return reasons.NOT_AUTHENTICATED;
            if (state.backend?.phase === 'preflight') return reasons.BACKEND_PREFLIGHT;
            const runtimeReady = runtimeHelper?.isBackendRuntimeReady
              ? runtimeHelper.isBackendRuntimeReady(state.backend)
              : state.backend?.phase === 'ready';
            if (state.backend?.phase && !runtimeReady) return reasons.BACKEND_NOT_READY;
            const sessionForBatch = (state.sessions || []).find((s) => s && s.id === sessionId);
            if (sessionForBatch && sessionForBatch.pending_question_batch) return reasons.INTERACTIVE_PENDING;
            const sessionBusy = Boolean(multiStreamController?.isSessionStreaming?.(sessionId))
              || Boolean(state.activeStreamSessionId && state.activeStreamSessionId === sessionId);
            if (sessionBusy) return reasons.STREAMING;
            const draft = String(dom.chatInput?.value || '').trim();
            const hasAttachments = Array.isArray(state.attachments?.queued) && state.attachments.queued.length > 0;
            if (!draft && !hasAttachments) return reasons.EMPTY_DRAFT;
            // The composer vision gate's sr-only reason (#composerSendDisabledReason) beats the generic fallback.
            return String(dom.sendButton.ownerDocument?.getElementById?.('composerSendDisabledReason')?.textContent || '').trim() || reasons.UNAVAILABLE;
          },
        });
        registerCleanup(() => composerBlockedSendTooltipRenderer?.destroy?.());
      } catch (error) {
        appendClientLog('WARN', 'composer.blocked_send_tooltip_mount_failed', {
          message: String(error?.message || error || ''),
        });
      }
    }
  }

  const { bindShellEventControllers, bindAttachments } = root.rendererAppShellBindingsControllers;

  function registerShellCleanups(ctx) {
    const { windowRef, documentRef, state, controllers, modules, refs, callbacks, constants } = ctx;
    const {
      chatShellController,
      settingsShellController,
      contextPanelController,
      workspaceChromeController,
      workspaceStateController,
      chatWayfinderController,
      thinkingIndicator,
      lifecycleController,
      shellStatusController,
    } = controllers;
    const {
      disposeComposerHolo,
      disposeViewportController,
      refreshSnapshots,
      registerCleanup,
    } = callbacks;

    chatShellController?.bind?.();
    registerCleanup(() => chatShellController?.dispose?.());
    /* The composer queue strip renders from the chrome module, which owns no
     * teardown; its listeners are released with the rest of the chat shell
     * (the sibling outbox strip is disposed inside the chat shell controller). */
    registerCleanup(() => {
      const queueHost = windowRef?.document?.getElementById?.('runtimeQueue');
      globalThis.rendererRuntimeQueueView?.disposeRuntimeQueueRender?.(queueHost);
    });
    /* Pause sits beside Stop in the composer, built here through the inventory
     * button primitive (index.html carries no markup for it). The chrome owns
     * whether it shows and what it says; the durable-send controller owns every
     * notice; this is only the control and its click, so both live and die with
     * the chat shell. */
    const turnPauseModule = root.rendererTurnPauseInteraction || {};
    const pauseTurnButton = turnPauseModule.mountTurnPauseButton?.({
      anchor: documentRef?.getElementById?.('stopStreamButton'),
      actionButton: windowRef.inventoryActionButton,
    }) || null;
    const turnPauseInteraction = turnPauseModule.createTurnPauseInteraction?.({
      button: pauseTurnButton,
      state,
      getCurrentSessionId: () => state.currentSessionId,
      appendClientLog: callbacks.appendClientLog,
    });
    registerCleanup(() => {
      turnPauseInteraction?.dispose?.();
      pauseTurnButton?.remove?.();
    });
    /* Desktop (OS) notifications: candidates from turn terminals (the stream
     * handler reads it off state) and new "Needs you" rows; main gates and
     * shows them, and a toast click comes back here to open its chat. */
    const desktopNotificationsController = root.rendererDesktopNotifications?.createDesktopNotificationsController?.({
      windowRef,
      documentRef,
      state,
      callbacks: {
        activateWorkspaceSession: (...a) => callbacks.activateWorkspaceSession?.(...a),
        appendClientLog: (...a) => callbacks.appendClientLog?.(...a),
        showToastMessage: (...a) => callbacks.showToastMessage?.(...a),
      },
    }) || null;
    state.desktopNotificationsController = desktopNotificationsController;
    registerCleanup(() => {
      desktopNotificationsController?.dispose?.();
      if (state.desktopNotificationsController === desktopNotificationsController) state.desktopNotificationsController = null;
    });
    /* The "Needs you" inbox: one pinned section at the top of the Chats panel
     * listing every wait across every session, opened or not, plus its count
     * badge beside the titlebar health pill (a sibling of that slot, because
     * the pill rewrites its own innerHTML). It owns no clock -- the workspace
     * chrome calls render() on the passes that already refresh the panel and
     * the session strip. It lives on state so those passes can reach it. */
    const attentionInboxController = root.rendererAttentionInbox?.createAttentionInboxController?.({
      windowRef,
      documentRef,
      state,
      host: documentRef?.getElementById?.('attentionInbox'),
      badgeAnchor: documentRef?.getElementById?.('workbenchHealthPillSlot'),
      actionButton: windowRef.inventoryActionButton,
      facts: windowRef.toolCallUtils,
      onInboxRows: (rows, quiet) => desktopNotificationsController?.onInboxRows?.(rows, quiet),
      getPendingQuestionCards: () => controllers.multiStreamController?.getPendingQuestionCards?.(),
      callbacks: {
        openSession: (...a) => callbacks.activateWorkspaceSession?.(...a),
        setActiveView: (...a) => callbacks.setActiveView?.(...a),
        showChatsPanel: () => { root.rendererChatWorkbenchController?.revealView?.('chats'); return root.rendererChatWorkbenchController?.isViewVisible?.('chats') === true; },
        appendClientLog: (...a) => callbacks.appendClientLog?.(...a),
        showComposerActionError: (...a) => callbacks.showComposerActionError?.(...a),
        rereadChat: (id) => {
          void state.runtimeSendController?.refreshSessionRows?.(id, { fresh: true });
          void controllers.lifecycleController?.reloadSessionMessages?.(id, { idle: true });
        },
        renderChat: () => callbacks.renderAll?.(), // a waiting request arrived, left or was answered (row 186)
      },
    }) || null;
    state.attentionInboxController = attentionInboxController;
    attentionInboxController?.render?.();
    registerCleanup(() => {
      attentionInboxController?.dispose?.();
      if (state.attentionInboxController === attentionInboxController) state.attentionInboxController = null;
    });
    /* The "While you were away" reader lives on state from boot, because Home
     * may never be visited: the Chats panel's row marks and its arrival reads
     * need it. The Home dashboard adopts this instance when it constructs. Its
     * changes repaint the chat rows through one coalesced renderSessions (Home
     * repaints itself; a renderAll here slowed view switches). */
    const awayDigestModule = root.rendererDashboardWidgetAwayDigest;
    const awayDigestReader = state.awayDigestReader || awayDigestModule?.createAwayDigestReader?.({
      windowRef, documentRef, state, callbacks: { appendClientLog: (...a) => callbacks.appendClientLog?.(...a) },
    }) || null;
    if (awayDigestReader) {
      const ownsAwayDigestReader = !state.awayDigestReader;
      state.awayDigestReader = awayDigestReader;
      let awayDigestRepaintQueued = false;
      const unsubscribeAwayDigest = awayDigestReader.subscribe?.(() => {
        if (awayDigestRepaintQueued) return;
        awayDigestRepaintQueued = true;
        Promise.resolve().then(() => {
          awayDigestRepaintQueued = false;
          try { if (typeof callbacks.renderSessions === 'function') callbacks.renderSessions(); else callbacks.renderAll?.(); } catch (_err) { /* noop */ }
        });
      });
      registerCleanup(() => {
        unsubscribeAwayDigest?.();
        if (!ownsAwayDigestReader) return;
        awayDigestReader.dispose?.();
        if (state.awayDigestReader === awayDigestReader) state.awayDigestReader = null;
      });
    }
    registerCleanup(() => settingsShellController?.dispose?.());
    if (contextPanelController) {
      contextPanelController.bind();
      registerCleanup(() => contextPanelController.dispose?.());
    }
    registerCleanup(() => workspaceChromeController?.dispose?.());
    registerCleanup(() => workspaceStateController?.dispose?.());
    registerCleanup(() => modules.contextUsageModule?.clearAllUsage?.());
    registerCleanup(() => disposeViewportController?.());
    chatWayfinderController?.bind?.();
    registerCleanup(() => chatWayfinderController?.dispose?.());
    // Row 196 C7: the pause line (Resume, Stop) under the held computer step.
    const computerPauseLine = root.rendererComputerStepDisplay?.mountComputerPauseLine?.({ document: documentRef, getCurrentSessionId: () => state.currentSessionId, shell: windowRef.jennyShell });
    registerCleanup(() => computerPauseLine?.dispose?.());
    registerCleanup(() => {
      const frame = refs.thinkingIndicatorRenderFrame.get();
      if (frame) {
        windowRef.cancelAnimationFrame(frame);
        refs.thinkingIndicatorRenderFrame.set(0);
      }
      thinkingIndicator?.dispose?.();
    });
    registerCleanup(() => disposeComposerHolo?.());
    // includeModels:false is load-bearing, not a micro-optimisation. This poller
    // is created unconditionally with autoStart and is NOT view-gated, so on the
    // chat view it still ticks every 15s. Passing no options left
    // refreshOptions.includeModels undefined, which passes the `!== false` test
    // in renderer-snapshot-refresh.js -- so every tick ran full Ollama catalog
    // discovery: 2 loopback HTTP calls, an atomic catalog-cache file replace and
    // an INFO log, up to 480 requests and 240 file replaces an hour.
    //
    // Model-inclusive refreshes still happen at the three points that need them:
    // the model-library controller's refreshModelPickers below (no options → keeps
    // models), settings/models section activation via ensureSettingsSectionReady,
    // and the post-load/pull terminal state.
    const refreshSnapshotsPoller = (globalThis.rendererSettingsSnapshotPoll || {}).createSnapshotPoller?.({
      windowRef, task: () => refreshSnapshots({ includeModels: false }), intervalMs: 15000,
    }) || null;
    registerCleanup(() => refreshSnapshotsPoller?.stop());
    registerCleanup(() => {
      if (lifecycleController && typeof lifecycleController.disposeLifecycleController === 'function') {
        try { lifecycleController.disposeLifecycleController(); } catch (_e) { /* best-effort teardown */ }
      }
    });
    registerCleanup(() => {
      if (shellStatusController && typeof shellStatusController.dispose === 'function') {
        try { shellStatusController.dispose(); } catch (_e) { /* best-effort teardown */ }
      }
    });
    settingsShellController?.bind?.();
    settingsShellController?.ensureSettingsSectionReady?.('proactive');
    settingsShellController?.ensureSettingsSectionReady?.('memories');

    // Model library (Settings > Models "Model library" group): self-contained
    // sibling controller. Reuses refreshSnapshots (models.list + renderSettings)
    // as the shared picker-refresh path so the Composer model selector stays in sync.
    const modelTuningConfirmFactory = windowRef.rendererIdeConfirmDialog?.createIdeConfirmDialog;
    const modelTuningHelpOverlayFactory = windowRef.inventoryHelpOverlay?.createHelpOverlay;
    const modelTuningConfirmDialog = typeof modelTuningConfirmFactory === 'function'
      && typeof modelTuningHelpOverlayFactory === 'function'
      ? modelTuningConfirmFactory({
        document: documentRef || windowRef.document,
        actionButton: windowRef.inventoryActionButton,
        helpOverlayFactory: modelTuningHelpOverlayFactory,
        hostId: 'modelTuningContextRestartConfirmOverlay',
      })
      : null;
    // The Tune drawer's scripts load on its first open (feature manifest `modelTuning`); the real controller is
    // built then, behind this stand-in with the same open/close/dispose surface.
    let modelTuningDrawer = null;
    let modelTuningDrawerDisposed = false;
    const buildModelTuningDrawer = () => modelTuningDrawer || (modelTuningDrawer = (windowRef.rendererModelTuningDrawer || {})
      .createModelTuningDrawerController?.({
        state,
        windowRef,
        documentRef: documentRef || windowRef.document,
        overlayManager: controllers.overlayManager || null,
        getStreamingSessionIds: () => controllers.multiStreamController?.getStreamingSessionIds?.()
          || (String(state.activeStreamSessionId || '').trim() ? [String(state.activeStreamSessionId).trim()] : []),
        confirmDialog: modelTuningConfirmDialog,
        onEngineSettingsChanged: (localEngines) => modelLibrarySectionController?.syncEngineSettings?.(localEngines),
        onContextApplied: () => modelLibrarySectionController?.syncContext?.(),
      }) || null);
    const modelTuningDrawerController = {
      async open(...args) {
        if (!windowRef.rendererModelTuningDrawer) {
          // The loader logs a failed load; the drawer then stays closed.
          await windowRef.rendererFeatureScriptManifest?.sharedLoader(windowRef, {
            appendClientLog: (...a) => callbacks.appendClientLog?.(...a),
          }).ensureGroup('modelTuning').catch(() => false);
        }
        if (modelTuningDrawerDisposed) return false;
        return buildModelTuningDrawer()?.open?.(...args) ?? false;
      },
      close: (...args) => modelTuningDrawer?.close?.(...args),
      dispose() { modelTuningDrawerDisposed = true; modelTuningDrawer?.dispose?.(); },
    };
    controllers.modelTuningDrawerController = modelTuningDrawerController;
    windowRef.rendererModelTuningDrawerController = modelTuningDrawerController;
    registerCleanup(() => {
      modelTuningDrawerController?.dispose?.();
      if (windowRef.rendererModelTuningDrawerController === modelTuningDrawerController) {
        windowRef.rendererModelTuningDrawerController = null;
      }
    });
    const modelLibrarySectionController = controllers.modelLibrarySectionController = (windowRef.rendererSettingsModelLibrarySection || {})
      .createModelLibrarySectionController?.({
        state,
        windowRef,
        documentRef: documentRef || windowRef.document,
        appendClientLog: (...a) => callbacks.appendClientLog?.(...a),
        showToastMessage: (...a) => callbacks.showToastMessage?.(...a),
        refreshModelPickers: () => Promise.resolve(callbacks.refreshSnapshots?.()).catch(() => null),
        openModelTuning: (modelId, restoreFocusTo, options) => modelTuningDrawerController?.open?.(modelId, restoreFocusTo, options),
        openDiagnostics: () => callbacks.setActiveView?.('logs'),
      }) || null;
    modelLibrarySectionController?.bind?.();
    modelLibrarySectionController?.render?.();
    registerCleanup(() => modelLibrarySectionController?.dispose?.());
    // Flag-gated Settings sibling controllers (MCP servers + Knowledge folders
    // in the Tools card, Ollama engine health in the Models card): created +
    // bound in the sibling bindings file to keep this file under the line
    // ceiling. Their flags are absent from the boot seed and hydrate AFTER this
    // runs, so bootstrapAppShell re-activates them via reactivateSettingsSections
    // once the real flags land (the 0d0118d hydration-race class).
    const settingsSectionsBinding = (root.rendererAppShellBindingsMcp || {})
      .bindSettingsSectionControllers?.({
        state, windowRef, documentRef: documentRef || windowRef.document, callbacks, constants, registerCleanup, controllers,
      }) || null;
    controllers.settingsShellController?.setDynamicSectionSync?.(() => {
      settingsSectionsBinding?.syncScope?.();
    });
    ctx.controllers.reactivateSettingsSections = () => {
      settingsSectionsBinding?.reactivate?.();
      modelLibrarySectionController?.syncFeatureState?.();
    };

    // Workspace-root nudge (Step 7): self-contained sibling controller. No
    // change-event API exists for the workspace root (grepped), so
    // re-evaluation piggybacks on the
    // same 15s snapshot-refresh cadence as refreshSnapshotsIntervalId above,
    // plus an explicit re-render right after the picker action resolves.
    const workspaceRootNudgeController = (windowRef.rendererWorkspaceRootNudge || {}).createWorkspaceRootNudgeController?.({
      state, windowRef,
      documentRef: documentRef || windowRef.document,
      appendClientLog: (...a) => callbacks.appendClientLog?.(...a), chooseWorkspaceRoot: (...a) => callbacks.chooseWorkspaceRoot?.(...a),
      getProjectSwitcher: (...a) => callbacks.getProjectSwitcher?.(...a),
      // "Use <folder>" adopts the workspace project; the list reload picks up
      // the chat's new project attribution without a page reload.
      refreshSessions: () => callbacks.loadSessions?.(state.currentSessionId, { skipOpenCurrent: true }),
    }) || null;
    controllers.workspaceRootNudgeController = workspaceRootNudgeController; workspaceRootNudgeController?.bind?.(); workspaceRootNudgeController?.render?.();
    const workspaceRootNudgePoller = (globalThis.rendererSettingsSnapshotPoll || {}).createSnapshotPoller?.({
      windowRef,
      task: () => {
        workspaceRootNudgeController?.render?.();
        // Same tick keeps the Model library rows in sync with state.modelList
        // (refreshed by the shell's periodic refreshSnapshots) — cheap no-op
        // render-skip when nothing changed.
        modelLibrarySectionController?.syncFromState?.();
      },
      intervalMs: 15000,
    }) || null;
    registerCleanup(() => workspaceRootNudgePoller?.stop());
    registerCleanup(() => workspaceRootNudgeController?.dispose?.());
  }

  async function reconcileBackendStatusAfterBindings(ctx) {
    const { state, windowRef, callbacks } = ctx;
    const {
      appendClientLog,
      applySetupBackendStatus,
      getRendererElapsedMs,
      handleLifecycleBackendStatus,
      loadSessions,
      refreshApprovedMemories,
      refreshDefaultChatTimelineBatch4Preference,
      refreshPendingMemories,
      refreshSnapshots,
      renderAll,
      runStartupAuditAutoSend,
      syncBackendActivityFromStatus,
    } = callbacks;

    if (!windowRef.jennyShell?.backend?.getStatus) {
      return;
    }
    try {
      const backendStatus = await windowRef.jennyShell.backend.getStatus();
      const previousPhase = String(state.backend?.phase || '').trim().toLowerCase();
      const nextPhase = String(backendStatus?.phase || '').trim().toLowerCase();
      const runtimeHelper = root.jennyModelLoadFailure
        || (typeof require === 'function' ? require('../shared/model-load-failure') : null);
      const previousRuntimeReady = runtimeHelper?.isBackendRuntimeReady
        ? runtimeHelper.isBackendRuntimeReady(state.backend)
        : previousPhase === 'ready';
      const nextRuntimeReady = runtimeHelper?.isBackendRuntimeReady
        ? runtimeHelper.isBackendRuntimeReady(backendStatus)
        : nextPhase === 'ready';
      const previousSettled = previousRuntimeReady || previousPhase === 'failed';
      const nextTransient = !nextPhase || nextPhase === 'starting' || nextPhase === 'retrying';
      if (previousSettled && nextTransient) {
        return;
      }
      const phaseChanged = previousPhase !== nextPhase || previousRuntimeReady !== nextRuntimeReady;
      const detailChanged = String(state.backend?.detail || '') !== String(backendStatus?.detail || '');
      const stageChanged = String(state.backend?.startupStage || '') !== String(backendStatus?.startupStage || '');
      if (!phaseChanged && !detailChanged && !stageChanged) {
        return;
      }
      state.backend = backendStatus;
      refreshDefaultChatTimelineBatch4Preference();
      syncBackendActivityFromStatus(backendStatus);
      handleLifecycleBackendStatus(backendStatus);
      try { applySetupBackendStatus(backendStatus); } catch (_setupStatusErr) { /* ignore */ }
      if (nextRuntimeReady && !previousRuntimeReady) {
        appendClientLog('INFO', 'renderer.backend_ready_reconciled', {
          elapsedMs: getRendererElapsedMs(),
          startupStage: backendStatus?.startupStage || '',
          startupMs: Number(backendStatus?.startupMs || 0),
          previousPhase,
        });
        state.auth = await windowRef.jennyShell.auth.getState();
        if (state.auth.authenticated) {
          // #9: only one path loads sessions/snapshots per ready transition. See the
          // backend.onStatus handler in renderer-chat-event-utils.js -- whichever
          // observes 'ready' first sets the guard; the other skips the duplicate load.
          if (!state.backendReadyLoadHandled) {
            state.backendReadyLoadHandled = true;
            await loadSessions();
            await refreshSnapshots();
          }
          Promise.allSettled([
            refreshApprovedMemories({ force: true }),
            refreshPendingMemories({ force: true }),
          ]).then((results) => {
            const rejected = results.filter((result) => result.status === 'rejected');
            if (!rejected.length) {
              return;
            }
            appendClientLog('WARN', 'chat.reconcile_memories_failed', {
              message: rejected.map((result) => String(result.reason?.message || result.reason || '')).join(' | '),
            });
          });
        }
      }
      if (nextPhase === 'ready') {
        await runStartupAuditAutoSend();
      }
      renderAll();
    } catch (error) {
      appendClientLog('WARN', 'renderer.backend_status_reconcile_failed', {
        message: error?.message || String(error),
      });
    }
  }

  async function bootstrapAppShell(ctx) {
    const { state, constants, controllers, callbacks, windowRef } = ctx;
    const {
      activateSurfaceEffect,
      appendClientLog,
      applySurfaceEffect,
      bootstrap,
      ensureComposerFeatureStateLoaded,
      hydrateCachedLazyShellState,
      initSetupController,
      isDisposed,
      logSurfaceEffectFailure,
      queueDeferredStartupTask,
      queueStartupLazyHydration,
      refreshComposerToolToggles,
      refreshWorkspaceRootState,
      renderAll,
      runStartupAuditAutoSend,
      showShellErrorToast,
      signalRendererReadyOnce,
      syncWorkspaceFromStore,
    } = callbacks;
    try {
      // A disposed owner stops at every await: re-binding would leak listeners.
      // Neither read depends on the session list, so both overlap the bootstrap round trips.
      const earlyHydration = [refreshWorkspaceRootState, ensureComposerFeatureStateLoaded].map((read) => {
        const pending = Promise.resolve().then(read);
        pending.catch(() => {}); // settled below; a bootstrap throw must not leave it unhandled
        return pending;
      });
      await bootstrap({ signalRendererReadyOnce });
      if (isDisposed()) return;
      const hydrationResults = await Promise.allSettled([syncWorkspaceFromStore(), ...earlyHydration]);
      if (isDisposed()) return;
      // Composer feature hydration reports its own failures internally.
      ['workspace', 'workspace_root'].forEach((operation, index) => {
        if (hydrationResults[index].status !== 'rejected') { return; }
        appendClientLog('WARN', `${operation}.bootstrap_failed`, {
          message: String(hydrationResults[index].reason?.message || hydrationResults[index].reason || '').slice(0, 500),
        });
      });
      // Reconcile the nudge after authoritative feature/root state lands.
      controllers.workspaceRootNudgeController?.render?.();
      // Same placeholder-flag boot race: the Settings sibling controllers bound
      // in registerShellCleanups before the real knowledge_layer /
      // ollama_tray_remediation flags landed, so their groups never mounted.
      // Re-activate now that the real flags are in state.
      controllers.reactivateSettingsSections?.();
      // The first setActiveView ran on placeholder flags (top_nav_shell absent);
      // re-apply chrome now that the real flags are in state. The startup
      // overlay still covers the workspace, so no visible double-layout.
      windowRef.rendererTopNavShellController?.applyViewChrome?.();
      // Same placeholder-flag boot race: the palette's first bind saw no
      // command_palette key and disarmed itself. Re-entrant no-op if bound.
      controllers.commandPaletteController?.bind?.();
      controllers.chatShellController?.bind?.();
      hydrateCachedLazyShellState();
      await reconcileBackendStatusAfterBindings(ctx);
      if (isDisposed()) return;
      controllers.shellStatusController?.notifyShellHydrated?.();
      // Home and Workspace report their own view readiness; every view also requires shared hydration. Any other
      // view is ready here: the Board loads its page behind the lifted curtain and reports nothing, so a list of
      // named views held its launch for the backstop.
      if (state.ui.activeView === 'settings') {
        try { await controllers.settingsShellController?.ensureSettingsPage?.(); } catch (_error) { /* load failure cannot block boot */ }
        if (isDisposed()) return;
      }
      if (!['home', 'ide'].includes(state.ui.activeView)) {
        controllers.shellStatusController?.notifyBootViewReady?.();
      }
      try { await initSetupController(); } catch (_setupInitErr) { /* logged inside controller */ }
      if (isDisposed()) return;
      renderAll();
      try {
        applySurfaceEffect();
        activateSurfaceEffect(state.ui.appearance.surfaceEffectId || 'none');
      } catch (err) {
        logSurfaceEffectFailure(constants.SURFACE_EFFECT_STAGES.ACTIVATE, state.ui.appearance.surfaceEffectId, err);
      }
      signalRendererReadyOnce();
      await runStartupAuditAutoSend();
      if (isDisposed()) return;
      queueStartupLazyHydration();

      queueDeferredStartupTask(
        () => refreshComposerToolToggles(),
        { event: 'composer.tool_toggles_bootstrap_failed', rerender: true }
      );
      // Keep the composer tools chip in sync when tools.* config changes from
      // any surface (Settings view, chip popover, another window).
      if (windowRef.jennyShell?.features?.onChanged) {
        callbacks.registerCleanup(windowRef.jennyShell.features.onChanged(() => {
          refreshComposerToolToggles().catch(() => {});
        }));
      }
      if (windowRef.jennyShell?.llamaServer?.onHfGgufDownloadProgress) {
        callbacks.registerCleanup(windowRef.jennyShell.llamaServer.onHfGgufDownloadProgress((snapshot) => {
          const prev = state.hfDownload;
          const startedAt = snapshot?.state === 'running'
            ? (prev?.state === 'running' && prev?.versionId === snapshot?.versionId ? prev.startedAt : Date.now())
            : 0;
          state.hfDownload = snapshot && typeof snapshot === 'object' ? { ...snapshot, startedAt } : null;
          if (snapshot?.state === 'done' && typeof callbacks.refreshSnapshots === 'function') {
            callbacks.refreshSnapshots().catch(() => {});
          }
          renderAll();
        }));
      }
    } catch (error) {
      appendClientLog('ERROR', 'renderer.bootstrap_failed', {
        message: error?.message || String(error),
        stack: error?.stack || '',
      });
      try {
        windowRef.jennyShell?.diagnostics?.reportRendererError?.({
          phase: 'bootstrap',
          message: error?.message || String(error),
          stack: error?.stack || '',
        });
      } catch (_diagnosticError) {
        // Best-effort only.
      }
      try {
        showShellErrorToast(jt('app.shell.startupProblem', 'Jenny hit a startup problem, but the shell is opening so you can recover.'), {
          title: jt('app.shell.startupErrorTitle', 'Startup Error'),
          source: constants.TOAST_SOURCE.chatStream,
          dedupeKey: `${constants.TOAST_SOURCE.chatStream}:startup-error`,
        });
      } catch (_toastError) {
        // Best-effort only.
      }
      // Unexpected bootstrap failure releases both readiness gates so the shell remains recoverable.
      signalRendererReadyOnce();
      controllers.shellStatusController?.notifyShellHydrated?.();
      controllers.shellStatusController?.notifyBootViewReady?.();
    }
  }

  async function bindAppShell(ctx = {}) {
    const normalized = {
      windowRef: root,
      documentRef: root.document,
      constants: {},
      dom: {},
      controllers: {},
      modules: {},
      refs: {},
      callbacks: {},
      ...ctx,
    };
    normalized.callbacks = {
      appendClientLog: noop,
      isDisposed: () => false,
      registerCleanup: noop,
      ...normalized.callbacks,
    };
    // The window cluster binds itself at script load; this hands it the client
    // logger (idempotent: never a second set of listeners).
    root.rendererWindowControlsUtils?.bindShellWindowControls?.({
      documentRef: normalized.documentRef,
      windowRef: normalized.windowRef,
      appendClientLog: normalized.callbacks.appendClientLog,
    });
    bindComposerV2Decorations(normalized);
    (root.rendererAppShellBindingsOverlayManager || {}).bindOverlayManager?.(normalized);
    bindShellEventControllers(normalized);
    bindAttachments(normalized);
    (root.rendererAppShellBindingsDisplayMedia || {}).bindDisplayMediaPicker?.(normalized);
    registerShellCleanups(normalized);
    await bootstrapAppShell(normalized);
  }

  root.rendererAppShellBindings = {
    bindAppShell,
    mountFailedSendNotice,
  };
})(window);
