const fs = require('fs');
const { execFile, execFileSync, spawnSync } = require('child_process');

const { sanitizeSpawnEnv } = require('./sanitize-spawn-env');

const capabilityCache = new Map();

function parseSpecTypeValues(helpText) {
  if (typeof helpText !== 'string' || !helpText) {
    return [];
  }
  // Two help layouts exist: build 8846 prints a bracketed pipe list
  // (`--spec-type [none|ngram-cache|...]`); build 10749+ prints a bare
  // comma list (`--spec-type none,draft-simple,draft-mtp,...`). Accept both.
  // Anchored to the option's own line (`^[ \t]*--spec-type`), so a prose
  // cross-reference inside another option's description can never shadow the
  // real definition. Tolerates a future short alias (`--spec-type, -st`). The
  // bracketed list may wrap onto the next line; the bare list must START on
  // the flag line and be lowercase, and continues across a wrap only through a
  // trailing separator, and must be the last thing on its line — so neither
  // an uppercase placeholder (`--spec-type TYPE`) nor same-line description
  // text (`--spec-type draft-mtp requires ...`) can be read as values:
  // unparsed fails closed.
  const match = helpText.match(
    /^[ \t]*--spec-type\b(?:,[ \t]*-{1,2}[a-z][a-z-]*)*(?:\s*(\[[^\]]*\])|[ \t]+((?:[a-z0-9-]+[,|]\s*)*[a-z0-9-]+)(?=[ \t]*$))/m
  );
  if (!match) {
    return [];
  }

  const values = [];
  const list = (match[1] || match[2] || '').replace(/^\[|\]$/g, '');
  for (const rawValue of list.split(/[|,]/)) {
    const value = rawValue.trim();
    if (/^[a-z0-9-]{1,32}$/.test(value)) {
      values.push(value);
      if (values.length === 64) {
        break;
      }
    }
  }
  return values;
}

function parseServerBuild(versionText) {
  if (typeof versionText !== 'string' || !versionText) {
    return { build: 0, commit: '' };
  }
  // build 8846:   `version: 8846 (bcdcc1044)`
  // build 10749+: `version: 0.3.0-dev (build 10749, commit dfc29b64e)` — the
  // commit clause is optional so a banner without it still yields the build.
  const match = versionText.match(
    /^\s*version:\s*(?:(\d+)\s*\(([^)]*)\)|\S+\s*\(build\s+(\d+)(?:,\s*commit\s+([^)\s]*))?\s*\))/mi
  );
  if (!match) {
    return { build: 0, commit: '' };
  }

  const build = Number(match[1] || match[3]);
  const commitCandidate = String(match[2] || match[4] || '').trim().slice(0, 40);
  return {
    build: Number.isSafeInteger(build) ? build : 0,
    commit: /^[0-9a-f]+$/i.test(commitCandidate) ? commitCandidate : '',
  };
}

// True when the build has `--load-mode` and lists `dio` among its values (both on the option's
// own lines, never a prose mention): an older build has neither and gets no load-mode argument.
function parseSupportsDirectLoad(helpText) {
  if (typeof helpText !== 'string' || !helpText) return false;
  const option = helpText.match(/^[ \t]*(?:-lm,[ \t]+)?--load-mode\b[^\n]*\n((?:[ \t]+[^\n]*\n?){0,16})/m);
  return Boolean(option) && /^[ \t]+- dio:/m.test(option[1]);
}

function parseSupportsKvUnified(helpText) {
  if (typeof helpText !== 'string' || !helpText) return false;
  return /^[ \t]*(?:-kvu,[ \t]+)?--kv-unified\b/m.test(helpText);
}

function parseSupportsCacheRam(helpText) {
  if (typeof helpText !== 'string' || !helpText) return false;
  return /^[ \t]*(?:-cram,[ \t]+)?--cache-ram\b/m.test(helpText);
}

// True when the build can be told to read special-token text in chat messages as plain text
// (`--no-chat-input-special`, llama.cpp v1.2.0; such builds parse it by default).
function parseSupportsChatInputSpecial(helpText) {
  if (typeof helpText !== 'string' || !helpText) return false;
  return /^[ \t]*--chat-input-special,[ \t]*--no-chat-input-special\b/m.test(helpText);
}

function failedResult(token) {
  return {
    ok: false,
    specTypes: [],
    supportsMtp: false,
    supportsDirectLoad: false,
    supportsKvUnified: false,
    supportsCacheRam: false,
    supportsChatInputSpecial: false,
    build: 0,
    commit: '',
    reason: `probe_failed:${token}`,
  };
}

function cacheResult(binaryPath, signature, result) {
  capabilityCache.delete(binaryPath);
  capabilityCache.set(binaryPath, { signature, result });
  // Row 142: the build chooser probes up to 32 candidates (16 trusted builds plus
  // failures); a smaller bound would re-spawn builds on each prepare() and evict the running one.
  if (capabilityCache.size > 40) {
    capabilityCache.delete(capabilityCache.keys().next().value);
  }
  return result;
}

function probeCapabilities(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const binaryPath = source.binaryPath;
  const execFileSyncImpl = source.execFileSyncImpl || execFileSync;
  const spawnSyncImpl = source.spawnSyncImpl || spawnSync;
  const fsImpl = source.fsImpl || fs;
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) {
    return failedResult('no_binary');
  }

  let stat;
  try {
    stat = fsImpl.statSync(binaryPath);
  } catch (_error) {
    return failedResult('no_binary');
  }

  const signature = `${stat.mtimeMs}:${stat.size}`;
  const cached = capabilityCache.get(binaryPath);
  if (cached && cached.signature === signature) {
    return cached.result;
  }

  const execOptions = probeExecOptions();
  let helpText;
  try {
    helpText = execFileSyncImpl(binaryPath, ['--help'], execOptions);
  } catch (_error) {
    return cacheResult(binaryPath, signature, failedResult('exec_error'));
  }

  // llama-server prints the version banner to STDERR and exits 0, so
  // execFileSync (stdout-only on success) never sees it — spawnSync captures
  // both streams regardless of exit code. Verified against the real binary.
  let versionText = '';
  try {
    const versionRun = spawnSyncImpl(binaryPath, ['--version'], execOptions);
    versionText = String((versionRun && versionRun.stdout) || '')
      + String((versionRun && versionRun.stderr) || '');
  } catch (_error) {
    /* provenance is best-effort; the help parse is the authority */
  }

  return cacheResult(binaryPath, signature, probedResult(helpText, versionText));
}

function probeExecOptions() {
  return {
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
    env: sanitizeSpawnEnv(process.env),
  };
}

function probedResult(helpText, versionText) {
  const specTypes = parseSpecTypeValues(helpText);
  const { build, commit } = parseServerBuild(versionText);
  return {
    ok: true,
    specTypes,
    supportsMtp: specTypes.includes('draft-mtp'),
    supportsDirectLoad: parseSupportsDirectLoad(helpText),
    supportsKvUnified: parseSupportsKvUnified(helpText),
    supportsCacheRam: parseSupportsCacheRam(helpText),
    supportsChatInputSpecial: parseSupportsChatInputSpecial(helpText),
    build,
    commit,
    reason: 'probed',
  };
}

function execFileResult(execFileImpl, binaryPath, args, options) {
  return new Promise((resolve) => {
    try {
      execFileImpl(binaryPath, args, options, (error, stdout, stderr) => {
        resolve({ error: error || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    } catch (error) {
      resolve({ error, stdout: '', stderr: '' });
    }
  });
}

// Non-blocking twin of probeCapabilities for main-process IPC (the runtime
// picker): same commands, parse and cache, so a later launch-time probe of the
// same unchanged binary spawns nothing. `retryFailed` re-probes a cached
// failure only (a first run slowed by an antivirus scan), never a success.
async function probeCapabilitiesAsync(options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const binaryPath = source.binaryPath;
  const execFileImpl = source.execFileImpl || execFile;
  const fsImpl = source.fsImpl || fs;
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) {
    return failedResult('no_binary');
  }
  let stat;
  try {
    stat = fsImpl.statSync(binaryPath);
  } catch (_error) {
    return failedResult('no_binary');
  }
  const signature = `${stat.mtimeMs}:${stat.size}`;
  const cached = capabilityCache.get(binaryPath);
  if (cached && cached.signature === signature && (cached.result.ok || source.retryFailed !== true)) {
    return cached.result;
  }
  const execOptions = probeExecOptions();
  const help = await execFileResult(execFileImpl, binaryPath, ['--help'], execOptions);
  if (help.error) {
    return cacheResult(binaryPath, signature, failedResult('exec_error'));
  }
  // The banner goes to STDERR with exit 0; the callback sees both streams.
  const version = await execFileResult(execFileImpl, binaryPath, ['--version'], execOptions);
  return cacheResult(binaryPath, signature, probedResult(help.stdout, version.stdout + version.stderr));
}

// The cached probe of an unchanged binary, or null. Never spawns: status
// labels read it on every poll.
function peekCapabilities(binaryPath, { fsImpl = fs } = {}) {
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) {
    return null;
  }
  const cached = capabilityCache.get(binaryPath);
  if (!cached) {
    return null;
  }
  try {
    const stat = fsImpl.statSync(binaryPath);
    return cached.signature === `${stat.mtimeMs}:${stat.size}` ? cached.result : null;
  } catch (_error) {
    return null;
  }
}

function supportsPrefillProgress(capability) {
  return capability?.ok === true && capability.build === 11513
    && /^71ad0590f(?:[0-9a-f]{0,31})$/i.test(capability.commit || "")
    && "71ad0590f4808b6202f9213d166913858c73b1bc".startsWith(capability.commit.toLowerCase());
}

module.exports = {
  supportsPrefillProgress,
  parseSpecTypeValues,
  parseServerBuild,
  parseSupportsDirectLoad,
  parseSupportsKvUnified,
  parseSupportsCacheRam,
  parseSupportsChatInputSpecial,
  peekCapabilities,
  probeCapabilities,
  probeCapabilitiesAsync,
};
