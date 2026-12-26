'use strict';
// Row 214: Git patch text on its way to a model. The patch of a credential file (.env, a private key)
// keeps its first line and loses its contents. The same rule as redact_sensitive_git_patch in
// sidecar/ai/tools/builtins/git_tool_args.py, for the patches Electron reads itself.
const { isSensitiveFilePath } = require('./sensitive-paths');
const { sensitiveGuardEnabled } = require('./sensitive-write-input');

const OMITTED = '[diff omitted: credentials or key file]';
const FILE_HEADER = /^diff --(?:git|cc|combined) /;
const PATH_LINE = /^(?:diff --(?:git|cc|combined)|---|\+\+\+|(?:rename|copy) (?:from|to)) (.+)$/;

// A name as Git wrote it: without its closing tab, and without the quotes and escapes of an unusual one.
function writtenPath(value) {
  const name = value.replace(/[\t\r]+$/, '');
  const quoted = /^"(.*)"$/.exec(name);
  if (!quoted) return name;
  const bytes = quoted[1].replace(/\\([0-7]{3}|.)/g, (_all, code) => (
    code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : code));
  return /[^\u0000-\u00ff]/.test(bytes) ? bytes : Buffer.from(bytes, 'latin1').toString('utf8'); // eslint-disable-line no-control-regex -- byte range
}

// Only the lines before the first hunk name files; after it a line is the file's own text.
function namesSensitiveFile(block) {
  for (const line of block) {
    if (line.startsWith('@@')) return false;
    const match = PATH_LINE.exec(line);
    if (match && isSensitiveFilePath(writtenPath(match[1]))) return true;
  }
  return false;
}

function redactSensitivePatch(text, env = process.env) {
  const patch = String(text || '');
  if (!sensitiveGuardEnabled(env)) return patch;
  const blocks = [[]];
  for (const line of patch.split('\n')) {
    if (FILE_HEADER.test(line)) blocks.push([]);
    blocks[blocks.length - 1].push(line);
  }
  return blocks.flatMap((block) => (namesSensitiveFile(block) ? [block[0], OMITTED] : block)).join('\n');
}

module.exports = { redactSensitivePatch };
