'use strict';

const { stableJson } = require('../session-runtime/contracts');
const { isRuntimeRoute } = require('../session-runtime/lanes');
const { authorityProjectRoot } = require('../skills-project-scope');

// Row 257 section 6: a child's grant is DERIVED from its parent's and may only narrow it.
// Each property has its own rule so a later wave relaxes one on purpose (worktree
// authority, an owner-picked route) instead of loosening a blanket comparison.
// Rules: read-only unless the app issued a write plan (Wave 4, `write`), which needs a parent that may write; mode, project authority, route and the execution
// snapshot equal the parent's; the tool list may shrink and never grow. A write plan names the one authority the
// child may have: the parent's own (`shared`), or the parent's with exactly the issued worktree as its root.
const TOOL_KEYS = ['disabled_tool_families', 'disabled_tools', 'enabled_tools'];

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function nameSet(value) {
  if (value === undefined) return new Set();
  return Array.isArray(value) && value.every(name => typeof name === 'string') ? new Set(value) : null;
}
function toolsNarrowed(parentPreferences, childPreferences) {
  const parent = parentPreferences == null ? {} : plain(parentPreferences);
  const child = childPreferences == null ? {} : plain(childPreferences);
  if (!parent || !child) return false;
  // A shape this validator does not know is compared whole: fail closed.
  if ([...Object.keys(parent), ...Object.keys(child)].some(key => !TOOL_KEYS.includes(key))) {
    return stableJson(parent) === stableJson(child);
  }
  for (const key of ['disabled_tools', 'disabled_tool_families']) {
    const denied = nameSet(parent[key]);
    const childDenied = nameSet(child[key]);
    if (!denied || !childDenied || [...denied].some(name => !childDenied.has(name))) return false;
  }
  if (parent.enabled_tools === undefined) return child.enabled_tools === undefined || Boolean(nameSet(child.enabled_tools));
  const allowed = nameSet(parent.enabled_tools);
  if (!allowed || child.enabled_tools === undefined) return false;
  const childAllowed = nameSet(child.enabled_tools);
  // An empty list reads as "no allowlist" where tools are resolved, so it would widen a parent's list.
  return Boolean(childAllowed) && (childAllowed.size > 0 || allowed.size === 0)
    && [...childAllowed].every(name => allowed.has(name));
}

// A General chat's per-session scratch folder belongs to that chat alone (row 261), so it is left out of the
// comparison (JB-286). A read-only child of a scratch chat may have its own (a plain child session made with the
// unified runtime off is a General chat too), and only the folder the app planned for that child
// (JB-311: never the parent's or another chat's); a child of a chat without one may not.
function executionNarrowed(parentExecution, childExecution, childScratchRoot) {
  const parent = plain(parentExecution);
  const child = plain(childExecution);
  if (!parent || !child) return stableJson(parentExecution) === stableJson(childExecution);
  if (Object.hasOwn(child, 'general_scratch_root') && (!Object.hasOwn(parent, 'general_scratch_root')
    || !childScratchRoot || child.general_scratch_root !== childScratchRoot)) return false;
  const { general_scratch_root: _parentScratch, ...parentShared } = parent;
  const { general_scratch_root: _childScratch, ...childShared } = child;
  return stableJson(childShared) === stableJson(parentShared);
}

const ROOT_KEYS = ['root_path', 'root_id', 'device_id', 'inode'];
// The worktree child's snapshot: the parent's with the issued root in place of its own. Its policy may lack the
// parent's grants bound to the project folder, never hold another; its project skills come from its own root.
function worktreeExecutionNarrowed(parentExecution, childExecution, authority) {
  const parent = plain(parentExecution);
  const child = plain(childExecution);
  const parentPolicy = plain(parent?.tool_policy_snapshot);
  const childPolicy = plain(child?.tool_policy_snapshot);
  if (!parentPolicy || !childPolicy || !Array.isArray(parentPolicy.rules) || !Array.isArray(childPolicy.rules)) return false;
  const rules = new Set(parentPolicy.rules.map(rule => stableJson(rule)));
  if (!childPolicy.rules.every(rule => rules.has(stableJson(rule)))) return false;
  const kept = new Set(childPolicy.rules.map(rule => stableJson(rule)));
  if (parentPolicy.rules.some(rule => rule?.decision !== 'auto' && !kept.has(stableJson(rule)))) return false;
  const expected = { ...parent, ...Object.fromEntries(ROOT_KEYS.map(key => [key, authority[key]])),
    tool_policy_snapshot: { ...parentPolicy, rules: childPolicy.rules },
    ...(plain(parent.skills_config) ? { skills_config: { ...parent.skills_config,
      ...(parent.skills_config.skills_project_root ? { skills_project_root: authorityProjectRoot(authority) } : {}) } } : {}) };
  return stableJson(child) === stableJson(expected);
}

// The first property a write plan does not cover, or null.
function writeViolation(parent, child, write) {
  if (child.readOnly !== false || parent.readOnly !== false) return 'read_only';
  if (child.approvalMode === 'auto_run' && parent.approvalMode !== 'auto_run') return 'approval';
  const own = plain(write.authority);
  const base = plain(parent.authority);
  if (!own || !base || own.project_id !== base.project_id || own.root_revision !== base.root_revision
    || stableJson(child.authority) !== stableJson(own)) return 'authority';
  if (write.kind === 'shared') return stableJson(own) === stableJson(base) ? null : 'authority';
  return write.kind === 'worktree' && own.root_path && own.root_id !== base.root_id ? null : 'authority';
}

// Returns the first property the child would widen, or null when the grant is a valid derivation.
function childGrantViolation({ parent, child, write = null, childScratchRoot = null } = {}) {
  if (!parent || !child) return 'grant';
  if (!write && child.readOnly !== true) return 'read_only';
  if (child.mode !== parent.mode) return 'mode';
  const violation = write ? writeViolation(parent, child, write) : null;
  if (violation) return violation;
  if (!write && stableJson(child.authority) !== stableJson(parent.authority)) return 'authority';
  if (!isRuntimeRoute(child.route) || stableJson(child.route) !== stableJson(parent.route)) return 'route';
  if (write?.kind === 'worktree' ? !worktreeExecutionNarrowed(parent.execution, child.execution, write.authority)
    : !executionNarrowed(parent.execution, child.execution, childScratchRoot)) return 'execution';
  if (!toolsNarrowed(parent.toolPreferences, child.toolPreferences)) return 'tools';
  return null;
}

module.exports = { childGrantViolation, toolsNarrowed }; // toolsNarrowed: exported for its test
