/* renderer/features/renderer-ide-preview-css-index.js: reads CSS text into 1-based rule locations for the preview
 * source map (row 284), with what decides a rule's place in the cascade: specificity, `!important`, its layer and the
 * conditions around it (JB-699). Pure; runs in the parent renderer. The frame does the matching. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdePreviewCssIndex = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_CSS_RULES = 600;
  const MAX_SELECTOR_CHARS = 240; // shown
  const MAX_MATCHED_SELECTOR_CHARS = 1000; // a longer one is not matched: cut short it would be another selector
  const MAX_ALTERNATIVES = 40;
  const CONDITION_AT_RULES = new Set(['media', 'supports', 'container']);
  const ID = 1_000_000;
  const CLASS = 1000;
  const TYPE = 1;
  const IDENT = /(?:[\w-]|[\u0080-\uffff]|\\(?:[0-9a-f]{1,6}\s?|[^\n]))*/iy;
  const OLD_PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);
  const MATCHES_ANY = new Set(['is', 'not', 'has', 'matches', '-webkit-any', '-moz-any']);
  // One that is never closed runs to the end, so that no part of the text is searched twice.
  const COMMENTS_AND_STRINGS = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|\\[\s\S]/g;

  function countLineBreaks(text, from, to) {
    let lines = 0;
    for (let i = from; i < to; i += 1) {
      const ch = text.charCodeAt(i);
      if (ch === 13) { // \r or \r\n
        lines += 1;
        if (i + 1 < to && text.charCodeAt(i + 1) === 10) i += 1;
      } else if (ch === 10) {
        lines += 1;
      }
    }
    return lines;
  }

  function cleanCss(raw) {
    return String(raw || '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
  }

  // The end of a quoted string or a bracket pair that starts at `at`, past what closes it.
  function closeOf(text, at) {
    const open = text[at];
    if (open === '"' || open === "'") {
      for (let i = at + 1; i < text.length; i += 1) {
        if (text[i] === '\\') i += 1;
        else if (text[i] === open) return i + 1;
      }
      return text.length;
    }
    let depth = 0;
    for (let i = at; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\') i += 1;
      else if (ch === '"' || ch === "'") i = closeOf(text, i) - 1;
      else if (ch === '(' || ch === '[') depth += 1;
      else if ((ch === ')' || ch === ']') && (depth -= 1) === 0) return i + 1;
    }
    return text.length;
  }

  function splitSelectorList(text) {
    const parts = [];
    let from = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\') i += 1;
      else if (ch === '"' || ch === "'" || ch === '(' || ch === '[') i = closeOf(text, i) - 1;
      else if (ch === ',') { parts.push(text.slice(from, i)); from = i + 1; }
    }
    parts.push(text.slice(from));
    return parts.map((part) => part.trim()).filter(Boolean);
  }

  const mostSpecific = (list) => splitSelectorList(list).reduce((most, part) => Math.max(most, specificityOf(part)), 0);

  function pseudoSpecificity(name, inner) {
    if (name === 'where') return 0;
    if (MATCHES_ANY.has(name)) return mostSpecific(inner);
    if (name === 'nth-child' || name === 'nth-last-child') {
      const of = /\sof\s/i.exec(inner);
      return CLASS + (of ? mostSpecific(inner.slice(of.index + of[0].length)) : 0);
    }
    if (OLD_PSEUDO_ELEMENTS.has(name)) return TYPE;
    return CLASS + (name === 'host' || name === 'host-context' ? mostSpecific(inner) : 0);
  }

  /** One selector's specificity as one number: ids, then classes, then types. */
  function specificityOf(selector) {
    const text = String(selector || '');
    let total = 0;
    let i = 0;
    const ident = (from) => {
      IDENT.lastIndex = from;
      return IDENT.exec(text)[0];
    };
    while (i < text.length) {
      const ch = text[i];
      if (ch === '#' || ch === '.') {
        total += ch === '#' ? ID : CLASS;
        i += 1 + ident(i + 1).length;
      } else if (ch === '[') {
        total += CLASS;
        i = closeOf(text, i);
      } else if (ch === ':') {
        const element = text[i + 1] === ':';
        const start = i + (element ? 2 : 1);
        const name = ident(start);
        i = start + name.length;
        let inner = '';
        if (text[i] === '(') {
          const end = closeOf(text, i);
          inner = text.slice(i + 1, end - 1);
          i = end;
        }
        total += element ? TYPE : pseudoSpecificity(name.toLowerCase(), inner);
      } else {
        const name = ident(i);
        if (name && text[i + name.length] !== '|') total += TYPE; // `svg|a`: the first word is a namespace
        i += name.length || 1;
      }
    }
    return total;
  }

  /** The `@layer` tree of a whole page. A layer first named later wins, and what is in no layer wins over all. */
  function createLayers() {
    const root = { parent: null, children: new Map(), rank: 0 };
    let unnamed = 0;
    function enter(from, path) {
      let node = from;
      for (const part of path ? path.split('.') : [`\0${++unnamed}`]) {
        const name = part.trim();
        if (!node.children.has(name)) node.children.set(name, { parent: node, children: new Map(), rank: 0 });
        node = node.children.get(name);
      }
      return node;
    }
    function rank() {
      let next = 0;
      (function number(node) {
        node.children.forEach(number);
        node.rank = ++next;
      })(root);
    }
    return { root, enter, rank };
  }

  // What the frame matches: the whole selector, and each of its alternatives with its specificity.
  function matchingOf(selector) {
    const parts = selector.length <= MAX_MATCHED_SELECTOR_CHARS ? splitSelectorList(selector).slice(0, MAX_ALTERNATIVES) : [];
    const alts = parts.map((part) => [part, specificityOf(part)]);
    return { sel: alts.length ? selector : '', alts, spec: Math.max(0, ...alts.map(([, spec]) => spec)) };
  }

  /**
   * Scans CSS text into 1-based rule locations (handling comments, strings,
   * `@media`/`@supports`/`@layer`/`@container` blocks, and skipping `@keyframes` and the like).
   * `when`: the conditions around a rule, each to be judged alone, since `@media a, b` may stand inside another.
   */
  function indexCssRules(cssText, filePath, options = {}) {
    // Normalize CRLF/CR to LF so single-char stepping never double-counts \r\n.
    const css = String(cssText || '').replace(/\r\n?/g, '\n');
    const file = String(filePath || '');
    const baseLine = Math.max(1, Number(options.baseLine) || 1);
    const initialMedia = String(options.initialMedia || '').trim();
    const layers = options.layers || createLayers();
    const idPrefix = String(options.idPrefix || 'r');
    const startSeq = Math.max(0, Number(options.startSeq) || 0);
    const maxRules = Math.max(0, Number.isFinite(options.maxRules) ? options.maxRules : MAX_CSS_RULES);
    const rules = [];
    let seq = startSeq;
    let i = 0;
    let line = baseLine;

    function bump(next) {
      if (next > i) {
        line += countLineBreaks(css, i, next);
        i = next;
      }
    }

    function skipSpaceAndComments() {
      while (i < css.length) {
        const ch = css.charCodeAt(i);
        if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12) {
          bump(i + 1);
        } else if (ch === 47 && css.charCodeAt(i + 1) === 42) {
          const end = css.indexOf('*/', i + 2);
          bump(end < 0 ? css.length : end + 2);
        } else {
          break;
        }
      }
    }

    function skipBlockBody() {
      // Called right after consuming '{'.
      let depth = 1;
      let quote = 0;
      while (i < css.length && depth > 0) {
        const ch = css.charCodeAt(i);
        if (quote) {
          if (ch === 92) { bump(Math.min(css.length, i + 2)); continue; }
          if (ch === quote) quote = 0;
        } else if (ch === 47 && css.charCodeAt(i + 1) === 42) {
          const end = css.indexOf('*/', i + 2);
          bump(end < 0 ? css.length : end + 2);
          continue;
        } else if (ch === 34 || ch === 39) {
          quote = ch;
        } else if (ch === 123) {
          depth += 1;
        } else if (ch === 125) {
          depth -= 1;
        }
        bump(i + 1);
      }
    }

    function parseScope({ when, layer }) {
      while (i < css.length && rules.length < maxRules) {
        skipSpaceAndComments();
        if (i >= css.length) break;
        if (css.charCodeAt(i) === 125) { // '}'
          bump(i + 1);
          return;
        }
        const preludeStart = i;
        const startLine = line;
        let quote = 0;
        let paren = 0;
        let term = '';
        while (i < css.length) {
          const ch = css.charCodeAt(i);
          if (quote) {
            if (ch === 92) { bump(Math.min(css.length, i + 2)); continue; }
            if (ch === quote) quote = 0;
            bump(i + 1);
            continue;
          }
          if (ch === 47 && css.charCodeAt(i + 1) === 42) {
            const end = css.indexOf('*/', i + 2);
            bump(end < 0 ? css.length : end + 2);
            continue;
          }
          if (ch === 34 || ch === 39) { quote = ch; bump(i + 1); continue; }
          if (ch === 40) { paren += 1; bump(i + 1); continue; }
          if (ch === 41 && paren > 0) { paren -= 1; bump(i + 1); continue; }
          if (paren === 0 && (ch === 123 || ch === 59 || ch === 125)) {
            term = ch === 123 ? '{' : ch === 59 ? ';' : '}';
            break;
          }
          bump(i + 1);
        }
        const prelude = cleanCss(css.slice(preludeStart, i));
        if (!term) break;
        if (term === ';') {
          const named = /^@layer\s+(.+)$/i.exec(prelude);
          if (named) named[1].split(',').forEach((name) => layers.enter(layer, name.trim()));
          bump(i + 1);
          continue;
        }
        if (term === '}') {
          bump(i + 1);
          return;
        }
        // term === '{'
        bump(i + 1);
        if (prelude.startsWith('@')) {
          const match = /^@([a-z-]+)/i.exec(prelude);
          const atName = match ? match[1].toLowerCase() : '';
          const rest = match ? prelude.slice(match[0].length).trim() : '';
          if (atName === 'layer') parseScope({ when, layer: layers.enter(layer, rest) });
          else if (CONDITION_AT_RULES.has(atName)) parseScope({ when: rest ? [...when, [atName, rest]] : when, layer });
          else skipBlockBody();
          continue;
        }
        const bodyStart = i;
        skipBlockBody();
        const endLine = Math.max(startLine, line);
        if (prelude) {
          const id = `${idPrefix}${++seq}`;
          rules.push({
            id,
            file,
            selector: prelude.slice(0, MAX_SELECTOR_CHARS),
            ...matchingOf(prelude),
            when,
            layer,
            important: /!\s*important/i.test(css.slice(bodyStart, i).replace(COMMENTS_AND_STRINGS, ' ')),
            startLine,
            endLine,
          });
        }
      }
    }

    parseScope({ when: initialMedia ? [['media', initialMedia]] : [], layer: layers.root });
    return { rules, nextSeq: seq };
  }

  return { MAX_CSS_RULES, countLineBreaks, createLayers, indexCssRules, specificityOf };
});
