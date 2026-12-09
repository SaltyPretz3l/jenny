/* renderer/features/renderer-ide-debug-editor.js - row 224 C6: the debugger's part of the Monaco
 * editor. Breakpoints are drawn in the glyph margin (a filled red circle; hollow while a running
 * program has not accepted one), the line where the program is paused is tinted, and a click in
 * the margin or F9 toggles a breakpoint through the debug session.
 *
 * Main keeps the breakpoints; this module only shows and toggles them through the session client
 * (renderer-ide-debug-session.js). Decorations go through two editor-host lanes of their own
 * (setBreakpointDecorations, setDebugLineDecorations), apart from the git change bars and the
 * bookmarks. Monaco moves a decoration when text is typed above it; 400 ms after the last edit
 * of a file the moved lines are written back to the session so the next run stops where the
 * glyph is. The orchestrating controller routes glyph clicks to handleGlyphClick (falling back
 * to bookmarks when it answers false) and binds F9 to toggleAtCursor. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDebugEditor = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const defaultJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  // Monaco language ids a debugger exists for.
  const DEBUG_LANGUAGES = Object.freeze(['python', 'javascript', 'typescript', 'javascriptreact', 'typescriptreact', 'c', 'cpp', 'rust']);
  const BREAKPOINT_DESCRIPTION = 'jenny-breakpoint';
  const DEBUG_LINE_DESCRIPTION = 'jenny-debug-line';
  const DRIFT_WAIT_MS = 400;

  const GLYPH_CLASS = 'ide-breakpoint-glyph';
  const GLYPH_UNVERIFIED_CLASS = 'ide-breakpoint-glyph--unverified';
  const LINE_CLASS = 'ide-debug-current-line';
  const LINE_MARGIN_CLASS = 'ide-debug-current-line-margin';

  /**
   * @param {object} deps
   * @param {object} deps.editorHost setBreakpointDecorations, setDebugLineDecorations, getModel,
   *   getActivePath, getCursorInfo
   * @param {object} deps.session the debug session client (renderer-ide-debug-session.js)
   * @param {() => object|null} deps.getMonaco
   * @param {() => boolean} [deps.isEnabled] whether debugging is available
   * @param {() => string[]} [deps.getOpenPaths] the files open in the editor
   * @param {(path: string) => string} [deps.getLanguageId] used when a file has no model
   * @param {Function} [deps.jt]
   * @param {object} [deps.windowRef] receives `ide:active-file-changed`
   */
  function createIdeDebugEditor(deps) {
    const options = deps || {};
    const editorHost = options.editorHost || null;
    const session = options.session || null;
    const jt = typeof options.jt === 'function' ? options.jt : defaultJt;
    const getMonaco = typeof options.getMonaco === 'function' ? options.getMonaco : () => null;
    const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true;
    const getOpenPaths = typeof options.getOpenPaths === 'function' ? options.getOpenPaths : () => [];
    const languageLookup = typeof options.getLanguageId === 'function' ? options.getLanguageId : () => '';
    const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : (fn, ms) => globalRef.setTimeout(fn, ms);
    const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : (id) => globalRef.clearTimeout(id);
    const windowRef = options.windowRef === undefined ? (globalRef.window || null) : options.windowRef;

    // Files whose breakpoint glyphs this module drew, and the file carrying the paused tint.
    const decorated = new Set();
    let tinted = '';
    // path -> { model, subscriptions, timer }: one subscription per open model with breakpoints.
    const watched = new Map();
    let disposed = false;

    function monacoApi() {
      const monaco = getMonaco();
      return monaco && typeof monaco.Range === 'function' ? monaco : null;
    }

    function active() {
      return !disposed && Boolean(session) && isEnabled() === true;
    }

    function openPathSet() {
      const open = new Set((getOpenPaths() || []).map((value) => String(value || '')).filter(Boolean));
      const activePath = editorHost?.getActivePath?.();
      if (activePath) open.add(String(activePath));
      return open;
    }

    // ---- line drift ---------------------------------------------------------------------

    function unwatch(path) {
      const entry = watched.get(path);
      if (!entry) return;
      watched.delete(path);
      if (entry.timer !== null) clearTimer(entry.timer);
      for (const subscription of entry.subscriptions) {
        try { subscription?.dispose?.(); } catch (_error) { /* a model that is gone */ }
      }
    }

    function checkDrift(path) {
      const entry = watched.get(path);
      if (!entry || !active()) return;
      entry.timer = null;
      const known = [...session.getBreakpoints(path)].sort((a, b) => a.line - b.line);
      if (!known.length || typeof entry.model.getAllDecorations !== 'function') return;
      const live = (entry.model.getAllDecorations() || [])
        .filter((item) => item?.options?.description === BREAKPOINT_DESCRIPTION)
        .map((item) => ({ line: Number(item.range?.startLineNumber), column: Number(item.range?.startColumn) || 1 }))
        .filter((item) => item.line >= 1)
        .sort((a, b) => a.line - b.line || a.column - b.column);
      // The glyphs were drawn one per breakpoint in order; a different count means they are
      // not ours to read back, so draw them again from the session.
      if (live.length !== known.length) {
        syncPath(path);
        return;
      }
      const next = [];
      const seen = new Set();
      live.forEach((item, index) => {
        if (seen.has(item.line)) return;
        seen.add(item.line);
        const condition = known[index].condition;
        next.push(condition ? { line: item.line, condition } : { line: item.line });
      });
      if (next.length === known.length && next.every((item, index) => item.line === known[index].line)) return;
      void Promise.resolve(session.setFileBreakpoints(path, next)).catch(() => {});
    }

    function scheduleDrift(path) {
      const entry = watched.get(path);
      if (!entry) return;
      if (entry.timer !== null) clearTimer(entry.timer);
      entry.timer = setTimer(() => checkDrift(path), DRIFT_WAIT_MS);
    }

    function watch(path, model) {
      const existing = watched.get(path);
      if (existing && existing.model === model) return;
      unwatch(path);
      if (!model || typeof model.onDidChangeContent !== 'function') return;
      const entry = { model, subscriptions: [], timer: null };
      entry.subscriptions.push(model.onDidChangeContent(() => scheduleDrift(path)));
      if (typeof model.onWillDispose === 'function') entry.subscriptions.push(model.onWillDispose(() => unwatch(path)));
      watched.set(path, entry);
    }

    // ---- breakpoint glyphs ----------------------------------------------------------------

    function breakpointDecoration(monaco, item, hollowIfUnaccepted) {
      const hollow = hollowIfUnaccepted && item.verified !== true;
      const decorationOptions = {
        description: BREAKPOINT_DESCRIPTION,
        glyphMarginClassName: hollow ? `${GLYPH_CLASS} ${GLYPH_UNVERIFIED_CLASS}` : GLYPH_CLASS,
        glyphMarginHoverMessage: { value: jt('ide.debug.breakpoint.hover', 'Breakpoint') },
        stickiness: monaco.editor?.TrackedRangeStickiness?.NeverGrowsWhenTypingAtEdges,
      };
      // The left lane keeps a bookmark on the same line (default lane) visible beside it.
      const lane = monaco.editor?.GlyphMarginLane;
      if (lane && lane.Left != null) decorationOptions.glyphMargin = { position: lane.Left };
      return { range: new monaco.Range(item.line, 1, item.line, 1), options: decorationOptions };
    }

    /** Draws one file's breakpoints from the session. Answers how many glyphs the host set. */
    function syncPath(path) {
      const file = String(path || '');
      const monaco = monacoApi();
      if (!file || !monaco || !editorHost || typeof editorHost.setBreakpointDecorations !== 'function') return 0;
      if (!active()) {
        if (decorated.delete(file)) editorHost.setBreakpointDecorations(file, []);
        unwatch(file);
        return 0;
      }
      const list = session.getBreakpoints(file) || [];
      const state = session.getState?.()?.state;
      const running = state === 'running' || state === 'paused';
      const count = editorHost.setBreakpointDecorations(file, list.map((item) => breakpointDecoration(monaco, item, running)));
      if (list.length) {
        decorated.add(file);
        watch(file, editorHost.getModel?.(file) || null);
      } else {
        decorated.delete(file);
        unwatch(file);
      }
      return count;
    }

    function syncOpenFiles() {
      for (const path of openPathSet()) syncPath(path);
    }

    // Open files with breakpoints now, plus any that had glyphs before (so a removed one clears).
    function syncChanged() {
      const open = openPathSet();
      const targets = new Set(decorated);
      for (const path of session?.breakpointPaths?.() || []) {
        if (open.has(path)) targets.add(path);
      }
      for (const path of targets) syncPath(path);
    }

    // ---- the paused line -----------------------------------------------------------------

    function clearTint() {
      if (!tinted) return;
      const previous = tinted;
      tinted = '';
      editorHost?.setDebugLineDecorations?.(previous, []);
    }

    function updatePausedLine() {
      const monaco = monacoApi();
      if (!monaco || !editorHost || typeof editorHost.setDebugLineDecorations !== 'function') return;
      const snapshot = active() ? session.getState?.() : null;
      const here = snapshot && snapshot.state === 'paused' ? snapshot.paused : null;
      const line = Number(here?.line);
      if (!here || !here.path || !(line >= 1)) {
        clearTint();
        return;
      }
      if (tinted && tinted !== here.path) clearTint();
      tinted = here.path;
      editorHost.setDebugLineDecorations(here.path, [{
        range: new monaco.Range(line, 1, line, 1),
        options: { description: DEBUG_LINE_DESCRIPTION, isWholeLine: true, className: LINE_CLASS, marginClassName: LINE_MARGIN_CLASS },
      }]);
    }

    // ---- toggles -------------------------------------------------------------------------

    function languageOf(path) {
      const model = editorHost?.getModel?.(path);
      return String((model && typeof model.getLanguageId === 'function' && model.getLanguageId()) || languageLookup(path) || '');
    }

    /** Toggles a breakpoint when debugging is on and the file's language has a debugger. */
    function toggleAtLine(path, line) {
      const file = String(path || '');
      const target = Number(line);
      if (!file || !Number.isInteger(target) || target < 1 || !active()) return false;
      if (!DEBUG_LANGUAGES.includes(languageOf(file))) return false;
      void Promise.resolve(session.toggleBreakpoint(file, target)).catch(() => {});
      return true;
    }

    function activePath() {
      return String(editorHost?.getActivePath?.() || '');
    }

    function handleGlyphClick(line) {
      return toggleAtLine(activePath(), line);
    }

    // F9 acts in the focused editor group, falling back to the primary editor.
    function toggleAtCursor() {
      const path = String(editorHost?.getFocusedPath?.() || activePath());
      const info = editorHost?.getFocusedCursorInfo?.() || editorHost?.getCursorInfo?.();
      return toggleAtLine(path, Number(info?.lineNumber));
    }

    // ---- wiring --------------------------------------------------------------------------

    const offSession = typeof session?.onChange === 'function'
      ? session.onChange((reason) => {
        if (disposed) return;
        if (reason === 'breakpoints') {
          syncChanged();
        } else if (reason === 'state' || reason === 'paused') {
          updatePausedLine();
          syncChanged();
        }
      })
      : null;

    // A file shown again (or its model replaced) gets its glyphs and tint back.
    function handleActiveFileChanged(event) {
      if (disposed) return;
      const path = String((event && event.detail && event.detail.path) || activePath());
      if (!path) return;
      syncPath(path);
      updatePausedLine();
    }

    if (windowRef && typeof windowRef.addEventListener === 'function') {
      windowRef.addEventListener('ide:active-file-changed', handleActiveFileChanged);
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof offSession === 'function') offSession();
      if (windowRef && typeof windowRef.removeEventListener === 'function') {
        windowRef.removeEventListener('ide:active-file-changed', handleActiveFileChanged);
      }
      for (const path of [...watched.keys()]) unwatch(path);
      if (monacoApi() && editorHost) {
        for (const path of decorated) editorHost.setBreakpointDecorations?.(path, []);
        if (tinted) editorHost.setDebugLineDecorations?.(tinted, []);
      }
      decorated.clear();
      tinted = '';
    }

    return {
      syncPath,
      syncOpenFiles,
      toggleAtLine,
      handleGlyphClick,
      toggleAtCursor,
      dispose,
    };
  }

  return {
    createIdeDebugEditor,
    DEBUG_LANGUAGES,
    BREAKPOINT_DESCRIPTION,
    DEBUG_LINE_DESCRIPTION,
  };
});
