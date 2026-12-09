'use strict';
// new-test-file: the first end-to-end lane for row 224 (the real jenny-toolchain binary,
// client, project environment store, exec-context resolver and the Run task runner).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  ALLOWED_METHODS, BINARY_NAME, createToolchainClient, resolveToolchainBinary,
} = require('../services/workspace-toolchain-client');
const { createProjectEnvironment } = require('../services/workspace-project-environment');
const { createWorkspaceTargets } = require('../services/workspace-targets');
const { createExecContextResolver } = require('../services/workspace-exec-context');
const { createLspHost, uriToPath } = require('../services/workspace-lsp-host');
const { createDapHost } = require('../services/workspace-dap-host');
const { createNodeInspectorAdapter } = require('../services/workspace-dap-node');
const { launchArguments } = require('../services/workspace-dap-adapters');
const { startRunTask } = require('../services/backend/workspace-run-task-runner');

const CRATE = path.join(__dirname, '..', 'native', 'jenny-toolchain');

// The packaged or build/sidecar binary first, then a cargo build of the crate.
function findBinary() {
  const candidates = [
    resolveToolchainBinary(),
    path.join(CRATE, 'target', 'release', BINARY_NAME),
    path.join(CRATE, 'target', 'debug', BINARY_NAME),
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

const binaryPath = findBinary();
const skip = binaryPath
  ? false
  : 'jenny-toolchain is not built (run `cargo build` in native/jenny-toolchain or `npm run build:toolchain`)';
if (skip) process.stdout.write(`# skipped: ${skip}\n`);
const scriptSkip = skip || (process.platform === 'win32' ? false : 'the PowerShell setup-script case runs on Windows only');
if (scriptSkip && !skip) process.stdout.write(`# skipped: ${scriptSkip}\n`);

function fixtureProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-toolchain-e2e-'));
  fs.writeFileSync(
    path.join(root, '.env'),
    'DB_PORT=5432\nDATABASE_PASSWORD=hunter2\nJENNY_PROFILE_DIR=/elsewhere\nURL=http://${DB_HOST}:${DB_PORT}/\n',
  );
  return fs.realpathSync(root);
}

test('a project .env reaches a real Run task through helper, client, store and resolver', { skip }, async (t) => {
  const root = fixtureProject();
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  t.after(async () => {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const projectEnv = createProjectEnvironment({
    client,
    getSetting: () => ({ kind: 'dotenv', path: '.env' }),
    baseEnv: { ...process.env, DB_HOST: 'db.local' },
  });
  const captured = await projectEnv.refresh(root);
  assert.equal(captured.ok, true, JSON.stringify(captured));
  assert.deepEqual(captured.names, ['DB_PORT', 'DATABASE_PASSWORD', 'JENNY_PROFILE_DIR', 'URL']);

  const resolver = createExecContextResolver({ baseEnv: process.env, getOverlay: projectEnv.getOverlay });
  const context = resolver.resolve({ root, purpose: 'run-task' });
  assert.deepEqual([...context.overlayNames], ['DB_PORT', 'DATABASE_PASSWORD', 'URL']);

  const command = process.platform === 'win32'
    ? 'Write-Output "$env:DB_PORT|$env:DATABASE_PASSWORD|$env:URL|$env:JENNY_PROFILE_DIR"'
    : 'printf "%s|%s|%s|%s\\n" "$DB_PORT" "$DATABASE_PASSWORD" "$URL" "$JENNY_PROFILE_DIR"';
  let stdout = '';
  const task = startRunTask({
    command,
    cwd: root,
    env: context.env,
    envResolved: true,
    onData: (stream, chunk) => { if (stream === 'stdout') stdout += chunk; },
  });
  const result = await task.done;
  assert.equal(result.status, 'exited', JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(stdout.trim(), '5432|hunter2|http://db.local:5432/|');

  // The same project's agent commands never see the credential-shaped name (D10).
  const agent = resolver.resolve({ root, purpose: 'agent-command' });
  assert.equal(agent.env.DB_PORT, '5432');
  assert.equal(agent.env.DATABASE_PASSWORD, undefined);
});

test('the helper refuses a .env outside the project and the store serves nothing', { skip }, async (t) => {
  const root = fixtureProject();
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  t.after(async () => {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const projectEnv = createProjectEnvironment({ client, getSetting: () => ({ kind: 'dotenv', path: '../outside.env' }) });
  assert.deepEqual(await projectEnv.refresh(root), { ok: false, code: 'outside_root' });
  assert.equal(projectEnv.getOverlay(root), null);
  const ping = await client.request('ping');
  assert.equal(ping.protocol, 1);
  if (process.platform === 'win32') assert.equal(ping.contained, true);
});

test('the real helper reads a project file through a checked handle and refuses one outside (row 224 C8d)', { skip }, async (t) => {
  const root = fixtureProject();
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  t.after(async () => {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'app.py'), '﻿x = 1\n');
  assert.deepEqual(await client.request('fs.read', { root, path: 'app.py' }), { text: 'x = 1\n', bytes: 9 });
  await assert.rejects(client.request('fs.read', { root, path: '../outside.env' }), { code: 'outside_root' });
});

test('every method the client allows is known to the built helper, and the client refuses the rest', { skip }, async (t) => {
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  t.after(() => client.stop());

  // A name outside the list never reaches the helper: the client refuses it before it starts one.
  // `shutdown` is deliberately not on the list; only stop() sends it.
  for (const method of ['shutdown', 'not.a.method', 'env.capture ']) {
    await assert.rejects(client.request(method, {}), { code: 'unknown_method' }, method);
  }
  assert.equal(client.isRunning(), false);

  // The two method lists are written separately (client and helper). An empty request may
  // succeed or be refused for its params or because the method is not built yet, but the
  // helper must never answer unknown_method for a name the client lets through.
  for (const method of ALLOWED_METHODS) {
    try {
      await client.request(method, {});
    } catch (error) {
      assert.notEqual(error.code, 'unknown_method', `the helper does not know ${method}`);
      assert.ok(['not_implemented', 'bad_params'].includes(error.code), `${method}: ${error.code}`);
    }
  }
  assert.equal(client.isRunning(), true);
  // The other direction: the helper's own list holds nothing the client cannot send,
  // apart from `shutdown`, which only stop() sends.
  const ping = await client.request('ping');
  assert.equal(ping.protocol, 1);
  assert.deepEqual([...ping.methods].sort(), [...ALLOWED_METHODS, 'shutdown'].sort());
});

test('a confirmed PowerShell setup script is captured, and a changed hash is refused', { skip: scriptSkip }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-toolchain-e2e-script-')));
  const tools = path.join(root, 'tools');
  const script = `$env:JT_E2E_NEW = 'one'\n$env:Path = '${tools}' + ';' + $env:Path\n`;
  fs.writeFileSync(path.join(root, 'setup.ps1'), script);
  const sha256 = crypto.createHash('sha256').update(script).digest('hex');
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  t.after(async () => {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^JT_E2E_/i.test(name)));
  const params = { root, kind: 'script', path: 'setup.ps1', shell: 'auto', args: [], sha256, base };

  const result = await client.request('env.capture', params, { timeoutMs: 40000 });
  assert.equal(result.kind, 'script');
  assert.deepEqual(result.names.map((name) => name.toUpperCase()).sort(), ['JT_E2E_NEW', 'PATH']);
  assert.equal(result.vars.JT_E2E_NEW, 'one');
  const pathName = result.names.find((name) => name.toUpperCase() === 'PATH');
  assert.ok(result.vars[pathName].startsWith(`${tools};`));

  await assert.rejects(
    client.request('env.capture', { ...params, sha256: '0'.repeat(64) }, { timeoutMs: 40000 }),
    { code: 'hash_mismatch' },
  );
});

test('the helper discovers targets from project files and the client expands one', { skip }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-toolchain-e2e-targets-')));
  fs.mkdirSync(path.join(root, '.vscode'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', test: 'node --test' } }));
  fs.writeFileSync(path.join(root, 'justfile'), 'serve:\n    echo hi\n');
  fs.writeFileSync(
    path.join(root, '.vscode', 'tasks.json'),
    '{ // comments are fine\n "tasks": [ { "label": "echo", "type": "shell", "command": "echo ${env:HOME_NAME} ${file}", }, ] }',
  );
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  t.after(async () => {
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const targets = createWorkspaceTargets({ client });
  const found = await targets.discover(root);
  assert.equal(found.ok, true, JSON.stringify(found));
  assert.deepEqual(
    found.targets.map((entry) => entry.id).sort(),
    ['just:justfile:serve', 'npm:package.json:build', 'npm:package.json:test', 'vscode-tasks:.vscode/tasks.json:echo'],
  );
  const echo = found.targets.find((entry) => entry.source === 'vscode-tasks');
  const expanded = targets.expand(echo, { root, file: path.join(root, 'src', 'a.txt') });
  assert.equal(expanded.command, `echo \${env:HOME_NAME} ${path.join(root, 'src', 'a.txt')}`);
  assert.deepEqual(expanded.envRefs, ['HOME_NAME']);
  assert.equal(targets.expand(echo, { root }), null);
  assert.deepEqual(await targets.discover(path.join(root, 'missing')), { ok: false, code: 'bad_root' });
});

test('a language server runs inside the real helper: started, initialized, answered, ended with the project', { skip }, async (t) => {
  const root = fixtureProject();
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  const host = createLspHost({
    client,
    resolveServer: () => ({ ok: true, server: { id: 'echo', program: process.execPath, args: [path.join(__dirname, 'fixtures', 'echo-language-server.js')] } }),
    checkTrust: async () => ({ trusted: true }),
    getEnv: () => ({ ...process.env, ECHO_MARKER: 'from-the-project' }),
  });
  const notifications = [];
  host.subscribe((event) => { if (event.type === 'notification') notifications.push(event); });
  t.after(async () => {
    host.dispose();
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const file = path.join(root, 'main.c');
  fs.writeFileSync(file, '');
  const opened = await host.updateDocument(root, 'cpp', { path: file, text: 'int main(void) { return 0; }\n', languageId: 'c' });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const answer = await host.request(root, 'cpp', 'textDocument/hover', { position: { line: 0, character: 4 } });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.method, 'textDocument/hover');
  assert.equal(answer.result.marker, 'from-the-project');
  assert.equal(fs.realpathSync(answer.result.cwd), root);
  assert.deepEqual(host.status(root, 'cpp').capabilities, { textDocumentSync: 1 });
  assert.equal(notifications.length, 1);
  assert.equal(fs.realpathSync(uriToPath(notifications[0].params.uri)), file);

  await host.closeRoot(root);
  // Gone in the helper too: the same root opens a new server, not the old one.
  const again = await client.request('lsp.open', { root, language: 'cpp', program: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], env: { ...process.env } });
  assert.equal(again.existing, false);
});

test('a Node program is debugged inside the real helper: paused at a breakpoint, inspected, run to its end', { skip }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jenny-dap-e2e-')));
  fs.mkdirSync(path.join(root, 'src'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'dap-node', 'basic.js'), path.join(root, 'src', 'basic.js'));
  const client = createToolchainClient({ binaryPath, requestTimeoutMs: 15000 });
  const host = createDapHost({
    client,
    resolveAdapter: () => ({ ok: true, adapter: { kind: 'node', mode: 'inspector', program: process.execPath, args: [], label: 'Node.js' } }),
    launchArguments,
    createNodeAdapter: (options) => createNodeInspectorAdapter(options),
    checkTrust: async () => ({ trusted: true }),
    getEnv: () => ({ ...process.env }),
  });
  const events = [];
  host.onEvent((event) => events.push(event));
  t.after(async () => {
    host.dispose();
    await client.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 200; i += 1) {
      const found = events.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`no ${label} event: ${JSON.stringify(events.map((e) => e.type))}`);
  };

  const started = await host.start({ root, languageId: 'javascript', program: 'src/basic.js', breakpoints: { 'src/basic.js': [{ line: 5 }] } });
  assert.equal(started.ok, true, JSON.stringify(started));
  const stopped = await waitFor((e) => e.type === 'stopped', 'stopped');
  assert.equal(stopped.reason, 'breakpoint');
  const stack = await host.stackTrace();
  assert.equal(stack.ok, true, JSON.stringify(stack));
  assert.deepEqual([stack.frames[0].name, stack.frames[0].line, stack.frames[0].source.path], ['add', 5, 'src/basic.js']);
  assert.equal(stack.frames[1].name, 'run');
  assert.equal(JSON.stringify(stack).includes(root), false, 'no absolute project path leaves the host');
  const scopes = await host.scopes(stack.frames[0].id);
  const local = scopes.scopes.find((scope) => scope.name === 'Local');
  const variables = await host.variables(local.variablesReference);
  assert.equal(variables.variables.find((variable) => variable.name === 'sum').value, '9');
  assert.deepEqual(await host.evaluate('a * b', stack.frames[0].id), { ok: true, result: '14', type: 'number', variablesReference: 0 });

  assert.deepEqual(await host.continue(), { ok: true });
  const ended = await waitFor((e) => e.type === 'ended', 'ended');
  assert.equal(ended.code, 0);
  assert.ok(events.some((e) => e.type === 'output' && e.text.includes('total 9 undefined')), 'the program output reached the host');
  assert.equal(events.some((e) => e.type === 'output' && e.text.includes('Debugger listening')), false, 'the inspector banner is hidden');
  assert.deepEqual(host.status(), { state: 'idle', kind: null });
});
