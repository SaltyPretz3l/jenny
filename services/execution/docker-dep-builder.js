'use strict';
// Row 145 E1: the one networked container of the Team execution program. It downloads the packages a project's
// staged lock files list into the project's /deps volume, which the offline worker later mounts read-only. It reads
// only the staged manifests (bound read-only), runs no install scripts, and its argv is fixed: the only inputs that
// reach Docker are validated ids, the image id and the host's own stage path.
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { sandboxError } = require('./sandbox-errors');
const { OWNER, VERSION, ID, IMAGE, validBindSource } = require('./docker-launcher');

const VERSION_VALUE = '1';
const OWNER_ID = /^[a-f0-9]{32}$/u;
const DEPS_ID = /^[a-f0-9]{16}$/u;
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/u;
const PLATFORMS = new Set(['linux/amd64', 'linux/arm64']);
const GIB = 1024 * 1024 * 1024;
const LOG_MAX_BYTES = 4096;
const STEP_REASONS = Object.freeze({ npm: 'team_dep_npm_failed', pip: 'team_dep_pip_failed', setup: 'team_dep_setup_failed', size: 'team_dep_too_large' });

// The build program. A constant: nothing is interpolated into it. It avoids backslashes and double quotes so the
// argument survives every platform's command-line quoting unchanged (chr(92) stands for a backslash).
// Root only long enough to hand /deps to 10001 (CAP_CHOWN) and drop (CAP_SETGID, CAP_SETUID); everything else,
// emptying /deps included, runs as 10001. Package tool output goes to /dev/null; the last line is the result.
const BUILD_SCRIPT = `
import json, os, re, shutil, signal, subprocess, sys
UID = 10001
REGISTRY = 'https://registry.npmjs.org/'
INDEX = 'https://pypi.org/simple/'
M = '/manifests'
D = '/deps'
NL = chr(10)
BS = chr(92)

def finish(result):
    sys.stdout.write(json.dumps(result, separators=(',', ':')) + NL)
    sys.stdout.flush()
    os._exit(0 if result.get('ok') is True else 1)

def fail(step, code):
    finish({'ok': False, 'step': step, 'code': int(code) if isinstance(code, int) else 1})

def plain(name):
    p = os.path.join(M, name)
    return os.path.isfile(p) and not os.path.islink(p)

def empty(directory):
    for root, dirs, _files in os.walk(directory):
        for name in dirs:
            p = os.path.join(root, name)
            if not os.path.islink(p):
                os.chmod(p, 0o700)
    for root, dirs, files in os.walk(directory, topdown=False):
        for name in files:
            os.unlink(os.path.join(root, name))
        for name in dirs:
            p = os.path.join(root, name)
            if os.path.islink(p):
                os.unlink(p)
            else:
                os.rmdir(p)
    if os.listdir(directory):
        fail('setup', 13)

def registry_only(value):
    stack = [value]
    seen = 0
    while stack:
        item = stack.pop()
        seen += 1
        if seen > 2000000:
            return False
        if isinstance(item, dict):
            if 'resolved' in item:
                resolved = item['resolved']
                if not isinstance(resolved, str) or not resolved.startswith(REGISTRY):
                    return False
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)
    return True

# JB-245: this container has a network, so every lock entry must name the registry. An entry with a resolved URL
# passes only on the registry; one without passes only when its version is a plain semver (no URL, git, alias,
# path or tarball spec). Link entries, absolute or parent-escaping keys and a missing version fail.
SEMVER = '[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?([+][0-9A-Za-z.-]+)?'

def entry_ok(entry, root=False):
    if not isinstance(entry, dict):
        return False
    if entry.get('link') is True:
        return False
    if 'resolved' in entry:
        resolved = entry['resolved']
        return isinstance(resolved, str) and resolved.startswith(REGISTRY)
    if root and 'version' not in entry:
        return True
    version = entry.get('version')
    return isinstance(version, str) and re.fullmatch(SEMVER, version) is not None

def key_ok(key):
    return isinstance(key, str) and not key.startswith('/') and BS not in key and '..' not in key.split('/')

def lock_ok(lock):
    if not isinstance(lock, dict) or not registry_only(lock):
        return False
    packages = lock.get('packages')
    if packages is not None:
        if not isinstance(packages, dict):
            return False
        for key, entry in packages.items():
            if not key_ok(key) or not entry_ok(entry, key == ''):
                return False
    stack = [lock.get('dependencies')] if lock.get('dependencies') is not None else []
    seen = 0
    while stack:
        table = stack.pop()
        if not isinstance(table, dict):
            return False
        for entry in table.values():
            seen += 1
            if seen > 2000000 or not entry_ok(entry):
                return False
            if entry.get('dependencies') is not None:
                stack.append(entry['dependencies'])
    return True

SPACE = '[ ' + chr(9) + ']*'
VERSION = '(?:===|==|~=|!=|<=|>=|<|>)' + SPACE + '[A-Za-z0-9.*+!_-]+'
VERSIONS = VERSION + '(?:' + SPACE + ',' + SPACE + VERSION + ')*'
EXTRAS = SPACE + '[[]' + SPACE + '[A-Za-z0-9._-]+(?:' + SPACE + ',' + SPACE + '[A-Za-z0-9._-]+)*' + SPACE + '[]]'
MARKER = SPACE + ';[A-Za-z0-9_.,<>=!~()' + chr(39) + chr(34) + ' ' + chr(9) + '-]+'
REQUIREMENT = re.compile('[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:' + EXTRAS + ')?' + SPACE
                         + '(?:' + VERSIONS + '|[(]' + SPACE + VERSIONS + SPACE + '[)])?(?:' + MARKER + ')?' + SPACE)
HASH = re.compile('--hash=(?:sha256:[0-9a-fA-F]{64}|sha384:[0-9a-fA-F]{96}|sha512:[0-9a-fA-F]{128})')

# One line per requirement: a trailing backslash carries a line on, a comment ends it.
def logical_lines(text):
    pending = ''
    for raw in text.split(NL):
        line = raw.rstrip(chr(13))
        comment = line.lstrip().startswith('#')
        if line.endswith(BS) and not comment:
            pending += line[:-1]
            continue
        yield pending if comment else pending + line
        pending = ''
    yield pending

# What pip is given instead of the project's file (JB-473), so it never reads a line in another way than this does:
# names with versions, extras, markers and hashes. None when the file holds anything else.
def plain_requirements(raw):
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        return None
    lines = []
    for logical in logical_lines(text):
        words = re.split('(?:^|(?<=[ ' + chr(9) + ']))#', logical, maxsplit=1)[0].split()
        hashes = [word for word in words if word.startswith('-')]
        named = ' '.join(words[:len(words) - len(hashes)])
        if not words:
            continue
        if words[len(words) - len(hashes):] != hashes or not all(HASH.fullmatch(word) for word in hashes):
            return None
        if not REQUIREMENT.fullmatch(named):
            return None
        lines.append(' '.join([named] + hashes))
    return NL.join(lines) + NL

def measure(directory, stop=None):
    total = 0
    for root, dirs, files in os.walk(directory):
        for name in dirs + files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except FileNotFoundError:
                pass
        if stop is not None and total > stop:
            return total
    return total

LAST = None

def size_now():
    try:
        return measure(D, CAP)
    except BaseException:
        fail('setup', 14)

def run(args, env, cwd):
    proc = subprocess.Popen(args, cwd=cwd, env=env, shell=False, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    while True:
        try:
            code = proc.wait(timeout=5)
            break
        except subprocess.TimeoutExpired:
            if size_now() > CAP:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except BaseException:
                    proc.kill()
                proc.wait()
                fail('size', 1)
    global LAST
    LAST = size_now()
    if LAST > CAP:
        fail('size', 1)
    return code

def main():
    try:
        if os.getuid() != 0:
            fail('setup', 10)
        os.chown(D, UID, UID)
        os.setgroups([])
        os.setgid(UID)
        os.setuid(UID)
        try:
            os.setuid(0)
        except PermissionError:
            pass
        else:
            fail('setup', 11)
        if (os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (UID, UID, UID, UID) or os.getgroups():
            fail('setup', 12)
        os.chmod(D, 0o755)
        empty(D)
        os.makedirs('/tmp/home', mode=0o700, exist_ok=True)
        os.chdir('/tmp/home')
        env = {
            'HOME': '/tmp/home', 'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8', 'TMPDIR': '/tmp',
            'npm_config_registry': REGISTRY, 'npm_config_cache': '/tmp/npm-cache',
            'npm_config_userconfig': '/tmp/home/none-npmrc', 'npm_config_globalconfig': '/tmp/home/none-npmrc',
            'npm_config_update_notifier': 'false', 'npm_config_fund': 'false', 'npm_config_audit': 'false',
            'npm_config_ignore_scripts': 'true',
        }
        node = plain('package.json') and plain('package-lock.json')
        python = [n for n in ('requirements.txt', 'requirements-dev.txt') if plain(n)]
    except SystemExit:
        raise
    except BaseException:
        fail('setup', 1)
    if node:
        try:
            for name in ('package.json', 'package-lock.json'):
                shutil.copyfile(os.path.join(M, name), os.path.join(D, name))
            with open(os.path.join(D, 'package-lock.json'), encoding='utf-8') as handle:
                lock = json.load(handle)
        except BaseException:
            fail('npm', 2)
        if not lock_ok(lock):
            fail('npm', 3)
        code = run(['npm', 'ci', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund'], env, D)
        if code != 0:
            fail('npm', code)
    if python:
        files = []
        try:
            for name in python:
                with open(os.path.join(M, name), 'rb') as handle:
                    listed = plain_requirements(handle.read())
                if listed is None:
                    fail('pip', 3)
                checked = os.path.join('/tmp/home', 'checked-' + name)
                with open(checked, 'x', encoding='ascii', newline=NL) as handle:
                    handle.write(listed)
                files += ['-r', checked]
        except SystemExit:
            raise
        except BaseException:
            fail('pip', 2)
        code = run([sys.executable, '-I', '-m', 'venv', '/tmp/venv'], env, '/tmp/home')
        if code != 0:
            fail('setup', code)
        code = run(['/tmp/venv/bin/python', '-I', '-m', 'pip', 'install', '--isolated', '--no-cache-dir',
                    '--only-binary=:all:', '--no-input', '--disable-pip-version-check', '--index-url', INDEX,
                    '--target', os.path.join(D, 'python')] + files, env, '/tmp/home')
        if code != 0:
            fail('pip', code)
    # The last installer run measured /deps after it exited, and nothing has written there since.
    total = LAST if LAST is not None else size_now()
    finish({'ok': True, 'bytes': total})

if __name__ == '__main__':
    try:
        CAP = int(sys.argv[1])
        if CAP <= 0:
            raise ValueError(CAP)
    except BaseException:
        fail('setup', 15)
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        fail('setup', 1)
`;

function createArguments({ launcher, imageId, manifestsDirectory, volume, maxBytes }) {
  return ['container', 'create', '--name', 'jenny-command-' + launcher.ownerId + '-dep-' + randomUUID(),
    '--platform', launcher.target.platform,
    '--label', OWNER + '=' + launcher.ownerId, '--label', VERSION + '=' + VERSION_VALUE,
    '--user', '0:0', '--restart', 'no', '--network', 'bridge', '--ipc', 'private',
    '--read-only', '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'SETUID', '--cap-add', 'SETGID',
    '--security-opt', 'no-new-privileges:true', '--cpus', '2', '--memory', '2g', '--memory-swap', '2g',
    '--pids-limit', '128', '--stop-timeout', '10',
    '--mount', 'type=bind,source=' + manifestsDirectory + ',target=/manifests,readonly',
    '--mount', 'type=volume,source=' + volume + ',target=/deps',
    '--tmpfs', '/tmp:size=536870912,mode=1777,exec,nosuid,nodev',
    '--log-driver', 'local', '--log-opt', 'max-size=1m', '--log-opt', 'max-file=1',
    '--entrypoint', 'python3', imageId, '-I', '-c', BUILD_SCRIPT, String(maxBytes)];
}

// The created container against the contract, the way DockerLauncher.verify checks the worker's.
async function verifyContainer(launcher, id, { imageId, manifestsDirectory, volume }) {
  const value = await launcher.inspect(id);
  const host = value?.HostConfig || {};
  const mounts = Array.isArray(value?.Mounts) ? value.Mounts : [];
  const caps = (list) => [...(list || [])].map((item) => String(item).replace(/^CAP_/u, '')).sort().join(',');
  const options = host.SecurityOpt || [];
  if (value?.Image !== imageId || value?.Config?.User !== '0:0'
    || host.ReadonlyRootfs !== true || host.Privileged || host.NetworkMode !== 'bridge'
    || host.PidMode || !['private', ''].includes(host.IpcMode ?? '') || host.UTSMode || host.UsernsMode
    || host.Memory !== 2 * GIB || host.MemorySwap !== 2 * GIB
    || host.PidsLimit !== 128 || host.NanoCpus !== 2000000000
    || caps(host.CapDrop) !== 'ALL' || caps(host.CapAdd) !== 'CHOWN,SETGID,SETUID'
    || !options.includes('no-new-privileges:true') || options.some((option) => String(option).includes('unconfined'))
    || (host.Devices || []).length || Object.keys(host.PortBindings || {}).length
    || (host.VolumesFrom || []).length || (host.Binds || []).length
    || !['no', ''].includes(host.RestartPolicy?.Name ?? '')
    || mounts.filter((mount) => mount.Type !== 'tmpfs').length !== 2) throw sandboxError('docker_security_contract_invalid');
  const manifests = mounts.find((mount) => mount.Destination === '/manifests');
  const deps = mounts.find((mount) => mount.Destination === '/deps');
  const tmpfs = Object.keys(host.Tmpfs || {});
  if (!manifests || manifests.Type !== 'bind' || manifests.RW !== false
    || !validBindSource(manifests.Source, manifestsDirectory, launcher.platform)
    || !deps || deps.Type !== 'volume' || deps.Name !== volume || deps.RW !== true
    || tmpfs.length !== 1 || tmpfs[0] !== '/tmp'
    || mounts.some((mount) => mount.Type === 'tmpfs' && mount.Destination !== '/tmp')) throw sandboxError('docker_mount_contract_invalid');
}

// `docker container wait`, bounded by our own timer and the caller's signal. The CLI child keeps waiting until the
// container is removed in the caller's cleanup; its late answer is ignored.
function waitForExit(launcher, id, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    const onAbort = () => done(sandboxError('team_dep_cancelled'));
    const timer = setTimeout(() => done(sandboxError('team_dep_timeout')), timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => launcher._run(['container', 'wait', id], { timeoutMs: timeoutMs + 30000, maxBytes: 64 }))
      .then((output) => {
        const text = Buffer.from(output || '').toString('utf8').trim();
        done(/^\d{1,3}$/u.test(text) ? null : sandboxError('team_dep_failed'), Number(text));
      }, (error) => done(error));
  });
}

async function readOutcome(launcher, id, exitCode) {
  let line;
  try {
    const output = await launcher._run(['container', 'logs', '--tail', '1', id], { timeoutMs: 15000, maxBytes: LOG_MAX_BYTES });
    line = Buffer.from(output || '').toString('utf8').trim();
  } catch { throw sandboxError('team_dep_failed'); }
  let value;
  try { value = JSON.parse(line); } catch { throw sandboxError('team_dep_failed'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw sandboxError('team_dep_failed');
  const keys = Object.keys(value).sort().join(',');
  if (value.ok === true && keys === 'bytes,ok' && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && exitCode === 0) {
    return value.bytes;
  }
  if (value.ok === false && keys === 'code,ok,step' && Number.isSafeInteger(value.code)
    && Object.hasOwn(STEP_REASONS, value.step)) throw sandboxError(STEP_REASONS[value.step]);
  throw sandboxError('team_dep_failed');
}

// A failure after which a build container may still exist: the host must not go on as if it were gone (JB-499).
const unconfirmed = (reason) => Object.assign(sandboxError(reason), { cleanupUnconfirmed: true });

async function runDepBuilder({
  launcher, imageId, manifestsDirectory, depsId, signal = null, timeoutMs = 300000, maxBytes = 2 * GIB,
} = {}) {
  // depsTouched tells the caller whether the volume may have changed: false until the container is started.
  const state = { touched: false };
  try {
    return await build({ launcher, imageId, manifestsDirectory, depsId, signal, timeoutMs, maxBytes, state });
  } catch (error) {
    const failure = error && typeof error.reason === 'string' ? error : sandboxError('team_dep_failed');
    failure.depsTouched = state.touched;
    throw failure;
  }
}

async function build({ launcher, imageId, manifestsDirectory, depsId, signal, timeoutMs, maxBytes, state }) {
  const unsafe = (value) => typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n,]/u.test(value);
  if (!launcher || typeof launcher._run !== 'function' || !OWNER_ID.test(launcher.ownerId ?? '')
    || !IMAGE.test(imageId ?? '') || unsafe(manifestsDirectory) || !DEPS_ID.test(depsId ?? '')
    || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw sandboxError('docker_create_arguments_invalid');
  }
  if (!launcher.target || !PLATFORMS.has(launcher.target.platform)) throw sandboxError('platform_unsupported');
  const cancelled = () => { if (signal?.aborted) throw sandboxError('team_dep_cancelled'); };
  cancelled();
  const volume = (await launcher.ensureDepsVolume(depsId))?.name;
  if (typeof volume !== 'string' || !VOLUME_NAME.test(volume)) throw sandboxError('docker_volume_identity_invalid');
  cancelled();
  const id = (await launcher._run(createArguments({ launcher, imageId, manifestsDirectory, volume, maxBytes }))).toString().trim();
  // A container that did not answer with an id cannot be named here; the coordinator's reconcile removes owned ones.
  if (!ID.test(id)) throw unconfirmed('docker_container_identity_invalid');
  let failure = null;
  let bytes = null;
  try {
    await verifyContainer(launcher, id, { imageId, manifestsDirectory, volume });
    cancelled();
    state.touched = true;
    await launcher._run(['container', 'start', id]);
    const exitCode = await waitForExit(launcher, id, timeoutMs, signal);
    bytes = await readOutcome(launcher, id, exitCode);
  } catch (error) {
    failure = error;
  }
  const confirmed = await Promise.resolve().then(() => launcher.stopAndRemove(id))
    .then((removed) => removed?.cleanupConfirmed === true, () => false);
  if (!confirmed) throw unconfirmed('sandbox_cleanup_unconfirmed');
  if (!failure && bytes > maxBytes) failure = sandboxError('team_dep_too_large');
  if (failure) {
    // Too large (stopped at the cap, or over it at the end): the container is gone, so the partial install is emptied.
    if (failure.reason === 'team_dep_too_large') {
      try { await launcher.removeDepsVolume(depsId); } catch { /* the state is failed either way; reported below */ }
    }
    throw failure;
  }
  return { status: 'ready', bytes };
}

module.exports = { runDepBuilder, STEP_REASONS, BUILD_SCRIPT };
