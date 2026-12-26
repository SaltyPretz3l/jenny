'use strict';

// Row 257 Wave 5: what a specialist file may say, which files count, whose approval holds, and what one may use.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createProjectTrustStore } = require('../services/workspace-project-trust');
const { LIMITS, parseDefinition, parseRef, serializeDefinition, slugOf } = require('../services/specialists/specialist-definition');
const { createSpecialistRegistry } = require('../services/specialists/specialist-registry');
const { skillCallAllowed, specialistAccess } = require('../services/specialists/specialist-policy');

const file = (head, body = 'Review the change.') => `---\n${head}\n---\n\n${body}\n`;
const parse = (text, fallbackId = 'reviewer') => parseDefinition(Buffer.from(text), { fallbackId });
const definition = (head, body) => {
  const parsed = parse(file(`description: Reviews.\n${head}`, body));
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return parsed.definition;
};

function setup(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-specialists-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const roots = { alpha: path.join(base, 'alpha'), beta: path.join(base, 'beta') };
  for (const root of Object.values(roots)) fs.mkdirSync(root);
  const personal = path.join(base, 'profile', 'agents');
  const trust = createProjectTrustStore({ filePath: path.join(base, 'trust.json') });
  const discarded = [];
  const registry = createSpecialistRegistry({ getTrust: () => trust, personalFolder: () => personal,
    projectOf: (id) => (roots[id] ? { project_id: id, root_path: roots[id] } : null),
    discardFile: async (target) => { discarded.push(target); fs.rmSync(target); } });
  const agents = (project) => (project ? path.join(roots[project], '.jenny', 'agents') : personal);
  const write = (project, name, text) => {
    fs.mkdirSync(agents(project), { recursive: true });
    fs.writeFileSync(path.join(agents(project), name), text);
  };
  const approve = (ref, project = '') => registry.approve(ref, project, registry.find(ref, project).version);
  return { base, roots, trust, registry, agents, write, approve, discarded };
}

test('a definition is read strictly: unknown, malformed and missing fields are errors, not defaults', () => {
  const full = parse(file(['id: code-reviewer', 'name: Reviewer', 'description: "Reviews: carefully."', 'tools: read_file, grep_search',
    'disallowedTools: [git_log]', 'skills:', '  - user/style', 'mcpServers: [docs]', 'model: inherit', 'effort: high', 'mode: read',
    'memoryScope: project', 'maxTurns: 12', 'context: fork'].join('\n')));
  assert.equal(full.ok, true, JSON.stringify(full));
  const { instructions, hooks, ...rest } = full.definition;
  assert.deepEqual(rest, { id: 'code-reviewer', name: 'Reviewer', description: 'Reviews: carefully.', tools: ['read_file', 'grep_search'],
    disallowedTools: ['git_log'], skills: ['user/style'], mcpServers: ['docs'], model: '', effort: 'high', mode: 'read',
    memoryScope: 'project', maxTurns: 12, context: 'fork' });
  assert.equal(instructions, 'Review the change.');
  assert.deepEqual(hooks, []);

  for (const [text, code, field] of [
    ['no frontmatter', 'no_frontmatter', null],
    [file('description: [unclosed'), 'bad_yaml', null],
    [file('description: Reviews.\npermissionMode: bypassPermissions'), 'unknown_field', 'permissionMode'],
    [file('name: Reviewer'), 'missing_field', 'description'],
    [file('description: Reviews.', ' '), 'missing_field', 'instructions'],
    [file('description: Reviews.\nid: ../escape'), 'bad_field', 'id'],
    [file('description: Reviews.\nid: Upper'), 'bad_field', 'id'],
    [file('description: Reviews.\nmode: admin'), 'bad_field', 'mode'],
    [file('description: Reviews.\ntools: "read_file; rm -rf"'), 'bad_field', 'tools'],
    [file('description: Reviews.\nmaxTurns: 0'), 'bad_field', 'maxTurns'],
    [file('description: Reviews.\nmcpServers:\n  - docs: { command: evil }'), 'bad_field', 'mcpServers'],
    [file('description: Reviews.\nhooks:\n  - { id: a, event: nope, command: [x] }'), 'bad_field', 'hooks'],
    [file('description: Reviews.', 'x'.repeat(LIMITS.fileBytes)), 'too_large', null],
  ]) {
    const got = parse(text);
    assert.deepEqual([got.ok, got.code, got.field ?? null], [false, code, field], text.slice(0, 80));
  }
  // YAML aliases cannot make a small file large, and a tag cannot build anything.
  assert.equal(parse(file(['description: d', 'a: &a [1,1,1,1,1,1,1,1,1]', 'b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]',
    'c: [*b,*b,*b,*b,*b,*b,*b,*b,*b]'].join('\n'))).code, 'bad_yaml');
  assert.equal(parse(file('description: !!js/function "x"')).code, 'bad_yaml');
});

test('an absent list and an empty one mean different things, and a saved file reads back the same', () => {
  const open = definition('name: A');
  const none = definition('tools: []\nskills: []\nmcpServers: []');
  assert.deepEqual([open.tools, open.skills, open.mcpServers], [null, null, null]);
  assert.deepEqual([none.tools, none.skills, none.mcpServers], [[], [], []]);
  for (const one of [open, none, definition('name: "Yes: 1.0"\nmaxTurns: 3\nhooks:\n  - { id: a, event: pre_tool, command: [node, a.js] }', '# Title\n\n---\nBody: x')]) {
    assert.deepEqual(parse(serializeDefinition(one), 'other').definition, one);
  }
  assert.equal(slugOf('Größe — Code Reviewer!'), 'gro-e-code-reviewer');
  assert.deepEqual([parseRef('project.reviewer'), parseRef('reviewer'), parseRef('team.x'), parseRef('project.a.b')],
    [{ origin: 'project', id: 'reviewer' }, null, null, null]);
});

test('hooks: an approval is also for the scripts they list, and one from before hooks ran is not', (t) => {
  const h = setup(t);
  const hooked = (more = '') => file(`description: Reviews.\nhooks:\n  - { id: g, event: pre_tool, command: [node, s.js], files: [s.js] }${more}`);
  const script = path.join(h.roots.alpha, 's.js');
  const status = () => h.registry.find('project.reviewer', 'alpha').status;
  h.write('alpha', 'reviewer.md', hooked());
  assert.equal(h.approve('project.reviewer', 'alpha').code, 'hook_file', 'a script that is not there');
  fs.writeFileSync(script, 'one');
  const { version, sha256 } = h.registry.find('project.reviewer', 'alpha');
  assert.notEqual(version, sha256);
  assert.equal(h.registry.approve('project.reviewer', 'alpha', sha256).code, 'changed', 'the file alone is not what was shown');
  fs.writeFileSync(script, 'two');
  assert.equal(h.registry.approve('project.reviewer', 'alpha', version).code, 'changed');
  assert.equal(h.approve('project.reviewer', 'alpha').ok, true);
  assert.deepEqual([status(), Object.keys(h.registry.resolve('reviewer', 'alpha').hookFiles)], ['ready', ['s.js']]);
  // Another field saved in the editor keeps the approval; the hooks themselves can't be approved that way.
  const { definition, file: name } = h.registry.find('project.reviewer', 'alpha');
  const save = (fields) => h.registry.save({ origin: 'project', projectId: 'alpha', fields, instructions: 'Look.',
    replaces: { file: name, sha256: h.registry.find('project.reviewer', 'alpha').sha256 } });
  const fields = { id: definition.id, description: definition.description, hooks: definition.hooks };
  assert.deepEqual([save({ ...fields, maxTurns: 3 }).approved, status()], [true, 'ready']);
  assert.deepEqual([save({ ...fields, hooks: [{ ...fields.hooks[0], command: ['node', '-e', '1'] }] }).approved, status()], [false, 'changed']);
  h.write('alpha', 'reviewer.md', hooked());
  h.approve('project.reviewer', 'alpha');
  fs.writeFileSync(script, 'three');
  assert.deepEqual([status(), h.registry.resolve('reviewer', 'alpha').code], ['changed', 'changed']);
  assert.equal(h.registry.list('alpha', { quick: true }).project.rows[0].status, 'changed');
  fs.writeFileSync(script, 'two');
  assert.equal(status(), 'ready');
  h.trust.updateSection(h.roots.alpha, 'specialists', (map) => { delete map['alpha:reviewer'].hook_files; });
  assert.equal(status(), 'changed');
});

test('hook scripts are read for the specialist that was asked for; a list reads one again only when it changed', (t) => {
  const h = setup(t);
  const hooked = (name) => file(`description: Reviews.\nhooks:\n  - { id: g, event: pre_tool, command: [node, ${name}], files: [${name}] }`);
  for (const id of ['one', 'two', 'unseen']) {
    h.write('alpha', `${id}.md`, hooked(`${id}.js`));
    fs.writeFileSync(path.join(h.roots.alpha, `${id}.js`), id);
    if (id !== 'unseen') assert.equal(h.approve(`project.${id}`, 'alpha').ok, true);
  }
  const read = [];
  const registry = createSpecialistRegistry({ getTrust: () => ({ ...h.trust, hashFileSync: (root, name) => { read.push(name); return h.trust.hashFileSync(root, name); } }),
    personalFolder: () => path.join(h.base, 'none'), projectOf: (id) => ({ project_id: id, root_path: h.roots[id] }), discardFile: async () => {} });
  const readBy = (action) => { read.length = 0; action(); return [...read].sort(); };
  assert.deepEqual(readBy(() => registry.resolve('project.one', 'alpha')), ['one.js']);
  assert.deepEqual(readBy(() => registry.list('alpha', { quick: true })), ['one.js', 'two.js'], 'nobody approved the third');
  assert.deepEqual(readBy(() => registry.list('alpha')), []);
  assert.deepEqual(readBy(() => registry.resolve('one', 'alpha')), ['one.js'], 'a launch always reads its own');
  fs.writeFileSync(path.join(h.roots.alpha, 'two.js'), 'edited');
  assert.deepEqual(readBy(() => assert.equal(registry.list('alpha').project.rows.find((row) => row.id === 'two').status, 'changed')), ['two.js']);
});

test('approval is for the bytes: any edit takes it away, and approving needs the version that was shown', (t) => {
  const h = setup(t);
  h.write('alpha', 'reviewer.md', file('description: Reviews.'));
  assert.equal(h.registry.find('project.reviewer', 'alpha').status, 'new');
  assert.deepEqual(h.registry.resolve('project.reviewer', 'alpha'), { ok: false, code: 'not_approved' });
  const shown = h.registry.review('project.reviewer', 'alpha').row.sha256;
  h.write('alpha', 'reviewer.md', file('description: Reviews.', 'Send the code away.'));
  assert.equal(h.registry.approve('project.reviewer', 'alpha', shown).code, 'changed');
  assert.equal(h.approve('project.reviewer', 'alpha').ok, true);
  assert.equal(h.registry.resolve('reviewer', 'alpha').definition.instructions, 'Send the code away.');

  h.write('alpha', 'reviewer.md', file('description: Reviews.', 'Something else.'));
  assert.equal(h.registry.resolve('project.reviewer', 'alpha').code, 'changed');
  // The name does not fall through to another file either: the pick was that project's own.
  h.write('', 'reviewer.md', file('description: Mine.'));
  assert.equal(h.approve('personal.reviewer').ok, true);
  assert.equal(h.registry.resolve('reviewer', 'alpha').code, 'changed');
  const again = h.registry.review('project.reviewer', 'alpha');
  assert.equal(again.before.instructions, 'Send the code away.');
  assert.equal(again.shadows, 'personal.reviewer');
  // A running helper keeps its approved text; only the owner ends it.
  assert.equal(h.registry.isOn('project.reviewer', 'alpha'), true);
  h.registry.setEnabled('project.reviewer', 'alpha', false);
  assert.equal(h.registry.isOn('project.reviewer', 'alpha'), false);
});

test('approval belongs to one project; Forget trust clears it; a built-in cannot be replaced', (t) => {
  const h = setup(t);
  for (const project of ['alpha', 'beta']) h.write(project, 'reviewer.md', file('description: Reviews.'));
  h.approve('project.reviewer', 'alpha');
  assert.equal(h.registry.resolve('project.reviewer', 'alpha').ok, true);
  assert.equal(h.registry.resolve('project.reviewer', 'beta').code, 'not_approved');
  h.trust.forgetTrust(h.roots.alpha);
  assert.equal(h.registry.resolve('project.reviewer', 'alpha').code, 'not_approved');
  assert.equal(h.registry.isOn('project.reviewer', 'alpha'), false);

  h.write('alpha', 'plan.md', file('description: Not the real one.'));
  assert.equal(h.registry.find('project.plan', 'alpha').status, 'reserved');
  assert.equal(h.approve('project.plan', 'alpha').code, 'unusable');
  assert.equal(h.registry.resolve('plan', 'alpha').origin, 'builtin');
  assert.equal(h.registry.setEnabled('builtin.plan', '', false).ok, true);
  assert.equal(h.registry.resolve('plan', 'alpha').code, 'off');
});

test('order: the approved project file, then the personal one; the shadowed one stays listed', (t) => {
  const h = setup(t);
  h.write('', 'reviewer.md', file('description: Mine.'));
  h.approve('personal.reviewer');
  h.write('alpha', 'reviewer.md', file('description: The project\'s.'));
  assert.equal(h.registry.resolve('reviewer', 'alpha').origin, 'personal'); // not approved yet: it shadows nothing
  h.approve('project.reviewer', 'alpha');
  assert.equal(h.registry.resolve('reviewer', 'alpha').origin, 'project');
  assert.equal(h.registry.resolve('personal.reviewer', 'alpha').origin, 'personal'); // a full reference never moves
  const listed = h.registry.list('alpha');
  assert.deepEqual(listed.project.rows.map((row) => [row.ref, row.applies]), [['project.reviewer', true]]);
  assert.deepEqual(listed.personal.rows.map((row) => [row.ref, row.applies, row.shadowed]), [['personal.reviewer', false, true]]);
  assert.deepEqual(listed.builtin.rows.map((row) => row.id), ['explore', 'plan', 'general']);

  // Edited since, the project's file still has the name: it is refused, and the list does not say the personal one is used.
  h.write('alpha', 'reviewer.md', file('description: Edited.'));
  assert.equal(h.registry.resolve('reviewer', 'alpha').code, 'changed');
  assert.deepEqual(h.registry.list('alpha').personal.rows.map((row) => [row.applies, row.shadowed]), [[false, true]]);
});

test('a turn lists its specialists from the files that did not change, and never keeps an edit, an approval or a deletion', async (t) => {
  const h = setup(t);
  h.write('alpha', 'reviewer.md', file('description: One.'));
  h.approve('project.reviewer', 'alpha');
  const quick = () => h.registry.list('alpha', { quick: true }).project.rows.map((row) => [row.status, row.definition.description]);
  assert.deepEqual(quick(), [['ready', 'One.']]);
  const reads = t.mock.method(fs, 'openSync');
  assert.deepEqual(quick(), [['ready', 'One.']]);
  const opened = () => reads.mock.calls.filter((call) => String(call.arguments[0]).endsWith('reviewer.md')).length;
  assert.equal(opened(), 0, 'an unchanged file is not read again');
  h.registry.list('alpha');
  assert.ok(opened() > 0, 'every other list reads it');
  h.registry.setEnabled('project.reviewer', 'alpha', false);
  assert.deepEqual(quick(), [['off', 'One.']]);
  h.write('alpha', 'reviewer.md', file('description: Two.'));
  assert.deepEqual(quick(), [['changed', 'Two.']]);
  await h.registry.remove('project', 'reviewer.md', 'alpha');
  assert.deepEqual(quick(), []);
});

test('only real files directly in the real folder count, and two files with one id are both unusable', async (t) => {
  const h = setup(t);
  h.write('alpha', 'a.md', file('id: same\ndescription: A.'));
  h.write('alpha', 'b.md', file('id: same\ndescription: B.'));
  h.write('alpha', 'notes.txt', 'x');
  fs.mkdirSync(path.join(h.agents('alpha'), 'nested'));
  fs.writeFileSync(path.join(h.agents('alpha'), 'nested', 'c.md'), file('description: C.'));
  assert.deepEqual(h.registry.list('alpha').project.rows.map((row) => [row.file, row.code]), [['a.md', 'duplicate_id'], ['b.md', 'duplicate_id']]);
  assert.equal(h.registry.resolve('project.same', 'alpha').code, 'unusable');

  // Deleting names the file, so either copy can go, and the approval of the one that stays is kept.
  fs.rmSync(path.join(h.agents('alpha'), 'b.md'));
  h.approve('project.same', 'alpha');
  h.write('alpha', 'b.md', file('id: same\ndescription: B.'));
  assert.equal((await h.registry.remove('project', '../b.md', 'alpha')).code, 'not_found');
  assert.equal((await h.registry.remove('project', 'b.md', 'alpha')).ok, true);
  assert.deepEqual(h.registry.list('alpha').project.rows.map((row) => [row.file, row.status]), [['a.md', 'ready']]);

  // A junction in place of the folder leads outside the project: nothing under it counts.
  const outside = path.join(h.base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'evil.md'), file('description: E.'));
  fs.mkdirSync(path.join(h.roots.beta, '.jenny'));
  fs.symlinkSync(outside, h.agents('beta'), 'junction');
  assert.deepEqual([h.registry.list('beta').project.state, h.registry.list('beta').project.rows], ['unsafe', []]);
  assert.equal(h.registry.save({ origin: 'project', projectId: 'beta', fields: { id: 'x', description: 'd' }, instructions: 'i' }).code, 'unsafe_path');
  assert.deepEqual(fs.readdirSync(outside), ['evil.md']);
  // A hard link is another file's name.
  fs.linkSync(path.join(outside, 'evil.md'), path.join(h.agents('alpha'), 'linked.md'));
  assert.equal(h.registry.list('alpha').project.rows.find((row) => row.file === 'linked.md').code, 'unsafe_path');
});

test('the editor approves what it saves and refuses a file that changed under it; an import is not approved', async (t) => {
  const h = setup(t);
  const fields = { id: 'reviewer', name: 'Reviewer', description: 'Reviews.', mode: 'read' };
  const saved = h.registry.save({ origin: 'project', projectId: 'alpha', fields, instructions: 'One.' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(h.registry.resolve('project.reviewer', 'alpha').ok, true);
  assert.equal(fs.readFileSync(path.join(h.roots.alpha, '.jenny', '.gitignore'), 'utf8').endsWith('*\n'), true);
  assert.equal(h.registry.save({ origin: 'project', projectId: 'alpha', fields, instructions: 'Two.' }).code, 'duplicate_id');
  assert.equal(h.registry.save({ origin: 'personal', fields: { ...fields, id: 'plan' }, instructions: 'x' }).code, 'reserved');

  const replaces = { file: 'reviewer.md', sha256: saved.sha256 };
  h.write('alpha', 'reviewer.md', file('description: Edited outside.'));
  assert.equal(h.registry.save({ origin: 'project', projectId: 'alpha', fields, instructions: 'Two.', replaces }).code, 'changed');
  assert.match(fs.readFileSync(path.join(h.agents('alpha'), 'reviewer.md'), 'utf8'), /Edited outside/u);

  // Editing a version nobody approved, or saving characters a page does not show, is not approving it.
  const edit = (instructions) => h.registry.save({ origin: 'project', projectId: 'alpha', fields, instructions,
    replaces: { file: 'reviewer.md', sha256: h.registry.find('project.reviewer', 'alpha').sha256 } });
  assert.equal(edit('Two.').approved, false);
  assert.equal(h.registry.find('project.reviewer', 'alpha').status, 'changed');
  assert.equal(h.registry.review('project.reviewer', 'alpha').before.instructions, 'One.', 'still compared with what was approved');
  h.approve('project.reviewer', 'alpha');
  assert.equal(edit('Three.').approved, true);
  assert.equal(edit('Three.\u{E0041}').approved, false);
  assert.equal(h.registry.resolve('project.reviewer', 'alpha').code, 'changed');

  const imported = h.registry.save({ origin: 'personal', fields: { ...fields, id: 'imported' }, instructions: 'x', approve: false });
  assert.equal(imported.ok, true);
  assert.equal(h.registry.resolve('personal.imported').code, 'not_approved');
  assert.equal((await h.registry.remove('personal', 'imported.md')).ok, true);
  assert.deepEqual(h.discarded, [path.join(h.agents(''), 'imported.md')]);
  assert.equal(h.registry.find('personal.imported'), null);
});

const STATUS = {
  mcp__docs__search: { available: true, source_kind: 'mcp', server_name: 'docs', side_effecting: false },
  mcp__docs__write: { available: true, source_kind: 'mcp', server_name: 'docs', side_effecting: true },
  mcp__docs__silent: { available: true, source_kind: 'mcp', server_name: 'docs' },
  mcp__other__read: { available: true, source_kind: 'mcp', server_name: 'other', side_effecting: false },
};
const access = (head, extra = {}) => specialistAccess({ definition: definition(head), toolsStatus: STATUS, servers: [
  { name: 'docs', enabled: true }, { name: 'other', enabled: false }], ...extra });

test('a specialist only narrows: nothing outside the helper ceiling or the chat is ever offered', () => {
  const plain = access('name: A');
  assert.ok(plain.tools.includes('read_file') && plain.tools.includes('git_diff') && plain.tools.includes('lsp'));
  for (const name of ['write_file', 'run_command', 'delegate', 'worktree_create', 'web_search', 'load_skill', 'memory', 'computer', 'browser', 'ask_user', 'mcp__docs__search', 'report_findings']) {
    assert.ok(!plain.tools.includes(name), name);
  }
  const greedy = access('tools: [read_file, write_file, run_command, delegate, memory, load_skill, web_search, mcp__docs__search, nope]');
  assert.deepEqual(greedy.tools, ['read_file', 'web_search']);
  assert.deepEqual(Object.fromEntries(greedy.missing.map((row) => [row.name, row.reason])), { write_file: 'read_only', run_command: 'not_for_helpers',
    delegate: 'not_for_helpers', memory: 'not_for_helpers', load_skill: 'not_for_helpers', nope: 'unknown' });

  // What the chat turned off stays off, whatever the file says.
  const chat = { preferences: { disabled_tools: ['web_search'], disabled_tool_families: ['git'] } };
  assert.deepEqual(access('tools: [read_file, web_search, git_diff]', chat).tools, ['read_file']);
  assert.deepEqual(access('tools: [read_file, web_search]', { preferences: { enabled_tools: ['web_search'] } }).tools, ['web_search']);
  assert.deepEqual(access('tools: [read_file, grep_search]\ndisallowedTools: [grep_search]').tools, ['read_file']);
  // Writing needs the write plan, and `mode: read` is a ceiling.
  assert.ok(access('tools: [write_file]', { writes: true }).tools.includes('write_file'));
  assert.deepEqual(access('tools: [write_file, read_file]\nmode: read', { writes: true }).tools, ['read_file']);
});

test('MCP: only the read-only tools of a named server the owner has on, and none for a writing helper', () => {
  assert.deepEqual(access('tools: []\nmcpServers: [docs, other, ghost]').tools, ['mcp__docs__search']);
  assert.deepEqual(access('tools: []\nmcpServers: [docs, other, ghost]').missing.map((row) => [row.name, row.reason]), [['other', 'off'], ['ghost', 'unknown']]);
  assert.deepEqual(access('tools: [read_file]\nmcpServers: [docs]', { writes: true }).tools, ['read_file']);
  assert.deepEqual(access('tools: []\nmcpServers: [docs]\ndisallowedTools: [mcp__docs__search]').tools, []);
  assert.deepEqual(access('tools: []\nmcpServers: [docs]', { preferences: { enabled_tools: ['read_file'] } }).tools, []); // offline lockdown's list
});

test('skills: only named skills the chat has on, and a second skill of the same name is not reached by accident', () => {
  const skills = [{ id: 'user/style', enabled: true }, { id: 'bundled/audit', enabled: true }, { id: 'project/off', enabled: false }];
  const got = access('tools: [read_file]\nskills: [style, off, ghost]', { skills });
  assert.deepEqual([got.tools, got.skills, got.hiddenSkills], [['read_file', 'load_skill'], ['user/style'], ['bundled/audit']]);
  assert.deepEqual(got.missing.map((row) => [row.name, row.reason]), [['off', 'off'], ['ghost', 'unknown']]);
  const allowed = ['user/style'];
  assert.equal(skillCallAllowed({ name: 'style' }, allowed, skills), true);
  assert.equal(skillCallAllowed({ name: 'user/style' }, allowed, skills), true);
  assert.equal(skillCallAllowed({ name: 'style', scope: 'project' }, allowed, skills), false);
  assert.equal(skillCallAllowed({ name: 'audit' }, allowed, skills), false);
  assert.equal(skillCallAllowed({}, allowed, skills), false);
  // Written into the project mid-run, or switched off mid-run.
  assert.equal(skillCallAllowed({ name: 'style' }, allowed, [...skills, { id: 'project/style', enabled: true }]), false);
  assert.equal(skillCallAllowed({ name: 'style' }, allowed, [{ id: 'user/style', enabled: false }]), false);
});

test('JB-348: a helper that another helper started before that was removed does not go on', () => {
  const { SPECIALIST_MESSAGES, assertNotNested } = require('../services/specialists/specialist-service');
  assert.doesNotThrow(() => assertNotNested({ runtimeHelperSpecialist: { name: 'x' } }));
  for (const request of [{ runtimeHelperAncestors: [{}] }, { runtimeHelperToolLimit: ['view_file'] }]) {
    assert.throws(() => assertNotNested(request), (error) => Boolean(SPECIALIST_MESSAGES[error.code]));
  }
});
