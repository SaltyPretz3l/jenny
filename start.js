const { spawn, spawnSync } = require('child_process');
const os = require('os');
const path = require('path');

const AGENT_FLAG = '--agent';
const WORKSPACE_ROOT_FLAG = '--workspace-root';

const WORKSPACE_ROOT_EXPLICIT_ENV = 'JENNY_TOOLS_WORKSPACE_ROOT_EXPLICIT';
// Set on the Electron child after launch() checked the preload bundle, so
// main.js skips its own in-process stamp check (services/main/dev-preload-bundle.js).
const PRELOAD_CHECKED_ENV = 'JENNY_PRELOAD_BUNDLE_CHECKED';

// Resolve the tools workspace root to forward into the agent profile.
// Precedence, most explicit first:
//   1. an explicit `--workspace-root <path>` / `--workspace-root=<path>` flag
//   2. an inherited JENNY_TOOLS_WORKSPACE_ROOT env var
//   3. the launcher's cwd (the deliberate default — see resolveLaunch)
// Relative flag values are resolved against cwd because the downstream
// seeding (shell-config-service.normalizeWorkspaceRoot) only trims the value;
// it does not turn a relative path into an absolute one, and the tools
// workspace boundary checks expect a real absolute root.
function resolveAgentWorkspaceRoot({ explicitRoot, inheritedRoot, cwd }) {
  const fromFlag = String(explicitRoot == null ? '' : explicitRoot).trim();
  if (fromFlag) {
    return path.resolve(cwd, fromFlag);
  }
  const fromEnv = String(inheritedRoot == null ? '' : inheritedRoot).trim();
  if (fromEnv) {
    // Already an explicit choice by whoever exported it — pass through verbatim.
    return fromEnv;
  }
  return cwd;
}

// Pure resolver: given the argv tail, a base env, and the launcher cwd, compute
// the child env and the args forwarded to Electron. Exported for unit tests; the
// real spawn only happens when start.js is run as the entry script (see bottom).
//
// `--agent` is consumed here (it configures agent/dev automation mode);
// `--workspace-root <path>` is consumed in agent mode (it seeds the tools
// workspace root); everything else passes through verbatim, e.g.:
//   node start.js --agent --remote-debugging-port=9333
//   node start.js --agent --workspace-root /path/to/your/repo
function resolveLaunch({ argv = [], env = {}, cwd }) {
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  // Only this launcher's own `--workspace-root` may mark the root explicit.
  delete childEnv[WORKSPACE_ROOT_EXPLICIT_ENV];
  // Only this launcher's own preload check may vouch for the bundle.
  delete childEnv[PRELOAD_CHECKED_ENV];

  const forwardedArgs = [];
  let agentMode = /^(1|true|yes|on)$/i.test(String(childEnv.JENNY_AGENT_DEV || '').trim());
  let explicitWorkspaceRoot = null;

  // Everything after `--` is files for Electron to open ("Open with Jenny",
  // row 137): never parsed as launcher flags, and kept after the switches this
  // launcher adds, because Chromium stops reading switches at `--`.
  let trailingArgs = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      trailingArgs = argv.slice(i + 1);
      break;
    }
    if (arg === AGENT_FLAG) {
      agentMode = true;
      continue;
    }
    if (arg === WORKSPACE_ROOT_FLAG) {
      // `--workspace-root <path>`: consume the following token as the value.
      const nextArg = argv[i + 1];
      const workspaceRootValue = String(nextArg == null ? '' : nextArg).trim();
      if (!workspaceRootValue || workspaceRootValue.startsWith('-')) {
        throw new TypeError(`${WORKSPACE_ROOT_FLAG} requires a nonblank path value that does not start with "-"`);
      }
      explicitWorkspaceRoot = String(nextArg);
      i += 1;
      continue;
    }
    if (arg.startsWith(`${WORKSPACE_ROOT_FLAG}=`)) {
      // `--workspace-root=<path>` inline form.
      explicitWorkspaceRoot = arg.slice(WORKSPACE_ROOT_FLAG.length + 1);
      continue;
    }
    forwardedArgs.push(arg);
  }

  if (agentMode) {
    // Umbrella switch read by main.js, feature flags, and log forwarding.
    childEnv.JENNY_AGENT_DEV = '1';
    // Renderer console output reaches stdout (and therefore the driving agent).
    if (!childEnv.ELECTRON_ENABLE_LOGGING) {
      childEnv.ELECTRON_ENABLE_LOGGING = '1';
    }
    // Isolated profile so automated turns never pollute the real %APPDATA%
    // profile. main.js consumes JENNY_USER_DATA_DIR before any service reads
    // app.getPath('userData'); the per-profile single-instance lock also lets
    // an agent instance run beside the real app.
    if (!String(childEnv.JENNY_USER_DATA_DIR || '').trim()) {
      childEnv.JENNY_USER_DATA_DIR = path.join(os.tmpdir(), 'jenny-agent-profile');
    }
    // The owner's moved real profile (row 216) never reaches an agent instance.
    delete childEnv.JENNY_PROFILE_DIR;
    // Fixed CDP endpoint for WebSocket-driving automation and CI.
    const hasExplicitCdpArg = forwardedArgs.some((arg) => arg.startsWith('--remote-debugging-port'));
    if (!hasExplicitCdpArg) {
      const cdpPort = Number.parseInt(String(childEnv.JENNY_CDP_PORT || '').trim(), 10);
      forwardedArgs.push(`--remote-debugging-port=${Number.isInteger(cdpPort) && cdpPort > 0 ? cdpPort : 9222}`);
    }
    // Tools workspace root for the agent profile. A fresh agent profile starts
    // rootless, so file/terminal tools are dropped from the model's tool list
    // until a root is set — and there is no headless way to set one at runtime
    // (the workspace-root choose flow opens a native OS dialog CDP cannot drive).
    // shell-config-service._seedWorkspaceRootFromEnvOnce() reads
    // JENNY_TOOLS_WORKSPACE_ROOT at startup and seeds it iff no root is yet
    // configured, so forwarding it here makes `node start.js --agent` able to
    // drive file/terminal tools on the very first turn.
    //
    // Deliberate call: when neither the flag nor an inherited env var is set we
    // DEFAULT to cwd rather than launching rootless. Agent mode exists to make
    // the app driveable for automation, and a rootless tools layer defeats that
    // for the common case of "drive Jenny against the repo I launched from."
    // The default is bounded — it only applies in agent mode, only when nothing
    // else specified a root, and the seed is one-shot per profile (a root the
    // isolated profile already persisted wins on relaunch). To launch
    // intentionally rootless, point --workspace-root at an empty profile and
    // clear the persisted root, or start the real (non-agent) app.
    //
    // An explicit `--workspace-root` is different: the caller named the folder
    // for THIS launch, so it replaces a persisted root (dogfood HB-032: the
    // flag was echoed in the launch line and then ignored, and a turn ran in
    // the previously saved folder). The marker below tells the shell config
    // the root came from the flag rather than from the cwd default or an
    // inherited env var.
    childEnv.JENNY_TOOLS_WORKSPACE_ROOT = resolveAgentWorkspaceRoot({
      explicitRoot: explicitWorkspaceRoot,
      inheritedRoot: childEnv.JENNY_TOOLS_WORKSPACE_ROOT,
      cwd,
    });
    if (String(explicitWorkspaceRoot == null ? '' : explicitWorkspaceRoot).trim()) {
      childEnv[WORKSPACE_ROOT_EXPLICIT_ENV] = '1';
    }
  }

  if (trailingArgs) forwardedArgs.push('--', ...trailingArgs);
  return { agentMode, env: childEnv, forwardedArgs };
}

function resolveChildExitCode(code, signal) {
  return code ?? (signal ? 1 : 0);
}

// Generated bundles whose absence only costs one feature: a failed build prints one line and the app still
// starts. The stamp check is read-only; esbuild runs in a child process only when a build is due.
function buildOptionalBundleForLaunch({ script, isCurrentExport, failure }) {
  try {
    if (require(`./scripts/build/${script}`)[isCurrentExport]()) return;
    const result = spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'build', `${script}.js`)], {
      cwd: __dirname,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.status === 0) return;
    const detail = String(result.error?.message || result.stderr || '').trim().split(/\r?\n/)[0] || `exit ${result.status}`;
    console.warn(`${failure} ${detail}`);
  } catch (error) {
    console.warn(`${failure} ${String((error && error.message) || error)}`);
  }
}

// Sketch blocks draw from sketch-frame.bundle.js (vendor/sketchy); the Team Live tab draws 3D models with
// live-3d.bundle.js (three.js).
function buildOptionalBundlesForLaunch() {
  buildOptionalBundleForLaunch({
    script: 'build-sketch',
    isCurrentExport: 'isSketchBundleCurrent',
    failure: 'Jenny launcher could not build the sketch bundles; sketch blocks will show their source.',
  });
  buildOptionalBundleForLaunch({
    script: 'build-live-3d',
    isCurrentExport: 'isLive3dBundleCurrent',
    failure: 'Jenny launcher could not build the 3D viewer bundle; 3D models will not be drawn.',
  });
}

function launch() {
  const electronPath = require('electron');

  // The main window loads the sandboxed, esbuild-bundled preload
  // (preload.bundle.js). Refresh it when its source-graph stamp changes. A
  // failure here is fatal: a stale or missing bundle boots a dead,
  // jennyShell-less shell.
  try {
    const { buildPreloadBundle } = require('./scripts/build/build-preload');
    buildPreloadBundle();
  } catch (error) {
    console.error(`Jenny launcher failed to build the preload bundle: ${String((error && error.message) || error)}`);
    process.exit(1);
  }

  buildOptionalBundlesForLaunch();

  let launchOptions;
  try {
    launchOptions = resolveLaunch({
      argv: process.argv.slice(2),
      env: process.env,
      cwd: process.cwd(),
    });
  } catch (error) {
    console.error(String((error && error.message) || error));
    process.exit(1);
    return;
  }
  const { agentMode, env, forwardedArgs } = launchOptions;
  env[PRELOAD_CHECKED_ENV] = '1';

  if (agentMode) {
    console.log(
      `Jenny agent mode: userData=${env.JENNY_USER_DATA_DIR} ` +
        `workspaceRoot=${env.JENNY_TOOLS_WORKSPACE_ROOT} ` +
        `(${env[WORKSPACE_ROOT_EXPLICIT_ENV] ? 'explicit: replaces a saved root' : 'seed: a root the profile already saved wins'}) ` +
        `args=${forwardedArgs.join(' ') || '(none)'}`
    );
  }

  // A person at a terminal gets the readable console; an agent, a pipe or
  // JENNY_DEV_CONSOLE=raw keeps the JSON lines exactly as Electron wrote them.
  const {
    createDevConsoleFormatter, resolveDevConsoleMode, resolveHiddenEventPrefixes,
  } = require('./scripts/dev/dev-console-formatter');
  const consoleMode = resolveDevConsoleMode({
    env: process.env, agentMode, stdoutIsTTY: process.stdout.isTTY === true,
  });
  const formatter = consoleMode === 'raw' ? null : createDevConsoleFormatter({
    write: (text) => process.stdout.write(text),
    getColumns: () => process.stdout.columns,
    color: !process.env.NO_COLOR,
    verbose: consoleMode === 'verbose',
    hiddenEventPrefixes: resolveHiddenEventPrefixes(process.env),
  });

  // Keep the attached-parent spawn pattern: a detached Electron child gets
  // reaped when the launching terminal/agent session ends mid-test.
  const child = spawn(electronPath, ['.', ...forwardedArgs], {
    stdio: formatter ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    env,
    cwd: __dirname,
  });

  if (formatter) {
    formatter.notice(
      'Readable dev console: repeats fold into a count, quiet events are hidden. '
        + 'JENNY_DEV_CONSOLE=verbose shows everything, =raw prints the JSON lines.'
    );
    child.stdout.on('data', (chunk) => formatter.push(chunk, 'stdout'));
    child.stderr.on('data', (chunk) => formatter.push(chunk, 'stderr'));
    // Ctrl+C reaches Electron through the shared console. The launcher holds
    // the other end of its output pipes, so it stays to print the shutdown;
    // a second Ctrl+C closes the launcher without waiting.
    let interrupts = 0;
    process.on('SIGINT', () => {
      interrupts += 1;
      if (interrupts > 1) process.exit(130);
      formatter.notice('Stopping Jenny... (Ctrl+C again closes this window without waiting)');
    });
  }

  child.on('error', (error) => {
    console.error(`Jenny launcher failed to start Electron: ${String((error && error.message) || error)}`);
    process.exit(1);
  });

  child.on('close', (code, signal) => {
    if (formatter) formatter.end();
    process.exit(resolveChildExitCode(code, signal));
  });
}

// Only spawn Electron when run as the entry script; `require()` (tests) gets the
// pure resolver without launching anything.
if (require.main === module) {
  launch();
}

module.exports = { PRELOAD_CHECKED_ENV, resolveLaunch, resolveAgentWorkspaceRoot, resolveChildExitCode };
