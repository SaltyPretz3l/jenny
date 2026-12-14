'use strict';

// Backup, restore and rollback probe for the hosted image's five state volumes
// (profile, workspace, config, secrets, staging). It only ever touches resources it
// generated itself, by their exact names, and it never mounts an owner profile, a
// real secret, the Docker socket or the worker control volume.
//
//   node scripts/packaging/probe-host-backup.js <image> [--plan]
//
// The markers are probe-owned text files, never credentials, so a backup tar made
// here holds nothing secret. --plan prints the docker commands without running them.
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/u; // never an option to docker
const ID_PATTERN = /^[0-9a-f]{8}$/u;
const HOSTED_USER = '10001:10001';
const STEP_TIMEOUT_MS = 120_000;
const MARKER_FILE = 'probe-marker.txt';
const SECOND_FILE = 'probe-second.txt';
// Mount points as the compose files and the Dockerfile define them.
const ROLES = [
  { role: 'profile', target: '/data', hostedReadonly: false },
  { role: 'workspace', target: '/workspaces/default', hostedReadonly: false },
  { role: 'config', target: '/etc/jenny', hostedReadonly: true },
  { role: 'secrets', target: '/run/jenny-secrets', hostedReadonly: true },
  { role: 'staging', target: '/run/jenny-staging', hostedReadonly: false },
];

function parseArgs(argv) {
  const flags = argv.filter((item) => item.startsWith('--'));
  const positional = argv.filter((item) => !item.startsWith('--'));
  if (flags.some((item) => item !== '--plan') || positional.length !== 1 || !IMAGE_PATTERN.test(positional[0])) {
    throw new Error('usage: probe-host-backup.js <image> [--plan]');
  }
  return { image: positional[0], plan: flags.includes('--plan') };
}

function generateNames(id = randomBytes(4).toString('hex')) {
  if (!ID_PATTERN.test(id)) throw new Error('probe id must be 8 lowercase hex characters');
  const prefix = `jenny-backup-probe-${id}`;
  return {
    id,
    volumes: Object.fromEntries(ROLES.map(({ role }) => [role, `${prefix}-${role}`])),
    backupVolume: `${prefix}-backup`,
    app: `${prefix}-app`,
    helper: (label) => `${prefix}-${label}`,
  };
}

const markerFor = (id, role, generation) => `jenny-backup-probe.${id}.${role}.${generation}`;

const volumeMount = (volume, target, readonly) => ['--mount', `type=volume,src=${volume},dst=${target}${readonly ? ',readonly' : ''}`];
const stateMounts = (names, readonlyFor) => ROLES.flatMap((item) => volumeMount(names.volumes[item.role], item.target, readonlyFor(item)));
const FENCE = ['--network', 'none', '--read-only', '--security-opt', 'no-new-privileges:true', '--pids-limit', '64', '--memory', '256m'];

// A short-lived container of the hosted image that runs one shell script.
function helperRun(names, image, label, { user, caps = [], mounts, script }) {
  return ['run', '--rm', '--name', names.helper(label), '--user', user, ...FENCE, '--cap-drop', 'ALL',
    ...caps.flatMap((cap) => ['--cap-add', cap]), ...mounts, '--entrypoint', 'sh', image, '-c', script];
}

function writeScript(names, generation, withSecond) {
  return ROLES.map(({ role, target }) => `printf '%s\\n' '${markerFor(names.id, role, generation)}' > ${target}/${MARKER_FILE}`
    + (withSecond ? ` && printf 'second change\\n' > ${target}/${SECOND_FILE}` : '')).join(' && ');
}

function observeScript() {
  return ROLES.map(({ role, target }) => `m=$(cat ${target}/${MARKER_FILE} 2>/dev/null || echo MISSING); `
    + `if [ -e ${target}/${SECOND_FILE} ]; then s=present; else s=absent; fi; echo "${role} $m $s"`).join('; ');
}

const tarScript = (verb, tag) => 'set -e; ' + ROLES.map(({ role, target }) => (verb === 'create'
  ? `tar --numeric-owner -cpf /backup/${tag}-${role}.tar -C ${target} .`
  : `tar --numeric-owner -xpf /backup/${tag}-${role}.tar -C ${target}`)).join('; ');

function restoreSteps(names, image, tag) {
  const root = { user: '0:0', caps: ['DAC_OVERRIDE', 'CHOWN', 'FOWNER'] };
  return [
    ...ROLES.map(({ role }) => ({ label: `remove ${role} volume`, args: ['volume', 'rm', names.volumes[role]] })),
    ...ROLES.map(({ role }) => ({ label: `recreate ${role} volume`, args: ['volume', 'create', names.volumes[role]] })),
    { label: `restore the "${tag}" backup into the fresh volumes`, args: helperRun(names, image, `restore-${tag}`, {
      ...root, script: tarScript('extract', tag),
      mounts: [...stateMounts(names, () => false), ...volumeMount(names.backupVolume, '/backup', true)],
    }) },
    { label: 'start the hosted container on the restored volumes', args: ['run', '-d', '--name', names.app, '--user', HOSTED_USER,
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--pids-limit', '256', '--memory', '2g',
      '--cpus', '2', '--tmpfs', '/tmp:size=268435456,mode=1777', ...stateMounts(names, (item) => item.hostedReadonly),
      '--entrypoint', 'node', image, '-e', 'setTimeout(() => {}, 600000)'] },
    { label: `check every marker after restoring "${tag}"`, args: ['exec', names.app, 'sh', '-c', observeScript()],
      expect: { generation: 1, second: 'absent' } },
    { label: 'remove the hosted container', args: ['rm', '-f', names.app] },
  ];
}

function buildPlan(image, names = generateNames()) {
  if (!IMAGE_PATTERN.test(image)) throw new Error('Invalid image reference');
  const user = { user: HOSTED_USER };
  const writeMounts = stateMounts(names, () => false);
  const steps = [
    ...[...ROLES.map(({ role }) => names.volumes[role]), names.backupVolume]
      .map((volume) => ({ label: `create ${volume}`, args: ['volume', 'create', volume] })),
    { label: 'write the first marker into each volume', args: helperRun(names, image, 'write-1', {
      ...user, mounts: writeMounts, script: writeScript(names, 1, false) }) },
    { label: 'back up every volume to a tar file in the backup volume', args: helperRun(names, image, 'backup-before', {
      user: '0:0', caps: ['DAC_OVERRIDE'], script: tarScript('create', 'before'),
      mounts: [...stateMounts(names, () => true), ...volumeMount(names.backupVolume, '/backup', false)] }) },
    ...restoreSteps(names, image, 'before'),
    { label: 'make a second change in each volume', args: helperRun(names, image, 'write-2', {
      ...user, mounts: writeMounts, script: writeScript(names, 2, true) }) },
    { label: 'confirm the second change is present', args: helperRun(names, image, 'observe-2', {
      ...user, mounts: stateMounts(names, () => true), script: observeScript() }),
    expect: { generation: 2, second: 'present' } },
    // Rollback: the backup taken before the second change replaces the changed volumes.
    ...restoreSteps(names, image, 'before').map((step) => ({ ...step, label: `rollback: ${step.label}` })),
  ];
  const containers = steps.filter((step) => step.args.includes('--name')).map((step) => step.args[step.args.indexOf('--name') + 1]);
  const volumes = [...ROLES.map(({ role }) => names.volumes[role]), names.backupVolume];
  return { steps, cleanup: { containers: [...new Set(containers)], volumes } };
}

function parseObservation(text) {
  const observed = {};
  for (const line of String(text).split('\n')) {
    const [role, marker, second, extra] = line.trim().split(' ');
    if (ROLES.some((item) => item.role === role) && marker && second && extra === undefined) observed[role] = { marker, second };
  }
  return observed;
}

// Returns a list of problems; empty means every volume holds exactly what was expected.
function checkMarkers(names, expect, observed) {
  const problems = [];
  for (const { role } of ROLES) {
    const seen = observed[role];
    if (!seen) problems.push(`${role}: no observation`);
    else if (seen.marker !== markerFor(names.id, role, expect.generation)) problems.push(`${role}: marker is ${seen.marker}`);
    else if (seen.second !== expect.second) problems.push(`${role}: second change is ${seen.second}`);
  }
  return problems;
}

function formatCommand(args) {
  return ['docker', ...args].map((item) => (/^[A-Za-z0-9_./:=,@%+-]+$/u.test(item) ? item : `'${item.replaceAll("'", "'\\''")}'`)).join(' ');
}

const firstLine = (result) => String(result.stderr || result.stdout || result.error?.message || '').trim().split('\n')[0].slice(0, 200);

// Runs the plan, then removes exactly the containers and volumes it generated.
// Returns '' on success or a one-line reason.
function runPlan(plan, names, run) {
  let reason = '';
  for (const step of plan.steps) {
    const result = run(step.args);
    if (result.error || result.status !== 0) { reason = `${step.label}: ${firstLine(result)}`; break; }
    if (step.expect) {
      const problems = checkMarkers(names, step.expect, parseObservation(result.stdout));
      if (problems.length > 0) { reason = `${step.label}: ${problems.join('; ')}`; break; }
    }
  }
  const leftovers = [
    ...plan.cleanup.containers.map((name) => ['rm', '-f', name]),
    ...plan.cleanup.volumes.map((name) => ['volume', 'rm', '-f', name]),
  ].filter((args) => { const result = run(args); return result.error || result.status !== 0; });
  if (leftovers.length > 0 && !reason) reason = `cleanup failed for ${leftovers.map((args) => args.at(-1)).join(', ')}`;
  return reason;
}

function main(argv) {
  const { image, plan: planOnly } = parseArgs(argv);
  const names = generateNames();
  const plan = buildPlan(image, names);
  if (planOnly) {
    process.stdout.write(`# probe-host-backup plan for ${image} (probe ${names.id}); nothing is run\n`);
    for (const step of plan.steps) process.stdout.write(`# ${step.label}\n${formatCommand(step.args)}\n`);
    process.stdout.write('# cleanup, by the exact generated names\n');
    for (const name of plan.cleanup.containers) process.stdout.write(`${formatCommand(['rm', '-f', name])}\n`);
    for (const name of plan.cleanup.volumes) process.stdout.write(`${formatCommand(['volume', 'rm', '-f', name])}\n`);
    return 0;
  }
  const reason = runPlan(plan, names, (args) => spawnSync('docker', args, {
    encoding: 'utf8', timeout: STEP_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true }));
  if (reason) { process.stderr.write(`probe-host-backup: FAIL: ${reason}\n`); return 1; }
  process.stdout.write(`probe-host-backup: PASS: ${ROLES.length} volumes backed up, restored and rolled back (probe ${names.id})\n`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) {
    process.stderr.write(`probe-host-backup: FAIL: ${error.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { ROLES, buildPlan, checkMarkers, formatCommand, generateNames, markerFor, parseArgs, parseObservation, runPlan };
