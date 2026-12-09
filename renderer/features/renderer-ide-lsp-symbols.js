/* renderer/features/renderer-ide-lsp-symbols.js - pure conversion of the language-server
 * symbol answers (row 224 C13) into the shapes the IDE's three symbol views already use.
 *
 * Reads the live bridge `globalThis.rendererIdeLsp` lazily (it may be absent), asks it for
 * `textDocument/documentSymbol`, and reshapes the answer:
 *   - flattenDocumentSymbols      Quick Open "@" and the Ctrl+T index: [{ name, kind, container, line, column }]
 *   - outlineFromDocumentSymbols  the Outline view tree: { symbols, truncated }
 *   - breadcrumbFromDocumentSymbols  the symbol path at the caret
 *   - workspaceSymbolRows         Quick Open "#": [{ name, kindWord, container, path, lineNumber, column }]
 * Server positions are LSP's (0-based line and UTF-16 character); every output is Monaco's
 * 1-based line and column. Everything a server sends is untrusted text: names are
 * whitespace-collapsed and clipped here, and callers escape them before they reach HTML. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspSymbols = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const MAX_NAME_CHARS = 240;
  const MAX_FLAT_SYMBOLS = 5000;
  const MAX_OUTLINE_SYMBOLS = 2000;
  const MAX_DEPTH = 64;

  // LSP SymbolKind number -> the kind word the nav/outline views already label.
  const NAV_KIND = Object.freeze({
    1: 'file', 2: 'module', 3: 'module', 4: 'module', 5: 'class', 6: 'method', 7: 'property', 8: 'field',
    9: 'constructor', 10: 'enum', 11: 'interface', 12: 'function', 13: 'variable', 14: 'const',
    22: 'enumMember', 23: 'struct', 24: 'event', 25: 'operator', 26: 'type',
  });
  // The kinds the "#" rows name; every other kind reads "Symbol".
  const WORD_KIND = Object.freeze({
    2: 'module', 5: 'class', 6: 'method', 7: 'property', 8: 'field', 9: 'constructor', 10: 'enum',
    11: 'interface', 12: 'function', 13: 'variable', 14: 'constant', 23: 'struct',
  });
  const KIND_BY_NAME = Object.freeze({
    file: 1, module: 2, namespace: 3, package: 4, class: 5, method: 6, property: 7, field: 8, constructor: 9,
    enum: 10, interface: 11, function: 12, variable: 13, constant: 14, enummember: 22, struct: 23,
    event: 24, operator: 25, typeparameter: 26,
  });

  function kindNumber(kind) {
    if (typeof kind === 'number') return kind;
    if (typeof kind === 'string') return KIND_BY_NAME[kind.toLowerCase().replace(/[\s_-]/g, '')] || 0;
    return 0;
  }

  function navKind(kind) { return NAV_KIND[kindNumber(kind)] || 'symbol'; }
  function wordKind(kind) { return WORD_KIND[kindNumber(kind)] || 'symbol'; }

  function cleanName(value) {
    const name = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS - 1)}…` : name;
  }

  function validPosition(position) {
    return Boolean(position) && Number.isInteger(position.line) && position.line >= 0
      && Number.isInteger(position.character) && position.character >= 0;
  }

  function isTreeItem(item) {
    return Array.isArray(item?.children) || Boolean(item?.selectionRange);
  }

  /* --------------------------------------------------------------- the live bridge */

  // The bridge is built by another slice and may be missing: read it lazily, every time.
  function getBridge() {
    const bridge = globalRef.rendererIdeLsp;
    return bridge && typeof bridge.request === 'function' ? bridge : null;
  }

  // The language (cpp | python | typescript | rust) whose server is ready for a Monaco
  // language id, or null (no bridge, no server for that id, server not ready).
  function readyLanguageFor(languageId) {
    const bridge = getBridge();
    if (!bridge || typeof bridge.languageOfId !== 'function' || typeof bridge.isReady !== 'function') return null;
    try {
      const language = bridge.languageOfId(String(languageId || ''));
      return language && bridge.isReady(language) === true ? language : null;
    } catch (_error) {
      return null;
    }
  }

  // textDocument/documentSymbol for one file: the answer array ([] for a null answer), or null
  // when the request failed (the caller falls back to its own source).
  async function requestDocumentSymbols(path, languageId) {
    const bridge = getBridge();
    if (!bridge || !path) return null;
    try {
      const answer = await bridge.request('textDocument/documentSymbol', { path, languageId, params: {} });
      if (!answer || answer.ok !== true) return null;
      if (answer.result == null) return [];
      return Array.isArray(answer.result) ? answer.result : null;
    } catch (_error) {
      return null;
    }
  }

  /* ------------------------------------------------------------ document symbols */

  // The answer in document order as flat rows. A DocumentSymbol tree is walked depth first
  // (container = the ancestor names joined with " › ", as the TS/JS rows show them); a flat
  // list keeps only entries of `activePath`. line/column are Monaco's, of the name.
  function flattenDocumentSymbols(answer, activePath) {
    const out = [];
    if (!Array.isArray(answer)) return out;
    const walk = (items, container, depth) => {
      for (const item of items) {
        if (out.length >= MAX_FLAT_SYMBOLS) return;
        if (!item || typeof item !== 'object') continue;
        const name = cleanName(item.name);
        if (isTreeItem(item)) {
          const start = validPosition(item.selectionRange?.start) ? item.selectionRange.start : item.range?.start;
          if (name && validPosition(start)) {
            out.push({ name, kind: navKind(item.kind), container, line: start.line + 1, column: start.character + 1 });
          }
          if (Array.isArray(item.children) && depth < MAX_DEPTH) {
            walk(item.children, name ? (container ? `${container} › ${name}` : name) : container, depth + 1);
          }
        } else if (name && item.path === activePath && validPosition(item.range?.start)) {
          out.push({ name, kind: navKind(item.kind), container: cleanName(item.containerName), line: item.range.start.line + 1, column: item.range.start.character + 1 });
        }
      }
    };
    walk(answer, '', 0);
    return out;
  }

  function assignKeys(symbols, parentKey) {
    const seen = new Map();
    for (const symbol of symbols) {
      const base = `${parentKey}>${symbol.kind}:${symbol.name}`;
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      symbol.key = n === 1 ? base : `${base}#${n}`;
      assignKeys(symbol.children, symbol.key);
    }
    return symbols;
  }

  // The Outline view model { key, name, kind, line, column, startLine, endLine, children }
  // from the answer; a flat list becomes top-level rows of `activePath` only.
  function outlineFromDocumentSymbols(answer, activePath, opts) {
    const cap = Number.isFinite(opts?.maxSymbols) && opts.maxSymbols > 0 ? Math.floor(opts.maxSymbols) : MAX_OUTLINE_SYMBOLS;
    const roots = [];
    let count = 0;
    let full = false;
    const walk = (items, siblings, depth) => {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const tree = isTreeItem(item);
        if (!tree && item.path !== activePath) continue;
        const range = item.range;
        const at = tree && validPosition(item.selectionRange?.start) ? item.selectionRange.start : range?.start;
        const name = cleanName(item.name);
        if (!name || !validPosition(at)) continue;
        if (count >= cap) {
          full = true;
          return;
        }
        count += 1;
        const startLine = (validPosition(range?.start) ? range.start.line : at.line) + 1;
        const endLine = (validPosition(range?.end) ? range.end.line : at.line) + 1;
        const symbol = {
          key: '', name, kind: navKind(item.kind), line: at.line + 1, column: at.character + 1,
          startLine: Math.min(startLine, at.line + 1), endLine: Math.max(endLine, at.line + 1), children: [],
        };
        siblings.push(symbol);
        if (tree && Array.isArray(item.children) && depth < MAX_DEPTH) walk(item.children, symbol.children, depth + 1);
        if (full) return;
      }
    };
    walk(Array.isArray(answer) ? answer : [], roots, 0);
    return { symbols: assignKeys(roots, ''), truncated: full ? 'symbols' : '' };
  }

  function comparePosition(a, b) {
    return a.line - b.line || a.character - b.character;
  }

  function rangeHolds(range, position) {
    return validPosition(range?.start) && validPosition(range?.end)
      && comparePosition(range.start, position) <= 0 && comparePosition(position, range.end) <= 0;
  }

  // The symbols (outermost first) whose range holds the caret (Monaco line and column) as
  // [{ label, kind, line, column }]; [] when the caret is inside none.
  function breadcrumbFromDocumentSymbols(answer, line, column, activePath) {
    if (!Array.isArray(answer)) return [];
    const position = { line: Number(line) - 1, character: Number(column) - 1 };
    const segment = (item) => {
      const at = isTreeItem(item) && validPosition(item.selectionRange?.start) ? item.selectionRange.start : item.range.start;
      return { label: cleanName(item.name), kind: navKind(item.kind), line: at.line + 1, column: at.character + 1 };
    };
    const chain = [];
    let level = answer.filter((item) => item && typeof item === 'object' && isTreeItem(item));
    for (let depth = 0; level.length && depth < MAX_DEPTH; depth += 1) {
      let hit = null;
      for (const item of level) {
        if (rangeHolds(item.range, position) && (!hit || comparePosition(item.range.start, hit.range.start) >= 0)) hit = item;
      }
      if (!hit) break;
      if (cleanName(hit.name)) chain.push(segment(hit));
      level = Array.isArray(hit.children) ? hit.children.filter((item) => item && typeof item === 'object') : [];
    }
    if (chain.length) return chain;
    // A flat list: every entry of the file holding the caret, outermost (earliest start) first.
    return answer
      .filter((item) => item && typeof item === 'object' && !isTreeItem(item) && item.path === activePath && cleanName(item.name) && rangeHolds(item.range, position))
      .sort((a, b) => comparePosition(a.range.start, b.range.start) || comparePosition(b.range.end, a.range.end))
      .map(segment);
  }

  /* ------------------------------------------------------------ workspace symbols */

  // The workspace/symbol answer as Quick Open rows. `range` may be missing (line 1).
  function workspaceSymbolRows(answer) {
    const rows = [];
    if (!Array.isArray(answer)) return rows;
    for (const item of answer) {
      if (!item || typeof item !== 'object') continue;
      const name = cleanName(item.name);
      const path = typeof item.path === 'string' ? item.path : '';
      if (!name || !path) continue;
      const start = validPosition(item.range?.start) ? item.range.start : { line: 0, character: 0 };
      rows.push({
        name, kindWord: wordKind(item.kind), container: cleanName(item.containerName), path,
        lineNumber: start.line + 1, column: start.character + 1,
      });
    }
    return rows;
  }

  return {
    MAX_OUTLINE_SYMBOLS,
    getBridge,
    readyLanguageFor,
    requestDocumentSymbols,
    navKind,
    wordKind,
    flattenDocumentSymbols,
    outlineFromDocumentSymbols,
    breadcrumbFromDocumentSymbols,
    workspaceSymbolRows,
  };
});
