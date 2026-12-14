/* renderer/features/renderer-ide-map-controller-search.js - the File Map
 * controller's file search: the query, the ranked matches and the Enter-cycle
 * with its status line. Split out of renderer-ide-map-controller.js (row 236
 * W3.4); the controller wires its handlers into the controls bar.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeMapControllerSearch = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const { rankSearchMatches, defaultFilterState } = globalRef.rendererIdeMapControllerUtils || require('./renderer-ide-map-controller-utils');

  // env: getParts() -> { view, controls, componentsLens } (null before mount),
  // getGraph(), getLens(), selectNode(id), panNodeToCenter(id).
  function createMapSearch(env) {
    const { getParts, getGraph, getLens, selectNode, panNodeToCenter } = env;
    let searchText = defaultFilterState().searchText;
    let searchMatches = [];
    let searchIndex = -1;

    // Re-rank an active search (fresh graph / hide-tests change); restarts
    // Enter-cycling from the best match.
    function rerankSearch() {
      if (!searchText.trim()) return;
      const lastGraph = getGraph();
      const { view } = getParts();
      searchMatches = lastGraph
        ? rankSearchMatches(lastGraph.nodes, searchText, (id) => view?.isNodeNavigable?.(id) !== false)
        : [];
      searchIndex = -1;
    }

    function handleSearchChange(value) {
      const { controls, componentsLens } = getParts();
      searchText = String(value || '');
      searchIndex = -1;
      componentsLens?.setSearch?.(searchText);
      if (!searchText.trim()) {
        searchMatches = [];
        controls?.clearStatus?.();
        return;
      }
      rerankSearch();
      // The lens marks its own matches; Enter-cycling is the atlas's.
      if (getLens() === 'components') return controls?.clearStatus?.();
      controls?.setStatus?.(
        searchMatches.length > 0
          ? jtn('ide.map.searchMatches', searchMatches.length, { count: searchMatches.length }, '{count} match — Enter to cycle', '{count} matches — Enter to cycle')
          : jt('ide.map.noSearchMatches', 'No files match “{query}”', { query: searchText }),
        { tone: 'default' }
      );
    }

    // Enter with an unchanged query advances the cycle; only a new query (or
    // one with no matches yet) re-ranks and restarts it.
    function handleSearchSubmit(value) {
      const { controls } = getParts();
      if (value !== undefined && (String(value || '') !== searchText || !searchMatches.length)) {
        handleSearchChange(value);
      }
      if (!searchMatches.length || getLens() === 'components') return;
      searchIndex = (searchIndex + 1) % searchMatches.length;
      const id = searchMatches[searchIndex];
      panNodeToCenter(id);
      selectNode(id);
      controls?.setStatus?.(
        `${searchIndex + 1}/${searchMatches.length} · ${id}`,
        { tone: 'default' }
      );
    }

    function handleSearchClear() {
      const { controls, componentsLens } = getParts();
      searchText = '';
      searchMatches = [];
      searchIndex = -1;
      controls?.clearStatus?.();
      componentsLens?.setSearch?.('');
      selectNode(null);
    }

    return {
      getText: () => searchText,
      // Mount-to-mount reset of the query (UIUX-013: a new root never inherits the old query).
      resetText() { searchText = defaultFilterState().searchText; },
      // A cleared or replaced map drops its matches.
      resetMatches() {
        searchMatches = [];
        searchIndex = -1;
      },
      rerank: rerankSearch,
      change: handleSearchChange,
      submit: handleSearchSubmit,
      clear: handleSearchClear,
    };
  }

  return { createMapSearch };
});
