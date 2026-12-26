'use strict';

// Row 252: a granted check of a read whose path is absolute (or `~`-relative) and outside the
// chat's folder carries `external_read: { version: 2, kind, path, excluded }` when a file access rule
// (services/tools/file-access-rules.js) lets this chat's project read it. `kind: 'file'` names
// the one file `read_file` may open; `kind: 'folder'` names the allowed folder that `read_file`,
// `list_dir`, `glob_files` and `grep_search` may read inside (a listing or search only through
// a folder rule); `excluded` lists the items inside it the owner left out, which those tools drop
// without naming them. The sidecar holds it for that one call only
// (sidecar/ai/tools/external_read_grant.py), and no rule means no field: the call then fails as
// outside the project. Only the per-call check (no `kind`, phase `check`) is touched; every
// other answer passes through unchanged. Diagnostics carry the rule id and outcome, never the path.

const path = require('node:path');
const { expandHome } = require('../tools/file-access-rules');

const EXTERNAL_READ_KEY = 'external_read';
const EXTERNAL_READ_VERSION = 2;
// The rule kinds each read tool may use.
const EXTERNAL_READ_TOOLS = new Map([
  ['read_file', ['file', 'folder']],
  ['list_dir', ['folder']],
  ['glob_files', ['folder']],
  ['grep_search', ['folder']],
]);

function requestedReadPath(params) {
  if (params?.kind !== undefined || params?.phase !== 'check' || !EXTERNAL_READ_TOOLS.has(params?.tool_name)) return null;
  const value = expandHome(typeof params.arguments?.path === 'string' ? params.arguments.path.trim() : '');
  return value && path.isAbsolute(value) ? value : null;
}

function resolveExternalReadContext(result, params, deps) {
  const requested = requestedReadPath(params);
  const kinds = EXTERNAL_READ_TOOLS.get(params?.tool_name);
  // Most reads name no saved rule's path: no authority capture and no disk probe for them.
  if (!requested || result?.status !== 'granted' || !deps?.rules?.mayCover?.(requested, { kinds })) return null;
  const log = (outcome, details = {}) => {
    try { deps.log?.('INFO', 'tools.external_read', { outcome, ...details }); } catch (_error) { /* never alters the answer */ }
  };
  let sessionAuthority;
  let projectAuthority;
  try {
    sessionAuthority = deps.sessionAuthority();
    if (!sessionAuthority?.project_id || !sessionAuthority.root_path) return null;
    projectAuthority = deps.captureProject(sessionAuthority.project_id);
  } catch (_error) {
    log('authority_unavailable');
    return null;
  }
  return { requested, kinds, sessionAuthority, projectAuthority, log };
}

function applyCoveringResult(result, covering, log) {
  // Inside the chat's own folder is the ordinary read: nothing to add.
  if (covering.reason === 'inside_project') return result;
  if (!covering.rule) {
    log('refused', { reason: covering.reason });
    return result;
  }
  log('granted', { rule_id: covering.rule.id, kind: covering.kind });
  return { ...result, [EXTERNAL_READ_KEY]: { version: EXTERNAL_READ_VERSION, kind: covering.kind, path: covering.path,
    excluded: covering.excluded || [] } };
}

// `deps`: { rules, captureProject(projectId), sessionAuthority() -> the request's current authority, log }.
function attachExternalRead(result, params, deps) {
  const ctx = resolveExternalReadContext(result, params, deps);
  if (!ctx) return result;
  const covering = deps.rules.findCovering({
    projectAuthority: ctx.projectAuthority, requestedPath: ctx.requested,
    rootPaths: [ctx.sessionAuthority.root_path], kinds: ctx.kinds,
  });
  return applyCoveringResult(result, covering, ctx.log);
}

// JB-090: async twin so covered external reads inspect disk without blocking the main process.
async function attachExternalReadAsync(result, params, deps) {
  const ctx = resolveExternalReadContext(result, params, deps);
  if (!ctx) return result;
  const query = {
    projectAuthority: ctx.projectAuthority, requestedPath: ctx.requested,
    rootPaths: [ctx.sessionAuthority.root_path], kinds: ctx.kinds,
  };
  const covering = typeof deps.rules.findCoveringAsync === 'function'
    ? await deps.rules.findCoveringAsync(query)
    : deps.rules.findCovering(query);
  if (covering.rule) {
    // Re-verify session and project authority after the async disk probe so a concurrent
    // cancellation or project root rebind never attaches a stale grant.
    try {
      const currentSession = deps.sessionAuthority();
      const currentProject = currentSession?.project_id ? deps.captureProject(currentSession.project_id) : null;
      if (!currentSession?.root_path
        || currentSession.project_id !== ctx.sessionAuthority.project_id
        || currentSession.root_path !== ctx.sessionAuthority.root_path
        || !currentProject
        || currentProject.project_id !== ctx.projectAuthority.project_id
        || currentProject.root_id !== ctx.projectAuthority.root_id
        || currentProject.root_revision !== ctx.projectAuthority.root_revision) {
        ctx.log('authority_unavailable');
        return result;
      }
    } catch (_error) {
      ctx.log('authority_unavailable');
      return result;
    }
  }
  return applyCoveringResult(result, covering, ctx.log);
}

// Wrap a runtime.operation handler: the answer may be a promise (the gateway path).
function withExternalReadGrant(handler, depsFactory) {
  return (params) => {
    const answer = handler(params);
    const requested = requestedReadPath(params);
    if (!requested) return answer;
    const kinds = EXTERNAL_READ_TOOLS.get(params?.tool_name);
    const apply = (result) => {
      if (result?.status !== 'granted') return result;
      const deps = depsFactory();
      if (!deps?.rules?.mayCover?.(requested, { kinds })) return result;
      return attachExternalReadAsync(result, params, deps);
    };
    return answer && typeof answer.then === 'function' ? answer.then(apply) : apply(answer);
  };
}

module.exports = {
  EXTERNAL_READ_KEY,
  EXTERNAL_READ_VERSION,
  attachExternalRead,
  attachExternalReadAsync,
  withExternalReadGrant,
};
