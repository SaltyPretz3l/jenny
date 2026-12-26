'use strict';

// new-test-file: new surface (services/backend/runtime-child-grant.js, row 257 section 6).

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { authorityProjectRoot } = require('../services/skills-project-scope');
const { captureRuntimeRoute } = require('../services/session-runtime/lanes');
const { childGrantViolation, toolsNarrowed } = require('../services/backend/runtime-child-grant');

const routeInput = { configuration_revision: 'rev1', engine_type: 'ollama', provider_id: 'local',
  requires_gpu: true, resource_class: 'local' };
function grant(overrides = {}) {
  return { readOnly: true, mode: 'assist', authority: { project_id: 'p1', root_id: 'r1', root_revision: 1 },
    route: captureRuntimeRoute(routeInput), execution: { tool_policy_snapshot: { version: 3 } },
    toolPreferences: { disabled_tools: ['terminal_run'] }, ...overrides };
}

test('an identical read-only child grant is a valid derivation', () => {
  assert.equal(childGrantViolation({ parent: grant(), child: grant() }), null);
});

test('each property the child would widen is named', () => {
  const parent = grant();
  assert.equal(childGrantViolation({ parent, child: grant({ readOnly: false }) }), 'read_only');
  assert.equal(childGrantViolation({ parent, child: grant({ mode: 'plan' }) }), 'mode');
  assert.equal(childGrantViolation({ parent,
    child: grant({ authority: { project_id: 'p1', root_id: 'r2', root_revision: 1 } }) }), 'authority');
  assert.equal(childGrantViolation({ parent,
    child: grant({ route: captureRuntimeRoute({ ...routeInput, provider_id: 'other' }) }) }), 'route');
  assert.equal(childGrantViolation({ parent,
    child: grant({ execution: { tool_policy_snapshot: { version: 4 } } }) }), 'execution');
  assert.equal(childGrantViolation({ parent, child: grant({ toolPreferences: null }) }), 'tools');
  assert.equal(childGrantViolation({ parent }), 'grant');
});

test('a parent General chat scratch root is not part of the grant; only its child may carry its own (JB-286)', () => {
  const execution = { tool_policy_snapshot: { version: 3 } };
  const scratchParent = grant({ execution: { ...execution, general_scratch_root: 'C:/scratch/s1' } });
  assert.equal(childGrantViolation({ parent: scratchParent, child: grant() }), null);
  const own = { childScratchRoot: 'C:/scratch/c1' };
  assert.equal(childGrantViolation({ ...own, parent: scratchParent,
    child: grant({ execution: { ...execution, general_scratch_root: 'C:/scratch/c1' } }) }), null);
  // JB-311: only the folder planned for this child; not its parent's, another chat's, or one nobody planned.
  for (const [root, plan] of [['C:/scratch/s1', own], ['C:/scratch/other', own], ['C:/scratch/c1', {}]]) {
    assert.equal(childGrantViolation({ ...plan, parent: scratchParent,
      child: grant({ execution: { ...execution, general_scratch_root: root } }) }), 'execution', root);
  }
  assert.equal(childGrantViolation({ childScratchRoot: 'C:/scratch/h1', parent: grant(),
    child: grant({ execution: { ...execution, general_scratch_root: 'C:/scratch/h1' } }) }), 'execution');
  assert.equal(childGrantViolation({ parent: scratchParent,
    child: grant({ execution: { tool_policy_snapshot: { version: 4 } } }) }), 'execution');
  assert.equal(childGrantViolation({ parent: grant(), child: grant({ execution: null }) }), 'execution');
});

test('a route the app did not brand is refused even when its fields match', () => {
  assert.equal(childGrantViolation({ parent: grant(), child: grant({ route: { ...routeInput } }) }), 'route');
});

test('the tool list may shrink and never grow', () => {
  assert.equal(toolsNarrowed(null, null), true);
  assert.equal(toolsNarrowed(undefined, { disabled_tools: ['web_search'] }), true, 'denying more narrows');
  assert.equal(toolsNarrowed({ disabled_tools: ['a'] }, { disabled_tools: ['a', 'b'] }), true);
  assert.equal(toolsNarrowed({ disabled_tools: ['a', 'b'] }, { disabled_tools: ['a'] }), false, 'a dropped deny widens');
  assert.equal(toolsNarrowed({ disabled_tool_families: ['web'] }, {}), false);
  assert.equal(toolsNarrowed({ enabled_tools: ['read_file', 'grep_search'] }, { enabled_tools: ['read_file'] }), true);
  assert.equal(toolsNarrowed({ enabled_tools: ['read_file'] }, { enabled_tools: ['read_file', 'write_file'] }), false);
  assert.equal(toolsNarrowed({ enabled_tools: ['read_file'] }, {}), false, 'a lockdown allowlist cannot be dropped');
  assert.equal(toolsNarrowed({}, { enabled_tools: ['read_file'] }), true, 'adding an allowlist narrows');
});

test('an unknown preference shape is compared whole', () => {
  assert.equal(toolsNarrowed({ families: { web: true } }, { families: { web: true } }), true);
  assert.equal(toolsNarrowed({ families: { web: false } }, { families: { web: true } }), false);
  assert.equal(toolsNarrowed({ disabled_tools: 'a' }, { disabled_tools: ['a'] }), false);
  assert.equal(toolsNarrowed([], {}), false);
});

test('an empty child allowlist is a widening, because an empty list means no allowlist where tools are resolved', () => {
  assert.equal(toolsNarrowed({ enabled_tools: ['read_file'] }, { enabled_tools: [] }), false);
  assert.equal(toolsNarrowed({ enabled_tools: [] }, { enabled_tools: [] }), true);
  assert.equal(toolsNarrowed({ enabled_tools: ['read_file', 'grep'] }, { enabled_tools: ['grep'] }), true);
});

test('a write plan lets the child write in the parent\'s folder or in the one worktree the app issued, and nowhere else', () => {
  const [P, WT, PROJECT] = [path.resolve('/p'), path.resolve('/wt'), `project_${'a'.repeat(32)}`];
  const execution = { root_path: P, root_id: 'r1', device_id: 'd', inode: 'i', tool_policy_snapshot: { version: 3,
    rules: [{ id: 'auto', decision: 'auto' }, { id: 'no', decision: 'deny' }] } };
  const skilled = (root) => ({ skills_config: { skills_user_root: 'C:/u', skills_project_root: authorityProjectRoot({ project_id: PROJECT, root_path: root }) } });
  const authority = { project_id: PROJECT, root_revision: 1, root_path: P, root_id: 'r1', device_id: 'd', inode: 'i' };
  const parent = grant({ readOnly: false, approvalMode: 'prompt', authority, execution });
  const shared = { kind: 'shared', authority };
  const child = (patch = {}) => grant({ readOnly: false, approvalMode: 'prompt', authority, execution, ...patch });
  const check = (patch, write = shared, from = parent) => childGrantViolation({ parent: from, child: child(patch), write });
  assert.equal(check({}), null);
  assert.equal(check({ approvalMode: 'auto_run' }), 'approval', 'never above its parent');
  assert.equal(check({}, shared, { ...parent, readOnly: true }), 'read_only', 'a parent that may not write grants no writing');
  const own = { ...authority, root_path: WT, root_id: 'r2', device_id: 'd2', inode: 'i2' };
  const worktree = { kind: 'worktree', authority: own };
  const inside = { authority: own, execution: { ...execution, root_path: WT, root_id: 'r2', device_id: 'd2', inode: 'i2' } };
  assert.equal(check(inside, worktree), null);
  const withSkills = { ...parent, execution: { ...execution, ...skilled(P) } };
  assert.equal(check({ ...inside, execution: { ...inside.execution, ...skilled(WT) } }, worktree, withSkills), null, 'project skills come from its own root');
  assert.equal(check({ ...inside, execution: { ...inside.execution, ...skilled(path.resolve('/other')) } }, worktree, withSkills), 'execution');
  assert.equal(check(inside), 'authority', 'another root is not the shared folder');
  assert.equal(check({ ...inside, authority: { ...own, root_id: 'r3' } }, worktree), 'authority');
  assert.equal(check({}, { kind: 'worktree', authority }), 'authority', 'the parent\'s own root is not a worktree');
  assert.equal(check({ ...inside, execution }, worktree), 'execution', 'the child must run in the worktree');
  const rules = (list) => ({ ...inside, execution: { ...inside.execution, tool_policy_snapshot: { version: 3, rules: list } } });
  assert.equal(check(rules([execution.tool_policy_snapshot.rules[1]]), worktree), null, 'an Allow bound to the project folder may drop');
  assert.equal(check(rules([execution.tool_policy_snapshot.rules[0]]), worktree), 'execution', 'a Deny may not');
});
