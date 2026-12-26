'use strict';

// new-test-file: row 145 E1, the one networked dependency build container (services/execution/docker-dep-builder.js);
// a new surface with no existing test file. Docker is never run: the launcher is a recording fake.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { runDepBuilder } = require('../services/execution/docker-dep-builder');
const { OWNER, VERSION } = require('../services/execution/docker-launcher');

const OWNER_ID = 'a'.repeat(32);
const IMAGE_ID = 'sha256:' + 'b'.repeat(64);
const CONTAINER = 'c'.repeat(64);
const DEPS_ID = '0123456789abcdef';
const VOLUME = 'jenny-deps-' + OWNER_ID + '-' + DEPS_ID;
const MANIFESTS = path.join(os.tmpdir(), 'jenny-dep-builder-test', '11111111-2222-4333-8444-555555555555');
const GIB = 1024 * 1024 * 1024;

// The repository's own virtual environment first, then a Python on PATH; null when none answers.
function pythonCommand() {
  const root = path.join(__dirname, '..');
  const candidates = [path.join(root, '.venv', 'Scripts', 'python.exe'), path.join(root, '.venv', 'bin', 'python'), 'python3', 'python'];
  return candidates.find((name) => (path.isAbsolute(name) ? fs.existsSync(name) : true)
    && spawnSync(name, ['-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)']).status === 0) || null;
}

function goodInspect(manifests = MANIFESTS) {
  return {
    Id: CONTAINER,
    Name: '/jenny-command-' + OWNER_ID + '-dep-x',
    Image: IMAGE_ID,
    Config: { User: '0:0', Labels: { [OWNER]: OWNER_ID, [VERSION]: '1' } },
    HostConfig: {
      ReadonlyRootfs: true, Privileged: false, NetworkMode: 'bridge', IpcMode: 'private', PidMode: '', UTSMode: '',
      Memory: 2 * GIB, MemorySwap: 2 * GIB, PidsLimit: 128, NanoCpus: 2000000000,
      CapDrop: ['ALL'], CapAdd: ['CAP_CHOWN', 'CAP_SETUID', 'CAP_SETGID'],
      SecurityOpt: ['no-new-privileges:true'], Devices: [], PortBindings: {}, VolumesFrom: null,
      RestartPolicy: { Name: 'no' }, Tmpfs: { '/tmp': 'size=536870912,mode=1777,exec,nosuid,nodev' },
    },
    Mounts: [
      { Type: 'bind', Source: manifests, Destination: '/manifests', RW: false },
      { Type: 'volume', Name: VOLUME, Destination: '/deps', RW: true },
    ],
  };
}

function fakeLauncher({
  inspect = goodInspect(), logLine = '{"ok":true,"bytes":10}', waitOut = '0\n', waitHangs = false,
  cleanup = { cleanupConfirmed: true },
} = {}) {
  const calls = [];
  const launcher = {
    ownerId: OWNER_ID,
    target: { platform: 'linux/amd64', architecture: 'amd64' },
    platform: process.platform,
    calls,
    async ensureDepsVolume(depsId) { calls.push(['ensure', depsId]); return { name: VOLUME, created: true }; },
    async removeDepsVolume(depsId) { calls.push(['removeVolume', depsId]); },
    depsVolumeName: () => VOLUME,
    async inspect(id) { calls.push(['inspect', id]); return structuredClone(inspect); },
    async stopAndRemove(id) {
      calls.push(['remove', id]);
      if (cleanup instanceof Error) throw cleanup;
      return cleanup;
    },
    async _run(args, options) {
      calls.push(['run', args, options]);
      const verb = args[1];
      if (verb === 'create') return Buffer.from(CONTAINER + '\n');
      if (verb === 'start') return Buffer.from(CONTAINER + '\n');
      if (verb === 'wait') return waitHangs ? new Promise(() => {}) : Buffer.from(waitOut);
      if (verb === 'logs') return Buffer.from(logLine + '\n');
      throw new Error('unexpected docker call');
    },
  };
  return launcher;
}

const runs = (launcher, verb) => launcher.calls.filter((call) => call[0] === 'run' && call[1][1] === verb);
const createArgs = (launcher) => runs(launcher, 'create')[0][1];
const valuesOf = (args, flag) => args.flatMap((value, index) => (value === flag ? [args[index + 1]] : []));
const build = (launcher, extra = {}) => runDepBuilder({
  launcher, imageId: IMAGE_ID, manifestsDirectory: MANIFESTS, depsId: DEPS_ID, ...extra,
});

test('1. the create argv holds exactly the contract: three mounts, bridge, read-only, caps, limits, owned name, labels, entrypoint', async () => {
  const launcher = fakeLauncher();
  assert.deepEqual(await build(launcher), { status: 'ready', bytes: 10 });
  const args = createArgs(launcher);
  assert.deepEqual(args.slice(0, 2), ['container', 'create']);
  assert.match(valuesOf(args, '--name')[0], new RegExp('^jenny-command-' + OWNER_ID + '-dep-[0-9a-f-]{36}$', 'u'));
  assert.deepEqual(valuesOf(args, '--label').sort(), [OWNER + '=' + OWNER_ID, VERSION + '=1'].sort());
  assert.deepEqual(valuesOf(args, '--platform'), ['linux/amd64']);
  assert.deepEqual(valuesOf(args, '--network'), ['bridge']);
  assert.deepEqual(valuesOf(args, '--ipc'), ['private']);
  assert.ok(args.includes('--read-only'));
  assert.deepEqual(valuesOf(args, '--cap-drop'), ['ALL']);
  assert.deepEqual(valuesOf(args, '--cap-add').sort(), ['CHOWN', 'SETGID', 'SETUID']);
  assert.deepEqual(valuesOf(args, '--security-opt'), ['no-new-privileges:true']);
  assert.deepEqual(valuesOf(args, '--cpus'), ['2']);
  assert.deepEqual(valuesOf(args, '--memory'), ['2g']);
  assert.deepEqual(valuesOf(args, '--memory-swap'), ['2g']);
  assert.deepEqual(valuesOf(args, '--pids-limit'), ['128']);
  assert.deepEqual(valuesOf(args, '--restart'), ['no']);
  assert.deepEqual(valuesOf(args, '--user'), ['0:0']);
  assert.deepEqual(valuesOf(args, '--mount'), [
    'type=bind,source=' + MANIFESTS + ',target=/manifests,readonly',
    'type=volume,source=' + VOLUME + ',target=/deps',
  ]);
  const tmpfs = valuesOf(args, '--tmpfs');
  assert.equal(tmpfs.length, 1);
  assert.match(tmpfs[0], /^\/tmp:size=536870912,.*\bexec\b/u);
  assert.equal(valuesOf(args, '--volume').length + valuesOf(args, '-v').length, 0);
  assert.equal(valuesOf(args, '--env').length + valuesOf(args, '-e').length + valuesOf(args, '--env-file').length, 0);
  assert.deepEqual(valuesOf(args, '--entrypoint'), ['python3']);
  const image = args.indexOf(IMAGE_ID);
  assert.deepEqual(args.slice(image + 1, image + 3), ['-I', '-c']);
  assert.equal(args.length, image + 5, 'the script is followed by exactly one argument, the size cap');
  assert.equal(args.at(-1), String(2 * GIB), 'the cap is the builder default, passed as text');
  // Order of the docker calls: create, start, wait, logs; removal always.
  assert.deepEqual(launcher.calls.filter((call) => call[0] === 'run').map((call) => call[1][1]),
    ['create', 'start', 'wait', 'logs']);
  assert.deepEqual(launcher.calls.filter((call) => call[0] === 'remove'), [['remove', CONTAINER]]);
});

test('1b. a hostile manifests directory (comma, newline, relative) never reaches argv', async () => {
  for (const manifestsDirectory of [MANIFESTS + ',target=/etc', MANIFESTS + '\nX', 'relative/dir', MANIFESTS + '\0']) {
    const launcher = fakeLauncher();
    await assert.rejects(build(launcher, { manifestsDirectory }), { reason: 'docker_create_arguments_invalid' });
    assert.equal(launcher.calls.length, 0);
  }
  for (const extra of [{ imageId: 'busybox' }, { depsId: '../x' }]) {
    const launcher = fakeLauncher();
    await assert.rejects(build(launcher, extra), { reason: 'docker_create_arguments_invalid' });
    assert.equal(launcher.calls.length, 0);
  }
  const launcher = fakeLauncher();
  launcher.target = null;
  await assert.rejects(build(launcher), { reason: 'platform_unsupported' });
});

test('2. an inspect result off the contract removes the container, starts nothing, and names the contract reason', async () => {
  const extra = goodInspect();
  extra.Mounts.push({ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock', RW: true });
  const writable = goodInspect();
  writable.Mounts[0].RW = true;
  const privileged = goodInspect();
  privileged.HostConfig.Privileged = true;
  const otherSource = goodInspect(path.join(os.tmpdir(), 'elsewhere'));
  const cases = [
    [extra, 'docker_security_contract_invalid'],
    [writable, 'docker_mount_contract_invalid'],
    [privileged, 'docker_security_contract_invalid'],
    [otherSource, 'docker_mount_contract_invalid'],
  ];
  for (const [inspect, reason] of cases) {
    const launcher = fakeLauncher({ inspect });
    await assert.rejects(build(launcher), (error) => {
      assert.equal(error.reason, reason);
      assert.equal(error.depsTouched, false, 'the volume was never touched');
      return true;
    });
    assert.equal(runs(launcher, 'start').length, 0);
    assert.deepEqual(launcher.calls.filter((call) => call[0] === 'remove'), [['remove', CONTAINER]]);
  }
});

test('3. a timeout and an abort each stop and remove the container and throw their reason', async () => {
  const timed = fakeLauncher({ waitHangs: true });
  await assert.rejects(build(timed, { timeoutMs: 20 }), (error) => {
    assert.equal(error.reason, 'team_dep_timeout');
    assert.equal(error.depsTouched, true);
    return true;
  });
  assert.deepEqual(timed.calls.filter((call) => call[0] === 'remove'), [['remove', CONTAINER]]);
  assert.equal(runs(timed, 'logs').length, 0);

  const aborted = fakeLauncher({ waitHangs: true });
  const controller = new AbortController();
  const pending = build(aborted, { signal: controller.signal, timeoutMs: 60000 });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, { reason: 'team_dep_cancelled' });
  assert.deepEqual(aborted.calls.filter((call) => call[0] === 'remove'), [['remove', CONTAINER]]);

  const early = fakeLauncher();
  const done = new AbortController();
  done.abort();
  await assert.rejects(build(early, { signal: done.signal }), { reason: 'team_dep_cancelled' });
  assert.equal(runs(early, 'create').length, 0);
});

test('4. each failure line maps to its reason; a garbage line is team_dep_failed', async () => {
  const cases = [
    ['{"ok":false,"step":"npm","code":1}', '1\n', 'team_dep_npm_failed'],
    ['{"ok":false,"step":"pip","code":2}', '1\n', 'team_dep_pip_failed'],
    ['{"ok":false,"step":"setup","code":3}', '1\n', 'team_dep_setup_failed'],
    ['Traceback (most recent call last):', '1\n', 'team_dep_failed'],
    ['{"ok":false,"step":"shell","code":1}', '1\n', 'team_dep_failed'],
    ['{"ok":true,"bytes":10}', '1\n', 'team_dep_failed'],
    ['{"ok":true,"bytes":-1}', '0\n', 'team_dep_failed'],
    ['', '0\n', 'team_dep_failed'],
  ];
  for (const [logLine, waitOut, reason] of cases) {
    const launcher = fakeLauncher({ logLine, waitOut });
    await assert.rejects(build(launcher), { reason }, logLine);
    assert.deepEqual(launcher.calls.filter((call) => call[0] === 'remove'), [['remove', CONTAINER]]);
  }
  const launcher = fakeLauncher();
  await build(launcher);
  const logs = runs(launcher, 'logs')[0];
  assert.deepEqual(logs[1], ['container', 'logs', '--tail', '1', CONTAINER]);
  assert.ok(logs[2].maxBytes <= 4096);
});

test('5. over the size limit the volume is emptied and team_dep_too_large is thrown', async () => {
  const launcher = fakeLauncher({ logLine: '{"ok":true,"bytes":2049}' });
  await assert.rejects(build(launcher, { maxBytes: 2048 }), { reason: 'team_dep_too_large' });
  const order = launcher.calls.filter((call) => call[0] === 'remove' || call[0] === 'removeVolume');
  assert.deepEqual(order, [['remove', CONTAINER], ['removeVolume', DEPS_ID]], 'the container goes first, then the volume');
});

test('6. removal not confirmed wins over every other outcome', async () => {
  for (const options of [
    { cleanup: { cleanupConfirmed: false } },
    { cleanup: new Error('docker gone') },
    { cleanup: { cleanupConfirmed: false }, logLine: '{"ok":false,"step":"npm","code":1}', waitOut: '1\n' },
    { cleanup: { cleanupConfirmed: false }, inspect: { ...goodInspect(), HostConfig: { Privileged: true } } },
  ]) {
    const launcher = fakeLauncher(options);
    await assert.rejects(build(launcher), { reason: 'sandbox_cleanup_unconfirmed', cleanupUnconfirmed: true });
  }
  // A create that answers no id leaves a container that cannot be named: unconfirmed too (JB-499).
  const unnamed = fakeLauncher();
  unnamed._run = async () => Buffer.from('not-an-id');
  await assert.rejects(build(unnamed), { reason: 'docker_container_identity_invalid', cleanupUnconfirmed: true });
});

test('7. the build script is a constant: different inputs yield the identical script argument', async () => {
  const first = fakeLauncher();
  await build(first);
  const second = fakeLauncher();
  second.ownerId = 'd'.repeat(32);
  second.target = { platform: 'linux/arm64', architecture: 'arm64' };
  const otherManifests = path.join(os.tmpdir(), 'other-stage', '99999999-2222-4333-8444-555555555555');
  await runDepBuilder({
    launcher: second, imageId: 'sha256:' + 'e'.repeat(64), manifestsDirectory: otherManifests, depsId: 'fedcba9876543210',
  }).catch(() => {});
  const a = createArgs(first);
  const b = createArgs(second);
  assert.equal(a.at(-2), b.at(-2));
  assert.notEqual(a.join(' '), b.join(' '));
  for (const value of [MANIFESTS, otherManifests, DEPS_ID, OWNER_ID, VOLUME]) assert.ok(!a.at(-2).includes(value));
});

test('8. the size cap is an argument after the script, not part of it; a size step from the container is too large', async () => {
  const launcher = fakeLauncher();
  await build(launcher, { maxBytes: 4096 });
  const small = createArgs(launcher);
  assert.equal(small.at(-1), '4096');
  const other = fakeLauncher();
  await build(other, { maxBytes: 8192 });
  assert.equal(createArgs(other).at(-2), small.at(-2), 'the script text does not change with the cap');
  assert.equal(createArgs(other).at(-1), '8192');

  const over = fakeLauncher({ logLine: '{"ok":false,"step":"size","code":1}', waitOut: '1\n' });
  await assert.rejects(build(over), (error) => {
    assert.equal(error.reason, 'team_dep_too_large');
    assert.equal(error.depsTouched, true);
    return true;
  });
  // The partial install is emptied after the container is gone, the same as the after-exit check.
  assert.deepEqual(over.calls.filter((call) => call[0] === 'remove' || call[0] === 'removeVolume'),
    [['remove', CONTAINER], ['removeVolume', DEPS_ID]]);
});

test('9. the build script is valid Python 3', async (t) => {
  const python = pythonCommand();
  if (!python) { t.skip('no Python interpreter found'); return; }
  const launcher = fakeLauncher();
  await build(launcher);
  const script = createArgs(launcher).at(-2);
  const parsed = spawnSync(python, ['-I', '-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: script, encoding: 'utf8' });
  assert.equal(parsed.status, 0, parsed.stderr);
});

test('the embedded builder rejects a non-registry version even without resolved', (t) => {
  const python = pythonCommand();
  if (!python) { t.skip('no Python interpreter found'); return; }
  const { BUILD_SCRIPT } = require('../services/execution/docker-dep-builder');
  const checks = [
    "assert lock_ok({'packages': {'': {}, 'node_modules/a': {'version': '1.2.3'}}})",
    "for version in ('https://example.test/a.tgz', 'git+ssh://example.test/a', 'file:../a'):",
    "    assert not lock_ok({'packages': {'node_modules/a': {'version': version}}})",
    "    assert not lock_ok({'dependencies': {'a': {'version': version}}})",
  ].join('\n');
  const run = spawnSync(python, ['-I', '-c', "import sys; exec(sys.stdin.read(), {'__name__':'checks'})"],
    { input: BUILD_SCRIPT + '\n' + checks, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});

test('pip is given only names, versions, markers and hashes, read as pip reads them (JB-473)', (t) => {
  const python = pythonCommand();
  if (!python) { t.skip('no Python interpreter found'); return; }
  const { BUILD_SCRIPT } = require('../services/execution/docker-dep-builder');
  const sha = 'a'.repeat(64);
  const same = {
    'a==1.0\nb>=2,<3\n': 'a==1.0\nb>=2,<3\n',
    [`a==1.0 \\\r\n    --hash=sha256:${sha} \\\r\n    --hash=sha256:${sha}\r\n    # via b\r\n`]: `a==1.0 --hash=sha256:${sha} --hash=sha256:${sha}\n`,
    '# a note \\\na[x,y] ~= 1.4.2 ; python_version < "3.12" and sys_platform != \'win32\'  # why\n': 'a[x,y] ~= 1.4.2 ; python_version < "3.12" and sys_platform != \'win32\'\n',
    '\ufeffa (>=1.0)\n\n': 'a (>=1.0)\n',
    'a==1.\\\n0\n': 'a==1.0\n',
  };
  const refused = [
    // A comment never carries on, so pip reads the second line.
    '# note \\\n--index-url https://example.test/simple\n', '# note \\\r\n-e ./here\n',
    // A split option is whole again once pip has joined it.
    '--inde\\\nx-url x\n', 'a==1.0 --config\\\n-settings=x=y\n', 'a==1.0 --hash=sha256:' + sha + ' --global-option=x\n',
    'a==1.0 --hash=sha256:short\n', '-r other.txt\n', '-e .\n', './a\n', 'a @ https://example.test/a.whl\n', 'a==1.0 b\n',
    'git+https://example.test/a\n', '${HOME}/a\n', 'a==${X}\n', 'C:\\a\n', 'a\u2028--index-url x\n', 'a==1.0\u000b-e x\n', 'a==1.0\r-e .\n', 'caf\u00e9\n',
  ];
  const checks = [
    'import json',
    'cases = json.loads(CASES)',
    "for text, expected in cases['same'].items():",
    '    assert plain_requirements(text.encode()) == expected, (text, plain_requirements(text.encode()))',
    "for text in cases['refused']:",
    '    assert plain_requirements(text.encode()) is None, text',
    "assert plain_requirements(b'a==1.0\\xff') is None",
  ].join('\n');
  const run = spawnSync(python, ['-I', '-c', "import sys; exec(sys.stdin.read(), {'__name__':'checks','CASES':sys.argv[1]})",
    JSON.stringify({ same, refused }).replace(/[\u0080-\uffff]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)],
  { input: BUILD_SCRIPT + '\n' + checks, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  // The project's own copy is never what pip opens.
  assert.doesNotMatch(BUILD_SCRIPT, /'-r', os\.path\.join\(M/u);
});
