'use strict';

// The app's stylesheets as one parsed cascade, for tests that assert on a CSS rule (row 241 W3).
//
// A test that reads `styles/<name>.css` by name and matches the text with a regex breaks when a rule moves to
// another sheet, when a declaration is reordered, or when the file is reformatted, and none of those changes
// what the app shows. Ask this helper for the rule instead:
//
//   const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
//   const css = loadCascade();
//   assertDeclares(css, '.chat-timeline > .chat-entry', { 'min-height': '0', color: /var\(--text-/ });
//   css.rulesFor('.btn[hidden]')            every rule that lists that selector, in cascade order
//   css.values('.x', 'display')             each value some rule gives it, in cascade order
//   css.rulesMatching(/\.tool-approval/)    rules by a test on the selector text
//   css.atBlocks('@keyframes')              @keyframes, @font-face and @property blocks
//
// The sheets are index.html's own stylesheet links (the tokens and the startup curtain), then the ones in
// renderer/shared/stylesheet-manifest.js in its order, each preceded by the sheets it @imports, so a rule is
// found wherever it lives. Selectors are compared after normalizeSelector(), so spacing and quote style do not matter. A rule
// inside @media, @container, @supports or @layer carries those conditions in `at`, spelled `(name: value)`. A
// declaration is [prop, value, important]: `!important` is the flag, never part of the value. Pass `{ sheets: [...] }` for
// files no boot link or manifest entry reaches (the board sheets, the IDE document panes, renderer/inventory,
// the remote page), or when which sheet holds the rule is the point of the test; their @imports are followed too.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const manifest = require('../../renderer/shared/stylesheet-manifest');

const ROOT = path.resolve(__dirname, '..', '..');
const GROUPING = new Set(['@media', '@container', '@supports', '@layer', '@scope', '@starting-style', '@document']);
const collapse = (text) => text.replace(/\s+/g, ' ').trim();

// Comments become one space; text inside a quoted string is left alone.
function stripComments(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      out += ' ';
      i = end === -1 ? text.length : end + 1;
    } else out += ch;
  }
  return out;
}

// Splits on `separator` where it is not inside (), [] or a quoted string.
function splitTop(text, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < text.length && text[i] !== ch) i += text[i] === '\\' ? 2 : 1;
    } else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

// One spelling per selector: single spaces, ` > `, ` + ` and ` ~ ` combinators, double quotes, no space after `(` or `,`.
// An attribute selector ([data-x~="a > b"]) is kept as written apart from its quotes.
function normalizeSelector(selector) {
  return collapse(String(selector).replace(/'/g, '"'))
    .replace(/(\[[^\]]*\])|\s*([>+~])\s*|\(\s+|\s+\)|\s*,\s*/g, (hit, attribute, combinator) => {
      if (attribute) return attribute;
      if (combinator) return ` ${combinator} `;
      return hit.includes(',') ? ', ' : hit.trim();
    })
    .replace(/^ ([>+~]) /, '$1 ');
}

// Quoted strings are kept as written.
const normalizeValue = (value) => collapse(String(value))
  .replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\(\s+|\s+\)|\s*,\s*/g, (hit, quoted) => quoted || (hit.includes(',') ? ', ' : hit.trim()));

// One spelling per at-rule condition: `(max-width:880px)` and `( max-width : 880px )` both read `(max-width: 880px)`.
const normalizeAt = (prelude) => normalizeValue(prelude).replace(/\(\s*([-\w]+)\s*:\s*/g, '($1: ');

// Index of the `}` that closes the block opened at `open`; quoted strings are skipped.
function closeOf(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < text.length && text[i] !== ch) i += text[i] === '\\' ? 2 : 1;
    } else if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return i; }
  }
  throw new Error('unbalanced { in a stylesheet');
}

function parseBlock(text, context, out) {
  let i = 0;
  let pendingDeclarations = '';
  while (i < text.length) {
    const brace = text.indexOf('{', i);
    const semi = text.indexOf(';', i);
    if (brace === -1 || (semi !== -1 && semi < brace)) {
      // A declaration (inside a style rule) or a statement at-rule such as @import: no block follows.
      const end = semi === -1 ? text.length : semi;
      pendingDeclarations += text.slice(i, end) + ';';
      i = end + 1;
      continue;
    }
    const prelude = collapse(text.slice(i, brace));
    const close = closeOf(text, brace);
    const body = text.slice(brace + 1, close);
    i = close + 1;
    if (prelude.startsWith('@')) {
      const name = prelude.split(/[\s(]/)[0].toLowerCase();
      if (GROUPING.has(name)) parseBlock(body, { ...context, at: [...context.at, normalizeAt(prelude)] }, out);
      else out.blocks.push({ name, prelude, body: collapse(body), sheet: context.sheet, at: context.at });
      continue;
    }
    const own = splitTop(prelude, ',').map(normalizeSelector).filter(Boolean);
    const selectors = context.parent
      ? context.parent.flatMap((parent) => own.map((child) => normalizeSelector(child.includes('&') ? child.replace(/&/g, parent) : `${parent} ${child}`)))
      : own;
    const rule = { selectors, selector: selectors.join(', '), declarations: [], at: context.at, sheet: context.sheet, order: out.rules.length };
    out.rules.push(rule);
    const nested = { rules: out.rules, blocks: out.blocks };
    rule.declarations = declarationsOf(parseBlock(body, { ...context, parent: selectors }, nested));
  }
  return pendingDeclarations;
}

function declarationsOf(text) {
  return splitTop(text, ';').map((part) => {
    const colon = part.indexOf(':');
    if (colon === -1) return null;
    const prop = part.slice(0, colon).trim();
    if (!prop || prop.startsWith('@')) return null;
    const value = normalizeValue(part.slice(colon + 1));
    const bare = value.replace(/\s*!\s*important$/i, '');
    return [prop.startsWith('--') ? prop : prop.toLowerCase(), bare, bare !== value];
  }).filter(Boolean);
}

function matches(actual, expected) {
  return expected instanceof RegExp ? expected.test(actual) : actual === normalizeValue(expected);
}

function createCascade(rules, blocks, sheets) {
  const scoped = (list, { at, sheet } = {}) => list.filter((rule) => (
    (at === undefined || (at === null ? rule.at.length === 0 : rule.at.some((cond) => (at instanceof RegExp ? at.test(cond) : cond.includes(normalizeAt(at))))))
    && (sheet === undefined || rule.sheet === sheet || path.posix.basename(rule.sheet) === sheet)));
  const rulesFor = (selector, options) => {
    const wanted = normalizeSelector(selector);
    return scoped(rules.filter((rule) => rule.selectors.includes(wanted)), options);
  };
  const values = (selector, prop, options) => rulesFor(selector, options)
    .flatMap((rule) => rule.declarations.filter(([name]) => name === prop).map(([, value]) => value));
  return {
    rules,
    sheets,
    rulesFor,
    values,
    rulesMatching: (test, options) => scoped(rules.filter((rule) => (typeof test === 'function' ? test(rule) : test.test(rule.selector))), options),
    declares: (selector, prop, expected, options) => values(selector, prop, options).some((value) => matches(value, expected)),
    atBlocks: (name) => blocks.filter((block) => block.name === name),
  };
}

// Parses CSS text given directly (a fixture, or a sheet a test builds).
function parseCss(text, sheet = 'inline') {
  const out = { rules: [], blocks: [] };
  parseBlock(stripComments(text), { at: [], sheet, parent: null }, out);
  return createCascade(out.rules, out.blocks, [sheet]);
}

// The given sheets with each one's @imports placed before it, every file once.
function withImports(hrefs) {
  const texts = new Map();
  const add = (href) => {
    if (texts.has(href)) return;
    const text = stripComments(fs.readFileSync(path.join(ROOT, href), 'utf8'));
    texts.set(href, null);
    for (const hit of text.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/g)) add(path.posix.join(path.posix.dirname(href), hit[1]));
    texts.delete(href);
    texts.set(href, text);
  };
  hrefs.forEach(add);
  return texts;
}

// index.html's stylesheet links, in document order: the sheets no manifest entry names load from <head>.
function bootLinks() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  return [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/g)].map((tag) => /\bhref="([^"]+)"/.exec(tag[0])[1]);
}

let appCascade = null;
// The app's sheets in cascade order (parsed once per process), or the given files in the order given.
function loadCascade({ sheets } = {}) {
  if (!sheets && appCascade) return appCascade;
  const texts = withImports(sheets || [...new Set([...bootLinks().filter((href) => manifest.rankOf(href) < 0), ...manifest.SHEET_ORDER])]);
  const hrefs = [...texts.keys()];
  const out = { rules: [], blocks: [] };
  for (const [href, text] of texts) parseBlock(text, { at: [], sheet: href, parent: null }, out);
  const cascade = createCascade(out.rules, out.blocks, hrefs);
  if (!sheets) appCascade = cascade;
  return cascade;
}

// Fails unless some rule for `selector` gives each property the expected value (a string, compared after
// whitespace is normalized, or a RegExp). `options` narrows by `at` (a condition substring or RegExp; null for
// rules outside any at-rule) or by `sheet`.
function assertDeclares(cascade, selector, expected, options) {
  const found = cascade.rulesFor(selector, options);
  assert.ok(found.length > 0, `no rule for ${normalizeSelector(selector)}${options ? ` with ${JSON.stringify(options, (key, value) => (value instanceof RegExp ? String(value) : value))}` : ''}`);
  for (const [prop, want] of Object.entries(expected)) {
    const got = cascade.values(selector, prop, options);
    assert.ok(got.some((value) => matches(value, want)), `${normalizeSelector(selector)} { ${prop} } is ${got.length ? got.map((value) => JSON.stringify(value)).join(' then ') : 'not set'}, expected ${want instanceof RegExp ? want : JSON.stringify(normalizeValue(want))}`);
  }
}

module.exports = { ROOT, assertDeclares, loadCascade, normalizeSelector, normalizeValue, parseCss };
