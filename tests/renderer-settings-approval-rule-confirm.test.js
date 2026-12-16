'use strict';

// new-test-file: renderer-settings-approval-rules.test.js sits at the 600-line ceiling.
// Settings > Tools > Approval rules: Remove opens a confirm strip under the row (a removal
// cannot be restored from the renderer); Cancel and Escape close it and return focus.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const coreRenderers = require('../renderer/shell/renderer-settings-core-renderers');
const actionButton = require('../renderer/inventory/action-button');

const clickNode = (dom, node) => node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));

test.beforeEach(() => coreRenderers.resetApprovalRulesCache());

test('Remove asks first in a strip under the row; Cancel and Escape close it and return focus to Remove', async () => {
  const dom = new JSDOM('<div id="host"></div>');
  const container = dom.window.document.getElementById('host');
  const calls = [];
  const api = { async getPermissions() { calls.push(['getPermissions']); return { policies: {}, saved: { policies: { run_command: 'auto', delete_file: 'deny' }, rules: [] } }; },
    async clearPermission(name) { calls.push(['clearPermission', name]); return {}; }, async removePermissionRule() { return {}; } };
  coreRenderers.bindApprovalRules({ container, api, actionButton,
    registerListener: (target, name, handler) => target.addEventListener(name, handler) });
  await coreRenderers.renderApprovalRules({ container, api, actionButton });
  const remove = () => container.querySelector('[data-action="tools-approval-rule-remove"][data-rule-key="delete_file"]');
  const cancel = () => container.querySelector('[data-action="tools-approval-rule-cancel"]');

  remove().focus();
  clickNode(dom, remove());
  assert.equal(calls.filter((call) => call[0] !== 'getPermissions').length, 0, 'nothing is removed yet');
  assert.match(container.querySelector('.projects-confirm').textContent, /Jenny goes back to this tool's default\./, 'no known default: the plain fallback');
  assert.equal(container.querySelector('.projects-confirm').previousElementSibling.dataset.decision, 'deny', 'the strip sits under its own row');
  assert.equal(container.ownerDocument.activeElement, cancel(), 'the safe answer holds focus');
  clickNode(dom, cancel());
  assert.equal(container.querySelector('.projects-confirm'), null);
  assert.equal(container.ownerDocument.activeElement, remove(), 'Cancel returns focus to Remove');

  clickNode(dom, remove());
  cancel().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(container.querySelector('.projects-confirm'), null, 'Escape closes the strip');
  assert.equal(container.ownerDocument.activeElement, remove(), 'Escape returns focus to Remove');
  assert.equal(calls.filter((call) => call[0] !== 'getPermissions').length, 0);
});

// What Remove then does depends on the tool's default (saved.default_decisions), not on a blanket "ask again".
async function confirmText(saved, key) {
  coreRenderers.resetApprovalRulesCache();
  const dom = new JSDOM('<div id="host"></div>');
  const container = dom.window.document.getElementById('host');
  const api = { async getPermissions() { return { policies: {}, saved }; } };
  coreRenderers.bindApprovalRules({ container, api, actionButton,
    registerListener: (target, name, handler) => target.addEventListener(name, handler) });
  await coreRenderers.renderApprovalRules({ container, api, actionButton });
  clickNode(dom, container.querySelector(`[data-action="tools-approval-rule-remove"][data-rule-key="${key}"]`));
  return container.querySelector('.projects-confirm p').textContent;
}

test('the confirm says what happens next from the tool default: auto, ask, or unknown', async () => {
  const defaults = { list_dir: 'auto', delete_file: 'ask' };
  const saved = (policies, rules = []) => ({ policies, rules, default_decisions: defaults });
  assert.equal(await confirmText(saved({ list_dir: 'deny' }), 'list_dir'),
    'Jenny then uses list_dir without asking, its default.');
  assert.equal(await confirmText(saved({ list_dir: 'ask' }), 'list_dir'),
    'Jenny then uses list_dir without asking, its default.');
  assert.equal(await confirmText(saved({ list_dir: 'auto' }), 'list_dir'),
    'Jenny still uses list_dir without asking, its default.');
  assert.equal(await confirmText(saved({ delete_file: 'deny' }), 'delete_file'),
    'Jenny will ask again next time this comes up.');
  assert.equal(await confirmText(saved({ delete_file: 'auto' }), 'delete_file'),
    'Jenny will ask again next time this comes up.');
  assert.equal(await confirmText(saved({ mystery_tool: 'deny' }), 'mystery_tool'),
    "Jenny goes back to this tool's default.");
});

test('rules and grants read their tool default; an any-tool rule and a missing map fall back', async () => {
  const defaults = { read_file: 'auto', write_file: 'ask' };
  const authority = { project_id: 'project_b', root_path: 'G:/beta' };
  const saved = { policies: {}, default_decisions: defaults,
    rules: [
      { id: 'r_deny', decision: 'deny', match: { tool_id: 'read_file', path_prefix: 'a' } },
      { id: 'r_any', decision: 'deny', match: {} },
      { id: 'r_write', decision: 'deny', match: { tool_id: 'write_file:create', path_prefix: 'a' } },
    ],
    scoped_grants: [{ id: 'g_read', tool_name: 'read_file', path_prefix: 'a', match: { tool_id: 'read_file' }, authority }] };
  assert.equal(await confirmText(saved, 'r_deny'), 'Jenny then uses read_file without asking, its default.');
  assert.equal(await confirmText(saved, 'g_read'), 'Jenny still uses read_file without asking, its default.');
  assert.equal(await confirmText(saved, 'r_any'), "Jenny goes back to this tool's default.");
  assert.equal(await confirmText(saved, 'r_write'), 'Jenny will ask again next time this comes up.', 'an :action suffix is ignored for the lookup');
  const noMap = { ...saved }; delete noMap.default_decisions;
  assert.equal(await confirmText(noMap, 'r_deny'), "Jenny goes back to this tool's default.");
});
