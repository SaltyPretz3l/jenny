'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createProjectEnvironment, readCapture, rootKey } = require('../services/workspace-project-environment');

function fakeClient(answer) {
  const calls = [];
  return {
    calls,
    request: async (method, params) => {
      calls.push({ method, params });
      return typeof answer === 'function' ? answer(params) : answer;
    },
  };
}

const CAPTURE = {
  kind: 'dotenv',
  vars: { DATABASE_URL: 'postgres://x', DB_PORT: '5432' },
  names: ['DATABASE_URL', 'DB_PORT'],
  warnings: [{ line: 3, reason: 'no_equals' }],
};

test('a dotenv setting is captured through the helper and served as the overlay', async () => {
  const client = fakeClient(CAPTURE);
  const logs = [];
  const env = createProjectEnvironment({
    client,
    getSetting: () => ({ kind: 'dotenv', path: '.env' }),
    baseEnv: { PATH: '/bin', OPENAI_API_KEY: 'sk-x', JENNY_PROFILE_DIR: '/p' },
    logger: (...entry) => logs.push(entry),
  });
  const result = await env.refresh('/work');
  assert.deepEqual(result, { ok: true, kind: 'dotenv', names: ['DATABASE_URL', 'DB_PORT'], warnings: CAPTURE.warnings });
  assert.equal(client.calls.length, 1);
  const { method, params } = client.calls[0];
  assert.equal(method, 'env.capture');
  assert.deepEqual({ root: params.root, kind: params.kind, path: params.path }, { root: '/work', kind: 'dotenv', path: '.env' });
  assert.equal(params.base.PATH, '/bin');
  assert.equal(params.base.OPENAI_API_KEY, undefined, 'the expansion base is scrubbed');
  assert.equal(params.base.JENNY_PROFILE_DIR, undefined);
  assert.deepEqual(env.getOverlay('/work'), { vars: CAPTURE.vars, removed: [], kind: 'dotenv' });
  assert.equal(env.getOverlay('/other'), null);
  assert.deepEqual(env.describe('/work').names, ['DATABASE_URL', 'DB_PORT']);
  assert.equal(JSON.stringify(env.describe('/work')).includes('postgres'), false, 'describe never carries values');
  assert.equal(JSON.stringify(logs).includes('postgres'), false, 'logs never carry values');
});

test('no setting, an unconfirmed script, an unknown kind or no client serve no overlay', async () => {
  const none = createProjectEnvironment({ client: fakeClient(CAPTURE) });
  assert.deepEqual(await none.refresh('/work'), { ok: true, kind: 'none', names: [], warnings: [] });
  assert.equal(none.getOverlay('/work'), null);
  const script = createProjectEnvironment({ client: fakeClient(CAPTURE), getSetting: () => ({ kind: 'script', path: 'env.sh' }) });
  assert.deepEqual(await script.refresh('/work'), { ok: false, code: 'untrusted', reason: 'never_confirmed' });
  const unknown = createProjectEnvironment({ client: fakeClient(CAPTURE), getSetting: () => ({ kind: 'nix', path: 'flake.nix' }) });
  assert.deepEqual(await unknown.refresh('/work'), { ok: false, code: 'unsupported_kind' });
  const noClient = createProjectEnvironment({ getSetting: () => ({ kind: 'dotenv', path: '.env' }) });
  assert.deepEqual(await noClient.refresh('/work'), { ok: false, code: 'helper_unavailable' });
  const noPath = createProjectEnvironment({ client: fakeClient(CAPTURE), getSetting: () => ({ kind: 'dotenv' }) });
  assert.deepEqual(await noPath.refresh('/work'), { ok: false, code: 'bad_path' });
  assert.deepEqual(await none.refresh(''), { ok: false, code: 'no_root' });
});

test('a failed capture drops the old overlay and reports the helper code', async () => {
  let fail = false;
  const client = fakeClient(() => {
    if (fail) throw Object.assign(new Error('outside'), { code: 'outside_root' });
    return CAPTURE;
  });
  const env = createProjectEnvironment({ client, getSetting: () => ({ kind: 'dotenv', path: '.env' }) });
  await env.refresh('/work');
  assert.ok(env.getOverlay('/work'));
  fail = true;
  assert.deepEqual(await env.refresh('/work'), { ok: false, code: 'outside_root' });
  assert.equal(env.getOverlay('/work'), null);
});

test('a busy, restarting or missing helper leaves the last captured overlay in place', async () => {
  for (const code of ['timeout', 'helper_exited', 'helper_stopped', 'helper_unavailable']) {
    let fail = false;
    const client = fakeClient(() => {
      if (fail) throw Object.assign(new Error(code), { code });
      return CAPTURE;
    });
    const env = createProjectEnvironment({ client, getSetting: () => ({ kind: 'dotenv', path: '.env' }) });
    await env.refresh('/work');
    fail = true;
    assert.deepEqual(await env.refresh('/work'), { ok: false, code });
    assert.deepEqual(env.getOverlay('/work'), { vars: CAPTURE.vars, removed: [], kind: 'dotenv' }, code);
  }
});

test('rootKey: one key per folder however it is spelled; case folds on Windows only', () => {
  assert.equal(rootKey('C:\\Work\\', 'win32'), rootKey('c:/work', 'win32'));
  assert.equal(rootKey('C:\\', 'win32'), 'c:\\');
  assert.equal(rootKey('/work/', 'linux'), '/work');
  assert.notEqual(rootKey('/Work', 'linux'), rootKey('/work', 'linux'));
  assert.equal(rootKey('/', 'linux'), '/');
  assert.equal(rootKey('', 'linux'), '');
  assert.equal(rootKey(null, 'linux'), '');
});

test('a Windows overlay captured for one spelling serves every spelling of the root', async () => {
  const env = createProjectEnvironment({
    client: fakeClient(CAPTURE), getSetting: () => ({ kind: 'dotenv', path: '.env' }), platform: 'win32',
  });
  await env.refresh('C:\\Work\\');
  assert.deepEqual(env.getOverlay('c:/work'), { vars: CAPTURE.vars, removed: [], kind: 'dotenv' });
  env.forget('c:/WORK/');
  assert.equal(env.getOverlay('C:\\Work'), null);
});

test('a getSetting that throws reports setting_unreadable and serves no overlay', async () => {
  const env = createProjectEnvironment({
    client: fakeClient(CAPTURE), getSetting: () => { throw new Error('store broken'); },
  });
  assert.deepEqual(await env.refresh('/work'), { ok: false, code: 'setting_unreadable' });
  assert.equal(env.getOverlay('/work'), null);
});

test('the previous overlay keeps serving spawns while a refresh is in flight', async () => {
  let release = null;
  let calls = 0;
  const client = {
    request: () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(CAPTURE);
      return new Promise((resolve) => { release = () => resolve({ vars: { NEW: '1' }, names: ['NEW'] }); });
    },
  };
  const env = createProjectEnvironment({ client, getSetting: () => ({ kind: 'dotenv', path: '.env' }) });
  await env.refresh('/work');
  const pending = env.refresh('/work');
  assert.deepEqual(env.getOverlay('/work'), { vars: CAPTURE.vars, removed: [], kind: 'dotenv' }, 'old overlay during the capture');
  release();
  assert.equal((await pending).ok, true);
  assert.deepEqual(env.getOverlay('/work'), { vars: { NEW: '1' }, removed: [], kind: 'dotenv' });
});

test('a helper error code is cut to 64 characters', async () => {
  const client = { request: async () => { throw Object.assign(new Error('x'), { code: 'c'.repeat(300) }); } };
  const env = createProjectEnvironment({ client, getSetting: () => ({ kind: 'dotenv', path: '.env' }) });
  assert.deepEqual(await env.refresh('/work'), { ok: false, code: 'c'.repeat(64) });
});

test('a slower earlier refresh never overwrites a newer one or a forget', async () => {
  const releases = [];
  const client = {
    request: (_method, params) => new Promise((resolve) => {
      releases.push(() => resolve({ vars: { WHICH: params.path }, names: ['WHICH'] }));
    }),
  };
  let path = 'old.env';
  const env = createProjectEnvironment({ client, getSetting: () => ({ kind: 'dotenv', path }) });
  const first = env.refresh('/work');
  path = 'new.env';
  const second = env.refresh('/work');
  releases[1]();
  assert.equal((await second).ok, true);
  releases[0]();
  assert.deepEqual(await first, { ok: false, code: 'superseded' });
  assert.deepEqual(env.getOverlay('/work'), { vars: { WHICH: 'new.env' }, removed: [], kind: 'dotenv' });

  const third = env.refresh('/work');
  env.forget('/work');
  releases[2]();
  assert.deepEqual(await third, { ok: false, code: 'superseded' });
  assert.equal(env.getOverlay('/work'), null);
});

test('readCapture keeps only valid names with string values, in the helper order', () => {
  const capture = readCapture({
    vars: { B: '2', A: '1', 'BAD-NAME': 'x', NUM: 3, DUP: 'd' },
    names: ['B', 'A', 'BAD-NAME', 'NUM', 'MISSING', 'DUP', 'DUP'],
    warnings: [{ line: 1, reason: 'bad_key' }, { line: 'x', reason: 'y' }, null],
  });
  assert.deepEqual(capture.names, ['B', 'A', 'DUP']);
  assert.deepEqual(capture.vars, { B: '2', A: '1', DUP: 'd' });
  assert.deepEqual(capture.warnings, [{ line: 1, reason: 'bad_key' }]);
  assert.deepEqual(readCapture(null), { vars: {}, names: [], warnings: [], removed: [] });
  // Removed names: valid, once each, and never a name the capture also set.
  assert.deepEqual(
    readCapture({ vars: { A: '1' }, names: ['A'], removed: ['GONE', 'A', 'BAD-NAME', 7, 'GONE'] }).removed,
    ['GONE'],
  );
});

const SCRIPT_SETTING = { kind: 'script', path: 'tools/env.ps1', shell: 'powershell', args: ['x64'] };

test('a setup script is captured only while trusted, with the confirmed hash handed to the helper', async () => {
  const client = fakeClient({ kind: 'script', vars: { VSINSTALLDIR: 'C:/VS' }, names: ['VSINSTALLDIR'], warnings: [] });
  const requests = [];
  const request = client.request;
  client.request = (method, params, options) => { requests.push(options); return request(method, params); };
  let trust = { trusted: false, reason: 'never_confirmed', sha256: 'a'.repeat(64) };
  const env = createProjectEnvironment({ client, getSetting: () => SCRIPT_SETTING, checkTrust: async () => trust, baseEnv: {} });

  assert.deepEqual(await env.refresh('/work'), { ok: false, code: 'untrusted', reason: 'never_confirmed' });
  assert.equal(client.calls.length, 0);
  assert.equal(env.getOverlay('/work'), null);

  trust = { trusted: true, reason: 'trusted', sha256: 'a'.repeat(64) };
  assert.deepEqual(await env.refresh('/work'), { ok: true, kind: 'script', names: ['VSINSTALLDIR'], warnings: [] });
  const { params } = client.calls[0];
  assert.deepEqual(
    { kind: params.kind, path: params.path, shell: params.shell, args: params.args, sha256: params.sha256 },
    { ...SCRIPT_SETTING, sha256: 'a'.repeat(64) },
  );
  assert.equal(requests[0].timeoutMs > 30_000, true);
  assert.deepEqual(env.getOverlay('/work'), { vars: { VSINSTALLDIR: 'C:/VS' }, removed: [], kind: 'script' });

  // The file changed: what the old version set stops being served, and nothing runs.
  trust = { trusted: false, reason: 'hash_changed', sha256: 'b'.repeat(64) };
  assert.deepEqual(await env.refresh('/work'), { ok: false, code: 'untrusted', reason: 'hash_changed' });
  assert.equal(client.calls.length, 1);
  assert.equal(env.getOverlay('/work'), null);
});

test('a trust check that throws, or the default with no trust store, runs no script', async () => {
  const client = fakeClient(CAPTURE);
  const throwing = createProjectEnvironment({
    client, getSetting: () => SCRIPT_SETTING, checkTrust: async () => { throw new Error('disk'); }, baseEnv: {},
  });
  assert.equal((await throwing.refresh('/work')).code, 'untrusted');
  const bare = createProjectEnvironment({ client, getSetting: () => SCRIPT_SETTING, baseEnv: {} });
  assert.equal((await bare.refresh('/work')).code, 'untrusted');
  assert.equal(client.calls.length, 0);
});
