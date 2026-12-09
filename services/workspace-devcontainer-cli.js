'use strict';

// Row 224 Track D, slice D1b: where the owner's own `devcontainer` CLI and `docker` are.
//
// Jenny never downloads either (owner decision). They are looked for on the PATH of the
// environment the CLI will run in, without a shell. The answer is a program and its
// arguments, never a `.cmd` or `.bat`: the helper refuses those, so an npm launcher on
// Windows is resolved to `node.exe <package script>`. Nothing is started; only file
// metadata is read.

const fs = require('node:fs');
const path = require('node:path');

const CLI_SCRIPT_PARTS = Object.freeze(['node_modules', '@devcontainers', 'cli', 'devcontainer.js']);

function pathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

// The PATH value: any spelling of the name on Windows, exactly `PATH` elsewhere.
function pathValue(env, platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform !== 'win32') return typeof env.PATH === 'string' ? env.PATH : '';
  const name = Object.keys(env).find((key) => key.toLowerCase() === 'path' && typeof env[key] === 'string');
  return name ? env[name] : '';
}

// The absolute PATH entries in order; empty and relative ones are skipped, so a folder
// the process happens to run from never wins over the real PATH.
function pathEntries(env, platform) {
  const api = pathApi(platform);
  return pathValue(env, platform).split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.replace(/^"|"$/gu, ''))
    .filter((entry) => entry && api.isAbsolute(entry));
}

/**
 * @param {object} [options]
 * @param {object} [options.env] the environment whose PATH is searched
 * @param {string} [options.platform]
 * @param {{ statSync: Function, realpathSync?: Function, accessSync?: Function }} [options.fsImpl]
 * @returns {{ cli: { program: string, args: string[] } | null, docker: { program: string } | null }}
 */
function findDevcontainerTools({ env = process.env, platform = process.platform, fsImpl = fs } = {}) {
  const api = pathApi(platform);
  const entries = pathEntries(env, platform);

  function isFile(candidate) {
    try {
      if (!fsImpl.statSync(candidate).isFile()) return false;
      if (platform !== 'win32' && typeof fsImpl.accessSync === 'function') fsImpl.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch (_error) {
      return false;
    }
  }

  function firstFile(name, directories = entries) {
    for (const directory of directories) {
      const candidate = api.join(directory, name);
      if (isFile(candidate)) return candidate;
    }
    return null;
  }

  function findCliWin32() {
    for (const directory of entries) {
      const exe = api.join(directory, 'devcontainer.exe');
      if (isFile(exe)) return { program: exe, args: [] };
      if (!isFile(api.join(directory, 'devcontainer.cmd'))) continue;
      const script = api.join(directory, ...CLI_SCRIPT_PARTS);
      if (!isFile(script)) continue;
      const node = firstFile('node.exe', [directory]) || firstFile('node.exe');
      if (node) return { program: node, args: [script] };
    }
    return null;
  }

  function findCliPosix() {
    const launcher = firstFile('devcontainer');
    if (!launcher) return null;
    let program = launcher;
    try { program = fsImpl.realpathSync(launcher); } catch (_error) { /* the launcher itself is the program */ }
    return { program, args: [] };
  }

  const docker = firstFile(platform === 'win32' ? 'docker.exe' : 'docker');
  return {
    cli: platform === 'win32' ? findCliWin32() : findCliPosix(),
    docker: docker ? { program: docker } : null,
  };
}

module.exports = { findDevcontainerTools };
