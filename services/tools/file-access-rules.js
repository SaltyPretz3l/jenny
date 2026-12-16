'use strict';

// Row 252: files and folders outside a project's folder that Jenny may read in that project's
// chats. Only desktop Settings creates a rule (tools IPC); a model, an import, Remote Control
// and hosted or Team hosts never do. A rule names one regular file (checkpoint 1) or one folder
// and everything in it (checkpoint 2) by its resolved path, and is bound to one project and the
// folder that project had when the rule was saved: rebinding the project's folder leaves the
// rule unused until it is saved again. A folder rule matches by whole path components, so
// `D:\Ref` never covers `D:\Reference`; what is inside it is checked again by the sidecar,
// which reads through a guard rooted at that folder (links out of it, credentials files).
//
// The rules live in their own file, not in tool-permissions.json, so an older Jenny keeps
// reading its permission document, and an export or import of permissions never carries one.
// Each check re-reads the target from disk (inspectExternalTarget): a link, a junction, a
// folder or a missing file at the named path is refused, while an editor save that
// replaces the file in place keeps it readable (owner, 2026-12-15).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { FileJsonStore } = require('../backend/file-json-store');
const { isPlainObject } = require('../value-utils');
const { normalizeProjectId } = require('../projects/project-schema');

const FILE_ACCESS_SCHEMA_VERSION = 1;
const MAX_FILE_ACCESS_RULES = 200;
const MAX_PATH_CHARS = 4096;
const RULE_KEYS = Object.freeze(['created_at', 'id', 'kind', 'path', 'project_id', 'root_id']);
const DOCUMENT_KEYS = Object.freeze(['revision', 'rules', 'schema_version']);
const RULE_ID_RE = /^far_[0-9a-f]{32}$/u;
const RULE_KINDS = Object.freeze(['file', 'folder']);

class FileAccessRuleError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'FileAccessRuleError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function hasExactKeys(value, keys) {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, index) => key === keys[index]);
}

function foldFor(platform) {
  return platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
}

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

// Is `candidate` the root itself or inside it (by whole path components)?
function isSameOrWithin(candidate, root, platform) {
  const api = pathApi(platform);
  // A relative or drive-relative spelling (`D:Ref`) is never inside anything.
  if (!root || !api.isAbsolute(candidate)) return false;
  const fold = foldFor(platform);
  const relative = api.relative(fold(api.resolve(root)), fold(api.resolve(candidate)));
  // `..notes.txt` is a name inside the root; only `..` itself or `..` plus a separator leaves it.
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

// `~`, `~/x` and `~\\x` name the user's home folder, as the sidecar reads them (desktop only).
function expandHome(rawPath, homeDir = os.homedir()) {
  if (typeof rawPath !== 'string' || !/^~(?:$|[\\/])/u.test(rawPath) || !homeDir) return rawPath;
  return homeDir + rawPath.slice(1);
}

// The one target check, used when a rule is saved, when Settings lists it and on every read.
// `kind` is 'file' or 'folder'. Returns { ok: true, path } with the real path, or { ok: false, reason }.
function inspectExternalTarget(rawPath, {
  kind = 'file', rootPaths = [], fsImpl = fs, platform = process.platform,
} = {}) {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.length > MAX_PATH_CHARS || rawPath.includes('\0')) {
    return { ok: false, reason: 'invalid_path' };
  }
  const api = pathApi(platform);
  if (!api.isAbsolute(rawPath)) return { ok: false, reason: 'not_absolute' };
  // UNC shares and device namespaces (\\server\share, \\?\, \\.\) are refused on Windows.
  if (platform === 'win32' && /^[\\/]{2}/u.test(rawPath)) return { ok: false, reason: 'network_or_device_path' };
  const normalized = api.resolve(rawPath);
  if (rootPaths.some((root) => isSameOrWithin(normalized, root, platform))) return { ok: false, reason: 'inside_project' };
  // A whole drive or filesystem root is not one folder of reference material.
  if (kind === 'folder' && api.parse(normalized).root === normalized) return { ok: false, reason: 'too_broad' };
  let real;
  let status;
  try {
    real = fsImpl.realpathSync.native(normalized);
    status = fsImpl.lstatSync(real);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'not_found' : 'unreadable' };
  }
  // A link or junction anywhere on the path resolves elsewhere: refused, not followed.
  const fold = foldFor(platform);
  if (fold(real) !== fold(normalized)) return { ok: false, reason: 'link_in_path' };
  // The real path equals `normalized`, which was already checked against the roots above.
  const plain = kind === 'folder' ? status.isDirectory() : status.isFile();
  if (status.isSymbolicLink() || !plain) return { ok: false, reason: kind === 'folder' ? 'not_folder' : 'not_regular_file' };
  return { ok: true, path: real };
}

function validRule(value) {
  return isPlainObject(value) && hasExactKeys(value, RULE_KEYS)
    && RULE_ID_RE.test(value.id) && RULE_KINDS.includes(value.kind)
    && normalizeProjectId(value.project_id) === value.project_id
    && typeof value.root_id === 'string' && value.root_id.length > 0 && value.root_id.length <= 256
    && typeof value.path === 'string' && value.path.length > 0 && value.path.length <= MAX_PATH_CHARS
    && !value.path.includes('\0')
    && typeof value.created_at === 'string' && !Number.isNaN(Date.parse(value.created_at));
}

function validateDocument(value) {
  if (!isPlainObject(value)) return { ok: false, reason: 'invalid_schema' };
  if (Number.isSafeInteger(value.schema_version) && value.schema_version > FILE_ACCESS_SCHEMA_VERSION) {
    return { ok: false, reason: 'future_schema' };
  }
  if (value.schema_version !== FILE_ACCESS_SCHEMA_VERSION || !hasExactKeys(value, DOCUMENT_KEYS)) {
    return { ok: false, reason: 'invalid_schema' };
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) return { ok: false, reason: 'invalid_revision' };
  if (!Array.isArray(value.rules) || value.rules.length > MAX_FILE_ACCESS_RULES
    || !value.rules.every(validRule)
    || new Set(value.rules.map((rule) => rule.id)).size !== value.rules.length) {
    return { ok: false, reason: 'invalid_rules' };
  }
  return { ok: true, document: JSON.parse(JSON.stringify(value)) };
}

function emptyDocument() {
  return { schema_version: FILE_ACCESS_SCHEMA_VERSION, revision: 0, rules: [] };
}

function displayName(rulePath, platform) {
  return pathApi(platform).basename(rulePath) || rulePath;
}

class FileAccessRuleStore {
  constructor(filePath, { logger = null, fsImpl = fs, platform = process.platform } = {}) {
    this._logger = typeof logger === 'function' ? logger : null;
    this._fs = fsImpl;
    this._platform = platform;
    this._fold = foldFor(platform);
    this._store = new FileJsonStore(filePath, { logger: this._logger });
    this._document = emptyDocument();
    this._readOnlyReason = null;
    const read = this._store.readWithStatus(null);
    if (read.missing) return;
    if (read.corrupted || read.unreadable) {
      this._markReadOnly('unreadable_or_corrupt');
      return;
    }
    const validation = validateDocument(read.value);
    if (!validation.ok) {
      this._markReadOnly(validation.reason);
      return;
    }
    this._document = validation.document;
  }

  _markReadOnly(reason) {
    this._readOnlyReason = reason;
    try { this._logger?.('WARN', 'file_access_rules.read_only', { reason }); } catch (_error) { /* stays closed */ }
  }

  get readOnlyReason() { return this._readOnlyReason; }

  get revision() { return this._document.revision; }

  _rulesFor(projectId) {
    return this._document.rules.filter((rule) => rule.project_id === projectId);
  }

  _inspect(rule, rootPaths) {
    return inspectExternalTarget(rule.path, { kind: rule.kind, rootPaths, fsImpl: this._fs, platform: this._platform });
  }

  // Does `rule` name `target` (a file rule) or hold it (a folder rule)? Lexical, by whole components.
  _covers(rule, target) {
    return rule.kind === 'folder' ? isSameOrWithin(target, rule.path, this._platform)
      : this._fold(rule.path) === this._fold(target);
  }

  _commit(next, expectedRevision) {
    if (this._readOnlyReason) throw new FileAccessRuleError('read_only', 'File access rules are read-only.');
    if (expectedRevision !== this._document.revision) {
      throw new FileAccessRuleError('stale_revision', 'File access rules changed since they were read.');
    }
    next.revision = this._document.revision + 1;
    const validation = validateDocument(next);
    if (!validation.ok) throw new FileAccessRuleError('invalid', `File access rules are invalid: ${validation.reason}`);
    const written = this._store.write(validation.document);
    if (!written || written.durable !== true) {
      throw new FileAccessRuleError('not_durable', 'File access rules did not reach durable storage.');
    }
    this._document = validation.document;
  }

  // Settings rows for one project, each with whether it still applies: `folder_changed` when the project's
  // folder was rebound since it was saved (it no longer grants anything), `needs_review` when its target is
  // no longer a plain file (or plain folder).
  list(projectId, { rootPaths = [], rootId = '' } = {}) {
    return this._rulesFor(projectId).map((rule) => ({
      id: rule.id,
      kind: rule.kind,
      path: rule.path,
      name: displayName(rule.path, this._platform),
      status: rootId && rule.root_id !== rootId ? 'folder_changed'
        : this._inspect(rule, rootPaths).ok ? 'ok' : 'needs_review',
    }));
  }

  // `authority` is the project's captured authority (project_id, root_id, root_path).
  // `kind` is 'file' or 'folder'. A target that a rule of this project already names or holds is not saved
  // again: the error carries that rule.
  save({ authority, targetPath, kind = 'file', expectedRevision }) {
    if (!authority?.project_id || !authority.root_path || !authority.root_id) {
      throw new FileAccessRuleError('project_unavailable', 'The project has no folder.');
    }
    if (!RULE_KINDS.includes(kind)) throw new FileAccessRuleError('invalid_target', 'Unknown rule kind.');
    const target = inspectExternalTarget(targetPath, {
      kind, rootPaths: [authority.root_path], fsImpl: this._fs, platform: this._platform,
    });
    if (!target.ok) {
      const code = target.reason === 'inside_project' || target.reason === 'too_broad' ? target.reason : 'invalid_target';
      throw new FileAccessRuleError(code, `The ${kind} cannot be allowed (${target.reason}).`);
    }
    const existing = this._rulesFor(authority.project_id)
      .find((rule) => rule.root_id === authority.root_id && this._covers(rule, target.path));
    if (existing) {
      throw new FileAccessRuleError('already_allowed', `This ${kind} is already allowed.`, { rule: { ...existing } });
    }
    if (this._document.rules.length >= MAX_FILE_ACCESS_RULES) {
      throw new FileAccessRuleError('capacity', `At most ${MAX_FILE_ACCESS_RULES} file access rules can be saved.`);
    }
    const rule = {
      id: `far_${randomUUID().replace(/-/gu, '')}`, kind, path: target.path,
      project_id: authority.project_id, root_id: authority.root_id,
      created_at: new Date().toISOString(),
    };
    this._commit({ ...this._document, rules: [...this._document.rules, rule] }, expectedRevision);
    return { ...rule };
  }

  remove({ id, expectedRevision }) {
    const rule = this._document.rules.find((entry) => entry.id === id);
    if (!rule) throw new FileAccessRuleError('not_found', 'The rule was not found.');
    this._commit({ ...this._document, rules: this._document.rules.filter((entry) => entry.id !== id) }, expectedRevision);
    return { ...rule };
  }

  // Memory only, no disk: whether any saved rule names or holds this path. A read matches a rule only when
  // its path is the rule's or, for a folder rule, under it (links are refused), so anything else can skip the
  // disk and authority checks.
  mayCover(requestedPath, { kinds = RULE_KINDS } = {}) {
    if (this._readOnlyReason || typeof requestedPath !== 'string' || !this._document.rules.length) return false;
    const wanted = pathApi(this._platform).resolve(requestedPath);
    return this._document.rules.some((entry) => kinds.includes(entry.kind) && this._covers(entry, wanted));
  }

  // The rule that lets this project read `requestedPath` right now, or null. `projectAuthority` is the
  // project's current authority (its folder may have been rebound); `rootPaths` are folders the read
  // must not reach into through a rule (the project folder and the chat's own root). `kinds` are the rule
  // kinds the calling tool may use: a listing or a search is covered only by a folder rule. A file rule is
  // answered with the file's real path; a folder rule with the folder's, and the sidecar checks the rest.
  findCovering({ projectAuthority, requestedPath, rootPaths = [], kinds = RULE_KINDS }) {
    if (this._readOnlyReason || !projectAuthority?.project_id || !projectAuthority.root_id) {
      return { rule: null, reason: this._readOnlyReason ? 'rules_unavailable' : 'project_unbound' };
    }
    const roots = [projectAuthority.root_path, ...rootPaths].filter(Boolean);
    const api = pathApi(this._platform);
    if (typeof requestedPath !== 'string' || !requestedPath || !api.isAbsolute(requestedPath)) {
      return { rule: null, reason: 'not_absolute' };
    }
    const wanted = api.resolve(requestedPath);
    if (roots.some((root) => isSameOrWithin(wanted, root, this._platform))) return { rule: null, reason: 'inside_project' };
    const candidates = this._rulesFor(projectAuthority.project_id)
      .filter((entry) => entry.root_id === projectAuthority.root_id && kinds.includes(entry.kind)
        && this._covers(entry, wanted))
      // Every candidate is `wanted` or holds it, so the longest path is the most specific.
      .sort((left, right) => right.path.length - left.path.length);
    let reason = 'no_rule';
    for (const rule of candidates) {
      const target = this._inspect(rule, roots);
      if (target.ok) return { rule: { ...rule }, path: target.path, kind: rule.kind, reason: 'rule_matched' };
      reason = target.reason;
    }
    return { rule: null, reason };
  }
}

module.exports = {
  FILE_ACCESS_SCHEMA_VERSION,
  FileAccessRuleError,
  FileAccessRuleStore,
  MAX_FILE_ACCESS_RULES,
  expandHome,
  inspectExternalTarget,
  isSameOrWithin,
};
