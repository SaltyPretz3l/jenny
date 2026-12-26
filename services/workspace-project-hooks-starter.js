'use strict';
// Row 244: the file behind "Create a starter hook" (Settings > Permissions > Project hooks).
// It is written once, never over an existing file, and starts untrusted like any other hook.

const fs = require('node:fs');
const path = require('node:path');

const { ensureJennyDirGitignore } = require('./jenny-project-dir');
const { HOOKS_DIR, HOOKS_FILE } = require('./workspace-project-hooks');

// One line, so the example needs no second file: it asks before a command that pushes. `-I` keeps Python from
// importing modules out of the project folder, where a planted json.py would run inside a trusted hook.
const EXAMPLE_CODE = "import json,sys; c=json.load(sys.stdin)['tool_input'].get('command',''); "
  + "print(json.dumps({'decision':'ask','reason':'This command pushes to a remote.'}) if 'git push' in c else '')";

function starterText() {
  return `${JSON.stringify({
    version: 1,
    hooks: [{
      id: 'ask-before-push',
      event: 'pre_tool',
      matcher: 'run_command',
      command: [process.platform === 'win32' ? 'python' : 'python3', '-I', '-c', EXAMPLE_CODE],
      files: [],
      timeout_seconds: 10,
    }],
  }, null, 2)}\n`;
}

/** @returns {Promise<{ ok: true } | { ok: false, code: 'exists'|'unsafe_path'|'write_failed' }>} */
async function createStarterHooks(root) {
  try {
    const folder = path.join(await fs.promises.realpath(root), HOOKS_DIR);
    await fs.promises.mkdir(folder).catch((error) => { if (error?.code !== 'EEXIST') throw error; });
    if (!(await fs.promises.lstat(folder)).isDirectory()) return { ok: false, code: 'unsafe_path' };
    await ensureJennyDirGitignore(folder);
    // Exclusive create: refuses an existing file and a link planted at that name.
    await fs.promises.writeFile(path.join(folder, HOOKS_FILE), starterText(), { flag: 'wx' });
    return { ok: true };
  } catch (error) {
    return { ok: false, code: error?.code === 'EEXIST' ? 'exists' : 'write_failed' };
  }
}

module.exports = { createStarterHooks };
