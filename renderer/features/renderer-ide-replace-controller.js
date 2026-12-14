/* renderer/features/renderer-ide-replace-controller.js - orchestration, state,
 * and file-I/O layer for the Workspace IDE find-and-replace feature.
 *
 * This module owns NO DOM markup. It drives the regex find (across all
 * workspace files), computes preview "after" text, and performs the actual
 * replacements (single match / whole file / all results) with byte-exact,
 * EOL-preserving writes and a single-level undo. All pure text logic is
 * delegated to renderer-ide-replace-text-utils; all rendering is delegated to
 * injected callbacks (renderSearchPanel / renderTabs / requestFindRefresh).
 *
 * Find/replace state lives on the runtime ide.search slice (never persisted),
 * extending the { query, results, busy } shape the search panel renders with
 * replace-specific fields (replaceText, caseSensitive, useRegex, replacing,
 * replaceSummary, replaceError, lastReplace, canUndo).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeReplaceController = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) {
      return globalRef[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  const textUtils = resolveModule('rendererIdeReplaceTextUtils', './renderer-ide-replace-text-utils');
  const journalUtils = resolveModule('rendererIdeReplaceJournal', './renderer-ide-replace-journal');
  const searchFilters = resolveModule('rendererIdeSearchFilters', '../../shared/renderer-ide-search-filters');
  const evaluatorsUtils = resolveModule('rendererIdeReplaceRegexEvaluators', './renderer-ide-replace-regex-evaluators');
  const { regexErrorText } = evaluatorsUtils;
  const regexFindUtils = resolveModule('rendererIdeReplaceRegexFind', './renderer-ide-replace-regex-find');
  const filePipelineUtils = resolveModule('rendererIdeReplaceFilePipeline', './renderer-ide-replace-file-pipeline');
  // Whole word folds into a regex query (the replacement text stays literal for a literal find).
  const effectiveFind = (opts) => (typeof searchFilters.resolveEffectiveFind === 'function'
    ? searchFilters.resolveEffectiveFind(opts)
    : { query: String(opts.query ?? ''), replaceText: String(opts.replaceText ?? ''), useRegex: opts.useRegex === true });

  function unique(arr) {
    return [...new Set(arr)];
  }
  function createIdeReplaceController(deps) {
    const getIde = typeof deps?.getIde === 'function' ? deps.getIde : () => ({});
    const getWorkspaceFsApi = typeof deps?.getWorkspaceFsApi === 'function'
      ? deps.getWorkspaceFsApi
      : () => null;
    const editorHost = deps?.editorHost || null;
    const getFileOperations = typeof deps?.getFileOperations === 'function'
      ? deps.getFileOperations : () => null;
    const callbacks = deps?.callbacks || {};
    const appendClientLog = typeof callbacks.appendClientLog === 'function' ? callbacks.appendClientLog : noop;
    const renderSearchPanel = typeof callbacks.renderSearchPanel === 'function' ? callbacks.renderSearchPanel : noop;
    const requestFindRefresh = typeof callbacks.requestFindRefresh === 'function' ? callbacks.requestFindRefresh : noop;
    const renderTabs = typeof callbacks.renderTabs === 'function' ? callbacks.renderTabs : noop;
    const isSaving = typeof callbacks.isSaving === 'function' ? callbacks.isSaving : noop;
    const replaceJournal = journalUtils.createIdeReplaceJournal?.({
      getIde, schedulePersist: callbacks.schedulePersist, flushPersist: callbacks.flushPersist, appendClientLog,
      showToast: callbacks.showShellErrorToast,
    }) || { open: noop, markApplied: noop, close: noop, checkRecovery: noop };
    const now = typeof deps?.now === 'function' ? deps.now : () => Date.now();

    // Module-local mirror of s.replacing so isReplacing() is a cheap field read
    // and re-entrant apply calls can be rejected without touching the slice.
    let replacingFlag = false;
    // Reusable root epoch for write-producing operations. Unlike `disposed`, a
    // root reset invalidates only work already in flight; the controller remains
    // usable for the newly committed root.
    let applyEpoch = 1;
    let applyAbortController = null;
    // Set once the owning search panel is torn down: makes any in-flight
    // replace/undo loop stop writing further files at its next iteration.
    let disposed = false;
    const evaluators = evaluatorsUtils.createIdeReplaceRegexEvaluators({
      loadRegexClientModule: deps?.loadRegexClientModule,
      regexFindEvaluator: deps?.regexFindEvaluator,
      regexReplaceEvaluator: deps?.regexReplaceEvaluator,
      isDisposed: () => disposed,
    });
    const { getRegexEvaluator } = evaluators;
    const regexFind = regexFindUtils.createIdeReplaceRegexFind({
      getReplaceState, getWorkspaceFsApi, getFileOperations, editorHost, appendClientLog, renderSearchPanel, now,
      getRegexEvaluator, cancelFindEvaluator: () => evaluators.cancelFind(),
    });
    const { runRegexFind, bumpFindSeq, cancelFindEvaluation } = regexFind;
    const filePipeline = filePipelineUtils.createIdeReplaceFilePipeline({
      getIde, getWorkspaceFsApi, getFileOperations, editorHost, callbacks, renderTabs, appendClientLog,
      getRegexEvaluator,
      getApplySignal: () => applyAbortController?.signal,
      isCancelled: (epoch) => disposed || epoch !== applyEpoch,
    });
    const {
      readFileForReplace, writeReplacedFile, refreshOpenDocument, transformFile, replaceWholeFile, resetNoBridgeToast,
    } = filePipeline;

    /* ------------------------------------------------------------------ */
    /* State helpers                                                         */
    /* ------------------------------------------------------------------ */

    function getReplaceState() {
      const ide = getIde();
      if (!ide.search || typeof ide.search !== 'object') {
        ide.search = { query: '', results: [], busy: false };
      }
      const s = ide.search;
      if (s.replaceText === undefined) s.replaceText = '';
      if (s.caseSensitive === undefined) s.caseSensitive = false;
      if (s.useRegex === undefined) s.useRegex = false;
      if (s.replacing === undefined) s.replacing = false;
      if (s.replaceSummary === undefined) s.replaceSummary = '';
      if (s.replaceError === undefined) s.replaceError = '';
      if (s.lastReplace === undefined) s.lastReplace = null;
      return s;
    }

    function isReplacing() {
      return replacingFlag;
    }

    function cancelApplyEvaluation() {
      applyAbortController?.abort();
      applyAbortController = null;
      evaluators.cancelApply();
    }

    // Bumps the find sequence so any in-flight runRegexFind is invalidated
    // before it can write stale results back to the slice. The panel calls this
    // on EVERY new search (literal or regex) so a mode switch mid-find can't let
    // an old regex scan clobber newer results — runRegexFind guards on findSeq.
    function invalidateFind() {
      bumpFindSeq();
      cancelFindEvaluation();
    }

    // Called by the owning search panel's dispose(): cancels any in-flight
    // replaceAll/undoLastReplace loop at its next iteration and invalidates any
    // in-flight regex find, so a torn-down panel can never write another file.
    function dispose() {
      disposed = true;
      bumpFindSeq();
      applyEpoch += 1;
      cancelFindEvaluation();
      cancelApplyEvaluation();
      evaluators.dispose();
      replacingFlag = false;
    }

    // Resolve the replace options from explicit opts, falling back to the slice
    // for any field the caller did not supply. query/replaceText/useRegex come back
    // EFFECTIVE (whole word folded in); rawQuery is the user's text.
    function resolveOpts(opts) {
      const s = getReplaceState();
      const o = opts || {};
      const rawQuery = o.query !== undefined ? String(o.query) : String(s.ranQuery ?? s.query ?? '');
      return {
        rawQuery,
        ...effectiveFind({
          query: rawQuery,
          replaceText: o.replaceText !== undefined ? String(o.replaceText) : String(s.replaceText ?? ''),
          useRegex: o.useRegex !== undefined ? !!o.useRegex : !!s.useRegex,
          wholeWord: o.wholeWord !== undefined ? o.wholeWord === true : s.wholeWord === true,
        }),
        caseSensitive: o.caseSensitive !== undefined ? !!o.caseSensitive : !!s.caseSensitive,
      };
    }

    /* ------------------------------------------------------------------ */
    /* Preview "after" text                                                 */
    /* ------------------------------------------------------------------ */

    function resetForRoot() {
      bumpFindSeq();
      applyEpoch += 1;
      cancelFindEvaluation();
      cancelApplyEvaluation();
      replacingFlag = false;
      const s = getReplaceState();
      s.replacing = false;
      s.replaceSummary = '';
      s.replaceError = '';
      s.lastReplace = null;
      s.canUndo = false;
      s.results = [];
      s.busy = false;
      s.error = '';
    }

    // Compute the replacement text for a single match's preview window so the
    // panel can show a before/after diff. Literal mode returns replaceText
    // verbatim; regex mode honours native replacement patterns ($1, $&, ...).
    function computeReplacementForMatch(match, { query, replaceText, useRegex, caseSensitive, wholeWord } = {}) {
      const effective = effectiveFind({ query, replaceText, useRegex, wholeWord });
      if (!effective.useRegex) return String(replaceText || '');
      return textUtils.computeRegexPreviewReplacement(match, {
        query: effective.query,
        replaceText: effective.replaceText,
        caseSensitive,
      });
    }

    /* ------------------------------------------------------------------ */
    /* Undo bookkeeping                                                      */
    /* ------------------------------------------------------------------ */

    // Records hold RAW before/after bytes (incl. original EOL) so undo is
    // byte-exact. Single-level: a new replace overwrites the prior undo entry.
    function recordUndo(records) {
      const s = getReplaceState();
      s.lastReplace = { records };
      s.canUndo = true;
    }

    /* ------------------------------------------------------------------ */
    /* Summary string                                                       */
    /* ------------------------------------------------------------------ */

    function buildSummaryString({ filesChanged = 0, occurrences = 0, conflicts = 0, failures = [], limitHit = false } = {}) {
      let text = occurrences
        ? (filesChanged === 1 ? jtn('ide.replace.replacedOccurrencesOneFile', occurrences, { occurrences, filesChanged }, 'Replaced {occurrences} occurrence in {filesChanged} file', 'Replaced {occurrences} occurrences in {filesChanged} file') : jtn('ide.replace.replacedOccurrencesFiles', occurrences, { occurrences, filesChanged }, 'Replaced {occurrences} occurrence in {filesChanged} files', 'Replaced {occurrences} occurrences in {filesChanged} files'))
        : jt('ide.replace.noOccurrencesReplaced', 'No occurrences replaced.');
      if (conflicts) {
        text += jt('ide.replace.skippedChangedOnDisk', '; {count} skipped (changed on disk)', { count: conflicts });
      }
      if (failures.length) {
        text += '; ' + failures.length + ' skipped (unavailable)';
      }
      if (limitHit) {
        text += jt('ide.replace.resultsCapped', '; results were capped — re-run to cover all files');
      }
      return text;
    }

    /* ------------------------------------------------------------------ */
    /* Apply lifecycle guard                                                 */
    /* ------------------------------------------------------------------ */

    // Shared enter/exit for every apply entry point: rejects re-entry and
    // active saves, mirrors the replacing flag onto the slice, and renders the
    // panel on both transitions so the UI shows the busy state.
    function beginApply() {
      const epoch = applyEpoch;
      cancelApplyEvaluation();
      applyAbortController = new AbortController();
      resetNoBridgeToast();
      replacingFlag = true;
      const s = getReplaceState();
      s.replacing = true;
      // Every apply starts from a clean error slate so a stale replaceError
      // (which the panel renders ahead of the summary) can't mask this outcome.
      s.replaceError = '';
      renderSearchPanel();
      return epoch;
    }

    function endApply(epoch) {
      if (epoch !== applyEpoch) return;
      applyAbortController = null;
      replacingFlag = false;
      const s = getReplaceState();
      s.replacing = false;
      renderSearchPanel();
    }

    // Shared apply prologue: refuses after teardown, during another apply or a
    // save, and without a query. Returns { resolved } or { result } to return.
    function guardApply(opts) {
      if (disposed || isReplacing() || isSaving()) return { result: { skipped: true } };
      const resolved = resolveOpts(opts);
      if (resolved.rawQuery === '') {
        const message = jt('ide.replace.enterSearchTerm', 'Enter a search term');
        getReplaceState().replaceError = message;
        return { result: { error: message } };
      }
      return { resolved };
    }

    // `opts.expectedPreview` (the result row's preview) pins the occurrence:
    // search coordinates come from disk, the buffer may be dirty.
    async function replaceMatch(path, line, column, opts) {
      const { resolved, result } = guardApply(opts);
      if (result) return result;
      const epoch = beginApply();
      try {
        const s = getReplaceState();
        let f;
        try {
          f = await readFileForReplace(path);
        } catch (err) {
          s.replaceSummary = jt('ide.replace.fileUnavailable', 'Replace failed; file unavailable.');
          appendClientLog('WARN', 'ide.replace_read_failed', {
            path,
            message: String(err?.message || err || ''),
          });
          return { error: 'read_failed' };
        }
        if (disposed || epoch !== applyEpoch) return { cancelled: true };
        const expectedPreview = opts?.expectedPreview && typeof opts.expectedPreview === 'object' ? opts.expectedPreview : null;
        const { transformed, failure } = await transformFile(f, resolved, { line, column, expectedPreview });
        if (failure === 'cancelled') return { cancelled: true };
        if (failure) {
          s.replaceError = regexErrorText(failure);
          return { error: failure };
        }
        if (disposed || epoch !== applyEpoch) return { cancelled: true };
        const { newRaw, ok } = transformed || { newRaw: f.raw, ok: false };
        if (!ok) {
          s.replaceSummary = jt('ide.replace.matchPositionChanged', 'Match position changed; not replaced.');
          return { occurrences: 0 };
        }
        const w = await writeReplacedFile(path, newRaw, f);
        if (disposed || epoch !== applyEpoch) return { cancelled: true };
        if (!w.ok) {
          s.replaceSummary = w.conflict
            ? jt('ide.replace.fileChangedOnDisk', 'Not replaced; file changed on disk.')
            : jt('ide.replace.replaceFailed', 'Replace failed.');
          return { error: w.conflict ? 'conflict' : 'write_failed', conflict: !!w.conflict };
        }
        if (f.open) {
          await refreshOpenDocument(path, newRaw, w, f.eol);
          if (disposed || epoch !== applyEpoch) return { cancelled: true };
        }
        recordUndo([{
          path,
          beforeContent: f.raw,
          afterContent: newRaw,
        }]);
        s.replaceSummary = buildSummaryString({ filesChanged: 1, occurrences: 1 });
        requestFindRefresh();
        return { filesChanged: 1, occurrences: 1 };
      } finally {
        endApply(epoch);
      }
    }

    async function replaceInFile(path, opts) {
      const { resolved, result } = guardApply(opts);
      if (result) return result;
      const epoch = beginApply();
      try {
        const s = getReplaceState();
        const res = await replaceWholeFile(path, resolved, epoch);
        if (res.outcome === 'cancelled') return { cancelled: true };
        if (res.outcome === 'read_failed') {
          s.replaceSummary = jt('ide.replace.fileUnavailable', 'Replace failed; file unavailable.');
          appendClientLog('WARN', 'ide.replace_read_failed', {
            path,
            message: String(res.error?.message || res.error || ''),
          });
          return { error: 'read_failed' };
        }
        if (res.outcome === 'regex_timeout' || res.outcome === 'regex_unavailable') {
          s.replaceError = regexErrorText(res.outcome);
          s.replaceSummary = jt('ide.replace.noFilesChanged', 'No files were changed.');
          appendClientLog('WARN', 'ide.replace_regex_evaluation_failed', { reason: res.outcome });
          return { error: res.outcome };
        }
        if (res.outcome === 'none') {
          s.replaceSummary = jt('ide.replace.noOccurrencesReplaced', 'No occurrences replaced.');
          return { occurrences: 0 };
        }
        if (res.outcome === 'conflict' || res.outcome === 'write_failed') {
          s.replaceSummary = res.outcome === 'conflict'
            ? jt('ide.replace.fileChangedOnDisk', 'Not replaced; file changed on disk.')
            : jt('ide.replace.replaceFailed', 'Replace failed.');
          return { error: res.outcome, conflict: res.outcome === 'conflict' };
        }
        recordUndo([res.record]);
        s.replaceSummary = buildSummaryString({ filesChanged: 1, occurrences: res.count });
        requestFindRefresh();
        return { filesChanged: 1, occurrences: res.count };
      } finally {
        endApply(epoch);
      }
    }

    async function replaceAll(opts) {
      // A torn-down panel/controller must not start a new replace loop.
      const { resolved, result } = guardApply(opts);
      if (result) return result;
      const s = getReplaceState();
      const epoch = beginApply();
      let journalToken = null;
      try {
        const paths = unique(getReplaceState().results.map((r) => r.path));
        journalToken = await replaceJournal.open({ query: resolved.rawQuery, total: paths.length });
        const records = [];
        let filesChanged = 0;
        let occurrences = 0;
        let conflicts = 0;
        let regexFailure = '';
        const failures = [];

        for (const path of paths) {
          // Cancellation barrier: stop before touching the next file once
          // dispose() has fired mid-loop. Already-written files stay written
          // (a partial replace is a committed, coherent disk state) and the
          // post-loop recordUndo below still covers them.
          if (disposed || epoch !== applyEpoch) break;
          const res = await replaceWholeFile(path, resolved, epoch);
          if (res.outcome === 'replaced' || res.committed) await replaceJournal.markApplied(journalToken, path);
          if (res.outcome === 'cancelled') {
            if (res.committed) {
              records.push(res.record);
              filesChanged += 1;
              occurrences += res.count;
            }
            break;
          }
          if (res.outcome === 'read_failed' || res.outcome === 'write_failed') {
            failures.push(path);
            continue;
          }
          if (res.outcome === 'regex_timeout' || res.outcome === 'regex_unavailable') {
            regexFailure = res.outcome;
            break;
          }
          if (res.outcome === 'conflict') {
            conflicts++;
            continue;
          }
          if (res.outcome === 'none') {
            continue;
          }
          records.push(res.record);
          filesChanged++;
          occurrences += res.count;
        }

        if (records.length && (disposed || epoch === applyEpoch)) {
          recordUndo(records);
        }
        if (disposed || epoch !== applyEpoch) {
          appendClientLog('INFO', 'ide.replace_all_cancelled', { filesChanged, occurrences });
          return { filesChanged, occurrences, conflicts, failures, cancelled: true };
        }
        if (regexFailure) {
          s.replaceError = regexErrorText(regexFailure);
          s.replaceSummary = records.length
            ? jtn('ide.replace.stoppedAfterFileCount', filesChanged, { count: filesChanged }, 'Replace stopped after {count} file; completed changes can be undone.', 'Replace stopped after {count} files; completed changes can be undone.')
            : jt('ide.replace.noFilesChanged', 'No files were changed.');
          appendClientLog('WARN', 'ide.replace_regex_evaluation_failed', {
            reason: regexFailure,
            files_changed: filesChanged,
          });
          return {
            filesChanged,
            occurrences,
            conflicts,
            failures,
            error: regexFailure,
            partial: records.length > 0,
          };
        }
        s.replaceSummary = buildSummaryString({
          filesChanged,
          occurrences,
          conflicts,
          failures,
          limitHit: s.limitHit,
        });
        requestFindRefresh();
        return { filesChanged, occurrences, conflicts, failures };
      } finally {
        replaceJournal.close(journalToken);
        endApply(epoch);
      }
    }

    /* ------------------------------------------------------------------ */
    /* Undo                                                                  */
    /* ------------------------------------------------------------------ */

    async function undoLastReplace() {
      const s = getReplaceState();
      if (!s.lastReplace?.records?.length) {
        s.replaceSummary = jt('ide.replace.nothingToUndo', 'Nothing to undo.');
        renderSearchPanel();
        return { note: 'nothing' };
      }
      // A torn-down panel/controller must not start a new undo loop.
      if (disposed) {
        return { skipped: true };
      }
      if (isReplacing() || isSaving()) {
        return { skipped: true };
      }
      const epoch = beginApply();
      try {
        let restored = 0;
        let conflicts = 0;
        const failures = [];
        for (const rec of s.lastReplace.records) {
          // Cancellation barrier: stop restoring further files once dispose()
          // has fired mid-loop, mirroring replaceAll's guard.
          if (disposed || epoch !== applyEpoch) break;
          let f;
          try {
            f = await readFileForReplace(rec.path);
          } catch (_error) {
            failures.push(rec.path);
            continue;
          }
          if (disposed || epoch !== applyEpoch) break;
          // Only undo if the file still holds exactly what our replace wrote
          // (byte-exact, an EOL-only external rewrite counts as changed); if it
          // changed since, don't clobber the newer edit.
          if (f.raw !== rec.afterContent) {
            conflicts++;
            continue;
          }
          const w = await writeReplacedFile(rec.path, rec.beforeContent, f);
          if (!w.ok) {
            conflicts++;
            continue;
          }
          restored++;
          if (disposed || epoch !== applyEpoch) break;
          if (editorHost?.hasDocument?.(rec.path)) {
            await refreshOpenDocument(rec.path, rec.beforeContent, w, textUtils.detectEol(rec.beforeContent));
            if (disposed || epoch !== applyEpoch) break;
          }
        }
        if (disposed || epoch !== applyEpoch) {
          // Torn down mid-undo: the 'restored' files are back to beforeContent, the
          // rest still hold afterContent. Keep s.lastReplace intact so a re-opened
          // panel can finish the undo — already-restored records fall through the
          // conflict check above and are skipped on the re-run. Mirrors replaceAll's
          // ide.replace_all_cancelled cancel path.
          appendClientLog('INFO', 'ide.undo_replace_cancelled', { restored, conflicts });
          return { restored, conflicts, failures, cancelled: true };
        }
        s.lastReplace = null;
        s.canUndo = false;
        s.replaceSummary = jt('ide.replace.undoFiles', 'Undid replace in {count} file(s)', { count: restored })
          + (conflicts ? jt('ide.replace.skippedChangedSince', '; {count} skipped (changed since)', { count: conflicts }) : '');
        requestFindRefresh();
        return { restored, conflicts, failures };
      } finally {
        endApply(epoch);
      }
    }

    return {
      runRegexFind,
      computeReplacementForMatch,
      replaceMatch,
      replaceInFile,
      replaceAll,
      undoLastReplace,
      isReplacing,
      checkRecovery: replaceJournal.checkRecovery,
      invalidateFind,
      resetForRoot,
      dispose,
    };
  }

  return { createIdeReplaceController };
});
