'use strict';
// Row 224 Track 0 (the workspace IDE toolchains plan, section 4):
// the one place a Workspace spawner asks where to run, with what environment and in
// which folder. The answer is `location: 'host'`, or `location: 'devcontainer'` while the
// project's dev container is open (Track D, slice D2; see `containerContext` below).
//
// The environment is the scrubbed base (credential-shaped names and JENNY_* removed,
// as every spawner did on its own before) plus the project's environment overlay when
// one is captured for the root, filtered by purpose (owner decision D10):
// - the owner's own processes (terminal, Run tasks, test runner) get every variable the
//   project's .env or script sets, credential-shaped names included;
// - agent commands, language servers and debug adapters never get credential-shaped
//   names, nor names that make an interpreter or loader run other code (NODE_OPTIONS,
//   LD_PRELOAD, BASH_ENV, GIT_*, PATH, ...): a cloned repo's .env must not turn an
//   auto-approved command into a different program (review finding 4, plan section 3).
// - project hooks (`hook`, row 244) are held to the same name rules as an agent command (a
//   model can edit the project's .env), and run in an open dev container like the owner's own.
// - the Docker command sandbox (`sandbox-command`) gets `.env` variables only, never
//   a host shell's captured environment (D3), under the same name rules as an agent
//   command; its caller takes `overlayVars`, since the worker has its own base.
// A variable a setup script unset is taken out of the base under the same rules: every
// one for the owner's processes; for language servers and debug adapters only names that
// neither hold a credential nor steer code, so a project cannot strip a proxy or a
// certificate path from them. An agent's run_command does not take removals yet: its
// grant carries added variables only (slice 0.2; repaid by 0.2b).
// JENNY_* is always dropped. Values are never logged; only names are reported.

const { createContainerPaths } = require('./workspace-container-paths');
const { sanitizeSpawnEnv, looksLikeCredential, JENNY_KEY_RE } = require('./backend/sanitize-spawn-env');

const PURPOSES = Object.freeze([
  'terminal', 'run-task', 'test-run', 'agent-command', 'language-server', 'debug-adapter',
  'sandbox-command', 'hook',
]);
// The owner's own processes: every project variable reaches these.
const OWNER_PURPOSES = new Set(['terminal', 'run-task', 'test-run']);
// What runs inside an open dev container: the owner's own processes and hooks always; an agent command
// only with the owner's setting (`agentInContainer`); language servers and debug adapters only
// where their host asks for it (`inContainer: true`, slice D3). Never the Docker command sandbox:
// it keeps its own offline worker, and when it is on it wins for agent commands.
const CONTAINER_PURPOSES = new Set(['terminal', 'run-task', 'test-run', 'hook']);
const CONTAINER_OPT_IN_PURPOSES = new Set(['language-server', 'debug-adapter']);
const CD_SCRIPT = 'cd "$1" && shift && exec "$@"';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_OVERLAY_VARS = 1000;
// Names that load or run other code, or pick which program a bare name runs. Never
// passed from a project overlay to a process the owner did not start themself.
const CODE_STEERING_NAMES = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SHELL', 'ENV', 'BASH_ENV', 'ZDOTDIR', 'PROMPT_COMMAND', 'PSMODULEPATH',
  'NODE_OPTIONS', 'NODE_PATH', 'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONINSPECT',
  'PERL5OPT', 'PERL5LIB', 'PERLLIB', 'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS', 'CLASSPATH', 'LUA_INIT', 'EDITOR', 'VISUAL', 'PAGER', 'BROWSER',
  // Where tools look for their own settings, and whom they trust on the network.
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'GNUPGHOME', 'SSH_ASKPASS',
  'PYTHONUSERBASE', 'PYTHONSAFEPATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  // Where the C library and .NET load modules from (JB-350).
  'GCONV_PATH', 'LOCPATH', 'DOTNET_STARTUP_HOOKS',
]);
const CODE_STEERING_PREFIX_RE = /^(LD_|DYLD_|GIT_|XDG_|NPM_CONFIG_|PIP_|CARGO_|RUSTC_WRAPPER|RUSTFLAGS|OPENSSL_|CORECLR_|COR_)/i;

function steersCode(key) {
  return CODE_STEERING_NAMES.has(key.toUpperCase()) || CODE_STEERING_PREFIX_RE.test(key);
}

// Sets `key` in `env`, replacing any spelling of the same name on Windows, where
// environment names are case-insensitive (`Path` and `PATH` are one variable).
function setVar(env, key, value, platform) {
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(env)) {
      if (existing !== key && existing.toUpperCase() === upper) delete env[existing];
    }
  }
  env[key] = value;
}

// The overlay's variables a spawn of `purpose` may receive, in their captured order.
function filterOverlay(vars, purpose, kind = 'dotenv') {
  const allowed = [];
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return allowed;
  if (purpose === 'sandbox-command' && kind !== 'dotenv') return allowed;
  const owner = OWNER_PURPOSES.has(purpose);
  for (const key of Object.keys(vars).slice(0, MAX_OVERLAY_VARS)) {
    const value = vars[key];
    if (typeof value !== 'string' || value.includes('\0')) continue;
    if (!ENV_NAME_RE.test(key) || JENNY_KEY_RE.test(key)) continue;
    if (!owner && (looksLikeCredential(key) || steersCode(key))) continue;
    allowed.push([key, value]);
  }
  return allowed;
}

// The names a setup script unset that a spawn of `purpose` drops from its base.
function filterRemoved(removed, purpose, kind) {
  if (!Array.isArray(removed) || kind !== 'script' || purpose === 'sandbox-command') return [];
  const owner = OWNER_PURPOSES.has(purpose);
  return removed.slice(0, MAX_OVERLAY_VARS).filter((key) => typeof key === 'string'
    && ENV_NAME_RE.test(key) && (owner || !(looksLikeCredential(key) || steersCode(key))));
}

// The answer while the project's dev container is open. The environment is the scrubbed base,
// for the `devcontainer` CLI on this PC only (it needs PATH to reach Docker). Inside, the
// process gets the container's own `containerEnv` and `remoteEnv` from the CLI, plus the
// project's `.env` variables under the purpose filter, passed as `--remote-env`; a shell
// environment captured on this PC is never passed in (its paths and tools are this PC's).
function containerContext({ container, purpose, baseEnv, overlay, platform }) {
  const env = sanitizeSpawnEnv(baseEnv || {}, { extraDeny: [JENNY_KEY_RE] });
  const remote = overlay?.kind === 'dotenv' ? filterOverlay(overlay.vars, purpose, 'dotenv') : [];
  const overlayVars = Object.fromEntries(remote);
  const head = [...container.cli.args, 'exec', '--workspace-folder', container.root,
    ...container.idLabels.flatMap((label) => ['--id-label', label]),
    ...remote.flatMap(([key, value]) => ['--remote-env', `${key}=${value}`])];
  // The project may be named by its real path or as the Workspace opened it (a junction, a link).
  const mappers = [container.root, container.input].filter((root, index, all) => typeof root === 'string' && all.indexOf(root) === index)
    .map((root) => createContainerPaths({ root, workspaceFolder: container.remoteWorkspaceFolder, platform }).toContainer);
  const containerPath = (hostPath) => mappers.reduce((found, map) => found || map(hostPath), null);
  // `cwd` is a folder on this PC inside the project; `term` asks for a colour terminal (the CLI
  // does not pass TERM through); `remoteEnv` is the caller's own variables for this one process
  // (a run target's). A folder outside the project starts in the workspace folder.
  function wrapSpawn(file, args = [], { cwd = null, term = false, remoteEnv = null } = {}) {
    const own = Object.entries(remoteEnv || {}).filter(([key, value]) => ENV_NAME_RE.test(key) && typeof value === 'string' && !value.includes('\0'));
    const extra = [...(term ? [['TERM', 'xterm-256color']] : []), ...own].flatMap(([key, value]) => ['--remote-env', `${key}=${value}`]);
    const inside = cwd ? containerPath(cwd) : null;
    const command = inside && inside !== container.remoteWorkspaceFolder
      ? ['sh', '-c', CD_SCRIPT, 'sh', inside, file, ...args]
      : [file, ...args];
    return { file: container.cli.program, args: [...head, ...extra, ...command] };
  }
  return Object.freeze({
    location: 'devcontainer',
    env,
    envResolved: true,
    cwd: container.root, // where the CLI runs, on this PC
    overlayVars: Object.freeze(overlayVars),
    overlayNames: Object.freeze(Object.keys(overlayVars)),
    removedNames: Object.freeze([]),
    container: Object.freeze({ name: container.name, workspaceFolder: container.remoteWorkspaceFolder }),
    toContainerPath: containerPath,
    wrapSpawn,
  });
}

function usableContainer(value) {
  return Boolean(value) && typeof value.root === 'string' && typeof value.remoteWorkspaceFolder === 'string'
    && value.remoteWorkspaceFolder.startsWith('/') && typeof value.cli?.program === 'string'
    && Array.isArray(value.cli.args) && Array.isArray(value.idLabels) && value.idLabels.length > 0;
}

/**
 * @param {object} [deps]
 * @param {object} [deps.baseEnv] the environment to scrub (default process.env)
 * @param {string} [deps.platform]
 * @param {(root: string) => ({ vars: Record<string,string>, removed?: string[], kind?: string } | null)} [deps.getOverlay]
 *   the project's captured environment for a root, or null (synchronous; a cache read)
 * @param {(root: string) => object|null} [deps.getContainer] the project's open dev container
 *   (`services/workspace-devcontainer.js` `current`), or null (synchronous)
 * @param {() => boolean} [deps.agentInContainer] the owner's setting: agent commands run inside too
 */
function createExecContextResolver({
  baseEnv = process.env, platform = process.platform, getOverlay = () => null, getContainer = () => null, agentInContainer = () => false,
} = {}) {
  // The open container this purpose runs in, or null: any doubt answers this PC.
  function containerFor(cwd, purpose, inContainer) {
    try {
      const agent = purpose === 'agent-command';
      const wanted = agent || CONTAINER_PURPOSES.has(purpose) || (CONTAINER_OPT_IN_PURPOSES.has(purpose) && inContainer === true);
      const container = wanted ? getContainer(cwd) : null;
      // The owner's setting is read only when a container is open (it costs a settings read).
      return usableContainer(container) && (!agent || agentInContainer() === true) ? container : null;
    } catch (_error) {
      return null;
    }
  }

  /**
   * @param {{ root?: string|null, purpose: string, inContainer?: boolean }} request
   * @returns {{ location: 'host'|'devcontainer', env: object, envResolved: true, cwd: string|null,
   *   overlayVars: Record<string,string>, overlayNames: string[], removedNames: string[],
   *   wrapSpawn: (file: string, args: string[]) => { file: string, args: string[] } }}
   */
  function resolve({ root = null, purpose, inContainer = false } = {}) {
    if (!PURPOSES.includes(purpose)) {
      throw new TypeError(`Unknown exec-context purpose: ${String(purpose)}`);
    }
    const cwd = typeof root === 'string' && root !== '' ? root : null;
    const env = sanitizeSpawnEnv(baseEnv || {}, { extraDeny: [JENNY_KEY_RE] });
    let overlay = null;
    if (cwd) {
      try {
        overlay = getOverlay(cwd);
      } catch (_error) {
        overlay = null; // a broken provider never blocks a spawn: the base env stands
      }
    }
    const container = cwd ? containerFor(cwd, purpose, inContainer) : null;
    if (container) return containerContext({ container, purpose, baseEnv, overlay, platform });
    const overlayVars = {};
    // Windows names are case-insensitive: one index of the spellings in `env`, so a
    // large overlay does not rescan the whole environment for every variable.
    const spellings = platform === 'win32'
      ? new Map(Object.keys(env).map((name) => [name.toUpperCase(), name]))
      : null;
    // Every name this purpose drops, whether or not this process had it: a caller that
    // spawns from another base (the sidecar's) applies the same list there.
    const removedNames = filterRemoved(overlay?.removed, purpose, overlay?.kind);
    for (const key of removedNames) {
      const existing = spellings ? spellings.get(key.toUpperCase()) : key;
      if (existing === undefined) continue;
      delete env[existing];
      if (spellings) spellings.delete(key.toUpperCase());
    }
    for (const [key, value] of filterOverlay(overlay?.vars, purpose, overlay?.kind)) {
      if (spellings) {
        const upper = key.toUpperCase();
        const existing = spellings.get(upper);
        if (existing !== undefined && existing !== key) {
          // The later spelling wins, in the base and within the overlay itself.
          delete env[existing];
          delete overlayVars[existing];
        }
        spellings.set(upper, key);
      }
      env[key] = value;
      overlayVars[key] = value;
    }
    return Object.freeze({
      location: 'host',
      env,
      envResolved: true,
      cwd,
      overlayVars: Object.freeze(overlayVars),
      overlayNames: Object.freeze(Object.keys(overlayVars)),
      removedNames: Object.freeze(removedNames.filter((key) => !(key in overlayVars))),
      wrapSpawn: (file, args = []) => ({ file, args: [...args] }),
    });
  }

  return Object.freeze({ resolve });
}

module.exports = {
  ENV_NAME_RE,
  MAX_OVERLAY_VARS,
  PURPOSES,
  createExecContextResolver,
  filterOverlay,
  setVar,
};
