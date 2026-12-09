/* renderer/features/renderer-ide-quick-open-symbols.js - the Quick Open "#" mode (row 224 C13):
 * project-wide symbol search through workspace/symbol on every ready language server.
 *
 * Owns the whole search round: the 150 ms debounce, one request per ready server (each with its
 * own requestId), cancelling every request still waiting when the query changes or the picker
 * closes, the interleaved 200-row merge, and the status strings. renderer-ide-quick-open.js
 * calls in through the factory below, and also takes the "@" mode's pure helpers from here (the
 * worker call for a TS/JS navigation tree, row conversions, the symbol row markup). The host's
 * `status(html)` wrapper, `refresh` and timers are passed in, so the factory holds no picker
 * state. The pure conversions of a server's answer live in renderer-ide-lsp-symbols.js (read
 * lazily through deps.lspSymbols). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeQuickOpenSymbols = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const MAX_HASH_RESULTS = 200; // "#" rows shown after the servers' answers are merged
  const HASH_DEBOUNCE_MS = 150;

  // NOTE: this duplicates ~12 lines from symbol-nav.js navTreeForModel
  // (renderer-ide-symbol-nav.js:271-291), and the offset->position enrich loop
  // in fetchActiveSymbols similarly mirrors symbolsForModel (:457-491). The live
  // symbolNav INSTANCE and those two methods are not exported, and calling the
  // instance would force a controller wire - so we reconstruct the worker call
  // inline to stay controller-free. A later refactor could promote both to
  // shared pure exports on window.rendererIdeSymbolNav (that change edits
  // symbol-nav, still NOT the controller).
  async function navigationTreeFor(monaco, model) {
    if (!monaco || !model || (model.isDisposed && model.isDisposed())) {
      return null;
    }
    const namespace = monaco.languages && monaco.languages.typescript;
    if (!namespace) {
      return null;
    }
    const lang = model.getLanguageId ? model.getLanguageId() : '';
    const getWorker = lang === 'javascript'
      ? (namespace.getJavaScriptWorker && await namespace.getJavaScriptWorker())
      : (namespace.getTypeScriptWorker && await namespace.getTypeScriptWorker());
    if (typeof getWorker !== 'function') {
      return null;
    }
    const client = await getWorker(model.uri);
    if (!client || typeof client.getNavigationTree !== 'function') {
      return null;
    }
    return client.getNavigationTree(model.uri.toString());
  }


  // The active file's rows from a ready server's documentSymbol answer (helper = renderer-ide-lsp-symbols).
  function serverSymbolRows(helper, answer, path) {
    return helper.flattenDocumentSymbols(answer, path).map((sym) => ({
      name: sym.name, kind: sym.kind, container: sym.container, path, lineNumber: sym.line, column: sym.column,
    }));
  }

  // The worker's navigation tree as rows, offsets turned into 1-based positions on the model.
  function treeSymbolRows(tree, model, path, symbolNav) {
    const flat = tree && typeof symbolNav.flattenNavigationTree === 'function'
      ? symbolNav.flattenNavigationTree(tree, true, '', [])
      : [];
    return flat.map((sym) => {
      let position = { lineNumber: 1, column: 1 };
      try {
        position = model.getPositionAt(sym.offset) || position;
      } catch (_error) {
        /* keep the 1:1 fallback */
      }
      return {
        name: sym.name,
        kind: sym.kind,
        container: sym.container,
        path,
        lineNumber: position.lineNumber,
        column: position.column,
      };
    });
  }

  // One symbol row (`rowClass`: the host's row classes, selection included). Carries the SAME
  // data-ide-quick-open-path the file rows use (so the overlay's rowSelector still matches clicks)
  // plus the symbol's 1-based line/col on the dataset, mirroring symbol-nav's row shape.
  // The leading kind chip reuses the Ctrl+T `.ide-symbol-open-kind` style.
  function symbolRowMarkup(row, selected, { escapeHtml, highlightRanges, rowClass }) {
    const highlight = typeof highlightRanges === 'function'
      ? highlightRanges(row.name, row.ranges, escapeHtml)
      : escapeHtml(row.name);
    const detail = row.container ? `${row.container} · ${row.path}` : row.path;
    return `<div class="${rowClass}"`
      + ` role="option" aria-selected="${selected ? 'true' : 'false'}"`
      + ` data-ide-quick-open-path="${escapeHtml(row.path)}"`
      + ` data-ide-quick-open-line="${escapeHtml(String(row.lineNumber))}"`
      + ` data-ide-quick-open-col="${escapeHtml(String(row.column))}"`
      + ` title="${escapeHtml(`${row.name} - ${row.path}:${row.lineNumber}`)}">`
      + `<span class="ide-symbol-open-kind">${escapeHtml(row.kindLabel || '')}</span>`
      + `<span class="ide-picker-name ide-quick-open-name">${highlight}</span>`
      + `<span class="ide-picker-path ide-quick-open-symbol-detail">${escapeHtml(detail)}</span>`
      + '</div>';
  }

  function languageName(language) {
    switch (language) {
      case 'cpp': return jt('ide.quickOpen.symbols.language.cpp', 'C and C++');
      case 'python': return jt('ide.quickOpen.symbols.language.python', 'Python');
      case 'typescript': return jt('ide.quickOpen.symbols.language.typescript', 'TypeScript');
      case 'rust': return jt('ide.quickOpen.symbols.language.rust', 'Rust');
      default: return String(language);
    }
  }

  function joinNames(names) {
    return names.length < 2
      ? (names[0] || '')
      : jt('ide.quickOpen.symbols.joinAnd', '{list} and {last}', { list: names.slice(0, -1).join(', '), last: names[names.length - 1] });
  }

  function symbolKindText(word) {
    switch (word) {
      case 'function': return jt('ide.quickOpen.symbols.kind.function', 'Function');
      case 'method': return jt('ide.quickOpen.symbols.kind.method', 'Method');
      case 'class': return jt('ide.quickOpen.symbols.kind.class', 'Class');
      case 'variable': return jt('ide.quickOpen.symbols.kind.variable', 'Variable');
      case 'field': return jt('ide.quickOpen.symbols.kind.field', 'Field');
      case 'constant': return jt('ide.quickOpen.symbols.kind.constant', 'Constant');
      case 'interface': return jt('ide.quickOpen.symbols.kind.interface', 'Interface');
      case 'enum': return jt('ide.quickOpen.symbols.kind.enum', 'Enum');
      case 'module': return jt('ide.quickOpen.symbols.kind.module', 'Module');
      case 'struct': return jt('ide.quickOpen.symbols.kind.struct', 'Struct');
      case 'property': return jt('ide.quickOpen.symbols.kind.property', 'Property');
      case 'constructor': return jt('ide.quickOpen.symbols.kind.constructor', 'Constructor');
      default: return jt('ide.quickOpen.symbols.kind.symbol', 'Symbol');
    }
  }

  // The servers' rows interleaved (so one chatty server cannot push the others past the cap).
  function mergeHashRows(round) {
    const lists = round.languages.map((language) => round.byLanguage.get(language)).filter(Boolean);
    const merged = [];
    for (let index = 0; merged.length < MAX_HASH_RESULTS && lists.some((list) => index < list.length); index += 1) {
      for (const list of lists) {
        if (index < list.length && merged.length < MAX_HASH_RESULTS) merged.push(list[index]);
      }
    }
    return merged;
  }

  function hashSummary(round) {
    const answered = round.languages.filter((language) => round.byLanguage.has(language));
    const slow = joinNames(round.languages.filter((language) => round.timedOut.has(language)).map(languageName));
    if (!answered.length) {
      return slow
        ? jt('ide.quickOpen.symbols.allTimedOut', '{language} took too long.', { language: slow })
        : jt('ide.quickOpen.symbols.failed', 'Could not search the language servers.');
    }
    const servers = joinNames(answered.map(languageName));
    const count = round.rows.length;
    const text = count === 1
      ? jt('ide.quickOpen.symbols.countOne', '1 symbol from {servers} · @ for this file only', { servers })
      : jt('ide.quickOpen.symbols.count', '{n} symbols from {servers} · @ for this file only', { n: count, servers });
    return slow
      ? `${text} · ${jt('ide.quickOpen.symbols.tookTooLong', '{language} took too long; showing the others', { language: slow })}`
      : text;
  }

  // deps: { lspSymbols: () => module, status: (text) => html, refresh: () => void, setTimeoutFn, clearTimeoutFn }
  function createQuickOpenSymbolSearch(deps) {
    const lspSymbols = deps.lspSymbols;
    const status = deps.status;
    const refresh = deps.refresh;
    const { setTimeoutFn, clearTimeoutFn } = deps;

    // The running search:
    //   { text, state: empty | noServer | searching | done, timer, languages, requests: [{ language, id, settled }],
    //     byLanguage: Map(language -> rows), timedOut: Set(language), rows }
    let hashRound = null;
    let hashSeq = 0;

    function lspBridge() { return lspSymbols().getBridge?.() || null; }

    // "#" is a symbol search only while the language-server bridge exists; without it the
    // query stays an ordinary file search, exactly as before.
    function isHashQuery(query) { return typeof query === 'string' && query.startsWith('#') && Boolean(lspBridge()); }

    function readyServerLanguages() {
      try {
        const list = lspBridge()?.readyLanguages?.();
        return Array.isArray(list) ? list.filter((language) => typeof language === 'string') : [];
      } catch (_error) {
        return [];
      }
    }

    // Stop the running search: its debounce timer and every request still waiting on a server.
    function cancel() {
      const round = hashRound;
      hashRound = null;
      if (!round) return;
      if (round.timer != null) clearTimeoutFn(round.timer);
      round.timer = null;
      const bridge = lspBridge();
      for (const request of round.requests) {
        if (request.settled) continue;
        try { bridge?.cancel?.(request.id); } catch (_error) { /* cancelling is best-effort */ }
      }
    }

    function settleRequest(round, request, answer) {
      request.settled = true;
      if (hashRound !== round) return; // a newer keystroke, or the picker closed: this answer is stale
      if (answer && answer.ok === true) {
        round.byLanguage.set(request.language, lspSymbols().workspaceSymbolRows(answer.result).map((row) => ({
          name: row.name, ranges: [], kind: row.kindWord, kindLabel: symbolKindText(row.kindWord),
          container: row.container, path: row.path, lineNumber: row.lineNumber, column: row.column,
        })));
      } else if (answer && answer.code === 'timeout') {
        round.timedOut.add(request.language);
      }
      round.rows = mergeHashRows(round);
      if (round.requests.every((entry) => entry.settled)) round.state = 'done';
      refresh();
    }

    function startRound(round) {
      round.timer = null;
      if (hashRound !== round) return;
      const bridge = lspBridge();
      const languages = bridge ? readyServerLanguages() : [];
      if (!languages.length) {
        round.state = 'noServer';
        refresh();
        return;
      }
      round.languages = languages;
      for (const language of languages) {
        hashSeq += 1;
        const request = { language, id: `quick-open-symbols-${hashSeq}-${language}`, settled: false };
        round.requests.push(request);
        let pending;
        try {
          pending = Promise.resolve(bridge.request('workspace/symbol', { language, params: { query: round.text }, requestId: request.id }));
        } catch (error) {
          pending = Promise.reject(error);
        }
        pending.then((answer) => answer, () => null).then((answer) => settleRequest(round, request, answer));
      }
    }

    // The round for this query: a new text cancels the previous one and, after the debounce, searches again.
    function ensureRound(query) {
      const text = query.slice(1).trim();
      if (hashRound && hashRound.text === text) return hashRound;
      cancel();
      const round = {
        text, state: 'empty', timer: null, languages: [], requests: [], byLanguage: new Map(), timedOut: new Set(), rows: [],
      };
      hashRound = round;
      if (!text) return round;
      if (!readyServerLanguages().length) {
        round.state = 'noServer';
        return round;
      }
      round.state = 'searching';
      round.timer = setTimeoutFn(() => startRound(round), HASH_DEBOUNCE_MS);
      return round;
    }

    return {
      isHashQuery,
      cancel,
      matches: (query) => ensureRound(query).rows,
      isLoading: (query) => Boolean(hashRound) && hashRound.state === 'searching' && !hashRound.rows.length && isHashQuery(query),
      loadingStatus: () => status(jt('ide.quickOpen.symbols.searching', 'Searching…')),
      emptyStatus() {
        switch (hashRound?.state) {
          case 'noServer': return status(jt('ide.quickOpen.symbols.noServer', 'No language server is running for this project. Open a file to start one.'));
          case 'done': return status(hashSummary(hashRound));
          default: return status(jt('ide.quickOpen.symbols.typeName', 'Type a name to search every file'));
        }
      },
      trailingStatus() {
        if (hashRound?.state === 'searching') return status(jt('ide.quickOpen.symbols.searching', 'Searching…'));
        return hashRound?.state === 'done' ? status(hashSummary(hashRound)) : '';
      },
    };
  }

  return { createQuickOpenSymbolSearch, navigationTreeFor, serverSymbolRows, treeSymbolRows, symbolRowMarkup };
});
