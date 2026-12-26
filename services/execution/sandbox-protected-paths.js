'use strict';
// Row 106: which paths the synced-workspace sandbox never writes back into the folder, and which it
// never copies into the Linux mirror. Names are compared after an NTFS-style fold (Unicode compatibility
// form, upper then lower case, trailing dots and spaces stripped) so `.GIT`, `.gıt` and `.git.` all
// mean `.git`. Spellings Windows resolves to another name (8.3 short names like GIT~1, reserved device
// names, trailing dots or spaces) are refused outright by componentProblem rather than folded.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { expandHome } = require('../tools/file-access-target');

// `head`: a HEAD file beside objects/ and refs/ makes any folder a repository git honours, config and
// hooks included, so no command may write one back.
const PROTECTED_NAMES = Object.freeze(['.git', '.jenny', '.husky', 'node_modules', '.venv', 'venv', 'head']);
const SYNC_EXCLUDED_NAMES = Object.freeze(['.git', '.jenny', '.venv', 'venv']);
const RESERVED_BASE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/u;
// Control bytes, the Windows-invalid set and both separators.
const INVALID_BYTES = /[\u0000-\u001f<>:"|?*\\/]/u; // eslint-disable-line no-control-regex
const MAX_COMPONENT_BYTES = 255;
const MAX_PATH_BYTES = 4096;
const MAX_DEPTH = 64;
const CONFIG_LIMIT = 1024 * 1024;
const MAX_CONFIG_FILES = 16;

function foldName(name) {
  return String(name).normalize('NFKC').toUpperCase().toLowerCase().replace(/[. ]+$/u, '');
}

function componentProblem(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return 'path_invalid';
  if (INVALID_BYTES.test(name) || /[. ]$/u.test(name) || Buffer.byteLength(name) > MAX_COMPONENT_BYTES) return 'path_invalid';
  // An 8.3 short name (GIT~1, PROGRA~1.TXT) can alias any long name on NTFS.
  if (/~[0-9]/u.test(name)) return 'path_short_name';
  if (RESERVED_BASE.test(foldName(name).split('.')[0].trimEnd())) return 'path_reserved_name';
  return null;
}

function validateRelativePath(relative) {
  if (typeof relative !== 'string' || relative.includes('\0') || Buffer.byteLength(relative) > MAX_PATH_BYTES) {
    return { ok: false, reason: 'path_invalid' };
  }
  const components = relative.split('/');
  if (components.length > MAX_DEPTH) return { ok: false, reason: 'path_invalid' };
  for (const component of components) {
    const problem = componentProblem(component);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true, components };
}

function foldedComponents(relative) {
  return String(relative).split('/').map(foldName);
}

function normalizeList(values) {
  const seen = new Set();
  for (const value of values || []) {
    if (typeof value === 'string' && value && validateRelativePath(value).ok) seen.add(value);
  }
  return [...seen].sort();
}

// hooks: the core.hooksPath folder; includes: in-root git config include files; gitDirs: in-root git
// directories named by a gitfile (`gitdir: .bare`) or by its `commondir`. All are root-relative POSIX paths.
function protectionPolicy({ hooks = [], includes = [], gitDirs = [] } = {}) {
  return { hooks: normalizeList(hooks), includes: normalizeList(includes), gitDirs: normalizeList(gitDirs) };
}

function startsWithPath(components, prefix) {
  const folded = foldedComponents(prefix);
  return folded.length <= components.length && folded.every((part, index) => components[index] === part);
}

function isProtected(relative, policy = protectionPolicy()) {
  const components = foldedComponents(relative);
  if (components.some((part) => PROTECTED_NAMES.includes(part))) return true;
  return [...policy.hooks, ...policy.includes, ...policy.gitDirs].some((prefix) => startsWithPath(components, prefix));
}

function isSyncExcluded(relative, policy = protectionPolicy()) {
  const components = foldedComponents(relative);
  if (components.some((part) => SYNC_EXCLUDED_NAMES.includes(part))) return true;
  return policy.gitDirs.some((prefix) => startsWithPath(components, prefix));
}

// The folder-relative POSIX form of `target`, or null when it leaves the root.
function insideRelative(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  const posix = relative.split(path.sep).join('/');
  return validateRelativePath(posix).ok ? posix : null;
}

async function readSmallRegular(file, limit) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > limit) return null;
    return await fs.readFile(file, 'utf8');
  } catch { return null; }
}

const SECTION_LINE = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\s*\]\s*(.*)$/u;
const PAIR_LINE = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/u;

// One value as git reads it, from `text` on line `at`: quotes open anywhere, `;` or `#` outside them ends it, a
// backslash escapes the next character and, at the end of a line, carries the value onto the next one.
function readValue(lines, at, text) {
  let value = '';
  let quoted = false;
  let line = at;
  let rest = text;
  for (let index = 0; index < rest.length; index += 1) {
    const char = rest[index];
    if (char === '\\') {
      if (index + 1 < rest.length) {
        index += 1;
        value += rest[index];
      } else if (line + 1 < lines.length) {
        line += 1;
        rest = lines[line];
        index = -1;
      }
    } else if (char === '"') quoted = !quoted;
    else if ((char === ';' || char === '#') && !quoted) break;
    else value += char;
  }
  return { value: value.trim(), line };
}

// A deliberately small reader for the three keys that matter here; git's own parser is never run.
function configPaths(text) {
  const result = { hooks: [], includes: [] };
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  let section = '';
  for (let at = 0; at < lines.length; at += 1) {
    let line = lines[at].trim();
    const header = SECTION_LINE.exec(line);
    // git also reads a pair that follows the section's name on the same line.
    if (header) { section = header[1].toLowerCase(); line = header[2]; }
    const pair = PAIR_LINE.exec(line);
    if (!pair) continue;
    const key = pair[1].toLowerCase();
    const read = readValue(lines, at, pair[2]);
    at = read.line;
    if (!read.value) continue;
    if (section === 'core' && key === 'hookspath') result.hooks.push(read.value);
    if ((section === 'include' || section === 'includeif') && key === 'path') result.includes.push(read.value);
  }
  return result;
}

// The path with links and junctions resolved; a tail that is not there yet stays as written.
async function realPath(target) {
  try { return await fs.realpath(target); } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(await realPath(parent), path.basename(target));
  }
}

const isUnc = (file) => /^[\\/]{2}/u.test(file);

// The root-relative spellings of `target`: as written and with links resolved. A network path is not resolved for a
// local folder, which would sign in to another computer.
async function placesInRoot(root, target) {
  const spellings = [target];
  if (!isUnc(target) || isUnc(root)) spellings.push(await realPath(target));
  return spellings.map((spelling) => insideRelative(root, spelling)).filter(Boolean);
}

// The checkout holding `root` (null outside a repository): its top folder, its git dir and the common dir a linked
// worktree shares. As git does, it is looked for in the root and then in each folder above it.
async function findCheckout(root) {
  for (let top = root; ; top = path.dirname(top)) {
    const dotGit = path.join(top, '.git');
    const info = await fs.stat(dotGit).catch(() => null);
    if (info?.isDirectory()) return { top, gitDir: dotGit, commonDir: dotGit };
    const pointer = info?.isFile() ? /^gitdir:\s*(.+?)\s*$/mu.exec(await readSmallRegular(dotGit, 4096) || '')?.[1] : null;
    if (pointer) {
      const gitDir = path.resolve(top, pointer);
      const common = (await readSmallRegular(path.join(gitDir, 'commondir'), 4096) || '').trim();
      return { top, gitDir, commonDir: common ? path.resolve(gitDir, common) : gitDir };
    }
    if (path.dirname(top) === top) return null;
  }
}

// Every config file git reads for this checkout: the user's global files, the shared config and the
// worktree's own, then their include files (relative includes resolve against the including file).
async function discoverProtectionPolicy(folder) {
  const root = await realPath(path.resolve(folder));
  const checkout = await findCheckout(root);
  if (!checkout) return protectionPolicy();
  const { top, gitDir, commonDir } = checkout;
  const gitDirs = [];
  for (const directory of [gitDir, commonDir]) {
    // `.git` itself is protected by its name.
    gitDirs.push(...(await placesInRoot(root, directory)).filter((place) => place !== '.git'));
  }
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const queue = [path.join(xdg, 'git', 'config'), path.join(home, '.gitconfig'), path.join(commonDir, 'config'),
    path.join(commonDir, 'config.worktree'), path.join(gitDir, 'config.worktree')];
  const seen = new Set();
  const hooks = [];
  const includes = [];
  while (queue.length && seen.size < MAX_CONFIG_FILES) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = await readSmallRegular(file, CONFIG_LIMIT);
    if (!text) continue;
    const found = configPaths(text);
    // git resolves a relative hooks folder against the top of the checkout, not the folder opened.
    for (const value of found.hooks) hooks.push(...await placesInRoot(root, path.resolve(top, expandHome(value, home))));
    for (const value of found.includes) {
      const target = path.resolve(path.dirname(file), expandHome(value, home));
      includes.push(...await placesInRoot(root, target));
      queue.push(target);
    }
  }
  return protectionPolicy({ hooks, includes, gitDirs });
}

// A gitfile met during the walk (`sub/.git` holding `gitdir: ../.bare`) names another in-root gitdir.
function gitDirFromGitfile(root, gitfileRelative, text) {
  const pointer = /^gitdir:\s*(.+?)\s*$/mu.exec(String(text || ''))?.[1];
  if (!pointer) return null;
  const directory = path.dirname(path.join(root, ...gitfileRelative.split('/')));
  return insideRelative(root, path.resolve(directory, pointer));
}

module.exports = { PROTECTED_NAMES, SYNC_EXCLUDED_NAMES, foldName, componentProblem, validateRelativePath,
  protectionPolicy, isProtected, isSyncExcluded, discoverProtectionPolicy, gitDirFromGitfile, insideRelative };
