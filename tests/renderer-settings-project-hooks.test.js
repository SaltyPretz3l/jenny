'use strict';

// new-test-file: Settings > Permissions > Project hooks (row 244) is a new renderer module with its own IPC contract.
// Behaviour of the group: per-status rows, review and trust, off/on, removal, starter, invalid and disabled states.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const projectHooks = require('../renderer/shell/renderer-settings-project-hooks');
const fileAccess = require('../renderer/shell/renderer-settings-file-access');
const actionButton = require('../renderer/inventory/action-button');
const selectField = require('../renderer/inventory/select-field');
const { escapeHtml } = require('../shared/string-utils');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 6; i += 1) await flush(); };

const PROJECTS = [
  { id: 'p1', name: 'Tax tools', root_path: 'D:\\Work\\tax' },
  { id: 'p2', name: 'Garden', root_path: 'D:\\Work\\garden' },
  { id: 'p3', name: 'Unbound', root_path: '' },
];
const hook = (id, over = {}) => ({ id, event: 'post_tool', matcher: '*', status: 'trusted', off: false, reviewable: true, code: null, ...over });
const listing = (hooks, over = {}) => ({ ok: true, enabled: true, state: 'ok', problem: null, hooks, ...over });
const reviewed = (id, over = {}) => ({
  ok: true, id, event: 'post_tool', matcher: '*', command: ['python', 'a b.py'], timeout_seconds: 30,
  files: [{ path: '.jenny/hooks/a.py', lines: 2, text: '\nimport sys\n' }], token: `token-${id}`, ...over,
});

// `answers` maps a method to a value or function(args); unnamed changes answer with the current list.
function fakeApi(answers = {}) {
  const calls = [];
  const lists = { p1: [hook('fmt')], p2: [], ...answers.lists };
  const api = { calls, lists };
  const defaults = {
    describe: ({ projectId }) => listing((lists[projectId] || []).slice()),
    review: ({ id }) => reviewed(id),
    openFile: () => ({ ok: true }),
  };
  const update = (projectId, id, change) => {
    lists[projectId] = lists[projectId].map((entry) => (entry.id === id ? { ...entry, ...change } : entry));
  };
  const effects = {
    confirm: ({ projectId, id }) => update(projectId, id, { status: 'trusted' }),
    confirmRemoval: ({ projectId, id }) => { lists[projectId] = lists[projectId].filter((entry) => entry.id !== id); },
    setOff: ({ projectId, id, off }) => update(projectId, id, { off }),
    createStarter: ({ projectId }) => { lists[projectId] = [hook('starter', { status: 'new' })]; },
  };
  for (const name of ['describe', 'review', 'confirm', 'confirmRemoval', 'setOff', 'openFile', 'createStarter']) {
    api[name] = async (args) => {
      calls.push([name, args]);
      if (answers[name]) return typeof answers[name] === 'function' ? answers[name](args) : answers[name];
      if (effects[name]) { effects[name](args); return defaults.describe(args); }
      return defaults[name](args);
    };
  }
  api.of = (name) => calls.filter((call) => call[0] === name).map((call) => call[1]);
  return api;
}

function mount(options = {}) {
  const dom = new JSDOM('<section class="settings-card">'
    + '<div class="settings-group"><h4 id="permissionsRulesHeading">Saved rules</h4></div></section>');
  const doc = dom.window.document;
  const card = doc.querySelector('.settings-card');
  const api = options.api || fakeApi(options);
  const toasts = [];
  const projectsApi = { list: async () => ({ projects: options.projects || PROJECTS }) };
  const shared = {
    card, projectsApi, escapeHtml, active: true, actionButton, selectField,
    showToast: (message, toastOptions) => { toasts.push({ message, ...toastOptions }); },
  };
  const start = (extra = {}) => projectHooks.renderProjectHooks({ ...shared, api, activeProjectId: '', ...extra });
  const render = async (extra) => { await start(extra); await settle(); };
  const q = (selector) => doc.querySelector(selector);
  const group = () => q('#permissionsProjectHooksGroup');
  const row = (id) => [...doc.querySelectorAll('.hk-rule')].find((element) => element.dataset.hookId === id);
  const button = (id, action) => row(id).querySelector(`[data-action="project-hooks-${action}"]`);
  const act = async (action, id) => {
    const target = id ? button(id, action) : q(`[data-action="project-hooks-${action}"]`);
    target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  };
  const escape = (target) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  const pickProject = async (id) => {
    q('#project-hooks-project').value = id;
    q('#project-hooks-project').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await settle();
  };
  return { dom, doc, card, api, toasts, shared, start, render, q, group, row, button, act, escape, pickProject, active: () => doc.activeElement };
}

test.beforeEach(() => { projectHooks.resetProjectHooksCache(); fileAccess.resetFileAccessCache(); });

test('inactive or without an API paints and fetches nothing; a disabled feature leaves no group', async () => {
  const h = mount();
  assert.equal(h.start({ active: false }), null);
  assert.equal(h.start({ api: null }), null);
  assert.equal(h.group(), null);
  assert.equal(h.api.calls.length, 0);

  for (const projects of [PROJECTS, [PROJECTS[2]]]) {
    projectHooks.resetProjectHooksCache();
    const off = mount({ projects, describe: { ok: true, enabled: false, state: 'none', problem: null, hooks: [] } });
    await off.render();
    assert.equal(off.group(), null);
    await off.render();
    assert.equal(off.group(), null);
    assert.equal(off.api.of('describe').length, 1, 'cached');
  }
});

test('the group sits after File access and before Saved rules whichever renders first', async () => {
  for (const order of ['files-first', 'hooks-first']) {
    projectHooks.resetProjectHooksCache();
    fileAccess.resetFileAccessCache();
    const h = mount();
    const files = () => fileAccess.renderFileAccess({ ...h.shared, api: { listFileAccessRules: async () => ({ ok: true, rules: [] }) } });
    const runs = order === 'files-first' ? [files(), h.start()] : [h.start(), files()];
    await Promise.all(runs);
    await settle();
    const ids = [...h.card.children].map((element) => element.id || element.querySelector('h4').id);
    assert.deepEqual(ids, ['permissionsProjectRulesGroup', 'permissionsFileAccessGroup', 'permissionsProjectHooksGroup', 'permissionsRulesHeading'], order);
  }
});

test('the head of the group: heading, copy, project choice and Open hooks.json', async () => {
  const h = mount();
  await h.render({ activeProjectId: 'p2' });
  assert.equal(h.group().getAttribute('aria-labelledby'), 'permissionsProjectHooksHeading');
  assert.equal(h.q('#permissionsProjectHooksHeading').textContent, 'Project hooks');
  assert.match(h.group().textContent, /They stay on this PC and are not shared through Git\./);
  assert.deepEqual([...h.group().querySelectorAll('option')].map((option) => option.textContent),
    ['Tax tools · D:\\Work\\tax', 'Garden · D:\\Work\\garden']);
  assert.equal(h.q('#project-hooks-project').value, 'p2');
  await h.act('open-file');
  assert.deepEqual(h.api.of('openFile'), [{ projectId: 'p2' }]);
  await h.render();
  assert.equal(h.api.of('describe').length, 1, 'a repaint inside the cache window is not an IPC round trip');
});

test('no project with a folder: disabled select and a note', async () => {
  const h = mount({ projects: [PROJECTS[2]], describe: { ok: false, code: 'project_unavailable' } });
  await h.render();
  assert.equal(h.q('#project-hooks-project').disabled, true);
  assert.equal(h.q('#project-hooks-project option').textContent, 'No project has a folder yet');
  assert.match(h.group().textContent, /Hooks belong to one project\. Create a project with a folder in Settings › Projects first\./);
  assert.equal(h.q('[data-action="project-hooks-open-file"]'), null);
});

test('each status reads its own text, review marker and buttons', async () => {
  // [over, detail, needs review, first button, its disabled, has switch]
  const cases = [
    [{}, 'After every tool · On', false, 'View', false, 'Turn off'],
    [{ status: 'new', event: 'pre_tool' }, 'Before every tool · New, does not run yet', true, 'Review', false, 'Turn off'],
    [{ status: 'changed', event: 'pre_tool', matcher: 'a|b' }, 'Before a, b · Changed, so these steps ask you first', true, 'Review', false, 'Turn off'],
    [{ status: 'changed', event: 'turn_end' }, 'When a reply ends · Changed, does not run', true, 'Review', false, 'Turn off'],
    [{ status: 'removed', event: 'pre_tool' }, 'Before every tool · Removed from the file, so these steps still ask you first', true, 'Confirm removal', false, null],
    [{ status: 'removed', event: 'session_start' }, 'When a chat starts · Removed from the file', true, 'Confirm removal', false, null],
    [{ status: 'unreadable', event: 'pre_tool', reviewable: false }, 'Before every tool · Can\'t be read, so these steps ask you first', true, 'Review', true, 'Turn off'],
    [{ status: 'unreadable', matcher: 'edit_file', reviewable: false }, 'After edit_file · Can\'t be read, does not run', true, 'Review', true, 'Turn off'],
    [{ status: 'new', reviewable: false }, 'After every tool · New, does not run yet', true, 'Review', true, 'Turn off'],
    [{ status: 'changed', off: true }, 'After every tool · Off', false, 'Review', false, 'Turn on'],
  ];
  const h = mount({ lists: { p1: cases.map(([over], index) => hook(`h${index}`, over)) } });
  await h.render();
  cases.forEach(([, detail, needsReview, first, disabled, toggle], index) => {
    const row = h.row(`h${index}`);
    assert.equal(row.querySelector('.tools-approval-rule-label').textContent, `h${index}`);
    assert.equal(row.querySelector('.tools-approval-rule-detail').textContent, detail);
    assert.equal(Boolean(row.querySelector('.file-access-review .status-dot--warn')), needsReview, detail);
    const buttons = [...row.querySelectorAll('button')];
    assert.deepEqual(buttons.map((element) => element.textContent), toggle ? [first, toggle] : [first], detail);
    assert.equal(buttons[0].disabled, disabled, detail);
    assert.equal(buttons[0].title, disabled ? 'Fix the hook in hooks.json first' : '');
    for (const element of buttons) assert.match(element.getAttribute('aria-label'), new RegExp(`h${index}$`));
    assert.equal(buttons[0].getAttribute('aria-expanded'), first === 'Confirm removal' ? null : 'false');
  });
});

test('a row with a code says why it cannot run', async () => {
  const h = mount({ lists: { p1: ['unlisted_file', 'bad_program', 'too_big', 'constructor']
    .map((code) => hook(code, { status: 'unreadable', reviewable: false, code })) } });
  await h.render();
  const extra = (id) => h.row(id).querySelectorAll('.tools-approval-rule-detail')[1].textContent;
  assert.equal(extra('unlisted_file'), 'It uses a project file that is not in its files list.');
  assert.equal(extra('bad_program'), 'Its program must be on PATH, a full path, or a listed file.');
  assert.equal(extra('too_big'), 'One of its files can\'t be read.');
  assert.equal(extra('constructor'), 'One of its files can\'t be read.');
});

test('review opens under its row, one at a time, and Trust sends exactly the reviewed token', async () => {
  const h = mount({ lists: { p1: [hook('guard', { status: 'changed', event: 'pre_tool' }), hook('fmt')] },
    review: ({ id }) => reviewed(id, { event: id === 'guard' ? 'pre_tool' : 'post_tool',
      files: [{ path: 'a.py', lines: 1, text: '\nimport sys\n' }, { path: 'b.bin', lines: null, text: null }] }) });
  await h.render();
  await h.act('open', 'fmt');
  assert.equal(h.q('[data-action="project-hooks-trust"]'), null, 'a trusted hook has nothing to trust');
  await h.act('open', 'guard');
  assert.equal(h.doc.querySelectorAll('.hk-review').length, 1);
  const block = h.row('guard').nextElementSibling;
  assert.equal(block.className, 'hk-review');
  assert.equal(block.getAttribute('role'), 'group');
  assert.equal(h.doc.getElementById(block.getAttribute('aria-labelledby')).textContent, 'guard');
  assert.equal(h.button('guard', 'open').getAttribute('aria-expanded'), 'true');
  assert.match(block.textContent, /This hook changed since you trusted it\./);
  assert.match(block.textContent, /Stops after 30 s/);
  assert.match(block.textContent, /This file is not text, so it can't be shown\./);
  assert.match(block.textContent, /It runs as you, on this PC, with no sandbox\. If a dev container is open, it runs there\./);
  const [command, script] = [...block.querySelectorAll('pre')];
  assert.equal(command.textContent, 'python\na b.py');
  assert.equal(script.textContent, '\nimport sys\n');
  assert.equal(script.getAttribute('tabindex'), '0');
  await h.act('trust');
  assert.deepEqual(h.api.of('confirm'), [{ projectId: 'p1', id: 'guard', token: 'token-guard' }]);
  assert.equal(h.q('.hk-review'), null);
  assert.equal(h.active(), h.button('guard', 'open'));
});

test('hostile strings stay text', async () => {
  const bad = '"><img src=x onerror=alert(1)>\'';
  const h = mount({
    projects: [{ id: bad, name: bad, root_path: bad }],
    describe: listing([hook(bad, { matcher: bad, status: 'new' })], { state: 'invalid', problem: { code: bad, hook_id: bad } }),
    review: reviewed(bad, { command: [bad], files: [{ path: bad, lines: 1, text: bad }] }),
  });
  await h.render();
  await h.act('open', bad);
  assert.equal(h.doc.querySelector('img'), null);
  assert.equal(h.q('.hk-review pre').textContent, bad);
  assert.equal(h.row(bad).querySelector('.tools-approval-rule-label').textContent, bad);
});

test('a refused "changed" confirm reloads the list and review and never confirms again', async () => {
  let token = 0;
  const h = mount({ lists: { p1: [hook('fmt', { status: 'new' })] },
    review: () => { token += 1; return reviewed('fmt', { token: `t${token}` }); },
    confirm: { ok: false, code: 'changed' } });
  await h.render();
  await h.act('open', 'fmt');
  await h.act('trust');
  assert.equal(h.api.of('confirm').length, 1);
  assert.equal(h.api.of('describe').length, 2);
  assert.equal(h.api.of('review').length, 2);
  assert.match(h.q('.hk-review').textContent, /It changed while you were looking\. Check it again\./);
  await h.act('trust');
  assert.equal(h.api.of('confirm')[1].token, 't2');
});

test('a review that fails or is still loading says so and can be closed', async () => {
  const h = mount({ lists: { p1: [hook('fmt')] }, review: () => new Promise(() => {}) });
  await h.render();
  await h.act('open', 'fmt');
  assert.match(h.q('.hk-review').textContent, /Loading the hook…/);
  projectHooks.resetProjectHooksCache();
  const failed = mount({ review: { ok: false, code: 'unreadable' } });
  await failed.render();
  await failed.act('open', 'fmt');
  assert.match(failed.q('.hk-review').textContent, /The hook could not be read\./);
  await failed.act('close');
  assert.equal(failed.q('.hk-review'), null);
});

test('answers for a previously selected project are dropped, and changing project closes the review', async () => {
  let release;
  const h = mount({ describe: ({ projectId }) => (projectId === 'p2' && release === undefined
    ? new Promise((resolve) => { release = () => resolve(listing([hook('old')])); })
    : listing([hook(`from-${projectId}`)])) });
  await h.render();
  await h.pickProject('p2');
  await h.pickProject('p1');
  release();
  await settle();
  assert.ok(h.row('from-p1'));
  assert.equal(h.row('old'), undefined);
  await h.pickProject('p2');
  await h.act('open', 'from-p2');
  await h.pickProject('p1');
  assert.equal(h.q('.hk-review'), null);

  projectHooks.resetProjectHooksCache();
  let answer;
  const late = mount({ lists: { p2: [hook('other')] }, setOff: () => new Promise((resolve) => { answer = resolve; }) });
  await late.render();
  await late.act('toggle', 'fmt');
  await late.pickProject('p2');
  answer(listing([hook('fmt', { off: true })]));
  await settle();
  assert.ok(late.row('other'));
  assert.equal(late.row('fmt'), undefined);
});

test('Turn off applies at once, keeps focus and offers Undo', async () => {
  const h = mount();
  await h.render();
  h.button('fmt', 'toggle').focus();
  await h.act('toggle', 'fmt');
  assert.deepEqual(h.api.of('setOff'), [{ projectId: 'p1', id: 'fmt', off: true }]);
  assert.equal(h.active(), h.button('fmt', 'toggle'));
  assert.equal(h.active().textContent, 'Turn on');
  assert.equal(h.toasts[0].message, 'Turned off fmt.');
  assert.equal(h.toasts[0].actions[0].label, 'Undo');
  h.toasts[0].actions[0].onClick();
  h.toasts[0].actions[0].onClick();
  await settle();
  assert.deepEqual(h.api.of('setOff')[1], { projectId: 'p1', id: 'fmt', off: false });
  assert.equal(h.api.of('setOff').length, 2);
  assert.equal(h.button('fmt', 'toggle').textContent, 'Turn off');
  await h.act('toggle', 'fmt');
  await h.act('toggle', 'fmt');
  assert.equal(h.toasts.length, 2, 'turning on raises no toast');
});

test('Confirm removal drops the row; a refusal or rejection says so', async () => {
  const h = mount({ lists: { p1: [hook('gone', { status: 'removed' }), hook('fmt')] } });
  await h.render();
  await h.act('remove', 'gone');
  assert.equal(h.row('gone'), undefined);
  assert.equal(h.active(), h.button('fmt', 'open'));

  for (const setOff of [{ ok: false, code: 'failed' }, () => Promise.reject(new Error('x'))]) {
    projectHooks.resetProjectHooksCache();
    const failing = mount({ setOff });
    await failing.render();
    await failing.act('toggle', 'fmt');
    assert.match(failing.group().textContent, /That didn't work\. Try again\./);
    assert.equal(failing.toasts.length, 0);
  }
});

test('a failed describe says the hooks could not be loaded', async () => {
  for (const describe of [{ ok: false, code: 'failed' }, () => Promise.reject(new Error('x'))]) {
    projectHooks.resetProjectHooksCache();
    const h = mount({ describe });
    await h.render();
    assert.match(h.group().textContent, /Hooks could not be loaded\./);
  }
});

test('no hooks file: the starter button adds a hook, opens its review and focuses it', async () => {
  const h = mount({ describe: listing([], { state: 'none' }) });
  await h.render();
  assert.match(h.group().textContent, /No hooks in this project\. Hooks are listed in \.jenny\/hooks\.json\./);
  assert.equal(h.q('[data-action="project-hooks-open-file"]'), null);
  await h.act('starter');
  assert.deepEqual(h.api.of('createStarter'), [{ projectId: 'p1' }]);
  assert.ok(h.q('.hk-review'));
  assert.equal(h.active(), h.button('starter', 'open'));
});

test('an invalid file names the hook and reason, and warns about guards', async () => {
  const guard = hook('guard', { event: 'pre_tool', status: 'unreadable', reviewable: false });
  const cases = [
    [{ code: 'unknown_key', hook_id: 'fmt' }, [guard],
      'No hook runs: “fmt” in .jenny/hooks.json has a mistake (a setting Jenny does not know). Steps a trusted guard checked ask you first.'],
    [{ code: 'bad_json', hook_id: null }, [{ ...guard, off: true }], 'No hook runs: .jenny/hooks.json has a mistake (it is not valid JSON).'],
    [{ code: 'matcher_not_allowed', hook_id: null }, [], 'No hook runs: .jenny/hooks.json has a mistake (its matcher).'],
    [{ code: 'bad_encoding', hook_id: null }, [], 'No hook runs: .jenny/hooks.json has a mistake (it can\'t be read).'],
  ];
  for (const [problem, hooks, text] of cases) {
    projectHooks.resetProjectHooksCache();
    const h = mount({ describe: listing(hooks, { state: 'invalid', problem }) });
    await h.render();
    const note = h.q('.hk-invalid');
    assert.equal(note.textContent.trim(), text);
    assert.ok(note.querySelector('.status-dot--warn'));
    if (hooks.length) assert.ok(h.button('guard', 'toggle'));
  }
});

test('Escape closes the open review and returns focus to its button', async () => {
  const h = mount();
  await h.render();
  await h.act('open', 'fmt');
  h.q('.hk-review pre[tabindex]').focus();
  h.escape(h.active());
  assert.equal(h.q('.hk-review'), null);
  assert.equal(h.active(), h.button('fmt', 'open'));
});

test('coming back to the window reads the file again, only while Permissions is on screen', async () => {
  const h = mount();
  const focus = async () => { h.dom.window.dispatchEvent(new h.dom.window.Event('focus')); await settle(); };
  // jsdom has no layout: say whether Settings is on screen.
  let shown = true;
  Object.defineProperty(h.dom.window.HTMLElement.prototype, 'offsetParent', { get() { return shown ? this.ownerDocument.body : null; } });
  await h.render();
  h.api.lists.p1.push(hook('added', { status: 'new' }));
  await focus();
  assert.ok(h.row('added'));
  const asked = h.api.of('describe').length;
  shown = false;
  await focus();
  assert.equal(h.api.of('describe').length, asked, 'Settings was closed on Permissions');
  shown = true;
  h.start({ active: false });
  await focus();
  assert.equal(h.api.of('describe').length, asked);
});

test('a trusted hook says how its last run went; one that is off or waits for review does not', async () => {
  const run = (over = {}) => ({ at: Date.now() - 4 * 60000, duration_ms: 312, result: 'none', code: '', ...over });
  const failed = { result: 'failed', code: 'timeout' };
  const h = mount({ lists: { p1: [
    hook('good', { last_run: run() }), hook('fresh', { last_run: run({ at: Date.now() }) }), hook('bad', { last_run: run(failed) }),
    hook('off', { off: true, last_run: run(failed) }), hook('edited', { status: 'changed', last_run: run() }),
  ] } });
  await h.render();
  const detail = (id) => h.row(id).querySelector('.tools-approval-rule-detail').textContent.split(' · ')[1];
  assert.deepEqual(['good', 'fresh', 'bad', 'off', 'edited'].map(detail), [
    'On, last run 4 minutes ago, 0.3 s', 'On, last run just now, 0.3 s', 'Last run 4 minutes ago failed: it took too long',
    'Off', 'Changed, does not run',
  ]);
});
