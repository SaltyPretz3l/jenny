#!/usr/bin/env node
'use strict';

// Row 216 step 1.5: after the profile is copied to its new folder, rewrite the
// saved absolute paths that still name the old one.
//
//   shell-config.json                  localEngines.openaiCompatible.managed.perModel[*].modelPath / .runtimePath
//                                      localEngines.openaiCompatible.managed.lastPickDir
//   team-host/profile/projects.json    projects[*].root_path, and root_id derived from it
//
// Three classes: under the old root -> mapped; elsewhere -> untouched; mapped but
// the mapped target is missing -> mapped and reported. A value that names the old
// root twice is refused, never guessed. Session history is never touched.
//
//   node remap-config.js --old <dir> --new <dir> --profile <dir> [--dry-run]

const fs = require('fs');
const path = require('path');
const { validateProjectDocument } = require('../../../services/projects/project-schema');
const { workspaceRootId } = require('../../../services/workspace-root-identity');

const SEPARATOR = /[\\/]/;
const SHELL_CONFIG_FILE = 'shell-config.json';
const PROJECTS_FILE = path.join('team-host', 'profile', 'projects.json');
const BACKUP_SUFFIX = '.pre-move.bak';
const TEMP_SUFFIX = '.tmp-remap';
const BOM_CHAR = '\ufeff';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stripTrailingSeparators(root) {
  return String(root).replace(/[\\/]+$/, '');
}

function fold(text, platform) {
  return platform === 'win32' ? text.toLowerCase() : text;
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

// { value, mapped }. Mapped only when value is oldRoot or oldRoot plus a
// separator and more. Throws, naming `field`, when oldRoot appears twice.
function remapValue(value, oldRoot, newRoot, { platform = process.platform, field = 'value' } = {}) {
  if (typeof value !== 'string' || !value) return { value, mapped: false };
  const oldBase = stripTrailingSeparators(oldRoot);
  const newBase = stripTrailingSeparators(newRoot);
  if (!oldBase || !newBase) throw new Error('remap needs a non-empty old root and new root');
  const foldedValue = fold(value, platform);
  const foldedOld = fold(oldBase, platform);
  if (!foldedValue.startsWith(foldedOld)) return { value, mapped: false };
  const remainder = value.slice(oldBase.length);
  if (remainder && !SEPARATOR.test(remainder[0])) return { value, mapped: false };
  if (countOccurrences(foldedValue, foldedOld) > 1) {
    throw new Error(`remap refused: ${field} names the old root more than once (${value})`);
  }
  return { value: newBase + remainder, mapped: true };
}

function makeContext(oldRoot, newRoot, { platform = process.platform, existsSync = fs.existsSync } = {}) {
  return { oldRoot, newRoot, platform, existsSync };
}

function mapString(holder, key, fieldPath, ctx, changes) {
  const from = holder[key];
  const result = remapValue(from, ctx.oldRoot, ctx.newRoot, { platform: ctx.platform, field: fieldPath });
  if (!result.mapped) return;
  holder[key] = result.value;
  changes.push({ field: fieldPath, from, to: result.value, targetExists: Boolean(ctx.existsSync(result.value)) });
}

function remapShellConfig(json, oldRoot, newRoot, opts = {}) {
  const out = structuredClone(json);
  const changes = [];
  const ctx = makeContext(oldRoot, newRoot, opts);
  const managed = isRecord(out) && isRecord(out.localEngines) && isRecord(out.localEngines.openaiCompatible)
    ? out.localEngines.openaiCompatible.managed
    : null;
  if (!isRecord(managed)) return { json: out, changes };
  const base = 'localEngines.openaiCompatible.managed';
  if (isRecord(managed.perModel)) {
    for (const token of Object.keys(managed.perModel)) {
      const entry = managed.perModel[token];
      if (!isRecord(entry)) continue;
      mapString(entry, 'modelPath', `${base}.perModel.${token}.modelPath`, ctx, changes);
      mapString(entry, 'runtimePath', `${base}.perModel.${token}.runtimePath`, ctx, changes);
    }
  }
  mapString(managed, 'lastPickDir', `${base}.lastPickDir`, ctx, changes);
  return { json: out, changes };
}

// root_id is derived from root_path, and the project store rejects the whole file when the two disagree, so a
// mapped root_path takes the root_id the app derives. A document the store accepted must still be accepted.
function remapProjects(json, oldRoot, newRoot, opts = {}) {
  const out = structuredClone(json);
  const changes = [];
  const ctx = makeContext(oldRoot, newRoot, opts);
  if (isRecord(out) && isRecord(out.projects)) {
    for (const id of Object.keys(out.projects)) {
      const record = out.projects[id];
      if (!isRecord(record)) continue;
      const before = changes.length;
      mapString(record, 'root_path', `projects.${id}.root_path`, ctx, changes);
      if (changes.length === before || !Object.prototype.hasOwnProperty.call(record, 'root_id')) continue;
      const rootId = workspaceRootId(record.root_path, { platform: ctx.platform });
      if (rootId === record.root_id) continue;
      changes.push({ field: `projects.${id}.root_id`, from: record.root_id, to: rootId, targetExists: true });
      record.root_id = rootId;
    }
  }
  if (changes.length && validateProjectDocument(json).ok && !validateProjectDocument(out).ok) {
    throw new Error('remap refused: the project store would reject the remapped projects.json');
  }
  return { json: out, changes };
}

// 2 or 4 (or another count) spaces, or a tab, from the first indented line; default 2.
function detectIndent(text) {
  const match = /^([ \t]+)\S/m.exec(text);
  if (!match) return 2;
  if (match[1][0] === '\t') return '\t';
  return match[1].length >= 1 && match[1].length <= 8 ? match[1].length : 2;
}

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--old' || arg === '--new' || arg === '--profile') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a folder`);
      args[arg.slice(2)] = value;
      i += 1;
    } else throw new Error(`unknown argument ${arg}`);
  }
  for (const required of ['old', 'new', 'profile']) {
    if (!args[required]) throw new Error(`missing --${required} <dir>`);
  }
  return args;
}

// Reads one config file into a plan: the new text to write, or null when nothing changes.
function planFile(file, remap, args, ctx) {
  if (!fs.existsSync(file)) return null;
  const original = fs.readFileSync(file);
  const bom = original.length >= 3 && original[0] === 0xef && original[1] === 0xbb && original[2] === 0xbf;
  const text = original.toString('utf8').slice(bom ? 1 : 0);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not readable JSON: ${error.message}`, { cause: error });
  }
  let result;
  try {
    result = remap(parsed, args.old, args.new, { platform: ctx.platform, existsSync: ctx.existsSync });
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
  if (!result.changes.length) return { file, changes: [], output: null };
  let body = JSON.stringify(result.json, null, detectIndent(text));
  if (text.includes('\r\n')) body = body.replace(/\n/g, '\r\n');
  const trailing = /\r?\n$/.exec(text);
  const output = Buffer.from(`${bom ? BOM_CHAR : ''}${body}${trailing ? trailing[0] : ''}`, 'utf8');
  return { file, changes: result.changes, original, output };
}

function writePlan(plan, backupSuffix = BACKUP_SUFFIX) {
  const backup = plan.file + backupSuffix;
  const temp = plan.file + TEMP_SUFFIX;
  fs.writeFileSync(backup, plan.original, { flag: 'wx' });
  fs.writeFileSync(temp, plan.output);
  fs.renameSync(temp, plan.file);
}

function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const ctx = { platform: io.platform || process.platform, existsSync: io.existsSync || fs.existsSync };
  try {
    const args = parseArgs(argv);
    if (!fs.existsSync(args.profile) || !fs.statSync(args.profile).isDirectory()) {
      throw new Error(`--profile ${args.profile} is not a folder`);
    }
    if (fold(stripTrailingSeparators(args.old), ctx.platform) === fold(stripTrailingSeparators(args.new), ctx.platform)) {
      throw new Error('--old and --new are the same folder');
    }
    const targets = [
      [path.join(args.profile, SHELL_CONFIG_FILE), remapShellConfig],
      [path.join(args.profile, PROJECTS_FILE), remapProjects],
    ];
    // Plan everything first so a refusal on one file leaves both untouched.
    const plans = [];
    for (const [file, remap] of targets) {
      const plan = planFile(file, remap, args, ctx);
      if (plan) plans.push(plan);
    }
    for (const plan of plans) {
      stdout.write(`${plan.file}: ${plan.changes.length} change(s)\n`);
      for (const change of plan.changes) {
        stdout.write(`  ${change.field}: ${change.from} -> ${change.to}${change.targetExists ? '' : ' [missing]'}\n`);
      }
    }
    const changed = plans.filter((plan) => plan.changes.length);
    if (args.dryRun) {
      stdout.write('dry run: nothing written\n');
      return 0;
    }
    for (const plan of changed) {
      if (fs.existsSync(plan.file + BACKUP_SUFFIX)) throw new Error(`${plan.file + BACKUP_SUFFIX} already exists; refusing to overwrite a backup`);
    }
    for (const plan of changed) writePlan(plan);
    stdout.write(`remapped ${changed.length} file(s)\n`);
    return 0;
  } catch (error) {
    stderr.write(`remap-config: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = { remapValue, remapShellConfig, remapProjects, detectIndent, planFile, writePlan, runCli };
