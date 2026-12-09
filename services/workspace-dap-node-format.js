'use strict';

// Pure helpers for the Node.js debug adapter: rendering inspector values for DAP, naming
// sources, addressing a file for a breakpoint, and hiding the inspector's own stderr banners.

const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

const MAX_STRING = 10000;
const MAX_DESCRIPTION = 2000;
const MAX_NAME = 4096;
const MAX_PARTIAL_LINE = 64 * 1024;
const HIDDEN_STDERR = [
  'Debugger listening on ',
  'For help, see: https://nodejs.org/en/docs/inspector',
  'Debugger attached.',
  'Waiting for the debugger to disconnect...',
  'Debugger ending on ',
];
const SCOPE_NAMES = {
  local: 'Local', closure: 'Closure', block: 'Block', script: 'Script', module: 'Module',
  global: 'Global', catch: 'Catch', with: 'With', eval: 'Eval',
};

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}...` : text);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const escapeRegExp = (ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isHiddenStderr = (line) => HIDDEN_STDERR.some((prefix) => line.startsWith(prefix));

// A CDP RemoteObject as a DAP value. `allocRef(objectId)` hands out the reference number.
function renderRemote(remote, allocRef) {
  const r = isPlainObject(remote) ? remote : {};
  let value;
  if (r.type === 'string') value = JSON.stringify(clip(String(r.value ?? ''), MAX_STRING));
  else if (r.type === 'number') value = String(r.unserializableValue ?? r.value);
  else if (r.type === 'boolean') value = String(r.value);
  else if (r.type === 'bigint') value = String(r.unserializableValue ?? r.description ?? '');
  else if (r.type === 'undefined') value = 'undefined';
  else if (r.subtype === 'null') value = 'null';
  else value = clip(String(r.description ?? r.type ?? ''), MAX_DESCRIPTION);
  const objectId = typeof r.objectId === 'string' && r.objectId ? r.objectId : null;
  return {
    value,
    type: r.subtype === 'null' ? 'null' : String(r.type ?? 'undefined'),
    variablesReference: objectId ? allocRef(objectId) : 0,
  };
}

function sourceFor(url, windows) {
  if (url.startsWith('file:')) {
    try {
      const filePath = fileURLToPath(url, { windows });
      return { name: (windows ? path.win32 : path.posix).basename(filePath), path: filePath };
    } catch (_error) { /* not a usable file URL: describe it as it is */ }
  }
  return { name: clip(url || '(unknown)', MAX_NAME), presentationHint: 'deemphasize' };
}

// How CDP finds a file: its URL, or on Windows a pattern, because Windows paths are
// case-insensitive and Node reports the drive letter in either case.
function breakpointLocation(filePath, windows) {
  const href = pathToFileURL(filePath, { windows }).href;
  if (!windows) return { url: href };
  const body = [...href].map((ch) => (/[a-z]/i.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : escapeRegExp(ch))).join('');
  return { urlRegex: `^${body}$` };
}

// Buffers standard error by line so a banner split across chunks is still recognised.
function createStderrFilter(emitStderr) {
  let buffer = '';
  return {
    push(text) {
      const lines = (buffer + text).split('\n');
      buffer = lines.pop();
      const kept = lines.filter((line) => !isHiddenStderr(line));
      if (kept.length > 0) emitStderr(`${kept.join('\n')}\n`);
      if (buffer.length > MAX_PARTIAL_LINE) {
        const partial = buffer;
        buffer = '';
        emitStderr(partial);
      }
    },
    flush() {
      const rest = buffer;
      buffer = '';
      if (rest && !isHiddenStderr(rest)) emitStderr(rest);
    },
  };
}

module.exports = {
  MAX_NAME, SCOPE_NAMES, clip, isPlainObject, renderRemote, sourceFor, breakpointLocation, createStderrFilter,
};
