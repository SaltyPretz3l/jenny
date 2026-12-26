/* renderer/shell/renderer-settings-editor-section.js
 *
 * The Settings "Editor" section: live, persisted Monaco editor preferences for
 * the Workspace IDE. Every row renders from its descriptor
 * (renderer-settings-field-descriptors.js) through the shared field binding,
 * and every write goes through one workspaceIde adapter on the settings
 * coordinator: a PARTIAL patch to the existing workspaceIde.updateSettings IPC
 * (the main process merges, so open tabs / rail layout are never clobbered),
 * projected into state.ui.ide only after the main process acknowledges it, so
 * failed writes cannot strand runtime/UI state. No new IPC. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsEditorSection = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = globalThis.stringUtils || require('../../shared/string-utils');

  // Section-specific UI option list (not a config concept; the config only
  // bounds fontSize via min/max, which clampFontSize() reuses).
  // 0 = "Match text size"; 13 is omitted because it reads as Match (the
  // pre-rebase default) - renderer-ide-state.normalizeEditorFontSize.
  const FONT_SIZES = [0, 10, 11, 12, 14, 16, 18, 20];
  // Column-ruler presets. The slice stores an int array; the select round-trips
  // it through a comma-joined string value so a stored [80,120] selects "80,120".
  const RULER_OPTIONS = [
    { value: '', label: jt('common.off', 'Off') },
    { value: '80', label: jt('settings.editor.rulers80', '80 columns') },
    { value: '100', label: jt('settings.editor.rulers100', '100 columns') },
    { value: '120', label: jt('settings.editor.rulers120', '120 columns') },
    { value: '80,120', label: jt('settings.editor.rulers80And120', '80 and 120') },
  ];

  // Terminal shell profiles (row 82 T2): main's workspacePty.listProfiles ids and
  // labels, fetched once per renderer; until they arrive (or without the bridge) the
  // select lists the platform default plus the stored id so it never drops a value.
  let terminalProfiles = null;
  let terminalProfilesRequested = false;
  function requestTerminalProfiles(onLoaded) {
    const api = globalThis.jennyShell && globalThis.jennyShell.workspacePty;
    if (terminalProfilesRequested || !api || typeof api.listProfiles !== 'function') return;
    terminalProfilesRequested = true;
    Promise.resolve().then(() => api.listProfiles()).then((result) => {
      const list = Array.isArray(result && result.profiles) ? result.profiles : [];
      terminalProfiles = list.filter((p) => p && typeof p.id === 'string' && p.id)
        .map((p) => ({ value: p.id, label: String(p.label || p.id) }));
      onLoaded();
    }).catch(function ignore() { terminalProfilesRequested = false; });
  }
  function terminalProfileOptions(current) {
    const options = [{ value: '', label: jt('settings.editor.terminalProfileDefault', 'Default') }].concat(terminalProfiles || []);
    if (current && !options.some((option) => option.value === current)) options.push({ value: current, label: current });
    return options;
  }

  function ideStateRef() {
    return (typeof globalThis !== 'undefined' && globalThis.rendererIdeState) || null;
  }

  function fieldModules() {
    const load = (path) => (typeof require === 'function' ? require(path) : null);
    return {
      descriptors: globalThis.rendererSettingsFieldDescriptors || load('./renderer-settings-field-descriptors'),
      binding: globalThis.rendererSettingsFieldBinding || load('./renderer-settings-field-binding'),
      surfaces: globalThis.rendererSettingsV2Surfaces || load('./renderer-settings-v2-surfaces'),
    };
  }

  // The tab-size enum, render-whitespace whitelist, and fontSize bounds are
  // owned by renderer-ide-state.js (the renderer-canonical source, mirrored from
  // shell-config-state.js). Reuse them so the section can never drift from the
  // persisted-slice validation; the literal fallbacks only matter if that module
  // somehow isn't loaded (never in the real app).
  function tabSizes() {
    const ref = ideStateRef();
    return Array.isArray(ref && ref.TAB_SIZES) ? ref.TAB_SIZES : [2, 4, 8];
  }
  function whitespaceValues() {
    const ref = ideStateRef();
    return Array.isArray(ref && ref.RENDER_WHITESPACE)
      ? ref.RENDER_WHITESPACE
      : ['none', 'boundary', 'selection', 'trailing', 'all'];
  }
  function clampFontSize(value) {
    const ref = ideStateRef();
    if (typeof ref?.normalizeEditorFontSize === 'function') return ref.normalizeEditorFontSize(value);
    const min = Number(ref && ref.FONT_SIZE_MIN) > 0 ? Number(ref.FONT_SIZE_MIN) : 8;
    const max = Number(ref && ref.FONT_SIZE_MAX) > 0 ? Number(ref.FONT_SIZE_MAX) : 40;
    const next = Math.trunc(Number(value));
    return Number.isFinite(next) && next > 0 && next !== 13 ? Math.min(max, Math.max(min, next)) : 0;
  }

  // Column rulers round-trip between the slice (int array) and the select value
  // (comma-joined string). stringToRulers reuses the canonical renderer-ide-state
  // normalizer so the bounds/sort/dedupe can never drift from the persisted slice.
  function rulersToString(value) {
    return Array.isArray(value) ? value.join(',') : '';
  }
  function stringToRulers(value) {
    const ref = ideStateRef();
    const nums = String(value || '')
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (typeof ref?.normalizeRulers === 'function') {
      return ref.normalizeRulers(nums);
    }
    // No state ref (isolated context): mirror normalizeRulers' bounds (column
    // <= 500, at most 8) so this last-resort path can't drift from the canonical
    // sanitizer the comment above promises.
    return [...new Set(nums.map((n) => Math.trunc(n)).filter((n) => n > 0 && n <= 500))]
      .sort((a, b) => a - b)
      .slice(0, 8);
  }

  // Row 82 E1 keys (plan 5.3). The canonical normalizer is renderer-ide-state's
  // normalizeEditorPrefs (total over a partial slice); these defaults are only the
  // isolated-context fallback; NORMALIZED_KEYS are the non-boolean ones it coerces.
  const E1_DEFAULTS = Object.freeze({
    fontFamily: '', cursorStyle: 'line', cursorBlinking: 'smooth', cursorSmoothCaretAnimation: true,
    fontLigatures: true, insertSpaces: true, detectIndentation: true, autoSaveMode: 'off', autoSaveDelayMs: 1000,
    bracketPairColorization: true, indentGuides: true, stickyScroll: true, folding: true,
    scrollBeyondLastLine: false, mouseWheelZoom: true, inlineBlame: true, terminalScrollback: 5000, terminalDefaultProfile: '',
    terminalStartFolder: '', lspProgramCpp: '', lspProgramPython: '', lspProgramTypescript: '', lspProgramRust: '',
    debugAdapterPython: '', debugAdapterLldb: '', debugAdapterGdb: '', devcontainerAgentCommands: false,
  });
  const NORMALIZED_KEYS = ['fontFamily', 'cursorStyle', 'cursorBlinking', 'autoSaveMode', 'autoSaveDelayMs', 'terminalScrollback', 'terminalDefaultProfile',
    'terminalStartFolder'];
  // Row 224 C2: the language-server rows, keys and program check live in the sibling module.
  function languageServers() {
    return globalThis.rendererSettingsEditorLanguageServers || require('./renderer-settings-editor-language-servers');
  }
  // Row 224 C6: the debugger rows (Debuggers group), their keys and the same program check.
  function debugAdapters() {
    return globalThis.rendererSettingsEditorDebugAdapters || require('./renderer-settings-editor-debug-adapters');
  }
  // Row 224 D4: the dev container switch (Dev containers group): its descriptor, words and row.
  function devcontainer() {
    return globalThis.rendererSettingsEditorDevcontainer || require('./renderer-settings-editor-devcontainer');
  }
  // The "Tools on this PC" group: what this PC has for the Workspace (rows() is null while the check is off or unavailable).
  function setupCheck() {
    return globalThis.rendererSettingsEditorSetup || require('./renderer-settings-editor-setup');
  }
  function e1Prefs(source) {
    const ref = ideStateRef();
    const normalized = typeof ref?.normalizeEditorPrefs === 'function' ? ref.normalizeEditorPrefs(source) : {};
    const out = {};
    Object.keys(E1_DEFAULTS).forEach((key) => {
      out[key] = Object.prototype.hasOwnProperty.call(normalized, key) ? normalized[key] : E1_DEFAULTS[key];
    });
    languageServers().LSP_KEYS.forEach((key) => { out[key] = languageServers().lspProgramValue(source && source[key]); });
    debugAdapters().DEBUG_KEYS.forEach((key) => { out[key] = debugAdapters().debugAdapterValue(source && source[key]); });
    return out;
  }

  // Render-whitespace option labels; a value without one shows as itself.
  const WHITESPACE_LABELS = {
    none: jt('common.none', 'None'),
    boundary: jt('settings.editor.whitespace.boundary', 'Boundary'),
    selection: jt('settings.editor.whitespace.selection', 'Selection'),
    trailing: jt('settings.editor.whitespace.trailing', 'Trailing'),
    all: jt('settings.editor.whitespace.all', 'All'),
  };

  // The slice <-> the form object the rows edit (descriptor keys, control
  // values). This pair is the one place the persisted shapes are mapped: the
  // slice may be null/partial before the IDE is ever opened.
  function readForm(ide) {
    const source = ide && typeof ide === 'object' ? ide : {};
    return {
      fontSize: clampFontSize(source.fontSize),
      tabSize: tabSizes().includes(Number(source.tabSize)) ? Number(source.tabSize) : 2,
      renderWhitespace: whitespaceValues().includes(source.renderWhitespace) ? source.renderWhitespace : 'selection',
      rulers: rulersToString(source.rulers),
      wordWrap: ['on', 'prose'].includes(source.wordWrap) ? source.wordWrap : 'off',
      minimap: source.minimap !== false,
      lineNumbers: source.lineNumbers !== 'off',
      // Save-time hygiene and auto-save (it writes files) are DEFAULT-OFF:
      // only a literal true enables.
      formatOnSave: source.formatOnSave === true,
      trimTrailingWhitespace: source.trimTrailingWhitespace === true,
      insertFinalNewline: source.insertFinalNewline === true,
      ...e1Prefs(source),
    };
  }
  function toSlice(key, value) {
    if (key === 'fontSize') return clampFontSize(value);
    if (key === 'tabSize') return Number(value);
    if (key === 'renderWhitespace' || key === 'wordWrap') return String(value);
    if (key === 'rulers') return stringToRulers(value);
    if (key === 'lineNumbers') return value ? 'on' : 'off';
    if (NORMALIZED_KEYS.includes(key)) return e1Prefs({ [key]: value })[key];
    if (languageServers().LSP_KEYS.includes(key)) return languageServers().lspProgramValue(value);
    if (debugAdapters().DEBUG_KEYS.includes(key)) return debugAdapters().debugAdapterValue(value);
    return value === true;
  }

  // The section's descriptors with each 'source:<name>' resolved into a live
  // options list, so the rendered control, edit validation (an Off value of ''
  // is a listed option), hydration and the "Default:" label read one list.
  // `form` returns the current form (the font list keeps an off-list size).
  function editorOptionSources(form) {
    return {
      editorFontSizes: () => {
        const current = form().fontSize;
        const sizes = FONT_SIZES.includes(current) ? FONT_SIZES : [...FONT_SIZES, current].sort((a, b) => a - b);
        return sizes.map((n) => ({
          value: n,
          label: n === 0
            ? jt('settings.editor.fontSizeMatchText', 'Match text size')
            : jt('settings.editor.fontSizeOption', '{size}px', { size: n }),
        }));
      },
      editorTabSizes: () => tabSizes().map((n) => ({ value: n, label: jt('settings.editor.tabSizeOption', '{count} spaces', { count: n }) })),
      editorWhitespace: () => whitespaceValues().map((v) => ({ value: v, label: WHITESPACE_LABELS[v] || String(v) })),
      editorWordWrap: () => [
        { value: 'off', label: jt('common.off', 'Off') },
        { value: 'prose', label: jt('settings.editor.wordWrap.prose', 'Text files only') },
        { value: 'on', label: jt('settings.editor.wordWrap.all', 'All files') },
      ],
      editorRulers: () => RULER_OPTIONS,
      terminalProfiles: () => terminalProfileOptions(form().terminalDefaultProfile),
    };
  }
  function editorDescriptors(form) {
    const sources = editorOptionSources(form);
    devcontainer().ensureDescriptor(fieldModules().descriptors);
    return fieldModules().descriptors.listSettingDescriptors({ adapterId: 'workspaceIde' }).map((d) => {
      const source = typeof d.options === 'string' ? sources[d.options.slice('source:'.length)] : null;
      return source ? Object.defineProperty(Object.assign({}, d), 'options', { get: source, enumerable: true }) : d;
    });
  }

  // Terminal start folder row: path or the Downloads default, Browse, Use Downloads; notes survive a repaint.
  const START_FOLDER_ID = 'editorTerminalStartFolderField';
  const START_FOLDER_BROWSE = 'terminal-start-folder-browse';
  const START_FOLDER_RESET = 'terminal-start-folder-default';
  const startFolderNotes = new WeakMap();

  function inventoryPrimitives() {
    const load = (path) => (typeof require === 'function' ? require(path) : null);
    const inv = globalThis.inventory || {};
    return {
      settingsField: inv.settingsField || globalThis.inventorySettingsField || load('../inventory/settings-field'),
      textField: inv.textField || globalThis.inventoryTextField || load('../inventory/text-field'),
      actionButton: inv.actionButton || globalThis.inventoryActionButton || load('../inventory/action-button'),
    };
  }

  function startFolderRow(descriptor, value, container) {
    const { binding } = fieldModules();
    const { settingsField, textField, actionButton } = inventoryPrimitives();
    if (!settingsField || !textField || !actionButton || !descriptor) return '';
    const copy = binding.resolveSettingCopy(descriptor);
    const buttons = [actionButton({ id: START_FOLDER_BROWSE, label: jt('settings.editor.terminalStartFolderBrowse', 'Browse…'), size: 'sm' })];
    if (value) buttons.push(actionButton({ id: START_FOLDER_RESET, label: jt('settings.editor.terminalStartFolderUseDownloads', 'Use Downloads'), variant: 'ghost', size: 'sm' }));
    return settingsField({
      id: descriptor.id, label: copy.label, help: copy.description, helpId: descriptor.controlId + 'Description', variant: 'row',
      labelFor: descriptor.controlId + 'Path', error: startFolderNotes.get(container) || '',
      controlHtml: textField({ id: descriptor.controlId + 'Path', ariaLabel: copy.label, describedBy: descriptor.controlId + 'Description', readonly: true, dataset: value ? { tooltip: value } : {}, // a cut path reads in full on hover
        value: value || jt('settings.editor.terminalStartFolderDefault', 'Downloads folder (default)') }) + buttons.join(''),
      dataset: { 'setting-id': descriptor.id },
    });
  }

  // A top-level labelled run of rows (the Settings group markup).
  function group(id, label, rows, headingId) {
    const hid = headingId || 'settingsEditorGroup-' + id; // a group the page focuses names its own heading
    return '<div class="settings-group" role="group" aria-labelledby="' + hid + '" data-editor-group="' + id + '">'
      + '<h4 class="settings-group-heading" id="' + hid + '"' + (headingId ? ' tabindex="-1"' : '') + '>' + escapeHtml(label) + '</h4>' + rows.join('') + '</div>';
  }

  // Builds the rows from their descriptors and injects them into the stable
  // container. Safe to call repeatedly (re-render on every change): unchanged
  // markup is not rewritten, and a rewrite keeps the Advanced disclosure as it was.
  function renderEditorSection({ container, status, ide } = {}) {
    const { binding, descriptors, surfaces } = fieldModules();
    if (!container || !binding || !descriptors) { return; }
    const form = readForm(ide);
    const byKey = {};
    editorDescriptors(() => form).forEach((d) => { byKey[d.key] = d; });
    const row = (key) => (key === 'terminalStartFolder'
      ? startFolderRow(byKey[key], form[key], container)
      : binding.renderSettingRow(byKey[key], descriptors.normalizeSettingValue(byKey[key], form[key])));
    const languageServerRows = languageServers().rows({ container, deps: { binding, primitives: inventoryPrimitives() }, byKey, form,
      onLoaded: () => renderEditorSection({ container, status, ide }) });
    const debugAdapterRows = debugAdapters().rows({ container, deps: { binding, primitives: inventoryPrimitives() }, byKey, form,
      onLoaded: () => renderEditorSection({ container, status, ide }) });
    const setupRows = setupCheck().rows({ container, onLoaded: () => renderEditorSection({ container, status, ide }) });
    const advanced = ['renderWhitespace', 'rulers', 'bracketPairColorization', 'indentGuides', 'stickyScroll', 'folding',
      'scrollBeyondLastLine', 'mouseWheelZoom', 'inlineBlame'].map(row);
    // The delay only applies to the after-delay mode: a dependent sub row, off otherwise.
    const delayRow = binding.renderSettingRow(byKey.autoSaveDelayMs, descriptors.normalizeSettingValue(byKey.autoSaveDelayMs, form.autoSaveDelayMs),
      { sub: true, parentOff: form.autoSaveMode !== 'afterDelay' });
    const parts = [
      setupRows ? group('setup', setupCheck().heading(), setupRows, setupCheck().HEADING_ID) : '',
      group('general', jt('settings.editor.general.heading', 'General'), ['fontSize', 'tabSize', 'wordWrap', 'minimap', 'lineNumbers'].map(row)),
      group('cursor', jt('settings.editor.group.cursorAndText', 'Cursor and text'),
        ['fontFamily', 'cursorStyle', 'cursorBlinking', 'cursorSmoothCaretAnimation', 'fontLigatures'].map(row)),
      group('indentation', jt('settings.editor.group.indentation', 'Indentation'), ['insertSpaces', 'detectIndentation'].map(row)),
      group('autosave', jt('settings.editor.group.saving', 'Saving'),
        [row('autoSaveMode'), delayRow].concat(['formatOnSave', 'trimTrailingWhitespace', 'insertFinalNewline'].map(row))),
      group('terminal', jt('settings.editor.group.terminal', 'Terminal'), ['terminalDefaultProfile', 'terminalStartFolder', 'terminalScrollback'].map(row)),
      group('language-servers', jt('settings.editor.languageServers.heading', 'Language servers'), languageServerRows),
      group('debug-adapters', jt('settings.editor.debugAdapters.group', 'Debuggers'), debugAdapterRows),
      group('dev-containers', devcontainer().heading(), devcontainer().rows({ binding, descriptors, byKey, form })),
      '<details class="settings-fold settings-editor-advanced inv-disclosure"><summary>'
        + escapeHtml(jt('settings.editor.group.advanced', 'Advanced')) + '</summary>' + advanced.join('') + '</details>',
    ];
    requestTerminalProfiles(() => renderEditorSection({ container, status, ide }));
    const advancedOpen = container.querySelector('details.settings-editor-advanced')?.open === true;
    if (surfaces.paintSlot(container, parts.join('')) && advancedOpen) {
      container.querySelector('details.settings-editor-advanced').open = true;
    }
    // The section status line only ever carried completion-model feedback;
    // with inline suggestions removed it stays empty and hidden.
    if (status) {
      status.textContent = '';
      status.hidden = true;
    }
  }

  // Ensures state.ui.ide exists without clobbering an IDE-populated slice.
  function ensureIdeSlice(state) {
    if (!state.ui || typeof state.ui !== 'object') { state.ui = {}; }
    if (!state.ui.ide || typeof state.ui.ide !== 'object') {
      const ideStateUtils = (typeof globalThis !== 'undefined' && globalThis.rendererIdeState) || null;
      state.ui.ide = ideStateUtils?.createIdeUiState?.() || {};
    }
    return state.ui.ide;
  }

  // Copies ONLY the editor-pref keys off a persisted slice (getState result is
  // already normalized by the main process) - never touches openTabs/rail.
  function seedEditorPrefs(ide, persisted, skip) {
    if (!persisted || typeof persisted !== 'object') { return; }
    const keys = fieldModules().descriptors.listSettingDescriptors({ adapterId: 'workspaceIde' }).map((d) => d.key);
    for (const key of [...keys, 'eol']) {
      if (key in persisted && !(skip && skip.has(key))) { ide[key] = persisted[key]; }
    }
  }

  // Row 88 D6: folds a preferences object committed in main by another writer into the ide
  // slice; returns the keys that actually differed (empty on an echo). Never writes back.
  function adoptExternalPreferences(state, persisted) {
    if (!state || !persisted || typeof persisted !== 'object') { return []; }
    const ide = ensureIdeSlice(state);
    const keys = fieldModules().descriptors.listSettingDescriptors({ adapterId: 'workspaceIde' }).map((d) => d.key);
    const changed = [];
    for (const key of [...keys, 'eol']) {
      if (!(key in persisted) || JSON.stringify(ide[key]) === JSON.stringify(persisted[key])) { continue; }
      ide[key] = persisted[key];
      changed.push(key);
    }
    return changed;
  }

  function notSavedText() {
    return jt('settings.editor.settingNotSaved', 'That editor preference could not be saved. Your previous setting is still active.');
  }

  // Wires the descriptor rows to the workspaceIde adapter exactly once.
  // Preference projection happens only after the main process acknowledges
  // the narrow patch.
  function bindEditorSection({ container, state, renderSettings, registerListener, listenerOptions, showShellErrorToast, appendClientLog } = {}) {
    const { binding } = fieldModules();
    if (!container || !state || typeof registerListener !== 'function' || !binding) { return; }
    const rerender = typeof renderSettings === 'function' ? renderSettings : function noop() {};
    // Guards the lazy hydration below from clobbering a change the user makes
    // while the async getState() is still in flight (lost-update race).
    const touched = new Set(); // keys edited before hydration returned: theirs wins

    const showError = typeof showShellErrorToast === 'function' ? showShellErrorToast : function noop() {};
    const log = typeof appendClientLog === 'function' ? appendClientLog : function noop() {};
    const signal = listenerOptions?.signal;

    function refusal(code) {
      const error = new Error(notSavedText());
      error.code = String(code);
      return error;
    }

    // One adapter for the workspaceIde slice: after-ack partial patches. `ack`
    // keeps the confirmed values (the echoed slice value, else the requested
    // one) for `apply` to project; a refused batch projects nothing and the
    // re-render restores the controls.
    let acknowledged = null;
    // One coordinator per app state across bind generations (Settings closed and
    // reopened while a write is in flight); the adapter reaches the current
    // binding's abort signal, re-render, toast, log and hydration guard through `live`.
    // Registered by name too, so a value on another page (Changed settings) reads as its option's label.
    const sources = editorOptionSources(() => readForm(state.ui && state.ui.ide));
    Object.keys(sources).forEach((name) => fieldModules().descriptors?.registerOptionSource?.(name, sources[name]));
    const shared = binding.sharedRegistryFor(state, 'workspaceIde');
    const live = Object.assign(shared.live, { signal, rerender, showError, log, touched });
    const registry = shared.registry;
    if (!registry.has('workspaceIde')) registry.register({
      id: 'workspaceIde',
      mode: 'patch',
      optimistic: false,
      read: () => readForm(ensureIdeSlice(state)),
      normalize: (form) => form, // readForm is total; composed values are descriptor-validated
      write: (payload) => {
        Object.keys(payload).forEach((key) => live.touched.add(key));
        const api = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.workspaceIde) || null;
        if (!api || typeof api.updateSettings !== 'function') throw refusal('workspace_ide_settings_unavailable');
        const patch = {};
        Object.keys(payload).forEach((key) => { patch[key] = toSlice(key, payload[key]); });
        return api.updateSettings(patch);
      },
      ack: (result, payload, composed) => {
        if (!result || result.updated !== true) throw refusal(result?.code || 'workspace_ide_settings_refused');
        // Acknowledged from the echo only: every written key must come back
        // (workspaceIde.updateSettings spreads the persisted preferences) with
        // the value that was written; a missing or different key is a refusal.
        const echoed = {};
        const requested = {};
        Object.keys(payload).forEach((key) => {
          if (!Object.prototype.hasOwnProperty.call(result, key)) throw refusal('workspace_ide_settings_unconfirmed');
          echoed[key] = result[key];
          requested[key] = toSlice(key, payload[key]);
        });
        const confirmed = readForm(echoed);
        const wanted = readForm(requested);
        acknowledged = {};
        Object.keys(payload).forEach((key) => {
          if (JSON.stringify(confirmed[key]) !== JSON.stringify(wanted[key])) throw refusal('workspace_ide_settings_mismatch');
          acknowledged[key] = confirmed[key];
        });
        return Object.assign({}, composed, acknowledged);
      },
      apply: () => {
        if (live.signal?.aborted) return;
        const ide = ensureIdeSlice(state);
        Object.keys(acknowledged || {}).forEach((key) => { ide[key] = toSlice(key, acknowledged[key]); });
        acknowledged = null;
        live.rerender();
      },
      onError: (error, keys) => {
        if (live.signal?.aborted) return;
        live.log('WARN', 'settings.editor_preference_failed', {
          preference: keys.join(','),
          code: String(error?.code || 'workspace_ide_settings_failed').slice(0, 80),
        });
      },
    });
    const bound = binding.bindSettingFields({
      container,
      descriptors: editorDescriptors(() => readForm(state.ui && state.ui.ide)),
      registry,
      registerListener,
      listenerOptions,
      // The reason shows on the row or under the switch; a toast only when it has no place on the page.
      onError: (descriptor, _error, shown) => {
        if (shown?.inline || live.signal?.aborted) return;
        live.showError(notSavedText(), {
          title: jt('settings.editor.settingNotSavedTitle', 'Editor Setting Not Saved'),
          dedupeKey: `settings:editor:${descriptor.key}`,
        });
      },
    });

    // Browse asks main for a folder and saves it through the same coordinator as every row.
    let picking = false;
    const startFolder = fieldModules().descriptors.getSettingDescriptor(START_FOLDER_ID);
    function startFolderNote(text) {
      if (text) startFolderNotes.set(container, text); else startFolderNotes.delete(container);
      const row = container.querySelector('[data-settings-field="' + START_FOLDER_ID + '"]');
      const setFieldError = inventoryPrimitives().settingsField?.setFieldError;
      if (row && typeof setFieldError === 'function') setFieldError(row, text);
    }
    function pickStartFolder() {
      const api = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.workspaceIde) || null;
      const unavailable = jt('settings.editor.terminalStartFolderUnavailable', 'The folder picker is not available.');
      startFolderNote('');
      if (!api || typeof api.chooseTerminalStartFolder !== 'function') { startFolderNote(unavailable); return Promise.resolve(); }
      picking = true;
      return Promise.resolve().then(() => api.chooseTerminalStartFolder()).then((result) => {
        if (result && result.ok === true && result.picked !== true) return null; // cancelled
        if (result && result.ok === true && typeof result.path === 'string' && e1Prefs({ terminalStartFolder: result.path }).terminalStartFolder) {
          return bound.commit(startFolder, result.path);
        }
        const network = result && result.reason === 'network_path';
        startFolderNote(network ? jt('settings.editor.terminalStartFolderNetwork', 'Choose a folder on this PC; network folders are not supported.') : unavailable);
        return null;
      }).catch(() => { startFolderNote(unavailable); }).finally(() => { picking = false; });
    }
    if (bound && startFolder) {
      registerListener(container, 'click', (event) => {
        const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-settings-field="' + START_FOLDER_ID + '"] [data-action]') : null;
        const action = button && button.getAttribute('data-action');
        if (action === START_FOLDER_BROWSE && !picking) void pickStartFolder();
        else if (action === START_FOLDER_RESET && !picking) { startFolderNote(''); void bound.commit(startFolder, ''); }
      }, listenerOptions);
    }

    if (bound) {
      const pickerBinding = { container, registerListener, listenerOptions, commit: bound.commit, inventoryPrimitives,
        getDescriptor: (id) => fieldModules().descriptors.getSettingDescriptor(id), ide: () => ensureIdeSlice(state),
        repaint: () => renderEditorSection({ container, ide: ensureIdeSlice(state) }),
        picking: { get: () => picking, set: (value) => { picking = value; } } };
      languageServers().bind(pickerBinding);
      debugAdapters().bind(pickerBinding);
      setupCheck().bind(pickerBinding);
    }

    // Lazy hydration: if the IDE has never run (no editor prefs on the slice),
    // pull the persisted values once so the controls show the real state.
    const existing = state.ui && state.ui.ide;
    const needsHydration = !existing || existing.fontSize === undefined;
    const ide = ensureIdeSlice(state);
    const ideApi = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.workspaceIde) || null;
    if (needsHydration && ideApi && typeof ideApi.getState === 'function') {
      Promise.resolve(ideApi.getState()).then((persisted) => {
        // A change made during the fetch wins for its key; the siblings still hydrate.
        seedEditorPrefs(ide, persisted, touched);
        rerender();
      }).catch(function ignore() {});
    }
  }

  // Public surface: the two wired entry points + the helper covered by unit
  // tests. The rest stay module-private (no consumer binds to them).
  return {
    adoptExternalPreferences,
    bindEditorSection,
    clampFontSize,
    renderEditorSection,
  };
});
