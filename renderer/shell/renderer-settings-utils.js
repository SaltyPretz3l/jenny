(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const appearanceUtils = (typeof globalThis !== 'undefined' && globalThis.appearanceUtils)
    || (typeof require === 'function' ? require('../../shared/appearance-utils') : null);
  // The Settings script manifest loads these before this module (the page
  // shell loads support, foundation and the section registry); Node requires them.
  const load = (globalName, path) => globalThis[globalName] || require(path);
  // A team applies to this Jenny: Team chat density is greyed without one (also read by Changed settings, row 202).
  function teamSettingsApply(state) {
    return state?.features?.featureFlags?.team === true && (state.features?.teamData !== false
      || Boolean(globalThis.rendererTeamStore?.getTeamStore?.().snapshot?.().teams?.length));
  }
  const settingsSupport = load('rendererSettingsSupport', './renderer-settings-support');
  const settingsCoreRenderers = load('rendererSettingsCoreRenderers', './renderer-settings-core-renderers');
  const sectionRegistry = load('rendererSettingsSectionRegistry', './renderer-settings-section-registry');
  const { applyNote } = load('rendererSettingsFoundation', './renderer-settings-foundation');
  const {
    normalizeFeatureState, normalizeWorkspaceRootState, getToolConfigFieldsForRender,
    buildToolConfigFieldListMarkup, buildUiLanguageFieldMarkup, buildContextToggleListsMarkup,
    buildSettingsToggleListMarkup,
    buildWebSearchSectionMarkup, buildComputerStepLimitMarkup, syncComputerStepLimitBlock, buildCompactionTuningMarkup,
  } = settingsSupport;
  const {
    buildSettingsControlTowerModel, getModelName, renderSettingsControlTowerMarkup, syncSettingsControlTowerIndicators,
  } = load('rendererSettingsControlTowerUtils', './renderer-settings-control-tower-utils');
  const { renderSetupSettingsRow } = settingsCoreRenderers;
  const defaultsAdoptionMod = () => globalThis.rendererSettingsDefaultsAdoption || null;
  const {
    renderLazyManagers, renderSurfaceEffectCopy, renderSurfaceEffectPreview, disposeSurfaceEffectPreview, renderJennyChatModels,
  } = load('rendererSettingsLazyRenderers', './renderer-settings-lazy-renderers');
  const { paintSlot } = load('rendererSettingsV2Surfaces', './renderer-settings-v2-surfaces');
  const appearancePicker = load('rendererSettingsAppearancePicker', './renderer-settings-appearance-picker');

  /* Settings > Team (row 123, slice 1g-1). The flag state shows or hides the nav item and card; the
   * page's scripts load only while the `team` flag is exactly true and Team is the section on screen,
   * so with the flag off no team script loads and `jennyShell.team` is never touched. */
  let teamScriptsLoad = null;
  // A Node-only require: the renderer's `require` is Monaco's AMD loader, which throws for any module it does not know.
  const nodeRequire = (id) => { try { return typeof module === 'object' && module.exports ? require(id) : null; } catch (error) { if (error && error.code === 'MODULE_NOT_FOUND') return null; throw error; } };
  // A failed load waits for the next entry into Team instead of retrying on every render pass.
  let teamLoadFailed = false;
  let teamWasActive = false;
  const TEAM_STYLE = 'styles/team-settings.css';
  const TEAM_SECTION_STYLES = [TEAM_STYLE, 'styles/team-avatars.css']; // the You row's avatar button
  // E50: with `teamData: false` and no gate loaded, the page's own scripts and stylesheet load without it. The
  // sheet lands at its cascade slot (row 236 W1.1) and is waited for with the scripts; a failed sheet still shows.
  function loadSectionOnly(windowRef, loader, scripts, styles = [TEAM_STYLE]) {
    const sheets = windowRef.stylesheetLoaderUtils || nodeRequire('../shared/stylesheet-loader-utils');
    const styled = sheets && windowRef.document ? sheets.ensureStylesheets(styles, { slot: 'before-core', marker: 'data-team-style', document: windowRef.document }) : null;
    const loaded = scripts.reduce((ready, [src, name]) => ready.then((ok) => ok && Promise.resolve(loader.ensureScript({ src, isReady: () => Boolean(windowRef[name]) }))
      .then((done) => done === true, () => false)), Promise.resolve(true));
    return Promise.all([loaded, styled]).then(([ok]) => ok);
  }

  function loadTeamScripts(windowRef, teamData) {
    if (teamScriptsLoad) return teamScriptsLoad;
    const manifest = windowRef.rendererSettingsScriptManifest || nodeRequire('./renderer-settings-script-manifest');
    const scripts = (manifest && manifest.teamSection) || [];
    const loader = windowRef.scriptLoaderUtils;
    if (!scripts.length || typeof loader?.ensureScript !== 'function') return Promise.resolve(false);
    // Otherwise the team assets load through the Team tab gate's loader (slice 1g-2). With the flag on the
    // shell has normally loaded that file already; if not, it is loaded first.
    const [gateSrc, gateName] = ((manifest && manifest.teamGate) || [])[0] || [];
    let assets;
    if (teamData === false && !windowRef[gateName]) {
      assets = loadSectionOnly(windowRef, loader, scripts, TEAM_SECTION_STYLES);
    } else {
      const gate = () => windowRef[gateName] || nodeRequire('../team/renderer-team-tab-gate');
      const gateReady = gate() ? Promise.resolve(true) : Promise.resolve(loader.ensureScript({ src: gateSrc, isReady: () => Boolean(windowRef[gateName]) }));
      assets = gateReady.then(() => (gate() ? gate().ensureTeamAssets({ windowRef, scripts, styles: TEAM_SECTION_STYLES }) : false), () => false);
    }
    teamScriptsLoad = assets.then((ok) => {
      if (ok !== true) { teamScriptsLoad = null; teamLoadFailed = true; }
      return ok === true;
    });
    return teamScriptsLoad;
  }

  /* Settings > Remote Control (row 229): the section's scripts and stylesheets load on its first open, and the page
   * reads `remote.getState` only after that, so before then nothing is loaded, called or subscribed. It shares the Team
   * list rules, so both sheets load. A failed load waits for the next entry into the section. */
  let remoteLoad = null;
  let remoteWasActive = false;
  function loadRemoteScripts(windowRef) {
    if (remoteLoad) return remoteLoad;
    const manifest = windowRef.rendererSettingsScriptManifest || nodeRequire('./renderer-settings-script-manifest');
    const scripts = (manifest && manifest.remoteSection) || [];
    const loader = windowRef.scriptLoaderUtils;
    if (!scripts.length || typeof loader?.ensureScript !== 'function') return Promise.resolve(false);
    remoteLoad = loadSectionOnly(windowRef, loader, scripts, [TEAM_STYLE, 'styles/remote-settings.css']).then((ok) => { if (!ok) remoteLoad = null; return ok === true; });
    return remoteLoad;
  }

  function syncRemoteSettingsSection({ state, windowRef = globalThis, activeSection = '' } = {}) {
    const remote = windowRef.rendererSettingsRemoteSection;
    const view = state?.ui?.activeView;
    const active = activeSection === 'remote' && (typeof view !== 'string' || view === 'settings');
    const entering = active && !remoteWasActive;
    remoteWasActive = active;
    if (!active) { remote?.leaveRemoteSection?.(); return; }
    const container = windowRef.document?.getElementById?.('remoteSettingsSection');
    if (!container) return;
    if (remote) { remote.showRemoteSection(container, { windowRef }); return; }
    if (!entering && remoteLoad === null) return;
    void loadRemoteScripts(windowRef).then((ok) => {
      if (ok && remoteWasActive) windowRef.rendererSettingsRemoteSection?.showRemoteSection?.(container, { windowRef });
    });
  }

  function syncTeamSettingsSection({ state, windowRef = globalThis, activeSection = '' } = {}) {
    const doc = windowRef && windowRef.document;
    const flags = (state && state.features && state.features.featureFlags) || {};
    const navUtils = globalThis.rendererSettingsNavUtils || nodeRequire('./renderer-settings-nav-utils');
    navUtils?.syncFeatureFlaggedSettings?.(doc, flags);
    const team = windowRef.rendererSettingsTeamSection;
    const active = flags.team === true && activeSection === 'team';
    const entering = active && !teamWasActive;
    teamWasActive = active;
    if (!active) {
      team?.leaveTeamSection?.();
      return;
    }
    const container = doc?.getElementById?.('teamSettingsSection');
    if (!container) return;
    const teamData = state.features?.teamData;
    if (team) {
      team.showTeamSection({ container, teamData });
      return;
    }
    if (teamLoadFailed && !entering) return;
    teamLoadFailed = false;
    void loadTeamScripts(windowRef, teamData).then((ok) => {
      const still = state.features?.featureFlags?.team === true && state.ui?.activeView === 'settings'
        && sectionRegistry.normalizeSettingsSectionId(state.ui.activeSettingsSection) === 'team';
      if (ok && still) windowRef.rendererSettingsTeamSection?.showTeamSection?.({ container, teamData: state.features?.teamData });
    });
  }

  /* Settings > Jenny chat (row 86, picks S1 + Q1): the Digests group's "While you were away" switch (the
   * primary_digests flag) and one Quiet hours row holding the chatUi digestQuietStart / digestQuietEnd
   * selects, in its own group since row 89 (pick Q1: quiet hours also silence the Jenny chat's desktop
   * notifications, so they stay editable while digests are off). Rendered once, then patched in place, so
   * a select keeps its node and focus across the re-render that follows a save. */
  const QUIET_HOURS_IDS = ['digestQuietStartSelect', 'digestQuietEndSelect'];
  function renderJennyChatDigests(list, state, quietList = list) {
    // The binding module loads after this one; resolve at render time and skip until it is there.
    const pick = (globalName, path) => globalThis[globalName] || (typeof require === 'function' ? require(path) : null);
    const descriptors = pick('rendererSettingsFieldDescriptors', './renderer-settings-field-descriptors');
    const binding = pick('rendererSettingsFieldBinding', './renderer-settings-field-binding');
    const settingsField = globalThis.inventory?.settingsField || pick('inventorySettingsField', '../inventory/settings-field');
    const { escapeHtml } = pick('stringUtils', '../../shared/string-utils') || {};
    if (!list || typeof list.querySelector !== 'function' || !quietList || typeof quietList.querySelector !== 'function') return;
    if (!descriptors || !binding || typeof settingsField !== 'function' || !escapeHtml) return;
    const toggle = descriptors.getSettingDescriptor('primaryDigestsToggle');
    const quiet = QUIET_HOURS_IDS.map((id) => descriptors.getSettingDescriptor(id));
    const on = state?.features?.featureFlags?.primary_digests === true;
    const values = quiet.map((descriptor) => descriptors.normalizeSettingValue(descriptor, state?.[descriptor.key]));
    if (!list.firstElementChild) {
      const [start, end] = quiet.map((descriptor, index) => binding.renderSettingControl(descriptor, values[index], { describedBy: 'digestQuietHoursHelp' }));
      const [from, to] = [jt('settings.jennyChat.quietHours.from', 'From'), jt('settings.jennyChat.quietHours.to', 'to')].map((word) => `<span class="settings-field-side" aria-hidden="true">${escapeHtml(word)}</span>`);
      const quietRow = settingsField({
        id: 'digestQuietHoursRow', variant: 'row', className: 'settings-field--block', // the group heading names it
        help: binding.resolveSettingCopy(quiet[0]).description, helpId: 'digestQuietHoursHelp',
        dataset: { 'setting-id': 'digestQuietHoursRow' },
        controlHtml: `<span class="settings-field-stack-line">${from}${start}${to}${end}</span>`,
      });
      if (quietList === list) list.innerHTML = binding.renderSettingRow(toggle, on) + quietRow;
      else {
        list.innerHTML = binding.renderSettingRow(toggle, on);
        quietList.innerHTML = quietRow;
      }
      return;
    }
    binding.syncSettingRow(list, toggle, on);
    quiet.forEach((descriptor, index) => binding.syncSettingRow(quietList, descriptor, values[index]));
  }

  function createSettingsRenderer(deps) {
    const { state, shouldPatchSection = () => true } = deps;
    const { ACTIVITY_SCOPE } = deps.constants;
    const {
      appearanceSettingsSection, generalSettingsSection, chatSettingsSection, appearanceSurfaceEffectMeta, appearanceSurfaceEffectPreview,
      appearanceHoloList, appearanceSpellcheckList,
      settingsModelCard,
      modelStartupLoadList, appearanceResetButton,
      modelCatalogEmpty,
      accountSummary, localProfileSettingsMount,
      setupSettingsSummary, setupSettingsActions,
      settingsControlTowerHost,
      contextStatus, contextSettingsSection,
      contextSourcesList, contextRuntimeList, contextCompactionTuning,
      toolsConfigFieldList, permissionsSettingsSection, toolsFilesList, toolsWebList, toolsComputerList, toolsTerminalList, toolsCodeList,
      toolsWorkspaceLine, toolsApprovalRulesList, toolsWorkspacePath, toolsWorkspaceStatus,
      toolsWorkspaceProject, toolsWorkspaceChooseButton,
      editorStatus, editorSettingsFieldList,
      homeStatus, homeSettingsFieldList, notificationsSettingsSection,
    } = deps.dom;
    const appearanceLanguageField = deps.dom.appearanceLanguageField
      || (typeof globalThis !== 'undefined' ? globalThis.document?.getElementById('appearanceLanguageField') : null);

    const {
      getCurrentRuntimePreferences, normalizeAppearancePreferences,
      getPalettePresets, getTypographyPresets, getSurfaceEffectPresets,
      previewAppearancePalette = null,
      clearAppearancePalettePreview = null,
      getThemeBundles = function fallbackGetThemeBundles() { return []; },
      getComposerHoloOptions = function fallbackGetComposerHoloOptions() {
        return [{ id: 'off', label: jt('common.off', 'Off') }, { id: 'on', label: jt('common.on', 'On') }];
      },
      getFontScalePresets = function fallbackGetFontScalePresets() { return []; },
      getChatWidthPresets = function fallbackGetChatWidthPresets() { return []; },
      detectActiveThemeBundle = function fallbackDetectActiveThemeBundle() { return null; },
      getActivitySnapshot, getMostRecentActivity, isActivityBusy,
      applyActivityAttributes,
      isDefaultAppearancePreferences,
      renderPersonalityEditor, renderSkillsManager, renderOfflineManager, escapeHtml, getActiveSession,
      getSectionDom = function noopGetSectionDom() { return {}; },
      isSectionInitialized = function alwaysReady() { return true; },
    } = deps.callbacks;
    const fieldDescriptors = globalThis.rendererSettingsFieldDescriptors
      || (typeof require === 'function' ? require('./renderer-settings-field-descriptors') : null);
    // One option list per Appearance select: the control, edit validation and
    // the "Default: <label>" meta all read it.
    appearancePicker.registerAppearanceOptionSources(fieldDescriptors, {
      state, appearanceUtils, getThemeBundles, getPalettePresets, getTypographyPresets,
      getFontScalePresets, getChatWidthPresets, getSurfaceEffectPresets,
      detectActiveThemeBundle, normalizeAppearancePreferences,
    });
    // Rendered once into its [data-setting-mount] host, patched in place afterwards.
    // The binding module loads after this one, so it resolves at render time.
    // `afterId` names the row a host missing from index.html is created after.
    function mountSettingRow(section, id, value, { afterId, ...extra } = {}) {
      const fieldBinding = globalThis.rendererSettingsFieldBinding
        || (typeof require === 'function' ? require('./renderer-settings-field-binding') : null);
      let mount = section?.querySelector?.(`[data-setting-mount="${id}"]`);
      const sibling = !mount && afterId ? section?.querySelector?.(`[data-setting-mount="${afterId}"]`) : null;
      if (sibling) {
        mount = sibling.ownerDocument.createElement('div');
        mount.dataset.settingMount = id;
        sibling.after(mount);
      }
      const descriptor = fieldDescriptors?.getSettingDescriptor?.(id);
      if (!mount || !descriptor || typeof fieldBinding?.mountSettingRow !== 'function') return null;
      fieldBinding.mountSettingRow(mount, descriptor, value, { className: 'select-shell', ...extra });
      return mount;
    }
    function shouldRenderLazySection(sectionId) { return isSectionInitialized(sectionId); }
    /* DOM lookup is read-only and inexpensive — return existing static markup
     * even when the section's lazy bindings have not yet been wired, so the
     * initial render can still reflect toggle/state values. Event-handler
     * registration remains gated by ensureSettingsSectionReady. */
    function getLazySectionDom(sectionId) { return getSectionDom(sectionId) || {}; }
    // The section on screen, or '' while Settings is not the active view.
    function activeSettingsSection() {
      return state.ui?.activeView === 'settings'
        ? sectionRegistry.normalizeSettingsSectionId(state.ui.activeSettingsSection) : '';
    }

    function renderSettings() {
      const modelCatalogUnavailable = state.modelList?.available === false;
      const modelCatalogReason = String(state.modelList?.reason || '').trim();
      const runtimePreferences = getCurrentRuntimePreferences();
      const appearancePreferences = normalizeAppearancePreferences(state.ui.appearance);
      const surfaceEffectPresets = getSurfaceEffectPresets();
      const surfaceEffectPreset = surfaceEffectPresets.find((preset) => preset.id === appearancePreferences.surfaceEffectId) || surfaceEffectPresets[0];
      const activeThemeBundle = detectActiveThemeBundle(appearancePreferences);
      const composerHoloOptions = getComposerHoloOptions();
      const composerHoloOption = composerHoloOptions.find((option) => option.id === appearancePreferences.composerHoloId) || composerHoloOptions[0];
      const appZoomPercent = Number(state.ui.appZoomPercent) || 110; // APP_ZOOM_DEFAULT (services/shell-config-zoom-state.js)
      const runtimeModelActivity = getMostRecentActivity([
        ACTIVITY_SCOPE.settingsModelLoad,
        ACTIVITY_SCOPE.settingsModelUnload,
      ]);
      const settingsContextActivity = getActivitySnapshot(ACTIVITY_SCOPE.settingsContextPreferences);
      const contextPreferences = runtimePreferences.contextPreferences;
      state.features = normalizeFeatureState(state.features);
      const featureState = state.features;
      const featureFlags = featureState.featureFlags || {};
      const featureTools = featureState.tools || {};
      const featureAvailability = featureState.availability || {};
      const toolAvailability = featureAvailability.tools || {};
      const toolConfigFields = getToolConfigFieldsForRender(featureState);
      state.workspaceRoot = normalizeWorkspaceRootState(state.workspaceRoot);
      const workspaceRootState = state.workspaceRoot;
      const featureWorkspaceRootStatus = featureAvailability.runtime?.workspaceRootStatus || {
        state: 'missing',
        message: jt('settings.tools.workspaceNotConfigured', 'No workspace root is configured yet.'),
      };
      const workspaceRootStatus = workspaceRootState.status || featureWorkspaceRootStatus;
      const backendMode = String(state.backend?.mode || '').trim().toLowerCase();
      const contextUnavailable = backendMode === 'external';
      const activeSection = activeSettingsSection();
      const toggleSwitch = globalThis.inventory?.toggleSwitch || null;
      if (settingsControlTowerHost) {
        const controlTowerModel = buildSettingsControlTowerModel({
          state,
        });
        paintSlot(settingsControlTowerHost, renderSettingsControlTowerMarkup(controlTowerModel, { escapeHtml }));
        syncSettingsControlTowerIndicators(controlTowerModel, { documentRef: settingsControlTowerHost.ownerDocument });
      }

      // Bundle keeps the wide dropdown; palette mounts the grouped mini-theme card grid (row 260 D3 A).
      appearancePicker.mountAppearanceThemeRows({
        section: appearanceSettingsSection, mountSettingRow, activeThemeBundle, appearancePreferences,
        groups: appearanceUtils?.getPaletteGroups?.() || [], presets: getPalettePresets(),
        previewPalette: previewAppearancePalette, clearPreview: clearAppearancePalettePreview, active: activeSection === 'appearance',
      });
      mountSettingRow(appearanceSettingsSection, 'appearanceTypographySelect', appearancePreferences.typographyId);
      mountSettingRow(appearanceSettingsSection, 'appearanceFontScaleSelect', appearancePreferences.fontScaleId);
      const surfaceEffectMount = mountSettingRow(appearanceSettingsSection, 'appearanceSurfaceEffectSelect', appearancePreferences.surfaceEffectId);
      mountSettingRow(appearanceSettingsSection, 'appearanceAppZoomSelect', appZoomPercent);
      // Row 133: Chat › Layout and Side panel, General › Machine status (rows that left Appearance).
      mountSettingRow(chatSettingsSection, 'appearanceChatWidthSelect', appearancePreferences.chatWidthId);
      mountSettingRow(chatSettingsSection, 'transcriptViewDefaultSelect', state.transcriptViewDefault);
      // Row 123 layout D5: Team chat density sits after Transcript view; greyed with its reason, never hidden, while no team applies.
      const teamKnown = teamSettingsApply(state);
      mountSettingRow(chatSettingsSection, 'appearanceTeamDensitySelect', appearancePreferences.teamDensityId, { afterId: 'transcriptViewDefaultSelect',
        disabledReason: teamKnown ? '' : jt('settings.teamDensity.noTeam', 'Join or host a team to use this.') });
      mountSettingRow(chatSettingsSection, 'promptEnhanceToggle', state.features?.featureFlags?.prompt_enhance !== false, { afterId: 'appearanceTeamDensitySelect' });
      globalThis.rendererPromptEnhanceLive?.syncAll();
      mountSettingRow(chatSettingsSection, 'appearanceArtifactAutoOpenToggle', appearancePreferences.artifactAutoOpen === true);
      mountSettingRow(chatSettingsSection, 'changePicturesToggle', state.features?.featureFlags?.change_pictures !== false, { afterId: 'appearanceArtifactAutoOpenToggle' });
      // Row 257 2H: the helpers wake switch is the Chat page's Helpers group; greyed with its reason, never hidden, while helpers are off.
      const helperFlags = state.features?.featureFlags || {};
      mountSettingRow(chatSettingsSection, 'helpersWakeJennyToggle', state.helpersWakeJenny !== false, { disabledReason: helperFlags.subagent_unified_runtime === false
        ? jt('settings.chat.helpers.off', 'Helpers are turned off.')
        : (helperFlags.subagent_background === false || helperFlags.subagent_auto_wake === false ? jt('settings.chat.helpers.backgroundOff', 'Background helpers are turned off.') : '') });
      // Row 257 3D: "Let Jenny resume helpers" follows the wake switch, greyed with its reason while helpers or resuming are off.
      mountSettingRow(chatSettingsSection, 'helpersModelResumeToggle', state.helpersModelResume !== false, { afterId: 'helpersWakeJennyToggle', disabledReason: helperFlags.subagent_unified_runtime === false
        ? jt('settings.chat.helpers.off', 'Helpers are turned off.')
        : (helperFlags.subagent_model_resume === false || helperFlags.subagent_resume === false ? jt('settings.chat.helpers.resumeOff', 'Resuming helpers is turned off.') : '') });
      // Row 257 Wave 4: "Let helpers edit files" follows, greyed with its reason while helpers or writing helpers are off.
      mountSettingRow(chatSettingsSection, 'helpersWriteToggle', state.helpersWrite !== false, { afterId: 'helpersModelResumeToggle', disabledReason: helperFlags.subagent_unified_runtime === false
        ? jt('settings.chat.helpers.off', 'Helpers are turned off.')
        : (helperFlags.subagent_write_helpers === false ? jt('settings.chat.helpers.writeOff', 'Helpers that edit files are turned off.') : '') });
      // Row 257 Wave 6: messages between helpers, greyed the same way.
      mountSettingRow(chatSettingsSection, 'helpersMessageToggle', state.helpersMessage !== false, { afterId: 'helpersWriteToggle', disabledReason: helperFlags.subagent_unified_runtime === false
        ? jt('settings.chat.helpers.off', 'Helpers are turned off.')
        : (helperFlags.subagent_sibling_messaging === false ? jt('settings.chat.helpers.messageOff', 'Messages between helpers are turned off.') : '') });
      // Row 286: the web for helpers that only read, greyed too while the web tools themselves are off.
      mountSettingRow(chatSettingsSection, 'helpersWebToggle', state.helpersWeb !== false, { afterId: 'helpersMessageToggle', disabledReason: helperFlags.subagent_unified_runtime === false
        ? jt('settings.chat.helpers.off', 'Helpers are turned off.')
        : (helperFlags.subagent_web === false ? jt('settings.chat.helpers.webOff', 'The web is turned off for helpers.')
          : (state.features?.tools?.web === false ? jt('settings.chat.helpers.webToolsOff', 'Web tools are turned off in Settings > Tools.') : '')) });
      // Row 286: commands for helpers that edit files, greyed too while helpers may not edit.
      mountSettingRow(chatSettingsSection, 'helpersCommandsToggle', state.helpersCommands !== false, { afterId: 'helpersWebToggle', disabledReason: helperFlags.subagent_unified_runtime === false
        ? jt('settings.chat.helpers.off', 'Helpers are turned off.')
        : (helperFlags.subagent_write_helpers === false || state.helpersWrite === false ? jt('settings.chat.helpers.writeOff', 'Helpers that edit files are turned off.')
          : (helperFlags.subagent_commands === false ? jt('settings.chat.helpers.commandsOff', 'Commands are turned off for helpers.') : '')) });
      mountSettingRow(chatSettingsSection?.ownerDocument, 'specialistMemoryReviewToggle', state.specialistMemoryReview === true, { disabledReason: helperFlags.subagent_unified_runtime === false || helperFlags.subagent_specialists === false
        ? jt('settings.specialists.off', 'Specialists are turned off.') : '' });
      // With sketch blocks off the model is told Mermaid whatever this says: keep the row, greyed out, with the reason.
      const sketchOff = state.features?.featureFlags?.sketch_blocks === false;
      const drawingMount = chatSettingsSection?.querySelector?.('[data-setting-mount="drawingInstructionsSelect"]');
      if (drawingMount && (drawingMount.dataset.sketchOff === 'true') !== sketchOff) drawingMount.replaceChildren();
      const drawingRow = mountSettingRow(chatSettingsSection, 'drawingInstructionsSelect', state.drawingInstructions || 'short', sketchOff
        ? { afterId: 'changePicturesToggle', disabled: true, rowClassName: 'settings-field--unavailable', description: jt('settings.drawingInstructions.unavailable', 'Sketch drawings are turned off, so the model is told to write Mermaid.') }
        : { afterId: 'changePicturesToggle', disabled: false });
      if (drawingRow) drawingRow.dataset.sketchOff = String(sketchOff);
      globalThis.rendererPerformanceSettings?.mountRows(generalSettingsSection, mountSettingRow);
      if (appearanceLanguageField && shouldPatchSection('appearanceLanguage')) {
        appearanceLanguageField.innerHTML = buildUiLanguageFieldMarkup({
          value: state.uiLanguage,
          use24HourTime: state.use24HourTime,
          selectField: typeof globalThis !== 'undefined' ? globalThis.inventory?.selectField : null,
        });
      }
      if (appearanceHoloList) {
        paintSlot(appearanceHoloList, buildSettingsToggleListMarkup({
          escapeHtml,
          toggleSwitch,
          fields: appearanceUtils.getAppearanceToggleFields({ jt, composerHoloOption, appearancePreferences, startupAnimationFlagOff: state.features?.featureFlags?.startup_animation === false }),
        }));
      }
      const titlebarLoadList = generalSettingsSection?.querySelector?.('#generalTitlebarLoadList');
      if (titlebarLoadList) {
        paintSlot(titlebarLoadList, buildSettingsToggleListMarkup({ escapeHtml, toggleSwitch, fields: appearanceUtils.getMachineStatusToggleFields({ appearancePreferences }) }));
      }
      if (appearanceSpellcheckList) {
        paintSlot(appearanceSpellcheckList, buildSettingsToggleListMarkup({
          escapeHtml,
          toggleSwitch,
          fields: [
            { id: 'appearanceSpellcheckToggle', checked: state.features?.featureFlags?.text_spellcheck !== false },
          ],
        }));
      }
      // Running now shows the loaded model; this note is the one place the catalog's failure and its reason show.
      applyNote(modelCatalogEmpty, !modelCatalogUnavailable ? ''
        : modelCatalogReason
          ? jt('settings.modelLibrary.catalogUnavailableReason', 'Model catalog unavailable: {reason} Using the backend default; load actions may not work until the local engine is reachable.', { reason: modelCatalogReason })
          : jt('settings.modelLibrary.catalogUnavailableFallback', 'Model catalog unavailable. Using the backend default; load actions may not work until the local engine is reachable.'));
      const canEditSessionRuntime = Boolean(state.auth.authenticated);
      if (appearanceResetButton) appearanceResetButton.disabled = isDefaultAppearancePreferences(appearancePreferences);
      // The composer render pass (renderComposerState) owns this control's
      // locked state via the inert-readable floor; a native write here would
      // fight it (S3, spec §6).
      const localProfileName = String(state.auth?.user?.display_name || jt('settings.account.localUser', 'Local User')).trim() || jt('settings.account.localUser', 'Local User');
      accountSummary.textContent = jt('settings.account.storedAs', 'Stored on this device as {name}.', { name: localProfileName });
      if (localProfileSettingsMount && localProfileSettingsMount.dataset.profileName !== localProfileName) {
        const textField = (typeof globalThis !== 'undefined' && globalThis.inventoryTextField)
          || (typeof require === 'function' ? require('../inventory/text-field') : null);
        const actionButton = (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
          || (typeof require === 'function' ? require('../inventory/action-button') : null);
        if (typeof textField === 'function' && typeof actionButton === 'function') {
          localProfileSettingsMount.innerHTML = textField({
            id: 'localProfileDisplayName',
            label: jt('settings.account.nameLabel', 'Profile name'),
            value: localProfileName,
            maxLength: 80,
            hint: jt('settings.account.nameHint', 'Stored locally; it is not an account identifier.'),
          }) + '<div class="settings-actions">'
            + actionButton({ id: 'save-local-profile', label: jt('settings.account.saveProfile', 'Save profile'), variant: 'primary' })
            + '</div>';
          localProfileSettingsMount.dataset.profileName = localProfileName;
        }
      }
      renderSetupSettingsRow({
        setupSnapshot: state.setup || {}, hasModel: Boolean(getModelName(state)),
        setupSettingsSummary,
        setupSettingsActions,
      });
      defaultsAdoptionMod()?.mountInSettings?.({ state, setupSettingsActions, renderSettings });
      const contextSaveError = settingsContextActivity?.state === 'error' ? String(settingsContextActivity.message || '').trim() : '';
      applyNote(contextStatus, contextSaveError || (contextUnavailable
        ? jt('settings.context.managedSidecarOnly', 'Context controls are available only when the managed sidecar backend is active.')
        : ''));
      if (contextSaveError && contextStatus && globalThis.inventory?.statusRow) contextStatus.innerHTML = globalThis.inventory.statusRow({ tone: 'danger', message: contextSaveError, compact: true });
      // Chat › This chat changes only the open chat: its heading names it, and with no chat open the rows are disabled
      // with the reason in the group note (owner, 2026-11-26).
      const openChat = typeof getActiveSession === 'function' ? getActiveSession() : null;
      const thisChatOff = !canEditSessionRuntime || contextUnavailable || isActivityBusy(settingsContextActivity) || !openChat;
      const contextScopeNote = contextSettingsSection?.querySelector?.('#contextScopeNote');
      const contextScopeHeading = contextSettingsSection?.querySelector?.('#contextSourcesHeading');
      const openTitle = openChat ? String(openChat.title || '').trim() || jt('settings.chat.thisChat.untitled', 'New chat') : '';
      const scopeText = openChat
        ? jt('settings.chat.thisChat.scopeOpen', 'These change only the chat you have open: {title}.', { title: openTitle })
        : jt('settings.chat.thisChat.noChatReason', 'Open a chat to change its settings.');
      const headingText = openChat ? jt('settings.chat.thisChat.headingNamed', 'This chat: {title}', { title: openTitle }) : jt('settings.chat.thisChat.heading', 'This chat');
      if (contextScopeNote && contextScopeNote.textContent !== scopeText) contextScopeNote.textContent = scopeText;
      if (contextScopeHeading && contextScopeHeading.textContent !== headingText) contextScopeHeading.textContent = headingText;
      if (modelStartupLoadList) {
        paintSlot(modelStartupLoadList, buildSettingsToggleListMarkup({
          toggleSwitch,
          escapeHtml,
          fields: [{
            id: 'modelStartupLoadToggle',
            checked: state.localEngines?.startupModelLoad !== false,
            disabled: !state.auth.authenticated,
          }],
        }));
      }
      if (contextSourcesList || contextRuntimeList) {
        const contextToggleLists = buildContextToggleListsMarkup({
          contextPreferences,
          featureFlags,
          prefsDisabled: thisChatOff,
          flagsDisabled: contextUnavailable,
          escapeHtml,
          toggleSwitch,
        });
        paintSlot(contextSourcesList, contextToggleLists.sources);
        paintSlot(contextRuntimeList, contextToggleLists.runtime);
      }
      if (contextCompactionTuning && shouldPatchSection('compactionPrompt')) {
        const compactionTuning = state.compactionTuning && typeof state.compactionTuning === 'object' ? state.compactionTuning : {};
        contextCompactionTuning.innerHTML = buildCompactionTuningMarkup({
          customPromptValue: String(compactionTuning.customPrompt || ''),
          disabled: contextUnavailable || isActivityBusy(state.compactionTuningActivity),
          statusMessage: state.compactionTuningActivity?.message || '',
          statusTone: state.compactionTuningActivity?.tone || 'info',
          escapeHtml,
          actionButton: globalThis.inventory?.actionButton || null,
        });
      }
      const toolOn = (key) => (Object.prototype.hasOwnProperty.call(featureTools, key)
        ? featureTools[key] === true : toolConfigFields.find((field) => field.key === key)?.default === true);
      // Permissions (row 133): four fixed rows in the card's mounts, patched in place (never a focused control).
      for (const [id, value] of [['defaultRunModeSelect', state.defaultRunMode], ['safetyModeSelect', state.safetyMode],
        ['unattendedGuardMinutesInput', state.unattendedGuardMinutes], ['autoApproveStreakCapInput', state.autoApproveStreakCap]]) {
        const descriptor = fieldDescriptors?.getSettingDescriptor?.(id);
        if (descriptor) mountSettingRow(permissionsSettingsSection, id, fieldDescriptors.normalizeSettingValue(descriptor, value), { className: '' });
      }
      if (toolsConfigFieldList && shouldPatchSection('toolsConfig')) {
        const groups = [
          [toolsFilesList, ['fileTools', 'richFiles', 'dataset', 'imageRead']],
          [toolsWebList, ['web']],
          [toolsComputerList, ['computer']],
          [toolsTerminalList, ['bash']],
          [toolsCodeList, ['pythonRuntime', 'lsp', 'worktree', 'subagents']],
        ];
        const knownKeys = groups.flatMap(([, keys]) => keys);
        for (const [host, keys] of groups) {
          if (!host) continue;
          host.innerHTML = buildToolConfigFieldListMarkup({
            fields: toolConfigFields.filter((field) => keys.includes(field.key) || (host === toolsCodeList && !knownKeys.includes(field.key))),
            tools: featureTools, availability: toolAvailability, pdfAddonNeeded: toolsConfigFieldList.dataset.pdfAddonNeeded === 'true',
          });
        }
        if (toolsWebList) toolsWebList.insertAdjacentHTML('beforeend', buildWebSearchSectionMarkup({
          visible: true, parentOff: !toolOn(settingsSupport.TOOL_DEPENDENTS?.webSearch),
          webSearch: featureState.webSearch, secretStatus: state.webSearchSecrets || null, escapeHtml,
        }));
        if (toolsComputerList && typeof buildComputerStepLimitMarkup === 'function') {
          toolsComputerList.insertAdjacentHTML('beforeend', buildComputerStepLimitMarkup({
            maxSteps: featureState.computerUseMaxStepsPerTurn,
            repaired: featureState.computerUseMaxStepsRepaired === true,
            disabled: featureState.availability?.runtime?.windowsOnly === false,
            escapeHtml, fieldDescriptors,
          }));
        }
      }
      // Dependent rows follow their parent on every render: the guard above holds the lists
      // while one of them has focus or an unsaved key, and a held row must not stay writable.
      settingsSupport.syncToolDependents(toolsConfigFieldList, {
        toolOn, availability: toolAvailability, inventory: globalThis.inventory || null,
      });
      if (toolsComputerList && typeof syncComputerStepLimitBlock === 'function') {
        syncComputerStepLimitBlock(toolsComputerList, {
          maxSteps: featureState.computerUseMaxStepsPerTurn, repaired: featureState.computerUseMaxStepsRepaired === true,
          disabled: featureState.availability?.runtime?.windowsOnly === false, escapeHtml, fieldDescriptors,
        });
      }
      const setStatusText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
      if (toolsWorkspaceLine) toolsWorkspaceLine.dataset.state = workspaceRootStatus.state === 'ready' ? 'ready' : 'blocked';
      setStatusText(toolsWorkspacePath, workspaceRootState.path || jt('settings.tools.noWorkspaceRootSelected', 'No workspace root selected.'));
      setStatusText(toolsWorkspaceStatus, workspaceRootStatus.state === 'ready'
        ? ''
        : workspaceRootStatus.state === 'invalid'
          ? workspaceRootStatus.message || jt('settings.tools.invalidWorkspaceRoot', 'The current workspace root is invalid. Choose a new root to unlock workspace-aware tools.')
          : jt('settings.tools.chooseWorkspaceDescription', 'Choose a workspace root to unlock workspace-aware tools, project skills, and local guidance.'));
      if (toolsWorkspaceChooseButton) {
        toolsWorkspaceChooseButton.textContent = jt('settings.tools.openWorkspace', 'Open Workspace');
      }
      settingsCoreRenderers.paintToolsWorkspaceProject(toolsWorkspaceProject, workspaceRootState.path, workspaceRootStatus.state);
      if (editorSettingsFieldList) {
        globalThis.rendererSettingsEditorSection?.renderEditorSection?.({
          container: editorSettingsFieldList,
          status: editorStatus,
          ide: state.ui?.ide || null,
        });
      }
      if (homeSettingsFieldList) {
        globalThis.rendererSettingsHomeSection?.renderHomeSection?.({ container: homeSettingsFieldList, status: homeStatus, state });
      }
      if (notificationsSettingsSection) {
        globalThis.rendererSettingsNotificationsSection?.renderNotificationsSection?.({ container: notificationsSettingsSection, state });
      }
      const jennyChatDigestsList = typeof document !== 'undefined' ? document.getElementById('jennyChatDigestsList') : null;
      const jennyChatQuietList = jennyChatDigestsList ? document.getElementById('jennyChatQuietList') : null;
      if (jennyChatDigestsList) renderJennyChatDigests(jennyChatDigestsList, state, jennyChatQuietList || jennyChatDigestsList);
      const jennyChatModelList = typeof document !== 'undefined' ? document.getElementById('jennyChatModelList') : null;
      if (jennyChatModelList) renderJennyChatModels(jennyChatModelList, state);
      const dictationSettingsSection = typeof document !== 'undefined' ? document.getElementById('dictationSettingsSection') : null;
      if (dictationSettingsSection) {
        globalThis.rendererSettingsDictationSection?.renderDictationSection?.({ container: dictationSettingsSection, state });
      }
      syncTeamSettingsSection({ state, activeSection });
      syncRemoteSettingsSection({ state, activeSection });
      if (toolsApprovalRulesList) {
        // Read over IPC, so only while Permissions is the section on screen.
        settingsCoreRenderers.renderApprovalRules({
          container: toolsApprovalRulesList,
          api: (typeof window !== 'undefined' && window.jennyShell?.tools) || null,
          projectsApi: (typeof window !== 'undefined' && window.jennyShell?.projects) || null,
          permissionReviewApi: (typeof window !== 'undefined' && window.jennyShell?.permissionReview) || null,
          escapeHtml,
          active: activeSection === 'permissions',
        });
      }
      // Permissions > File access (row 252) and Project hooks (row 244): groups in the card, read over IPC only while it shows.
      const shell = (typeof window !== 'undefined' && window.jennyShell) || {};
      const groupOptions = {
        card: permissionsSettingsSection, active: activeSection === 'permissions',
        projectsApi: shell.projects || null,
        activeProjectId: String(getActiveSession?.()?.project_id || ''),
        escapeHtml, showToast: deps.callbacks.showToastMessage,
      };
      globalThis.rendererSettingsFileAccess?.renderFileAccess?.({ ...groupOptions, api: shell.tools || null });
      globalThis.rendererSettingsProjectHooks?.renderProjectHooks?.({ ...groupOptions, api: shell.projectHooks || null });
      // Extensions > Specialists (row 257 Wave 5) and the notes they keep, on the Memory page.
      globalThis.rendererSettingsSpecialists?.renderSpecialists?.({ ...groupOptions, card: null, active: activeSection === 'extensions', api: shell.specialists || null });
      globalThis.rendererSpecialistNotes?.renderSpecialistNotes?.({ ...groupOptions, card: null, active: activeSection === 'memories', api: shell.specialists || null });
      renderSurfaceEffectCopy({
        descriptionEl: surfaceEffectMount?.querySelector('.settings-field-help') || null,
        metaEl: appearanceSurfaceEffectMeta,
        preset: surfaceEffectPreset,
      });
      renderSurfaceEffectPreview({
        host: appearanceSurfaceEffectPreview,
        effectId: appearancePreferences.surfaceEffectId,
        // Tear down the preview outside Settings > Appearance so its rAF and
        // listeners cannot continue behind a closed panel or another section.
        visible: activeSection === 'appearance',
        windowRef: typeof globalThis !== 'undefined' ? globalThis : undefined,
      });
      applyActivityAttributes(settingsModelCard, runtimeModelActivity);
      applyActivityAttributes(contextStatus, settingsContextActivity);
      renderLazyManagers({
        shouldRenderLazySection,
        renderOfflineManager,
        renderSkillsManager,
        renderPersonalityEditor,
      });
    }

    return {
      renderSettings,
      dispose: () => {
        disposeSurfaceEffectPreview();
        appearancePicker.disposePalettePicker(appearanceSettingsSection);
        clearAppearancePalettePreview?.();
        state.__defaultsAdoptionController?.dispose?.();
        state.__defaultsAdoptionController = null;
        globalThis.rendererSettingsTeamSection?.leaveTeamSection?.();
        globalThis.rendererSettingsRemoteSection?.leaveRemoteSection?.();
      },
    };
  }

  return { createSettingsRenderer, renderJennyChatDigests, syncTeamSettingsSection, syncRemoteSettingsSection, teamSettingsApply };
});
