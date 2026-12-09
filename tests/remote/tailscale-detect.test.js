'use strict';

// Covers the passive Tailscale detector for Desktop Remote Control (row 229):
// binary lookup, the two read-only status commands, Serve and Funnel parsing,
// hostile output and the exact command arguments it is allowed to run.
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectTailscale, candidatePaths } = require('../../services/remote/tailscale-detect');
const { REMOTE_LIMITS } = require('../../services/remote/remote-limits');

const PORT = 41720;
const DNS = 'my-pc.tail1234.ts.net';
const WIN_ENV = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
};
const WIN_PATH = 'C:\\Program Files\\Tailscale\\tailscale.exe';

function statusJson(overrides = {}) {
  return JSON.stringify({
    Version: '1.80.0',
    BackendState: 'Running',
    Self: { DNSName: `${DNS}.`, HostName: 'my-pc', UserID: 7, TailscaleIPs: ['100.64.0.1'] },
    Peer: { nodekey: { DNSName: 'peer-secret.tail1234.ts.net.', HostName: 'peer-secret' } },
    User: { 7: { LoginName: 'owner-secret@example.com' } },
    ...overrides,
  });
}

function serveJson({ host = DNS, tcp = '443', proxy = `http://127.0.0.1:${PORT}`, funnel = false } = {}) {
  const key = `${host}:${tcp}`;
  const out = {
    TCP: { [tcp]: { HTTPS: true } },
    Web: { [key]: { Handlers: { '/': { Proxy: proxy } } } },
  };
  if (funnel) out.AllowFunnel = { [key]: true };
  return JSON.stringify(out);
}

// A fake execFile. `exists` lists the file names that resolve; every other
// file answers ENOENT. `status` and `serve` are a stdout string or an Error.
function makeExec({ exists = ['tailscale'], status = statusJson(), serve = '{}' } = {}) {
  const calls = [];
  function execFile(file, args, options, callback) {
    calls.push({ file, args: [...args], options });
    setImmediate(() => {
      if (!exists.includes(file)) {
        const err = new Error('spawn ENOENT');
        err.code = 'ENOENT';
        callback(err, '', '');
        return;
      }
      const answer = args[0] === 'serve' ? serve : status;
      if (answer instanceof Error) callback(answer, '', '');
      else callback(null, answer, '');
    });
  }
  return { execFile, calls };
}

function detect(exec, extra = {}) {
  return detectTailscale({
    port: PORT,
    execFile: exec.execFile,
    platform: 'linux',
    env: {},
    existsSync: () => false,
    ...extra,
  });
}

const RESULT_KEYS = ['command', 'dns_name', 'funnel', 'installed', 'reason', 'running', 'serve'];

test('not installed: ENOENT everywhere and no fixed path exists', async () => {
  const exec = makeExec({ exists: [] });
  const out = await detect(exec);
  assert.equal(out.installed, false);
  assert.equal(out.running, false);
  assert.equal(out.reason, 'not_installed');
  assert.equal(out.dns_name, '');
  assert.deepEqual(out.serve, { active: false, https_origin: '' });
  assert.equal(out.funnel, false);
  assert.equal(out.command, `tailscale serve --bg http://127.0.0.1:${PORT}`);
  assert.deepEqual(exec.calls.map((c) => c.file), ['tailscale']);
});

test('installed at the Windows fixed path only', async () => {
  const exec = makeExec({ exists: [WIN_PATH], serve: serveJson() });
  const out = await detect(exec, {
    platform: 'win32',
    env: WIN_ENV,
    existsSync: (p) => p === WIN_PATH,
  });
  assert.equal(out.installed, true);
  assert.equal(out.running, true);
  assert.equal(out.reason, '');
  assert.deepEqual(exec.calls.map((c) => c.file), ['tailscale', WIN_PATH, WIN_PATH]);
  assert.deepEqual(exec.calls.map((c) => c.args), [
    ['status', '--json'],
    ['status', '--json'],
    ['serve', 'status', '--json'],
  ]);
});

test('a fixed path that does not exist is never executed', async () => {
  const exec = makeExec({ exists: [WIN_PATH] });
  const out = await detect(exec, { platform: 'win32', env: WIN_ENV, existsSync: () => false });
  assert.equal(out.reason, 'not_installed');
  assert.deepEqual(exec.calls.map((c) => c.file), ['tailscale']);
});

test('candidatePaths lists the fixed locations per platform', () => {
  assert.deepEqual(candidatePaths({ platform: 'win32', env: WIN_ENV }), [
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
  ]);
  assert.deepEqual(candidatePaths({ platform: 'darwin', env: {} }), [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/usr/local/bin/tailscale',
    '/opt/homebrew/bin/tailscale',
  ]);
  assert.deepEqual(candidatePaths({ platform: 'linux', env: {} }), [
    '/usr/bin/tailscale',
    '/usr/sbin/tailscale',
    '/usr/local/bin/tailscale',
  ]);
});

test('candidatePaths ignores a Windows variable that is not an absolute path', () => {
  assert.deepEqual(candidatePaths({
    platform: 'win32',
    env: { ProgramFiles: 'relative\\dir', 'ProgramFiles(x86)': '' },
  }), []);
  assert.deepEqual(candidatePaths({ platform: 'win32', env: {} }), []);
});

test('logged out: BackendState NeedsLogin runs no serve status', async () => {
  const exec = makeExec({ status: statusJson({ BackendState: 'NeedsLogin' }) });
  const out = await detect(exec);
  assert.equal(out.installed, true);
  assert.equal(out.running, false);
  assert.equal(out.reason, 'not_running');
  assert.deepEqual(exec.calls.map((c) => c.args), [['status', '--json']]);
  assert.deepEqual(out.serve, { active: false, https_origin: '' });
});

test('running with no Serve configured', async () => {
  const exec = makeExec({ serve: '{}' });
  const out = await detect(exec);
  assert.equal(out.installed, true);
  assert.equal(out.running, true);
  assert.equal(out.dns_name, DNS);
  assert.deepEqual(out.serve, { active: false, https_origin: '' });
  assert.equal(out.funnel, false);
  assert.equal(out.reason, 'serve_not_configured');
});

test('Serve active for this port gives the https origin', async () => {
  const exec = makeExec({ serve: serveJson() });
  const out = await detect(exec);
  assert.deepEqual(out.serve, { active: true, https_origin: `https://${DNS}` });
  assert.equal(out.funnel, false);
  assert.equal(out.reason, '');
  assert.equal(out.dns_name, DNS);
});

test('Serve proxying to localhost with a trailing slash still matches', async () => {
  const exec = makeExec({ serve: serveJson({ proxy: `http://localhost:${PORT}/` }) });
  const out = await detect(exec);
  assert.equal(out.serve.active, true);
  assert.equal(out.reason, '');
});

test('Serve active for another port is not ours', async () => {
  const exec = makeExec({ serve: serveJson({ proxy: 'http://127.0.0.1:41999' }) });
  const out = await detect(exec);
  assert.deepEqual(out.serve, { active: false, https_origin: '' });
  assert.equal(out.reason, 'serve_not_configured');
});

test('Serve for another host name is not ours', async () => {
  const exec = makeExec({ serve: serveJson({ host: 'other.tail1234.ts.net' }) });
  const out = await detect(exec);
  assert.equal(out.serve.active, false);
  assert.equal(out.reason, 'serve_not_configured');
});

test('Serve with a path handler other than / is not ours', async () => {
  const serve = JSON.stringify({
    TCP: { 443: { HTTPS: true } },
    Web: { [`${DNS}:443`]: { Handlers: { '/app': { Proxy: `http://127.0.0.1:${PORT}` } } } },
  });
  const out = await detect(makeExec({ serve }));
  assert.equal(out.serve.active, false);
});

test('Serve without HTTPS on the TCP port is not active', async () => {
  const serve = JSON.stringify({
    TCP: { 443: { HTTPS: false } },
    Web: { [`${DNS}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` } } } },
  });
  const out = await detect(makeExec({ serve }));
  assert.equal(out.serve.active, false);
  assert.equal(out.reason, 'serve_not_configured');
});

test('Serve on a non-443 port puts the port in the origin', async () => {
  const exec = makeExec({ serve: serveJson({ tcp: '8443' }) });
  const out = await detect(exec);
  assert.deepEqual(out.serve, { active: true, https_origin: `https://${DNS}:8443` });
  assert.equal(out.reason, '');
});

test('Funnel on the same entry: funnel true, serve stays active, reason funnel_on', async () => {
  const exec = makeExec({ serve: serveJson({ funnel: true }) });
  const out = await detect(exec);
  assert.equal(out.funnel, true);
  assert.deepEqual(out.serve, { active: true, https_origin: `https://${DNS}` });
  assert.equal(out.reason, 'funnel_on');
});

test('Funnel on a different entry does not flag ours', async () => {
  const serve = JSON.stringify({
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
    Web: { [`${DNS}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` } } } },
    AllowFunnel: { [`${DNS}:8443`]: true },
  });
  const out = await detect(makeExec({ serve }));
  assert.equal(out.funnel, false);
  assert.equal(out.reason, '');
});

test('Funnel false value is not Funnel', async () => {
  const serve = JSON.stringify({
    TCP: { 443: { HTTPS: true } },
    Web: { [`${DNS}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}` } } } },
    AllowFunnel: { [`${DNS}:443`]: false },
  });
  const out = await detect(makeExec({ serve }));
  assert.equal(out.funnel, false);
  assert.equal(out.reason, '');
});

test('malformed JSON from status gives probe_failed with safe defaults', async () => {
  const out = await detect(makeExec({ status: 'not json {' }));
  assert.equal(out.installed, true);
  assert.equal(out.running, false);
  assert.equal(out.reason, 'probe_failed');
  assert.equal(out.dns_name, '');
  assert.deepEqual(out.serve, { active: false, https_origin: '' });
});

test('JSON of the wrong shape from status gives probe_failed', async () => {
  for (const status of ['[]', 'null', '"x"', '42', '{}']) {
    const out = await detect(makeExec({ status }));
    assert.equal(out.reason, 'probe_failed', status);
    assert.equal(out.running, false, status);
  }
});

test('a timeout on status gives probe_failed and never throws', async () => {
  const err = new Error('timed out');
  err.killed = true;
  err.signal = 'SIGTERM';
  const out = await detect(makeExec({ status: err }));
  assert.equal(out.installed, true);
  assert.equal(out.reason, 'probe_failed');
});

test('a non-zero exit on status gives probe_failed', async () => {
  const err = new Error('exit 1');
  err.code = 1;
  const out = await detect(makeExec({ status: err }));
  assert.equal(out.reason, 'probe_failed');
});

test('serve status failing keeps running and reports probe_failed', async () => {
  const exec = makeExec({ serve: new Error('boom') });
  const out = await detect(exec);
  assert.equal(out.running, true);
  assert.equal(out.dns_name, DNS);
  assert.equal(out.reason, 'probe_failed');
  assert.deepEqual(out.serve, { active: false, https_origin: '' });
});

test('malformed serve JSON reports probe_failed', async () => {
  const out = await detect(makeExec({ serve: '<html>' }));
  assert.equal(out.reason, 'probe_failed');
  assert.equal(out.serve.active, false);
});

test('a synchronous throw from execFile never escapes', async () => {
  const out = await detectTailscale({
    port: PORT,
    execFile: () => { throw new Error('nope'); },
    platform: 'linux',
    env: {},
    existsSync: () => false,
  });
  assert.equal(out.installed, false);
  assert.equal(out.reason, 'not_installed');
});

test('hostile DNSName values give an empty dns_name', async () => {
  const hostile = [
    'a'.repeat(300),
    `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}.ts.net`,
    'evil.com/path',
    'x y',
    'x.y\nz.com',
    '-bad.ts.net',
    'nodots',
    '..',
    '',
    7,
    null,
    { toString: () => DNS },
  ];
  for (const value of hostile) {
    const status = statusJson({ Self: { DNSName: value } });
    const exec = makeExec({ status, serve: serveJson() });
    const out = await detect(exec);
    assert.equal(out.dns_name, '', JSON.stringify(value));
    assert.equal(out.serve.active, false, JSON.stringify(value));
    assert.equal(out.running, true);
  }
});

test('DNSName is lowercased and loses its trailing dot', async () => {
  const status = statusJson({ Self: { DNSName: 'My-PC.Tail1234.TS.net.' } });
  const out = await detect(makeExec({ status, serve: serveJson() }));
  assert.equal(out.dns_name, DNS);
  assert.equal(out.serve.active, true);
});

test('every command is exactly status --json or serve status --json, with no shell', async () => {
  const scenarios = [
    makeExec({ serve: serveJson({ funnel: true }) }),
    makeExec({ exists: [] }),
    makeExec({ status: 'garbage' }),
    makeExec({ serve: new Error('x') }),
  ];
  for (const exec of scenarios) {
    await detect(exec);
    assert.ok(exec.calls.length > 0);
    for (const call of exec.calls) {
      const args = JSON.stringify(call.args);
      assert.ok(
        args === JSON.stringify(['status', '--json'])
        || args === JSON.stringify(['serve', 'status', '--json']),
        args,
      );
      assert.ok(Array.isArray(call.args));
      assert.equal(call.options.shell, undefined);
      assert.equal(call.options.timeout, REMOTE_LIMITS.TAILSCALE_TIMEOUT_MS);
      assert.equal(call.options.windowsHide, true);
      assert.equal(call.options.maxBuffer, REMOTE_LIMITS.TAILSCALE_OUTPUT_MAX_BYTES);
    }
  }
});

test('timeoutMs is passed through to every command', async () => {
  const exec = makeExec({ serve: serveJson() });
  await detect(exec, { timeoutMs: 1234 });
  assert.ok(exec.calls.length === 2);
  for (const call of exec.calls) assert.equal(call.options.timeout, 1234);
});

test('the result has exactly the contract keys and leaks no peer data', async () => {
  const exec = makeExec({ serve: serveJson({ funnel: true }) });
  const out = await detect(exec);
  assert.deepEqual(Object.keys(out).sort(), RESULT_KEYS);
  assert.deepEqual(Object.keys(out.serve).sort(), ['active', 'https_origin']);
  const text = JSON.stringify(out);
  for (const secret of ['peer-secret', 'owner-secret', '100.64.0.1', 'nodekey']) {
    assert.ok(!text.includes(secret), secret);
  }
  const failed = await detect(makeExec({ exists: [] }));
  assert.deepEqual(Object.keys(failed).sort(), RESULT_KEYS);
});

test('the command is built from the validated port', async () => {
  const out = await detectTailscale({
    port: 51234,
    execFile: makeExec({ exists: [] }).execFile,
    platform: 'linux',
    env: {},
    existsSync: () => false,
  });
  assert.equal(out.command, 'tailscale serve --bg http://127.0.0.1:51234');
});

test('a bad port throws invalid_request bad_port', async () => {
  const exec = makeExec();
  const bad = [undefined, null, '41720', 41720.5, 80, 1023, 65536, NaN, Infinity, -1, {}];
  for (const port of bad) {
    await assert.rejects(
      () => detectTailscale({ port, execFile: exec.execFile, platform: 'linux', env: {} }),
      (err) => err.reason === 'invalid_request' && err.detail === 'bad_port',
      String(port),
    );
  }
  assert.equal(exec.calls.length, 0);
  await assert.rejects(() => detectTailscale(), (err) => err.reason === 'invalid_request');
});
