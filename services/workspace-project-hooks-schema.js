'use strict';
// Row 244 slice S1 (PROJECT_HOOKS_2026-12-14.md, sections 3 and 7): the pure part of
// project hooks. `.jenny/hooks.json` is untrusted project content (a model can write
// it), so the schema is closed and the tool matcher is a fixed grammar matched by
// hand: no pattern from the file ever becomes a RegExp.

const crypto = require('node:crypto');

const { normalizeRelativePath } = require('./workspace-project-trust');

const HOOK_EVENTS = Object.freeze(['pre_tool', 'post_tool', 'turn_end', 'session_start']);
const TOOL_EVENTS = Object.freeze(['pre_tool', 'post_tool']);
const LIMITS = Object.freeze({
  fileBytes: 64 * 1024,
  hooks: 16,
  matcherChars: 200,
  commandParts: 32,
  commandChars: 1024,
  files: 16,
  minTimeoutSeconds: 1,
  maxTimeoutSeconds: 120,
  defaultTimeoutSeconds: 30,
});
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Applied to one alternative at a time, so there is nothing to backtrack over.
const ALTERNATIVE_RE = /^[A-Za-z0-9_.:*-]+$/;
const HOOK_KEYS = new Set(['id', 'event', 'matcher', 'command', 'files', 'timeout_seconds']);
const FILE_KEYS = new Set(['version', 'hooks']);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.has(key));
const refusal = (code, hookId = null) => ({ ok: false, code, hookId });

function validMatcher(matcher) {
  return typeof matcher === 'string' && matcher.length <= LIMITS.matcherChars
    && matcher.split('|').every((alternative) => ALTERNATIVE_RE.test(alternative));
}

// Whole-name match with `*`: the first and last literal parts are anchored and the
// ones between are found left to right, so there is no backtracking.
function globCovers(pattern, name) {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === name;
  const first = parts.shift();
  const last = parts.pop();
  const end = name.length - last.length;
  if (end < first.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts) {
    const found = name.indexOf(part, at);
    if (found === -1 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

function matcherCovers(matcher, toolName) {
  if (!validMatcher(matcher) || typeof toolName !== 'string') return false;
  return matcher.split('|').some((alternative) => globCovers(alternative, toolName));
}

function validCommand(command) {
  return Array.isArray(command) && command.length >= 1 && command.length <= LIMITS.commandParts
    && command.every((part) => typeof part === 'string' && part.length >= 1
      // eslint-disable-next-line no-control-regex
      && part.length <= LIMITS.commandChars && !/[\u0000-\u001f\u007f]/.test(part));
}

// Unique root-relative paths, or null.
function normalizeFiles(files) {
  if (files === undefined) return [];
  if (!Array.isArray(files) || files.length > LIMITS.files) return null;
  const normalized = files.map(normalizeRelativePath);
  if (normalized.includes(null) || new Set(normalized).size !== normalized.length) return null;
  return normalized;
}

function validTimeout(seconds) {
  return Number.isInteger(seconds)
    && seconds >= LIMITS.minTimeoutSeconds && seconds <= LIMITS.maxTimeoutSeconds;
}

// What is wrong with the matcher of a hook on `event`, or null.
function matcherProblem(raw, event) {
  if (raw === undefined) return null;
  if (!TOOL_EVENTS.includes(event)) return 'matcher_not_allowed';
  return validMatcher(raw) ? null : 'bad_matcher';
}

function parseHook(raw) {
  if (!isPlainObject(raw)) return refusal('bad_hook');
  const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : null;
  if (!onlyKeys(raw, HOOK_KEYS)) return refusal('unknown_key', id);
  if (!id) return refusal('bad_id');
  if (!HOOK_EVENTS.includes(raw.event)) return refusal('bad_event', id);
  const problem = matcherProblem(raw.matcher, raw.event);
  if (problem) return refusal(problem, id);
  if (!validCommand(raw.command)) return refusal('bad_command', id);
  const files = normalizeFiles(raw.files);
  if (!files) return refusal('bad_files', id);
  const timeout = raw.timeout_seconds === undefined ? LIMITS.defaultTimeoutSeconds : raw.timeout_seconds;
  if (!validTimeout(timeout)) return refusal('bad_timeout', id);
  return {
    ok: true,
    hook: {
      id, event: raw.event, matcher: raw.matcher === undefined ? '*' : raw.matcher,
      command: [...raw.command], files, timeout_seconds: timeout,
    },
  };
}

function parseHookList(list) {
  if (!Array.isArray(list)) return refusal('bad_shape');
  if (list.length > LIMITS.hooks) return refusal('too_many_hooks');
  const hooks = [];
  const seen = new Set();
  for (const raw of list) {
    const parsed = parseHook(raw);
    if (!parsed.ok) return parsed;
    if (seen.has(parsed.hook.id)) return refusal('duplicate_id', parsed.hook.id);
    seen.add(parsed.hook.id);
    hooks.push(parsed.hook);
  }
  return { ok: true, hooks };
}

/** @returns {{ ok: true, hooks: object[] } | { ok: false, code: string, hookId: string|null }} */
function parseHooksFile(text) {
  if (typeof text !== 'string') return refusal('bad_json');
  if (Buffer.byteLength(text, 'utf8') > LIMITS.fileBytes) return refusal('too_large');
  let value;
  try {
    value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (_error) {
    return refusal('bad_json');
  }
  if (!isPlainObject(value)) return refusal('bad_shape');
  if (!onlyKeys(value, FILE_KEYS)) return refusal('unknown_key');
  if (value.version !== 1) return refusal('bad_version');
  return parseHookList(value.hooks);
}

/** What a confirmation is for. Not the id: renaming a hook changes nothing it does. */
function definitionHash(hook) {
  const canonical = JSON.stringify({
    command: hook.command,
    event: hook.event,
    files: [...hook.files].sort(),
    matcher: hook.matcher,
    timeout_seconds: hook.timeout_seconds,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

module.exports = {
  HOOK_EVENTS,
  LIMITS,
  TOOL_EVENTS,
  definitionHash,
  matcherCovers,
  parseHookList,
  parseHooksFile,
};
