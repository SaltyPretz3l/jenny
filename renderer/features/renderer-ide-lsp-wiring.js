/* renderer/features/renderer-ide-lsp-wiring.js - row 224 C2/C3: puts the editor's language-server
 * pieces together for the Workspace controller, so the controller only builds this and forwards
 * Monaco's arrival.
 *
 *   bridge     renderer-ide-lsp-bridge.js     the document sync and statuses; set as globalThis.rendererIdeLsp
 *   providers  renderer-ide-lsp-providers.js  Monaco's providers, built once Monaco has loaded
 *   edits      renderer-ide-lsp-edits.js      a rename or fix across files, and a server's applyEdit
 *   status     renderer-ide-lsp-status.js     the status-bar item, its menu and the question
 *
 * Files that are not open are read and written through the IDE's versioned file operations
 * (readForMutation / writeMutation), so a file changed on disk since it was read is refused, not
 * overwritten. A project switch drops what belonged to the old project and asks main again. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspWiring = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const MAX_SNAPSHOTS = 256;
  const UNDO_ACTION_ID = 'ide-lsp-undo';

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    try {
      return typeof require === 'function' ? require(requirePath) : null;
    } catch (_error) {
      return null;
    }
  }

  /**
   * @param {object} deps
   * @param {object} deps.editorHost       getModel(path), getFocusedLanguageId(), getActiveLanguageId()
   * @param {() => object} deps.getFileOperations  the IDE file operations (readForMutation, writeMutation)
   * @param {() => object} deps.getConfirmDialog
   * @param {object} [deps.statusBar]      attachLsp({ getStatus, onOpen })
   * @param {Function} [deps.showToastMessage] the shell toast (message, { tone, durationMs, actions })
   * @param {Function} [deps.dismissToast]     takes such a toast away by the id it was given
   */
  function createIdeLspWiring(deps) {
    const d = deps || {};
    const windowRef = d.windowRef || (typeof window !== 'undefined' ? window : globalRef);
    const getApi = () => windowRef?.jennyShell?.workspaceLsp || null;
    const bridgeLib = d.bridgeLib || resolveModule('rendererIdeLspBridge', './renderer-ide-lsp-bridge');
    const providersLib = d.providersLib || resolveModule('rendererIdeLspProviders', './renderer-ide-lsp-providers');
    const editsLib = d.editsLib || resolveModule('rendererIdeLspEdits', './renderer-ide-lsp-edits');
    const statusLib = d.statusLib || resolveModule('rendererIdeLspStatus', './renderer-ide-lsp-status');

    let monaco = null;
    let providers = null;
    let disposed = false;
    // path -> the versioned read a closed file's write must match (the Undo write reads again first).
    const snapshots = new Map();

    const bridge = bridgeLib?.createIdeLspBridge?.({
      getApi, getMonaco: () => monaco, isUnsaved: (path) => d.editorHost?.isDirty?.(path) === true, // row 224 C8a
      skipModel: (model) => providers?.isPreview?.(model) === true,
    }) || null;
    const handleSaved = (event) => bridge?.noteSaved?.(event?.detail?.path);

    async function readFile(path) {
      const ops = d.getFileOperations?.();
      if (typeof ops?.readForMutation !== 'function') return null;
      const snapshot = await ops.readForMutation(path);
      if (typeof snapshot?.content !== 'string') return null;
      snapshots.delete(path);
      snapshots.set(path, snapshot);
      while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
      return snapshot.content;
    }

    // A definition preview's text (renderer-ide-lsp-providers.js): a capped read outside the file queue.
    async function readPreviewText(path) {
      const ops = d.getFileOperations?.();
      return typeof ops?.readForDefinitionPreview === 'function' ? ops.readForDefinitionPreview(path) : null;
    }

    async function writeFile(path, text) {
      const ops = d.getFileOperations?.();
      const snapshot = snapshots.get(path);
      if (typeof ops?.writeMutation !== 'function' || !snapshot) return { ok: false };
      const result = await ops.writeMutation(snapshot, text);
      // The next write of this file (an Undo) is checked against what this one left.
      snapshots.set(path, { ...snapshot, fileVersion: result?.fileVersion || snapshot.fileVersion, content: text });
      return { ok: true };
    }

    function showToast(message, options) {
      const o = options || {};
      const actions = o.actionLabel && typeof o.onAction === 'function'
        ? [{ id: UNDO_ACTION_ID, label: o.actionLabel, onClick: o.onAction }]
        : [];
      const toastOptions = { tone: 'info', actions };
      if (Number.isFinite(o.durationMs)) toastOptions.durationMs = o.durationMs;
      return d.showToastMessage?.(message, toastOptions);
    }

    const edits = editsLib?.createIdeLspEdits?.({
      getModel: (path) => d.editorHost?.getModel?.(path) || null,
      getMonaco: () => monaco,
      readFile,
      writeFile,
      getConfirmDialog: d.getConfirmDialog,
      showToast,
      dismissToast: d.dismissToast,
      jt: d.jt,
    }) || null;

    const status = statusLib?.createIdeLspStatus?.({
      getApi,
      getConfirmDialog: d.getConfirmDialog,
      popover: d.popover,
      actionButton: d.actionButton,
      escapeHtml: d.escapeHtml,
      getDom: d.getDom,
      getActiveLanguageId: () => String(d.editorHost?.getFocusedLanguageId?.() || d.editorHost?.getActiveLanguageId?.() || ''),
      openServerSettings: () => d.openEditorSettings?.(),
      requestStatusRender: d.requestStatusRender,
      showError: d.showError,
      // Files open before the owner allowed language tools were refused: send them now.
      onConfirmed: () => bridge?.resync?.(),
      jt: d.jt,
    }) || null;

    d.statusBar?.attachLsp?.({ getStatus: () => status?.getStatus() || null, onOpen: (chip) => status?.openMenu(chip) });
    const offApplyEdit = bridge?.onApplyEdit?.((event) => { void edits?.answerServerEdit(event, bridge); }) || null;
    if (bridge) globalRef.rendererIdeLsp = bridge;
    bridge?.start(); // events and statuses now; documents once Monaco is there
    status?.start();

    /** Monaco has loaded: track its models and register the providers (once). */
    function handleMonacoReady(api) {
      if (disposed || !api || !bridge) return;
      monaco = api;
      bridge.start();
      if (!providers) {
        providers = providersLib?.createIdeLspProviders?.({
          getMonaco: () => monaco, bridge, edits, jt: d.jt, openAt: d.openAt, readText: readPreviewText,
          getOpenModel: (path) => d.editorHost?.getModel?.(path) || null,
        }) || null;
        providers?.start();
      }
    }

    function handleRootCommitted() {
      if (disposed) return;
      edits?.resetForRoot?.();
      snapshots.clear();
      providers?.clearPreviews?.();
      bridge?.refresh?.();
      void status?.refresh();
    }
    windowRef?.addEventListener?.('ide:workspace-root-committed', handleRootCommitted);
    windowRef?.addEventListener?.('ide:file-saved', handleSaved);

    function dispose() {
      if (disposed) return;
      disposed = true;
      windowRef?.removeEventListener?.('ide:workspace-root-committed', handleRootCommitted);
      windowRef?.removeEventListener?.('ide:file-saved', handleSaved);
      if (typeof offApplyEdit === 'function') offApplyEdit();
      providers?.dispose();
      edits?.dispose();
      status?.dispose();
      bridge?.dispose();
      snapshots.clear();
      if (globalRef.rendererIdeLsp === bridge) delete globalRef.rendererIdeLsp;
    }

    return { handleMonacoReady, dispose, bridge, status, edits, getProviders: () => providers };
  }

  return { createIdeLspWiring };
});
