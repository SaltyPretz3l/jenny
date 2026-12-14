'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { DockerLauncher, workerPlatform, DEPS, OWNER, VERSION } = require('../services/execution/docker-launcher');
const { DockerWorkerTransport } = require('../services/execution/docker-worker-transport');
const { encodeEnvelope, decodeEnvelope, decodeOutputChunks } = require('../services/execution/worker-protocol');

const OWNER_ID = 'a'.repeat(32);
const IMAGE_ID = 'sha256:' + 'b'.repeat(64);
const CONTAINER_ID = 'c'.repeat(64);
const KEY = Buffer.alloc(32, 7);
const INCARNATION = '11111111-1111-4111-8111-111111111111';
const JOB_ID = '22222222-2222-4222-8222-222222222222';
const ENDPOINT = 'unix:///var/run/docker.sock';

test('Docker command rejection retains its producer until the close event', async () => {
  let child;
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux',
    spawnImpl: () => {
      child = fakeChild({ error: 'ENOENT' });
      return child;
    } });
  await assert.rejects(launcher._run(['context', 'inspect'], { endpoint: false }), /docker_missing/);
  assert.equal(launcher.hasPendingCommands(), true);
  child.emit('close', -1);
  assert.equal(launcher.hasPendingCommands(), false);
});

test('owned container cleanup is idempotent only after exact daemon absence is observed', async () => {
  const calls = [];
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux',
    spawnImpl: (_command, args) => {
      calls.push(args);
      return fakeChild({ stdout: '' });
    } });
  launcher.endpoint = ENDPOINT;
  assert.deepEqual(await launcher.stopAndRemove(CONTAINER_ID), { cleanupConfirmed: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(2), ['container', 'ls', '-a', '--no-trunc',
    '--filter', 'id=' + CONTAINER_ID, '--format', '{{.ID}}']);
});

function fakeChild({ stdout = null, code = 0, error = null } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.killed = false;
  child.kill = () => { child.killed = true; };
  queueMicrotask(() => {
    if (error) child.emit('error', Object.assign(new Error(error), { code: error }));
    else {
      if (stdout !== null) child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', code);
    }
  });
  return child;
}

function inspectValue(snapshotDirectory = path.resolve('snapshot')) {
  return {
    Id: CONTAINER_ID,
    Name: '/jenny-command-' + OWNER_ID + '-run',
    Image: IMAGE_ID,
    Config: { User: '0:10003', Labels: { [OWNER]: OWNER_ID, [VERSION]: '1' } },
    HostConfig: {
      ReadonlyRootfs: true, Privileged: false, NetworkMode: 'none', IpcMode: 'private', PidMode: '', UTSMode: '',
      Memory: 2147483648, MemorySwap: 2147483648, PidsLimit: 128, NanoCpus: 2000000000,
      CapDrop: ['ALL'], CapAdd: ['SETUID', 'SETGID'], SecurityOpt: ['no-new-privileges:true'],
      Devices: [], PortBindings: {},
    },
    Mounts: [
      { Type: 'volume', Name: 'jenny-command-' + OWNER_ID, Destination: '/run/jenny-worker', RW: true },
      { Type: 'bind', Source: snapshotDirectory, Destination: '/inputs', RW: false },
      { Type: 'tmpfs', Destination: '/workspace', RW: true },
      { Type: 'tmpfs', Destination: '/tmp', RW: true },
    ],
    State: { Running: false, Restarting: false, Pid: 0, StartedAt: 'before' },
  };
}

function statusResponse(request, { incarnation = INCARNATION, phase = 'ready', jobId = null, previousResult = null } = {}) {
  return {
    schema_version: 1, request_id: request.request_id, ok: true, incarnation,
    phase, job_id: jobId, previous_result: previousResult,
  };
}

function result({ incarnation = INCARNATION, jobId = JOB_ID, status = 'completed' } = {}) {
  return {
    schema_version: 1, incarnation, job_id: jobId, status, exit_code: status === 'completed' ? 0 : null,
    stdout: '', stderr: '', output_truncated: false, reason: status === 'completed' ? null : status,
  };
}

function transportFixture(responseFactory) {
  const calls = [];
  const launcher = {
    calls,
    async verify() {
      calls.push(['verify']);
      return { State: { Running: true, Restarting: false, StartedAt: 'start-1' } };
    },
    async relay(_id, operation, input) {
      calls.push([operation, input]);
      if (operation === 'bootstrap') return Buffer.from(KEY);
      const request = decodeEnvelope(input.toString('utf8').trimEnd(), KEY);
      const response = await responseFactory(request);
      return Buffer.isBuffer(response) ? response : Buffer.from(encodeEnvelope(response, KEY, { response: true }));
    },
  };
  return { launcher, calls, transport: new DockerWorkerTransport({ launcher, containerId: CONTAINER_ID, imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') }) };
}

test('Docker worker transport rejects forged and stale responses', async () => {
  const forged = transportFixture(async (request) => {
    const valid = encodeEnvelope(statusResponse(request), KEY, { response: true });
    const envelope = JSON.parse(valid);
    envelope.mac = (envelope.mac[0] === '0' ? '1' : '0') + envelope.mac.slice(1);
    return Buffer.from(JSON.stringify(envelope) + '\n');
  });
  await assert.rejects(forged.transport.request('status'), (error) => error.reason === 'worker_authentication_failed');

  const stale = transportFixture(async (request) => {
    const response = statusResponse(request);
    response.request_id = '33333333-3333-4333-8333-333333333333';
    return response;
  });
  await assert.rejects(stale.transport.request('status'), (error) => error.reason === 'worker_response_invalid');
});

test('Docker worker transport relays an output pull and validates its response', async () => {
  const output = (request, changes = {}) => ({ schema_version: 1, request_id: request.request_id, ok: true,
    job_id: request.job_id, next_seq: request.after_seq + 1, done: false,
    chunks: [{ seq: request.after_seq + 1, stream: 'stdout', data_b64: Buffer.from('live').toString('base64') }], ...changes });
  const fields = { incarnation: INCARNATION, job_id: JOB_ID, after_seq: 4 };
  const good = transportFixture(async (request) => output(request));
  const reply = await good.transport.request('output', fields);
  assert.deepEqual(decodeOutputChunks(reply).map((chunk) => [chunk.seq, chunk.bytes.toString('utf8')]), [[5, 'live']]);
  assert.deepEqual(good.calls.filter((call) => call[0] === 'request').length, 1);
  for (const changes of [{ next_seq: 9 }, { job_id: INCARNATION }, { unknown: true }]) {
    const bad = transportFixture(async (request) => output(request, changes));
    await assert.rejects(bad.transport.request('output', fields), (error) => error.reason === 'worker_output_invalid');
  }
  const stale = transportFixture(async (request) => ({ schema_version: 1, request_id: request.request_id,
    ok: false, error: 'stale_incarnation' }));
  await assert.rejects(stale.transport.request('output', fields), (error) => error.reason === 'stale_incarnation');
});

test('Docker worker transport detects a previous result from the same container incarnation', async () => {
  const setup = transportFixture(async (request) => {
    if (request.operation === 'submit') return { schema_version: 1, request_id: request.request_id, ok: true, accepted: true };
    if (request.operation === 'status' && setup.transport.submittedStartedAt) {
      return statusResponse(request, {
        incarnation: '44444444-4444-4444-8444-444444444444',
        previousResult: result({ incarnation: INCARNATION }),
      });
    }
    return statusResponse(request);
  });
  const submit = await setup.transport.request('submit', { incarnation: INCARNATION, job_id: JOB_ID, command: 'echo ok', cwd: '.', timeout_seconds: 2 });
  assert.equal(submit.accepted, true);
  await assert.rejects(setup.transport.request('status'), (error) => error.reason === 'sandbox_cleanup_unconfirmed');
});

test('Docker launcher uses fixed, non-shell container argv and rejects unsafe inputs', async (t) => {
  const calls = [];
  const snapshotDirectory = path.resolve('snapshot');
  const launcher = new DockerLauncher({
    ownerId: OWNER_ID,
    platform: 'linux',
    env: { PATH: 'safe' },
    spawnImpl: (_command, args, options) => {
      calls.push({ command: _command, args, options });
      if (args.includes('container') && args.includes('create')) return fakeChild({ stdout: CONTAINER_ID + '\n' });
      if (args.includes('container') && args.includes('inspect')) return fakeChild({ stdout: JSON.stringify([inspectValue(snapshotDirectory)]) });
      if (args.includes('container') && args.includes('start')) return fakeChild({ stdout: '' });
      return fakeChild({ stdout: '' });
    },
  });
  launcher.endpoint = ENDPOINT;
  launcher.target = workerPlatform('x86_64');
  t.after(() => calls.splice(0));
  const created = await launcher.create({ imageId: IMAGE_ID, snapshotDirectory });
  assert.equal(created, CONTAINER_ID);
  const create = calls.find((call) => call.args.includes('container') && call.args.includes('create'));
  assert.equal(create.command, 'docker');
  assert.equal(create.options.shell, false);
  assert.equal(create.options.windowsHide, true);
  assert.deepEqual(create.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(create.args.includes('--privileged'), false);
  assert.equal(create.args.includes('--network') && create.args[create.args.indexOf('--network') + 1], 'none');
  assert.equal(create.args.includes('--read-only'), true);
  assert.equal(create.args.includes('--cap-drop') && create.args[create.args.indexOf('--cap-drop') + 1], 'ALL');
  assert.equal(create.args.includes('--user') && create.args[create.args.indexOf('--user') + 1], '0:10003');
  assert.equal(create.args.includes('--platform') && create.args[create.args.indexOf('--platform') + 1], 'linux/amd64');
  assert.equal(create.args.at(-2), '-c');
  assert.match(create.args.at(-1), /server\.worker\.supervisor/u);
  // Per-run containers skip the hosted worker's 10 s readiness delay.
  assert.match(create.args.at(-1), /main\(ready_delay=0\.0\)$/u);
  assert.equal(create.args.includes('tcp://127.0.0.1:2375'), false);
  await assert.rejects(launcher.create({ imageId: 'latest', snapshotDirectory }), /docker_create_arguments_invalid/u);
  await assert.rejects(launcher.create({ imageId: IMAGE_ID, snapshotDirectory: 'relative' }), /docker_create_arguments_invalid/u);
  await assert.rejects(launcher.create({ imageId: IMAGE_ID, snapshotDirectory: snapshotDirectory + ',evil' }), /docker_create_arguments_invalid/u);
});

const DIGEST = 'd'.repeat(64);

// A fake daemon that answers the detect and build commands for one architecture and records the argv.
function daemon({ architecture, imageArchitecture, calls }) {
  return new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux', env: { PATH: 'safe' },
    spawnImpl: (_command, args) => {
      calls.push(args);
      const has = (...words) => words.every((word) => args.includes(word));
      if (has('context', 'inspect')) return fakeChild({ stdout: JSON.stringify([{ Endpoints: { docker: { Host: ENDPOINT } } }]) });
      if (has('info')) return fakeChild({ stdout: JSON.stringify({ OSType: 'linux', CgroupVersion: '2', Architecture: architecture }) });
      if (has('image', 'ls')) return fakeChild({ stdout: '' });
      if (has('image', 'inspect')) {
        const byTag = args.at(-1).startsWith('jenny-command-worker:');
        return fakeChild({ stdout: JSON.stringify([byTag ? { Id: IMAGE_ID } : {
          Id: IMAGE_ID, Os: 'linux', Architecture: imageArchitecture,
          Config: { Labels: { 'com.jenny.command.context': DIGEST } },
        }]) });
      }
      if (has('container', 'create')) return fakeChild({ stdout: CONTAINER_ID + '\n' });
      if (has('container', 'inspect')) return fakeChild({ stdout: JSON.stringify([inspectValue()]) });
      return fakeChild({ stdout: '' });
    } });
}
const platformOf = (args) => args[args.indexOf('--platform') + 1];

test('workerPlatform maps the daemon architecture names and refuses the rest', () => {
  assert.deepEqual(workerPlatform('x86_64'), { platform: 'linux/amd64', architecture: 'amd64' });
  assert.deepEqual(workerPlatform('amd64'), { platform: 'linux/amd64', architecture: 'amd64' });
  assert.deepEqual(workerPlatform('aarch64'), { platform: 'linux/arm64', architecture: 'arm64' });
  assert.deepEqual(workerPlatform('arm64'), { platform: 'linux/arm64', architecture: 'arm64' });
  for (const value of ['s390x', '', undefined, null, 'X86_64', 'linux/amd64']) assert.equal(workerPlatform(value), null);
});

test('an x64 daemon builds and creates for linux/amd64 and checks an amd64 image', async () => {
  const calls = [];
  const launcher = daemon({ architecture: 'x86_64', imageArchitecture: 'amd64', calls });
  await launcher.detect();
  assert.equal(await launcher.build('context', DIGEST), IMAGE_ID);
  const build = calls.find((args) => args.includes('build'));
  assert.deepEqual(build.slice(2, 7), ['build', '--platform', 'linux/amd64', '--label', 'com.jenny.command.context=' + DIGEST]);
  // Row 145 E1: the tag is keyed by platform, so a daemon that changed architecture builds its own image.
  assert.equal(build[build.indexOf('--tag') + 1], 'jenny-command-worker:' + DIGEST + '-amd64');
  assert.equal(calls.find((args) => args.includes('ls') && args.includes('image')).at(-1), 'jenny-command-worker:' + DIGEST + '-amd64');
  await launcher.create({ imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') });
  assert.equal(platformOf(calls.find((args) => args.includes('create'))), 'linux/amd64');
});

test('an arm64 daemon builds and creates for linux/arm64 and checks an arm64 image', async () => {
  const calls = [];
  const launcher = daemon({ architecture: 'aarch64', imageArchitecture: 'arm64', calls });
  await launcher.detect();
  assert.equal(await launcher.build('context', DIGEST), IMAGE_ID);
  assert.equal(platformOf(calls.find((args) => args.includes('build'))), 'linux/arm64');
  const build = calls.find((args) => args.includes('build'));
  assert.equal(build[build.indexOf('--tag') + 1], 'jenny-command-worker:' + DIGEST + '-arm64');
  await launcher.create({ imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') });
  assert.equal(platformOf(calls.find((args) => args.includes('create'))), 'linux/arm64');
});

test('a built image of the other architecture fails the identity check in both directions', async () => {
  for (const [architecture, imageArchitecture] of [['aarch64', 'amd64'], ['x86_64', 'arm64']]) {
    const launcher = daemon({ architecture, imageArchitecture, calls: [] });
    await launcher.detect();
    await assert.rejects(launcher.build('context', DIGEST), (error) => error.reason === 'image_identity_invalid');
  }
});

test('an unmapped daemon architecture fails closed before any build or create is spawned', async () => {
  for (const architecture of ['s390x', '', undefined]) {
    const calls = [];
    const launcher = daemon({ architecture, imageArchitecture: 'amd64', calls });
    await assert.rejects(launcher.detect(), (error) => error.reason === 'platform_unsupported', String(architecture));
    await assert.rejects(launcher.build('context', DIGEST), (error) => error.reason === 'platform_unsupported');
    await assert.rejects(launcher.create({ imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') }),
      (error) => error.reason === 'platform_unsupported');
    assert.equal(calls.some((args) => args.includes('build') || args.includes('create')), false);
  }
});

test('Docker launcher reports missing Docker without an alternate process path', async () => {
  const calls = [];
  const launcher = new DockerLauncher({
    ownerId: OWNER_ID,
    platform: 'linux',
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return fakeChild({ error: 'ENOENT' });
    },
  });
  await assert.rejects(launcher.detect(), (error) => error.reason === 'docker_missing');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'docker');
  assert.equal(calls[0].options.shell, false);
});

test('Docker launcher verifies the security contract before accepting a container', async () => {
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux' });
  launcher.endpoint = ENDPOINT;
  launcher.inspect = async () => ({
    ...inspectValue(path.resolve('snapshot')),
    HostConfig: { ...inspectValue(path.resolve('snapshot')).HostConfig, ReadonlyRootfs: false },
  });
  await assert.rejects(launcher.verify(CONTAINER_ID, { imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') }), /docker_security_contract_invalid/u);

  launcher.inspect = async () => ({
    ...inspectValue(path.resolve('snapshot')),
    HostConfig: { ...inspectValue(path.resolve('snapshot')).HostConfig, NetworkMode: 'bridge' },
  });
  await assert.rejects(launcher.verify(CONTAINER_ID, { imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') }), /docker_security_contract_invalid/u);
});

test('Docker Desktop bind inspection resolves only the exact staging source', () => {
 const { validBindSource } = require('../services/execution/docker-launcher');
 assert.equal(validBindSource('/run/desktop/mnt/host/c/Users/test/stage', 'C:/Users/test/stage', 'win32'), true);
 assert.equal(validBindSource('/run/desktop/mnt/host/c/Users/test/live', 'C:/Users/test/stage', 'win32'), false);
 assert.equal(validBindSource('/host_mnt/Users/test/stage', '/Users/test/stage', 'darwin'), true);
 assert.equal(validBindSource('/workspace', '/stage', 'linux'), false);
});

// Row 106: synced layout argv and the mode-exact verify.
const MIRROR_ID = 'd'.repeat(16);
function syncedInspect(snapshotDirectory, outboxDirectory, overrides = {}) {
  const value = inspectValue(snapshotDirectory);
  value.Mounts = [
    value.Mounts[0], value.Mounts[1],
    { Type: 'volume', Name: 'jenny-mirror-' + OWNER_ID + '-' + MIRROR_ID, Destination: '/workspace', RW: true, ...overrides.workspace },
    { Type: 'bind', Source: outboxDirectory, Destination: '/run/jenny-sync/outbox', RW: true, ...overrides.outbox },
    { Type: 'tmpfs', Destination: '/tmp', RW: true },
  ].filter((mount) => !mount.drop);
  return value;
}

test('synced layout mounts the mirror volume and the outbox and never a /workspace tmpfs', async () => {
  const calls = [];
  const snapshotDirectory = path.resolve('snapshot');
  const outboxDirectory = path.resolve('outbox');
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux', env: { PATH: 'safe' },
    spawnImpl: (_command, args) => {
      calls.push(args);
      if (args.includes('create')) return fakeChild({ stdout: CONTAINER_ID + '\n' });
      if (args.includes('inspect')) return fakeChild({ stdout: JSON.stringify([syncedInspect(snapshotDirectory, outboxDirectory)]) });
      return fakeChild({ stdout: '' });
    } });
  launcher.endpoint = ENDPOINT;
  launcher.target = workerPlatform('x86_64');
  const mirror = { mirrorId: MIRROR_ID, volume: launcher.mirrorVolumeName(MIRROR_ID), outboxDirectory };
  assert.equal(await launcher.create({ imageId: IMAGE_ID, snapshotDirectory, mirror }), CONTAINER_ID);
  const create = calls.find((args) => args.includes('create'));
  assert.ok(create.includes('type=volume,source=jenny-mirror-' + OWNER_ID + '-' + MIRROR_ID + ',target=/workspace'));
  assert.ok(create.includes('type=bind,source=' + outboxDirectory + ',target=/run/jenny-sync/outbox'));
  assert.equal(create.some((arg) => arg.startsWith('/workspace:')), false);
  assert.ok(create.includes('type=bind,source=' + snapshotDirectory + ',target=/inputs,readonly'));
  assert.equal(create[create.indexOf('--network') + 1], 'none');
  await assert.rejects(launcher.create({ imageId: IMAGE_ID, snapshotDirectory, mirror: { ...mirror, volume: 'jenny-command-' + OWNER_ID } }),
    /docker_create_arguments_invalid/u);
  await assert.rejects(launcher.create({ imageId: IMAGE_ID, snapshotDirectory, mirror: { ...mirror, outboxDirectory: outboxDirectory + ',x' } }),
    /docker_create_arguments_invalid/u);
  assert.throws(() => launcher.mirrorVolumeName('../x'), /docker_mirror_identity_invalid/u);
});

test('verify is mode-exact: a synced container never passes as copy and drifted mounts fail', async () => {
  const snapshotDirectory = path.resolve('snapshot');
  const outboxDirectory = path.resolve('outbox');
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux' });
  launcher.endpoint = ENDPOINT;
  const mirror = { mirrorId: MIRROR_ID, volume: launcher.mirrorVolumeName(MIRROR_ID), outboxDirectory };
  const check = (value, options) => { launcher.inspect = async () => value; return launcher.verify(CONTAINER_ID, { imageId: IMAGE_ID, snapshotDirectory, ...options }); };
  await check(syncedInspect(snapshotDirectory, outboxDirectory), { mirror });
  await check(inspectValue(snapshotDirectory), {});
  await assert.rejects(check(syncedInspect(snapshotDirectory, outboxDirectory), {}), /docker_security_contract_invalid/u);
  await assert.rejects(check(inspectValue(snapshotDirectory), { mirror }), /docker_security_contract_invalid/u);
  for (const overrides of [
    { workspace: { Name: 'jenny-mirror-' + OWNER_ID + '-' + 'e'.repeat(16) } },
    { workspace: { RW: false } },
    { workspace: { Type: 'bind', Source: path.resolve('live-folder') } },
    { outbox: { Source: path.resolve('elsewhere') } },
    { outbox: { RW: false } },
    { outbox: { Destination: '/outbox' } },
  ]) {
    await assert.rejects(check(syncedInspect(snapshotDirectory, outboxDirectory, overrides), { mirror }), /docker_mount_contract_invalid/u,
      JSON.stringify(overrides));
  }
});

test('mirror volumes carry owner, version and mirror labels and only owned names are listed', async () => {
  const calls = [];
  let listed = '';
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux',
    spawnImpl: (_command, args) => {
      calls.push(args);
      if (args.includes('inspect')) {
        return fakeChild({ stdout: JSON.stringify([{ Name: 'jenny-mirror-' + OWNER_ID + '-' + MIRROR_ID, Driver: 'local',
          Labels: { [OWNER]: OWNER_ID, [VERSION]: '1', 'com.jenny.command.mirror': MIRROR_ID } }]) });
      }
      if (args.includes('ls')) return fakeChild({ stdout: listed });
      return fakeChild({ stdout: '' });
    } });
  launcher.endpoint = ENDPOINT;
  assert.deepEqual(await launcher.ensureMirrorVolume(MIRROR_ID), { name: 'jenny-mirror-' + OWNER_ID + '-' + MIRROR_ID, created: true });
  const create = calls.find((args) => args.includes('create'));
  assert.ok(create.includes('com.jenny.command.mirror=' + MIRROR_ID));
  listed = 'jenny-mirror-' + OWNER_ID + '-' + MIRROR_ID + '\n';
  assert.deepEqual(await launcher.listMirrorVolumes(), [MIRROR_ID]);
  listed = 'someone-else\n';
  await assert.rejects(launcher.listMirrorVolumes(), /docker_owned_resource_limit/u);
});

// Row 145 E1: a team project's read-only dependencies volume at /deps.
const DEPS_ID = 'e'.repeat(16);
const DEPS_VOLUME = 'jenny-deps-' + OWNER_ID + '-' + DEPS_ID;
function depsLauncher({ mounts = null, volumes = '', inspectVolume = null } = {}) {
  const calls = [];
  const launcher = new DockerLauncher({ ownerId: OWNER_ID, platform: 'linux', env: { PATH: 'safe' },
    spawnImpl: (_command, args) => {
      calls.push(args);
      const has = (...words) => words.every((word) => args.includes(word));
      if (has('container', 'create')) return fakeChild({ stdout: CONTAINER_ID + '\n' });
      if (has('container', 'inspect')) {
        const value = inspectValue();
        if (mounts) value.Mounts = [...value.Mounts, ...mounts];
        return fakeChild({ stdout: JSON.stringify([value]) });
      }
      if (has('volume', 'ls')) return fakeChild({ stdout: args.some((arg) => arg.startsWith('name=')) ? volumes.split('\n')[0] : volumes });
      if (has('volume', 'inspect')) return fakeChild({ stdout: JSON.stringify([inspectVolume]) });
      return fakeChild({ stdout: '' });
    } });
  launcher.endpoint = ENDPOINT;
  launcher.target = workerPlatform('x86_64');
  return { launcher, calls };
}
const depsMount = (changes = {}) => ({ Type: 'volume', Name: DEPS_VOLUME, Destination: '/deps', RW: false, ...changes });
const createArgs = (calls) => calls.find((args) => args.includes('container') && args.includes('create'));

test('/deps is mounted read-only from the named volume, verified exactly, and absent without deps', async () => {
  const plain = depsLauncher();
  await plain.launcher.create({ imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot') });
  const withDeps = depsLauncher({ mounts: [depsMount()] });
  const deps = { depsId: DEPS_ID, volume: DEPS_VOLUME };
  assert.equal(await withDeps.launcher.create({ imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot'), deps }), CONTAINER_ID);
  const mount = 'type=volume,source=' + DEPS_VOLUME + ',target=/deps,readonly';
  const before = createArgs(plain.calls).filter((arg) => !/^jenny-command-a{32}-/u.test(arg));
  const after = createArgs(withDeps.calls).filter((arg) => !/^jenny-command-a{32}-/u.test(arg));
  assert.equal(before.some((arg) => arg.includes('/deps')), false, 'without deps the argv has no /deps');
  const at = after.indexOf(mount);
  assert.equal(after[at - 1], '--mount');
  assert.deepEqual([...after.slice(0, at - 1), ...after.slice(at + 1)], before, 'the deps mount is the only difference');
  for (const [mounts, given] of [[[depsMount({ RW: true })], deps], [[depsMount({ Name: 'jenny-deps-other' })], deps],
    [[depsMount({ Type: 'bind' })], deps], [[], deps], [[depsMount()], null], [[{ Type: 'tmpfs', Destination: '/deps', RW: true }], null]]) {
    await assert.rejects(depsLauncher({ mounts }).launcher.verify(CONTAINER_ID, { imageId: IMAGE_ID, deps: given }),
      /docker_(mount|security)_contract_invalid/u, JSON.stringify(mounts));
  }
  await assert.rejects(withDeps.launcher.create({ imageId: IMAGE_ID, snapshotDirectory: path.resolve('snapshot'),
    deps: { depsId: DEPS_ID, volume: 'jenny-mirror-x' } }), /docker_create_arguments_invalid/u);
});

test('dependency volumes: owner and deps labels, a bounded owned list, removal only of the matching volume', async () => {
  const volume = { Name: DEPS_VOLUME, Driver: 'local', Labels: { [OWNER]: OWNER_ID, [VERSION]: '1', [DEPS]: DEPS_ID } };
  const fresh = depsLauncher({ inspectVolume: volume });
  assert.deepEqual(await fresh.launcher.ensureDepsVolume(DEPS_ID), { name: DEPS_VOLUME, created: true });
  const create = fresh.calls.find((args) => args.includes('volume') && args.includes('create'));
  assert.deepEqual(create.slice(-7), ['--label', OWNER + '=' + OWNER_ID, '--label', VERSION + '=1', '--label', DEPS + '=' + DEPS_ID, DEPS_VOLUME]);
  await assert.rejects(depsLauncher({ inspectVolume: { ...volume, Labels: { ...volume.Labels, [DEPS]: 'f'.repeat(16) } } })
    .launcher.ensureDepsVolume(DEPS_ID), /docker_volume_identity_invalid/u);
  assert.throws(() => fresh.launcher.depsVolumeName('../x'), /docker_deps_identity_invalid/u);
  assert.deepEqual(await depsLauncher({ volumes: DEPS_VOLUME }).launcher.listDepsVolumes(), [DEPS_ID]);
  await assert.rejects(depsLauncher({ volumes: 'jenny-deps-' + 'b'.repeat(32) + '-' + DEPS_ID }).launcher.listDepsVolumes(),
    /docker_owned_resource_limit/u);
  const many = Array.from({ length: 65 }, (_, index) => 'jenny-deps-' + OWNER_ID + '-' + index.toString(16).padStart(16, '0')).join('\n');
  await assert.rejects(depsLauncher({ volumes: many }).launcher.listDepsVolumes(), /docker_owned_resource_limit/u);
  const removable = depsLauncher({ volumes: DEPS_VOLUME, inspectVolume: volume });
  await removable.launcher.removeDepsVolume(DEPS_ID);
  assert.deepEqual(removable.calls.at(-1).slice(2), ['volume', 'rm', DEPS_VOLUME]);
  const foreign = depsLauncher({ volumes: DEPS_VOLUME, inspectVolume: { ...volume, Labels: { [OWNER]: OWNER_ID } } });
  await assert.rejects(foreign.launcher.removeDepsVolume(DEPS_ID), /docker_deps_identity_invalid/u);
  assert.equal(foreign.calls.some((args) => args.includes('rm')), false);
  const absent = depsLauncher();
  await absent.launcher.removeDepsVolume(DEPS_ID);
  assert.equal(absent.calls.some((args) => args.includes('rm')), false, 'nothing to remove');
});