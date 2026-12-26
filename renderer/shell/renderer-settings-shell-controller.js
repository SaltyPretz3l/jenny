/* renderer/shell/renderer-settings-shell-controller.js - Internal settings-surface composition. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsShellControllerUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const settingsSectionRegistry = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsSectionRegistry)
    || (typeof require === 'function' ? require('./renderer-settings-section-registry') : null)
    || {};
  const settingsRefreshUtils = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsRefreshUtils)
    || (typeof require === 'function' ? require('./renderer-settings-refresh-utils') : null)
    || {};
  const persistenceAdaptersUtils = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsPersistenceAdapters)
    || (typeof require === 'function' ? require('./renderer-settings-persistence-adapters') : null)
    || {};
  const fieldResetUtils = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsFieldReset)
    || (typeof require === 'function' ? require('./renderer-settings-field-reset') : null)
    || {};
  const settingsSnapshotPoll = (typeof globalThis !== 'undefined' && globalThis.rendererSettingsSnapshotPoll)
    || (typeof require === 'function' ? require('./renderer-settings-snapshot-poll') : null)
    || {};
  const { isLazySettingsSection, normalizeSettingsSectionId } = settingsSectionRegistry;
  /* Hidden sections merged into a host card (Skills -> Extensions). The
   * host readies + refreshes them as companions when it is shown, so the merged
   * subsections behave exactly like their former standalone sections did. */
  const companionSectionIds = settingsSectionRegistry.getSettingsCompanionSectionIds;

  function createSettingsShellController(deps) {
    const { state, composerLayoutRuntime } = deps;
    const dom = deps.dom || {};
    const callbacks = deps.callbacks || {};
    const factories = deps.factories || {};
    const globalWindow = typeof globalThis !== 'undefined' ? globalThis.window || null : null;
    const globalDocument = typeof globalThis !== 'undefined' ? globalThis.document || null : null;

    // UIUX-009: the 15s snapshot poll (renderer-app-shell-bindings.js) rerenders
    // Settings on every tick. Two subtrees repaint via innerHTML from
    // last-persisted state -- compaction custom-prompt textarea, web-search
    // provider/API-key fields -- and would otherwise erase in-progress typing.
    // This guard is consulted by renderSettings() (via deps.shouldPatchSection
    // below) before either subtree repaints: it never patches across an active
    // focus or an unsaved local draft, and skips the repaint entirely when the
    // underlying data signature hasn't changed. showToastMessage is the
    // existing settings notice idiom (see the "Key saved..." toast in
    // renderer-settings-event-utils.js) reused here for the rare case where a
    // patch is held back because a draft collided with a real upstream change.
    const settingsToastSource = (deps.constants && deps.constants.TOAST_SOURCE) || {};
    function notifySettingsConflict(message, dedupeKey) {
      if (typeof showToastMessage !== 'function') return;
      showToastMessage(message, {
        title: jt('settings.shell.updatedElsewhere', 'Settings Updated Elsewhere'),
        tone: 'warning',
        source: settingsToastSource.settings,
        dedupeKey,
      });
    }
    const WEB_SEARCH_GUARD_KEY_IDS = ['brave', 'tavily', 'serper', 'google_pse', 'google_pse_cx'];
    const settingsPatchGuard = settingsSnapshotPoll.createSectionPatchGuard?.({
      state,
      documentRef: () => globalDocument,
      sections: {
        compactionPrompt: {
          containerId: 'contextCompactionTuning',
          fieldSelector: '[data-compaction-field]',
          signature: (s) => settingsSnapshotPoll.buildSignature([
            'compaction', s.compactionTuning, s.compactionTuningActivity,
            globalThis.rendererCompactionCoordinator?.getCompactionActivity?.(s, s.currentSessionId),
            s.backend?.mode,
            callbacks.getCurrentRuntimePreferences?.()?.preferredModel,
            s.status?.model, s.modelList?.active_model,
          ]),
          fields: {
            customPrompt: (s) => String(s.compactionTuning?.customPrompt || ''),
          },
          fieldKeyForElement: (fieldEl) => (
            typeof fieldEl.getAttribute === 'function' && fieldEl.getAttribute('data-compaction-field') === 'customPrompt'
              ? 'customPrompt'
              : null
          ),
          onConflict: () => notifySettingsConflict(
            jt('settings.compaction.changedElsewhere', 'Compaction settings changed elsewhere while you were editing. Your draft is kept -- save it or reopen Settings to see the latest.'),
            `${settingsToastSource.settings}:compaction:conflict`
          ),
        },
        // Language, clock and transcript-view rows: a repaint under the focused
        // control would drop keyboard focus; the binding patches them in place.
        appearanceLanguage: {
          containerId: 'appearanceLanguageField',
          signature: (s) => settingsSnapshotPoll.buildSignature(['language', s.uiLanguage, s.use24HourTime, s.transcriptViewDefault]),
        },
        toolsConfig: {
          containerId: 'toolsConfigFieldList',
          fieldSelector: '[data-web-search-key-field], [data-web-search-field]',
          signature: (s) => settingsSnapshotPoll.buildSignature([
            'tools', s.features?.tools, s.features?.availability?.tools,
            s.features?.availability?.runtime?.windowsOnly,
            s.features?.computerUseMaxStepsPerTurn,
            s.features?.computerUseMaxStepsRepaired,
            s.features?.webSearch, s.webSearchSecrets,
          ]),
          fields: {
            'webSearch:provider': (s) => String(s.features?.webSearch?.provider || 'duckduckgo'),
            'webSearch:searxngUrl': (s) => String(s.features?.webSearch?.searxngUrl || ''),
            // Key/password fields are NEVER pre-filled with a real secret (see
            // buildWebSearchKeyFieldMarkup) -- the painted baseline is always ''.
            ...Object.fromEntries(WEB_SEARCH_GUARD_KEY_IDS.map((keyId) => [`webSearch:key:${keyId}`, () => ''])),
          },
          fieldKeyForElement: (fieldEl) => {
            if (typeof fieldEl.getAttribute !== 'function') return null;
            const keyFieldId = fieldEl.getAttribute('data-web-search-key-field');
            if (keyFieldId) return `webSearch:key:${keyFieldId}`;
            const fieldName = fieldEl.getAttribute('data-web-search-field');
            if (fieldName === 'provider') return 'webSearch:provider';
            if (fieldName === 'searxngUrl') return 'webSearch:searxngUrl';
            return null;
          },
          onConflict: () => notifySettingsConflict(
            jt('settings.tools.webSearch.changedElsewhere', 'Web search settings changed elsewhere while you were editing. Your draft is kept -- save it or reopen Settings to see the latest.'),
            `${settingsToastSource.settings}:tools:conflict`
          ),
        },
      },
    }) || null;
    const shouldPatchSection = settingsPatchGuard
      ? (sectionId) => settingsPatchGuard.shouldPatchSection(sectionId)
      : () => true;

    const settingsRendererUtils = factories.settingsRendererUtils || globalThis.rendererSettingsChrome || {};
    const settingsEventUtils = factories.settingsEventUtils || globalThis.rendererSettingsEventUtils || {};
    const settingsNavUtils = factories.settingsNavUtils || globalThis.rendererSettingsNavUtils || {};

    const {
      setActiveView = function noopSetActiveView() {},
      renderAll = function noopRenderAll() {},
      renderLogs = function noopRenderLogs() {},
      renderSessions = function noopRenderSessions() {},
      applyAppearancePreferences,
      previewAppearancePalette,
      clearAppearancePalettePreview,
      applyChatZoomPercent,
      appearanceUtils,
      getDefaultAppearancePreferences,
      applySurfaceEffect,
      activateSurfaceEffect,
      handlePersonalityTabChange,
      getPersonalityActiveFile,
      setPersonalityDraft,
      renderPersonalityEditor,
      handlePersonalitySave,
      handlePersonalityReset,
      handlePersonalityOpenFolder,
      hasPersonalityUnsavedChanges,
      showToastMessage,
      showShellErrorToast,
      toErrorMessage,
      appendClientLog = function noopAppendClientLog() {},
      showSessionActionError,
      getCurrentRuntimePreferences, getRuntimePreferencesFromSession,
      getRuntimePreferenceSnapshot,
      runRuntimePreferenceActivity,
      handleWorkspaceRootChoose,
      clearWorkspaceRoot = function noopClearWorkspaceRoot() { return Promise.resolve(null); },
      getProjectSwitcher = function noopGetProjectSwitcher() { return Promise.resolve(null); },
      handleRunSetupAgain,
      showSetupHelp,
      showFactoryReset,
      refreshSkillsState,
      bindSkillsShellEvents = function noopBindSkillsShellEvents() {},
      updateSkillsSettings,
      openSkillsScopeFolder,
      refreshOfflineState,
      bindOfflineShellEvents = function noopBindOfflineShellEvents() {},
      handleOfflineModeChange,
      refreshFeatureState,
      getCurrentSessionId = function noopGetCurrentSessionId() { return ''; },
      openSession = function noopOpenSession() {},
      navigateToDiagnosticsTrace = function noopNavigateToDiagnosticsTrace() {},
      refreshApprovedMemories,
      refreshPendingMemories,
      refreshMemoryStatus,
      refreshPersonalityWorkspace,
      normalizeAppearancePreferences,
      getPalettePresets,
      getTypographyPresets,
      getSurfaceEffectPresets,
      getThemeBundles = function fallbackGetThemeBundles() { return []; },
      getComposerHoloOptions = function fallbackGetComposerHoloOptions() { return []; },
      getFontScalePresets = function fallbackGetFontScalePresets() { return []; },
      getChatWidthPresets = function fallbackGetChatWidthPresets() { return []; },
      detectActiveThemeBundle = function fallbackDetectActiveThemeBundle() { return null; },
      getChatZoomOptions = function fallbackGetChatZoomOptions() { return []; },
      normalizeChatZoomPercent = function fallbackNormalizeChatZoomPercent(value) { return Number(value) || 100; },
      getActivitySnapshot,
      getMostRecentActivity,
      isActivityBusy,
      applyActivityAttributes,
      getActiveSession,
      buildModelOptionMarkup,
      buildSelectOptionMarkup,
      isDefaultAppearancePreferences,
      isDefaultChatZoomPercent,
      resolveComposerModelSelectWidth,
      updateComposerSafeOffset,
      renderSkillsManager,
      renderOfflineManager,
      escapeHtml,
    } = callbacks;
    const getSectionDom = typeof dom.getSectionDom === 'function'
      ? dom.getSectionDom
      : function noopGetSectionDom() { return {}; };
    const initializedSections = new Set(['models', 'appearance', 'context', 'tools', 'account', 'editor', 'home', 'general', 'chat']);
    const refreshPromises = new Map();
    let usageController = null;
    let usageConfirmDialog = null;

    function ensureUsageController() {
      if (usageController) return usageController;
      const usageUtils = factories.usageControllerUtils || globalThis.rendererUsageController || {};
      const windowRef = deps.windowRef || globalWindow || globalThis;
      usageController = usageUtils.createUsageController?.({
        window: windowRef,
        dom: getSectionDom('usage'),
        callbacks: {
          getCurrentSessionId,
          isVisible: () => state.ui.activeView === 'settings'
            && normalizeSettingsSectionId(state.ui.activeSettingsSection) === 'usage',
          // "Open chat" leaves Settings for the chat it opened (a vetoed switch stays put).
          openSession: async (sessionId) => {
            if ((await openSession(sessionId)) !== false) setActiveView('chat');
          },
          openTrace: (target) => navigateToDiagnosticsTrace(target),
          appendClientLog,
          confirmClear: async () => {
            if (!usageConfirmDialog) {
              const factory = windowRef.rendererIdeConfirmDialog?.createIdeConfirmDialog;
              const helpOverlayFactory = windowRef.inventoryHelpOverlay?.createHelpOverlay;
              if (typeof factory === 'function' && typeof helpOverlayFactory === 'function') {
                usageConfirmDialog = factory({
                  document: windowRef.document,
                  actionButton: windowRef.inventoryActionButton,
                  helpOverlayFactory,
                  hostId: 'usageHistoryClearConfirmOverlay',
                });
              }
            }
            return usageConfirmDialog?.confirm?.({
              title: jt('settings.shell.clearUsageHistoryTitle', 'Clear usage history?'),
              message: jt('settings.shell.clearUsageHistoryMessage', 'This permanently removes all retained local usage rows and totals.'),
              confirmLabel: jt('settings.shell.clearHistory', 'Clear history'),
              cancelLabel: jt('common.cancel', 'Cancel'),
              variant: 'danger',
            }) || false;
          },
        },
      }) || null;
      return usageController;
    }

    const sectionInitHooks = Object.freeze({
      offline: () => bindOfflineShellEvents(),
      skills: () => bindSkillsShellEvents(true),
      usage: () => ensureUsageController()?.bind?.(),
    });

    let syncDynamicSections = null;

    const sectionRefreshers = Object.freeze({
      skills: () => Promise.resolve(refreshSkillsState?.()),
      offline: () => Promise.resolve(refreshOfflineState?.()),
      personality: () => Promise.resolve(refreshPersonalityWorkspace?.()),
      memories: () => runRefreshBatch('memories', [
        { name: 'approved_memories', run: () => refreshApprovedMemories?.({ force: true }) },
        { name: 'pending_memories', run: () => refreshPendingMemories?.({ force: true }) },
        { name: 'memory_status', run: () => refreshMemoryStatus?.({ force: true }) },
      ]),
      usage: () => ensureUsageController()?.activate?.(),
      // Runtime limits polls on its own; being shown (again) restarts the
      // poll, which the hidden view's content-visibility would never do.
      // (Runs moved to Diagnostics on 2026-10-03.)
      tools: () => { settingsEventBindings?.sectionShown?.('tools'); syncDynamicSections?.(); },
      runtimeLimits: () => { settingsEventBindings?.sectionShown?.('runtimeLimits'); },
      advanced: () => { settingsEventBindings?.sectionShown?.('advanced'); },
      // Row 203 C2: Data & privacy loads its full overview on demand when opened.
      account: () => Promise.resolve(globalWindow?.rendererDataLifecycle?.refreshOverview?.()),
      // Row 202: Changed settings checks the Limits page again each time it is shown.
      changes: () => changedSettings?.refreshLimits?.(),
    });

    function runRefreshBatch(sectionId, tasks) {
      return settingsRefreshUtils.runSettingsRefreshBatch({
        sectionId,
        tasks,
        state,
        appendClientLog,
      });
    }

    function logSectionRefreshFailure(sectionId, error) {
      appendClientLog('WARN', 'settings.section_refresh_failed', {
        message: error?.message || String(error),
        section: sectionId,
      });
    }

    function refreshSectionWithWarning(sectionId, options = {}) {
      refreshSettingsSection(sectionId, options).catch((error) => logSectionRefreshFailure(sectionId, error));
    }

    function isSectionInitialized(sectionId) {
      return initializedSections.has(String(sectionId || '').trim());
    }

    // Accessor for the search layer's queued-flash hardening: a field hit can
    // navigate to a lazy section before its refresh (and therefore its DOM)
    // has settled — flashing immediately then blinks an empty card. Callers
    // check this after navigating and, if it returns a pending promise, defer
    // the flash to its .finally() instead of the next animation frame.
    function getSectionRefreshPromise(sectionId) {
      return refreshPromises.get(normalizeSettingsSectionId(sectionId)) || null;
    }

    // Bind + init a single lazy section (no companion fan-out). Eager/already-init
    // sections are a no-op. Companions are readied by ensureSettingsSectionReady.
    function readySectionBindings(sectionId) {
      if (!isLazySettingsSection(sectionId) || initializedSections.has(sectionId)) {
        return;
      }
      getSectionDom(sectionId);
      const didBindSection = settingsEventBindings?.ensureSectionBindings?.(sectionId);
      if (didBindSection === false) {
        return;
      }
      initializedSections.add(sectionId);
      sectionInitHooks[sectionId]?.();
    }

    function ensureSettingsSectionReady(sectionId) {
      const normalizedSectionId = normalizeSettingsSectionId(sectionId);
      if (!isSettingsPageLoaded()) {
        whenSettingsPageReady(() => ensureSettingsSectionReady(normalizedSectionId));
        return normalizedSectionId;
      }
      readySectionBindings(normalizedSectionId);
      // Ready merged-in companions (Skills under Extensions) so
      // their controls bind the first time the host card is shown.
      companionSectionIds(normalizedSectionId).forEach(readySectionBindings);
      return normalizedSectionId;
    }

    // Start a lazy section's refresher and track it in refreshPromises until it
    // settles; `onSettle` (the render) runs either way. Null when there is no task.
    function startSectionRefresh(sectionId, onSettle) {
      const refreshTask = sectionRefreshers[sectionId]?.() || null;
      if (!refreshTask) {
        return null;
      }
      const guardedTask = Promise.resolve(refreshTask)
        .finally(() => {
          refreshPromises.delete(sectionId);
          if (onSettle && bound) {
            onSettle();
          }
        });
      refreshPromises.set(sectionId, guardedTask);
      return guardedTask;
    }

    // Fire-and-forget lazy refresh of a single section (used for merged companions
    // so a non-lazy host like Tools still drives Skills' deferred MCP discovery).
    // Honors the host's render flag so a silent (render:false) host refresh stays silent.
    function refreshSectionLazily(sectionId, renderOnSettle) {
      if (!isLazySettingsSection(sectionId) || refreshPromises.has(sectionId)) {
        return;
      }
      startSectionRefresh(sectionId, renderOnSettle ? renderSettings : null)
        ?.catch((error) => logSectionRefreshFailure(sectionId, error));
    }

    function refreshSettingsSection(sectionId, options = {}) {
      if (!isSettingsPageLoaded()) {
        return new Promise((resolve, reject) => whenSettingsPageReady(() => {
          refreshSettingsSection(sectionId, options).then(resolve, reject);
        }));
      }
      const normalizedSectionId = normalizeSettingsSectionId(sectionId);
      ensureSettingsSectionReady(normalizedSectionId);
      // Opt-in narrowed render for the host section (the 2s diagnostics poll
      // repaints only its own section instead of the whole settings page);
      // defaults to the full render, and companions always full-render below.
      const renderSettle = typeof options.renderOverride === 'function'
        ? options.renderOverride
        : renderSettings;
      // Refresh merged-in companions alongside the host (regardless of host laziness).
      const renderCompanions = options.render !== false;
      companionSectionIds(normalizedSectionId).forEach((companionId) => {
        refreshSectionLazily(companionId, renderCompanions);
      });
      if (!isLazySettingsSection(normalizedSectionId)) {
        // A non-lazy section's refresher is a "shown again" signal (Tools
        // re-reads its subagent routing); it has no promise to track.
        sectionRefreshers[normalizedSectionId]?.();
        if (options.render !== false) {
          renderSettle();
        }
        return Promise.resolve();
      }
      if (refreshPromises.has(normalizedSectionId)) {
        return refreshPromises.get(normalizedSectionId);
      }
      const guardedTask = startSectionRefresh(normalizedSectionId, options.render !== false ? renderSettle : null);
      if (!guardedTask) {
        if (options.render !== false) {
          renderSettle();
        }
        return Promise.resolve();
      }
      return guardedTask;
    }

    // The shared dialog answers later: the switch is vetoed now and repeated once the person agrees to leave.
    let leaveDialog = null;
    let leaveAsked = false;
    function confirmSettingsSectionChange(nextSectionId, previousSectionId) {
      const hasUnsavedChanges = previousSectionId === 'personality' && hasPersonalityUnsavedChanges?.() === true;
      if (!hasUnsavedChanges || nextSectionId === previousSectionId || leaveAsked) return true;
      const windowRef = deps.windowRef || globalWindow || globalThis;
      const factory = windowRef.rendererIdeConfirmDialog?.createIdeConfirmDialog;
      const helpOverlayFactory = windowRef.inventoryHelpOverlay?.createHelpOverlay;
      if (!leaveDialog && typeof factory === 'function' && typeof helpOverlayFactory === 'function') {
        leaveDialog = factory({ document: windowRef.document, actionButton: windowRef.inventoryActionButton, helpOverlayFactory, hostId: 'settingsLeaveConfirmOverlay' });
      }
      void leaveDialog?.confirm?.({ title: jt('settings.shell.unsavedContextChangesTitle', 'Unsaved changes'),
        message: jt('settings.shell.unsavedContextChangesConfirm', 'You have unsaved context-file changes. Leave this section without saving?'),
        confirmLabel: jt('settings.shell.unsavedContextChangesLeave', 'Leave without saving'), cancelLabel: jt('settings.shell.unsavedContextChangesStay', 'Keep editing'), variant: 'danger' })
        .then((leave) => {
          if (!leave) return;
          leaveAsked = true;
          try { navigateSettingsSection(nextSectionId); } finally { leaveAsked = false; }
        });
      return false;
    }

    // True once shown; false, before anything moves, when the nav would show another section; false if the leave guard vetoes.
    function navigateSettingsSection(sectionId, options = {}) {
      const normalizedSectionId = normalizeSettingsSectionId(sectionId);
      const previousSectionId = state.ui.activeSettingsSection;
      // The rail's flagged items are shown only by the Settings render; until Settings has been on screen once,
      // a deep link (Team tab > Open Team settings) would resolve a flagged page as hidden. Apply the flags first.
      settingsNavUtils.syncFeatureFlaggedSettings?.(globalDocument, state.features?.featureFlags);
      if ((settingsNavController?.resolveSectionId?.(normalizedSectionId) ?? normalizedSectionId) !== normalizedSectionId) return false;
      const openedFrom = globalDocument?.activeElement; // the link that was pressed
      setActiveView('settings');
      if (settingsNavController?.setActiveSection?.(normalizedSectionId) === false) return false;
      if (options.refresh === true && previousSectionId === normalizedSectionId) {
        refreshSectionWithWarning(normalizedSectionId, { render: options.render !== false });
      }
      if (normalizedSectionId !== 'usage') usageController?.deactivate?.();
      // Deep links (the chat tool row's "Set up PDF reading") name the group to show.
      // Its first control takes keyboard focus a frame later, after the page heading
      // has taken it, and the scroll comes after the focus so the focus cannot undo it.
      whenSettingsPageReady(() => {
        // A link to a retired page (Dictation, Offline) shows the group that holds its rows on the host page.
        const retiredId = /^[A-Za-z]+$/.test(String(sectionId)) && String(sectionId) !== normalizedSectionId ? String(sectionId) : '';
        const show = (target) => {
          globalWindow?.requestAnimationFrame?.(() => {
            const focusable = 'button, input, select, textarea, [href], [tabindex]';
            const control = [...target.querySelectorAll(focusable), target]
              .find((el) => el.matches(focusable) && !el.disabled && el.getAttribute('tabindex') !== '-1' && !el.closest('[hidden]'));
            control?.focus({ preventScroll: true });
            // On Models, 'start' leaves the row under the sticky Running now panel.
            target.scrollIntoView?.({ block: normalizedSectionId === 'models' ? 'center' : 'start' });
          });
        };
        // The focus is then held for about two seconds: the control can start disabled (Model roles waits for the
        // Jenny chat), be repainted, or lose the focus to the page heading. Any key, press or wheel ends the hold.
        const hold = (focusId) => {
          let moved = false;
          const stop = () => { moved = true; };
          const events = ['pointerdown', 'keydown', 'wheel'];
          events.forEach((type) => globalDocument?.addEventListener?.(type, stop, true));
          const tick = (left) => setTimeout(() => {
            const target = globalDocument?.getElementById?.(focusId);
            const active = globalDocument?.activeElement;
            const idle = active && (active === globalDocument.body || active === openedFrom || /^H[1-6]$/.test(active.tagName));
            const holding = !moved && state.ui.activeSettingsSection === normalizedSectionId;
            if (holding && idle && target && !target.disabled) target.focus?.({ preventScroll: true });
            if (holding && left > 1) tick(left - 1);
            else events.forEach((type) => globalDocument?.removeEventListener?.(type, stop, true));
          }, 50);
          tick(40);
        };
        // A block that loads on the page's first visit (Model roles) is not there yet: wait for it, up to about two seconds.
        const find = (left) => {
          const target = options.focusId ? globalDocument?.getElementById?.(String(options.focusId))
            : (retiredId ? globalDocument?.querySelector?.(`[data-settings-merged-section="${retiredId}"]`) : null);
          if (target) {
            show(target);
            if (options.focusId) hold(String(options.focusId));
          } else if (options.focusId && left > 0 && state.ui.activeSettingsSection === normalizedSectionId) setTimeout(() => find(left - 1), 50);
        };
        find(40);
      });
      return true;
    }

    const settingsController = settingsRendererUtils.createSettingsRenderer?.({
      state,
      windowRef: deps.windowRef || globalWindow || globalThis,
      composerLayoutRuntime,
      shouldPatchSection,
      constants: { ACTIVITY_SCOPE: deps.constants.ACTIVITY_SCOPE },
      dom: {
        composerModelSelect: dom.composerModelSelect,
        composerEffortSelect: dom.composerEffortSelect,
        appearanceSettingsSection: dom.appearanceSettingsSection,
        appearanceSurfaceEffectMeta: dom.appearanceSurfaceEffectMeta,
        appearanceSurfaceEffectPreview: dom.appearanceSurfaceEffectPreview,
        appearanceHoloList: dom.appearanceHoloList,
        appearanceSpellcheckList: dom.appearanceSpellcheckList,
        composerAttachMenu: dom.composerAttachMenu,
        composerAttachShortcut: dom.composerAttachShortcut,
        settingsModelCard: dom.settingsModelCard,
        modelStartupLoadList: dom.modelStartupLoadList,
        appearanceResetButton: dom.appearanceResetButton,
        modelCatalogEmpty: dom.modelCatalogEmpty,
        accountSummary: dom.accountSummary,
        localProfileSettingsMount: dom.localProfileSettingsMount,
        setupSettingsSummary: dom.setupSettingsSummary,
        setupSettingsActions: dom.setupSettingsActions,
        settingsControlTowerHost: dom.settingsControlTowerHost,
        skillsSettingsNavItem: dom.skillsSettingsNavItem,
        skillsSettingsSection: dom.skillsSettingsSection,
        contextStatus: dom.contextStatus,
        contextSettingsSection: dom.contextSettingsSection,
        contextSourcesList: dom.contextSourcesList,
        contextRuntimeList: dom.contextRuntimeList,
        contextCompactionTuning: dom.contextCompactionTuning,
        toolsConfigFieldList: dom.toolsConfigFieldList,
        generalSettingsSection: dom.generalSettingsSection,
        chatSettingsSection: dom.chatSettingsSection,
        permissionsSettingsSection: dom.permissionsSettingsSection,
        toolsFilesList: dom.toolsFilesList,
        toolsWebList: dom.toolsWebList,
        toolsComputerList: dom.toolsComputerList,
        toolsTerminalList: dom.toolsTerminalList,
        toolsCodeList: dom.toolsCodeList,
        toolsCommandSandboxHost: dom.toolsCommandSandboxHost,
        toolsWorkspaceLine: dom.toolsWorkspaceLine,
        toolsApprovalRulesList: dom.toolsApprovalRulesList,
        toolsWorkspacePath: dom.toolsWorkspacePath,
        toolsWorkspaceStatus: dom.toolsWorkspaceStatus,
        toolsWorkspaceProject: dom.toolsWorkspaceProject,
        toolsWorkspaceChooseButton: dom.toolsWorkspaceChooseButton,
        editorStatus: dom.editorStatus,
        editorSettingsFieldList: dom.editorSettingsFieldList,
        homeStatus: dom.homeStatus,
        homeSettingsFieldList: dom.homeSettingsFieldList,
        notificationsSettingsSection: dom.notificationsSettingsSection,
        notificationsStatus: dom.notificationsStatus,
        contextPreview: dom.contextPreview,
        chatInput: deps.chatInput,
        composerModelSelectEl: dom.composerModelSelect,
      },
      callbacks: {
        getCurrentRuntimePreferences, getRuntimePreferencesFromSession, appendClientLog, showToastMessage,
        normalizeAppearancePreferences,
        getPalettePresets,
        previewAppearancePalette,
        clearAppearancePalettePreview,
        getTypographyPresets,
        getSurfaceEffectPresets,
        getThemeBundles,
        getComposerHoloOptions,
        getFontScalePresets,
        getChatWidthPresets,
        detectActiveThemeBundle,
        getChatZoomOptions,
        normalizeChatZoomPercent,
        getActivitySnapshot,
        getMostRecentActivity,
        isActivityBusy,
        applyActivityAttributes,
        getActiveSession,
        buildModelOptionMarkup,
        buildSelectOptionMarkup,
        isDefaultAppearancePreferences,
        isDefaultChatZoomPercent,
        renderPersonalityEditor,
        renderSkillsManager,
        renderOfflineManager,
        escapeHtml,
        resolveComposerModelSelectWidth,
        updateComposerSafeOffset: (...args) => updateComposerSafeOffset(...args),
        getSectionDom: (...args) => getSectionDom(...args),
        isSectionInitialized: (...args) => isSectionInitialized(...args),
      },
    }) || null;

    const {
      ensureSettingsPage = () => Promise.resolve(settingsController),
      whenSettingsPageReady = (fn) => fn(),
      isSettingsPageLoaded = () => true,
      renderSettings: renderSettingsBase = function noopRenderSettings() {},
      renderComposerCarriers = function noopRenderComposerCarriers() {},
      renderComposerPopover = function noopRenderComposerPopover() {},
      syncComposerInputHeight = function noopSyncComposerInputHeight() {},
    } = settingsController || {};

    // Row 202: the Changed settings page and its rail count, created once Settings binds (renderer-settings-changed-page.js).
    let changedSettings = null;
    function ensureChangedSettings() {
      changedSettings ||= globalThis.rendererSettingsChangedPage?.createChangedSettingsController?.({
        state, documentRef: globalDocument, windowRef: globalWindow, renderSettings,
        revealSetting: (id) => settingsNavController?.revealSetting?.(id),
        openSection: (id) => navigateSettingsSection(id),
        refreshSkills: refreshSkillsState,
      }) || null;
      return changedSettings;
    }
    function renderSettings(...args) {
      const result = renderSettingsBase(...args);
      if (state.ui.activeView === 'settings') {
        syncDynamicSections?.();
      }
      changedSettings?.render();
      return result;
    }

    const settingsEventBindings = settingsEventUtils.createSettingsEventBindings?.({
      state,
      constants: {
        TOAST_SOURCE: deps.constants.TOAST_SOURCE,
        ACTIVITY_SCOPE: deps.constants.ACTIVITY_SCOPE,
      },
      dom: {
        settingsView: dom.settingsView,
        appearanceSettingsSection: dom.appearanceSettingsSection,
        generalSettingsSection: dom.generalSettingsSection,
        chatSettingsSection: dom.chatSettingsSection,
        permissionsSettingsSection: dom.permissionsSettingsSection,
        appearanceSurfaceEffectMeta: dom.appearanceSurfaceEffectMeta,
        appearanceSurfaceEffectPreview: dom.appearanceSurfaceEffectPreview,
        appearanceHoloList: dom.appearanceHoloList,
        appearanceSpellcheckList: dom.appearanceSpellcheckList,
        toolsWorkspaceChooseButton: dom.toolsWorkspaceChooseButton,
        contextSettingsSection: dom.contextSettingsSection,
        contextSourcesList: dom.contextSourcesList,
        contextRuntimeList: dom.contextRuntimeList,
        modelStartupLoadList: dom.modelStartupLoadList,
        contextCompactionTuning: dom.contextCompactionTuning,
        toolsConfigFieldList: dom.toolsConfigFieldList,
        toolsApprovalRulesList: dom.toolsApprovalRulesList,
        editorSettingsFieldList: dom.editorSettingsFieldList,
        homeSettingsFieldList: dom.homeSettingsFieldList,
        notificationsSettingsSection: dom.notificationsSettingsSection,
        notificationsStatus: dom.notificationsStatus,
        getSectionDom: (...args) => getSectionDom(...args),
      },
      callbacks: {
        renderSettings,
        renderComposerPopover,
        renderAll,
        renderSessions,
        applyAppearancePreferences,
        applyChatZoomPercent,
        appearanceUtils,
        getDefaultAppearancePreferences,
        applySurfaceEffect,
        activateSurfaceEffect,
        handlePersonalityTabChange,
        getPersonalityActiveFile,
        setPersonalityDraft,
        renderPersonalityEditor,
        handlePersonalitySave,
        handlePersonalityReset,
        handlePersonalityOpenFolder,
        showToastMessage,
        showShellErrorToast,
        toErrorMessage,
        appendClientLog,
        showSessionActionError,
        getCurrentRuntimePreferences,
        getRuntimePreferenceSnapshot,
        runRuntimePreferenceActivity,
        openSettingsSection: navigateSettingsSection,
        handleRunSetupAgain,
        showSetupHelp,
        showFactoryReset,
        updateSkillsSettings,
        openSkillsScopeFolder,
        handleOfflineModeChange,
        refreshFeatureState,
        setActiveView,
        openSession,
        renderLogs,
        handleWorkspaceRootChoose,
        clearWorkspaceRoot,
        getProjectSwitcher,
      },
    }) || null;

    const settingsNavController = settingsNavUtils.createSettingsNavController?.({
      state,
      settingsNav: dom.settingsView?.querySelector('.settings-nav'),
      settingsContentScroll: dom.settingsView?.querySelector('.settings-content-scroll'),
      appendClientLog,
      getSectionRefreshPromise,
      beforeSectionChange: confirmSettingsSectionChange,
      onSectionChange: function (nextSection, previousSection) {
        // Leaving Limits re-reads it, so the rail's count includes what was changed there.
        // Leaving Limits re-reads it for the rail's number; opening Changed settings re-reads through its own refresher.
        if (normalizeSettingsSectionId(previousSection) === 'advanced' && !['advanced', 'changes'].includes(normalizeSettingsSectionId(nextSection))) void changedSettings?.refreshLimits?.();
        if (normalizeSettingsSectionId(nextSection) !== 'appearance') clearAppearancePalettePreview?.();
        if (nextSection !== 'usage') usageController?.deactivate?.();
        ensureSettingsSectionReady(nextSection);
        if (state.ui.activeView === 'settings') {
          refreshSectionWithWarning(nextSection);
        }
      },
    }) || null;

    // Shared appearance adapter (createAppearanceAdapter, localStorage-backed):
    // the guarded section reset (item 10) writes the defaults through it --
    // one localStorage read path, one `apply` hook (applyAppearancePreferences).
    let cachedAppearanceAdapter = null;
    function getAppearanceAdapter() {
      if (cachedAppearanceAdapter) {
        return cachedAppearanceAdapter;
      }
      if (typeof persistenceAdaptersUtils.createAppearanceAdapter !== 'function') {
        return null;
      }
      const storage = globalWindow?.localStorage;
      if (!storage) {
        return null;
      }
      try {
        cachedAppearanceAdapter = persistenceAdaptersUtils.createAppearanceAdapter({
          storage,
          appearanceUtils,
          applyAppearance: (preferences) => applyAppearancePreferences(preferences, { persist: false }),
          log: (message) => appendClientLog('WARN', 'settings.appearance_adapter', { message }),
        });
      } catch (_error) {
        cachedAppearanceAdapter = null;
      }
      return cachedAppearanceAdapter;
    }

    // The guarded Appearance section reset (per-field Revert is the shared
    // binding's). Appearance remains localStorage-owned.
    let fieldReset = null;
    function mountFieldReset() {
      if (fieldReset) {
        // Re-bind after dispose(): the cached instance was unmounted, so
        // re-mount it (idempotent while already mounted).
        fieldReset.mount();
        return;
      }
      if (typeof fieldResetUtils.createSettingsFieldReset !== 'function') {
        return;
      }
      const appearanceAdapter = getAppearanceAdapter();
      if (!appearanceAdapter) {
        return;
      }
      fieldReset = fieldResetUtils.createSettingsFieldReset({
        documentRef: globalDocument,
        onAfterReset: () => renderSettings(),
        log: (message) => appendClientLog('WARN', 'settings.field_reset', { message }),
        confirmLabels: { appearance: jt('settings.fieldReset.resetAppearance', 'Reset Appearance to its defaults?') },
        confirmDetails: { appearance: jt('settings.fieldReset.appearanceLost', 'Your theme, type, font size, effects and startup animation go back to their defaults.') },
        resetActions: {
          // Row 133: the reset covers the Appearance page. Rows that share its store but sit on Chat and General keep their values.
          appearance: () => {
            const before = { ...appearanceAdapter.read() };
            const next = { ...before };
            const defaults = getDefaultAppearancePreferences();
            const keys = (appearanceUtils || globalThis.appearanceUtils).APPEARANCE_PAGE_KEYS;
            for (const key of keys) next[key] = defaults[key];
            return appearanceAdapter.write(next).then((saved) => {
              const descriptors = globalThis.rendererSettingsFieldDescriptors?.listSettingDescriptors?.() || [];
              const logged = [];
              for (const key of keys) {
                const found = descriptors.find((item) => item.adapterId === 'appearance' && item.key === key);
                if (!found) continue;
                const norm = (v) => (found.kind === 'boolean' && typeof v === 'string' ? v !== 'off' : v);
                const prevVal = norm(before[key]);
                const nextVal = norm(saved[key]);
                if (prevVal !== nextVal) logged.push({ settingId: found.id, before: prevVal, after: nextVal, who: 'reset' });
              }
              if (logged.length) Promise.resolve(globalWindow?.jennyShell?.settingsChangeLog?.record?.(logged)).catch(() => {});
              applySurfaceEffect();
              activateSurfaceEffect(saved.surfaceEffectId);
              renderAll();
              return saved;
            });
          },
        },
      });
      fieldReset.mount();
    }

    let bound = false;
    function replayTitlebarLoadToggle(event) {
      if (event.detail?.replayed === true || isSettingsPageLoaded()) return;
      ensureSettingsPage().then((page) => {
        if (page && bound) globalDocument.dispatchEvent(new globalWindow.CustomEvent('jenny:titlebar-load-toggle', {
          detail: { ...event.detail, replayed: true },
        }));
      });
    }

    function onLimitsChanged() {
      if (state.ui.activeView === 'settings') void changedSettings?.refreshLimits?.();
    }

    function bind() {
      if (bound) {
        return;
      }
      bound = true;
      settingsNavController?.bind?.();
      globalDocument?.addEventListener?.('jenny:titlebar-load-toggle', replayTitlebarLoadToggle);
      globalDocument?.addEventListener?.('jenny:settings-limits-changed', onLimitsChanged);
      whenSettingsPageReady(() => {
        settingsEventBindings?.bind?.();
        mountFieldReset();
        ensureChangedSettings()?.render?.();
        // A launch that restores the Settings view skips setActiveView, which readies the page on
        // screen; ready it here so a lazy companion of the boot page (Models' Local only) binds.
        if (state.ui.activeView === 'settings') ensureSettingsSectionReady(state.ui.activeSettingsSection);
      });
      renderSettings();
    }

    function dispose() {
      for (const sectionId of initializedSections) {
        if (isLazySettingsSection(sectionId)) initializedSections.delete(sectionId);
      }
      if (!bound) {
        usageController?.dispose?.();
        usageConfirmDialog?.dispose?.();
        usageController = null;
        usageConfirmDialog = null;
        settingsController?.dispose?.();
        return;
      }
      bound = false;
      clearAppearancePalettePreview?.();
      globalDocument?.removeEventListener?.('jenny:titlebar-load-toggle', replayTitlebarLoadToggle);
      globalDocument?.removeEventListener?.('jenny:settings-limits-changed', onLimitsChanged);
      settingsEventBindings?.dispose?.();
      changedSettings?.dispose?.();
      changedSettings = null;
      settingsNavController?.dispose?.();
      fieldReset?.dispose?.();
      leaveDialog?.dispose?.();
      leaveDialog = null;
      syncDynamicSections = null;
      settingsController?.dispose?.();
      usageController?.dispose?.();
      usageConfirmDialog?.dispose?.();
      usageController = null;
      usageConfirmDialog = null;
    }

    return {
      bind,
      dispose,
      ensureSettingsPage,
      whenSettingsPageReady,
      renderSettings,
      renderComposerCarriers,
      renderComposerPopover,
      syncComposerInputHeight,
      navigateSettingsSection,
      restoreSettingsNavSection: () => settingsNavController?.restoreActiveSection?.(),
      ensureSettingsSectionReady,
      refreshSettingsSection,
      isSectionInitialized,
      getSectionRefreshPromise,
      notifyUsageTurnSettled: () => usageController?.notifyTurnSettled?.(),
      setDynamicSectionSync: (fn) => { syncDynamicSections = typeof fn === 'function' ? fn : null; },
      syncUsageVisibility: () => {
        const visible = state.ui.activeView === 'settings'
          && normalizeSettingsSectionId(state.ui.activeSettingsSection) === 'usage';
        return visible ? ensureUsageController()?.activate?.() : usageController?.deactivate?.();
      },
    };
  }

  return {
    createSettingsShellController,
  };
});
