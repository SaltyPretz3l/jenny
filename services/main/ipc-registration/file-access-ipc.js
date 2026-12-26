'use strict';

// Row 252: the Settings side of file access rules (services/tools/file-access-rules.js).
// Only these renderer calls change a rule or what it leaves out, and only from the trusted desktop window (the
// shared IPC authorizer). The picker runs here, in main, and Save takes only a path main itself
// offered, of the kind and for the use it was offered as: the file or folder just picked, or a rule or
// left-out item just removed (for Undo, which brings a folder back with everything it left out). Save then re-checks the target from disk. Answers never throw for a refusal: they resolve `{ ok: false, error: { code, message } }`.

const { FileAccessRuleError } = require('../../tools/file-access-rules');
const { ProjectToolRuleError } = require('../../tools/project-tool-rules');
const { evaluatePolicy } = require('../../tools/tool-policy-evaluator');
const { manifestEntry } = require('../../tools/tool-manifest-index');

const EMPTY_SNAPSHOT = Object.freeze({ version: 1, legacy_policies: {}, rules: [] });

function refusal(code, message) {
  return { ok: false, error: { code, message: String(message || code).slice(0, 300) } };
}

function fromError(error) {
  if (error instanceof FileAccessRuleError || error instanceof ProjectToolRuleError) {
    return { ...refusal(error.code, error.message), ...(error.rule ? { rule: error.rule } : {}) };
  }
  // Never a raw message: it can name the app's data folder.
  if (error?.code && /^CMP-/u.test(String(error.code))) return refusal('project_unavailable', 'The project is not available.');
  return refusal('failed', 'The change could not be saved.');
}

function trimmedId(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// The default each saved rule's tool goes back to with no saved rule: 'auto' or 'ask' (row 252 F3).
function defaultDecisions(saved) {
  const names = new Set([
    ...Object.keys(saved?.policies || {}),
    ...(saved?.rules || []).map((rule) => rule?.match?.tool_id),
    ...(saved?.scoped_grants || []).map((grant) => String(grant?.tool_name || '').split(':')[0]),
  ].filter((name) => typeof name === 'string' && name && name !== '*'));
  const decisions = {};
  for (const name of names) {
    const entry = manifestEntry(name);
    if (!entry) continue;
    const { decision } = evaluatePolicy({ descriptor: entry, snapshot: EMPTY_SNAPSHOT });
    if (decision === 'auto' || decision === 'ask') decisions[name] = decision;
  }
  return decisions;
}

function fileAccessHandlers({ toolPermissionStore, backendService, pickFile }) {
  const rules = () => toolPermissionStore?.fileAccessRules || null;
  const captureProject = (projectId) => {
    const authority = backendService?.projectAuthority?.captureProject?.(projectId);
    if (!authority?.root_path) throw new FileAccessRuleError('project_unavailable', 'The project has no folder.');
    return authority;
  };
  const unavailable = () => refusal('unavailable', 'File access rules are unavailable in this window.');
  // Targets main offered to the renderer and that Save may take: the latest pick, recent removals.
  // Each key is `<project>:<rule it is left out of, or empty>:<kind>:<path>`, so a path picked as a file is
  // never saved as a folder rule, and one picked to be left out is never allowed.
  const offered = new Map();
  const offerKey = (projectId, ruleId, kind, target) => `${projectId}:${ruleId}:${kind}:${target}`;
  const offer = (key, exclusions = []) => {
    offered.delete(key);
    offered.set(key, exclusions);
    if (offered.size > 16) offered.delete(offered.keys().next().value);
  };
  const kindOf = (request) => (request?.kind === 'folder' ? 'folder' : 'file');
  return {
    'tools.listFileAccessRules': async (_, request) => {
      const store = rules();
      if (!store) return unavailable();
      try {
        const authority = captureProject(trimmedId(request?.projectId));
        // Capture revision and readOnlyReason with the same snapshot listAsync inspects so a
        // concurrent mutation while disk probes are in flight still trips stale_revision.
        const revision = store.revision;
        const readOnlyReason = store.readOnlyReason;
        const list = typeof store.listAsync === 'function'
          ? await store.listAsync(authority.project_id, { rootPaths: [authority.root_path], rootId: authority.root_id })
          : store.list(authority.project_id, { rootPaths: [authority.root_path], rootId: authority.root_id });
        return { ok: true, revision, read_only_reason: readOnlyReason, rules: list };
      } catch (error) {
        return fromError(error);
      }
    },
    'tools.pickFileAccessTarget': async (_, request) => {
      if (!rules() || typeof pickFile !== 'function') return unavailable();
      const kind = kindOf(request);
      try {
        const projectId = trimmedId(request?.projectId);
        captureProject(projectId);
        const ruleId = trimmedId(request?.ruleId);
        const folder = ruleId ? rules().folderPath(projectId, ruleId) : '';
        const picked = await pickFile({ ...(folder ? { defaultPath: folder } : {}), properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'dontAddToRecent'] });
        const chosen = Array.isArray(picked?.filePaths) ? picked.filePaths[0] : '';
        if (picked?.canceled || typeof chosen !== 'string' || !chosen) return { ok: false, cancelled: true };
        offer(offerKey(projectId, ruleId, kind, chosen));
        return { ok: true, kind, path: chosen, name: require('node:path').basename(chosen) || chosen };
      } catch (error) {
        return fromError(error);
      }
    },
    'tools.saveFileAccessRule': (_, request) => {
      const store = rules();
      if (!store) return unavailable();
      const kind = kindOf(request);
      const projectId = trimmedId(request?.projectId);
      const key = offerKey(projectId, '', kind, request?.path);
      if (typeof request?.path !== 'string' || !offered.has(key)) {
        return refusal('not_offered', 'Choose it with Add… first.');
      }
      try {
        const rule = store.save({
          authority: captureProject(projectId),
          targetPath: request?.path,
          kind,
          expectedRevision: request?.expectedRevision,
          exclusions: offered.get(key),
        });
        offered.delete(key);
        return { ok: true, revision: store.revision, rule };
      } catch (error) {
        return fromError(error);
      }
    },
    'tools.removeFileAccessRule': (_, request) => {
      const store = rules();
      if (!store) return unavailable();
      try {
        const rule = store.remove({ id: trimmedId(request?.id), expectedRevision: request?.expectedRevision });
        offer(offerKey(rule.project_id, '', rule.kind, rule.path), rule.exclusions);
        return { ok: true, revision: store.revision, removed: true, rule };
      } catch (error) {
        return fromError(error);
      }
    },
    'tools.saveFileAccessExclusion': (_, request) => {
      const store = rules();
      if (!store) return unavailable();
      const kind = kindOf(request);
      const projectId = trimmedId(request?.projectId);
      const ruleId = trimmedId(request?.ruleId);
      const key = offerKey(projectId, ruleId, kind, request?.path);
      if (!ruleId || typeof request?.path !== 'string' || !offered.has(key)) {
        return refusal('not_offered', 'Choose it with Leave out… first.');
      }
      try {
        const rule = store.saveExclusion({ projectId, ruleId, targetPath: request.path, kind,
          expectedRevision: request?.expectedRevision });
        offered.delete(key);
        return { ok: true, revision: store.revision, rule };
      } catch (error) {
        return fromError(error);
      }
    },
    'tools.removeFileAccessExclusion': (_, request) => {
      const store = rules();
      if (!store) return unavailable();
      try {
        const ruleId = trimmedId(request?.ruleId);
        const { exclusion, projectId } = store.removeExclusion({ ruleId, id: trimmedId(request?.id),
          expectedRevision: request?.expectedRevision });
        offer(offerKey(projectId, ruleId, exclusion.kind, exclusion.path));
        return { ok: true, revision: store.revision, exclusion };
      } catch (error) {
        return fromError(error);
      }
    },
  };
}

module.exports = { defaultDecisions, fileAccessHandlers, fromError, refusal };
