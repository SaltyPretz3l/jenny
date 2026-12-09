'use strict';
// Row 224 slice B5 (the workspace IDE toolchains plan, section 6): the
// pure text rules that turn a discovered target into the one line the run-task shell gets.
//
// The run-task runner hands a line to Windows PowerShell (`-Command`) on Windows and to
// bash (`-c`) elsewhere. quoteArgv single-quotes every word, so nothing in a word is acted
// on by the shell, and refuses what cannot be passed as written.
//
// `${env:NAME}` is never replaced with its value here: the line names the variable and the
// shell reads it from the task's own environment when it runs. So a value is never parsed
// as shell text, and never appears in the line a shell may echo back in an error.
// No I/O here and nothing is logged.

const MAX_DISPLAY_CHARS = 300;
const ENV_REF_SOURCE = '\\$\\{env:([A-Za-z_][A-Za-z0-9_]*)\\}';
// eslint-disable-next-line no-control-regex
const ALWAYS_REFUSED_RE = /[\u0000\r\n]/;
// Windows PowerShell also ends a single-quoted string at these typographic quotes.
const POWERSHELL_QUOTE_RE = /[‘’‚‛]/;

// A word as its literal pieces and the variable names between them.
function splitRefs(word) {
  const pieces = [];
  const pattern = new RegExp(ENV_REF_SOURCE, 'g');
  let last = 0;
  let match;
  while ((match = pattern.exec(word)) !== null) {
    if (match.index > last) pieces.push({ text: word.slice(last, match.index) });
    pieces.push({ name: match[1] });
    last = match.index + match[0].length;
  }
  if (last < word.length) pieces.push({ text: word.slice(last) });
  return pieces;
}

function powershellWord(word) {
  // Windows PowerShell hands a native program neither an empty argument nor a double
  // quote as written, and a word with a space that ends in a backslash swallows the next.
  if (word === '' || word.includes('"') || POWERSHELL_QUOTE_RE.test(word)) return null;
  if (word.endsWith('\\') && /\s/.test(word)) return null;
  const parts = splitRefs(word).map((piece) => (piece.name
    ? `\${env:${piece.name}}`
    : `'${piece.text.replace(/'/g, "''")}'`));
  // A word with a variable is one expression that always gives text.
  return parts.length === 1 && parts[0].startsWith("'") ? parts[0] : `(${["''", ...parts].join(' + ')})`;
}

function bashWord(word) {
  if (word === '') return "''";
  return splitRefs(word).map((piece) => (piece.name
    ? `"\${${piece.name}}"`
    : `'${piece.text.replace(/'/g, "'\\''")}'`)).join('');
}

/**
 * One command line for the run-task shell, or null when argv cannot be passed as written.
 * A `${env:NAME}` inside a word becomes the shell's own reference to that variable.
 * @param {string[]} argv
 * @param {string} platform process.platform of the machine that spawns it
 * @returns {string | null}
 */
function quoteArgv(argv, platform) {
  if (!Array.isArray(argv) || argv.length === 0) return null;
  if (argv.some((word) => typeof word !== 'string' || ALWAYS_REFUSED_RE.test(word))) return null;
  if (argv[0] === '') return null;
  const windows = platform === 'win32';
  const words = argv.map(windows ? powershellWord : bashWord);
  if (words.includes(null)) return null;
  return windows ? `& ${words.join(' ')}` : words.join(' ');
}

/**
 * A target's own shell line with each `${env:NAME}` written the way the run-task shell
 * reads a variable. PowerShell already reads `${env:NAME}`; bash gets `${NAME}`. Where the
 * author put it (inside quotes or not) stays the author's choice, as with any variable.
 * @param {string} command
 * @param {string} platform
 */
function shellLine(command, platform) {
  const source = typeof command === 'string' ? command : '';
  if (platform === 'win32') return source;
  return source.replace(new RegExp(ENV_REF_SOURCE, 'g'), (_match, name) => `\${${name}}`);
}

/**
 * Replaces each `${env:NAME}` with its value from `env` (an empty string when absent), for
 * a value that goes into the task's environment, never into its command line. Names are
 * matched without case on Windows, as the system does.
 * @param {string} text
 * @param {object} env
 * @param {string} platform
 */
function substituteEnvRefs(text, env, platform) {
  const source = typeof text === 'string' ? text : '';
  const values = env && typeof env === 'object' ? env : {};
  let folded = null;
  const lookup = (name) => {
    if (Object.prototype.hasOwnProperty.call(values, name)) return String(values[name] ?? '');
    if (platform !== 'win32') return '';
    if (!folded) {
      folded = new Map();
      for (const [key, value] of Object.entries(values)) {
        const upper = key.toUpperCase();
        if (!folded.has(upper)) folded.set(upper, String(value ?? ''));
      }
    }
    return folded.get(name.toUpperCase()) ?? '';
  };
  return source.replace(new RegExp(ENV_REF_SOURCE, 'g'), (_match, name) => lookup(name));
}

/**
 * What the UI shows for a target: its command as written, or argv joined by spaces,
 * before any variable is replaced, cut to 300 characters.
 */
function displayLine(target) {
  if (!target || typeof target !== 'object') return '';
  let line = '';
  if (typeof target.command === 'string') line = target.command;
  else if (Array.isArray(target.argv)) line = target.argv.map((word) => String(word)).join(' ');
  return line.slice(0, MAX_DISPLAY_CHARS);
}

module.exports = { quoteArgv, shellLine, substituteEnvRefs, displayLine, MAX_DISPLAY_CHARS };
