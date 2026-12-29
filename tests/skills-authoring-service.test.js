'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { SkillsService } = require('../services/skills-service');
const { removeTreeSync } = require('../services/fs-remove-no-follow');

function makeConfigService(initial = {}) {
  const emitter = new EventEmitter();
  let state = {
    toolsWorkspaceRoot: initial.toolsWorkspaceRoot || '',
    skills: {
      bundledEnabled: true,
      userEnabled: false,
      projectEnabled: false,
      disabledSkillIds: [],
      autoIndex: 'auto',
      ...(initial.skills || {}),
    },
  };
  emitter.getState = () => state;
  emitter.updateSkillsSettings = (patch) => {
    state = { ...state, skills: { ...state.skills, ...patch } };
    emitter.emit('changed', state, { reason: 'skills_settings_updated' });
    return state;
  };
  return emitter;
}

function makeFixture(t, opts = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-skills-author-'));
  const homeDir = path.join(tmpRoot, 'home');
  const bundledDir = path.join(tmpRoot, 'bundled');
  const projectDir = path.join(tmpRoot, 'project');
  const userDataDir = path.join(tmpRoot, 'userdata');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(bundledDir, 'review'), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(bundledDir, 'review', 'SKILL.md'),
    '---\nname: Review\ncommand: review\ndescription: Review code\n---\nReview steps.\n',
    'utf8',
  );
  const configService = makeConfigService({
    toolsWorkspaceRoot: projectDir,
    skills: opts.skills,
  });
  const service = new SkillsService({
    configService,
    bundledRoot: bundledDir,
    homedir: () => homeDir,
    featureEnabled: opts.featureEnabled !== false,
    userDataPath: userDataDir,
    isSaveSkillEnabled: opts.isSaveSkillEnabled ?? (() => true),
    watchIntervalMs: 0,
  });
  t.after(() => {
    service.dispose();
    removeTreeSync(tmpRoot);
  });
  return { tmpRoot, homeDir, bundledDir, projectDir, userDataDir, configService, service };
}

test('saveSkill writes SKILL.md with autoIndex: false, enables off Personal scope, and supports edit + digest check', (t) => {
  const { homeDir, service } = makeFixture(t);

  const saved = service.saveSkill({
    scope: 'user',
    draft: {
      name: 'Narrow Layout Gate',
      command: 'narrow-gate',
      description: 'Check 240px wrap and re-verify',
      instructions: '## Steps\n1. Open at 240px.\n2. Run tests.',
      autoIndex: false,
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.scopeActivated, true);
  assert.equal(saved.skill.id, 'user/narrow-gate');
  assert.equal(saved.skill.autoIndex, false);

  const onDisk = path.join(homeDir, '.companion', 'skills', 'narrow-gate', 'SKILL.md');
  assert.equal(fs.existsSync(onDisk), true);
  assert.match(fs.readFileSync(onDisk, 'utf8'), /autoIndex: false/);

  // Read back for edit
  const loaded = service.readForEdit({ id: 'user/narrow-gate' });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.skill.draft.name, 'Narrow Layout Gate');
  assert.equal(loaded.skill.draft.autoIndex, false);
  assert.equal(loaded.skill.extraFileCount, 0);

  // External edit triggers digest mismatch refusal
  fs.writeFileSync(onDisk, fs.readFileSync(onDisk, 'utf8') + '\n3. Extra step.\n', 'utf8');
  const stale = service.saveSkill({
    scope: 'user',
    editingId: 'user/narrow-gate',
    expectedDigest: loaded.skill.digest,
    draft: { ...loaded.skill.draft, instructions: 'Updated body' },
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'changed');

  // Fresh read allows edit save
  const fresh = service.readForEdit({ id: 'user/narrow-gate' });
  const updated = service.saveSkill({
    scope: 'user',
    editingId: 'user/narrow-gate',
    expectedDigest: fresh.skill.digest,
    draft: { ...fresh.skill.draft, description: 'Updated desc' },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.skill.description, 'Updated desc');
});

test('deleteSkill moves folder to undo staging and undoDeleteSkill restores it; bundled skills stay read-only', (t) => {
  const { homeDir, service } = makeFixture(t);
  const bundledEdit = service.readForEdit({ id: 'bundled/review' });
  assert.equal(bundledEdit.ok, false);
  assert.equal(bundledEdit.code, 'read_only');
  const bundledDel = service.deleteSkill({ id: 'bundled/review' });
  assert.equal(bundledDel.ok, false);
  assert.equal(bundledDel.code, 'read_only');

  // Dot/traversal/colon skill IDs must never target the scope root.
  for (const badId of ['user/.', 'user/./', 'user/..', 'user/a:b', 'user/']) {
    assert.equal(service.deleteSkill({ id: badId }).ok, false, `delete rejects ${badId}`);
    assert.equal(service.readForEdit({ id: badId }).ok, false, `readForEdit rejects ${badId}`);
  }

  service.saveSkill({
    scope: 'user',
    draft: { name: 'Temp Skill', command: 'temp-skill', instructions: 'Do thing.' },
  });
  const skillFile = path.join(homeDir, '.companion', 'skills', 'temp-skill', 'SKILL.md');
  assert.equal(fs.existsSync(skillFile), true);

  const removed = service.deleteSkill({ id: 'user/temp-skill' });
  assert.equal(removed.ok, true);
  assert.ok(removed.undoToken);
  assert.equal(fs.existsSync(skillFile), false);
  assert.equal(service.getState().entries.some((e) => e.id === 'user/temp-skill'), false);

  const restored = service.undoDeleteSkill({ undoToken: removed.undoToken });
  assert.equal(restored.ok, true);
  assert.equal(fs.existsSync(skillFile), true);
  assert.equal(service.getState().entries.some((e) => e.id === 'user/temp-skill'), true);
});

test('project scope save enforces authority and refuses General null root or disabled save_skill flag', (t) => {
  const { projectDir, service } = makeFixture(t);
  const generalDenied = service.saveSkill({
    scope: 'project',
    authority: { project_id: 'project_general', root_path: null },
    draft: { name: 'No Project', command: 'no-proj', instructions: 'Steps' },
  });
  assert.equal(generalDenied.ok, false);
  assert.equal(generalDenied.code, 'scope_unavailable');

  const projOk = service.saveSkill({
    scope: 'project',
    authority: { project_id: 'project_abc', root_path: projectDir },
    draft: { name: 'Proj Skill', command: 'proj-skill', instructions: 'Run project check.' },
  });
  assert.equal(projOk.ok, true);
  assert.equal(fs.existsSync(path.join(projectDir, '.jenny', 'skills', 'proj-skill', 'SKILL.md')), true);

  const { service: offService } = makeFixture(t, { isSaveSkillEnabled: () => false });
  assert.throws(() => offService.saveSkill({
    scope: 'user',
    draft: { name: 'Blocked', command: 'blocked-cmd', instructions: 'Steps' },
  }), /turned off/i);
});

test('JB-697: an edit keeps the header lines it did not change, and the tools with a pattern', (t) => {
  const { homeDir, service } = makeFixture(t, { skills: { userEnabled: true } });
  const dir = path.join(homeDir, '.companion', 'skills', 'release');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  const header = ['---', 'name: Release', 'description: Cut a release', '# kept: my own note', 'license: MIT', 'metadata:', '  jenny:', '    always: true',
    'allowed-tools: Bash(git add:*, git commit:*), Read', 'when_to_use: "On release day"', '---', ''];
  fs.writeFileSync(file, `${header.join('\n')}\n\nOld steps.\n\n`, 'utf8');
  const edit = (change) => {
    const { skill } = service.readForEdit({ id: 'user/release' });
    return service.saveSkill({ scope: 'user', editingId: skill.id, expectedDigest: skill.digest, draft: { ...skill.draft, ...change } });
  };
  assert.equal(edit({ instructions: 'New steps.' }).ok, true);
  const kept = fs.readFileSync(file, 'utf8');
  assert.equal(kept, `${header.slice(0, -2).join('\n')}\ncommand: release\n---\n\n\nNew steps.\n\n`);

  assert.equal(edit({ description: 'Ship it', allowedTools: ['Bash(git:*)', 'read_file'], autoIndex: false }).ok, true);
  const changed = fs.readFileSync(file, 'utf8');
  assert.match(changed, /\ndescription: Ship it\nlicense: MIT\nmetadata:\n {2}jenny:\n {4}always: true\nallowedTools:\n {2}- "Bash\(git:\*\)"\n {2}- read_file\nwhen_to_use: "On release day"\ncommand: release\nautoIndex: false\n---\n/);
  assert.deepEqual(service.readForEdit({ id: 'user/release' }).skill.draft.allowedTools, ['Bash(git:*)', 'read_file']);

  // A file with Windows line endings keeps them, and its steps stay byte for byte when only the header changes.
  fs.writeFileSync(file, changed.replace(/\n/g, '\r\n'), 'utf8');
  assert.equal(edit({ description: 'Ship it now' }).ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), changed.replace('Ship it', 'Ship it now').replace(/\n/g, '\r\n'));
  fs.writeFileSync(file, changed, 'utf8');

  const refused = edit({ allowedTools: ['read_file', 'not a tool!'] });
  assert.equal(refused.ok, false);
  assert.match(refused.errors.allowedTools, /not a tool!/);
  assert.equal(fs.readFileSync(file, 'utf8'), changed);
});

test('JB-698: a new skill does not take over a folder that holds other files', (t) => {
  const { homeDir, service } = makeFixture(t);
  const root = path.join(homeDir, '.companion', 'skills');
  fs.mkdirSync(path.join(root, 'deploy'), { recursive: true });
  fs.mkdirSync(path.join(root, 'empty'), { recursive: true });
  fs.writeFileSync(path.join(root, 'deploy', 'run.sh'), 'echo hi\n', 'utf8');
  const save = (command) => service.saveSkill({ scope: 'user', draft: { name: 'New', command, instructions: 'Steps.' } });
  const refused = save('deploy');
  assert.equal(refused.code, 'exists');
  assert.match(refused.errors.command, /holds other files/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'deploy')), ['run.sh']);
  assert.equal(save('empty').ok, true);
});
