/* renderer/features/renderer-ide-exploded-graph-utils-scan.js - the import and
 * export scanners of the Exploded View graph builder: the head-of-file import
 * scan, `export { a }` / `export default x` lists and the inline-export check.
 * Pure: no DOM, no Monaco, no I/O. Split out of renderer-ide-exploded-graph-utils.js
 * (row 236 W3.4); that module re-exposes scanImports, scanExports and isInlineExported.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-ide-exploded-graph-utils-classify'));
    return;
  }
  root.rendererIdeExplodedGraphUtilsScan = factory(root.rendererIdeExplodedGraphUtilsClassify);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (classify) {
  'use strict';

  const { IDENTIFIER_RE, skipTriviaBackward, wordEndingAt } = classify;

  // ---------------------------------------------------------------------------
  // Step 4 - head-of-file import scan
  // ---------------------------------------------------------------------------

  const HEAD_MAX_LINES = 120;
  const IMPORT_LINE_RE = /^import\b/;
  const REQUIRE_LINE_RE = /^(?:export\s+)?(?:const|let|var)\s+.*=\s*require\(/;
  const CONST_OPEN_RE = /^(?:export\s+)?(?:const|let|var)\b/;

  function countChar(str, ch) {
    let n = 0;
    for (let i = 0; i < str.length; i += 1) if (str[i] === ch) n += 1;
    return n;
  }

  // Bounds the import scan to the head-of-file region: consecutive
  // import/require-const lines (and blank/`//`/`/* */` lines and their
  // continuations - including a multi-line block-comment banner, which
  // every module in this repo opens with), stopping at the first top-level
  // statement that is none of those, or after HEAD_MAX_LINES lines -
  // whichever comes first.
  function computeHeadEnd(text) {
    const lines = text.split('\n');
    const max = Math.min(lines.length, HEAD_MAX_LINES);
    let offset = 0;
    let depth = 0;
    let headEnd = 0;
    let inComment = false;
    for (let i = 0; i < max; i += 1) {
      let line = lines[i];
      const lineEnd = offset + line.length;

      // Carried over from a block comment left open by a previous line -
      // keep skipping whole lines until the one that closes it, then resume
      // evaluating whatever follows the `*/` on that same line.
      if (inComment) {
        const closeIdx = line.indexOf('*/');
        if (closeIdx === -1) {
          headEnd = lineEnd;
          offset = lineEnd + 1;
          continue;
        }
        inComment = false;
        line = line.slice(closeIdx + 2);
      }

      if (depth > 0) {
        depth += countChar(line, '{') - countChar(line, '}');
        headEnd = lineEnd;
        offset = lineEnd + 1;
        continue;
      }

      let trimmed = line.trim();
      // Strip any block comment span(s) that start (and possibly end) on
      // this line, e.g. a `/* banner */` line or `/* note */ import ...`.
      while (trimmed.startsWith('/*')) {
        const closeIdx = trimmed.indexOf('*/');
        if (closeIdx === -1) {
          inComment = true;
          trimmed = '';
          break;
        }
        trimmed = trimmed.slice(closeIdx + 2).trim();
      }
      if (inComment) {
        headEnd = lineEnd;
        offset = lineEnd + 1;
        continue;
      }

      if (trimmed === '' || trimmed.startsWith('//')) {
        headEnd = lineEnd;
        offset = lineEnd + 1;
        continue;
      }

      if (IMPORT_LINE_RE.test(trimmed) || REQUIRE_LINE_RE.test(trimmed)) {
        depth += countChar(trimmed, '{') - countChar(trimmed, '}');
        headEnd = lineEnd;
        offset = lineEnd + 1;
        continue;
      }

      // A top-level const/let/var whose brace count is unbalanced on this
      // line (e.g. `const {` opening a multi-line destructure) can't yet be
      // classified as import-or-not - keep scanning like the import
      // continuation above so REQUIRE_CONST_RE can later span the newline.
      if (CONST_OPEN_RE.test(trimmed)) {
        const braceDelta = countChar(trimmed, '{') - countChar(trimmed, '}');
        if (braceDelta > 0) {
          depth += braceDelta;
          headEnd = lineEnd;
          offset = lineEnd + 1;
          continue;
        }
      }

      break;
    }
    return headEnd;
  }

  // Renamed entries in a binding list: `a as c` (named-import list) and
  // `a: c` (object destructure); either way the local name is c.
  const AS_RENAME_RE = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/;
  const COLON_RENAME_RE = /^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/;

  // `a, b <rename> c` -> local binding names a, c (renameRe picks the form).
  function parseBindings(body, bodyStart, source, out, renameRe) {
    let cursor = 0;
    body.split(',').forEach((part) => {
      const partStart = bodyStart + cursor;
      cursor += part.length + 1;
      const trimmed = part.trim();
      if (!trimmed) return;
      const renamed = renameRe.exec(trimmed);
      const localName = renamed ? renamed[2] : trimmed;
      if (!IDENTIFIER_RE.test(localName)) return;
      const localOffset = part.lastIndexOf(localName);
      out.push({ name: localName, nameOffset: partStart + localOffset, source });
    });
  }

  function parseImportClause(clause, clauseStart, source, out) {
    const nsMatch = /(?:^|,\s*)\*\s*as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    const braceIdx = clause.indexOf('{');
    const bindingIdx = nsMatch ? nsMatch.index : braceIdx;
    const defaultPart = (bindingIdx === -1 ? clause : clause.slice(0, bindingIdx)).replace(/,\s*$/, '').trim();
    if (defaultPart && IDENTIFIER_RE.test(defaultPart)) {
      const nameOffset = clauseStart + clause.indexOf(defaultPart);
      out.push({ name: defaultPart, nameOffset, source });
    }
    if (nsMatch) {
      const nameOffset = clauseStart + clause.indexOf(nsMatch[1], nsMatch.index);
      out.push({ name: nsMatch[1], nameOffset, source });
      return;
    }
    if (braceIdx !== -1) {
      const closeIdx = clause.indexOf('}', braceIdx);
      const body = clause.slice(braceIdx + 1, closeIdx === -1 ? undefined : closeIdx);
      parseBindings(body, clauseStart + braceIdx + 1, source, out, AS_RENAME_RE);
    }
  }

  const IMPORT_FROM_RE = /import\s+([\s\S]*?)\s+from\s+(['"])((?:(?!\2)[^\\\n]|\\.)*)\2/g;
  const REQUIRE_CONST_RE = /(?:export\s+)?(?:const|let|var)\s+(\{[^}]*\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])((?:(?!\2)[^\\\n]|\\.)*)\2\s*\)/g;

  function maskComments(text) {
    const chars = String(text).split('');
    let quote = '';
    let escaped = false;
    for (let i = 0; i < chars.length; i += 1) {
      const char = chars[i];
      const next = chars[i + 1];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === '\'' || char === '"' || char === '`') {
        quote = char;
        continue;
      }
      if (char === '/' && next === '/') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        while (i < chars.length && chars[i] !== '\n' && chars[i] !== '\r') {
          chars[i] = ' ';
          i += 1;
        }
        i -= 1;
      } else if (char === '/' && next === '*') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
        while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
          if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
          i += 1;
        }
        if (i < chars.length) {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 1;
        }
      }
    }
    return chars.join('');
  }

  /**
   * scanImports(text) - head-of-file scan for `import ... from`, `import * as
   * ns from`, `const x = require(...)`, and `const { a, b: c } = require(...)`.
   * Side-effect `import 'mod'` (no `from`) and dynamic `import(...)` are never
   * matched by IMPORT_FROM_RE; `export { a } from 'mod'` re-exports are a
   * scanExports concern, not this one.
   * @returns {Array<{name:string, nameOffset:number, source:string}>}
   */
  function scanImports(text) {
    const src = String(text == null ? '' : text);
    const headEnd = computeHeadEnd(src);
    const head = maskComments(src.slice(0, headEnd));
    const out = [];

    IMPORT_FROM_RE.lastIndex = 0;
    let m = IMPORT_FROM_RE.exec(head);
    while (m) {
      const clause = m[1];
      const source = m[3];
      const clauseStart = m.index + m[0].indexOf(clause);
      parseImportClause(clause, clauseStart, source, out);
      m = IMPORT_FROM_RE.exec(head);
    }

    REQUIRE_CONST_RE.lastIndex = 0;
    m = REQUIRE_CONST_RE.exec(head);
    while (m) {
      const pattern = m[1];
      const source = m[3];
      const patternStart = m.index + m[0].indexOf(pattern);
      if (pattern[0] === '{') {
        parseBindings(pattern.slice(1, -1), patternStart + 1, source, out, COLON_RENAME_RE);
      } else {
        out.push({ name: pattern, nameOffset: patternStart, source });
      }
      m = REQUIRE_CONST_RE.exec(head);
    }

    return out;
  }

  // ---------------------------------------------------------------------------
  // Step 5 - export scan
  // ---------------------------------------------------------------------------

  const EXPORT_LIST_RE = /^[ \t]*export\s*\{([^}]*)\}\s*(from\s+['"][^'"]*['"])?\s*;?[ \t]*$/gm;
  const EXPORT_DEFAULT_IDENT_RE = /^[ \t]*export\s+default\s+([A-Za-z_$][\w$]*)[ \t]*;?[ \t]*$/gm;

  /**
   * scanExports(text) - `export { a, b as c }` (local bindings a, c; skipped
   * entirely when it is a `from '...'` re-export) and bare `export default
   * identifier;`. Inline `export`/`export default` immediately before a
   * declaration is a separate check (isInlineExported) since it needs each
   * node's own range start.
   * @returns {{deferredNames:Set<string>, defaultName:?string}}
   */
  function scanExports(text) {
    const src = String(text == null ? '' : text);
    const deferredNames = new Set();
    EXPORT_LIST_RE.lastIndex = 0;
    let m = EXPORT_LIST_RE.exec(src);
    while (m) {
      if (!m[2]) {
        m[1].split(',').forEach((part) => {
          const trimmed = part.trim();
          if (!trimmed) return;
          const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+[A-Za-z_$][\w$]*$/.exec(trimmed);
          const local = asMatch ? asMatch[1] : trimmed;
          if (IDENTIFIER_RE.test(local)) deferredNames.add(local);
        });
      }
      m = EXPORT_LIST_RE.exec(src);
    }
    EXPORT_DEFAULT_IDENT_RE.lastIndex = 0;
    const dm = EXPORT_DEFAULT_IDENT_RE.exec(src);
    return { deferredNames, defaultName: dm ? dm[1] : null };
  }

  // export/export default keyword immediately preceding `start` (only
  // whitespace/block-comment trivia between).
  function isInlineExported(text, start) {
    let i = skipTriviaBackward(text, start - 1);
    let { word, start: wordStart } = wordEndingAt(text, i);
    if (word === 'default') {
      i = skipTriviaBackward(text, wordStart - 1);
      ({ word } = wordEndingAt(text, i));
    }
    return word === 'export';
  }

  return { scanImports, scanExports, isInlineExported };
});
