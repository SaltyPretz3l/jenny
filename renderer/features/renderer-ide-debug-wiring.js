/* renderer/features/renderer-ide-debug-wiring.js - row 224 C6 (owner pick D18): puts the debugger's
 * renderer pieces together for the Workspace controller, so the controller only builds this,
 * forwards Monaco's arrival and renders the Debug view.
 *
 *   session  renderer-ide-debug-session.js  the client of window.jennyShell.workspaceDebug
 *   panel    renderer-ide-debug-panel.js    the Debug tab in the bottom panel
 *   editor   renderer-ide-debug-editor.js   gutter breakpoints and the paused line
 *
 * It also owns the keys (F5 start or continue, Shift+F5 stop, Ctrl+Shift+F5 restart, F10 step
 * over, F11 step into, Shift+F11 step out, F9 breakpoint) as rows of the IDE command registry,
 * the status-bar item "Paused at <file>:<line>", and where a stop takes the editor: the paused
 * file opens at its line. Python, JavaScript and TypeScript files start from the open file; C,
 * C++ and Rust start from a run target (row 224 C7). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDebugWiring = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const FILE_LANGUAGES = new Set(['python', 'javascript', 'typescript', 'javascriptreact', 'typescriptreact']);
  const TARGET_LANGUAGES = new Set(['c', 'cpp', 'rust']);
  const fallbackJt = (key, text, params) => (params
    ? String(text).replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match))
    : text);

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    try {
      return typeof require === 'function' ? require(requirePath) : null;
    } catch (_error) {
      return null;
    }
  }

  const baseName = (path) => String(path || '').split('/').pop();

  /**
   * @param {object} deps
   * @param {object} deps.editorHost      getFocusedPath(), getFocusedLanguageId(), isDirty(path), getModel(path)
   * @param {() => boolean} deps.isEnabled the `ide_debug` flag
   * @param {(path: string) => Promise<boolean>} deps.saveForLaunch saves a dirty file before it runs
   * @param {(path: string, line: number) => unknown} deps.revealLine opens a project file at a line
   * @param {(viewId: string) => unknown} deps.showPanel
   * @param {object} deps.panelDeps       the Debug view host: getMountEl(), isActivePanel()
   */
  function createIdeDebugWiring(deps) {
    const d = deps || {};
    const jt = typeof d.jt === 'function' ? d.jt : fallbackJt;
    const windowRef = d.windowRef || (typeof window !== 'undefined' ? window : globalRef);
    const getApi = () => windowRef?.jennyShell?.workspaceDebug || null;
    const isEnabled = () => { try { return d.isEnabled?.() !== false; } catch (_error) { return true; } };
    const sessionLib = d.sessionLib || resolveModule('rendererIdeDebugSession', './renderer-ide-debug-session');
    const panelLib = d.panelLib || resolveModule('rendererIdeDebugPanel', './renderer-ide-debug-panel');
    const editorLib = d.editorLib || resolveModule('rendererIdeDebugEditor', './renderer-ide-debug-editor');
    let monaco = null;
    let disposed = false;
    // The Debug tab is an optional view: it joins the bottom stack beside Run on first use.
    function showDebug() {
      const workbench = d.workbench;
      const views = workbench?.listViews?.() || [];
      if (workbench && !views.includes('debug')) {
        const near = ['run', 'problems', 'terminal'].find((id) => views.includes(id));
        if (near) workbench.addView?.('debug', near);
      }
      return d.showPanel?.('debug');
    }
    let lastPaused = null;
    let rootEpoch = 0; // a file saved for a launch is not started in the project opened meanwhile (JB-510)
    const disposers = [];

    const session = sessionLib?.createIdeDebugSession?.({ getApi, jt }) || null;
    const panel = session ? panelLib?.createIdeDebugPanel?.({
      ...(d.panelDeps || {}),
      session,
      escapeHtml: d.escapeHtml,
      actionButton: d.actionButton,
      jt,
      onOpenFrame: (path, line) => { void d.revealLine?.(path, line); },
      getStartHint: () => jt('ide.debug.startHint', 'Press F5 to debug the open Python, JavaScript or TypeScript file, or pick a run target.'),
    }) || null : null;
    const editor = session ? editorLib?.createIdeDebugEditor?.({
      editorHost: d.editorHost,
      session,
      getOpenPaths: () => d.getOpenPaths?.() || [],
      windowRef,
      jt,
      getMonaco: () => monaco,
      isEnabled,
    }) || null : null;

    function toast(message) {
      if (typeof d.showError === 'function') d.showError(message);
      else d.showToastMessage?.(message, { tone: 'info' });
    }

    function describeError(error) {
      return panelLib?.describeDebugError?.(error, jt) || jt('ide.debug.error.generic', 'Debugging could not start ({code}).', { code: error?.code || '?' });
    }

    // A stop takes the editor to the paused line, once per stop.
    function onSessionChange(why) {
      if (disposed) return;
      const state = session.getState();
      if (why === 'paused' || why === 'state') {
        const paused = state.state === 'paused' ? state.paused : null;
        if (paused && paused !== lastPaused) {
          lastPaused = paused;
          void d.revealLine?.(paused.path, paused.line);
          showDebug();
        } else if (!paused) {
          lastPaused = null;
        }
        d.requestStatusRender?.();
      }
      if (why === 'error' && state.lastError && state.state === 'idle') {
        showDebug();
      }
    }
    if (session) disposers.push(session.onChange(onSessionChange));

    /** Debugs the open file (Python, JavaScript, TypeScript); C-family files wait for a target. */
    async function startActiveFile() {
      if (!session || !isEnabled()) return { ok: false, code: 'disabled' };
      const path = String(d.editorHost?.getFocusedPath?.() || '');
      const languageId = String(d.editorHost?.getFocusedLanguageId?.() || '');
      if (!path || d.canDebugPath?.(path) === false) {
        toast(jt('ide.debug.openFileFirst', 'Open a project file to debug it.'));
        return { ok: false, code: 'no_file' };
      }
      if (TARGET_LANGUAGES.has(languageId)) return debugActiveTarget();
      if (!FILE_LANGUAGES.has(languageId)) {
        toast(jt('ide.debug.unsupportedFile', 'Files of this language cannot be debugged yet.'));
        return { ok: false, code: 'unsupported_language' };
      }
      const epoch = rootEpoch;
      if (d.editorHost?.isDirty?.(path) === true && (await Promise.resolve(d.saveForLaunch?.(path)).catch(() => false)) !== true) {
        toast(jt('ide.debug.saveFailed', 'Save the file before debugging it.'));
        return { ok: false, code: 'not_saved' };
      }
      if (epoch !== rootEpoch) return { ok: false, code: 'stale' };
      return start({ path, languageId });
    }

    /** Starts a session for `options` ({ path, languageId, args?, cwd?, stopOnEntry? }); shows the tab. */
    async function start(options) {
      if (!session) return { ok: false, code: 'unavailable' };
      showDebug();
      const answer = await session.start(options);
      if (!answer?.ok) panel?.render?.();
      return answer;
    }

    /** Row 224 C7: one run target, by id; main finds and maps it. Shows the tab. */
    async function startTarget(target) {
      if (!session || !isEnabled()) return { ok: false, code: 'disabled' };
      const focused = String(d.editorHost?.getFocusedPath?.() || '');
      const file = focused && d.canDebugPath?.(focused) !== false ? focused : '';
      showDebug();
      const answer = await session.startTarget({ id: target?.id, ...(file ? { file } : {}) });
      if (!answer?.ok) panel?.render?.();
      return answer;
    }

    // The active target (its builds first); with none, the target list and a line saying why.
    async function debugActiveTarget() {
      const targets = d.getTargets?.();
      const started = typeof targets?.debugActive === 'function' ? await targets.debugActive() : false;
      if (started !== false) return started === true ? { ok: true } : started;
      toast(jt('ide.debug.pickTarget', 'C, C++ and Rust are debugged from a run target: pick one, then press F5.'));
      void targets?.openPicker?.();
      return { ok: false, code: 'needs_target' };
    }

    async function startOrContinue() {
      const state = session?.getState().state;
      if (state === 'paused') return session.continue();
      if (state === 'idle') return startActiveFile();
      return { ok: false, code: 'busy' };
    }

    const stateIs = (...states) => states.includes(session?.getState().state);

    /** The IDE command registry rows (keys and palette). */
    function registerCommands(registry) {
      if (!session || typeof registry?.register !== 'function') return;
      const add = (id, label, keys, run, when) => {
        disposers.push(registry.register({
          id, label, group: 'Debug', keys,
          when: (ctx) => (!ctx || ctx.activeView === 'ide') && isEnabled() && (when ? when(ctx) : true),
          run: () => Promise.resolve(run()).catch(() => undefined),
        }));
      };
      add('ide:debug-start', jt('ide.debug.command.start', 'Debug: Start or Continue'), ['f5'], startOrContinue, () => stateIs('idle', 'paused'));
      add('ide:debug-stop', jt('ide.debug.command.stop', 'Debug: Stop'), ['shift+f5'], () => session.stop(), () => stateIs('starting', 'running', 'paused'));
      add('ide:debug-restart', jt('ide.debug.command.restart', 'Debug: Restart'), ['ctrl+shift+f5'], () => session.restart(), () => stateIs('running', 'paused'));
      add('ide:debug-step-over', jt('ide.debug.command.stepOver', 'Debug: Step Over'), ['f10'], () => session.next(), () => stateIs('paused'));
      add('ide:debug-step-into', jt('ide.debug.command.stepInto', 'Debug: Step Into'), ['f11'], () => session.stepIn(), () => stateIs('paused'));
      add('ide:debug-step-out', jt('ide.debug.command.stepOut', 'Debug: Step Out'), ['shift+f11'], () => session.stepOut(), () => stateIs('paused'));
      add('ide:debug-pause', jt('ide.debug.command.pause', 'Debug: Pause'), [], () => session.pause(), () => stateIs('running'));
      add('ide:debug-toggle-breakpoint', jt('ide.debug.command.toggleBreakpoint', 'Debug: Toggle Breakpoint'), ['f9'],
        () => editor?.toggleAtCursor?.(), (ctx) => ctx?.hasActiveFile !== false);
      add('ide:debug-show-view', jt('ide.debug.command.showView', 'View: Show Debug'), [], () => showDebug());
      add('ide:debug-active-target', jt('ide.debug.command.activeTarget', 'Targets: Debug Active Target'), [], debugActiveTarget, () => stateIs('idle'));
    }

    /** The status item: "Paused at <file>:<line>" while paused, else nothing. */
    function getStatus() {
      if (!session || !isEnabled()) return null;
      const state = session.getState();
      if (state.state !== 'paused') return null;
      if (!state.paused) return { text: jt('ide.debug.statusbar.pausedOutside', 'Paused'), title: jt('ide.debug.statusbar.openDebug', 'Open the debugger') };
      return {
        text: jt('ide.debug.statusbar.pausedAt', 'Paused at {file}:{line}', { file: baseName(state.paused.path), line: state.paused.line }),
        title: jt('ide.debug.statusbar.pausedAtTitle', 'Paused at {path}:{line} (open the debugger)', { path: state.paused.path, line: state.paused.line }),
      };
    }
    d.statusBar?.attachDebug?.({ getStatus, onOpen: () => showDebug() });

    /** A glyph-margin click: a breakpoint in a file that can be debugged, else false (bookmarks). */
    function handleGlyphClick(line) {
      return isEnabled() && editor?.handleGlyphClick?.(line) === true;
    }

    function handleMonacoReady(api) {
      if (disposed || !api) return;
      monaco = api;
      editor?.syncOpenFiles?.();
    }

    function handleRootCommitted() {
      if (disposed) return;
      lastPaused = null;
      rootEpoch += 1;
      session?.resetForRoot();
      editor?.syncOpenFiles?.();
    }
    windowRef?.addEventListener?.('ide:workspace-root-committed', handleRootCommitted);
    session?.begin();

    function dispose() {
      if (disposed) return;
      disposed = true;
      windowRef?.removeEventListener?.('ide:workspace-root-committed', handleRootCommitted);
      for (const off of disposers.splice(0)) { try { off?.(); } catch (_error) { /* each its own */ } }
      editor?.dispose?.();
      panel?.dispose?.();
      session?.dispose?.();
    }

    return {
      isEnabled,
      render: () => panel?.render?.(),
      start,
      startTarget,
      debugActiveTarget,
      startActiveFile,
      startOrContinue,
      registerCommands,
      getStatus,
      handleGlyphClick,
      handleMonacoReady,
      describeError,
      dispose,
      session,
      panel,
      editor,
    };
  }

  return { createIdeDebugWiring };
});
