'use strict';

// Row 286 B1 (D5): which files a helper wrote itself, for its worktree's own record. Files Git ignores are what a test
// run or an install leaves behind, so they do not keep a worktree; one the helper wrote with a file tool does. The path
// is recorded before the call runs. The record lives in the worktree's own folder under `.git/worktrees`: it is never
// content, a follow-up in the same worktree goes on with it, and it goes with the worktree. No record, one that cannot
// be read or one that is full reads as unknown, and an unknown worktree with ignored files waits for the owner.
// A command of the helper can write there too, so Jenny keeps a digest of what she wrote herself and any other text
// also reads as unknown (JB-624). The digest is in memory: after a restart the file is taken as it is.

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { resolveGitCommonDirSync } = require('../worktree-git-link');

const RECORD = 'jenny-typed-edits';
const MAX_BYTES = 1024 * 1024;
const MAX_KNOWN = 256; // more only while that many worktrees are there

const written = new Map(); // record file -> running hash of what this process knows is in it
const digest = (hash) => hash.copy().digest('hex');

function remember(file, hash) {
  written.delete(file);
  written.set(file, hash);
  if (written.size <= MAX_KNOWN) return;
  // Only of worktrees that are gone: a record dropped here would be taken from disk as it is.
  for (const known of written.keys()) if (!fs.existsSync(known)) written.delete(known);
}

/** The record's bytes, or an error when it is not what this process wrote. */
function readRecord(file) {
  const bytes = fs.readFileSync(file);
  const hash = createHash('sha256').update(bytes);
  if (!written.has(file)) remember(file, hash);
  else if (digest(written.get(file)) !== digest(hash)) throw new Error('changed by something else');
  return bytes;
}

/** The record's file for this worktree, or null when it is not a linked worktree. */
function recordFile(root) {
  const link = resolveGitCommonDirSync(root);
  return link.ok && link.isLinked ? path.join(link.gitDir, RECORD) : null;
}

/** A new worktree starts with an empty record. One that could not be made reads as unknown. */
function startTypedEdits(root) {
  try {
    const file = recordFile(root);
    fs.writeFileSync(file, '', { flag: 'wx' });
    remember(file, createHash('sha256'));
  } catch { /* unknown: it waits for the owner */ }
}

function pathsOf(toolName, args) {
  if (toolName === 'write_file' || toolName === 'edit_file') return [args?.path ?? args?.file_path];
  if (toolName !== 'move_file') return [];
  return Array.isArray(args?.moves) ? args.moves.map((move) => move?.destination) : [args?.destination];
}

/** Records the files this call is about to write. False when they could not be recorded: then it must not run. */
function noteTypedEdit(root, toolName, args) {
  const named = pathsOf(toolName, args).filter((file) => typeof file === 'string' && file);
  if (!named.length) return true;
  try {
    const file = recordFile(root);
    // An older worktree has none, and a full one stays full: both already read as unknown.
    if (!file || !fs.existsSync(file) || fs.statSync(file).size >= MAX_BYTES) return true;
    const lines = named.map((name) => `${JSON.stringify(name)}\n`).join('');
    if (!written.has(file)) readRecord(file); // the first edit after a restart
    fs.appendFileSync(file, lines);
    written.get(file).update(lines);
    return true;
  } catch { return false; }
}

const fold = (name) => (process.platform === 'linux' ? name : name.toLowerCase());

const foldersOver = (name) => name.split('/').slice(0, -1).map((_part, index, parts) => parts.slice(0, index + 1).join('/'));

/** Whether the helper wrote one of these ignored entries (`dir/` for a whole folder), or it is not known. */
function wroteIgnored(root, ignored) {
  if (!ignored.length) return false;
  try {
    const bytes = readRecord(recordFile(root));
    if (bytes.length >= MAX_BYTES) return true;
    const text = bytes.toString('utf8');
    const wrote = new Set(); // each file it wrote
    const above = new Set(); // and every folder over one
    for (const line of new Set(text.split('\n').filter(Boolean))) {
      const file = fold(path.relative(root, path.resolve(root, JSON.parse(line))).split(path.sep).join('/'));
      wrote.add(file);
      for (const folder of foldersOver(file)) above.add(folder);
    }
    return ignored.some((entry) => {
      const name = fold(entry.replace(/\/$/u, ''));
      return wrote.has(name) || above.has(name) || foldersOver(name).some((folder) => wrote.has(folder));
    });
  } catch { return true; }
}

module.exports = { noteTypedEdit, recordFile, startTypedEdits, wroteIgnored };
