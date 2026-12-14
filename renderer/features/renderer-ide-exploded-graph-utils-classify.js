/* renderer/features/renderer-ide-exploded-graph-utils-classify.js - the source-text
 * heuristics of the Exploded View graph builder: trivia skipping and the
 * initializer classifier (is `const x = ...` a function, data or an import).
 * Pure: no DOM, no Monaco, no I/O. Split out of renderer-ide-exploded-graph-utils.js
 * (row 236 W3.4); that module re-exposes classifyInitializer and charAfterIsOpenParen.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeExplodedGraphUtilsClassify = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;
  const PRIMITIVE_KEYWORDS = new Set(['true', 'false', 'null', 'undefined']);

  // ---------------------------------------------------------------------------
  // Trivia (whitespace / comments) skipping
  // ---------------------------------------------------------------------------

  function skipTriviaForward(text, from) {
    let i = from;
    let changed = true;
    while (changed) {
      changed = false;
      while (i < text.length && /\s/.test(text[i])) { i += 1; changed = true; }
      if (text[i] === '/' && text[i + 1] === '/') {
        const nl = text.indexOf('\n', i);
        i = nl === -1 ? text.length : nl + 1;
        changed = true;
        continue;
      }
      if (text[i] === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end === -1 ? text.length : end + 2;
        changed = true;
      }
    }
    return i;
  }

  // Backward trivia skip used only for the inline-export check. Whitespace and
  // block comments are handled; a `//` line comment directly between `export`
  // and the declaration is a rare-enough shape that it is a documented gap.
  function skipTriviaBackward(text, from) {
    let i = from;
    let changed = true;
    while (changed) {
      changed = false;
      while (i >= 0 && /\s/.test(text[i])) { i -= 1; changed = true; }
      if (i >= 1 && text[i - 1] === '*' && text[i] === '/') {
        const start = text.lastIndexOf('/*', i - 2);
        if (start !== -1) { i = start - 1; changed = true; }
      }
    }
    return i;
  }

  function wordEndingAt(text, end) {
    let start = end + 1;
    while (start > 0 && /[\w$]/.test(text[start - 1])) start -= 1;
    return { word: text.slice(start, end + 1), start };
  }

  function startsWithWord(text, idx, word) {
    if (text.slice(idx, idx + word.length) !== word) return false;
    const after = text[idx + word.length];
    return after === undefined || !/[\w$]/.test(after);
  }

  function charAfterIsOpenParen(text, offset) {
    const idx = skipTriviaForward(text, offset);
    return text[idx] === '(';
  }

  // ---------------------------------------------------------------------------
  // Step 3 - initializer classification heuristic
  // ---------------------------------------------------------------------------

  function findAssignmentEq(text, from, to) {
    for (let i = from; i < to; i += 1) {
      if (text[i] !== '=') continue;
      const prev = text[i - 1];
      const next = text[i + 1];
      if (next === '=' || next === '>') continue;
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>') continue;
      return i;
    }
    return -1;
  }

  function captureCallStringArg(text, idx) {
    const window = text.slice(idx, idx + 300);
    const match = /^(?:require|import)\s*\(\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1/.exec(window);
    return match ? match[2] : undefined;
  }

  // From an open '(' at openIdx, find the index of its balanced matching
  // ')' (nested parens included). No string/comment-aware handling - a
  // lightweight paren-depth count is enough for the arrow-param-list check
  // below. Returns -1 if the parens never balance within the text.
  function findMatchingParenEnd(text, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  }

  // true when the '(' at openIdx is an arrow function's parameter list, i.e.
  // its balanced matching ')' is followed (over trivia) by '=>'. Used to
  // distinguish `(a, b) => ...` from a parenthesized expression like
  // `(a + b) / 2` or `(obj as Foo).bar`.
  function isArrowParamList(text, openIdx) {
    const closeIdx = findMatchingParenEnd(text, openIdx);
    if (closeIdx === -1) return false;
    const after = skipTriviaForward(text, closeIdx + 1);
    return text.slice(after, after + 2) === '=>';
  }

  /**
   * classifyInitializer(text, searchStart, rangeEnd) - from a decl, find the
   * first bare '=' at/after searchStart (typically the name span's end) within
   * [searchStart, rangeEnd), then classify what follows it. No '=' found means
   * an ambient/declare-only binding -> data/unknown.
   * @returns {{kind:'function'|'data'|'import', isAsync?:boolean, dataShape?:string, source?:string}}
   */
  function classifyInitializer(text, searchStart, rangeEnd) {
    const src = String(text == null ? '' : text);
    const bound = Math.max(searchStart, Math.min(rangeEnd, src.length));
    const eqIdx = findAssignmentEq(src, searchStart, bound);
    if (eqIdx === -1) {
      return { kind: 'data', dataShape: 'unknown', isAsync: false };
    }
    const idx = skipTriviaForward(src, eqIdx + 1);
    const ch = src[idx];

    if (startsWithWord(src, idx, 'async')) {
      return { kind: 'function', isAsync: true };
    }
    if (ch === '(') {
      if (isArrowParamList(src, idx)) {
        return { kind: 'function', isAsync: false };
      }
      return { kind: 'data', dataShape: 'expr', isAsync: false };
    }
    if (startsWithWord(src, idx, 'function')) {
      return { kind: 'function', isAsync: false };
    }
    if (/^(require|import)\s*\(/.test(src.slice(idx, idx + 40))) {
      return { kind: 'import', isAsync: false, source: captureCallStringArg(src, idx) };
    }
    if (startsWithWord(src, idx, 'new')) return { kind: 'data', dataShape: 'object', isAsync: false };
    const identMatch = /^[A-Za-z_$][\w$]*/.exec(src.slice(idx, idx + 100));
    if (identMatch) {
      const after = skipTriviaForward(src, idx + identMatch[0].length);
      if (src.slice(after, after + 2) === '=>') {
        return { kind: 'function', isAsync: false };
      }
      if (PRIMITIVE_KEYWORDS.has(identMatch[0])) {
        return { kind: 'data', dataShape: 'primitive', isAsync: false };
      }
      return { kind: 'data', dataShape: 'expr', isAsync: false };
    }
    if (ch === '[') return { kind: 'data', dataShape: 'array', isAsync: false };
    if (ch === '{') return { kind: 'data', dataShape: 'object', isAsync: false };
    if (ch === '"' || ch === '\'' || ch === '`') return { kind: 'data', dataShape: 'primitive', isAsync: false };
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(src[idx + 1]))) {
      return { kind: 'data', dataShape: 'primitive', isAsync: false };
    }
    return { kind: 'data', dataShape: 'expr', isAsync: false };
  }

  return {
    IDENTIFIER_RE,
    skipTriviaBackward,
    wordEndingAt,
    charAfterIsOpenParen,
    classifyInitializer,
  };
});
