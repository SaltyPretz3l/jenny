'use strict';

// new-test-file: Settings > Permissions > Terminal commands and MCP tools (row 252) is a new renderer surface with its own IPC contract.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fileAccess = require('../renderer/shell/renderer-settings-file-access');
const actionButton = require('../renderer/inventory/action-button');
const selectField = require('../renderer/inventory/select-field');
const { escapeHtml } = require('../shared/string-utils');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 6; i += 1) await flush(); };
const debounced = async () => { await new Promise((resolve) => setTimeout(resolve, 190)); await settle(); };

const PROJECTS = [
  { id: 'p1', name: 'Tax', root_path: 'D:\\Work\\tax' },
  { id: 'p2', name: 'Garden', root_path: 'D:\\Work\\garden' },
];
const SERVERS = [
  { name: 'github', reviewed: true, enabled: true, tools: [{ name: 'create_issue', label: 'create_issue' }, { name: 'list_issues', label: 'list_issues' }] },
  { name: 'docs', reviewed: true, enabled: false, tools: [] },
  { name: 'notes', reviewed: false, enabled: false, tools: [] },
];
const cmd = (id, command, decision = 'ask', status = 'ok') => ({ id, kind: 'command', command, decision, status });
const mcp = (id, server, tool, decision = 'deny', status = 'ok') => ({ id, kind: 'mcp', server, tool, tool_label: tool, decision, status });

function fakeApi(options = {}) {
  const calls = [];
  const store = { revision: 3, rules: options.rules || { p1: [], p2: [] } };
  const api = {
    calls,
    store,
    of: (name) => calls.filter((c) => c[0] === name).map((c) => c[1]),
    async listFileAccessRules() { return { ok: true, revision: 1, read_only_reason: null, rules: [] }; },
    async listProjectToolRules(args) {
      calls.push(['list', args]);
      return { ok: true, revision: store.revision, read_only_reason: options.readOnly || null, protection: 'host',
        rules: (store.rules[args.projectId] || []).slice(), mcp_servers: options.servers || SERVERS };
    },
    async previewProjectToolRule(args) {
      calls.push(['preview', args]);
      const command = args.command.trim();
      return { ok: true, state: 'ok', command, can_allow: true, protection: 'host', ...(options.preview ? options.preview(command) : {}) };
    },
    async saveProjectToolRule(args) {
      calls.push(['save', args]);
      if (options.saveResult) return options.saveResult(args, store);
      store.revision += 1;
      const saved = args.kind === 'mcp' ? mcp(args.id || 'n1', args.server, args.tool, args.decision) : cmd(args.id || 'n1', args.command, args.decision);
      store.rules[args.projectId] = [...(store.rules[args.projectId] || []).filter((entry) => entry.id !== saved.id), saved];
      return { ok: true, revision: store.revision, rule: saved };
    },
    async removeProjectToolRule(args) {
      calls.push(['remove', args]);
      const list = store.rules[args.projectId];
      const [rule] = list.splice(list.findIndex((entry) => entry.id === args.id), 1);
      store.removed = rule;
      store.revision += 1;
      return { ok: true, revision: store.revision, rule, after: options.after || 'ask' };
    },
    async restoreProjectToolRule(args) {
      calls.push(['restore', args]);
      store.revision += 1;
      store.rules[args.projectId].push(store.removed);
      return { ok: true, revision: store.revision, rule: store.removed };
    },
  };
  return api;
}

function mount(options = {}) {
  const dom = new JSDOM('<section class="settings-card" data-settings-section="permissions">'
    + '<div class="settings-group"><h4 id="permissionsRulesHeading">Saved rules</h4></div></section>');
  const doc = dom.window.document;
  const card = doc.querySelector('.settings-card');
  const api = options.api || fakeApi(options);
  const toasts = [];
  const render = async () => {
    await fileAccess.renderFileAccess({ card, api, projectsApi: { list: async () => ({ projects: PROJECTS }) }, escapeHtml, active: true,
      actionButton, selectField, showToast: (message, toastOptions) => { toasts.push({ message, ...toastOptions }); } });
    await settle();
  };
  const q = (selector) => doc.querySelector(selector);
  const commands = () => q('#permissionsCommandRulesGroup');
  const tools = () => q('#permissionsMcpRulesGroup');
  const click = (target) => target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  const key = (target, name) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  const fire = (target, type) => target.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
  const type = async (text) => { const field = q('#permission-rule-command'); field.value = text; fire(field, 'input'); await debounced(); };
  const choose = async (selector, value) => { q(selector).value = value; fire(q(selector), 'change'); await settle(); };
  const decide = (value) => click(q(`.permission-rule-form [data-value="${value}"]`));
  const addCommand = () => click(commands().querySelector('[data-action="project-rules-add-command"]'));
  const addTool = () => click(tools().querySelector('[data-action="project-rules-add-mcp"]'));
  const save = () => q('[data-action="project-rules-save"]');
  const preview = () => q('.permission-rule-preview').textContent;
  return { dom, doc, card, api, toasts, render, q, commands, tools, click, key, type, choose, decide, addCommand, addTool, save, preview,
    active: () => doc.activeElement };
}

test.beforeEach(() => fileAccess.resetFileAccessCache());

test('four direct children of the card before Saved rules, with the empty copy', async () => {
  const h = mount();
  await h.render();
  assert.deepEqual([...h.card.children].map((element) => element.id || element.querySelector('h4').id), ['permissionsProjectRulesGroup',
    'permissionsFileAccessGroup', 'permissionsCommandRulesGroup', 'permissionsMcpRulesGroup', 'permissionsRulesHeading']);
  assert.match(h.commands().textContent, /Commands Jenny runs in this project's chats\. Not what you type in a terminal yourself\./);
  assert.match(h.commands().textContent, /No command rules yet\. Jenny asks before each command, unless Auto is on, it only reads, or a saved rule covers it\./);
  assert.match(h.tools().textContent, /Single tools on servers you approved in Settings › Extensions\./);
  assert.match(h.tools().textContent, /No MCP tool rules yet\. Jenny asks before each MCP tool, unless Auto is on or a saved rule covers it\./);
  await h.render();
  assert.equal(h.api.of('list').length, 1, 'a repaint inside the cache window is not an IPC round trip');
});

test('rows read the rule in words, with status notes, and untrusted text stays text', async () => {
  const h = mount({ rules: { p1: [cmd('c1', 'npm test <img>', 'auto'), cmd('c2', 'git push'), cmd('c3', 'rm x', 'auto', 'protection_changed'),
    cmd('c4', 'ls', 'auto', 'folder_changed'), mcp('m1', 'github', 'create_issue'), mcp('m2', 'docs', 'search', 'auto', 'server_changed')], p2: [] } });
  await h.render();
  const rows = (group) => [...group.querySelectorAll('.permission-rule')].map((row) => [
    row.querySelector('.tools-approval-rule-label').textContent, row.querySelector('.tools-approval-rule-detail').textContent]);
  assert.deepEqual(rows(h.commands()), [
    ['Always allow: npm test <img>', 'this exact command'],
    ['Ask before: git push …', 'and anything typed after it'],
    ['Always allow: rm x', 'Where commands run changed since you allowed this. Jenny asks each time until you save the rule again.'],
    ['Always allow: ls', 'The project\'s folder changed since you allowed this. Jenny asks each time until you save the rule again.'],
  ]);
  assert.deepEqual(rows(h.tools()), [['Never allow: create_issue', 'on github'],
    ['Always allow: search', 'The docs server changed since you allowed this. Jenny asks each time until you save the rule again.']]);
  assert.equal(h.card.querySelector('img'), null);
  assert.equal(h.commands().querySelector('.permission-rule').getAttribute('title'), 'npm test <img>');
  assert.ok(h.tools().querySelector('[data-stale] .status-dot--warn'));
  assert.match(h.tools().querySelector('[data-stale]').textContent, /Needs review/);
});

test('every command preview state, and Save follows it', async () => {
  const states = {
    'a && b': { state: 'joined', can_allow: false },
    '$X': { state: 'unreadable', can_allow: false },
    long: { state: 'too_long', can_allow: false },
    'sudo x': { can_allow: false },
    'copy cmd': { protection: 'copy' },
    'synced cmd': { protection: 'synced' },
  };
  const h = mount({ preview: (command) => states[command] || {} });
  await h.render();
  h.addCommand();
  assert.equal(h.preview(), 'Type a command to see what the rule will match.');
  assert.equal(h.q('.permission-rule-form [aria-checked="true"]').dataset.value, 'ask');
  assert.equal(h.save().disabled, true);

  await h.type('git push');
  assert.equal(h.preview(), 'Jenny stops and asks before git push, with or without anything after it. This also holds in Auto. A script that runs it on its own is not covered.');
  assert.equal(h.save().disabled, false);
  h.decide('deny');
  assert.equal(h.preview(), 'Jenny never runs git push, with or without anything after it. A script that runs it on its own is not covered.');
  h.decide('auto');
  await h.type('npm test');
  assert.equal(h.preview(), 'Matches npm test exactly. npm test --fix still asks. Runs in the project folder, directly on this PC. If you change where commands run, Jenny asks again. Commands that can delete files still ask.');
  await h.type('copy cmd');
  assert.match(h.preview(), /Runs in the project folder, in an isolated copy\./);
  await h.type('synced cmd');
  assert.match(h.preview(), /Runs in the project folder, in a synced copy\./);

  await h.type('sudo x');
  assert.equal(h.preview(), 'This command can only be allowed once. Choose Ask before or Never allow.');
  assert.equal(h.q('[data-value="auto"]').disabled, true);
  assert.equal(h.save().disabled, true);
  h.decide('ask');
  assert.equal(h.save().disabled, false);

  for (const [command, text] of [
    ['a && b', 'This joins more than one command. Add a rule for each command instead. Ask before and Never allow are checked for every part of a joined command. Always allow never covers one.'],
    ['$X', 'Jenny cannot tell which command this is. Type the command itself, without variables, redirects or a shell in front of it.'],
    ['long', 'This command is too long for a rule.'],
  ]) {
    await h.type(command);
    assert.equal(h.preview(), text);
    assert.equal(h.save().disabled, true, command);
    assert.equal(h.q('[data-value="auto"]').disabled, true, command);
  }
  await h.type('   ');
  assert.equal(h.preview(), 'Type a command to see what the rule will match.');
  assert.equal(h.q('[data-value="auto"]').disabled, false);
});

test('the preview is debounced and a late answer is ignored', async () => {
  const api = fakeApi();
  const pending = [];
  api.previewProjectToolRule = (args) => new Promise((resolve) => { api.calls.push(['preview', args]); pending.push(resolve); });
  const h = mount({ api });
  await h.render();
  h.addCommand();
  const field = h.q('#permission-rule-command');
  for (const value of ['g', 'gi', 'git']) { field.value = value; field.dispatchEvent(new h.dom.window.Event('input', { bubbles: true })); }
  await debounced();
  assert.deepEqual(api.of('preview'), [{ command: 'git' }]);
  await h.type('npm test');
  pending[1]({ ok: true, state: 'ok', command: 'npm test', can_allow: true, protection: 'host' });
  await settle();
  pending[0]({ ok: true, state: 'joined', command: 'git', can_allow: false, protection: 'host' });
  await settle();
  assert.match(h.preview(), /^Jenny stops and asks before npm test/);
  assert.equal(h.save().disabled, false);
});

test('keyboard: focus goes to the field, Enter saves only when allowed, Escape cancels, focus returns', async () => {
  const h = mount();
  await h.render();
  h.addCommand();
  assert.equal(h.active(), h.q('#permission-rule-command'));
  h.key(h.active(), 'Enter');
  await settle();
  assert.equal(h.api.of('save').length, 0);
  h.key(h.active(), 'Escape');
  assert.equal(h.q('.permission-rule-form'), null);
  assert.equal(h.active(), h.q('[data-action="project-rules-add-command"]'));

  h.addCommand();
  await h.type('npm run lint');
  h.key(h.q('#permission-rule-command'), 'Enter');
  await settle();
  assert.deepEqual(h.api.of('save'), [{ projectId: 'p1', kind: 'command', command: 'npm run lint', decision: 'ask', expectedRevision: 3 }]);
  assert.equal(h.q('.permission-rule-form'), null);
  assert.equal(h.active(), h.q('[data-action="project-rules-add-command"]'));
});

test('typing survives a settings repaint', async () => {
  const h = mount();
  await h.render();
  h.addCommand();
  await h.type('npm test');
  h.q('#permission-rule-command').setSelectionRange(3, 3);
  await h.render();
  assert.equal(h.q('#permission-rule-command').value, 'npm test');
  assert.equal(h.active(), h.q('#permission-rule-command'));
  assert.equal(h.active().selectionStart, 3);
});

test('Edit reopens the form filled in and saves with that id', async () => {
  const h = mount({ rules: { p1: [cmd('c1', 'npm test', 'auto')], p2: [] } });
  await h.render();
  h.click(h.q('[data-action="project-rules-edit"]'));
  assert.equal(h.q('#permission-rule-command').value, 'npm test');
  assert.equal(h.q('.permission-rule-form [aria-checked="true"]').dataset.value, 'auto');
  await debounced();
  h.decide('deny');
  h.click(h.save());
  await settle();
  assert.deepEqual(h.api.of('save'), [{ projectId: 'p1', id: 'c1', kind: 'command', command: 'npm test', decision: 'deny', expectedRevision: 3 }]);
  assert.equal(h.active(), h.q('[data-action="project-rules-edit"]'));
});

test('MCP form: servers and tools as listed, the preview, and save', async () => {
  const h = mount();
  await h.render();
  h.addTool();
  assert.equal(h.active(), h.q('#permission-rule-server'));
  assert.deepEqual([...h.q('#permission-rule-server').querySelectorAll('option')].map((o) => [o.textContent, o.disabled]),
    [['github · approved', false], ['docs · approved', false], ['notes · not reviewed yet', true]]);
  assert.equal(h.preview(), 'Jenny stops and asks before create_issue on github. This also holds in Auto.');
  h.decide('auto');
  assert.equal(h.preview(), 'Jenny uses create_issue on github without asking, with any input. If the server or its tools change, she asks again.');
  h.decide('deny');
  assert.equal(h.preview(), 'Jenny never uses create_issue on github. Its other tools are not affected.');
  await h.choose('#permission-rule-server', 'docs');
  assert.equal(h.q('#permission-rule-tool').disabled, true);
  assert.match(h.tools().textContent, /Turn this server on or test it in Settings › Extensions to see its tools\./);
  assert.equal(h.save().disabled, true);
  await h.choose('#permission-rule-server', 'github');
  await h.choose('#permission-rule-tool', 'list_issues');
  h.click(h.save());
  await settle();
  assert.deepEqual(h.api.of('save'), [{ projectId: 'p1', kind: 'mcp', server: 'github', tool: 'list_issues', decision: 'deny', expectedRevision: 3 }]);
});

test('MCP: no servers disables Add with the reason; an unlisted server and tool stay selected on Edit', async () => {
  const none = mount({ servers: [] });
  await none.render();
  assert.equal(none.q('[data-action="project-rules-add-mcp"]').disabled, true);
  assert.match(none.tools().textContent, /Add and review a server in Settings › Extensions first\./);

  fileAccess.resetFileAccessCache();
  const h = mount({ rules: { p1: [mcp('m1', 'gone', 'old_tool')], p2: [] } });
  await h.render();
  h.click(h.tools().querySelector('[data-action="project-rules-edit"]'));
  assert.equal(h.q('#permission-rule-server').value, 'gone');
  assert.equal(h.q('#permission-rule-tool').value, 'old_tool');
  h.click(h.save());
  await settle();
  assert.equal(h.api.of('save')[0].id, 'm1');
});

test('Remove is at once, says what now applies, focuses Add; Undo restores the same record', async () => {
  for (const [rule, after, message] of [
    [cmd('c1', 'git push'), 'auto', 'Removed. Jenny now runs git push without asking, because of another rule.'],
    [cmd('c1', 'git push'), 'ask', 'Removed. Jenny asks before git push again, unless Auto is on or it only reads.'],
    [cmd('c1', 'git push'), 'deny', 'Removed. Another rule still stops git push.'],
    [mcp('m1', 'github', 'create_issue'), 'auto', 'Removed. Jenny now uses create_issue without asking, because of another rule.'],
  ]) {
    fileAccess.resetFileAccessCache();
    const h = mount({ after, rules: { p1: [rule], p2: [] } });
    await h.render();
    h.click(h.q('[data-action="project-rules-remove"]'));
    await settle();
    assert.deepEqual(h.api.of('remove'), [{ projectId: 'p1', id: rule.id, expectedRevision: 3 }]);
    assert.equal(h.toasts[0].message, message);
    assert.equal(h.q('.permission-rule'), null);
    assert.equal(h.active(), h.q(`[data-action="project-rules-add-${rule.kind}"]`));
    h.toasts[0].actions[0].onClick();
    await settle();
    assert.deepEqual(h.api.of('restore'), [{ projectId: 'p1', id: rule.id, expectedRevision: 4 }]);
    assert.ok(h.q('.permission-rule'));
  }
});

test('stale_revision reloads, keeps the form and says so', async () => {
  const h = mount({ saveResult: (args, store) => {
    store.revision = 9;
    store.rules.p1 = [cmd('c9', 'other')];
    return { ok: false, error: { code: 'stale_revision', message: 'old' } };
  } });
  await h.render();
  h.addCommand();
  await h.type('git push');
  h.click(h.save());
  await settle();
  assert.equal(h.api.of('list').length, 2);
  assert.equal(h.q('#permission-rule-command').value, 'git push');
  assert.match(h.commands().textContent, /The list changed\. Try again\./);
  h.click(h.save());
  await settle();
  assert.equal(h.api.of('save')[1].expectedRevision, 9);
});

test('read-only disables adding and editing and says why', async () => {
  const h = mount({ readOnly: 'unreadable', rules: { p1: [cmd('c1', 'ls'), mcp('m1', 'github', 'create_issue')], p2: [] } });
  await h.render();
  for (const action of ['add-command', 'add-mcp', 'edit']) assert.equal(h.q(`[data-action="project-rules-${action}"]`).disabled, true, action);
  for (const group of [h.commands(), h.tools()]) {
    assert.match(group.textContent, /These rules could not be read\. Jenny asks before every command and MCP tool until this is fixed\./);
  }
});

test('changing project closes the form and a late list answer is dropped', async () => {
  const api = fakeApi({ rules: { p1: [cmd('c1', 'one')], p2: [cmd('c2', 'two')] } });
  const list = api.listProjectToolRules.bind(api);
  let release;
  let hold = true;
  api.listProjectToolRules = (args) => (args.projectId === 'p1' && hold ? new Promise((resolve) => { release = () => resolve(list(args)); }) : list(args));
  const h = mount({ api });
  void h.render();
  await settle();
  await h.choose('#file-access-project', 'p2');
  release();
  await settle();
  assert.match(h.commands().textContent, /two/);
  assert.doesNotMatch(h.commands().textContent, /one …/);
  h.addCommand();
  assert.ok(h.q('.permission-rule-form'));
  hold = false;
  await h.choose('#file-access-project', 'p1');
  assert.equal(h.q('.permission-rule-form'), null);
  assert.match(h.commands().textContent, /one/);
});

// JB-541: the store's revision is one for all projects and it refuses a stale one.
function revisionApi(options) {
  const api = fakeApi(options);
  const restore = api.restoreProjectToolRule.bind(api);
  api.restoreProjectToolRule = async (args) => (args.expectedRevision === api.store.revision ? restore(args)
    : { ok: false, error: { code: 'stale_revision', message: 'old' } });
  return api;
}

test('Undo after a change of project restores in the project it came from, and a refusal is said', async () => {
  for (const refusal of [null, { ok: false, error: { code: 'already_exists', message: 'Another rule for this was saved since.' } }]) {
    fileAccess.resetFileAccessCache();
    const api = revisionApi({ rules: { p1: [cmd('c1', 'git push')], p2: [cmd('c2', 'two')] } });
    if (refusal) api.restoreProjectToolRule = async (args) => { api.calls.push(['restore', args]); return refusal; };
    const h = mount({ api });
    await h.render();
    h.click(h.q('[data-action="project-rules-remove"]'));
    await settle();
    await h.choose('#file-access-project', 'p2');
    h.toasts[0].actions[0].onClick();
    await settle();
    assert.deepEqual(api.of('restore'), [{ projectId: 'p1', id: 'c1', expectedRevision: 4 }]);
    if (refusal) assert.equal(h.toasts[1].message, 'Couldn\'t save: Another rule for this was saved since.');
    else assert.deepEqual([h.toasts.length, api.store.rules.p1.map((rule) => rule.id)], [1, ['c1']]);
    assert.match(h.commands().textContent, /two/);
  }
});

test('a removal or save answered after a change of project still offers Undo or says the refusal', async () => {
  const api = revisionApi({ rules: { p1: [cmd('c1', 'git push')], p2: [] } });
  const remove = api.removeProjectToolRule.bind(api);
  let release;
  api.removeProjectToolRule = (args) => new Promise((resolve) => { release = () => resolve(remove(args)); });
  const h = mount({ api });
  await h.render();
  h.click(h.q('[data-action="project-rules-remove"]'));
  await h.choose('#file-access-project', 'p2');
  release();
  await settle();
  assert.match(h.toasts[0].message, /^Removed\./);
  h.addCommand();
  await h.type('npm test');
  h.click(h.save());
  await settle();
  assert.equal(api.of('save')[0].expectedRevision, 4, 'the shown list is read again after the late removal');

  api.saveProjectToolRule = () => new Promise((resolve) => { release = () => resolve({ ok: false, error: { code: 'x', message: 'no room' } }); });
  h.addCommand();
  await h.type('npm run lint');
  h.click(h.save());
  await h.choose('#file-access-project', 'p1');
  release();
  await settle();
  assert.equal(h.toasts.at(-1).message, 'Couldn\'t save: no room');
});

test('a removal answered while the same project is being read again does not fail', async () => {
  const api = revisionApi({ rules: { p1: [cmd('c1', 'git push')], p2: [] } });
  const remove = api.removeProjectToolRule.bind(api);
  const list = api.listProjectToolRules.bind(api);
  let release;
  let hold = false;
  api.removeProjectToolRule = (args) => new Promise((resolve) => { release = () => resolve(remove(args)); });
  api.listProjectToolRules = (args) => (hold ? new Promise(() => {}) : list(args));
  const h = mount({ api });
  await h.render();
  h.click(h.q('[data-action="project-rules-remove"]'));
  await h.choose('#file-access-project', 'p2');
  hold = true;
  await h.choose('#file-access-project', 'p1');
  release();
  await settle();
  assert.match(h.toasts[0].message, /^Removed\./);
});
