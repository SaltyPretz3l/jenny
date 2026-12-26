/* renderer/chat/renderer-chat-shell-subscriptions.js owns pane 0's shell
 * push subscriptions: the diagnostics log stream (rAF-coalesced, deferred
 * while hidden, forwarding Ollama tray conflicts and failed deferred Settings
 * applies as toasts), backend status (ready-time
 * session / snapshot / memory loads and in-flight send recovery), lifecycle
 * progress, and auth state, with the transition fence that stops a stale
 * async load and the signed-out renderer reset. renderer-chat-event-utils.js
 * creates it per chat-event binding and loads after it. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatShellSubscriptions = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const DEFERRED_SETTINGS_APPLY_FAILED_EVENT = 'sidecar.deferred_config_refresh_failed';

  function createChatShellSubscriptions(deps) {
    const {
      state,
      callbacks,
      TOAST_SOURCE,
      thinkingController,
      backendRecoveryUtils,
      asyncFence,
      clearThreadBranchCollapseState,
    } = deps;
    const {
      renderAll,
      renderLogs,
      pushIncomingLog,
      syncBackendActivityFromStatus,
      appendClientLog,
      getRendererElapsedMs,
      loadSessions,
      refreshSnapshots,
      refreshApprovedMemories, refreshComposerToolToggles = async () => {},
      resetArtifactsState,
      resetAttachmentQueue,
      closeComposerPopover,
      hideAssistantSprite,
      setFollowLatest,
      dismissToast,
      showToastMessage,
      reportError = null,
      handleLifecycleProgress,
      handleLifecycleBackendStatus,
      clearChatSendLifecycle = () => false,
      openSettingsSection,
    } = callbacks;

    // The optional Ollama tray-remediation module is resolved lazily across the browser/CommonJS seam.
    function resolveOllamaTrayToastModule() {
      const globalScope = typeof globalThis !== 'undefined' ? globalThis : null;
      return (globalScope && globalScope.rendererOllamaTrayToast)
        || (typeof require === 'function'
          ? (() => {
            try {
              return require('../shell/renderer-ollama-tray-toast');
            } catch (_error) {
              return null;
            }
          })()
          : null);
    }

    function forwardOllamaTrayConflictLogEntry(entry) {
      const trayToastModule = resolveOllamaTrayToastModule();
      if (!trayToastModule || typeof trayToastModule.handleOllamaTrayConflictLogEntry !== 'function') {
        return;
      }
      const bridge = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.ollamaTray) || null;
      const featureFlags = (state.features && state.features.featureFlags) || {};
      trayToastModule.handleOllamaTrayConflictLogEntry(entry, {
        showToast: showToastMessage,
        bridge,
        featureFlags,
        navigate: (sectionId) => openSettingsSection(sectionId, { source: 'ollama_tray_remediation' }),
        appendClientLog,
        dismissToast,
      });
    }

    // A Settings save made while a model loads resolves at once and applies on
    // settle (managed-sidecar-lifecycle.js); when that apply fails, its WARN is
    // the only signal, so it becomes a toast.
    function forwardDeferredSettingsApplyFailure(entry) {
      if (!entry || entry.event !== DEFERRED_SETTINGS_APPLY_FAILED_EVENT) return;
      if (typeof showToastMessage !== 'function') return;
      showToastMessage(
        jt('chat.events.deferredSettingsApplyFailed', 'Your settings change was saved, but Jenny could not apply it after the model finished loading. It will take effect the next time Jenny restarts or a setting changes.'),
        {
          title: jt('chat.events.deferredSettingsApplyFailedTitle', 'Settings change not applied yet'),
          tone: 'warning',
          source: TOAST_SOURCE?.settings,
          dedupeKey: 'settings-refresh:deferred-apply',
        }
      );
    }

    // Chats are written to disk a moment after each change; when that write fails, this log line is the only signal.
    function forwardChatSaveFailure(entry) {
      if (!entry || entry.event !== 'store.debounced_write_failed' || typeof showToastMessage !== 'function') return;
      const data = entry.details || entry.data || {};
      if (!/[\\/]sessions[\\/]/.test(String(data.filePath || ''))) return;
      showToastMessage(
        jt('chat.events.chatSaveFailed', 'Your latest changes are only in memory and can be lost when Jenny closes. Check that the disk has free space and that Jenny may write to its data folder, then change the chat again.'),
        {
          title: jt('chat.events.chatSaveFailedTitle', 'Jenny could not save a chat to disk'),
          tone: 'danger',
          sticky: true,
          source: 'shell.chat-save',
          dedupeKey: 'chat-save-failed',
        }
      );
    }

    function recoverInflightSendsForUnusableBackend(payload) {
      return backendRecoveryUtils.recoverInflightSendsForUnusableBackend({
        payload,
        state,
        clearChatSendLifecycle,
        getMultiStreamController: () => globalThis.rendererMultiStreamController || null,
        appendClientLog,
        showToastMessage,
        reportError,
        toastSource: TOAST_SOURCE.chatStream,
      });
    }

    const transitionFence = asyncFence.createDisposalFence();
    const transitionGate = asyncFence.createGenerationGate();

    function beginTransition() {
      transitionGate.bump();
      return transitionGate.capture();
    }

    function isCurrentTransition(token) {
      return !transitionFence.isDisposed() && transitionGate.isCurrent(token);
    }

    function clearSignedOutRendererState() {
      globalThis.rendererMultiStreamController?.dispose?.();
      state.sessions = [];
      state.sessionsRevision = (state.sessionsRevision || 0) + 1;
      state.currentSessionId = ''; callbacks?.resetPanes?.(); // split view W1-4c: back to one blank pane
      state.messagesBySession.clear();
      state.turnEventsBySession?.clear?.();
      state.sessionMessageAccessOrder?.clear?.();
      state.pendingStreams.clear();
      state.streamDeltaKindByStream?.clear?.();
      state.streamThinkingStatusByStream.clear();
      state.toolCallsByStream.clear();
      state.pendingToolApprovals.clear();
      state.queuedSendBySession?.clear?.();
      state.turnClockBySession?.clear?.();
      state.sendOutboxController?.clearAll?.();
      state.sendOutboxBySession?.clear?.();
      state.ui?.chatSendLifecycleBySession?.clear?.();
      state.ui?.chatSendFailuresBySession?.clear?.();
      const composerV2 = state.ui?.composerV2;
      if (composerV2 && typeof composerV2 === 'object') {
        composerV2.draftsBySession?.clear?.();
        composerV2.lifecycleBySession?.clear?.();
      }
      state.activeStreamId = '';
      state.activeStreamSessionId = '';
      state.sendPreflight = null;
      state.runtimeDraft = {
        preferredModel: '',
        reasoningEffort: 'default',
        runMode: state.defaultRunMode || 'ask',
        planMode: false,
        contextPreferences: {
          includePersonality: true,
          includeMemory: true, memoryOptOut: false,
        },
      };
      state.memoryManager.memories = [];
      state.memoryManager.loading = false;
      state.memoryManager.loaded = false;
      state.memoryManager.unavailable = false;
      state.memoryManager.status = jt('chat.events.signInToLoadMemories', 'Sign in to load approved memories.');
      state.memoryManager.filter = 'all';
      state.memoryManager.searchQuery = '';
      state.memoryManager.draftsById.clear();
      state.memoryManager.pendingActionById.clear();
      state.sendReceiptController?.clearFailedPayloads?.();
      globalThis.rendererComposerSessionStateController?.clearAll?.();
      resetAttachmentQueue();
      state.interactiveDraftsBySession.clear();
      if (
        state.ui?.interactiveRecapExpandedBySession
        && typeof state.ui.interactiveRecapExpandedBySession.clear === 'function'
      ) {
        state.ui.interactiveRecapExpandedBySession.clear();
      }
      resetArtifactsState();
      clearThreadBranchCollapseState(state);
      closeComposerPopover();
      thinkingController.prune([]);
      thinkingController.resumeAutoScroll();
      setFollowLatest(true);
      hideAssistantSprite({ clearTarget: true });
    }

    function shouldStopAuthenticatedTransition(token) {
      if (isCurrentTransition(token) && state.auth?.authenticated === true) return false;
      if (!transitionFence.isDisposed() && state.auth?.authenticated !== true) {
        clearSignedOutRendererState();
      }
      return true;
    }

    // Pane 0 only: renderer-chat-event-utils binds these inside its
    // document-level block, in this order, before its own button listeners.
    function bind(addCleanup) {
      let logRenderRafId = 0;
      let readyLoadFlight = null; // the sessions + snapshots load of the current ready transition, while it runs
      let logRenderPendingWhileHidden = false;
      const requestRenderFrame = (cb) => (typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(cb)
        : window.setTimeout(() => cb(), 16));
      const cancelRenderFrame = (id) => {
        if (typeof window.cancelAnimationFrame === 'function') { window.cancelAnimationFrame(id); }
        else { window.clearTimeout(id); }
      };
      /* Coalesce a burst of appends into a single rAF-aligned render, and skip
         rendering entirely while the window is hidden -- flush once it returns. */
      function scheduleLogRender() {
        if (typeof document !== 'undefined' && document.hidden) {
          logRenderPendingWhileHidden = true;
          return;
        }
        if (logRenderRafId) { return; }
        logRenderRafId = requestRenderFrame(() => {
          logRenderRafId = 0;
          renderLogs();
        });
      }
      function flushPendingLogRenderOnVisible() {
        if (logRenderPendingWhileHidden && !document.hidden) {
          logRenderPendingWhileHidden = false;
          if (state.ui.activeView === 'logs') { scheduleLogRender(); }
        }
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', flushPendingLogRenderOnVisible);
        addCleanup(() => document.removeEventListener('visibilitychange', flushPendingLogRenderOnVisible));
      }
      addCleanup(() => {
        if (logRenderRafId) {
          cancelRenderFrame(logRenderRafId);
          logRenderRafId = 0;
        }
      });
      addCleanup(window.jennyShell.diagnostics.logs.onEntry((entry) => {
        pushIncomingLog(entry);
        forwardOllamaTrayConflictLogEntry(entry);
        forwardDeferredSettingsApplyFailure(entry);
        forwardChatSaveFailure(entry);
        if (state.ui.activeView === 'logs') {
          scheduleLogRender();
        }
      }));

      addCleanup(window.jennyShell.backend.onStatus(async (payload) => {
        const transitionToken = beginTransition();
        state.backend = payload;
        syncBackendActivityFromStatus(payload);
        handleLifecycleBackendStatus(payload);
        recoverInflightSendsForUnusableBackend(payload);
        const runtimeHelper = globalThis.jennyModelLoadFailure
          || (typeof require === 'function' ? require('../shared/model-load-failure') : null);
        const runtimeReady = Boolean(payload && (
          runtimeHelper?.isBackendRuntimeReady ? runtimeHelper.isBackendRuntimeReady(payload) : payload.phase === 'ready'
        ));
        if (!runtimeReady) { state.backendReadyLoadHandled = false; readyLoadFlight = null; } // #9: re-arm dedupe guard
        const nextPhase = String(payload?.phase || '').trim().toLowerCase();
        const nextModelState = String(payload?.model_state || '').trim().toLowerCase();
        const nowModelSettled = nextModelState === 'ready' || nextModelState === 'unavailable' || nextModelState === 'unloaded'
          || nextPhase === 'ready' || nextPhase === 'model_unavailable';
        if (runtimeReady && (!state.backendReadyLoadHandled || readyLoadFlight)) {
          appendClientLog('INFO', 'renderer.backend_ready', { elapsedMs: getRendererElapsedMs(), startupStage: payload.startupStage || '', startupMs: Number(payload.startupMs || 0) });
          Promise.resolve(refreshComposerToolToggles()).catch(() => {}); // Tools row: built from the sidecar's tools_status, which exists once runtime is ready
          // P3/D7: only a boot or a reconnect re-reads the session list and memories; a model change, config refresh or unload leaves both as they were (a main process without the field reads as a boot).
          const reloadsLists = payload.transition_kind === 'boot' || payload.transition_kind === 'reconnect'
            || state.backendListsLoaded !== true; // also the first ready of an older main, or a boot ready superseded mid-load
          const authSnapshot = await window.jennyShell.auth.getState();
          if (!isCurrentTransition(transitionToken)) return;
          state.auth = authSnapshot;
          if (state.auth.authenticated) {
            // #9: only one of (this push listener, the bootstrap pull) loads per ready transition.
            if (!state.backendReadyLoadHandled) {
              state.backendReadyLoadHandled = true;
              const flight = (async () => {
                await (reloadsLists ? loadSessions() : null); // awaits either way: `flight` is assigned before the check below
                if (reloadsLists) state.backendListsLoaded = true;
                if (readyLoadFlight !== flight || transitionFence.isDisposed() || state.auth?.authenticated !== true) return;
                await refreshSnapshots();
              })();
              readyLoadFlight = flight;
            }
            const joinedFlight = readyLoadFlight;
            if (joinedFlight) {
              try { await joinedFlight; } finally { if (readyLoadFlight === joinedFlight) readyLoadFlight = null; }
              if (shouldStopAuthenticatedTransition(transitionToken)) return;
            }
            try {
              if (reloadsLists) await refreshApprovedMemories({ force: true });
            } catch (err) {
              if (shouldStopAuthenticatedTransition(transitionToken)) return;
              appendClientLog('WARN', 'chat.refresh_memories_failed', { message: String(err?.message || err) });
              /* EH-W10: deduped warning toast when intake routing is on. */
              reportError?.({ message: jt('chat.events.approvedMemoriesRefreshFailed', 'Approved memories could not be refreshed.'), options: { source: TOAST_SOURCE.memory, dedupeKey: 'settings-refresh:memories' } }, { origin: 'settings-refresh' });
            }
            if (shouldStopAuthenticatedTransition(transitionToken)) return;
          }
        } else if (runtimeReady && nowModelSettled) {
          // Runtime stayed ready and model is settled (boot load finished, model switched,
          // config refreshed, unloaded, or re-initialized): refresh tool inventory and snapshots
          // without re-reading sessions or memories.
          Promise.resolve(refreshComposerToolToggles()).catch(() => {});
          if (state.auth?.authenticated) {
            await refreshSnapshots();
            if (shouldStopAuthenticatedTransition(transitionToken)) return;
          }
        }
        if (!isCurrentTransition(transitionToken)) return;
        renderAll();
      }));

      if (window.jennyShell.lifecycle) {
        addCleanup(window.jennyShell.lifecycle.onProgress((payload) => {
          handleLifecycleProgress(payload);
        }));
      }

      addCleanup(window.jennyShell.auth.onState(async (payload) => {
        const transitionToken = beginTransition();
        state.auth = payload;
        if (payload.authenticated) {
          await loadSessions();
          if (shouldStopAuthenticatedTransition(transitionToken)) return;
          await refreshSnapshots();
          if (shouldStopAuthenticatedTransition(transitionToken)) return;
          try {
            await refreshApprovedMemories({ force: true });
          } catch (err) {
            if (shouldStopAuthenticatedTransition(transitionToken)) return;
            appendClientLog('WARN', 'chat.auth_refresh_memories_failed', { message: String(err?.message || err) });
            reportError?.({ message: jt('chat.events.approvedMemoriesRefreshFailed', 'Approved memories could not be refreshed.'), options: { source: TOAST_SOURCE.memory, dedupeKey: 'settings-refresh:memories' } }, { origin: 'settings-refresh' });
          }
          if (shouldStopAuthenticatedTransition(transitionToken)) return;
        } else {
          clearSignedOutRendererState();
        }
        if (!isCurrentTransition(transitionToken)) return;
        renderAll();
      }));
    }

    function dispose() {
      transitionGate.bump();
      transitionFence.dispose();
    }

    return { bind, dispose };
  }

  return { createChatShellSubscriptions };
});
