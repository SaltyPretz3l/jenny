'use strict';

// Settings > Tools > Approval rules: how a rule row reads, and where focus goes after Remove.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const coreRenderers = require('../renderer/shell/renderer-settings-core-renderers');
const actionButton = require('../renderer/inventory/action-button');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function harness() {
  const dom = new JSDOM('<div id="host"></div>');
  return { dom, container: dom.window.document.getElementById('host') };
}

function savedFixture() {
  return {
    policies: { run_command: 'auto', delete_file: 'deny' },
    rules: [{ id: 'always-allow:write_file:abc123def456', decision: 'auto',
      match: { tool_id: 'write_file', path_prefix: 'docs/a.md' } }],
  };
}

function fakeApi(saved) {
  return {
    async getPermissions() { return { policies: {}, saved }; },
    async clearPermission(name) { delete saved.policies[name]; return { cleared: true }; },
    async removePermissionRule(ruleId) {
      saved.rules = saved.rules.filter((rule) => rule.id !== ruleId);
      return { removed: true };
    },
  };
}

test.beforeEach(() => coreRenderers.resetApprovalRulesCache());

test('a scoped grant names its project and says its match in words, never raw JSON', () => {
  const rows = coreRenderers.buildApprovalRuleRows({ scoped_grants: [{ id: 'grant_2',
    tool_name: 'run_command', path_prefix: null, match: { tool_id: 'run_command' },
    authority: { project_id: 'project_b', root_path: 'G:/beta' } }] },
  [{ id: 'project_b', name: 'Beta' }]);
  assert.equal(rows[0].detail, 'Beta · G:/beta · every call');
});

test('policy and rule rows say they apply in every project; a scoped grant keeps its own project', () => {
  const rows = coreRenderers.buildApprovalRuleRows({ ...savedFixture(), scoped_grants: [{ id: 'grant_1',
    tool_name: 'read_file', path_prefix: 'a', match: { tool_id: 'read_file' },
    authority: { project_id: 'project_b', root_path: 'G:/beta' } }] }, [{ id: 'project_b', name: 'Beta' }]);
  assert.deepEqual(rows.map((row) => row.detail), [
    'every call · Every project', 'every call · Every project',
    'for docs/a.md · Every project', 'Beta · G:/beta · for a']);
  assert.deepEqual(rows.map((row) => row.toolName), ['run_command', 'delete_file', 'write_file', 'read_file']);
  assert.equal(coreRenderers.buildApprovalRuleRows({ rules: [{ id: 'r', decision: 'deny', match: {} }] })[0].toolName, '');
});

test('a row awaiting review says its match in plain words, never JSON', async () => {
  const { container } = harness();
  const saved = { policies: {}, rules: [], pending_review: [{ id: 'review_one', tool_name: 'write_file',
    original_kind: 'rule', original_record: { match: { tool_id: 'write_file', path_prefix: 'docs/a.md', action: 'create' } } },
  { id: 'review_two', tool_name: 'run_command', original_kind: 'rule',
    original_record: { match: { tool_id: 'run_command', command_exact: 'npm test' } } }] };
  const options = { container, api: fakeApi(saved), actionButton,
    permissionReviewApi: { resolve: async () => ({}) },
    registerListener: (target, name, handler) => target.addEventListener(name, handler) };
  coreRenderers.bindApprovalRules(options);
  await coreRenderers.renderApprovalRules(options);
  container.querySelector('[data-action="permission-review-open"]').click();
  await flush();
  const details = [...container.querySelectorAll('[data-permission-review-panel] .tools-approval-rule-detail')].map((n) => n.textContent);
  assert.deepEqual(details, ['for docs/a.md', 'this exact command']);
  assert.ok(details.every((text) => !text.includes('{')));
});

test('after Remove, focus moves to the next rule, then to the list once it is empty', async () => {
  const { dom, container } = harness();
  dom.window.document.body.appendChild(container);
  const api = fakeApi(savedFixture());
  coreRenderers.bindApprovalRules({
    container, api, actionButton,
    registerListener: (target, name, handler, options) => target.addEventListener(name, handler, options),
  });
  await coreRenderers.renderApprovalRules({ container, api, actionButton });
  const settle = async () => { for (let i = 0; i < 4; i += 1) await flush(); };
  const click = (button) => button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  // Remove opens a confirm strip under the row; the rule goes only when the strip's Remove is clicked.
  const remove = async (key) => {
    const button = container.querySelector(`[data-action="tools-approval-rule-remove"][data-rule-key="${key}"]`);
    button.focus();
    click(button);
    await settle();
    const cancel = container.querySelector('[data-action="tools-approval-rule-cancel"]');
    assert.equal(dom.window.document.activeElement, cancel, 'the strip opens with focus on Cancel');
    assert.ok(container.querySelector(`[data-rule-key="${key}"]`), 'nothing is removed before the strip is confirmed');
    click(container.querySelector('[data-action="tools-approval-rule-confirm"]'));
  };
  await remove('run_command');
  await settle();
  assert.equal(dom.window.document.activeElement.dataset.ruleKey, 'delete_file', 'the next row takes focus');
  await remove('always-allow:write_file:abc123def456');
  await settle();
  assert.equal(dom.window.document.activeElement.dataset.ruleKey, 'delete_file', 'the last row takes the place of the removed one');
  await remove('delete_file');
  await settle();
  assert.equal(container.querySelectorAll('.tools-approval-rule').length, 0);
  assert.equal(dom.window.document.activeElement, container, 'an empty list keeps focus');
});
