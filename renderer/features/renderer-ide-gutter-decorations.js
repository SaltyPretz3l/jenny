/* renderer/features/renderer-ide-gutter-decorations.js - git change-bars for every
 * visible Monaco editor (the primary and each secondary group): a green / amber / red
 * gutter strip, with matching scrollbar and minimap marks, showing lines added /
 * modified / deleted since git HEAD. Owns its own thin workspace-git client
 * (HEAD reads, self-bootstrapped off windowRef - no controller wire), an LRU per-path
 * HEAD cache with shared in-flight reads, a debounce over a set of pending paths,
 * and the recompute lifecycle (buffer change, file switch via the
 * ide:active-file-changed event, a group editor showing a model, and git refresh).
 * A file missing from HEAD is new (all added) unless git ignores it (no bars). The pure
 * line-diff + decoration mapping are exported for unit tests and never touch
 * Monaco. Decorations apply to the file's model through the editor host, so they
 * survive tab switches and vanish when the model is disposed on close.
 * Row 82 G2: the same HEAD baseline also yields the change blocks with their HEAD
 * text (diffChangeBlocks), a click on a change bar opens the hunk peek
 * (renderer-ide-hunk-peek.js), and the buffer-to-HEAD line map feeds inline blame
 * (renderer-ide-inline-blame.js); both are built here so the controller adds no
 * wiring. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../shared/async-fence'), require('./renderer-ide-gutter-diff'));
    return;
  }
  root.rendererIdeGutterDecorations = factory(root.rendererAsyncFence, root.rendererIdeGutterDiff);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (asyncFence, gutterDiff) {
  // The pure line diff (renderer-ide-gutter-diff.js).
  const { splitLines, diffChangeBlocks, untrackedBlocks, headLineFor } = gutterDiff;
  const DEBOUNCE_MS = 200;
  // Upper bound on the debounce: a burst of model changes (format-document,
  // project-wide replace, auto-save + refresh) keeps resetting the 200ms timer,
  // so without this the change-bars could lag arbitrarily. Guarantee at least one
  // recompute per this window measured from the burst's first schedule().
  const MAX_WAIT_MS = 2000;
  // Bound HEAD-cache growth over a long session (LRU eviction); entries are
  // also dropped wholesale on every git refresh (refreshActive).
  const MAX_HEAD_CACHE = 64;
  // One diff memo per visible path (split view shows several at once).
  const MAX_BLOCK_MEMOS = 8;
  // Monaco enum values (stable since 0.20): TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
  // OverviewRulerLane.Left, MinimapPosition.Gutter.
  const NEVER_GROWS = 1;
  const RULER_LEFT = 1;
  const MINIMAP_GUTTER = 2;
  // Outside-Workspace documents (row 137) are not in any repo: no HEAD read, no gutter.
  const isOutsideKey = (key) => typeof key === 'string' && key.startsWith('outside://');

  // Gutter decoration classes (styles/ide-gutter.css). The palette state vars are
  // shared with the tree git decorations so the strip re-themes automatically.
  const GUTTER_CLASS = {
    added: 'ide-gutter-change ide-gutter-change--added',
    modified: 'ide-gutter-change ide-gutter-change--modified',
    deleted: 'ide-gutter-change ide-gutter-change--deleted',
  };
  // A deletion clamped past the buffer's last line marks that line's bottom edge.
  const DELETED_BELOW_CLASS = `${GUTTER_CLASS.deleted} ide-gutter-change--deleted-below`;
  const DELETED_TOP_CLASS = `${GUTTER_CLASS.deleted} ide-gutter-change--deleted-top`;
  // Scrollbar + minimap marks: theme colour ids the theme bridge defines per palette.
  const GUTTER_THEME_COLOR = {
    added: 'editorGutter.addedBackground',
    modified: 'editorGutter.modifiedBackground',
    deleted: 'editorGutter.deletedBackground',
  };
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d) { return d; };
  const GUTTER_TOOLTIP = {
    added: () => jt('ide.gutter.addedTooltip', 'Added lines. Click to inspect the change.'),
    modified: () => jt('ide.gutter.modifiedTooltip', 'Modified lines. Click to inspect the change.'),
    deleted: () => jt('ide.gutter.deletedTooltip', 'Deleted lines. Click to inspect the change.'),
  };

  // Change blocks -> Monaco model decorations. Whole-line ranges so a wrapped line keeps
  // its bar on every visual row (and never grow while typing at a block edge before the
  // debounced recompute); a deletion uses firstLineDecorationClassName so its marker
  // paints once, on the first visual row. Duplicate deletion anchors paint one marker.
  // lineCount (optional) flags a deletion clamped below the last line.
  function blocksToDecorations(blocks, lineCount) {
    const marked = new Set();
    const out = [];
    for (const block of blocks || []) {
      const type = block.type;
      if (type === 'deleted') {
        if (marked.has(block.anchorLine)) continue;
        marked.add(block.anchorLine);
      }
      // Deletion markers straddle the line seam; at the file's top or bottom edge they
      // stay inside the first / last line instead.
      const below = type === 'deleted' && Number.isInteger(lineCount) && block.newStart0 >= lineCount;
      const top = type === 'deleted' && !below && block.newStart0 === 0;
      const options = {
        description: 'jenny-gutter-change',
        isWholeLine: true,
        stickiness: NEVER_GROWS,
        linesDecorationsTooltip: GUTTER_TOOLTIP[type](),
        overviewRuler: { color: { id: GUTTER_THEME_COLOR[type] }, position: RULER_LEFT },
        minimap: { color: { id: GUTTER_THEME_COLOR[type] }, position: MINIMAP_GUTTER },
      };
      if (type === 'deleted') options.firstLineDecorationClassName = below ? DELETED_BELOW_CLASS : (top ? DELETED_TOP_CLASS : GUTTER_CLASS.deleted);
      else options.linesDecorationsClassName = GUTTER_CLASS[type];
      out.push({ range: { startLineNumber: block.anchorLine, startColumn: 1, endLineNumber: block.endLine, endColumn: 1 }, options });
    }
    return out;
  }

  function computeGutterDecorations(oldText, newText) {
    const newLines = Array.isArray(newText) ? newText : splitLines(newText);
    return blocksToDecorations(diffChangeBlocks(oldText, newLines), newLines.length);
  }

  function createIdeGutterDecorations(deps) {
    const options = deps || {};
    const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
    const editorHost = options.editorHost || null;
    const windowRef = options.windowRef || globalRef.window || globalRef;
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : function noop() {};
    const debounceMs = Number.isFinite(options.debounceMs) ? Number(options.debounceMs) : DEBOUNCE_MS;
    const maxWaitMs = Number.isFinite(options.maxWaitMs) ? Number(options.maxWaitMs) : MAX_WAIT_MS;
    const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
    const setTimeoutFn = typeof options.setTimeoutFn === 'function'
      ? options.setTimeoutFn
      : (typeof setTimeout === 'function' ? setTimeout : null);
    const clearTimeoutFn = typeof options.clearTimeoutFn === 'function'
      ? options.clearTimeoutFn
      : (typeof clearTimeout === 'function' ? clearTimeout : null);

    // Own thin git client for HEAD reads (self-bootstraps off windowRef). HEAD
    // is cached per path as its normalized split lines: undefined = not yet
    // fetched (cache miss), null = no git baseline or an ignored file (skip),
    // [] = new/untracked file (all-added), otherwise the committed lines.
    const clientUtils = options.clientUtils
      || globalRef.rendererWorkspaceGitClient
      || (typeof require === 'function' ? (() => {
        try { return require('./renderer-workspace-git-client'); } catch (_error) { return null; }
      })() : null)
      || {};
    const gitClient = options.gitClient
      || (typeof clientUtils.createWorkspaceGitClient === 'function'
        ? clientUtils.createWorkspaceGitClient({ windowRef })
        : null);

    const headCache = new Map();
    const inFlightHead = new Map(); // path -> Promise of the head (or STALE): one read per path
    const STALE = Symbol('stale-head');
    // path -> { head, model, version | value, blocks, untracked, applied }: one diff per buffer state.
    const blockMemos = new Map();
    const decorated = new Set(); // paths whose model carries change-bars right now
    const appliedSignatures = new Map(); // path -> { model, signature }: the ranges + classes last painted
    const fence = asyncFence.createDisposalFence();
    const headCacheGate = asyncFence.createGenerationGate();
    // A read said the root is not a repository: skip HEAD reads until the next refresh.
    let nonRepo = false;
    let timer = null;
    const pendingPaths = new Set();
    // Timestamp of the first schedule() in the current debounce burst (0 = idle).
    // Bounds the total debounce latency to maxWaitMs even under a continuous
    // change stream; reset once the timer fires so the next burst gets a fresh
    // window.
    let firstScheduledAt = 0;

    // The editors on screen: the primary's path and each group editor's. Hosts without
    // the listing (tests, fallback) show the primary only.
    const visiblePaths = () => (typeof editorHost?.getVisiblePaths === 'function'
      ? editorHost.getVisiblePaths()
      : [editorHost?.getActivePath?.() || ''].filter(Boolean));
    const isShown = (path) => (typeof editorHost?.showsPath === 'function'
      ? editorHost.showsPath(path) === true
      : editorHost?.getActivePath?.() === path);
    const focusedPath = () => editorHost?.getFocusedPath?.() || editorHost?.getActivePath?.() || '';
    const cursorLine = () => Number((editorHost?.getFocusedCursorInfo?.() || editorHost?.getCursorInfo?.())?.lineNumber) || 1;

    function setDecorations(path, decorations) {
      editorHost?.setGutterDecorations?.(path, decorations);
      if (decorations.length) decorated.add(path); else { decorated.delete(path); appliedSignatures.delete(path); }
    }

    function clearGutter(path) {
      blockMemos.delete(path);
      setDecorations(path, []);
      if (path === focusedPath()) inlineBlame?.clear();
    }

    // Row 82 G2: the change blocks against the current buffer (null without a HEAD
    // baseline), memoized per buffer state so the bars, the peek, Next/Previous and
    // blame share one diff. A Monaco model is keyed by identity + version and diffed off
    // its line array (no full-text copy per cursor move); the fallback compares text.
    function getChangeBlocks(path) {
      const norm = String(path || '');
      const head = headCache.get(norm);
      if (!editorHost || !norm || !Array.isArray(head)) return null;
      // A use keeps the baseline recent (an idle file left open in a split group too).
      headCache.delete(norm);
      headCache.set(norm, head);
      const model = editorHost.getModel?.(norm) || null;
      const keyed = Boolean(model && typeof model.getVersionId === 'function' && typeof model.getLinesContent === 'function');
      const version = keyed ? model.getVersionId() : null;
      const value = keyed ? null : editorHost.getValue(norm);
      const cached = blockMemos.get(norm);
      if (cached && cached.head === head && (keyed ? cached.model === model && cached.version === version : cached.value === value)) {
        blockMemos.delete(norm);
        blockMemos.set(norm, cached);
        return cached;
      }
      const lines = keyed ? model.getLinesContent() : splitLines(value);
      const memo = {
        head, model, version, value, untracked: head.length === 0, lineCount: lines.length,
        blocks: head.length === 0 ? untrackedBlocks(lines) : diffChangeBlocks(head, lines), applied: false,
      };
      blockMemos.delete(norm);
      blockMemos.set(norm, memo);
      if (blockMemos.size > MAX_BLOCK_MEMOS) blockMemos.delete(blockMemos.keys().next().value);
      return memo;
    }
    function headLineAt(path, line) {
      const memo = getChangeBlocks(path);
      return memo ? headLineFor(memo.blocks, line, memo.head) : null;
    }
    const resolveUtils = (globalName, requirePath) => options[globalName] || globalRef[globalName]
      || (typeof require === 'function' ? (() => { try { return require(requirePath); } catch (_error) { return null; } })() : null) || {};
    const inlineBlame = resolveUtils('rendererIdeInlineBlame', './renderer-ide-inline-blame').createIdeInlineBlame?.({
      editorHost, gitClient, getIde: options.getIde, headLineFor: headLineAt, headFor: (path) => headCache.get(String(path || '')), appendClientLog, setTimeoutFn, clearTimeoutFn,
    }) || null;
    // The baseline generation bumps on every git refresh, the root switch included (it
    // empties the status store), so the peek's stage re-check reads it as the root epoch.
    const hunkPeek = resolveUtils('rendererIdeHunkPeek', './renderer-ide-hunk-peek').createIdeHunkPeek?.({
      editorHost, gitClient, getDom: options.getDom, getChangeBlocks, appendClientLog,
      refreshGit: options.refreshGit, showToastMessage: options.showToastMessage, getRootEpoch: () => headCacheGate.current(),
    }) || null;

    // The path an editor shows (the primary or a group editor), or ''.
    function pathOfEditor(editor) {
      return visiblePaths().find((path) => editorHost.editorFor?.(path) === editor) || '';
    }

    // Each editor (the primary is one Monaco instance reused across files, a group editor
    // one per group) is hooked once. A left click on a change bar toggles the peek; a
    // click on a folding chevron or elsewhere in the lane, or any other button, does not.
    // The caret feeds inline blame; an edit drops the blame text at once (the debounced
    // recompute re-asks after); a group editor switching models recomputes its bars.
    const hookedEditors = new Map(); // editor -> its listener disposables
    const releaseEditor = (editor) => {
      for (const disposable of hookedEditors.get(editor) || []) {
        try { disposable.dispose(); } catch (_error) { /* editor already disposed */ }
      }
      hookedEditors.delete(editor);
    };
    function hookEditor(path) {
      const editor = editorHost?.editorFor?.(path) || null;
      if (!editor || hookedEditors.has(editor)) return;
      const editorDisposables = [];
      hookedEditors.set(editor, editorDisposables);
      const laneTarget = editorHost.getMonaco?.()?.editor?.MouseTargetType?.GUTTER_LINE_DECORATIONS;
      const keep = (disposable) => { if (disposable && typeof disposable.dispose === 'function') editorDisposables.push(disposable); };
      keep(editor.onMouseDown?.((event) => {
        const target = event && event.target;
        if (!target || laneTarget === undefined || target.type !== laneTarget || !target.position) return;
        if (event.event && event.event.leftButton === false) return;
        if (target.element && !String(target.element.className || '').includes('ide-gutter-change')) return;
        const clicked = pathOfEditor(editor);
        if (clicked) hunkPeek?.toggleAt(clicked, target.position.lineNumber);
      }));
      keep(editor.onDidChangeCursorSelection?.((event) => {
        const shown = pathOfEditor(editor);
        if (shown && shown === focusedPath()) inlineBlame?.handleCursor(shown, event?.selection?.positionLineNumber || cursorLine());
      }));
      keep(editor.onDidChangeModelContent?.((event) => {
        inlineBlame?.clear();
        hunkPeek?.close();
        // A line-spanning edit or an undo can collapse or move painted ranges in ways the
        // recomputed blocks would not show: repaint after it whatever the signature says.
        const reshaped = event?.isUndoing || event?.isRedoing
          || (event?.changes || []).some((change) => change.range?.startLineNumber !== change.range?.endLineNumber || /[\r\n]/.test(change.text || ''));
        if (reshaped) appliedSignatures.delete(pathOfEditor(editor));
      }));
      keep(editor.onDidScrollChange?.(() => hunkPeek?.close()));
      // A closed split group's editor is disposed: let it (and its listeners) go.
      keep(editor.onDidDispose?.(() => releaseEditor(editor)));
    }

    // One HEAD read per path at a time; a refresh (or dispose) while it runs makes it STALE.
    function readHead(norm) {
      const running = inFlightHead.get(norm);
      if (running) return running;
      const token = headCacheGate.capture();
      const pending = fetchHead(norm).catch(() => ({ head: null })).then((result) => {
        if (inFlightHead.get(norm) === pending) inFlightHead.delete(norm);
        if (fence.isDisposed() || !headCacheGate.isCurrent(token)) return STALE;
        if (result.nonRepo) nonRepo = true;
        headCache.set(norm, result.head);
        if (headCache.size > MAX_HEAD_CACHE) headCache.delete(headCache.keys().next().value);
        return result.head;
      });
      inFlightHead.set(norm, pending);
      return pending;
    }

    async function fetchHead(norm) {
      const res = await Promise.resolve(gitClient.getFileAtHead({ path: norm })).catch((error) => {
        appendClientLog('WARN', 'ide.gutter_head_read_failed', { message: String((error && error.message) || error || '') });
        return null;
      });
      // Only a real "not a repository" answer latches; an unavailable bridge, a busy or
      // aborted read, or a root in transition just leaves this one file without bars.
      if (!res || res.ok !== true) return { head: null, nonRepo: Boolean(res && res.isRepo === false && res.available !== false) };
      if (res.found) return { head: splitLines(res.content) };
      // Not in HEAD: a new file, unless git ignores it (build output, .env): no bars then.
      if (typeof gitClient.checkIgnored === 'function') {
        const ignored = await Promise.resolve(gitClient.checkIgnored({ paths: [norm] })).catch(() => null);
        if (ignored && ignored.ok === true && Array.isArray(ignored.ignored) && ignored.ignored.length) return { head: null };
      }
      return { head: [] };
    }

    async function recompute(path) {
      const norm = String(path || '');
      // Visible editors only: the decorations target a model on screen.
      if (fence.isDisposed() || !editorHost || !norm || !gitClient || !isShown(norm)) {
        return;
      }
      if (isOutsideKey(norm) || (typeof editorHost.getDocumentKind === 'function' && editorHost.getDocumentKind(norm) !== 'file')
        || editorHost.isLargeFile?.(norm) === true || nonRepo) {
        clearGutter(norm);
        return;
      }
      let head = headCache.get(norm);
      if (head === undefined) {
        head = await readHead(norm);
        if (head === STALE || !isShown(norm)) return;
      } else {
        headCache.delete(norm);
        headCache.set(norm, head);
      }
      if (head === null) {
        clearGutter(norm);
        return;
      }
      const memo = getChangeBlocks(norm);
      if (!memo) return;
      // An unchanged buffer and baseline re-applies nothing (no decoration churn).
      // Monaco tracks the painted ranges through edits, so a keystroke that leaves the
      // hunks where they were (typing inside a changed line) re-applies nothing either.
      if (!memo.applied) {
        const decorations = blocksToDecorations(memo.blocks, memo.lineCount);
        const signature = decorations.map((d) => `${d.range.startLineNumber}:${d.range.endLineNumber}:${d.options.linesDecorationsClassName || d.options.firstLineDecorationClassName}`).join('|');
        const last = appliedSignatures.get(norm);
        // A reopened file is a new model with none of the old decorations: repaint it.
        if (!decorated.has(norm) || !last || last.model !== memo.model || last.signature !== signature) setDecorations(norm, decorations);
        appliedSignatures.set(norm, { model: memo.model, signature });
        memo.applied = true;
      }
      hookEditor(norm);
      if (norm === focusedPath()) inlineBlame?.handleCursor(norm, cursorLine());
    }

    function flush() {
      timer = null;
      firstScheduledAt = 0;
      const paths = [...pendingPaths];
      pendingPaths.clear();
      for (const path of paths) void recompute(path);
    }

    function schedule(path) {
      if (fence.isDisposed() || !setTimeoutFn) {
        return;
      }
      const norm = String(path || '') || (editorHost ? editorHost.getActivePath() : '');
      if (norm) pendingPaths.add(norm);
      const now = nowFn();
      if (firstScheduledAt === 0) {
        firstScheduledAt = now;
      }
      if (timer && clearTimeoutFn) {
        clearTimeoutFn(timer);
      }
      // Cap the delay so the timer never extends past maxWaitMs from the burst's
      // first schedule(): once the window is exhausted the recompute fires now.
      const elapsed = now - firstScheduledAt;
      const delay = elapsed >= maxWaitMs ? 0 : Math.min(debounceMs, maxWaitMs - elapsed);
      timer = setTimeoutFn(flush, delay);
    }

    // A git refresh (commit / branch switch / discard / root switch) can move HEAD for
    // ANY file, so the whole cache is dropped and an open peek closes. Every visible
    // editor recomputes now; a backgrounded model loses its bars at once (they would
    // show a diff vs the old HEAD) and recomputes on its next activation.
    function refreshActive() {
      headCacheGate.bump();
      headCache.clear();
      inFlightHead.clear();
      blockMemos.clear();
      nonRepo = false;
      hunkPeek?.close();
      inlineBlame?.invalidate();
      const shown = visiblePaths();
      for (const path of [...decorated]) if (!shown.includes(path)) setDecorations(path, []);
      for (const path of shown) schedule(path);
    }

    function handleActiveFileChanged(event) {
      const detailPath = event && event.detail && event.detail.path;
      hunkPeek?.close();
      inlineBlame?.clear();
      schedule(detailPath || (editorHost ? editorHost.getActivePath() : ''));
    }

    // Go to Next / Previous Change (wraps), from the cursor line of the focused editor.
    // Deletion markers clamped to one line count once.
    function goToChange(direction) {
      const active = focusedPath();
      const memo = getChangeBlocks(active);
      if (!memo || !memo.blocks.length) return false;
      const line = cursorLine();
      const anchors = [...new Set(memo.blocks.map((block) => block.anchorLine))];
      const target = direction < 0
        ? ([...anchors].reverse().find((anchor) => anchor < line) ?? anchors[anchors.length - 1])
        : (anchors.find((anchor) => anchor > line) ?? anchors[0]);
      editorHost.revealPosition?.(active, target, 1);
      return true;
    }

    if (windowRef && typeof windowRef.addEventListener === 'function') {
      windowRef.addEventListener('ide:active-file-changed', handleActiveFileChanged);
    }

    return {
      schedule,
      refreshActive,
      resetForRoot: refreshActive,
      recompute,
      getChangeBlocks,
      headLineAt,
      goToChange,
      hunkPeek,
      inlineBlame,
      dispose() {
        headCacheGate.bump();
        fence.dispose();
        hunkPeek?.dispose();
        inlineBlame?.dispose();
        blockMemos.clear();
        inFlightHead.clear();
        decorated.clear();
        appliedSignatures.clear();
        pendingPaths.clear();
        for (const editor of [...hookedEditors.keys()]) releaseEditor(editor);
        if (timer && clearTimeoutFn) {
          clearTimeoutFn(timer);
        }
        timer = null;
        firstScheduledAt = 0;
        headCache.clear();
        if (windowRef && typeof windowRef.removeEventListener === 'function') {
          windowRef.removeEventListener('ide:active-file-changed', handleActiveFileChanged);
        }
      },
    };
  }

  return {
    createIdeGutterDecorations,
    blocksToDecorations,
    computeGutterDecorations,
    GUTTER_CLASS,
  };
});
