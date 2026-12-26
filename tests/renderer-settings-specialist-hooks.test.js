'use strict';
// new-test-file: tests/renderer-settings-specialists.test.js is at 594 of 600 lines; this covers the hooks of a specialist review (row 257 Wave 6).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const page = require('../renderer/shell/renderer-settings-specialists');

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

const REVIEWER = (status) => ({ ref: 'project.reviewer', origin: 'project', id: 'reviewer', file: 'reviewer.md', status, code: null, field: null,
  applies: true, shadowed: false, name: 'reviewer', description: 'Reviews.', mode: 'read', copiesChat: false });
const definitionOf = (over = {}) => ({ id: 'reviewer', name: 'reviewer', description: 'Reviews.', tools: null, disallowedTools: [], skills: null,
  mcpServers: null, model: '', effort: '', mode: 'read', memoryScope: '', maxTurns: 0, hooks: [], context: '', ...over });
const file = (path, text, over = {}) => ({ path, lines: text === null ? null : text.split('\n').length, code: null, text, ...over });
const hook = (over = {}) => ({ id: 'guard', event: 'pre_tool', matcher: '*', command: ['node', 'guard.js'], timeout_seconds: 30, code: null,
  files: [file('guard.js', 'let a = 1;\nlet b = 2;')], ...over });

function mount(t, { status = 'new', hooks = [], hooksOn = true, fields = {}, before = null, changedScripts = [], approve } = {}) {
  page.resetSpecialistsCache();
  const dom = new JSDOM('<section class="settings-card"><div id="specialistsHost"></div></section>');
  const doc = dom.window.document;
  const row = REVIEWER(status);
  const definition = definitionOf({ hooks: hooks.map((entry) => ({ id: entry.id })), ...fields });
  const calls = [];
  const group = (rows) => ({ state: 'ok', rows });
  const listing = { ok: true, enabled: true, project: group([row]), personal: group([]), builtin: group([]) };
  const api = {
    list: async () => listing,
    review: async () => ({ ok: true, row, sha256: 'sha', version: 'v1', definition, instructions: 'Look here.', source: { fields: definition, instructions: 'Look here.' },
      before, approvedBefore: Boolean(before), changedScripts, shadows: null, access: { tools: ['read_file'], writeTools: [], skills: null, missing: [] }, hooks, hooksOn }),
    approve: async (args) => { calls.push(args); return approve || listing; },
  };
  const click = async (action) => {
    doc.querySelector(`[data-action="sp-${action}"]`).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
  };
  const open = async () => {
    await page.renderSpecialists({ document: doc, api, active: true, projectsApi: { list: async () => ({ projects: [{ id: 'p1', name: 'Tax', root_path: 'D:\\tax' }] }) } });
    await settle();
    await click(status === 'ready' ? 'view' : 'review');
  };
  t.after(() => dom.window.close());
  const detail = () => doc.querySelector('.sp-detail');
  const lines = () => [...detail().querySelectorAll('p')].map((el) => el.textContent);
  return { doc, open, click, calls, detail, lines, approveButton: () => doc.querySelector('[data-action="sp-approve"]') };
}

const INTRO = 'These programs run on this PC with your rights while a helper works as this specialist. Approving covers these exact scripts.';

test('every hook shows when it runs, its command, its time limit and each script, after the access lines', async (t) => {
  const h = mount(t, { hooks: [
    hook({ command: ['node', 'guard.js', '--out', 'C:\\My Files\\a.txt'] }),
    hook({ id: 'b', event: 'post_tool', matcher: 'edit_file|write_file', command: ['node', 'after.js'], files: [] }),
    hook({ id: 'c', event: 'session_start', files: [file('one.js', 'x')] }),
    hook({ id: 'd', event: 'turn_end', timeout_seconds: 5, files: [] }),
  ] });
  await h.open();
  const lines = h.lines();
  const at = (text) => { const index = lines.indexOf(text); assert.ok(index >= 0, `${text} :: ${lines.join(' | ')}`); return index; };
  assert.ok(at('Hooks') > at('Tools: read_file'), 'after the access lines');
  assert.ok(at(INTRO) > at('Hooks') && at(INTRO) < at('Before every tool'));
  for (const text of ['Before every tool', 'After edit_file, write_file', 'When the helper starts', 'When the helper finishes', 'Stops after 30 s', 'Stops after 5 s']) at(text);
  const commands = [...h.detail().querySelectorAll('pre[data-hook-command]')].map((el) => el.textContent);
  assert.equal(commands[0], 'node guard.js --out "C:\\My Files\\a.txt"');
  assert.equal(commands[1], 'node after.js');
  const triggers = [...h.detail().querySelectorAll('.sp-disclosure')];
  assert.deepEqual(triggers.map((el) => el.textContent), ['Script guard.js, 2 lines', 'Script one.js, 1 line']);
  const script = h.doc.getElementById(triggers[0].getAttribute('aria-controls'));
  assert.equal(script.querySelector('pre').textContent, 'let a = 1;\nlet b = 2;');
  assert.equal(script.hidden, true, 'closed until asked');
  assert.equal(lines.some((text) => /not active|Project hooks are turned off/.test(text)), false);
  assert.equal(h.approveButton().hasAttribute('aria-disabled'), false);
  await h.click('approve');
  assert.equal(h.calls.length, 1);
});

test('with project hooks off the section says these do not run', async (t) => {
  const h = mount(t, { hooks: [hook()], hooksOn: false });
  await h.open();
  assert.ok(h.lines().includes(`${INTRO} Project hooks are turned off, so these don't run now.`), h.lines().join(' | '));
});

test('a hook or script that cannot be used says why, and Approve is greyed with its reason yet focusable', async (t) => {
  const cases = [
    [hook({ code: 'unlisted_file', files: [] }), "It runs a file that isn't listed under files, so it can't be approved."],
    [hook({ code: 'bad_program' }), "Its program can't be used, so it can't be approved."],
    [hook({ files: [file('gone.js', null, { code: 'not_found' })] }), "Can't read gone.js"],
  ];
  for (const [entry, why] of cases) {
    const h = mount(t, { hooks: [entry] });
    await h.open();
    assert.ok(h.lines().includes(why), `${why} :: ${h.lines().join(' | ')}`);
    const approve = h.approveButton();
    assert.equal(approve.getAttribute('aria-disabled'), 'true', why);
    assert.equal(approve.disabled, false, 'still reachable by Tab');
    assert.equal(h.doc.getElementById(approve.getAttribute('aria-describedby')).textContent,
      "One of its hooks can't be used as written, so it can't be approved.");
    await h.click('approve');
    assert.equal(h.calls.length, 0, why);
  }
});

test('a refused approval over a hook says so', async (t) => {
  const h = mount(t, { hooks: [hook()], approve: { ok: false, code: 'hook_file' } });
  await h.open();
  await h.click('approve');
  assert.match(h.doc.querySelector('[data-sp-status]').textContent, /One of its hooks can't be used as written, so it wasn't approved\./);
});

test('a script, path, command and matcher are all text', async (t) => {
  const bad = '"><img src=x onerror=alert(1)>';
  const h = mount(t, { hooks: [hook({ matcher: bad, command: [bad], files: [file(bad, bad), file(`x${bad}`, null, { code: 'unreadable' })] })] });
  await h.open();
  assert.equal(h.doc.querySelector('img'), null);
  assert.equal(h.detail().querySelector('.inv-collapsible-content pre').textContent, bad);
  assert.equal(h.detail().querySelector('pre[data-hook-command]').textContent, `"${bad}"`);
  assert.ok(h.lines().includes(`Before ${bad}`));
});

test('a changed file shows its hooks in full, and says when only a script changed', async (t) => {
  const hooks = [hook()];
  const definition = definitionOf({ hooks: [{ id: 'guard' }] });
  const h = mount(t, { status: 'changed', hooks, before: { definition, instructions: 'Look here.' }, changedScripts: ['guard.js'] });
  await h.open();
  assert.ok(h.lines().includes('Hook scripts that changed: guard.js'), h.lines().join(' | '));
  assert.equal(h.detail().querySelector('.sp-diff'), null);
  assert.equal(h.lines().includes('No settings changed.'), false);
  const trigger = h.detail().querySelector('.sp-disclosure');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(h.doc.getElementById(trigger.getAttribute('aria-controls')).hidden, false);

  const edited = mount(t, { status: 'changed', hooks, before: { definition, instructions: 'Old.' } });
  await edited.open();
  assert.equal(edited.lines().some((line) => line.startsWith('Hook scripts that changed')), false);
  assert.ok(edited.detail().querySelector('.sp-diff'));
});

test('a specialist that starts with a copy of the chat says so', async (t) => {
  const h = mount(t, { status: 'ready', fields: { context: 'fork' } });
  await h.open();
  assert.ok(h.lines().includes('It starts with a copy of the chat.'), h.lines().join(' | '));
  assert.equal(h.lines().includes('Hooks'), false, 'no hooks, no section');
});
