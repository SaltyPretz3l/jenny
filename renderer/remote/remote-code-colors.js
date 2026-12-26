'use strict';

// Colours for code on the phone, without a library: enough to tell comments, strings, numbers and names apart, in the
// desktop's classes (styles/code-syntax-tokens.css). One pass over each line with sticky expressions, none with a
// repeat inside a repeat, so a hostile file cannot make it slow. The pieces of a line always add up to that line.
const LONG_LINE = 2000;

const words = (text) => new Set(text.split(' '));
const CONSTANT_KEYWORDS = words('true false null undefined nil None True False NaN Infinity iota');
const C_KEYWORDS = words('abstract as async await break case catch class const continue crate def default defer delete do else enum '
  + 'export extends extern final finally fn for from func function go goto if impl implements import in instanceof interface '
  + 'internal let loop match mod mut namespace new of override package private protected pub public readonly return select self '
  + 'sizeof static struct super switch template this throw throws trait try type typedef typeof union unsafe use using var virtual '
  + 'void volatile where while with yield');
const TYPE_KEYWORDS = words('bool boolean byte char double float int long short string uint any never unknown object number symbol '
  + 'i8 i16 i32 i64 u8 u16 u32 u64 usize isize f32 f64 str rune error');
const HASH_KEYWORDS = words('and as assert async await break case class continue def del do done elif else elsif end esac except '
  + 'export fi finally for from function global if import in is lambda local module next nonlocal not or pass raise rescue return '
  + 'self then try unless until when while with yield FROM RUN COPY CMD ENTRYPOINT ENV ARG WORKDIR EXPOSE include ifeq endif');
const SQL_KEYWORDS = words('add all alter and as asc begin between by case check column commit constraint create cross database default '
  + 'delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit '
  + 'not null offset on or order outer primary references right rollback select set table then transaction trigger union unique update '
  + 'values view when where with');

const SPACE = /\s+/y;
const NUMBER = /(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\w*/y;
const WORD = /[A-Za-z_$\u0080-\uFFFF][\w$\u0080-\uFFFF]*/y;
const DOUBLE = /"(?:\\.|[^"\\])*"?/y;
const SINGLE = /'(?:\\.|[^'\\])*'?/y;
const CALL = /\s*\(/y;
const COLON = /\s*:/y;
const REST = /.*/y;

const string = (open, end) => ({ open, end, kind: 'tok-string' });
const comment = (open, end) => ({ open, end, kind: 'tok-comment' });
// What may run over several lines: how it opens, and where it ends.
const BLOCK = comment(/\/\*/y, /\*\//g);
const TEMPLATE = string(/`/y, /\\.|`/g);
const TRIPLE_DOUBLE = string(/"""/y, /\\.|"""/g);
const TRIPLE_SINGLE = string(/'''/y, /\\.|'''/g);
const MARKUP_COMMENT = comment(/<!--/y, /-->/g);

// Where an open construct ends on this line, from `at`; -1 when it goes on.
function endOf(block, line, at) {
  const end = block.end;
  end.lastIndex = at;
  for (let match = end.exec(line); match; match = end.exec(line)) {
    if (match[0][0] !== '\\') return end.lastIndex;
  }
  return -1;
}

function sticky(expression, line, at) {
  expression.lastIndex = at;
  const match = expression.exec(line);
  return match ? match[0] : '';
}

const follows = (expression, line, at) => { expression.lastIndex = at; return expression.test(line); };

// What a plain word is, by what it says and what comes after it.
function wordKind(word, line, at, keywords, types) {
  if (CONSTANT_KEYWORDS.has(word)) return 'tok-constant';
  if (keywords.has(word)) return 'tok-keyword';
  if (types && (TYPE_KEYWORDS.has(word) || /^[A-Z][a-z]/.test(word))) return 'tok-type';
  return follows(CALL, line, at + word.length) ? 'tok-function' : 'tok-default';
}

// One token at `at`: { text, kind, block? }, or null for one plain character.
function cLike({ lineComment, backtick, charQuote }) {
  const slash = lineComment ? /\/\/.*/y : null;
  const single = charQuote ? /'(?:\\.|[^'\\])'/y : SINGLE;
  return (line, at) => {
    if (sticky(BLOCK.open, line, at)) return { text: '/*', block: BLOCK };
    if (backtick && line[at] === '`') return { text: '`', block: TEMPLATE };
    let text = slash ? sticky(slash, line, at) : '';
    if (text) return { text, kind: 'tok-comment' };
    text = sticky(DOUBLE, line, at) || sticky(single, line, at);
    // A quoted name before a colon is a key (JSON, objects).
    if (text) return { text, kind: follows(COLON, line, at + text.length) ? 'tok-property' : 'tok-string' };
    text = sticky(NUMBER, line, at);
    if (text) return { text, kind: 'tok-number' };
    text = sticky(WORD, line, at);
    return text ? { text, kind: wordKind(text, line, at, C_KEYWORDS, true) } : null;
  };
}

// Comments start with #. `keys` colours the names of a settings file, `shell` keeps $# from being a comment.
function hashLike({ keys, shell }) {
  const key = /[\w.-]+(?=\s*[:=])/y;
  return (line, at) => {
    if (sticky(TRIPLE_DOUBLE.open, line, at)) return { text: '"""', block: TRIPLE_DOUBLE };
    if (sticky(TRIPLE_SINGLE.open, line, at)) return { text: "'''", block: TRIPLE_SINGLE };
    let text = shell ? sticky(/\$\{?#/y, line, at) : '';
    if (text) return { text, kind: 'tok-default' };
    if (line[at] === '#') return { text: sticky(REST, line, at), kind: 'tok-comment' };
    text = sticky(DOUBLE, line, at) || sticky(SINGLE, line, at);
    if (text) return { text, kind: 'tok-string' };
    text = sticky(NUMBER, line, at);
    if (text) return { text, kind: 'tok-number' };
    if (keys && /^[\s-]*$/.test(line.slice(0, at))) {
      text = sticky(key, line, at);
      if (text) return { text, kind: 'tok-property' };
    }
    text = sticky(WORD, line, at);
    return text ? { text, kind: wordKind(text, line, at, HASH_KEYWORDS, false) } : null;
  };
}

function sql() {
  const dashes = /--.*/y;
  return (line, at) => {
    if (sticky(BLOCK.open, line, at)) return { text: '/*', block: BLOCK };
    let text = sticky(dashes, line, at);
    if (text) return { text, kind: 'tok-comment' };
    text = sticky(DOUBLE, line, at) || sticky(SINGLE, line, at);
    if (text) return { text, kind: 'tok-string' };
    text = sticky(NUMBER, line, at);
    if (text) return { text, kind: 'tok-number' };
    text = sticky(WORD, line, at);
    return text ? { text, kind: SQL_KEYWORDS.has(text.toLowerCase()) ? 'tok-keyword' : 'tok-default' } : null;
  };
}

// Quotes count only inside a tag: an apostrophe in the page's words starts nothing.
function markup() {
  const tag = /<\/?[A-Za-z][\w:.-]*|<![A-Za-z]+/y;
  const attribute = /[\w:.@-]+/y;
  let inTag = false;
  return (line, at) => {
    if (sticky(MARKUP_COMMENT.open, line, at)) return { text: '<!--', block: MARKUP_COMMENT };
    let text = sticky(tag, line, at);
    if (text) { inTag = true; return { text, kind: 'tok-tag' }; }
    if (!inTag) return null;
    text = sticky(/\/?>/y, line, at);
    if (text) { inTag = false; return { text, kind: 'tok-tag' }; }
    text = sticky(DOUBLE, line, at) || sticky(SINGLE, line, at);
    if (text) return { text, kind: 'tok-string' };
    text = sticky(attribute, line, at);
    return text ? { text, kind: 'tok-property' } : null;
  };
}

function markdown() {
  const FENCE = string(/\s*(?:```|~~~)/y, /^\s*(?:```|~~~).*/g);
  const heading = /#{1,6}\s.*/y;
  const code = /`[^`]*`/y;
  return (line, at) => {
    if (at === 0) {
      const fence = sticky(FENCE.open, line, 0);
      // The rest of the opening line belongs to the fence: its language.
      if (fence) return { text: line, kind: 'tok-string', opens: FENCE };
      const title = sticky(heading, line, 0);
      if (title) return { text: title, kind: 'tok-keyword' };
    }
    const text = sticky(code, line, at);
    return text ? { text, kind: 'tok-string' } : null;
  };
}

const PLAIN_C = { lineComment: true, backtick: false, charQuote: false };
const SCRIPT = { ...PLAIN_C, backtick: true };
const FAMILIES = [
  [['js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'go'], () => cLike(SCRIPT)],
  [['json', 'jsonc', 'scss', 'java', 'kt', 'c', 'h', 'cpp', 'cs', 'swift', 'php', 'dart'], () => cLike(PLAIN_C)],
  [['css'], () => cLike({ ...PLAIN_C, lineComment: false })],
  [['rs'], () => cLike({ ...PLAIN_C, charQuote: true })],
  [['py', 'rb', 'ps1', 'dockerfile', 'makefile'], () => hashLike({ keys: false, shell: false })],
  [['sh'], () => hashLike({ keys: false, shell: true })],
  [['yml', 'yaml', 'toml', 'ini'], () => hashLike({ keys: true, shell: false })],
  [['html', 'xml', 'svg', 'vue'], markup],
  [['sql'], sql],
  [['md', 'markdown'], markdown],
];

function familyOf(name) {
  const base = String(name || '').split('/').pop().toLowerCase();
  const kind = /^(dockerfile|makefile)(\.|$)/.exec(base)?.[1] || base.slice(base.lastIndexOf('.') + 1);
  const family = FAMILIES.find(([kinds]) => kinds.includes(kind));
  return family ? family[1]() : null;
}

// One line into pieces; `state.block` is what an earlier line left open.
function colorLine(line, next, state) {
  const pieces = [];
  const put = (kind, text) => {
    const last = pieces.at(-1);
    if (last && last[0] === kind) last[1] += text;
    else if (text) pieces.push([kind, text]);
  };
  let at = 0;
  const readBlock = (block, from) => {
    const end = endOf(block, line, from);
    put(block.kind, line.slice(at, end < 0 ? line.length : end));
    state.block = end < 0 ? block : null;
    at = end < 0 ? line.length : end;
  };
  if (state.block) readBlock(state.block, 0);
  while (at < line.length) {
    const space = sticky(SPACE, line, at);
    const token = space ? { text: space, kind: 'tok-default' } : next(line, at);
    if (token?.block) readBlock(token.block, at + token.text.length);
    else {
      const text = token ? token.text : line[at];
      put(token ? token.kind : 'tok-default', text);
      at += text.length;
      if (token?.opens) state.block = token.opens;
    }
  }
  return pieces;
}

// For each line, `[class, text]` pairs whose texts joined are that line.
function colorLines(lines, name) {
  const next = familyOf(name);
  const state = { block: null };
  return lines.map((line) => (next && line.length <= LONG_LINE ? colorLine(line, next, state) : [['tok-default', line]]));
}

module.exports = { colorLines };
