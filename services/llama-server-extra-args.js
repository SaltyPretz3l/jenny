'use strict';

// Row 205 S5b: a model's own llama-server launch options ("Extra arguments" in
// the Tune drawer). This file is the one rule for what may be typed there: the
// text is split like a command line, then every option name is checked. Refused:
// the options Jenny sets itself (the engine profile's managed list), and options
// that download a file, write a file, or open the server beyond this machine.
// Pure: no Electron, no filesystem. The main gate
// (services/main/llama-server-extra-args-gate.js) decides what is saved; the
// config normalizer runs the same check on a hand-edited file.

const { LLAMA_SERVER_PROFILE_MANAGED_ARGS } = require('./backend/backend-config');

const MAX_EXTRA_ARGS = 64;
const MAX_EXTRA_ARGS_TEXT = 2000;

// Read from the bundled build's own --help (b10749). A build may add a name, so
// the families below are matched by pattern as well.
const OUTSIDE_ARGS = new Set([
  // Downloads.
  '-mu', '--model-url', '-dr', '--docker-repo', '-hf', '-hfr', '--hf-repo', '-hff', '--hf-file',
  '-hft', '--hf-token', '-hfd', '-hfrd', '--hf-repo-draft', '--spec-draft-hf', '-hfv', '-hfrv',
  '--hf-repo-v', '-hffv', '--hf-file-v', '-mmu', '--mmproj-url', '--embd-gemma-default',
  // Writes.
  '--log-file', '--log-prompts-dir', '--slot-save-path', '-lcd', '--lookup-cache-dynamic',
  // Serves files, other models or tools, or changes who can reach the server.
  '--path', '--media-path', '--api-prefix', '--ssl-key-file', '--ssl-cert-file', '--rpc', '--reuse-port',
  '--models-dir', '--models-preset', '--models-max', '--models-autoload', '--no-models-autoload',
  '--tools', '--tools-runtime', '-ag', '--agent', '--mcp-servers-config', '--mcp-servers-json',
  '--ui-mcp-proxy', '--webui-mcp-proxy',
  // Names a folder llama-server runs other programs from.
  '--video-ffmpeg-dir',
]);
const OUTSIDE_PATTERN = /^(?:-hf|--hf-|--cors-|--models-|--tools|--mcp-|--fim-qwen-|--gpt-oss-|--vision-gemma-)|-url$|-default$/;
const DRAFTING_ARGS = new Set(['--spec-type', '--model-draft', '--spec-draft-model', '-md']);
const OPTION_TOKEN = /^--?[A-Za-z]/;
// Control and format characters (line breaks, direction overrides, zero-width marks):
// with one of these a list would not read in the dialog as it reaches the command line.
const CONTROL_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

// The name llama-server will match: the text before '=', with '_' read as '-'
// (its parser accepts --hf_repo for --hf-repo).
function extraArgName(token) {
  return String(token).split('=', 1)[0].replace(/_/g, '-');
}

function refuse(reason, flag = '') {
  return { ok: false, args: [], reason, ...(flag ? { flag: flag.slice(0, 64) } : {}) };
}

// A list of tokens, as saved. Empty is valid: it means no extra arguments.
function checkExtraArgs(list) {
  if (!Array.isArray(list)) return refuse('invalid');
  if (list.length > MAX_EXTRA_ARGS) return refuse('too_many');
  let length = 0;
  for (const token of list) {
    if (typeof token !== 'string' || !token || token !== token.trim()) return refuse('invalid');
    if (CONTROL_CHARS.test(token)) return refuse('control_char');
    length += token.length + 1;
    if (!OPTION_TOKEN.test(token)) continue;
    const name = extraArgName(token);
    if (LLAMA_SERVER_PROFILE_MANAGED_ARGS.has(name)) return refuse('managed', name);
    if (OUTSIDE_ARGS.has(name) || OUTSIDE_PATTERN.test(name)) return refuse('outside', name);
  }
  if (length > MAX_EXTRA_ARGS_TEXT + 1) return refuse('too_long');
  if (list.length && !OPTION_TOKEN.test(list[0])) return refuse('not_option');
  return { ok: true, args: [...list], reason: '' };
}

// Splits on spaces; "double" or 'single' quotes keep spaces inside one value.
// A backslash is an ordinary character, so a Windows path needs no escaping.
function splitExtraArgsText(text) {
  if (typeof text !== 'string') return refuse('invalid');
  if (text.length > MAX_EXTRA_ARGS_TEXT) return refuse('too_long');
  if (CONTROL_CHARS.test(text.replace(/\t/g, ' '))) return refuse('control_char');
  const args = [];
  let current = '';
  let open = false;
  let quote = '';
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = '';
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      open = true;
    } else if (char === ' ' || char === '\t') {
      if (open) args.push(current);
      current = '';
      open = false;
    } else {
      current += char;
      open = true;
    }
  }
  if (quote) return refuse('quote');
  if (open) args.push(current);
  return { ok: true, args, reason: '' };
}

function parseExtraArgsText(text) {
  const split = splitExtraArgsText(text);
  return split.ok ? checkExtraArgs(split.args) : split;
}

// The saved list as one line that splits back to the same list.
function formatExtraArgs(list) {
  return (Array.isArray(list) ? list : []).map((token) => {
    if (!/[\s"']/.test(token)) return token;
    if (!token.includes('"')) return `"${token}"`;
    if (!token.includes("'")) return `'${token}'`;
    return token.split('"').map((part) => `"${part}"`).join(`'"'`);
  }).join(' ');
}

function extraArgsOwnDrafting(list) {
  return Array.isArray(list) && list.some((token) => DRAFTING_ARGS.has(extraArgName(token)));
}

function sameExtraArgs(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((token, index) => token === b[index]);
}

// The build's own words for an argument it does not know, as `bad_argument:--name`; '' for any other line.
function refusedArgument(line) {
  const match = /^(?:[EWI] )?error: (?:invalid|unknown) argument: (--?[a-z0-9][a-z0-9-]{0,60})\s*$/i.exec(String(line || ''));
  return match ? `bad_argument:${match[1]}` : '';
}

module.exports = {
  refusedArgument,
  MAX_EXTRA_ARGS,
  MAX_EXTRA_ARGS_TEXT,
  checkExtraArgs,
  extraArgsOwnDrafting,
  formatExtraArgs,
  parseExtraArgsText,
  sameExtraArgs,
};
