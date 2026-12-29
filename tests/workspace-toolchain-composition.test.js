'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { TRUST_FILE, createWorkspaceToolchain } = require('../services/main/workspace-toolchain-composition');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A helper stand-in: counts how often it is built and answers env.capture.
function fakeClientFactory(vars = { PROJECT_FLAG: 'on', API_TOKEN: 'secret' }) {
  const state = { built: 0, requests: [], stopped: 0, fail: null };
  const createClient = () => {
    state.built += 1;
    return {
      request: async (method, params) => {
        state.requests.push({ method, params });
        if (state.fail) throw Object.assign(new Error(state.fail), { code: state.fail });
        return { kind: params.kind, vars, names: Object.keys(vars), warnings: [] };
      },
      stop: async () => { state.stopped += 1; },
    };
  };
  return { state, createClient };
}

function build(t, overrides = {}) {
  const userData = tempDir(t, 'jenny-toolchain-profile-');
  const root = tempDir(t, 'jenny-toolchain-root-');
  const fake = fakeClientFactory();
  const toolchain = createWorkspaceToolchain({
    userDataDir: () => userData,
    baseEnv: { PATH: '/bin', OPENAI_API_KEY: 'sk-x' },
    createClient: fake.createClient,
    resolveBinary: () => '/fake/jenny-toolchain',
    ...overrides,
  });
  return { toolchain, userData, root, fake };
}

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const flagOf = (toolchain, root, purpose = 'terminal') => toolchain.execContext.resolve({ root, purpose }).env.PROJECT_FLAG;

test('with no setting nothing is started or written, and spawns get the scrubbed base', async (t) => {
  const { toolchain, userData, root, fake } = build(t);
  assert.deepEqual(await toolchain.refresh(root), { ok: true, kind: 'none', names: [], warnings: [] });
  assert.equal(fake.state.built, 0);
  assert.deepEqual(fs.readdirSync(userData), []);
  assert.deepEqual({ ...toolchain.execContext.resolve({ root, purpose: 'terminal' }).env }, { PATH: '/bin' });
  assert.equal((await toolchain.refresh('')).code, 'no_root');
  assert.deepEqual(toolchain.describe(root), {
    environment: { kind: 'none' }, trust: {}, enabled: true, captured: { kind: 'none', names: [], warnings: [] },
  });
});

test('setting a .env file captures it at once: owner spawns get it, agent commands a filtered part', async (t) => {
  const { toolchain, userData, root, fake } = build(t);
  assert.deepEqual(await toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' }),
    { ok: true, environment: { kind: 'dotenv', path: '.env' } });
  assert.deepEqual(fs.readdirSync(userData), [TRUST_FILE]);
  assert.equal(fake.state.built, 1);
  assert.equal(fake.state.requests[0].params.base.OPENAI_API_KEY, undefined);

  const owner = toolchain.execContext.resolve({ root, purpose: 'run-task' });
  assert.deepEqual([owner.env.PROJECT_FLAG, owner.env.API_TOKEN], ['on', 'secret']);
  const agent = toolchain.execContext.resolve({ root, purpose: 'agent-command' });
  assert.deepEqual([agent.env.PROJECT_FLAG, agent.env.API_TOKEN], ['on', undefined]);
  // An agent command is handed only the filtered variables, never the whole environment.
  assert.deepEqual(toolchain.commandOverlay(root), { env: { PROJECT_FLAG: 'on' }, unset: [] });
  // The Docker sandbox gets the same filtered .env variables, and nothing for another folder.
  assert.deepEqual({ ...toolchain.sandboxEnv(root) }, { PROJECT_FLAG: 'on' });
  assert.equal(toolchain.sandboxEnv(os.tmpdir()), null);
  assert.deepEqual({ ...toolchain.commandOverlay(os.tmpdir()) }, {});
  // A rootless spawn and another folder get no overlay.
  assert.equal(flagOf(toolchain, null), undefined);
  assert.equal(flagOf(toolchain, os.tmpdir()), undefined);
  assert.deepEqual(toolchain.describe(root).captured.names, ['PROJECT_FLAG', 'API_TOKEN']);
  // A refused setting changes nothing and captures nothing.
  assert.equal((await toolchain.setEnvironment(root, { kind: 'dotenv', path: '../.env' })).code, 'bad_path');
  assert.equal(fake.state.requests.length, 1);
  assert.equal(flagOf(toolchain, root), 'on');
});

test('a setup script runs only after the owner confirms it, and stops being served when it changes', async (t) => {
  const { toolchain, root, fake } = build(t);
  fs.writeFileSync(path.join(root, 'env.ps1'), '$env:A = 1');
  await toolchain.setEnvironment(root, { kind: 'script', path: 'env.ps1', shell: 'powershell' });
  assert.equal(fake.state.built, 0, 'choosing a script runs nothing');
  assert.deepEqual(await toolchain.refresh(root), { ok: false, code: 'untrusted', reason: 'never_confirmed' });

  const shown = await toolchain.checkSetupScript(root);
  assert.deepEqual([shown.trusted, shown.sha256], [false, sha('$env:A = 1')]);
  assert.equal((await toolchain.confirmSetupScript(root, sha('other bytes'))).code, 'hash_mismatch');
  assert.equal(fake.state.built, 0);
  assert.deepEqual(await toolchain.confirmSetupScript(root, shown.sha256), { ok: true });
  assert.equal(fake.state.requests[0].params.sha256, shown.sha256);
  assert.equal(flagOf(toolchain, root), 'on');

  fs.writeFileSync(path.join(root, 'env.ps1'), '$env:A = 2; calc.exe');
  assert.deepEqual(await toolchain.refresh(root), { ok: false, code: 'untrusted', reason: 'hash_changed' });
  assert.equal(fake.state.requests.length, 1);
  assert.equal(flagOf(toolchain, root), undefined);
});

test('forgetting trust or changing the setting stops serving what the old script set, without a restart', async (t) => {
  const { toolchain, root, fake } = build(t);
  fs.writeFileSync(path.join(root, 'env.ps1'), 'one');
  await toolchain.setEnvironment(root, { kind: 'script', path: 'env.ps1' });
  await toolchain.confirmSetupScript(root, sha('one'));
  assert.equal(flagOf(toolchain, root), 'on');

  assert.deepEqual(await toolchain.forgetTrust(root), { ok: true });
  assert.equal(flagOf(toolchain, root), undefined);
  assert.equal(fake.state.requests.length, 1, 'nothing ran again');

  await toolchain.confirmSetupScript(root, sha('one'));
  assert.equal(flagOf(toolchain, root), 'on');
  await toolchain.setEnvironment(root, { kind: 'none' });
  assert.equal(flagOf(toolchain, root), undefined);
});

test('a busy helper keeps the last capture; the kill switch drops it and starts nothing', async (t) => {
  const flags = { project_env: true };
  const { toolchain, root, fake } = build(t, { featureFlags: () => flags });
  await toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' });
  fake.state.fail = 'timeout';
  assert.deepEqual(await toolchain.refresh(root), { ok: false, code: 'timeout' });
  assert.equal(flagOf(toolchain, root), 'on');
  fake.state.fail = null;

  flags.project_env = false;
  assert.equal(toolchain.isEnabled(), false);
  assert.equal(toolchain.commandOverlay(root), null);
  assert.equal(flagOf(toolchain, root), undefined);
  const before = fake.state.requests.length;
  assert.deepEqual(await toolchain.refresh(root), { ok: false, code: 'disabled' });
  assert.equal(fake.state.requests.length, before);
  // Back on: nothing stale is served until the next capture.
  flags.project_env = true;
  assert.equal(flagOf(toolchain, root), undefined);
});

test('a missing helper or a missing profile folder degrades to the base environment', async (t) => {
  const missing = build(t, { resolveBinary: () => null, createClient: undefined });
  assert.equal((await missing.toolchain.setEnvironment(missing.root, { kind: 'dotenv', path: '.env' })).ok, true);
  assert.deepEqual(await missing.toolchain.refresh(missing.root), { ok: false, code: 'helper_unavailable' });
  assert.deepEqual({ ...missing.toolchain.execContext.resolve({ root: missing.root, purpose: 'terminal' }).env }, { PATH: '/bin' });
  await missing.toolchain.dispose();

  const noProfile = build(t, { userDataDir: () => '' });
  assert.deepEqual(await noProfile.toolchain.setEnvironment(noProfile.root, { kind: 'dotenv', path: '.env' }), { ok: false, code: 'no_store' });
  assert.equal((await noProfile.toolchain.checkSetupScript(noProfile.root)).reason, 'no_store');
  assert.deepEqual(await noProfile.toolchain.refresh(noProfile.root), { ok: true, kind: 'none', names: [], warnings: [] });
});

test('dispose stops the helper it started and refuses later refreshes', async (t) => {
  const { toolchain, root, fake } = build(t);
  await toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' });
  await toolchain.dispose();
  assert.equal(fake.state.stopped, 1);
  assert.deepEqual(await toolchain.refresh(root), { ok: false, code: 'disposed' });
  assert.equal(flagOf(toolchain, root), undefined);
  assert.equal(fake.state.built, 1);
});

// Row 224 B6: target discovery goes through the same lazy client and flag as the environment.
function targetsClient() {
  const state = { built: 0, requests: [] };
  const createClient = () => {
    state.built += 1;
    return {
      request: async (method, params) => {
        state.requests.push({ method, params });
        return {
          targets: [{
            id: 'npm:build', label: 'build', kind: 'build', cwd: '.', source: 'npm', file: 'package.json', command: 'npm run build',
          }],
          sources: [{ source: 'npm', file: 'package.json', status: 'ok' }],
          truncated: false,
        };
      },
      stop: async () => {},
    };
  };
  return { state, createClient };
}

test('discoverTargets asks the helper for the root and answers nothing while the flag is off', async (t) => {
  const flags = { project_env: true };
  const fake = targetsClient();
  const { toolchain, root } = build(t, { featureFlags: () => flags, createClient: fake.createClient });
  assert.equal(fake.state.built, 0, 'the helper starts on the first request');

  const found = await toolchain.discoverTargets(root);
  assert.equal(found.ok, true);
  assert.deepEqual(found.targets.map((item) => item.id), ['npm:build']);
  assert.deepEqual(fake.state.requests, [{ method: 'targets.discover', params: { root } }]);

  flags.project_env = false;
  assert.deepEqual(await toolchain.discoverTargets(root), { ok: false, code: 'disabled' });
  assert.equal(fake.state.requests.length, 1, 'a switched-off flag asks the helper nothing');
});

test('discoverTargets reports a missing helper and refuses after dispose', async (t) => {
  const missing = build(t, { resolveBinary: () => null, createClient: undefined });
  assert.deepEqual(await missing.toolchain.discoverTargets(missing.root), { ok: false, code: 'helper_unavailable' });
  assert.equal((await missing.toolchain.discoverTargets('relative/path')).code, 'bad_params');

  const fake = targetsClient();
  const live = build(t, { createClient: fake.createClient });
  await live.toolchain.dispose();
  assert.deepEqual(await live.toolchain.discoverTargets(live.root), { ok: false, code: 'disabled' });
  assert.equal(fake.state.built, 0);
});

// ---- row 224 A4: what the status item and its card are told ----

const SENTINEL = 'S3CRET-VALUE';
const CAPTURED = {
  DATABASE_URL: SENTINEL, APP_ENV: 'dev', OPENAI_API_KEY: SENTINEL, NODE_OPTIONS: SENTINEL, PATH: SENTINEL,
};
const hiddenOf = (view) => Object.fromEntries(view.names.map((entry) => [entry.name, entry.agentHidden]));

test('ownerView says "off" without reading the helper, and carries names only once captured', async (t) => {
  const { toolchain, root, fake } = build(t);
  const off = await toolchain.ownerView(root);
  assert.deepEqual([off.ok, off.state, off.setting.kind, off.names, off.script, off.enabled], [true, 'off', 'none', [], null, true]);
  assert.equal(fake.state.built, 0);
});

test('ownerView marks the names an agent command would not get, and never carries a value', async (t) => {
  const captured = fakeClientFactory(CAPTURED);
  const { toolchain, root } = build(t, { createClient: captured.createClient });
  await toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' });
  const view = await toolchain.ownerView(root);
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.setting, { kind: 'dotenv', path: '.env', shell: '', args: [] });
  assert.ok(view.capturedAt > 0);
  assert.deepEqual(hiddenOf(view), {
    DATABASE_URL: false, APP_ENV: false, OPENAI_API_KEY: true, NODE_OPTIONS: true, PATH: true,
  });
  assert.equal(JSON.stringify(view).includes(SENTINEL), false, 'no value in the description');
  assert.equal(view.script, null);
});

test('ownerView walks a setup script through waiting, ready and "confirm again"', async (t) => {
  const { toolchain, root } = build(t);
  fs.writeFileSync(path.join(root, 'env.ps1'), 'line one\nline two\n');
  await toolchain.setEnvironment(root, { kind: 'script', path: 'env.ps1', shell: 'powershell', args: ['-Arch', 'x64'] });
  const waiting = await toolchain.ownerView(root);
  assert.equal(waiting.state, 'needs_confirm');
  assert.deepEqual(waiting.script, {
    trusted: false, reason: 'never_confirmed', fingerprint: sha('line one\nline two\n').slice(0, 12), sha256: sha('line one\nline two\n'), lines: 2,
  });
  assert.deepEqual(waiting.setting.args, ['-Arch', 'x64']);
  assert.deepEqual(waiting.names, []);

  await toolchain.confirmSetupScript(root, sha('line one\nline two\n'));
  const ready = await toolchain.ownerView(root);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.script.trusted, true);

  fs.writeFileSync(path.join(root, 'env.ps1'), 'line one\nline two\ncalc.exe');
  assert.equal((await toolchain.ownerView(root)).state, 'changed');
  // The trust store forgot the old confirmation when it saw the new bytes; the wording stays.
  assert.equal((await toolchain.ownerView(root)).state, 'changed');
  await toolchain.refresh(root);
  assert.equal((await toolchain.ownerView(root)).state, 'changed');
  // Confirming the new bytes clears it.
  await toolchain.confirmSetupScript(root, sha('line one\nline two\ncalc.exe'));
  assert.equal((await toolchain.ownerView(root)).state, 'ready');
});

test('ownerView reports a missing script as a failure, a failing helper as a failure, and the kill switch as disabled', async (t) => {
  const flags = { project_env: true };
  const { toolchain, root, fake } = build(t, { featureFlags: () => flags });
  await toolchain.setEnvironment(root, { kind: 'script', path: 'gone.ps1' });
  assert.deepEqual([(await toolchain.ownerView(root)).state, (await toolchain.ownerView(root)).code], ['failed', 'not_found']);

  await toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' });
  assert.equal((await toolchain.ownerView(root)).state, 'ready');
  fake.state.fail = 'capture_failed';
  await toolchain.refresh(root);
  const failed = await toolchain.ownerView(root);
  assert.deepEqual([failed.state, failed.code], ['failed', 'capture_failed']);

  flags.project_env = false;
  const disabled = await toolchain.ownerView(root);
  assert.deepEqual([disabled.state, disabled.enabled, disabled.names], ['disabled', false, []]);
});

test('ownerView says "loading" while a capture is in flight', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const createClient = () => ({
    request: async () => { await gate; return { kind: 'dotenv', vars: { A: '1' }, names: ['A'], warnings: [] }; },
    stop: async () => {},
  });
  const { toolchain, root } = build(t, { createClient });
  const pending = toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await toolchain.ownerView(root)).state, 'loading');
  release();
  await pending;
  assert.equal((await toolchain.ownerView(root)).state, 'ready');
});

test('onChange fires when a capture starts, when it settles and when the setting changes', async (t) => {
  const { toolchain, root } = build(t);
  const seen = [];
  const stop = toolchain.onChange((changed) => seen.push(changed));
  toolchain.onChange(() => { throw new Error('a broken listener'); });
  await toolchain.setEnvironment(root, { kind: 'dotenv', path: '.env' });
  assert.ok(seen.length >= 3, `expected the setting change, the start and the settle, got ${seen.length}`);
  assert.ok(seen.every((changed) => changed === root));
  stop();
  const before = seen.length;
  await toolchain.refresh(root);
  assert.equal(seen.length, before, 'a stopped listener hears nothing');
});

// Row 224 slice B5: the two pass-throughs the target IPC uses.
test('expandTarget passes to the targets client: an absolute contained cwd, or null', async (t) => {
  const { toolchain, root } = build(t);
  const item = { id: 'a', label: 'a', kind: 'build', cwd: 'crates/demo', source: 'cargo', file: 'Cargo.toml', argv: ['cargo', 'build'] };
  const expanded = toolchain.expandTarget(root, item);
  assert.equal(expanded.cwd, path.resolve(root, 'crates', 'demo'));
  assert.deepEqual(expanded.envRefs, []);
  assert.equal(toolchain.expandTarget(root, { ...item, cwd: '../out' }), null);
});

test('prepareConfigure passes through to the targets client, answers disabled when off or disposed, and never throws', async (t) => {
  const flags = {};
  const { toolchain, root } = build(t, { featureFlags: () => flags });
  const item = { id: 'c', label: 'c', kind: 'configure', cwd: '.', source: 'cmake-presets', file: 'CMakePresets.json', argv: ['cmake', '--preset', 'dev'] };
  // A preset with no build folder inside the project has nothing to prepare.
  assert.deepEqual(await toolchain.prepareConfigure(root, item), { ok: false, code: 'not_cmake' });
  flags.project_env = false;
  assert.deepEqual(await toolchain.prepareConfigure(root, item), { ok: false, code: 'disabled' });
  flags.project_env = true;
  await toolchain.dispose();
  assert.deepEqual(await toolchain.prepareConfigure(root, item), { ok: false, code: 'disabled' });
});

test('a language server needs the owner to agree, the flag and a desktop host; its environment is the scrubbed one', async (t) => {
  const seen = [];
  const resolveServer = (query) => { seen.push(query); return { ok: false, code: 'not_found' }; };
  const { toolchain, root, fake } = build(t, { resolveServer });
  const ask = (holder) => holder.lsp.request(root, 'cpp', 'textDocument/hover', {});
  assert.deepEqual(await ask(toolchain), { ok: false, code: 'needs_trust' });
  assert.equal(seen.length, 0, 'nothing is looked for before the project is trusted');
  assert.equal(toolchain.lspToolOffered(root), false, 'the agent is not offered lsp before the grant');
  assert.deepEqual(await toolchain.confirmProjectTooling(root), { ok: true });
  assert.equal(toolchain.lspToolOffered(root), true);
  assert.equal(toolchain.lspToolOffered(path.join(root, 'no-such-folder')), false);
  assert.deepEqual(await ask(toolchain), { ok: false, code: 'not_found' });
  assert.equal(seen[0].root, root);
  assert.equal(seen[0].language, 'cpp');
  assert.deepEqual({ ...seen[0].env }, { PATH: '/bin' });
  assert.equal((await toolchain.forgetTrust(root)).ok, true);
  assert.deepEqual(await ask(toolchain), { ok: false, code: 'needs_trust' });
  assert.equal(toolchain.lspToolOffered(root), false);
  assert.equal(fake.state.built, 0, 'the helper was never needed');

  const off = build(t, { resolveServer, featureFlags: () => ({ ide_lsp: false }) });
  assert.deepEqual(await off.toolchain.lsp.request(off.root, 'cpp', 'x', {}), { ok: false, code: 'disabled' });
  await off.toolchain.confirmProjectTooling(off.root);
  assert.equal(off.toolchain.lspToolOffered(off.root), false, 'granted, but language servers are switched off');
  const hosted = build(t, { resolveServer, lspAllowed: () => false });
  assert.deepEqual(await hosted.toolchain.lsp.request(hosted.root, 'cpp', 'x', {}), { ok: false, code: 'disabled' });
  const noProfile = build(t, { resolveServer, userDataDir: () => '' });
  assert.deepEqual(await noProfile.toolchain.confirmProjectTooling(noProfile.root), { ok: false, code: 'no_store' });
  await toolchain.dispose();
  assert.deepEqual(await ask(toolchain), { ok: false, code: 'disposed' });
});

test('C4: the owner programs reach the resolver; describeServers finds without starting and shows labels, never paths', async (t) => {
  const seen = [];
  const resolveServer = (query) => {
    seen.push(query);
    if (query.language === 'python') {
      return { ok: true, server: { id: 'pyright', program: '/secret/place/node', args: ['/secret/place/pyright.js'], label: 'pyright', version: '1.1.414', source: 'project' } };
    }
    return { ok: false, code: query.language === 'typescript' ? 'node_not_found' : 'not_found' };
  };
  const owner = { cpp: { program: '/tools/clangd' } };
  const { toolchain, root, fake } = build(t, { resolveServer, languageServerOverrides: () => owner });
  const before = await toolchain.describeServers(root);
  assert.equal(before.trusted, false);
  assert.equal(before.enabled, true);
  assert.deepEqual(before.languages.map((entry) => [entry.language, entry.found, entry.code, entry.label]), [
    ['cpp', false, 'not_found', ''], ['python', true, '', 'pyright'], ['typescript', false, 'node_not_found', ''], ['rust', false, 'not_found', ''],
  ]);
  assert.deepEqual(before.languages[1], {
    language: 'python', state: 'stopped', reason: '', found: true, code: '', label: 'pyright', version: '1.1.414', source: 'project', pullsDiagnostics: false,
  });
  assert.equal(JSON.stringify(before).includes('/secret/'), false, 'no program path is described');
  assert.deepEqual(seen[0].overrides, owner);
  assert.equal(fake.state.built, 0, 'describing starts nothing');

  await toolchain.confirmProjectTooling(root);
  assert.equal((await toolchain.describeServers(root)).trusted, true);
  assert.equal((await toolchain.forgetProjectTooling(root)).ok, true);
  assert.equal((await toolchain.describeServers(root)).trusted, false);

  const off = build(t, { resolveServer, featureFlags: () => ({ ide_lsp: false }) });
  const disabled = await off.toolchain.describeServers(off.root);
  assert.deepEqual([disabled.enabled, disabled.trusted, disabled.languages[0].code], [false, false, 'disabled']);
});

test('C4: forgetting the tooling agreement keeps the setup-script grant; allowing starts servers for open files', async (t) => {
  const userData = tempDir(t, 'jenny-toolchain-profile-');
  const root = tempDir(t, 'jenny-toolchain-root-');
  fs.writeFileSync(path.join(root, 'env.ps1'), '$env:A = "1"');
  const opened = [];
  const toolchain = createWorkspaceToolchain({
    userDataDir: () => userData,
    baseEnv: { PATH: '/bin' },
    createClient: fakeClientFactory().createClient,
    resolveBinary: () => '/fake/jenny-toolchain',
    resolveServer: (query) => { opened.push(query.language); return { ok: false, code: 'not_found' }; },
  });
  t.after(() => toolchain.dispose());
  await toolchain.setEnvironment(root, { kind: 'script', path: 'env.ps1', shell: 'powershell' });
  await toolchain.confirmSetupScript(root, sha('$env:A = "1"'));
  assert.equal((await toolchain.checkSetupScript(root)).trusted, true);
  // A document offered before the agreement waits; allowing looks for its server at once.
  assert.equal((await toolchain.lsp.updateDocument(root, 'cpp', { path: path.join(root, 'a.c'), text: 'int a;', languageId: 'c' })).code, 'needs_trust');
  assert.deepEqual(opened, []);
  await toolchain.confirmProjectTooling(root);
  assert.deepEqual(opened, ['cpp']);
  await toolchain.forgetProjectTooling(root);
  assert.equal((await toolchain.checkSetupScript(root)).trusted, true, 'only project_tooling is forgotten');
});

test('C3/C4: the edit handler can be set and cleared; a program change ends that language in every project', async (t) => {
  const { toolchain } = build(t);
  toolchain.setApplyEditHandler(async () => ({ applied: true }));
  toolchain.setApplyEditHandler('not a function');
  assert.deepEqual(await toolchain.serverProgramChanged('cpp'), { ok: true });
  assert.deepEqual(await toolchain.restartServer(os.tmpdir(), 'cpp'), { ok: false, code: 'needs_trust' });
});

test('C5: the debugger waits for the tooling grant, gets the filtered environment and the owner adapters, and has its own switch', async (t) => {
  const seen = [];
  const resolveAdapter = (query) => { seen.push(query); return { ok: false, code: 'not_found', hint: 'install_debugpy' }; };
  const owner = { python: { program: '/tools/python' } };
  const { toolchain, root, fake } = build(t, { resolveAdapter, debugAdapterOverrides: () => owner });
  fs.writeFileSync(path.join(root, 'app.py'), 'print(1)\n');
  const start = (holder, folder) => holder.dap.start({ root: folder, languageId: 'python', program: 'app.py' });
  assert.equal(toolchain.debugEnabled(), true);
  assert.deepEqual(await start(toolchain, root), { ok: false, code: 'needs_trust', hint: null });
  assert.equal(seen.length, 0, 'nothing is looked for before the project is trusted');
  await toolchain.confirmProjectTooling(root);
  assert.deepEqual(await start(toolchain, root), { ok: false, code: 'not_found', hint: 'install_debugpy' });
  assert.equal(seen[0].languageId, 'python');
  assert.deepEqual(seen[0].overrides, owner);
  assert.deepEqual({ ...seen[0].env }, { PATH: '/bin' }, 'credential-shaped names never reach the debugger');
  assert.equal(fake.state.built, 0, 'the helper was never needed');

  const off = build(t, { resolveAdapter, featureFlags: () => ({ ide_debug: false }) });
  assert.equal(off.toolchain.debugEnabled(), false);
  assert.equal((await start(off.toolchain, off.root)).code, 'disabled');
  const hosted = build(t, { resolveAdapter, lspAllowed: () => false });
  assert.equal((await start(hosted.toolchain, hosted.root)).code, 'disabled');
  await toolchain.dispose();
  assert.equal((await start(toolchain, root)).code, 'disabled');
});

test('row 282: the agent reads the debugger only with both flags on; reading builds no helper', async (t) => {
  const on = build(t);
  assert.deepEqual(on.toolchain.debugReader.read(on.root, { action: 'status' }), { status: 'no_session' });
  assert.equal(on.toolchain.debugReader.offered(on.root), false);
  assert.equal(on.fake.state.built, 0);
  for (const flags of [{ ide_debug: false }, { ide_debug_read: false }]) {
    const off = build(t, { featureFlags: () => flags });
    assert.equal(off.toolchain.debugReader.read(off.root, { action: 'status' }).status, 'unavailable');
  }
});

test('C6: describeDebugger names the adapter by label and code only, and breakpoints are kept in the profile', async (t) => {
  const resolveAdapter = ({ languageId }) => (languageId === 'python'
    ? { ok: true, adapter: { kind: 'python', mode: 'adapter', program: '/secret/place/python', args: ['-m', 'debugpy.adapter'], label: 'debugpy', source: 'path' } }
    : { ok: false, code: 'not_found', hint: 'install_lldb_dap' });
  const { toolchain, root, userData } = build(t, { resolveAdapter });
  const before = await toolchain.describeDebugger(root, 'python');
  assert.equal(before.trusted, false);
  await toolchain.confirmProjectTooling(root);
  const python = await toolchain.describeDebugger(root, 'python');
  assert.deepEqual(python, { ok: true, enabled: true, trusted: true, adapter: { found: true, kind: 'python', label: 'debugpy', source: 'path', code: '', hint: null } });
  assert.doesNotMatch(JSON.stringify(python), /secret/);
  assert.deepEqual((await toolchain.describeDebugger(root, 'cpp')).adapter, { found: false, kind: null, label: '', source: '', code: 'not_found', hint: 'install_lldb_dap' });
  assert.equal((await toolchain.describeDebugger(root, null)).adapter, null);
  assert.deepEqual(toolchain.breakpoints.set(root, 'src/a.py', [{ line: 3 }]), [{ line: 3 }]);
  assert.deepEqual(toolchain.breakpoints.get(root), { 'src/a.py': [{ line: 3 }] });
  await toolchain.dispose();
  assert.ok(fs.existsSync(path.join(userData, 'workspace-breakpoints.json')));
  const off = build(t, { resolveAdapter, featureFlags: () => ({ ide_debug: false }) });
  assert.deepEqual(await off.toolchain.describeDebugger(off.root, 'python'), { ok: true, enabled: false, trusted: false, adapter: null });
});

test('a project switch ends the other projects\' language servers and keeps the open project\'s', async (t) => {
  const { toolchain, root } = build(t, { resolveServer: () => ({ ok: false, code: 'not_found' }) });
  t.after(() => toolchain.dispose());
  const other = tempDir(t, 'jenny-toolchain-other-');
  for (const folder of [root, other]) {
    await toolchain.lsp.updateDocument(folder, 'cpp', { path: path.join(folder, 'a.c'), text: 'int a;', languageId: 'c' });
  }
  assert.equal(toolchain.lsp.listSessions().length, 2);
  await toolchain.keepLspRoot(root);
  assert.deepEqual(toolchain.lsp.listSessions().map((session) => session.root), [root]);
  await toolchain.keepLspRoot('');
  assert.deepEqual(toolchain.lsp.listSessions(), []);
});
