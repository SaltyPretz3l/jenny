'use strict';

/* services/workspace-git-neutralize.js - repository-config neutralization for
 * the Workspace Git panel's READ-ONLY git calls (row 103).
 *
 * Reference: sidecar/ai/tools/builtins/git_process.py
 * (`neutralizing_config_arguments`, the configured-key discovery and its
 * stat-keyed cache). A repository's own config can name programs git runs on a
 * plain read: clean/smudge/process filters on `status`/`diff`, diff
 * `textconv`/`command` drivers on `diff`/`show`, `core.fsmonitor`, and so on.
 * Every read first lists the configured key NAMES and overrides each executable
 * one with a command-scoped `-c key=`; a listing that cannot be verified refuses
 * the read. As in the sidecar's git_ops, `diff` and `show` also get
 * `--no-ext-diff --no-textconv` (an emptied `diff.external` or driver would
 * otherwise be spawned as ""), `blame` gets `--no-textconv`, and `status` and
 * `diff` get `--ignore-submodules=dirty`, because the parent's overrides cannot
 * name a filter only a submodule's config defines.
 *
 * User-initiated writes (stage, commit, restore, checkout, stash, conflict
 * resolution) never come through here: they run the repository's filters, as
 * in any editor (neutralizing `clean` on `git add` would store raw content in an
 * LFS repository). The one exception is the row 106 sandbox restore point
 * (workspace-git-sandbox-checkpoint), which runs EVERY verb, its checkpoint
 * writes included, through this wrapper with `ignoreSubmodules: 'all'`: no
 * repository program runs on the host for a sandboxed command's restore point.
 *
 * Jenny's own checkpoints, Undo and Redo keep content filters too, but only the owner's own and the stock Git LFS and
 * git-crypt ones: `createCheckpointGitExec` below (JB-588).
 *
 * A checkout Jenny makes herself (a helper's worktree, taking one back, the merge preview) is no write of the
 * user's either: `createCheckoutGitExec` below (JB-501).
 */

const fsPromises = require('fs/promises');
const nodePath = require('path');

const { t } = require('./i18n-main');
const { CHECKPOINT_WRITE_VERBS } = require('./workspace-git-checkpoint');

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

// The sidecar's fixed set, minus `core.quotePath=false`: that one is an output
// preference there, and the panel's parsers expect git's default quoting.
const ALWAYS_NEUTRAL_CONFIG = Object.freeze([
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', NULL_DEVICE],
  ['diff.external', ''],
  ['core.sshCommand', ''],
  ['core.askPass', ''],
  ['credential.helper', ''],
  ['core.pager', 'cat'],
  ['log.showSignature', 'false'],
  // `diff` would show a submodule's own files, under its config's programs (JB-426).
  ['diff.submodule', 'short'],
]);
// The name between the dots may be empty: `[filter ""]` is a driver Git runs (JB-501).
const EXECUTABLE_CONFIG_KEY = /^(?:filter\..*\.(?:clean|smudge|process|required)|diff\..*\.(?:command|textconv)|credential\..*\.helper)$/is;
// `-c` splits at the first "=", so a key whose name contains one cannot be
// overridden on the command line; such a config refuses the read instead. So does
// a name that is not valid UTF-8: it is read back with U+FFFD, which is another key.
const MAX_DYNAMIC_KEYS = 256;
const DISCOVERY_ARGS = Object.freeze(['config', '--list', '-z', '--name-only']);
const READ_FLAGS_BY_VERB = new Map([
  ['status', ['--ignore-submodules=dirty']],
  ['diff', ['--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty']],
  ['show', ['--no-ext-diff', '--no-textconv']],
  ['blame', ['--no-textconv']],
]);
// `ignoreSubmodules: 'all'`: submodules are never inspected, so no submodule
// config (whose filters the parent's overrides cannot name) is ever read.
const ALL_SUBMODULES_READ_FLAGS = new Map([...READ_FLAGS_BY_VERB].map(([verb, flags]) => [
  verb, flags.map((flag) => (flag === '--ignore-submodules=dirty' ? '--ignore-submodules=all' : flag)),
]));
const ALL_SUBMODULES_CONFIG = Object.freeze(['-c', 'diff.ignoreSubmodules=all', '-c', 'submodule.recurse=false']);

// A checkout (JB-501): nothing is fetched, since a remote's config can name programs too, and nobody is asked for a password.
const CHECKOUT_ENV = Object.freeze({ GIT_ALLOW_PROTOCOL: 'none', GIT_TERMINAL_PROMPT: '0' });
// What `git lfs install` writes. These alone may run in a checkout, and only as the owner's own settings define them.
const STOCK_LFS = Object.freeze({
  'filter.lfs.clean': 'git-lfs clean -- %f', 'filter.lfs.smudge': 'git-lfs smudge -- %f', 'filter.lfs.process': 'git-lfs filter-process',
});
// Git LFS does not read GIT_ALLOW_PROTOCOL and takes its server's address from the repository. With a transfer agent that
// nobody defines it asks no server at all (JB-579): a file this PC has is written out, any other stays a pointer instead
// of failing the checkout. (`lfs.fetchexclude` and GIT_LFS_SKIP_SMUDGE would leave the files it has as pointers too.)
const configArguments = (pairs) => pairs.flatMap(([key, value]) => ['-c', `${key}=${value}`]);
const LFS_OFFLINE = Object.freeze([['lfs.standalonetransferagent', 'jenny-none'], ['lfs.url', 'file:///dev/null/none']]);
const LFS_ON_CONFIG = Object.freeze(configArguments([...Object.entries(STOCK_LFS), ['filter.lfs.required', 'true'],
  ['lfs.skipdownloaderrors', 'true'], ...LFS_OFFLINE]));
const LFS_LISTING_ARGS = Object.freeze(['config', '-z', '--show-scope', '--get-regexp', '^(filter\\.lfs|lfs)\\.']);
const OWNER_SCOPES = new Set(['system', 'global']);
// git-lfs runs programs its own settings name (`lfs.extension.*`, `lfs.customtransfer.*`, a transfer agent), so a
// repository that sets anything but these goes without LFS.
const PLAIN_LFS_KEY = /^lfs\.(?:repositoryformatversion|url|pushurl|fetchinclude|fetchexclude|locksverify|concurrenttransfers|skipdownloaderrors|.+\.(?:access|locksverify))$/is;

// What `git lfs install --skip-smudge` writes instead: the files stay pointers.
const LFS_SKIP = Object.freeze({ 'filter.lfs.smudge': 'git-lfs smudge --skip -- %f', 'filter.lfs.process': 'git-lfs filter-process --skip' });
const GIT_CRYPT_KEY = /^filter\.git-crypt(?:-([A-Za-z0-9_-]+))?\.(clean|smudge)$/;
const FILTER_COMMAND_KEY = /^(filter\..*)\.(?:clean|smudge|process)$/is;
const SCOPED_LISTING_ARGS = Object.freeze(['config', '--list', '-z', '--show-scope']);

// The LFS settings that name a program. A checkpoint, which cannot go without LFS, is refused for these alone.
const LFS_PROGRAM_KEY = /^lfs\.(?:(?:extension|customtransfer)\.|(?:.*\.)?standalonetransferagent$)/is;

const CONFIG_KEYS_TTL_MS = 30_000;
const CONFIG_KEYS_CACHE_LIMIT = 64;
const GIT_POINTER_MAX_BYTES = 8 * 1024;

function neutralizingConfigArguments(configuredKeys) {
  const dynamicKeys = [...new Set(
    [...configuredKeys].filter((key) => EXECUTABLE_CONFIG_KEY.test(String(key)))
  )].sort((a, b) => {
    const left = a.toLowerCase();
    const right = b.toLowerCase();
    if (left !== right) return left < right ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const settings = [
    ...ALWAYS_NEUTRAL_CONFIG,
    ...dynamicKeys.map((key) => [key, /\.required$/i.test(key) ? 'false' : '']),
  ];
  return configArguments(settings);
}

// Null when the listing proves the read can be neutralized, else the reason.
function unneutralizableReason(keys) {
  const dynamic = keys.filter((key) => EXECUTABLE_CONFIG_KEY.test(key));
  if (dynamic.length > MAX_DYNAMIC_KEYS) return 'too_many_executable_keys';
  if (dynamic.some((key) => key.includes('=') || key.includes('\uFFFD'))) return 'unoverridable_key';
  return null;
}

// The settings of a scoped listing (`scope\0key\nvalue\0` ...), and whether each is the owner's own.
function scopedSettings(listing) {
  const fields = listing.split('\0');
  const settings = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [key, ...value] = fields[at + 1].split('\n');
    settings.push({ key, value: value.join('\n'), owned: OWNER_SCOPES.has(fields[at]) });
  }
  return settings;
}

// Whether this listing leaves the owner's stock git-lfs as the only program in play.
function ownerLfsIsStock(listing) {
  const settings = scopedSettings(listing);
  if (settings.some(({ key, owned }) => !owned && /^lfs\./i.test(key) && !PLAIN_LFS_KEY.test(key))) return false;
  const owned = Object.fromEntries(settings.filter((setting) => setting.owned).map(({ key, value }) => [key, value]));
  return Object.entries(STOCK_LFS).every(([key, command]) => owned[key] === command);
}

function withReadFlags(args, flagsByVerb = READ_FLAGS_BY_VERB) {
  const flags = (flagsByVerb.get(args[0]) || []).filter((flag) => (
    !args.some((arg) => String(arg).split('=')[0] === flag.split('=')[0])
  ));
  return flags.length ? [args[0], ...flags, ...args.slice(1)] : args;
}

async function readPointer(fs, file) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(GIT_POINTER_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > GIT_POINTER_MAX_BYTES) throw new Error('git pointer file is too large');
    return buffer.subarray(0, bytesRead).toString('utf8').trim();
  } finally {
    await handle.close();
  }
}

// The checkout's own git dir and the common dir that holds its `config`.
async function gitDirs(fs, path, root) {
  const entry = path.join(root, '.git');
  if ((await fs.stat(entry)).isDirectory()) return [entry, entry];
  const pointer = await readPointer(fs, entry);
  if (!/^gitdir:/i.test(pointer)) throw new Error('unsupported .git file');
  const raw = pointer.slice('gitdir:'.length).trim();
  const gitDir = path.isAbsolute(raw) ? raw : path.join(root, raw);
  let common;
  try {
    common = await readPointer(fs, path.join(gitDir, 'commondir'));
  } catch (error) {
    if (error?.code === 'ENOENT') return [gitDir, gitDir];
    throw error;
  }
  return [gitDir, path.isAbsolute(common) ? common : path.join(gitDir, common)];
}

async function statIdentity(fs, file) {
  try {
    const stat = await fs.stat(file, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}`;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// Stat identity of every config file a repository-controlled edit could touch
// (repo, worktree and global config), or null when it cannot be established.
async function configCacheKey({ fs, path, env }, root) {
  try {
    const [gitDir, commonDir] = await gitDirs(fs, path, root);
    // A `.git` pointer file (a worktree) is keyed by its stat; a `.git` directory is not: git touches its mtime on
    // every status (index.lock), which would miss the cache on every read.
    const dotGit = path.join(root, '.git');
    const files = [...(gitDir === dotGit ? [] : [dotGit]), path.join(commonDir, 'config'), path.join(gitDir, 'config.worktree')];
    for (const homeKey of ['HOME', 'USERPROFILE']) {
      const home = env[homeKey];
      if (home) files.push(path.join(home, '.gitconfig'), path.join(home, '.config', 'git', 'config'));
    }
    const stats = await Promise.all(files.map(async (file) => [file, await statIdentity(fs, file)]));
    const normalizedRoot = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
    return JSON.stringify([normalizedRoot, stats]);
  } catch (_error) {
    return null;
  }
}

/**
 * Wrap a workspace git executor `(cwd, args, options) => result` so every call
 * runs neutralized. Use the wrapped function for reads only; writes keep the
 * unwrapped executor (except the sandbox restore point, see the header).
 * `ignoreSubmodules: 'all'` also skips submodules entirely. `ownerLfs` leaves the
 * owner's stock git-lfs on (see createCheckoutGitExec). A call's `configRoot` option
 * names the checkout whose config its programs come from when that is not `root`: an
 * `includeIf` or a `config.worktree` can show a linked worktree keys the main
 * checkout does not list (JB-501).
 */
function createReadOnlyGitExec(exec, {
  fs = fsPromises,
  path = nodePath,
  env = process.env,
  now = () => Date.now(),
  ignoreSubmodules = 'dirty',
  ownerLfs = false,
} = {}) {
  if (typeof exec !== 'function') throw new TypeError('Workspace Git executor must be a function.');
  const cache = new Map();
  const allSubmodules = ignoreSubmodules === 'all';
  const flagsByVerb = allSubmodules ? ALL_SUBMODULES_READ_FLAGS : READ_FLAGS_BY_VERB;

  function cached(key) {
    if (key === null) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    if (now() - entry.at > CONFIG_KEYS_TTL_MS) {
      cache.delete(key);
      return null;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function store(key, keys, lfs) {
    // An included file can change without touching any stat-keyed file.
    if (key === null || keys.some((name) => /^include(?:if)?\./i.test(name))) return;
    cache.set(key, { at: now(), keys, lfs });
    while (cache.size > CONFIG_KEYS_CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  async function lfsStaysOn(root, keys, signal) {
    if (!ownerLfs || !keys.some((key) => /^filter\.lfs\./.test(key))) return false;
    const listed = await exec(root, [...LFS_LISTING_ARGS], { signal });
    return listed?.success === true && listed.truncated !== true && ownerLfsIsStock(String(listed.stdout));
  }

  async function configuredKeys(root, signal) {
    const key = await configCacheKey({ fs, path, env }, root);
    const hit = cached(key);
    if (hit) return hit;
    const listed = await exec(root, [...DISCOVERY_ARGS], { signal });
    if (!listed?.success || listed.truncated === true || typeof listed.stdout !== 'string') {
      return { refused: true, listed };
    }
    const keys = listed.stdout.split('\0').filter(Boolean);
    if (unneutralizableReason(keys)) return { refused: true, listed };
    const lfs = await lfsStaysOn(root, keys, signal);
    store(key, keys, lfs);
    return { keys, lfs };
  }

  return async function readOnlyGit(root, args, callOptions = {}) {
    const { configRoot = root, ...options } = callOptions || {};
    const discovered = await configuredKeys(configRoot, options.signal || null);
    if (discovered.refused) {
      const listed = discovered.listed || {};
      return {
        success: false,
        // A timed-out or aborted listing keeps its reason; a listing that failed
        // or cannot be neutralized is config_unverified (the panel says so).
        reason: listed.success === false && listed.reason && listed.reason !== 'git_failed' ? listed.reason : 'config_unverified',
        stdout: '',
        stderr: '',
        message: t('main.workspaceGit.configUnverified', "The repository's Git configuration could not be verified, so the read-only command was not run."),
        cleanupConfirmed: listed.cleanupConfirmed === true,
      };
    }
    const overrides = [
      ...neutralizingConfigArguments(discovered.keys),
      ...(discovered.lfs ? LFS_ON_CONFIG : []), // the last value of a key is the one Git takes
      ...(allSubmodules ? ALL_SUBMODULES_CONFIG : []),
    ];
    const result = await exec(root, [...overrides, ...withReadFlags(args, flagsByVerb)], options);
    return withoutOverridesInMessage(result, overrides);
  };
}

// A spawn failure message echoes the argv ("Command failed: git ..."); keep
// it as callers (and the user) saw it before the overrides.
function withoutOverridesInMessage(result, overrides) {
  if (result?.success !== false || typeof result.message !== 'string') return result;
  return { ...result, message: result.message.split(`git ${overrides.join(' ')} `).join('git ') };
}

/**
 * The executor for a checkout Jenny makes or takes back herself: `worktree add`, `reset --hard`, and the filtered
 * reads a merge compares with. No hook, filter, submodule or remote of the repository runs a program; the one that
 * may is the owner's own stock Git LFS, so an LFS repository checks out real files (`ownerLfs: false`: not even
 * that). `exec` must pass its options on to `runGit`.
 */
function createCheckoutGitExec(exec, { ownerLfs = true, ...options } = {}) {
  return createReadOnlyGitExec((root, args, callOptions) => exec(root, args, { ...callOptions, scrubEnv: true, extraEnv: CHECKOUT_ENV }),
    { ...options, ignoreSubmodules: 'all', ownerLfs });
}

// Checkpoint transactions share one executor for reads and writes. Their writes (CHECKPOINT_WRITE_VERBS, after the
// `-c user.*` identity prefix) keep content filters, so restored content is what the owner had and not the stored bytes.
// Hooks and the file monitor never shape content, and Jenny takes a checkpoint before an edit without being asked, so
// those stay off (2026-12-25). For the same reason a program that only the repository's own config names does not run
// (JB-588): a filter of the owner's settings runs as it is, Git LFS and git-crypt run as this PC's own commands (they
// write themselves into a repository's config), and with any other the step is refused rather than run or left out.
const CHECKPOINT_OVERRIDES = Object.freeze([...neutralizingConfigArguments([]), '-c', 'submodule.recurse=false']);
const FILTER_VERBS = new Set(['stash', 'restore', 'hash-object']);

// `git-crypt init` and `unlock` record the program's full path, quoted for the shell. One under Program Files was put
// there by this PC's administrator, never by a repository, so it runs from there; any other must be on the PATH (JB-608).
function gitCryptProgram(value) {
  const quoted = /^"((?:[^"\\$`]|\\["\\$`])+)" /.exec(value);
  const file = nodePath.win32.normalize(quoted ? quoted[1].replace(/\\(["\\$`])/g, '$1') : '');
  const lower = file.toLowerCase();
  const installed = /^[a-z]:\\[\w .()\\-]+\\git-crypt\.exe$/i.test(file)
    && [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]
      .some((folder) => folder && lower.startsWith(`${nodePath.win32.normalize(folder).toLowerCase().replace(/\\+$/, '')}\\`));
  return installed ? file.replace(/\\/g, '/') : 'git-crypt';
}

// The command to run for a filter the repository's config defines, or '' for one that is neither LFS nor git-crypt.
function knownFilterCommand(key, value) {
  if (Object.hasOwn(STOCK_LFS, key)) return value === LFS_SKIP[key] ? value : STOCK_LFS[key];
  const [, name, verb] = GIT_CRYPT_KEY.exec(key) || [];
  return verb ? `"${gitCryptProgram(value)}" ${verb}${name ? ` --key-name=${name}` : ''}` : '';
}

// The overrides for a listing, or null when a program the repository names would run.
function checkpointFilterOverrides(listing) {
  const settings = scopedSettings(listing);
  // The last value of a key is the one Git takes; an empty command runs nothing.
  const filters = [...new Map(settings.filter(({ key }) => FILTER_COMMAND_KEY.test(key)).map((setting) => [setting.key, setting])).values()]
    .filter(({ value }) => value !== '');
  const lfs = filters.some(({ key }) => key.startsWith('filter.lfs.'));
  if (lfs && settings.some(({ key, owned }) => !owned && LFS_PROGRAM_KEY.test(key))) return null;
  // No server is asked either (JB-608). A file this PC no longer has fails the step: Undo never puts a pointer in its place.
  const overrides = lfs ? configArguments(LFS_OFFLINE) : [];
  for (const { key, value } of filters.filter(({ owned }) => !owned)) {
    const command = knownFilterCommand(key, value);
    if (!command) return null;
    overrides.push('-c', `${key}=${command}`, '-c', `${FILTER_COMMAND_KEY.exec(key)[1]}.required=true`);
  }
  return overrides;
}

const repositoryFilterRefusal = () => ({
  success: false, reason: 'repository_filter', stdout: '', stderr: '',
  message: t('main.workspaceGit.repositoryFilter', "This project's own Git settings name a program to run on its files, so Jenny did not run this step. To allow the program, set it up in your global Git settings."),
});

function checkpointVerb(args) {
  let index = 0;
  while (args[index] === '-c') index += 2;
  return args[index];
}

function createCheckpointGitExec({ read, write }) {
  return async (root, args, options) => {
    const verb = checkpointVerb(args);
    if (!CHECKPOINT_WRITE_VERBS.has(verb)) return read(root, args, options);
    let overrides = CHECKPOINT_OVERRIDES;
    // Text on stdin (a link's target) has no path, so Git filters nothing.
    if (FILTER_VERBS.has(verb) && !args.includes('--stdin')) {
      const listed = await write(root, [...SCOPED_LISTING_ARGS], { signal: options?.signal || null });
      if (!listed?.success) return listed;
      const filters = listed.truncated === true ? null : checkpointFilterOverrides(String(listed.stdout));
      if (!filters) return repositoryFilterRefusal();
      overrides = [...CHECKPOINT_OVERRIDES, ...filters];
    }
    return withoutOverridesInMessage(await write(root, [...overrides, ...args], options), overrides);
  };
}

module.exports = {
  ALWAYS_NEUTRAL_CONFIG,
  CHECKPOINT_OVERRIDES,
  CONFIG_KEYS_TTL_MS,
  DISCOVERY_ARGS,
  READ_FLAGS_BY_VERB,
  SCOPED_LISTING_ARGS,
  createCheckoutGitExec,
  createCheckpointGitExec,
  createReadOnlyGitExec,
  neutralizingConfigArguments,
};
