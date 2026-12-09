'use strict';
// new-test-file: new surface (row 224 D1): the per-project dev container service, driven through a fake helper client

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');

const { createWorkspaceDevcontainer } = require('../services/workspace-devcontainer');

const HOLD = Symbol('hold');
const ID = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const ID_B = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SHA = 'a'.repeat(64);
const CONFIG_PATH = '.devcontainer/devcontainer.json';
const REAL = { '/work/app': '/real/app', '/work/other': '/real/other', '/work/none': '/real/none' };
const TOOLS = { cli: { program: '/usr/bin/devcontainer', args: [] }, docker: { program: '/usr/bin/docker' } };
const ENV = { PATH: '/usr/bin', SECRET_TOKEN: 'env-value-xyz' };
const sha16 = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

const READ = Object.freeze({
  found: true, valid: true, path: CONFIG_PATH, sha256: SHA, name: 'My App', kind: 'image', image: 'node:20',
  workspaceFolder: '/workspaces/app', initializeCommand: '', containerCommands: ['postCreateCommand'], mounts: [],
  runArgs: [], forwardPorts: [3000, 'db:5432'], containerEnvNames: ['A_NAME'], remoteEnvNames: ['B_NAME'],
  features: ['ghcr.io/devcontainers/features/git:1'], privileged: false, capAdd: [], otherKeys: [], truncated: false,
});
const UP = Object.freeze({ run: 'run-1', containerId: ID, remoteUser: 'vscode', remoteWorkspaceFolder: '/workspaces/app', configChanged: false });

function coded(code) { return Object.assign(new Error(code), { code }); }
const tick = () => new Promise((resolve) => { setImmediate(resolve); });

function fakeClient() {
  const calls = [];
  const listeners = new Set();
  const handlers = {};
  return {
    calls,
    listeners,
    handlers,
    request(method, params, opts) {
      const call = { method, params, opts };
      calls.push(call);
      return new Promise((resolve, reject) => {
        call.resolve = resolve;
        call.reject = reject;
        const handler = handlers[method];
        if (!handler) { reject(coded('unknown_method')); return; }
        let out;
        try { out = handler(params, call); } catch (error) { reject(error); return; }
        if (out !== HOLD) resolve(out);
      });
    },
    onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    emit(event, params) { for (const listener of [...listeners]) listener({ event, params }); },
    of(method) { return calls.filter((call) => call.method === method); },
  };
}

function fakeTrust(answer = { trusted: true, reason: 'trusted', sha256: SHA }) {
  const trust = {
    answer,
    checks: [],
    confirms: [],
    async check(root, cls, options) { trust.checks.push({ root, cls, options }); return { ...trust.answer }; },
    async confirm(root, cls, options) { trust.confirms.push({ root, cls, options }); return { ok: true }; },
  };
  return trust;
}

function build(overrides = {}) {
  const client = overrides.client || fakeClient();
  client.handlers['devcontainer.read'] ??= () => READ;
  client.handlers['devcontainer.up'] ??= () => UP;
  client.handlers['devcontainer.down'] ??= () => ({ stopped: true });
  client.handlers['devcontainer.exec'] ??= () => ({ code: 0, stdout: 'out', stderr: '', truncated: false });
  const trust = overrides.trust || fakeTrust();
  const logs = [];
  let n = 0;
  const service = createWorkspaceDevcontainer({
    client,
    trust,
    findTools: () => TOOLS,
    getEnv: () => ({ ...ENV }),
    profileId: 'profile-1',
    realpath: async (root) => { if (!REAL[root]) throw new Error('ENOENT'); return REAL[root]; },
    hasConfigFile: async () => true,
    platform: 'linux',
    log: (...entry) => logs.push(entry),
    now: () => 1000,
    randomId: () => { n += 1; return `run-${n}`; },
    ...overrides.deps,
  });
  return { service, client, trust, logs };
}

test('describe: each reason applies in order and nothing is started', async () => {
  const off = build({ deps: { enabled: () => false } });
  assert.equal((await off.service.describe('/work/app')).reason, 'disabled');
  assert.equal(off.client.calls.length, 0);

  const { service, client } = build();
  assert.equal((await service.describe('/work/missing')).reason, 'no_root');
  assert.equal((await service.describe('')).reason, 'no_root');

  client.handlers['devcontainer.read'] = () => ({ found: false });
  assert.equal((await service.describe('/work/app')).reason, 'no_config');
  client.handlers['devcontainer.read'] = () => ({ found: true, path: CONFIG_PATH, sha256: SHA, valid: false, reason: 'not_an_object' });
  const invalid = await service.describe('/work/app');
  assert.deepEqual([invalid.reason, invalid.available, invalid.config], ['invalid_config', false, null]);
  assert.deepEqual(invalid.trust, { trusted: false, reason: 'no_subject' });

  client.handlers['devcontainer.read'] = () => READ;
  const noCli = build({ deps: { findTools: () => ({ cli: null, docker: null }) } });
  assert.equal((await noCli.service.describe('/work/app')).reason, 'no_cli');
  const noDocker = build({ deps: { findTools: () => ({ cli: TOOLS.cli, docker: null }) } });
  assert.equal((await noDocker.service.describe('/work/app')).reason, 'no_docker');

  const unavailable = build();
  unavailable.client.handlers['devcontainer.read'] = () => { throw coded('helper_unavailable'); };
  const answer = await unavailable.service.describe('/work/app');
  assert.deepEqual([answer.reason, answer.available, answer.config, answer.state], ['helper_unavailable', false, null, 'closed']);

  const both = build({ deps: { findTools: () => ({ cli: null, docker: null }) } });
  both.client.handlers['devcontainer.read'] = () => ({ found: false });
  assert.equal((await both.service.describe('/work/app')).reason, 'no_config');
});

test('describe: an available project shows the config, the trust answer and a closed state', async () => {
  const { service, client, trust } = build({ trust: fakeTrust({ trusted: false, reason: 'never_confirmed', sha256: SHA, lines: 9 }) });
  const answer = await service.describe('/work/app');
  assert.equal(answer.available, true);
  assert.equal(answer.reason, '');
  const { found, valid, ...config } = READ;
  assert.deepEqual(answer.config, config);
  assert.deepEqual(answer.trust, { trusted: false, reason: 'never_confirmed' });
  assert.deepEqual([answer.state, answer.container, answer.lastError], ['closed', null, '']);
  assert.deepEqual(trust.checks, [{ root: '/work/app', cls: 'dev_container', options: { path: CONFIG_PATH } }]);
  assert.deepEqual(client.of('devcontainer.read')[0].params, { root: '/real/app' });
  assert.equal(Object.isFrozen(service), true);
});

test('describe: state and container belong to the root that is open, another root is closed', async () => {
  const { service } = build();
  assert.deepEqual(await service.open('/work/app'), { ok: true });
  const mine = await service.describe('/work/app');
  assert.equal(mine.state, 'open');
  assert.deepEqual(mine.container, { name: 'My App', id: ID.slice(0, 12), workspaceFolder: '/workspaces/app', user: 'vscode', forwardPorts: [3000, 'db:5432'] });
  const other = await service.describe('/work/other');
  assert.deepEqual([other.state, other.container], ['closed', null]);
});

test('confirmTrust confirms the path of a fresh read, and says no_config without one', async () => {
  const { service, client, trust } = build();
  assert.deepEqual(await service.confirmTrust('/work/app', SHA), { ok: true });
  assert.deepEqual(trust.confirms, [{ root: '/work/app', cls: 'dev_container', options: { path: CONFIG_PATH, sha256: SHA } }]);
  client.handlers['devcontainer.read'] = () => ({ found: false });
  assert.deepEqual(await service.confirmTrust('/work/app', SHA), { ok: false, code: 'no_config' });
  assert.equal(trust.confirms.length, 1);
});

test('open: every refusal starts nothing', async () => {
  const cases = [
    ['disabled', build({ deps: { enabled: () => false } }), '/work/app'],
    ['no_root', build(), '/work/missing'],
    ['no_cli', build({ deps: { findTools: () => ({ cli: null, docker: TOOLS.docker }) } }), '/work/app'],
    ['no_docker', build({ deps: { findTools: () => ({ cli: TOOLS.cli, docker: null }) } }), '/work/app'],
    ['needs_trust', build({ trust: fakeTrust({ trusted: false, reason: 'never_confirmed', sha256: SHA }) }), '/work/app'],
  ];
  const noConfig = build();
  noConfig.client.handlers['devcontainer.read'] = () => ({ found: false });
  cases.push(['no_config', noConfig, '/work/app']);
  const invalid = build();
  invalid.client.handlers['devcontainer.read'] = () => ({ found: true, path: CONFIG_PATH, sha256: SHA, valid: false, reason: 'too_large' });
  cases.push(['invalid_config', invalid, '/work/app']);
  const noHelper = build();
  noHelper.client.handlers['devcontainer.read'] = () => { throw coded('helper_exited'); };
  cases.push(['helper_unavailable', noHelper, '/work/app']);
  for (const [code, { service, client }, root] of cases) {
    assert.deepEqual(await service.open(root), { ok: false, code }, code);
    assert.equal(client.of('devcontainer.up').length, 0, code);
    assert.equal((await service.describe(root)).state, 'closed', code);
  }
});

test('open: sends the exact up request and records an open container', async () => {
  const { service, client, trust } = build();
  const changes = [];
  service.onChange((change) => changes.push(change));
  assert.deepEqual(await service.open('/work/app', { rebuild: true }), { ok: true });
  const [up] = client.of('devcontainer.up');
  assert.deepEqual(up.params, {
    root: '/real/app',
    config: CONFIG_PATH,
    sha256: SHA,
    cli: TOOLS.cli,
    idLabels: [`jenny.devcontainer.profile=${sha16('profile-1')}`, `jenny.devcontainer.root=${sha16('/real/app')}`],
    env: ENV,
    run: 'run-1',
    rebuild: true,
  });
  assert.equal(up.opts.timeoutMs, 1_260_000);
  assert.equal(trust.checks.at(-1).root, '/work/app');
  assert.deepEqual(changes, [{ root: '/work/app', state: 'opening' }, { root: '/work/app', state: 'open' }]);

  const current = service.current('/work/app');
  assert.deepEqual({ ...current }, {
    containerId: ID,
    remoteWorkspaceFolder: '/workspaces/app',
    remoteUser: 'vscode',
    cli: TOOLS.cli,
    idLabels: up.params.idLabels,
    root: '/real/app',
    input: '/work/app',
    name: 'My App',
    containerEnvNames: ['A_NAME'],
    remoteEnvNames: ['B_NAME'],
  });
  assert.equal(Object.isFrozen(current), true);
  assert.equal(Object.isFrozen(current.idLabels), true);
  assert.equal(Object.isFrozen(current.cli), true);
  assert.equal(service.current('/real/app')?.containerId, ID);
  assert.equal(service.current('/work/other'), null);
});

test('open: the root label folds case on win32', async () => {
  const { service, client } = build({ deps: { platform: 'win32', realpath: async () => 'C:\\Work\\App' } });
  await service.open('C:\\work\\app');
  assert.equal(client.of('devcontainer.up')[0].params.idLabels[1], `jenny.devcontainer.root=${sha16('c:\\work\\app')}`);
});

test('open: an open root answers ok without a second up, a rebuild runs it again', async () => {
  const { service, client } = build();
  await service.open('/work/app');
  assert.deepEqual(await service.open('/work/app'), { ok: true });
  assert.equal(client.of('devcontainer.up').length, 1);
  client.handlers['devcontainer.up'] = () => ({ ...UP, run: 'run-2' });
  assert.deepEqual(await service.open('/work/app', { rebuild: true }), { ok: true });
  assert.equal(client.of('devcontainer.up').length, 2);
  assert.equal(client.of('devcontainer.up')[1].params.rebuild, true);
});

test('open: a config that changed during the run closes the container again', async () => {
  const { service, client } = build();
  client.handlers['devcontainer.up'] = () => ({ ...UP, configChanged: true });
  assert.deepEqual(await service.open('/work/app'), { ok: false, code: 'config_changed' });
  const [down] = client.of('devcontainer.down');
  assert.deepEqual(down.params, {
    docker: TOOLS.docker,
    env: ENV,
    containerId: ID,
    idLabels: client.of('devcontainer.up')[0].params.idLabels,
  });
  assert.equal(service.current('/work/app'), null);
  assert.equal((await service.describe('/work/app')).state, 'failed');
});

test('open: a rejected up leaves the root failed with the code as lastError', async () => {
  const { service, client } = build();
  client.handlers['devcontainer.up'] = () => { throw coded('up_failed'); };
  assert.deepEqual(await service.open('/work/app'), { ok: false, code: 'up_failed' });
  const sweep = client.calls.filter((call) => call.method === 'devcontainer.down').at(-1);
  assert.deepEqual([sweep.params.containerId, sweep.params.idLabels.length], [undefined, 2], 'what the run may have left is stopped by its labels');
  const answer = await service.describe('/work/app');
  assert.deepEqual([answer.state, answer.lastError, answer.container], ['failed', 'up_failed', null]);
  assert.equal((await service.describe('/work/other')).lastError, '');
  client.handlers['devcontainer.up'] = (params) => ({ ...UP, run: params.run });
  assert.deepEqual(await service.open('/work/app'), { ok: true });
  assert.equal((await service.describe('/work/app')).lastError, '');
});

test('open: a second open while opening is busy', async () => {
  const { service, client } = build();
  client.handlers['devcontainer.up'] = () => HOLD;
  const first = service.open('/work/app');
  await tick();
  assert.equal((await service.describe('/work/app')).state, 'opening');
  assert.deepEqual(await service.open('/work/app'), { ok: false, code: 'busy' });
  assert.deepEqual(await service.open('/work/other'), { ok: false, code: 'busy' });
  client.of('devcontainer.up')[0].resolve(UP);
  assert.deepEqual(await first, { ok: true });
  assert.equal(client.of('devcontainer.up').length, 1);
});

test('open: a second root closes the first one before it starts', async () => {
  const { service, client } = build();
  await service.open('/work/app');
  client.handlers['devcontainer.up'] = () => ({ ...UP, run: 'run-2', containerId: ID_B });
  assert.deepEqual(await service.open('/work/other'), { ok: true });
  const order = client.calls.filter((call) => call.method === 'devcontainer.up' || call.method === 'devcontainer.down').map((call) => call.method);
  assert.deepEqual(order, ['devcontainer.up', 'devcontainer.down', 'devcontainer.up']);
  assert.equal(client.of('devcontainer.down')[0].params.containerId, ID);
  assert.equal(service.current('/work/app'), null);
  assert.equal(service.current('/work/other').containerId, ID_B);
  assert.equal((await service.describe('/work/app')).state, 'closed');
});

test('open: a reply with a bad field is a bad_reply and the root is failed', async () => {
  const replies = [
    { ...UP, containerId: 'xyz' },
    { ...UP, containerId: ID.toUpperCase() },
    { ...UP, remoteWorkspaceFolder: 'workspaces/app' },
    { ...UP, remoteWorkspaceFolder: '/workspaces/../etc' },
    { ...UP, remoteWorkspaceFolder: '/workspaces/./app' },
    { ...UP, remoteWorkspaceFolder: `/w/${'x'.repeat(1030)}` },
    { ...UP, remoteWorkspaceFolder: '/w/a\u0000b' },
    { ...UP, remoteUser: 'bad user' },
    null,
    'ok',
  ];
  for (const reply of replies) {
    const { service, client } = build();
    client.handlers['devcontainer.up'] = () => reply;
    assert.deepEqual(await service.open('/work/app'), { ok: false, code: 'bad_reply' }, JSON.stringify(reply)?.slice(0, 60));
    const answer = await service.describe('/work/app');
    assert.deepEqual([answer.state, answer.lastError], ['failed', 'bad_reply']);
    assert.equal(service.current('/work/app'), null);
  }
  const ok = build();
  ok.client.handlers['devcontainer.up'] = () => ({ ...UP, remoteUser: '' });
  assert.deepEqual(await ok.service.open('/work/app'), { ok: true });
});

test('log: only the current run reaches onLog and logLines, in a ring of 500, with a dropped marker', async () => {
  const { service, client } = build();
  const seen = [];
  service.onLog((entry) => seen.push(entry));
  client.emit('devcontainer.log', { run: 'run-1', text: 'before any run' });
  client.handlers['devcontainer.up'] = () => HOLD;
  const opening = service.open('/work/app');
  await tick();
  client.emit('devcontainer.log', { run: 'run-1', text: 'first' });
  client.emit('devcontainer.log', { run: 'run-9', text: 'someone else' });
  client.emit('devcontainer.other', { run: 'run-1', text: 'not a log' });
  client.emit('devcontainer.log', { run: 'run-1', text: 'second' });
  assert.deepEqual(seen, [{ root: '/work/app', text: 'first' }, { root: '/work/app', text: 'second' }]);
  assert.deepEqual(service.logLines('/work/app'), ['first', 'second']);
  for (let i = 0; i < 520; i += 1) client.emit('devcontainer.log', { run: 'run-1', text: `line ${i}` });
  const lines = service.logLines('/work/app');
  assert.equal(lines.length, 500);
  assert.equal(lines[0], 'line 20');
  assert.equal(lines.at(-1), 'line 519');
  client.emit('devcontainer.log', { run: 'run-1', text: '', dropped: true });
  assert.equal(service.logLines('/work/app').at(-1), '[log truncated]');
  assert.equal(seen.at(-1).text, '[log truncated]');
  client.of('devcontainer.up')[0].resolve(UP);
  await opening;
  assert.deepEqual(service.logLines('/work/other'), []);
  assert.equal(service.logLines('/work/app').length, 500);
});

test('cancelOpen asks the helper to cancel the run, and the open then ends as cancelled', async () => {
  const { service, client } = build();
  assert.deepEqual(await service.cancelOpen('/work/app'), { ok: true });
  assert.equal(client.of('devcontainer.down').length, 0);
  client.handlers['devcontainer.up'] = () => HOLD;
  const opening = service.open('/work/app');
  await tick();
  assert.deepEqual(await service.cancelOpen('/work/app'), { ok: true });
  assert.deepEqual(client.of('devcontainer.down')[0].params, { cancel: 'run-1' });
  client.of('devcontainer.up')[0].reject(coded('cancelled'));
  assert.deepEqual(await opening, { ok: false, code: 'cancelled' });
  const after = await service.describe('/work/app');
  assert.deepEqual([after.state, after.lastError], ['closed', ''], 'the owner stopped it: closed, not failed');
});

test('close stops the container with the docker program and the labels, and ends closed', async () => {
  const { service, client } = build();
  assert.deepEqual(await service.close('/work/app'), { ok: true });
  assert.equal(client.of('devcontainer.down').length, 0);
  await service.open('/work/app');
  assert.deepEqual(await service.close('/work/other'), { ok: true });
  assert.equal(client.of('devcontainer.down').length, 0);
  const changes = [];
  service.onChange((change) => changes.push(change.state));
  assert.deepEqual(await service.close('/work/app'), { ok: true });
  const [down] = client.of('devcontainer.down');
  assert.deepEqual(down.params, { docker: TOOLS.docker, env: ENV, containerId: ID, idLabels: client.of('devcontainer.up')[0].params.idLabels });
  assert.equal(down.opts.timeoutMs, 75_000);
  assert.deepEqual(changes, ['closing', 'closed']);
  assert.equal(service.current('/work/app'), null);
  assert.equal((await service.describe('/work/app')).state, 'closed');
});

test('close ends closed even when the helper rejects, and says why', async () => {
  const { service, client } = build();
  await service.open('/work/app');
  client.handlers['devcontainer.down'] = () => { throw coded('down_failed'); };
  assert.deepEqual(await service.close('/work/app'), { ok: false, code: 'down_failed' });
  assert.equal((await service.describe('/work/app')).state, 'closed');
  assert.equal(service.current('/work/app'), null);
});

test('close on an opening root cancels it first', async () => {
  const { service, client } = build();
  client.handlers['devcontainer.up'] = () => HOLD;
  const opening = service.open('/work/app');
  await tick();
  const closing = service.close('/work/app');
  await tick();
  assert.deepEqual(client.of('devcontainer.down')[0].params, { cancel: 'run-1' });
  client.of('devcontainer.up')[0].reject(coded('cancelled'));
  assert.deepEqual(await closing, { ok: true });
  assert.deepEqual(await opening, { ok: false, code: 'cancelled' });
  const downs = client.of('devcontainer.down').map((call) => call.params);
  assert.deepEqual([downs.length, 'containerId' in downs[1], downs[1].idLabels.length], [2, false, 2], 'the cancel, then a stop by labels of what the run left');
  assert.equal((await service.describe('/work/app')).state, 'closed');
});

test('closeAll closes what is open and gives up after the timeout without rejecting', async () => {
  const { service, client } = build();
  await assert.doesNotReject(service.closeAll());
  await service.open('/work/app');
  await service.closeAll();
  assert.equal(client.of('devcontainer.down').length, 1);
  assert.equal(service.current('/work/app'), null);

  await service.open('/work/app');
  client.handlers['devcontainer.down'] = () => HOLD;
  const started = Date.now();
  await assert.doesNotReject(service.closeAll({ timeoutMs: 30 }));
  assert.ok(Date.now() - started < 2000);
  client.handlers['devcontainer.down'] = () => { throw coded('timeout'); };
  await service.open('/work/app');
  await assert.doesNotReject(service.closeAll());
});

test('exec runs in the open container of that root only', async () => {
  const { service, client } = build();
  assert.deepEqual(await service.exec('/work/app', ['ls']), { ok: false, code: 'not_open' });
  await service.open('/work/app');
  assert.deepEqual(await service.exec('/work/other', ['ls']), { ok: false, code: 'not_open' });
  assert.deepEqual(await service.exec('/work/app', ['which', 'git'], { timeoutMs: 5000, remoteEnv: ['A=b'] }), {
    ok: true, code: 0, stdout: 'out', stderr: '', truncated: false,
  });
  const [call] = client.of('devcontainer.exec');
  assert.deepEqual(call.params, {
    root: '/real/app',
    cli: TOOLS.cli,
    idLabels: client.of('devcontainer.up')[0].params.idLabels,
    env: ENV,
    command: ['which', 'git'],
    remoteEnv: ['A=b'],
    timeoutMs: 5000,
  });
  assert.ok(call.opts.timeoutMs > 5000);
  client.handlers['devcontainer.exec'] = () => { throw coded('timeout'); };
  assert.deepEqual(await service.exec('/work/app', ['ls']), { ok: false, code: 'timeout' });
  client.handlers['devcontainer.exec'] = () => ({ code: 'x' });
  assert.deepEqual(await service.exec('/work/app', ['ls']), { ok: false, code: 'bad_reply' });
  assert.deepEqual(await service.exec('/work/app', []), { ok: false, code: 'bad_command' });
});

test('dispose unsubscribes from the client and later calls answer disposed', async () => {
  const { service, client } = build();
  assert.equal(client.listeners.size, 1);
  service.dispose();
  assert.equal(client.listeners.size, 0);
  for (const call of [
    () => service.describe('/work/app'), () => service.confirmTrust('/work/app', SHA), () => service.open('/work/app'),
    () => service.cancelOpen('/work/app'), () => service.close('/work/app'), () => service.closeAll(),
    () => service.exec('/work/app', ['ls']),
  ]) assert.deepEqual(await call(), { ok: false, code: 'disposed' });
  assert.equal(service.current('/work/app'), null);
  assert.deepEqual(service.logLines('/work/app'), []);
  assert.equal(client.calls.length, 0);
  assert.doesNotThrow(() => service.onChange(() => {})());
});

test('a listener that throws never breaks the service', async () => {
  const { service, client } = build();
  const good = [];
  service.onChange(() => { throw new Error('boom'); });
  service.onLog(() => { throw new Error('boom'); });
  service.onChange((change) => good.push(change.state));
  const unsubscribe = service.onChange((change) => good.push(`gone-${change.state}`));
  unsubscribe();
  client.handlers['devcontainer.up'] = () => HOLD;
  const opening = service.open('/work/app');
  await tick();
  client.emit('devcontainer.log', { run: 'run-1', text: 'hello' });
  client.of('devcontainer.up')[0].resolve(UP);
  assert.deepEqual(await opening, { ok: true });
  assert.deepEqual(good, ['opening', 'open']);
  assert.deepEqual(service.logLines('/work/app'), ['hello']);
});

test('the log never carries a path, a label value, an environment value or a log line', async () => {
  const { service, client, logs } = build();
  client.handlers['devcontainer.up'] = () => HOLD;
  const opening = service.open('/work/app');
  await tick();
  client.emit('devcontainer.log', { run: 'run-1', text: 'secret-log-line' });
  client.of('devcontainer.up')[0].resolve(UP);
  await opening;
  await service.exec('/work/app', ['echo', 'secret-arg']);
  client.handlers['devcontainer.down'] = () => { throw coded('down_failed'); };
  await service.close('/work/app');
  client.handlers['devcontainer.up'] = () => { throw coded('up_failed'); };
  await service.open('/work/app');
  assert.ok(logs.length > 0);
  const text = JSON.stringify(logs);
  for (const secret of ['/real/app', '/work/app', 'env-value-xyz', 'secret-log-line', 'secret-arg', 'jenny.devcontainer', sha16('profile-1'), sha16('/real/app'), ID]) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('describe: a project with no config file asks nothing of the helper and looks for no tools', async () => {
  let scans = 0;
  const { service, client } = build({ deps: { hasConfigFile: async () => false, findTools: () => { scans += 1; return TOOLS; } } });
  const view = await service.describe('/work/app');
  assert.equal(view.reason, 'no_config');
  assert.equal(view.available, false);
  assert.deepEqual([client.calls.length, scans], [0, 0]);
});

test('log: a variable value on a printed command line is never kept or sent', async () => {
  const { service, client } = build();
  const seen = [];
  service.onLog((entry) => seen.push(entry.text));
  client.handlers['devcontainer.up'] = (params) => {
    client.emit('devcontainer.log', { run: params.run, text: 'docker run -e TOKEN=s3cret --env A="b c" --remote-env=K=v image sh' });
    return { ...UP, run: params.run };
  };
  await service.open('/work/app');
  assert.deepEqual(seen, ['docker run -e TOKEN=*** --env A=*** --remote-env=K=*** image sh']);
  assert.deepEqual(service.logLines('/work/app'), seen);
});
