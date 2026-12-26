'use strict';

// new-test-file: Settings > Extensions > Specialists (row 257 Wave 5) is a new renderer surface with its own IPC contract.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const page = require('../renderer/shell/renderer-settings-specialists');
const segmented = require('../renderer/inventory/segmented-control');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 8; i += 1) await flush(); };

const PROJECTS = [
  { id: 'p1', name: 'Tax tools', root_path: 'D:\\Work\\tax' },
  { id: 'p2', name: 'Garden', root_path: 'D:\\Work\\garden' },
];
const row = (origin, id, over = {}) => ({
  ref: `${origin}.${id}`, origin, id, file: origin === 'builtin' ? null : `${id}.md`, status: 'ready', code: null, field: null,
  applies: true, shadowed: false, name: id, description: `About ${id}.`, mode: 'read', context: '', ...over,
});
const group = (rows, state = 'ok') => ({ state, rows });
const listing = ({ project = [], personal = [], builtin = [row('builtin', 'explore', { name: 'Explore' })] } = {}) => ({
  ok: true, enabled: true,
  project: Array.isArray(project) ? group(project) : project,
  personal: Array.isArray(personal) ? group(personal) : personal,
  builtin: group(builtin),
});
const fields = (id, over = {}) => ({
  id, name: id, description: `About ${id}.`, tools: null, disallowedTools: [], skills: null, mcpServers: null, model: '',
  effort: '', mode: 'read', memoryScope: '', maxTurns: 0, hooks: [], context: '', ...over,
});
const reviewed = (entry, over = {}) => {
  const definition = fields(entry.id, over.fields);
  return {
    ok: true, row: entry, sha256: `sha-${entry.id}`, version: `version-${entry.id}`, hooks: [], hooksOn: true, definition, instructions: 'Look here.',
    source: { fields: definition, instructions: 'Look here.' }, before: null, approvedBefore: false, shadows: null,
    access: { tools: ['read_file'], writeTools: [], skills: null, missing: [] }, ...over,
  };
};

// `answers` maps a method to a value or a function of its arguments.
function fakeApi(answers = {}) {
  const calls = [];
  const lists = { p1: listing(), p2: listing(), '': listing(), ...answers.lists };
  const find = ({ projectId, ref }) => ['project', 'personal', 'builtin']
    .flatMap((origin) => lists[projectId][origin].rows).find((entry) => entry.ref === ref);
  const defaults = {
    list: ({ projectId }) => lists[projectId],
    review: (args) => reviewed(find(args)),
    choices: () => ({ ok: true, tools: [{ name: 'read_file', writes: false }, { name: 'edit_file', writes: true }],
      skills: ['bundled/tidy'], servers: [{ name: 'docs', on: true }, { name: 'old', on: false }] }),
    approve: ({ projectId }) => lists[projectId],
    setEnabled: ({ projectId }) => lists[projectId],
    save: ({ projectId }) => ({ ...lists[projectId], ref: 'personal.helper' }),
    remove: ({ projectId }) => lists[projectId],
    importPreview: () => ({ ok: false, code: 'cancelled' }),
    importSave: ({ projectId }) => ({ ...lists[projectId], results: [] }),
  };
  const api = { calls, lists, of: (name) => calls.filter((call) => call[0] === name).map((call) => call[1]) };
  for (const name of Object.keys(defaults)) {
    api[name] = async (args) => {
      calls.push([name, args]);
      const answer = Object.hasOwn(answers, name) ? answers[name] : defaults[name];
      return typeof answer === 'function' ? answer(args, lists) : answer;
    };
  }
  return api;
}
function mount(t, options = {}) {
  const dom = new JSDOM('<section class="settings-card"><div id="specialistsHost"></div></section>');
  const doc = dom.window.document;
  segmented.initSegmentedHandlers(doc);
  const api = options.api || fakeApi(options);
  const toasts = [];
  const confirms = [];
  const projectsApi = { list: async () => ({ projects: options.projects || PROJECTS }) };
  const shared = {
    card: null, document: doc, projectsApi, active: true, api, activeProjectId: options.activeProjectId || '',
    showToast: (message, toastOptions) => { toasts.push({ message, ...toastOptions }); },
    confirm: options.confirm === null ? undefined : async (spec) => { confirms.push(spec); return options.confirm !== false; },
  };
  const start = (extra = {}) => page.renderSpecialists?.({ ...shared, ...extra });
  const render = async (extra) => { await start(extra); await settle(); };
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const host = () => q('#specialistsHost');
  const rowOf = (key) => all('.sp-row').find((element) => element.dataset.rowKey === key);
  const click = async (element) => {
    assert.ok(element, 'nothing to click');
    element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  };
  const act = (action, key) => click((key ? rowOf(key) : host()).querySelector(`[data-action="sp-${action}"]`));
  const button = (action, key) => (key ? rowOf(key) : host()).querySelector(`[data-action="sp-${action}"]`);
  const field = (name) => q(`[data-field="${name}"]`);
  const type = (name, value) => {
    field(name).value = value;
    field(name).dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const change = async (element, apply) => {
    apply(element);
    element.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle();
  };
  const choose = (id, value) => click(q(`[data-inv-segmented="${id}"] [data-value="${value}"]`));
  const escape = async (target) => {
    target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
  };
  return { dom, doc, api, toasts, confirms, start, render, q, all, host, rowOf, click, act, button, field, type, change, choose, escape };
}

test.beforeEach(() => { page.resetSpecialistsCache?.(); });

test('approve sends the reviewed version and nothing else', async (t) => {
  const entry = row('project', 'reviewer', { status: 'new', applies: false });
  const h = mount(t, { lists: { p1: listing({ project: [entry] }) } });
  await h.render();
  await h.act('review', 'project:reviewer.md');
  await h.act('approve');
  assert.deepEqual(h.api.of('approve'), [{ projectId: 'p1', ref: 'project.reviewer', version: 'version-reviewer' }]);
});

test('typed text survives a re-render, with the caret where it was', async (t) => {
  const h = mount(t);
  await h.render();
  await h.act('new');
  h.type('name', 'Proof reader');
  h.field('name').focus();
  h.field('name').setSelectionRange(3, 3);
  const before = h.field('name');
  await h.render();
  assert.equal(h.field('name'), before, 'the field is not painted again');
  assert.equal(h.field('name').value, 'Proof reader');
  assert.equal(h.doc.activeElement, before);
  assert.equal(before.selectionStart, 3);
});

const texts = (elements) => [...elements].map((element) => element.textContent);
const buttonsOf = (h, key) => texts(h.rowOf(key).querySelectorAll('button'));
const statusOf = (h, key) => h.rowOf(key).querySelector('.sp-row-status').textContent.trim();
const message = (h) => h.q('[data-sp-status]').textContent;
test('groups come in order and same-name rows say which one is used', async (t) => {
  const h = mount(t, { lists: { p1: listing({
    project: [row('project', 'reviewer', { name: 'Reviewer' })],
    personal: [row('personal', 'reviewer', { name: 'My reviewer', applies: false, shadowed: true }), row('personal', 'solo')],
  }) } });
  await h.render();
  assert.deepEqual(texts(h.all('.sp-group-heading')), ['Tax tools', 'Personal', 'Built-in']);
  assert.equal(statusOf(h, 'project:reviewer.md'), 'On · Used here');
  assert.equal(statusOf(h, 'personal:reviewer.md'), 'On · Not used here: Project Reviewer has the same name and comes first.');
  assert.equal(statusOf(h, 'personal:solo.md'), 'On');
  assert.equal(h.q('#sp-project').value, 'p1');
  assert.deepEqual(h.api.of('list'), [{ projectId: 'p1' }]);
  await h.render();
  assert.equal(h.api.of('list').length, 1, 'cached');
});

test('the active chat\'s project comes first, and with no project Personal and Built-in still show', async (t) => {
  const active = mount(t, { activeProjectId: 'p2' });
  await active.render();
  assert.equal(active.q('#sp-project').value, 'p2');
  page.resetSpecialistsCache();
  const h = mount(t, { projects: [] });
  await h.render();
  assert.equal(h.q('#sp-project').disabled, true);
  assert.deepEqual(texts(h.all('.sp-group-heading')), ['Personal', 'Built-in']);
  assert.match(h.host().textContent, /No personal specialists\./);
  await h.act('new');
  assert.equal(h.q('[data-inv-segmented="sp-where"] [data-value="project"]').disabled, true);
  assert.match(h.host().textContent, /“This project” needs a project with a folder\./);
});

test('a folder that is a link or too full says so, and an empty group says it is empty', async (t) => {
  for (const [state, text] of [['unsafe', 'The specialists folder is a link, so it isn\'t read.'],
    ['too_many', 'More than 64 files, so none is read.'], ['none', 'No specialists in this project.']]) {
    page.resetSpecialistsCache();
    const h = mount(t, { lists: { p1: listing({ project: { state, rows: [] } }) } });
    await h.render();
    assert.equal(h.q('.sp-group .sp-note').textContent, text);
  }
});

test('each status reads its own words and buttons; greyed buttons give their reason and do nothing', async (t) => {
  const h = mount(t, { lists: { p1: listing({ project: [
    row('project', 'a'), row('project', 'b', { status: 'off', applies: false }), row('project', 'c', { status: 'new', applies: false }),
    row('project', 'd', { status: 'changed', applies: false }),
    row('project', 'e', { ref: '', id: '', status: 'unusable', applies: false, name: '', description: '', code: 'bad_field', field: 'maxTurns' }),
    row('project', 'f', { status: 'reserved', applies: false }),
  ] }) } });
  await h.render();
  const cases = [
    ['a', 'On', ['View', 'Edit', 'Turn off', 'Delete'], false],
    ['b', 'Off', ['View', 'Edit', 'Turn on', 'Delete'], false],
    ['c', 'Not reviewed', ['Review', 'Edit', 'Turn on', 'Delete'], true],
    ['d', 'Changed since you approved it', ['Review', 'Edit', 'Turn on', 'Delete'], true],
    ['e', 'Can\'t be read: its step limit is not valid', ['Turn on', 'Delete'], true],
    ['f', 'This name belongs to a built-in specialist', ['Edit', 'Turn on', 'Delete'], false],
  ];
  for (const [id, status, buttons, dot] of cases) {
    const key = `project:${id}.md`;
    assert.equal(statusOf(h, key), status);
    assert.deepEqual(buttonsOf(h, key), buttons, id);
    assert.equal(Boolean(h.rowOf(key).querySelector('.status-dot--warn')), dot, id);
    for (const element of h.rowOf(key).querySelectorAll('button')) assert.match(element.getAttribute('aria-label'), new RegExp(`(${id}|${id}\\.md)$`));
  }
  const greyed = h.button('toggle', 'project:c.md');
  assert.equal(greyed.getAttribute('aria-disabled'), 'true');
  assert.equal(greyed.disabled, false, 'still reachable by Tab');
  assert.equal(greyed.title, 'Review it first');
  await h.click(greyed);
  assert.equal(h.api.of('setEnabled').length, 0);
  await h.act('delete', 'project:e.md');
  assert.equal(h.confirms[0].message, 'The file goes to the recycle bin.');
});

test('two files with one name: each is deleted by its own file', async (t) => {
  const broken = (file) => row('project', 'twin', { file, status: 'unusable', code: 'duplicate_id', applies: false });
  const h = mount(t, { lists: { p1: listing({ project: [broken('one.md'), broken('two.md')] }) } });
  await h.render();
  await h.act('delete', 'project:two.md');
  assert.deepEqual(h.api.of('remove'), [{ projectId: 'p1', origin: 'project', file: 'two.md' }]);
});

test('review of a changed file shows the diff, the changed settings, missing access and what approving replaces', async (t) => {
  const entry = row('project', 'reviewer', { status: 'changed', applies: false });
  const before = { definition: fields('reviewer', { mode: '', maxTurns: 5 }), instructions: 'Look here.\nOld line.' };
  const h = mount(t, {
    lists: { p1: listing({ project: [entry] }) },
    review: () => reviewed(entry, {
      fields: { mode: 'read', maxTurns: 9, model: 'qwen', effort: 'high', memoryScope: 'local', hooks: [{}, {}], context: 'fork' },
      instructions: 'Look here.\nNew line.', before, approvedBefore: true, shadows: 'personal.reviewer',
      access: { tools: [], writeTools: ['write_file', 'edit_file'], skills: [], missing: [{ kind: 'tool', name: 'run_command', reason: 'not_for_helpers' },
        { kind: 'server', name: 'docs', reason: 'off' }, { kind: 'skill', name: 'tidy', reason: 'constructor' }] },
    }),
  });
  await h.render();
  await h.act('review', 'project:reviewer.md');
  const detail = h.q('.sp-detail');
  assert.equal(h.doc.getElementById(detail.getAttribute('aria-labelledby')).textContent, 'reviewer');
  assert.deepEqual(texts(detail.querySelectorAll('.sp-line')), ['  Look here.', '- removed Old line.', '+ added New line.']);
  const lists = [...detail.querySelectorAll('.sp-list')].map((list) => texts(list.children));
  assert.ok(lists[0].includes('Step limit: 5 → 9'), lists[0].join('|'));
  assert.ok(lists[0].includes('Mode: As the chat → Reads only'));
  assert.deepEqual(lists[1], ['Tool run_command: helpers can\'t use it', 'Server docs: turned off', 'Skill tidy: not available']);
  for (const text of ['Tools: Nothing in this chat', 'When it is started to edit files, also: write_file, edit_file', 'Skills: None', 'Reads only', 'Model: qwen', 'Effort: high', 'Step limit: 9',
    'Keeps notes for this project. They are on the Memory page.',
    'It starts with a copy of the chat.', 'Approving it replaces your personal specialist of the same name in this project.',
    'Approval covers exactly what is shown. Any later edit has to be reviewed again.']) {
    assert.ok(texts(detail.querySelectorAll('p')).includes(text), text);
  }
});

test('a viewed specialist shows its instructions and has nothing to approve; Escape closes it and returns focus', async (t) => {
  const h = mount(t, { lists: { p1: listing({ personal: [row('personal', 'solo')] }) } });
  await h.render();
  await h.act('view', 'personal:solo.md');
  assert.equal(h.q('.sp-detail pre').textContent, 'Look here.');
  assert.match(h.q('.sp-detail').textContent, /Skills: Every skill of the chat/);
  assert.equal(h.button('approve'), null);
  h.q('.sp-detail pre').focus();
  await h.escape(h.doc.activeElement);
  assert.equal(h.q('.sp-detail'), null);
  assert.equal(h.doc.activeElement, h.button('view', 'personal:solo.md'));
});

test('a refused approval because the file changed reloads the review and says so', async (t) => {
  const entry = row('project', 'reviewer', { status: 'new', applies: false });
  let version = 0;
  const h = mount(t, {
    lists: { p1: listing({ project: [entry] }) },
    review: () => { version += 1; return reviewed(entry, { version: `v${version}` }); },
    approve: { ok: false, code: 'changed' },
  });
  await h.render();
  await h.act('review', 'project:reviewer.md');
  await h.act('approve');
  assert.equal(h.api.of('review').length, 2);
  assert.match(h.q('.sp-detail').textContent, /It changed while you were looking\. Check it again\./);
  await h.act('approve');
  assert.deepEqual(h.api.of('approve').map((args) => args.version), ['v1', 'v2']);
});

test('markup in a name, description, instructions and tool names stays text', async (t) => {
  const bad = '"><img src=x onerror=alert(1)>\'';
  const entry = row('project', 'x', { file: `${bad}.md`, status: 'new', applies: false, name: bad, description: bad });
  const definition = fields('x', { name: bad, description: bad, tools: [bad], model: bad });
  const h = mount(t, {
    projects: [{ id: 'p1', name: bad, root_path: bad }],
    lists: { p1: listing({ project: [entry] }) },
    review: () => reviewed(entry, { definition, instructions: bad, source: { fields: definition, instructions: bad },
      access: { tools: [bad], skills: [bad], missing: [{ kind: 'tool', name: bad, reason: bad }] } }),
    choices: { ok: true, tools: [{ name: bad, writes: false }], skills: [bad], servers: [{ name: bad, on: false }] },
    importPreview: { ok: true, token: 't', items: [{ file: bad, ok: true, code: null, field: null, instructions: bad,
      definition, dropped: [{ field: bad, reason: bad, names: [bad] }] }] },
  });
  const key = `project:${bad}.md`;
  await h.render();
  await h.act('review', key);
  assert.equal(h.doc.querySelector('img'), null);
  assert.equal(h.q('.sp-detail pre').textContent, bad);
  assert.equal(h.rowOf(key).querySelector('.sp-row-name').textContent, bad);
  assert.equal(h.rowOf(key).querySelector('.sp-row-description').textContent, bad);
  await h.act('edit', key);
  assert.equal(h.doc.querySelector('img'), null);
  assert.equal(h.field('name').value, bad);
  assert.equal(h.field('instructions').value, bad);
  await h.act('back');
  await h.act('import');
  await h.act('import-files');
  assert.equal(h.doc.querySelector('img'), null);
  assert.equal(h.q('.sp-entry pre').textContent, bad);
});

test('delete asks first and does nothing on "no"', async (t) => {
  const entry = row('project', 'reviewer', { name: 'Reviewer' });
  const h = mount(t, { confirm: false, lists: { p1: listing({ project: [entry] }) } });
  await h.render();
  await h.act('delete', 'project:reviewer.md');
  assert.equal(h.confirms.length, 1);
  assert.equal(h.confirms[0].title, 'Delete Reviewer?');
  assert.equal(h.confirms[0].message, 'Its file goes to the recycle bin and its notes are deleted. The notes can\'t be brought back.');
  assert.deepEqual([h.confirms[0].confirmLabel, h.confirms[0].variant], ['Delete', 'danger']);
  assert.equal(h.api.of('remove').length, 0);

  page.resetSpecialistsCache();
  const bare = mount(t, { confirm: null, lists: { p1: listing({ project: [entry] }) } });
  await bare.render();
  await bare.act('delete', 'project:reviewer.md');
  assert.equal(bare.api.of('remove').length, 0, 'no dialog, so nothing is deleted');
});

test('delete goes through the shared dialog, and a refusal is said under the list', async (t) => {
  const entry = row('project', 'reviewer');
  for (const [answer, text] of [[{ ok: false, code: 'unavailable' }, 'That isn\'t available right now.'],
    [{ ok: false, code: 'something_new' }, 'That didn\'t work. Try again.'], [{ ...listing({}), notes_left: true },
      'The file was deleted, but its notes could not be. You can clear them on the Memory page.']]) {
    page.resetSpecialistsCache();
    const h = mount(t, { confirm: null, lists: { p1: listing({ project: [entry] }) }, remove: answer });
    h.dom.window.rendererIdeConfirmDialog = require('../renderer/features/renderer-ide-confirm-dialog');
    h.dom.window.inventoryHelpOverlay = require('../renderer/inventory/help-overlay');
    await h.render();
    await h.act('delete', 'project:reviewer.md');
    await h.click(h.q('[data-ide-confirm-action="confirm"]'));
    assert.deepEqual(h.api.of('remove'), [{ projectId: 'p1', origin: 'project', file: 'reviewer.md' }]);
    assert.equal(message(h), text);
    assert.equal(h.q('[data-sp-status]').getAttribute('aria-live'), 'polite');
  }
});

test('turning one off offers Undo and keeps focus', async (t) => {
  const h = mount(t, {
    lists: { p1: listing({ project: [row('project', 'a', { name: 'Ann' })] }) },
    setEnabled: ({ enabled }) => listing({ project: [row('project', 'a', { name: 'Ann', status: enabled ? 'ready' : 'off' })] }),
  });
  await h.render();
  h.button('toggle', 'project:a.md').focus();
  await h.act('toggle', 'project:a.md');
  assert.equal(h.doc.activeElement, h.button('toggle', 'project:a.md'));
  assert.equal(h.doc.activeElement.textContent, 'Turn on');
  assert.equal(h.toasts[0].message, 'Turned off Ann.');
  h.toasts[0].actions[0].onClick();
  await settle();
  assert.deepEqual(h.api.of('setEnabled').map((args) => args.enabled), [false, true]);
  assert.equal(h.button('toggle', 'project:a.md').textContent, 'Turn off');
});

test('the editor keeps unknown names, disallowedTools and hooks, and sends what it replaces', async (t) => {
  const entry = row('project', 'reviewer', { name: 'Reviewer' });
  const hooks = [{ id: 'h', event: 'post_tool', matcher: '*', command: ['x'], files: [], timeout_seconds: 30 }];
  const h = mount(t, {
    lists: { p1: listing({ project: [entry] }) },
    review: () => reviewed(entry, { sha256: 'opened', fields: { mode: 'write', tools: ['read_file', 'mcp__docs__find'], skills: ['tidy', 'gone'],
      mcpServers: ['old', 'vanished'], disallowedTools: ['write_file'], hooks, effort: 'minimal' } }),
    save: ({ projectId }, lists) => ({ ...lists[projectId], ref: 'project.reviewer', needs_review: true }),
  });
  await h.render();
  await h.act('edit', 'project:reviewer.md');
  assert.equal(h.q('.sp-heading').textContent, 'Edit Reviewer');
  assert.equal(h.q('.sp-fixed').textContent, 'Tax tools');
  const checks = (section) => [...h.q(`[data-section="${section}"]`).querySelectorAll('.inv-checkbox')]
    .map((box) => [box.textContent, box.querySelector('input').checked, box.querySelector('input').disabled]);
  assert.deepEqual(checks('tools'), [['read_file', true, false], ['edit_file', false, false], ['mcp__docs__find (not available)', true, false]]);
  assert.deepEqual(checks('skills'), [['bundled/tidy', true, false], ['gone (not available)', true, false]]);
  assert.deepEqual(checks('mcpServers'), [['docs', false, false], ['old (turned off)', true, true], ['vanished (not available)', true, false]]);
  assert.match(h.host().textContent, /This file also sets: blocked tools, hooks\. They are kept as they are\./);
  await h.act('save');
  const [sent] = h.api.of('save');
  assert.deepEqual(sent.replaces, { file: 'reviewer.md', sha256: 'opened' });
  assert.deepEqual([sent.origin, sent.projectId, sent.instructions], ['project', 'p1', 'Look here.']);
  assert.equal(message(h), 'Saved. Review it before it can be used.');
  assert.deepEqual(sent.fields, { id: 'reviewer', name: 'reviewer', description: 'About reviewer.', tools: ['read_file', 'mcp__docs__find'],
    skills: ['tidy', 'gone'], mcpServers: ['old', 'vanished'], effort: 'minimal', mode: 'write', disallowedTools: ['write_file'], hooks });
});

test('a new specialist: suggested short name, only the set fields, read only greys tools that write', async (t) => {
  const h = mount(t);
  await h.render();
  await h.act('new');
  assert.equal(h.doc.activeElement, h.field('name'));
  h.type('name', 'Café Proof Reader');
  assert.equal(h.field('id').value, 'cafe-proof-reader');
  assert.match(h.host().textContent, /Type \/helper-cafe-proof-reader in a chat to use it\./);
  h.type('id', 'proof');
  h.type('name', 'Other');
  assert.equal(h.field('id').value, 'proof', 'no longer suggested once typed');
  h.type('description', 'Reads proofs.');
  h.type('instructions', 'Read.');
  await h.choose('sp-mode', 'read');
  await h.choose('sp-tools', 'only');
  const boxes = () => [...h.q('[data-section="tools"]').querySelectorAll('input')];
  assert.deepEqual(boxes().map((box) => box.disabled), [false, true]);
  await h.change(boxes()[0], (box) => { box.checked = true; });
  assert.equal(h.field('description').value, 'Reads proofs.', 'typed text is kept when the form is painted again');
  await h.choose('sp-where', 'personal');
  await h.act('save');
  assert.deepEqual(h.api.of('save'), [{ projectId: 'p1', origin: 'personal', instructions: 'Read.', replaces: null,
    fields: { id: 'proof', name: 'Other', description: 'Reads proofs.', tools: ['read_file'], mode: 'read' } }]);
});

test('a refused save puts the words on the right field, and a file edited elsewhere keeps what was typed', async (t) => {
  let answer = { ok: false, code: 'duplicate_id', field: 'id' };
  const h = mount(t, { save: () => answer });
  await h.render();
  await h.act('new');
  h.type('name', 'Proof');
  await h.act('save');
  assert.equal(h.field('id').getAttribute('aria-invalid'), 'true');
  assert.equal(h.doc.activeElement, h.field('id'));
  assert.equal(h.doc.getElementById('sp-error-id').textContent, 'Another specialist here already uses this short name.');
  assert.ok(h.field('id').getAttribute('aria-describedby').split(' ').includes('sp-error-id'));
  assert.equal(h.field('name').getAttribute('aria-invalid'), null);
  answer = { ok: false, code: 'missing_field', field: 'description' };
  await h.act('save');
  assert.equal(h.field('id').getAttribute('aria-invalid'), null);
  assert.equal(h.doc.activeElement, h.field('description'));
  assert.equal(h.doc.getElementById('sp-error-description').textContent, 'Fill this in.');
  h.type('description', 'D');
  assert.equal(h.field('description').getAttribute('aria-invalid'), null);
  answer = { ok: false, code: 'changed' };
  await h.act('save');
  assert.equal(message(h), 'The file was edited elsewhere. Go back and open it again.');
  assert.equal(h.field('name').value, 'Proof');
  assert.equal(h.field('description').value, 'D');
});

test('leaving the editor with unsaved text asks first; an untouched one just closes', async (t) => {
  const stays = mount(t, { confirm: false });
  await stays.render();
  await stays.act('new');
  stays.type('name', 'Half');
  await stays.act('cancel');
  assert.equal(stays.confirms[0].title, 'Discard your changes?');
  assert.equal(stays.field('name').value, 'Half');

  page.resetSpecialistsCache();
  const h = mount(t);
  await h.render();
  await h.act('new');
  await h.act('back');
  assert.equal(h.confirms.length, 0);
  assert.equal(h.field('name'), null);
  assert.equal(h.doc.activeElement, h.button('new'));
});

test('import saves only the checked entries, shows what was left out and where it failed', async (t) => {
  const item = (name, over = {}) => ({ file: `${name}.md`, ok: true, code: null, field: null, instructions: `Be ${name}.`, dropped: [],
    definition: fields(name, { tools: ['read_file'], maxTurns: 200 }), ...over });
  const h = mount(t, {
    importPreview: { ok: true, token: 'held', items: [
      item('one', { dropped: [{ field: 'tools', reason: 'no_equal', names: ['Bash'] }, { field: 'permissionMode', reason: 'not_supported' }] }),
      item('two'), item('bad', { ok: false, code: 'no_frontmatter', definition: null, instructions: '' }), item('three')] },
    importSave: () => ({ ...listing({ project: [row('project', 'one', { status: 'new', applies: false })] }),
      results: [{ file: 'one.md', ok: true, ref: 'project.one' }, { file: 'three.md', ok: false, code: 'duplicate_id', field: 'id' }] }),
  });
  await h.render();
  await h.act('import');
  assert.match(h.q('.sp-choice').textContent, /Reads Markdown agent files only\. Nothing in that folder is changed\./);
  await h.act('import-folder');
  assert.deepEqual(h.api.of('importPreview'), [{ projectId: 'p1', kind: 'folder' }]);
  const boxes = h.all('.sp-entry input');
  assert.deepEqual(boxes.map((box) => [box.checked, box.disabled]), [[true, false], [true, false], [false, true], [true, false]]);
  const entries = h.all('.sp-entry');
  assert.match(entries[0].textContent, /Keeps: instructions; tools: read_file; mode: Reads only; step limit: 200/);
  assert.match(entries[0].textContent, /Leaves out: tools \(Bash\): Jenny has nothing like it; permission mode: Jenny does not support it/);
  assert.match(entries[2].textContent, /Can't be imported: it has no header at the top/);
  assert.equal(entries[0].querySelector('[aria-expanded]').getAttribute('aria-expanded'), 'false');
  assert.equal(entries[0].querySelector('.inv-collapsible-content').hidden, true);
  assert.equal(h.button('import-save').textContent, 'Import 3');
  await h.change(boxes[1], (box) => { box.checked = false; });
  assert.equal(h.button('import-save').textContent, 'Import 2');
  assert.match(h.host().textContent, /Imported specialists are off until you review them\./);
  await h.act('import-save');
  assert.deepEqual(h.api.of('importSave'), [{ projectId: 'p1', token: 'held', picks: [0, 3], origin: 'project' }]);
  assert.equal(message(h), 'three.md: Another specialist here already uses this short name.');
  assert.equal(h.doc.activeElement, h.button('review', 'project:one.md'));
});

test('a cancelled picker says nothing; other refusals are said', async (t) => {
  let code = 'cancelled';
  const h = mount(t, { importPreview: () => ({ ok: false, code }) });
  await h.render();
  await h.act('import');
  await h.act('import-files');
  assert.equal(message(h), '');
  code = 'too_many';
  await h.act('import-files');
  assert.equal(message(h), 'There are more than 64 files, so none is read.');
  await h.escape(h.button('import-files'));
  assert.equal(h.q('.sp-choice'), null);
  assert.equal(h.doc.activeElement, h.button('import'));
});

test('switched off: one line and nothing else; inactive or without an API nothing is fetched', async (t) => {
  const off = { ok: true, enabled: false, project: group([], 'none'), personal: group([], 'none'), builtin: group([], 'none') };
  const h = mount(t, { list: off });
  await h.render();
  assert.equal(h.host().textContent, 'Specialists are turned off.');
  assert.equal(h.host().querySelector('button, select'), null);
  page.resetSpecialistsCache();
  const idle = mount(t);
  assert.equal(idle.start({ active: false }), null);
  assert.equal(idle.start({ api: null }), null);
  assert.equal(idle.host().textContent, '');
  assert.equal(idle.api.calls.length, 0);
});

test('a list that fails or rejects says it could not be loaded', async (t) => {
  for (const list of [{ ok: false, code: 'failed' }, () => Promise.reject(new Error('gone'))]) {
    page.resetSpecialistsCache();
    const h = mount(t, { list });
    await h.render();
    assert.match(h.host().textContent, /Specialists could not be loaded\./);
  }
});

test('a review that fails says why, in the row and when editing', async (t) => {
  for (const [review, text] of [[{ ok: false, code: 'bad_field', field: 'model' }, 'Can\'t be read: its model is not valid'],
    [() => Promise.reject(new Error('gone')), 'That didn\'t work. Try again.'],
    [{ ok: false, code: 'not_found' }, 'That specialist is no longer there.']]) {
    page.resetSpecialistsCache();
    const h = mount(t, { review, lists: { p1: listing({ project: [row('project', 'a')] }) } });
    await h.render();
    await h.act('view', 'project:a.md');
    assert.equal(h.q('.sp-detail .sp-note').textContent, text);
    await h.act('close');
    await h.act('edit', 'project:a.md');
    assert.equal(message(h), text);
    assert.equal(h.field('name'), null);
  }
});

test('a slow list for a project the owner already left is ignored', async (t) => {
  let release;
  const h = mount(t, { list: ({ projectId }) => (projectId === 'p2' && !release
    ? new Promise((resolve) => { release = () => resolve(listing({ project: [row('project', 'old')] })); })
    : listing({ project: [row('project', `from-${projectId}`)] })) });
  await h.render();
  await h.change(h.q('#sp-project'), (select) => { select.value = 'p2'; });
  assert.match(h.host().textContent, /Loading specialists…/);
  await h.change(h.q('#sp-project'), (select) => { select.value = 'p1'; });
  release();
  await settle();
  assert.ok(h.rowOf('project:from-p1.md'));
  assert.equal(h.rowOf('project:old.md'), undefined);
});

test('coming back to the window reads the files again, and an open review follows a changed status', async (t) => {
  let status = 'ready';
  const entry = () => row('project', 'a', { status, applies: status === 'ready' });
  const h = mount(t, { list: () => listing({ project: [entry()] }), review: () => reviewed(entry()) });
  // jsdom has no layout: say whether Settings is on screen.
  let shown = true;
  Object.defineProperty(h.dom.window.HTMLElement.prototype, 'offsetParent', { get() { return shown ? this.ownerDocument.body : null; } });
  const focus = async () => { h.dom.window.dispatchEvent(new h.dom.window.Event('focus')); await settle(); };
  await h.render();
  await h.act('view', 'project:a.md');
  status = 'off';
  await focus();
  assert.equal(h.api.of('review').length, 2);
  assert.doesNotMatch(h.q('.sp-detail').textContent, /It changed/);
  status = 'changed';
  await focus();
  assert.equal(h.api.of('review').length, 3);
  assert.match(h.q('.sp-detail').textContent, /It changed while you were looking/);
  assert.ok(h.button('approve'));
  shown = false;
  await focus();
  await h.start({ active: false });
  shown = true;
  await focus();
  assert.equal(h.api.of('review').length, 3);
});
