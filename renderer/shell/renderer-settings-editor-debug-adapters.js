/* renderer/shell/renderer-settings-editor-debug-adapters.js
 *
 * The "Debuggers" group of the Settings Editor section (row 224 C6): one row per debug adapter
 * program (debugpy's Python, lldb-dap, gdb), the help line from workspaceDebug.describe({ kind })
 * for the open project, and the Browse / Clear handlers. The section calls rows() while it renders
 * and bind() once from bindEditorSection; saving goes through the section's own coordinator commit,
 * never a second write path. The file picker is the language-server one (the same program check). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsEditorDebugAdapters = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const DEBUG_ROWS = Object.freeze([
    { kind: 'python', key: 'debugAdapterPython', id: 'editorDebugAdapterPythonField' },
    { kind: 'lldb', key: 'debugAdapterLldb', id: 'editorDebugAdapterLldbField' },
    { kind: 'gdb', key: 'debugAdapterGdb', id: 'editorDebugAdapterGdbField' },
  ]);
  const DEBUG_KEYS = DEBUG_ROWS.map((row) => row.key);
  // The same check as a language server program: an absolute local path that is not a .cmd or .bat
  // launcher, else '' (find it automatically).
  function debugAdapterValue(value) {
    const servers = globalThis.rendererSettingsEditorLanguageServers || require('./renderer-settings-editor-language-servers');
    return servers.lspProgramValue(value);
  }

  // The static help under each row, shown until (or unless) the project answers.
  function staticHelp(kind) {
    if (kind === 'python') return jt('settings.editor.debugAdapters.pythonHelp', 'The Python that runs debugpy (python -m debugpy.adapter).');
    if (kind === 'lldb') return jt('settings.editor.debugAdapters.lldbHelp', 'Debugs C, C++ and Rust (LLVM).');
    return jt('settings.editor.debugAdapters.gdbHelp', 'Debugs C, C++ and Rust (gdb 14 or later).');
  }

  // The help line comes from workspaceDebug.describe({ kind }), fetched when the section renders and
  // kept for a few seconds per kind (one request in flight per kind), so a repaint never asks again; a
  // saved path drops that kind's answer. Notes (picker refusals) survive a repaint.
  const DEBUG_BROWSE = 'debug-adapter-browse';
  const DEBUG_CLEAR = 'debug-adapter-clear';
  const INFO_TTL_MS = 5000;
  const infoStore = new WeakMap();
  const notes = new WeakMap();

  function debugApi() {
    const shell = typeof window !== 'undefined' && window.jennyShell;
    const api = shell && shell.workspaceDebug;
    return api && typeof api.describe === 'function' ? api : null;
  }
  function entryFor(container, kind) {
    if (!infoStore.has(container)) infoStore.set(container, new Map());
    const byKind = infoStore.get(container);
    if (!byKind.has(kind)) byKind.set(kind, { info: null, settled: false, pending: false, at: 0, gen: 0 });
    return byKind.get(kind);
  }
  function requestInfo(container, kind, onLoaded) {
    const entry = entryFor(container, kind);
    if (entry.pending || (entry.settled && Date.now() - entry.at < INFO_TTL_MS)) return;
    const api = debugApi();
    if (!api) { entry.info = null; entry.settled = true; entry.at = Date.now(); return; }
    const gen = entry.gen;
    entry.pending = true;
    Promise.resolve().then(() => api.describe({ kind })).then((result) => result, () => null).then((result) => {
      if (gen !== entry.gen) return;
      entry.info = result && typeof result === 'object' && typeof result.ok === 'boolean' ? result : null;
      entry.settled = true;
      entry.pending = false;
      entry.at = Date.now();
      onLoaded();
    });
  }
  function forgetInfo(container, kind) {
    const entry = entryFor(container, kind);
    entry.gen += 1;
    entry.pending = false;
    entry.settled = false;
    entry.at = 0;
  }
  function notesFor(container) {
    if (!notes.has(container)) notes.set(container, new Map());
    return notes.get(container);
  }

  function debugOff(entry) {
    return Boolean(entry.settled && entry.info && entry.info.ok === true && entry.info.enabled === false);
  }
  // Why the adapter was not found: the install hint first, then a program that cannot be used.
  function notFoundHelp(adapter) {
    if (adapter.hint === 'install_debugpy') return jt('settings.editor.debugAdapters.help.notFound.python', 'Not found. Install debugpy: python -m pip install debugpy');
    if (adapter.hint === 'install_lldb_dap') return jt('settings.editor.debugAdapters.help.notFound.lldb', 'Not found. Install LLVM (it includes lldb-dap).');
    if (adapter.hint === 'install_gdb') return jt('settings.editor.debugAdapters.help.notFound.gdb', 'Not found. Install gdb 14 or later.');
    if (adapter.code === 'unsupported_program') return jt('settings.editor.debugAdapters.help.unsupported', 'That program cannot be used (.cmd and .bat files are not supported).');
    return jt('settings.editor.debugAdapters.help.notFoundPlain', 'Not found.');
  }
  // The help line under a row: what the open project would use for that adapter.
  function debugHelp(kind, entry) {
    const info = entry.settled ? entry.info : null;
    if (!info) return staticHelp(kind);
    if (info.ok !== true) {
      return info.code === 'no_root' ? jt('settings.editor.debugAdapters.help.noProject', 'Open a project to see which program is found.') : staticHelp(kind);
    }
    if (info.enabled === false) return jt('settings.editor.debugAdapters.help.off', 'Debugging is turned off.');
    const adapter = info.adapter;
    if (!adapter || typeof adapter !== 'object') return staticHelp(kind);
    if (adapter.found !== true) return notFoundHelp(adapter);
    if (adapter.source === 'custom') return jt('settings.editor.debugAdapters.help.custom', 'Using the program you picked.');
    if (adapter.source === 'path') return jt('settings.editor.debugAdapters.help.path', 'Found on PATH: {label}.', { label: String(adapter.label || '') });
    return staticHelp(kind);
  }

  function adapterRow(deps, descriptor, item, value, container) {
    const { binding } = deps;
    const { settingsField, textField, actionButton } = deps.primitives;
    if (!settingsField || !textField || !actionButton || !descriptor) return '';
    const copy = binding.resolveSettingCopy(descriptor);
    const entry = entryFor(container, item.kind);
    const off = debugOff(entry);
    const buttons = [actionButton({ id: DEBUG_BROWSE, label: jt('settings.editor.languageServers.browse', 'Browse…'), size: 'sm', disabled: off, dataset: { kind: item.kind } })];
    if (value) buttons.push(actionButton({ id: DEBUG_CLEAR, label: jt('settings.editor.languageServers.clear', 'Clear'), variant: 'ghost', size: 'sm', disabled: off, dataset: { kind: item.kind } }));
    return settingsField({
      id: descriptor.id, label: copy.label, help: debugHelp(item.kind, entry), helpId: descriptor.controlId + 'Description', variant: 'row',
      labelFor: descriptor.controlId + 'Path', error: notesFor(container).get(item.kind) || '',
      controlHtml: textField({ id: descriptor.controlId + 'Path', ariaLabel: copy.label, describedBy: descriptor.controlId + 'Description', readonly: true,
        value: value || jt('settings.editor.languageServers.automatic', 'Find automatically') }) + buttons.join(''),
      dataset: { 'setting-id': descriptor.id },
    });
  }

  // The group's inner HTML parts, one row per adapter. deps = { binding, primitives }. It asks for each
  // kind's info first (it settles at once without a bridge); onLoaded repaints the section on an answer.
  function rows({ container, deps, byKey, form, onLoaded }) {
    DEBUG_ROWS.forEach((item) => requestInfo(container, item.kind, onLoaded));
    return DEBUG_ROWS.map((item) => adapterRow(deps, byKey[item.key], item, form[item.key], container));
  }

  // Browse and Clear save the path through the section's coordinator (commit). `picking` = { get, set } is
  // the section's shared "a picker is open" guard; getDescriptor(id) finds a descriptor; ide() is the
  // section's ide slice; repaint() redraws the section; inventoryPrimitives() gives the field primitives.
  function bind({ container, registerListener, listenerOptions, commit, getDescriptor, ide, repaint, picking, inventoryPrimitives }) {
    function note(item, text) {
      const map = notesFor(container);
      if (text) map.set(item.kind, text); else map.delete(item.kind);
      const row = container.querySelector('[data-settings-field="' + item.id + '"]');
      const setFieldError = inventoryPrimitives().settingsField?.setFieldError;
      if (row && typeof setFieldError === 'function') setFieldError(row, text);
    }
    function saveProgram(item, path) {
      return commit(getDescriptor(item.id), path).then(() => {
        if ((ide()[item.key] || '') !== path) return null; // refused: nothing changed
        forgetInfo(container, item.kind); // main resolves the adapter at every start: just read it again
        repaint();
        return null;
      });
    }
    function pickProgram(item) {
      const api = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.workspaceIde) || null;
      const unavailable = jt('settings.editor.languageServers.error.unavailable', 'The file picker is not available.');
      const launcher = jt('settings.editor.languageServers.error.launcher', 'Pick the program itself, not a .cmd or .bat launcher.');
      const network = jt('settings.editor.languageServers.error.network', 'Pick a program on this PC, not a network share.');
      note(item, '');
      if (!api || typeof api.chooseLanguageServerProgram !== 'function') { note(item, unavailable); return Promise.resolve(); }
      picking.set(true);
      return Promise.resolve().then(() => api.chooseLanguageServerProgram()).then((result) => {
        if (result && result.ok === true && result.picked !== true) return null; // cancelled
        if (result && result.ok === true && typeof result.path === 'string') {
          const path = debugAdapterValue(result.path);
          if (path) return saveProgram(item, path);
          note(item, /\.(cmd|bat)\s*$/i.test(result.path) ? launcher : /^[\\/]{2}/.test(result.path) ? network : unavailable);
          return null;
        }
        const reason = result && result.reason;
        note(item, reason === 'launcher' ? launcher : reason === 'network_path' ? network : unavailable);
        return null;
      }).catch(() => { note(item, unavailable); }).finally(() => { picking.set(false); });
    }
    function clearProgram(item) {
      note(item, '');
      picking.set(true);
      return saveProgram(item, '').finally(() => { picking.set(false); });
    }
    registerListener(container, 'click', (event) => {
      const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-editor-group="debug-adapters"] [data-action]') : null;
      const item = button && !button.disabled ? DEBUG_ROWS.find((row) => row.kind === button.getAttribute('data-kind')) : null;
      const action = item && button.getAttribute('data-action');
      if (action === DEBUG_BROWSE && !picking.get()) void pickProgram(item);
      else if (action === DEBUG_CLEAR && !picking.get()) void clearProgram(item);
    }, listenerOptions);
  }

  return { DEBUG_ROWS, DEBUG_KEYS, debugAdapterValue, rows, bind };
});
