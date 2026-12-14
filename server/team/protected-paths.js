'use strict';

// A team project's protected paths (row 223 Phase 5, TEAM_COLLABORATION_OVERHAUL_2026-12-07.md 3.5): folders or
// files an agent's write or edit may never reach without a person deciding. Pure: no filesystem call.
//
// The comparison here is the opposite of the "Always allowed" rules' (project-rules-match.js). A rule ALLOWS, so it
// compares exactly, code unit for code unit: a spelling that differs from the rule's folder is not matched and a
// person is asked. A protected path BLOCKS, so it compares case-insensitively: on a case-insensitive volume
// `CONFIG/prod.json` reaches the folder `config`, and missing that match would let the write through. Wider is safer
// when blocking, so two segments are equal when their lower-case forms, their upper-case forms or their upload fold
// (path-segments.js foldKey: NFKC, then per code point) agree.
//
// Anything the rules matcher cannot compare safely (a hidden segment, a `~` short name such as `CONFI~1` or `GIT~1`
// that may alias a protected or hidden folder, an absolute path outside the root, a `..` or empty segment, control
// characters) has no target here, and a call with no target is treated as protected: the verdict fails closed. The
// validators below take the same folder rules as a rule's folder (1 to 8 segments, no hidden segment) and refuse null,
// since a protected path must name something, and a `~`, since a short name in the list would protect nothing.

const { foldKey } = require('./path-segments');
const { targetSegments, validateFolder } = require('./project-rules-match');
const { LIMITS } = require('./collab-contract');

const INVALID = Object.freeze({ ok: false, reason: 'team_protected_path_invalid' });

// One protected path as an admin typed it, stored exactly as given.
function validateProtectedPath(value) {
  if (value === null || !validateFolder(value).ok || value.includes('~')) return { ...INVALID };
  return { ok: true, path: value };
}

// Case-insensitive equality of two path segments: wider than any one file system, on purpose.
function segmentsEqual(left, right) {
  return left.toLowerCase() === right.toLowerCase() || left.toUpperCase() === right.toUpperCase()
    || foldKey(left) === foldKey(right);
}

const pathsEqual = (left, right) => left.length === right.length
  && left.every((part, index) => segmentsEqual(part, right[index]));

// A list of protected paths: an array of at most PROTECTED_PATHS_MAX valid paths, none repeated under the
// case-insensitive comparison.
function validateProtectedPaths(list) {
  if (!Array.isArray(list) || list.length > LIMITS.PROTECTED_PATHS_MAX) return { ...INVALID };
  const seen = [];
  for (const path of list) {
    if (!validateProtectedPath(path).ok) return { ...INVALID };
    const parts = path.split('/');
    if (seen.some((prior) => pathsEqual(prior, parts))) return { ...INVALID };
    seen.push(parts);
  }
  return { ok: true };
}

// Is this tool-call path value protected? A value with no comparable target is protected (`no_target`); else a
// protected path whose segments are a prefix of the target's (equal length counts, so a path may name a file)
// protects it (`match`).
function protectedVerdict(protectedPaths, value, options = {}) {
  const segments = targetSegments(value, options);
  if (segments === null) return { protected: true, reason: 'no_target' };
  for (const path of Array.isArray(protectedPaths) ? protectedPaths : []) {
    if (typeof path !== 'string') continue;
    const parts = path.split('/');
    if (parts.length <= segments.length && parts.every((part, index) => segmentsEqual(part, segments[index]))) {
      return { protected: true, reason: 'match', path };
    }
  }
  return { protected: false };
}

module.exports = { protectedVerdict, validateProtectedPath, validateProtectedPaths };
