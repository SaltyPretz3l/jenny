/* renderer/shell/renderer-settings-editor-language-servers.js
 *
 * The "Language servers" group of the Settings Editor section (row 224 C2): one row per
 * language, the help line from workspaceLsp.describe() for the open project, and the Browse /
 * Clear handlers. The section calls rows() while it renders and bind() once from bindEditorSection;
 * saving goes through the section's own coordinator commit, never a second write path. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsEditorLanguageServers = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = globalThis.stringUtils || require('../../shared/string-utils');

  // The language-server program keys. The renderer normalizer does not know them yet, so the
  // section keeps its own check: an absolute local path that is not a .cmd or .bat launcher, else '' (automatic).
  const LSP_ROWS = Object.freeze([
    { language: 'cpp', key: 'lspProgramCpp', id: 'editorLspProgramCppField' },
    { language: 'python', key: 'lspProgramPython', id: 'editorLspProgramPythonField' },
    { language: 'typescript', key: 'lspProgramTypescript', id: 'editorLspProgramTypescriptField' },
    { language: 'rust', key: 'lspProgramRust', id: 'editorLspProgramRustField' },
  ]);
  const LSP_KEYS = LSP_ROWS.map((row) => row.key);
  function lspProgramValue(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    // eslint-disable-next-line no-control-regex -- a control character in a path means no path.
    if (!text || text.length > 1024 ||/[\u0000-\u001f]/.test(text) || /\.(cmd|bat)$/i.test(text)) return ''; // mirrors main's cleanLanguageServerProgram
    return /^[A-Za-z]:[\\/]/.test(text) || /^\/(?![\\/])/.test(text) ? text : '';
  }

  // The help line comes from workspaceLsp.describe() for the open project, fetched when the section
  // renders and kept for a few seconds, so a repaint never asks again; a saved path drops it. Notes
  // (picker refusals) survive a repaint like the start folder's.
  const LSP_BROWSE = 'lsp-program-browse';
  const LSP_CLEAR = 'lsp-program-clear';
  const LSP_INFO_TTL_MS = 5000;
  const lspInfoStore = new WeakMap();
  const lspNotes = new WeakMap();

  function lspApi() {
    const shell = typeof window !== 'undefined' && window.jennyShell;
    const api = shell && shell.workspaceLsp;
    return api && typeof api.describe === 'function' ? api : null;
  }
  function lspEntry(container) {
    if (!lspInfoStore.has(container)) lspInfoStore.set(container, { info: null, settled: false, pending: false, at: 0, gen: 0 });
    return lspInfoStore.get(container);
  }
  function requestLspInfo(container, onLoaded) {
    const entry = lspEntry(container);
    if (entry.pending || (entry.settled && Date.now() - entry.at < LSP_INFO_TTL_MS)) return;
    const api = lspApi();
    if (!api) { entry.info = null; entry.settled = true; entry.at = Date.now(); return; }
    const gen = entry.gen;
    entry.pending = true;
    Promise.resolve().then(() => api.describe()).then((result) => result, () => null).then((result) => {
      if (gen !== entry.gen) return;
      entry.info = result && result.ok === true && Array.isArray(result.languages) ? result : null;
      entry.settled = true;
      entry.pending = false;
      entry.at = Date.now();
      onLoaded();
    });
  }
  function forgetLspInfo(container) {
    const entry = lspEntry(container);
    entry.gen += 1;
    entry.pending = false;
    entry.settled = false;
    entry.at = 0;
  }
  function lspNotesFor(container) {
    if (!lspNotes.has(container)) lspNotes.set(container, new Map());
    return lspNotes.get(container);
  }

  function lspToolsOff(entry) {
    return Boolean(entry.settled && entry.info && entry.info.enabled === false);
  }
  // The help line under a row: what the open project finds for that language.
  function lspHelp(language, value, entry) {
    if (lspToolsOff(entry)) return jt('settings.editor.languageServers.help.off', 'Language tools are turned off.');
    if (value) return jt('settings.editor.languageServers.help.picked', 'You picked this program.');
    if (!entry.settled) return '';
    if (!entry.info) return jt('settings.editor.languageServers.help.noProject', 'Open a project to see what is found.');
    const found = entry.info.languages.find((item) => item && item.language === language);
    if (!found) return '';
    const label = String(found.label || '');
    const version = String(found.version || '');
    if (found.found === true) {
      if (found.source === 'custom') return jt('settings.editor.languageServers.help.picked', 'You picked this program.');
      if (found.source === 'path') return jt('settings.editor.languageServers.help.path', 'Found on PATH: {name}.', { name: version ? label + ' ' + version : label });
      if (found.source !== 'project') return '';
      if (label.startsWith('TypeScript ')) return jt('settings.editor.languageServers.help.ownServer', 'In this project: {name}, which has its own server.', { name: label });
      return version
        ? jt('settings.editor.languageServers.help.project', 'In this project: {name}, version {version}.', { name: label, version })
        : jt('settings.editor.languageServers.help.projectNoVersion', 'In this project: {name}.', { name: label });
    }
    if (found.code === 'disabled') return jt('settings.editor.languageServers.help.off', 'Language tools are turned off.');
    if (found.code === 'node_not_found') {
      const name = label || (language === 'python' ? 'pyright' : language === 'typescript' ? 'typescript-language-server' : '');
      if (name) return jt('settings.editor.languageServers.help.nodeMissing', '{name} was found but Node.js was not. Install Node.js or pick a program.', { name });
    }
    if (language === 'cpp') return jt('settings.editor.languageServers.help.notFound.cpp', 'Not found. Install LLVM (it includes clangd), or pick clangd.exe.');
    if (language === 'python') return jt('settings.editor.languageServers.help.notFound.python', 'Not found. Install pyright (npm install -g pyright, or pip install pyright), or pick it.');
    if (language === 'typescript') return jt('settings.editor.languageServers.help.notFound.typescript', 'Not found. Add typescript to the project (npm install -D typescript), or pick a server.');
    return jt('settings.editor.languageServers.help.notFound.rust', 'Not found. Run rustup component add rust-analyzer, or pick it.');
  }

  function languageServerRow(deps, descriptor, item, value, container) {
    const { binding } = deps;
    const { settingsField, textField, actionButton } = deps.primitives;
    if (!settingsField || !textField || !actionButton || !descriptor) return '';
    const copy = binding.resolveSettingCopy(descriptor);
    const entry = lspEntry(container);
    const off = lspToolsOff(entry);
    const buttons = [actionButton({ id: LSP_BROWSE, label: jt('settings.editor.languageServers.browse', 'Browse…'), size: 'sm', disabled: off, dataset: { language: item.language } })];
    if (value) buttons.push(actionButton({ id: LSP_CLEAR, label: jt('settings.editor.languageServers.clear', 'Clear'), variant: 'ghost', size: 'sm', disabled: off, dataset: { language: item.language } }));
    return settingsField({
      id: descriptor.id, label: copy.label, help: lspHelp(item.language, value, entry), helpId: descriptor.controlId + 'Description', variant: 'row',
      labelFor: descriptor.controlId + 'Path', error: lspNotesFor(container).get(item.language) || '',
      controlHtml: textField({ id: descriptor.controlId + 'Path', ariaLabel: copy.label, describedBy: descriptor.controlId + 'Description', readonly: true,
        value: value || jt('settings.editor.languageServers.automatic', 'Find automatically') }) + buttons.join(''),
      dataset: { 'setting-id': descriptor.id },
    });
  }

  // The group's inner HTML parts: the note, then one row per language. deps = { binding, primitives }.
  // It asks for the project's info first (it settles at once without a bridge), so the rows below
  // already show it; onLoaded repaints the section when the answer arrives.
  function rows({ container, deps, byKey, form, onLoaded }) {
    requestLspInfo(container, onLoaded);
    return ['<p class="settings-group-copy">' + escapeHtml(jt('settings.editor.languageServers.note', 'Jenny finds these on your PC and never downloads one. A path you pick here is used in every project.')) + '</p>']
      .concat(LSP_ROWS.map((item) => languageServerRow(deps, byKey[item.key], item, form[item.key], container)));
  }

  // Browse and Clear save the path through the section's coordinator (commit), then tell the servers.
  // `picking` = { get, set } is the section's shared "a picker is open" guard; getDescriptor(id) finds a
  // descriptor; ide() is the section's ide slice; repaint() redraws the section.
  function bind({ container, registerListener, listenerOptions, commit, getDescriptor, ide, repaint, picking, inventoryPrimitives }) {
    function lspNote(item, text) {
      const notes = lspNotesFor(container);
      if (text) notes.set(item.language, text); else notes.delete(item.language);
      const row = container.querySelector('[data-settings-field="' + item.id + '"]');
      const setFieldError = inventoryPrimitives().settingsField?.setFieldError;
      if (row && typeof setFieldError === 'function') setFieldError(row, text);
    }
    function saveLspProgram(item, path) {
      return commit(getDescriptor(item.id), path).then(() => {
        if ((ide()[item.key] || '') !== path) return null; // refused: nothing changed, nothing to tell
        const lsp = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.workspaceLsp) || null;
        return Promise.resolve().then(() => (lsp && typeof lsp.programChanged === 'function' ? lsp.programChanged({ language: item.language }) : null))
          .catch(function ignore() {})
          .then(() => {
            forgetLspInfo(container);
            repaint();
          });
      });
    }
    function pickLspProgram(item) {
      const api = (typeof window !== 'undefined' && window.jennyShell && window.jennyShell.workspaceIde) || null;
      const unavailable = jt('settings.editor.languageServers.error.unavailable', 'The file picker is not available.');
      const launcher = jt('settings.editor.languageServers.error.launcher', 'Pick the program itself, not a .cmd or .bat launcher.');
      const network = jt('settings.editor.languageServers.error.network', 'Pick a program on this PC, not a network share.');
      lspNote(item, '');
      if (!api || typeof api.chooseLanguageServerProgram !== 'function') { lspNote(item, unavailable); return Promise.resolve(); }
      picking.set(true);
      return Promise.resolve().then(() => api.chooseLanguageServerProgram()).then((result) => {
        if (result && result.ok === true && result.picked !== true) return null; // cancelled
        if (result && result.ok === true && typeof result.path === 'string') {
          const path = lspProgramValue(result.path);
          if (path) return saveLspProgram(item, path);
          lspNote(item, /\.(cmd|bat)\s*$/i.test(result.path) ? launcher : /^[\\/]{2}/.test(result.path) ? network : unavailable);
          return null;
        }
        const reason = result && result.reason;
        lspNote(item, reason === 'launcher' ? launcher : reason === 'network_path' ? network : unavailable);
        return null;
      }).catch(() => { lspNote(item, unavailable); }).finally(() => { picking.set(false); });
    }
    function clearLspProgram(item) {
      lspNote(item, '');
      picking.set(true);
      return saveLspProgram(item, '').finally(() => { picking.set(false); });
    }
    registerListener(container, 'click', (event) => {
      const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-editor-group="language-servers"] [data-action]') : null;
      const item = button && !button.disabled ? LSP_ROWS.find((row) => row.language === button.getAttribute('data-language')) : null;
      const action = item && button.getAttribute('data-action');
      if (action === LSP_BROWSE && !picking.get()) void pickLspProgram(item);
      else if (action === LSP_CLEAR && !picking.get()) void clearLspProgram(item);
    }, listenerOptions);
  }

  return { LSP_ROWS, LSP_KEYS, lspProgramValue, rows, bind };
});
