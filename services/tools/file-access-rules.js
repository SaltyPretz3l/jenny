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
//
// A folder rule may leave items out (`exclusions`, schema v2; owner, 2026-12-23). An exclusion wins
// over every rule of its project, so it is checked across all of them before any grant and again
// after a disk probe (file-access-exclusions.js); the grant also names them for the sidecar's walks.

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { FileJsonStore } = require('../backend/file-json-store');
const { isPlainObject } = require('../value-utils');
const { normalizeProjectId } = require('../projects/project-schema');
const {
  MAX_PATH_CHARS,
  expandHome,
  foldFor,
  hasJennyProfileMarkerBetween,
  hasJennyProfileMarkerBetweenAsync,
  inspectExternalTarget,
  inspectExternalTargetAsync,
  isSameOrWithin,
  pathApi,
  refusalMessage,
} = require('./file-access-target');
const {
  MAX_EXCLUSIONS_PER_RULE, MAX_EXCLUSIONS_TOTAL, copyRule, excludedFrom, inspectExclusion, isLeftOut,
  listExclusions, listExclusionsAsync, newExclusionId, validExclusions,
} = require('./file-access-exclusions');

const FILE_ACCESS_SCHEMA_VERSION = 2;
const MAX_FILE_ACCESS_RULES = 200;
const RULE_KEYS = Object.freeze(['created_at', 'exclusions', 'id', 'kind', 'path', 'project_id', 'root_id']);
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

function validRule(value) {
  return isPlainObject(value) && hasExactKeys(value, RULE_KEYS)
    && RULE_ID_RE.test(value.id) && RULE_KINDS.includes(value.kind)
    && normalizeProjectId(value.project_id) === value.project_id
    && typeof value.root_id === 'string' && value.root_id.length > 0 && value.root_id.length <= 256
    && typeof value.path === 'string' && value.path.length > 0 && value.path.length <= MAX_PATH_CHARS
    && !value.path.includes('\0')
    && typeof value.created_at === 'string' && !Number.isNaN(Date.parse(value.created_at))
    && validExclusions(value);
}

// v1 -> v2: every rule left nothing out. In memory only; the next save writes v2, which an older
// Jenny reads as a newer file and grants nothing from.
function upgradeDocument(value) {
  if (!isPlainObject(value) || value.schema_version !== 1 || !Array.isArray(value.rules)) return value;
  return { ...value, schema_version: 2,
    rules: value.rules.map((rule) => (isPlainObject(rule) && !Object.hasOwn(rule, 'exclusions') ? { ...rule, exclusions: [] } : null)) };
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
    || new Set(value.rules.map((rule) => rule.id)).size !== value.rules.length
    || value.rules.reduce((sum, rule) => sum + rule.exclusions.length, 0) > MAX_EXCLUSIONS_TOTAL) {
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
  constructor(filePath, { homeDir, userDataPath, appDataPath, localAppDataPath, logger = null, fsImpl = fs, fsPromises = null, platform = process.platform } = {}) {
    this._logger = typeof logger === 'function' ? logger : null;
    this._fs = fsImpl;
    this._fsPromises = fsPromises;
    this._platform = platform;
    this._protected = { homeDir, userDataPath, appDataPath, localAppDataPath };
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
    const validation = validateDocument(upgradeDocument(read.value));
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

  _inspect(rule, rootPaths, { scanChildren = true } = {}) {
    return inspectExternalTarget(rule.path, {
      kind: rule.kind, rootPaths, ...this._protected, fsImpl: this._fs, platform: this._platform, scanChildren,
    });
  }

  _inspectAsync(rule, rootPaths, { scanChildren = true } = {}) {
    return inspectExternalTargetAsync(rule.path, {
      kind: rule.kind, rootPaths, ...this._protected, fsImpl: this._fs, fsPromises: this._fsPromises,
      platform: this._platform, scanChildren,
    });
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
      exclusions: listExclusions(rule, { fsImpl: this._fs, platform: this._platform }),
    }));
  }

  async listAsync(projectId, { rootPaths = [], rootId = '' } = {}) {
    const rules = this._rulesFor(projectId);
    const out = new Array(rules.length);
    const concurrency = Math.min(4, rules.length);
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < rules.length) {
        const index = nextIndex;
        nextIndex += 1;
        const rule = rules[index];
        out[index] = {
          id: rule.id,
          kind: rule.kind,
          path: rule.path,
          name: displayName(rule.path, this._platform),
          status: rootId && rule.root_id !== rootId ? 'folder_changed'
            : (await this._inspectAsync(rule, rootPaths)).ok ? 'ok' : 'needs_review',
          exclusions: await listExclusionsAsync(rule, { fsImpl: this._fs, platform: this._platform }),
        };
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    return out;
  }

  // `authority` is the project's captured authority (project_id, root_id, root_path).
  // `kind` is 'file' or 'folder'. A target that a rule of this project already names or holds is not saved
  // again: the error carries that rule. `exclusions` only ever comes from the record of a rule just
  // removed (Undo), so both come back in one commit.
  save({ authority, targetPath, kind = 'file', expectedRevision, exclusions = [] }) {
    if (!authority?.project_id || !authority.root_path || !authority.root_id) {
      throw new FileAccessRuleError('project_unavailable', 'The project has no folder.');
    }
    if (!RULE_KINDS.includes(kind)) throw new FileAccessRuleError('invalid_target', 'Unknown rule kind.');
    const target = inspectExternalTarget(targetPath, {
      kind, rootPaths: [authority.root_path], ...this._protected, fsImpl: this._fs, platform: this._platform,
    });
    if (!target.ok) {
      const code = target.reason === 'inside_project' || target.reason === 'too_broad' ? target.reason : 'invalid_target';
      throw new FileAccessRuleError(code, refusalMessage(kind, target.reason));
    }
    const existing = this._rulesFor(authority.project_id)
      .find((rule) => rule.root_id === authority.root_id && this._covers(rule, target.path));
    if (isLeftOut(target.path, this._rulesFor(authority.project_id), this._platform)) {
      throw new FileAccessRuleError('left_out', `This ${kind} was left out of an allowed folder. Remove that first.`);
    }
    if (existing) {
      throw new FileAccessRuleError('already_allowed', `This ${kind} is already allowed.`, { rule: copyRule(existing) });
    }
    if (this._document.rules.length >= MAX_FILE_ACCESS_RULES) {
      throw new FileAccessRuleError('capacity', `At most ${MAX_FILE_ACCESS_RULES} file access rules can be saved.`);
    }
    const rule = {
      id: `far_${randomUUID().replace(/-/gu, '')}`, kind, path: target.path,
      project_id: authority.project_id, root_id: authority.root_id,
      created_at: new Date().toISOString(), exclusions: exclusions.map((entry) => ({ ...entry })),
    };
    this._commit({ ...this._document, rules: [...this._document.rules, rule] }, expectedRevision);
    return copyRule(rule);
  }

  _replaceExclusions(rule, exclusions, expectedRevision) {
    const next = { ...rule, exclusions };
    this._commit({ ...this._document, rules: this._document.rules.map((entry) => (entry === rule ? next : entry)) }, expectedRevision);
    return copyRule(next);
  }

  // Leave one file or folder out of a folder rule of `projectId`.
  saveExclusion({ projectId, ruleId, targetPath, kind, expectedRevision }) {
    const rule = this._folderRule(projectId, ruleId);
    const target = inspectExclusion(targetPath, { rule, kind, fsImpl: this._fs, platform: this._platform });
    if (!target.ok) throw new FileAccessRuleError(target.code, target.message);
    if (isLeftOut(target.path, [rule], this._platform)) {
      throw new FileAccessRuleError('already_left_out', `This ${kind} is already left out.`);
    }
    if (rule.exclusions.length >= MAX_EXCLUSIONS_PER_RULE) {
      throw new FileAccessRuleError('capacity', `At most ${MAX_EXCLUSIONS_PER_RULE} items can be left out of one folder.`);
    }
    const exclusion = { id: newExclusionId(), kind, path: target.path };
    return this._replaceExclusions(rule, [...rule.exclusions, exclusion], expectedRevision);
  }

  _folderRule(projectId, ruleId) {
    const rule = this._rulesFor(projectId).find((entry) => entry.id === ruleId && entry.kind === 'folder');
    if (!rule) throw new FileAccessRuleError('not_found', 'The folder rule was not found.');
    return rule;
  }

  // The folder a picker for left-out items opens in.
  folderPath(projectId, ruleId) {
    return this._folderRule(projectId, ruleId).path;
  }

  removeExclusion({ ruleId, id, expectedRevision }) {
    const rule = this._document.rules.find((entry) => entry.id === ruleId);
    const exclusion = rule?.exclusions.find((entry) => entry.id === id);
    if (!exclusion) throw new FileAccessRuleError('not_found', 'The item was not found.');
    this._replaceExclusions(rule, rule.exclusions.filter((entry) => entry !== exclusion), expectedRevision);
    return { exclusion: { ...exclusion }, projectId: rule.project_id };
  }

  remove({ id, expectedRevision }) {
    const rule = this._document.rules.find((entry) => entry.id === id);
    if (!rule) throw new FileAccessRuleError('not_found', 'The rule was not found.');
    this._commit({ ...this._document, rules: this._document.rules.filter((entry) => entry.id !== id) }, expectedRevision);
    return copyRule(rule);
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
  _coveringCandidates({ projectAuthority, requestedPath, rootPaths = [], kinds = RULE_KINDS }) {
    if (this._readOnlyReason || !projectAuthority?.project_id || !projectAuthority.root_id) {
      return { early: { rule: null, reason: this._readOnlyReason ? 'rules_unavailable' : 'project_unbound' } };
    }
    const roots = [projectAuthority.root_path, ...rootPaths].filter(Boolean);
    const api = pathApi(this._platform);
    if (typeof requestedPath !== 'string' || !requestedPath || !api.isAbsolute(requestedPath)) {
      return { early: { rule: null, reason: 'not_absolute' } };
    }
    const wanted = api.resolve(requestedPath);
    if (roots.some((root) => isSameOrWithin(wanted, root, this._platform))) {
      return { early: { rule: null, reason: 'inside_project' } };
    }
    if (isLeftOut(wanted, this._rulesFor(projectAuthority.project_id), this._platform)) {
      return { early: { rule: null, reason: 'left_out' } };
    }
    const candidates = this._rulesFor(projectAuthority.project_id)
      .filter((entry) => entry.root_id === projectAuthority.root_id && kinds.includes(entry.kind)
        && this._covers(entry, wanted))
      // Every candidate is `wanted` or holds it, so the longest path is the most specific.
      .sort((left, right) => right.path.length - left.path.length);
    return { candidates, roots, wanted };
  }

  findCovering(options) {
    const resolved = this._coveringCandidates(options);
    if (resolved.early) return resolved.early;
    let reason = 'no_rule';
    for (const rule of resolved.candidates) {
      const target = this._inspect(rule, resolved.roots, { scanChildren: false });
      if (target.ok) {
        if (rule.kind === 'folder' && hasJennyProfileMarkerBetween(resolved.wanted, target.path, {
          platform: this._platform, fsImpl: this._fs,
        })) {
          reason = 'too_broad';
          continue;
        }
        return this._grant(rule, target.path);
      }
      reason = target.reason;
    }
    return { rule: null, reason };
  }

  // The answer for a matched rule, from the rules as they are now: an exclusion of any rule of the
  // project refuses the real path too, and a folder's answer names what was left out inside it.
  _grant(rule, realPath) {
    const projectRules = this._rulesFor(rule.project_id);
    if (isLeftOut(realPath, projectRules, this._platform)) return { rule: null, reason: 'left_out' };
    return { rule: copyRule(rule), path: realPath, kind: rule.kind, reason: 'rule_matched',
      excluded: rule.kind === 'folder' ? excludedFrom(realPath, projectRules, this._platform) : [] };
  }

  _ruleStillActive(rule) {
    return !this._readOnlyReason && this._document.rules.some((entry) => (
      entry.id === rule.id
      && entry.project_id === rule.project_id
      && entry.root_id === rule.root_id
      && entry.kind === rule.kind
      && entry.path === rule.path
    ));
  }

  async findCoveringAsync(options) {
    const resolved = this._coveringCandidates(options);
    if (resolved.early) return resolved.early;
    let reason = 'no_rule';
    for (const rule of resolved.candidates) {
      const target = await this._inspectAsync(rule, resolved.roots, { scanChildren: false });
      if (target.ok) {
        if (rule.kind === 'folder' && await hasJennyProfileMarkerBetweenAsync(resolved.wanted, target.path, {
          platform: this._platform, fsImpl: this._fs, fsPromises: this._fsPromises,
        })) {
          reason = 'too_broad';
          continue;
        }
        // Re-verify after async disk inspection: a rule removed while the probe was in flight never grants.
        if (this._ruleStillActive(rule)) {
          return isLeftOut(resolved.wanted, this._rulesFor(rule.project_id), this._platform)
            ? { rule: null, reason: 'left_out' } : this._grant(rule, target.path);
        }
        reason = this._readOnlyReason ? 'rules_unavailable' : 'rule_revoked';
        continue;
      }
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
  inspectExternalTargetAsync,
  isSameOrWithin,
};
