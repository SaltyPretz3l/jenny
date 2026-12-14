/* renderer/features/renderer-ide-replace-regex-find.js - the client-side regex find of the Workspace
 * IDE find-and-replace: budgeted workspace scan through the regex worker, filling the search
 * slice. Split from renderer-ide-replace-controller.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeReplaceRegexFind = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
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
  const searchFilters = resolveModule('rendererIdeSearchFilters', '../../shared/renderer-ide-search-filters');

  // Cap regex find work so a runaway pattern over a large tree cannot stall the
  // renderer: at most this many match rows, and at most this many bytes read.
  const MAX_REGEX_RESULTS = 500;
  const MAX_REGEX_BYTES = 8 * 1024 * 1024;
  const MAX_REGEX_FILES = 2_000;
  const MAX_REGEX_DURATION_MS = 2_000;
  const REGEX_FIND_DEADLINE_MS = 750;

  // Extensions we never attempt to scan/replace — treated as binary and
  // skipped (returns null content). Keeps the regex find off image/font/binary
  // blobs that would never contain meaningful text matches.
  const BINARY_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf', 'zip', 'gz', 'exe',
    'dll', 'wasm', 'woff', 'woff2', 'ttf', 'otf', 'mp4', 'mp3', 'wav',
  ]);

  const byteLengthOf = (text) => (typeof textUtils.byteLengthUtf8 === 'function' ? textUtils.byteLengthUtf8(text) : String(text || '').length); // JCA-010: MAX_REGEX_BYTES is declared in encoded bytes; canonical counter in text-utils

  function extensionOf(path) {
    const name = String(path || '');
    const dot = name.lastIndexOf('.');
    if (dot === -1 || dot === name.length - 1) {
      return '';
    }
    return name.slice(dot + 1).toLowerCase();
  }

  function createIdeReplaceRegexFind(deps) {
    const {
      getReplaceState, getWorkspaceFsApi, getFileOperations, editorHost, appendClientLog, renderSearchPanel, now,
      getRegexEvaluator, cancelFindEvaluator,
    } = deps;
    // Monotonic find sequence: stale awaits compare seq !== findSeq and bail so
    // a slow listing/read from an old query never clobbers newer results.
    let findSeq = 0;
    let findAbortController = null;

    function cancelFindEvaluation() {
      findAbortController?.abort();
      findAbortController = null;
      cancelFindEvaluator();
    }

    // Read a file's text for the find scan: prefer the live (possibly unsaved)
    // editor buffer when the file is open, else read from disk. Binary
    // extensions and read failures return null (caller skips them).
    async function getFileContentForScan(path, api) {
      if (BINARY_EXTENSIONS.has(extensionOf(path))) {
        return null;
      }
      if (editorHost?.hasDocument?.(path) && editorHost.getDocumentKind?.(path) === 'file') {
        return editorHost.getValue?.(path);
      }
      try {
        const operations = getFileOperations();
        return operations
          ? (await operations.readForMutation(path))?.content ?? null
          : (await api.readFile({ path }))?.content ?? null;
      } catch (_error) {
        return null;
      }
    }

    async function runRegexFind({ query, caseSensitive, scope, wholeWord, include, exclude } = {}) {
      const s = getReplaceState();
      const q = String(query || '');
      if (q === '') {
        s.results = []; s.error = ''; s.fileCount = 0; s.limitHit = false; s.ranQuery = ''; s.busy = false;
        renderSearchPanel();
        return { results: [], fileCount: 0, limitHit: false };
      }

      try {
        textUtils.buildFindRegex(q, { caseSensitive, multiline: true, global: true });
      } catch (_error) {
        s.results = [];
        s.busy = false;
        s.error = jt('ide.replace.invalidRegularExpression', 'Invalid regular expression');
        renderSearchPanel();
        return { results: [], fileCount: 0, limitHit: false };
      }

      const api = getWorkspaceFsApi();
      if (!api?.listAllFiles || (!getFileOperations() && !api?.readFile)) {
        s.error = jt('ide.replace.searchUnavailable', 'Workspace search is unavailable in this shell mode.');
        renderSearchPanel();
        return { results: [], fileCount: 0, limitHit: false };
      }

      cancelFindEvaluation();
      const seq = ++findSeq;
      const abortController = new AbortController();
      findAbortController = abortController;
      s.busy = true;
      s.error = '';
      renderSearchPanel();

      try {
        const listing = await api.listAllFiles();
        if (seq !== findSeq) return { results: [], fileCount: 0, limitHit: false };
        const allFiles = listing?.files || [];
        // Find-in-Folder scope: keep only paths under the scoped dir. listAllFiles
        // returns forward-slash, root-relative paths. Strip any trailing slash first
        // so a scope like 'src/' matches the backend's literal filter (searchWorkspaceFiles
        // strips identically); the exact-or-prefix compare then needs no other
        // normalization. Empty scope = whole workspace.
        const scopeDir = String(scope || '').replace(/\/+$/, '');
        const scoped = scopeDir ? allFiles.filter((f) => f === scopeDir || f.startsWith(`${scopeDir}/`)) : allFiles;
        // Include/exclude globs test the root-relative path (same rules as the main-side literal search).
        const pathFilter = searchFilters.createSearchPathFilter?.({
          include: searchFilters.sanitizeGlobList(include), exclude: searchFilters.sanitizeGlobList(exclude),
        });
        const files = pathFilter?.active ? scoped.filter((f) => pathFilter.acceptsFile(f)) : scoped;
        // s.ranQuery stays the user's text (the panel compares it to the query); only the worker sees the wrapped source.
        const findQuery = wholeWord === true && searchFilters.wholeWordSource ? searchFilters.wholeWordSource(q) : q;
        const results = [];
        const matched = new Set();
        let bytes = 0;
        let limitHit = listing?.truncated === true;
        let filesEvaluated = 0;
        let partialReason = '';
        const startedAt = now();

        for (const file of files) {
          if (results.length >= MAX_REGEX_RESULTS || bytes >= MAX_REGEX_BYTES
            || filesEvaluated >= MAX_REGEX_FILES) {
            limitHit = true;
            partialReason = 'regex_budget';
            break;
          }
          if (now() - startedAt >= MAX_REGEX_DURATION_MS) {
            limitHit = true;
            partialReason = 'regex_budget';
            break;
          }
          const content = await getFileContentForScan(file, api);
          if (seq !== findSeq) return { results: [], fileCount: 0, limitHit: false };
          if (content === null) continue;
          // Refuse a file whose UTF-8 size would exceed the remaining budget before sending it to the regex worker.
          const contentBytes = byteLengthOf(content);
          if (bytes + contentBytes > MAX_REGEX_BYTES) { limitHit = true; partialReason = 'regex_budget'; break; }
          bytes += contentBytes;
          let evaluated;
          try {
            const evaluator = await getRegexEvaluator('find');
            evaluated = await evaluator.evaluate({
              op: 'find',
              path: file,
              text: content,
              query: findQuery,
              caseSensitive: caseSensitive === true,
              maxResults: MAX_REGEX_RESULTS - results.length,
            }, {
              signal: abortController.signal,
              deadlineMs: REGEX_FIND_DEADLINE_MS,
            });
          } catch (error) {
            if (seq !== findSeq || error?.code === 'REGEX_CANCELLED') {
              return { results: [], fileCount: 0, limitHit: false };
            }
            partialReason = error?.code === 'REGEX_TIMEOUT'
              ? 'regex_timeout'
              : 'regex_unavailable';
            s.error = partialReason === 'regex_timeout'
              ? jt('ide.replace.regexTimedOutPartial', 'Regular expression timed out; partial results shown.')
              : jt('ide.replace.regexEvaluationUnavailable', 'Regex evaluation is unavailable.');
            limitHit = true;
            appendClientLog('WARN', 'ide.replace_regex_evaluation_failed', {
              reason: String(error?.code || 'REGEX_EVALUATION_FAILED').slice(0, 64),
            });
            break;
          }
          filesEvaluated += 1;
          const fileResults = Array.isArray(evaluated?.results) ? evaluated.results : [];
          results.push(...fileResults.slice(0, MAX_REGEX_RESULTS - results.length));
          if (evaluated?.matched === true || fileResults.length > 0) matched.add(file);
          if (evaluated?.limitHit === true || results.length >= MAX_REGEX_RESULTS) {
            limitHit = true;
            partialReason = 'regex_budget';
          }
        }

        if (seq !== findSeq) return { results: [], fileCount: 0, limitHit: false };
        s.results = results;
        s.fileCount = matched.size;
        s.limitHit = limitHit || results.length >= MAX_REGEX_RESULTS;
        s.ranQuery = q;
        if (!partialReason) s.error = '';
        return {
          results: s.results,
          fileCount: s.fileCount,
          limitHit: s.limitHit,
          partial: partialReason !== '',
          reason: partialReason || undefined,
        };
      } catch (err) {
        if (seq !== findSeq) return { results: [], fileCount: 0, limitHit: false };
        s.results = [];
        s.error = jt('ide.replace.searchFailed', 'Search failed.');
        appendClientLog('WARN', 'ide.replace_find_failed', {
          message: String(err?.message || err || ''),
        });
        return { results: [], fileCount: 0, limitHit: false };
      } finally {
        if (findAbortController === abortController) findAbortController = null;
        if (seq === findSeq) {
          s.busy = false;
          renderSearchPanel();
        }
      }
    }

    return {
      runRegexFind,
      cancelFindEvaluation,
      bumpFindSeq() { findSeq += 1; },
    };
  }

  return { createIdeReplaceRegexFind };
});
