#!/usr/bin/env node
'use strict';

// Row 216 step 2.3: after `models`, `engines` and `runtimes` were moved from the
// profile into a storage root, point shell-config.json at the root in one write:
// the saved model and runtime paths under <profile>\models and <profile>\runtimes
// are remapped to <root>\models and <root>\runtimes, and storage.modelsFolder is
// set to <root>. Writes <file>.pre-models.bak first and refuses if it exists.
// Refuses a different storage.modelsFolder already set, and checks that the app's
// own normalizer keeps the new value.
//
//   node set-models-folder.js --profile <dir> --root <dir> [--dry-run]

const fs = require('fs');
const path = require('path');
const { planFile, remapShellConfig, writePlan } = require('./remap-config');
const { normalizeState } = require('../../../services/shell-config-state');

const BACKUP_SUFFIX = '.pre-models.bak';
const FOLDERS = ['models', 'runtimes'];

function fold(text, platform) {
  return platform === 'win32' ? String(text).toLowerCase() : String(text);
}

// Pure: { json, changes }. Throws when another storage root is already set.
function setModelsFolder(json, profile, root, opts = {}) {
  const platform = opts.platform || process.platform;
  const existsSync = opts.existsSync || fs.existsSync;
  let out = json;
  const changes = [];
  for (const name of FOLDERS) {
    const result = remapShellConfig(out, path.join(profile, name), path.join(root, name), { platform, existsSync });
    out = result.json;
    changes.push(...result.changes);
  }
  if (out === json) out = structuredClone(json);
  const storage = out.storage && typeof out.storage === 'object' && !Array.isArray(out.storage) ? out.storage : {};
  const previous = typeof storage.modelsFolder === 'string' ? storage.modelsFolder.trim() : '';
  if (previous && fold(path.resolve(previous), platform) !== fold(path.resolve(root), platform)) {
    throw new Error(`storage.modelsFolder is already ${previous}; refusing to replace it`);
  }
  if (previous !== root) {
    out.storage = { ...storage, modelsFolder: root };
    changes.push({ field: 'storage.modelsFolder', from: previous, to: root, targetExists: Boolean(existsSync(root)) });
  }
  if (normalizeState(out).storage.modelsFolder !== root) {
    throw new Error(`the app would not keep storage.modelsFolder = ${root} (not a local absolute folder path?)`);
  }
  return { json: out, changes };
}

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--profile' || arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a folder`);
      args[arg.slice(2)] = path.resolve(value);
      i += 1;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!args.profile || !args.root) throw new Error('usage: set-models-folder.js --profile <dir> --root <dir> [--dry-run]');
  return args;
}

function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const ctx = { platform: io.platform || process.platform, existsSync: io.existsSync || fs.existsSync };
  try {
    const args = parseArgs(argv);
    const file = path.join(args.profile, 'shell-config.json');
    if (!fs.existsSync(file)) throw new Error(`${file} does not exist`);
    const plan = planFile(file, (json) => setModelsFolder(json, args.profile, args.root, ctx), { old: args.profile, new: args.root }, ctx);
    stdout.write(`${file}: ${plan.changes.length} change(s)\n`);
    for (const change of plan.changes) {
      stdout.write(`  ${change.field}: ${change.from} -> ${change.to}${change.targetExists ? '' : ' [missing]'}\n`);
    }
    if (args.dryRun || !plan.changes.length) {
      stdout.write(args.dryRun ? 'dry run: nothing written\n' : 'nothing to change\n');
      return 0;
    }
    if (fs.existsSync(file + BACKUP_SUFFIX)) throw new Error(`${file + BACKUP_SUFFIX} already exists; refusing to overwrite a backup`);
    writePlan(plan, BACKUP_SUFFIX);
    stdout.write(`wrote ${file} (backup ${file + BACKUP_SUFFIX})\n`);
    return 0;
  } catch (error) {
    stderr.write(`set-models-folder: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = { setModelsFolder, runCli };
