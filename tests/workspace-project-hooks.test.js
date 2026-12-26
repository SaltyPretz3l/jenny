'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createProjectTrustStore } = require('../services/workspace-project-trust');
const { createProjectHooks } = require('../services/workspace-project-hooks');
const {
  HOOK_EVENTS, LIMITS, definitionHash, matcherCovers, parseHooksFile,
} = require('../services/workspace-project-hooks-schema');

const LINT = {
  id: 'guard', event: 'pre_tool', matcher: 'edit_file|write_file',
  command: ['node', '.jenny/hooks/guard.js'], files: ['.jenny/hooks/guard.js'],
};
const NOTHING = { run: [], lapsed: [] };

function memoryStore() {
  const box = { value: undefined };
  return {
    box,
    readWithStatus: (fallback) => ({ value: box.value === undefined ? fallback : JSON.parse(JSON.stringify(box.value)) }),
    write: (value) => { box.value = JSON.parse(JSON.stringify(value)); },
  };
}

function folder(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-hooks-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root, name, text) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}

const fileText = (...hooks) => JSON.stringify({ version: 1, hooks });
const writeHooks = (root, ...hooks) => put(root, '.jenny/hooks.json', fileText(...hooks));

function setup(t, ...hooks) {
  const root = folder(t);
  put(root, '.jenny/hooks/guard.js', 'one\ntwo\n');
  if (hooks.length) writeHooks(root, ...hooks);
  const logs = [];
  const trust = createProjectTrustStore({ store: memoryStore() });
  const api = createProjectHooks({ getTrust: () => trust, logger: (...entry) => logs.push(entry) });
  return { root, trust, api, logs };
}

const hookOf = async (api, root, id = 'guard') => (await api.describe(root)).hooks.find((hook) => hook.id === id);
const confirmNow = async (api, root, id = 'guard') => api.confirm(root, id, (await hookOf(api, root, id)).token);
const lapse = (reason, event = 'pre_tool') => ({ run: [], lapsed: [{ id: 'guard', event, reason }] });

test('a well formed file parses with its defaults, and a BOM is accepted', () => {
  const bare = { id: 'a', event: 'turn_end', command: ['node'] };
  const parsed = parseHooksFile(`\ufeff${fileText(bare)}`);
  assert.deepEqual(parsed, {
    ok: true,
    hooks: [{ id: 'a', event: 'turn_end', matcher: '*', command: ['node'], files: [], timeout_seconds: 30 }],
  });
  assert.deepEqual(HOOK_EVENTS, ['pre_tool', 'post_tool', 'turn_end', 'session_start']);
  assert.equal(LIMITS.hooks, 16);
});

test('the schema is closed: anything unknown or out of bounds refuses the whole file', () => {
  const many = Array.from({ length: 17 }, (_, index) => ({ ...LINT, id: `h${index}` }));
  const cases = [
    ['{', 'bad_json', null],
    ['[]', 'bad_shape', null],
    [JSON.stringify({ version: 1, hooks: [], extra: 1 }), 'unknown_key', null],
    [JSON.stringify({ version: 2, hooks: [] }), 'bad_version', null],
    [JSON.stringify({ version: 1, hooks: {} }), 'bad_shape', null],
    [fileText(...many), 'too_many_hooks', null],
    [fileText({ ...LINT, shell: true }), 'unknown_key', 'guard'],
    ['{"version":1,"hooks":[{"__proto__":{}}]}', 'unknown_key', null],
    [fileText(null), 'bad_hook', null],
    [fileText({ ...LINT, id: 'Bad Id' }), 'bad_id', null],
    [fileText(LINT, LINT), 'duplicate_id', 'guard'],
    [fileText({ ...LINT, event: 'pre_model' }), 'bad_event', 'guard'],
    [fileText({ ...LINT, event: 'turn_end' }), 'matcher_not_allowed', 'guard'],
    [fileText({ ...LINT, matcher: 'edit.*(' }), 'bad_matcher', 'guard'],
    [fileText({ ...LINT, matcher: 'a||b' }), 'bad_matcher', 'guard'],
    [fileText({ ...LINT, matcher: '' }), 'bad_matcher', 'guard'],
    [fileText({ ...LINT, matcher: 'a'.repeat(201) }), 'bad_matcher', 'guard'],
    [fileText({ ...LINT, command: 'node x' }), 'bad_command', 'guard'],
    [fileText({ ...LINT, command: [] }), 'bad_command', 'guard'],
    [fileText({ ...LINT, command: ['node', 'a\nb'] }), 'bad_command', 'guard'],
    [fileText({ ...LINT, command: new Array(33).fill('a') }), 'bad_command', 'guard'],
    [fileText({ ...LINT, files: ['../x'] }), 'bad_files', 'guard'],
    [fileText({ ...LINT, files: ['a', './a'] }), 'bad_files', 'guard'],
    [fileText({ ...LINT, timeout_seconds: 121 }), 'bad_timeout', 'guard'],
    [fileText({ ...LINT, timeout_seconds: 1.5 }), 'bad_timeout', 'guard'],
    [`${fileText(LINT)}${' '.repeat(65 * 1024)}`, 'too_large', null],
  ];
  for (const [text, code, hookId] of cases) {
    assert.deepEqual(parseHooksFile(text), { ok: false, code, hookId }, `${code}: ${text.slice(0, 120)}`);
  }
});

test('a matcher covers whole tool names only, with alternatives and a wildcard', () => {
  for (const [matcher, name, covered] of [
    ['edit_file|write_file', 'write_file', true],
    ['edit_file', 'edit_file_2', false],
    ['edit_file', 'Edit_file', false],
    ['*_file', 'read_file', true],
    ['mcp.*:run', 'mcp.server:run', true],
    ['a*a', 'a', false],
    ['*ab*ab*', 'xabyab', true],
    ['*ab*ab*', 'xab', false],
    ['a.c', 'abc', false],
    ['*', 'anything', true],
  ]) {
    assert.equal(matcherCovers(matcher, name), covered, `${matcher} ${name}`);
  }
  const started = Date.now();
  assert.equal(matcherCovers('*a*a*a*a*b', 'a'.repeat(128)), false);
  assert.equal(Date.now() - started < 200, true);
});

test('the definition hash ignores the id and the order of files', () => {
  const base = { event: 'pre_tool', matcher: '*', command: ['node'], files: ['a', 'b'], timeout_seconds: 30 };
  assert.equal(definitionHash({ ...base, id: 'x' }), definitionHash({ ...base, id: 'y', files: ['b', 'a'] }));
  for (const change of [{ matcher: 'a' }, { event: 'post_tool' }, { command: ['n'] }, { timeout_seconds: 31 }]) {
    assert.notEqual(definitionHash(base), definitionHash({ ...base, ...change }), JSON.stringify(change));
  }
});

test('a new hook never runs or lapses; confirming the shown token trusts it', async (t) => {
  const { root, api, logs } = setup(t, LINT);
  const shown = await hookOf(api, root);
  assert.deepEqual([shown.status, shown.off, shown.code, shown.files[0].lines], ['new', false, null, 2]);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), NOTHING);
  assert.deepEqual(await api.events(root), { pre_tool: false, post_tool: false, turn_end: false, session_start: false });

  assert.deepEqual(await api.confirm(root, 'guard', 'f'.repeat(64)), { ok: false, code: 'changed' });
  assert.deepEqual(await api.confirm(root, 'guard', null), { ok: false, code: 'changed' });
  assert.deepEqual(await api.confirm(root, 'guard', shown.token), { ok: true });
  assert.equal((await hookOf(api, root)).status, 'trusted');

  const script = path.join(root, '.jenny', 'hooks', 'guard.js');
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), {
    run: [{ id: 'guard', argv: ['node', script], files: [script], timeoutMs: 30_000 }],
    lapsed: [],
  });
  assert.deepEqual(await api.plan(root, 'pre_tool', 'read_file'), NOTHING);
  assert.deepEqual(await api.plan(root, 'post_tool', 'edit_file'), NOTHING);
  assert.equal((await api.events(root)).pre_tool, true);
  const text = JSON.stringify(logs);
  assert.equal(text.includes('guard.js') || text.includes(root), false);
});

test('a token shown before an edit is refused, and an edited script lapses until the bytes return', async (t) => {
  const { root, api } = setup(t, LINT);
  const { token } = await hookOf(api, root);
  put(root, '.jenny/hooks/guard.js', 'changed');
  assert.deepEqual(await api.confirm(root, 'guard', token), { ok: false, code: 'changed' });

  await confirmNow(api, root);
  put(root, '.jenny/hooks/guard.js', 'again');
  assert.equal((await hookOf(api, root)).status, 'changed');
  assert.deepEqual(await api.plan(root, 'pre_tool', 'write_file'), lapse('changed'));
  assert.deepEqual(await api.plan(root, 'pre_tool', 'read_file'), NOTHING);

  put(root, '.jenny/hooks/guard.js', 'changed');
  assert.equal((await hookOf(api, root)).status, 'trusted');
  assert.equal((await api.plan(root, 'pre_tool', 'write_file')).run.length, 1);
});

test('narrowing the matcher or moving the event still lapses for what was confirmed', async (t) => {
  const { root, api } = setup(t, LINT);
  await confirmNow(api, root);
  for (const change of [{ matcher: 'nothing' }, { event: 'post_tool' }, { event: 'turn_end', matcher: undefined }]) {
    writeHooks(root, { ...LINT, ...change });
    assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('changed'), JSON.stringify(change));
    assert.deepEqual(await api.plan(root, 'post_tool', 'edit_file'), NOTHING);
    const events = await api.events(root);
    assert.deepEqual([events.pre_tool, events.post_tool, events.turn_end], [true, false, false]);
  }
});

test('a removed hook, a deleted file and an invalid file each lapse; confirming removal ends it', async (t) => {
  const { root, api } = setup(t, LINT);
  await confirmNow(api, root);
  const file = path.join(root, '.jenny', 'hooks.json');
  assert.deepEqual(await api.confirmRemoval(root, 'guard'), { ok: false, code: 'present' });

  put(root, '.jenny/hooks.json', '{ nope');
  const broken = await api.describe(root);
  assert.deepEqual([broken.state, broken.code, broken.hooks[0].status], ['invalid', 'bad_json', 'unreadable']);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('unreadable'));
  assert.deepEqual(await api.confirmRemoval(root, 'guard'), { ok: false, code: 'invalid_file' });

  writeHooks(root);
  assert.equal((await hookOf(api, root)).status, 'removed');
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('removed'));

  fs.rmSync(file);
  const gone = await api.describe(root);
  assert.deepEqual([gone.state, gone.hooks[0].status, gone.hooks[0].token], ['none', 'removed', null]);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('removed'));

  assert.deepEqual(await api.confirmRemoval(root, 'guard'), { ok: true });
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), NOTHING);
  assert.deepEqual(await api.confirmRemoval(root, 'guard'), { ok: false, code: 'not_found' });
  assert.deepEqual(await api.describe(root), { state: 'none', code: null, hookId: null, hooks: [] });
});

test('an off hook neither runs nor lapses, and stays off when its definition changes', async (t) => {
  const { root, api, trust } = setup(t, LINT);
  assert.deepEqual(await api.setOff(root, 'unknown', true), { ok: false, code: 'not_found' });
  assert.deepEqual(await api.setOff(root, 'guard', true), { ok: true });
  assert.deepEqual(await api.setOff(root, 'guard', false), { ok: true });
  assert.deepEqual(trust.readHooks(root), {});

  await confirmNow(api, root);
  await api.setOff(root, 'guard', true);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), NOTHING);
  assert.equal((await api.events(root)).pre_tool, false);
  writeHooks(root, { ...LINT, timeout_seconds: 5 });
  assert.deepEqual([(await hookOf(api, root)).off, (await hookOf(api, root)).status], [true, 'changed']);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), NOTHING);

  await api.setOff(root, 'guard', false);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('changed'));
});

test('a hook named like an Object member starts untrusted and can be confirmed', async (t) => {
  const { root, api } = setup(t, { ...LINT, id: 'constructor' });
  assert.equal((await hookOf(api, root, 'constructor')).status, 'new');
  assert.deepEqual(await confirmNow(api, root, 'constructor'), { ok: true });
  assert.equal((await hookOf(api, root, 'constructor')).status, 'trusted');
});

test('an unlisted project file or a bad program refuses the hook', async (t) => {
  const { root, api } = setup(t);
  put(root, 'tools/other.js', 'x');
  const outside = folder(t);
  put(outside, 'tool.js', 'x');
  for (const [command, code] of [
    [['node', 'tools/other.js'], 'unlisted_file'],
    [['node', path.join(root, 'tools', 'other.js')], 'unlisted_file'],
    [['node', '.jenny/hooks/guard.js', './tools/other.js'], 'unlisted_file'],
    [['tools/missing.exe'], 'bad_program'],
    [['./tools'], 'bad_program'],
    [[path.join(root, 'nope.exe')], 'bad_program'],
  ]) {
    writeHooks(root, { ...LINT, command });
    const shown = await hookOf(api, root);
    assert.deepEqual([shown.status, shown.code, shown.token], ['unreadable', code, null], command.join(' '));
    assert.equal((await api.confirm(root, 'guard', shown.token)).ok, false);
  }
  for (const command of [
    [process.execPath, path.join(outside, 'tool.js'), 'tools', '--flag'],
    ['.jenny/hooks/guard.js'],
    ['node', path.join(root, '.jenny', 'hooks', 'guard.js')],
  ]) {
    writeHooks(root, { ...LINT, command });
    assert.equal((await hookOf(api, root)).status, 'new', command.join(' '));
  }
});

test('an argument that later names a new project file lapses a confirmed hook', async (t) => {
  const { root, api } = setup(t, { ...LINT, command: ['node', '.jenny/hooks/guard.js', 'extra.js'] });
  await confirmNow(api, root);
  put(root, 'extra.js', 'x');
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('unreadable'));
});

test('a listed file that is missing is unreadable and lapses', async (t) => {
  const { root, api } = setup(t, LINT);
  await confirmNow(api, root);
  fs.rmSync(path.join(root, '.jenny', 'hooks', 'guard.js'));
  const shown = await hookOf(api, root);
  assert.deepEqual([shown.status, shown.files[0].code, shown.files[0].sha256], ['unreadable', 'not_found', null]);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), lapse('unreadable'));
});

test('a link out of the project is refused, for listed files and for .jenny itself', async (t) => {
  const { root, api } = setup(t);
  const outside = folder(t);
  put(outside, 'out.js', 'x');
  put(outside, 'hooks.json', fileText(LINT));
  fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  writeHooks(root, { ...LINT, command: ['node', 'linked/out.js'], files: ['linked/out.js'] });
  const shown = await hookOf(api, root);
  assert.deepEqual([shown.status, shown.files[0].code, shown.token], ['unreadable', 'outside_root', null]);
  writeHooks(root, { ...LINT, command: ['node', 'linked/out.js'], files: [] });
  assert.equal((await hookOf(api, root)).code, 'unlisted_file');

  fs.rmSync(path.join(root, '.jenny'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(root, '.jenny'), 'junction');
  assert.deepEqual(await api.describe(root), { state: 'invalid', code: 'unsafe_path', hookId: null, hooks: [] });

  // A link left pointing nowhere is not the same as no file.
  fs.rmSync(outside, { recursive: true, force: true });
  assert.equal((await api.describe(root)).code, 'unsafe_path');

  fs.unlinkSync(path.join(root, '.jenny'));
  fs.mkdirSync(path.join(root, '.jenny', 'hooks.json'), { recursive: true });
  assert.equal((await api.describe(root)).code, 'unsafe_path');
});

test('with no store nothing is trusted, and a missing root or file is quiet', async (t) => {
  const { root } = setup(t, LINT);
  const api = createProjectHooks({ getTrust: () => null });
  const shown = await hookOf(api, root);
  assert.deepEqual([shown.status, shown.token], ['new', null]);
  assert.deepEqual(await api.plan(root, 'pre_tool', 'edit_file'), NOTHING);
  assert.deepEqual(await api.events(root), { pre_tool: false, post_tool: false, turn_end: false, session_start: false });
  assert.deepEqual(await api.confirm(root, 'guard', 'a'.repeat(64)), { ok: false, code: 'unavailable' });
  assert.deepEqual(await api.setOff(root, 'guard', true), { ok: false, code: 'unavailable' });
  assert.deepEqual(await api.confirmRemoval(root, 'guard'), { ok: false, code: 'unavailable' });
  for (const missing of [path.join(root, 'missing'), '', null]) {
    assert.deepEqual(await api.describe(missing), { state: 'none', code: null, hookId: null, hooks: [] });
  }
});

test('a file that is not UTF-8 is invalid', async (t) => {
  const { root, api } = setup(t);
  put(root, '.jenny/hooks.json', Buffer.from([0x7b, 0xff, 0x7d]));
  assert.equal((await api.describe(root)).code, 'bad_encoding');
  put(root, '.jenny/hooks.json', Buffer.alloc(64 * 1024 + 1, 0x20));
  assert.equal((await api.describe(root)).code, 'too_large');
});
