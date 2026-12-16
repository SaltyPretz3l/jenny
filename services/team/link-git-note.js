'use strict';

// The Git note of a linked folder (row 256, D4 B): the branch and the commit the folder stood at when it was last
// imported or updated, read with plain file reads, never a subprocess. `.git` must be a real directory of the
// folder (a `.git` file, as a worktree or submodule has, or a link gives no note); `HEAD` (at most 1 KiB) names a branch
// or holds a bare commit (a detached HEAD); a branch's commit comes from `.git/refs/heads/<name>` (at most 1 KiB) or
// `.git/packed-refs` (at most 1 MiB). Every file read stays inside the real `.git` and is bounded; anything else
// (unreadable, over a bound, not a 40-character lowercase hash) gives null. Nothing here logs, and nothing of `.git`
// is ever sent: the answer is stored on this PC's link record only.

const fs = require('node:fs');
const path = require('node:path');

const HEAD_BYTES = 1024;
const REF_BYTES = 1024;
const PACKED_BYTES = 1024 * 1024;
const BRANCH_CHARS = 200;
const COMMIT = /^[0-9a-f]{40}$/u;
// A plain ref name: no control character, no "..", no backslash, no "@{", no leading, trailing or doubled "/".
const BRANCH = /^(?![/.])(?!.*(?:\.\.|\/\/|@\{|\\|\/$|\.lock$))[^ ~^:?*[]+$/u;

const hasControl = (text) => [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
const branchName = (name) => typeof name === 'string' && name.length > 0 && name.length <= BRANCH_CHARS && BRANCH.test(name) && !hasControl(name);

// The file's text when it is a regular file inside `gitReal`, at most `max` bytes; else null.
async function readSmall(file, gitReal, max) {
  let handle;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > max) return null;
    const real = await fs.promises.realpath(file);
    if (!real.startsWith(gitReal + path.sep)) return null;
    handle = await fs.promises.open(file, 'r');
    const buffer = Buffer.allocUnsafe(max + 1);
    const { bytesRead } = await handle.read(buffer, 0, max + 1, 0);
    return bytesRead > max ? null : buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function packedCommit(text, ref) {
  for (const line of text.split(/\r?\n/u)) {
    if (line === '' || line[0] === '#' || line[0] === '^') continue;
    const space = line.indexOf(' ');
    if (space === 40 && line.slice(space + 1).trim() === ref && COMMIT.test(line.slice(0, 40))) return line.slice(0, 40);
  }
  return null;
}

/** `{ branch: string|null, commit }` for the folder (branch null: a detached HEAD), or null. */
async function readGitNote(folderPath) {
  try {
    const dir = path.join(folderPath, '.git');
    const stat = await fs.promises.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const gitReal = await fs.promises.realpath(dir);
    if (path.relative(await fs.promises.realpath(folderPath), gitReal) !== '.git') return null;
    const head = (await readSmall(path.join(dir, 'HEAD'), gitReal, HEAD_BYTES))?.trim();
    if (head === undefined) return null;
    if (COMMIT.test(head)) return { branch: null, commit: head };
    const named = /^ref:[ \t]*refs\/heads\/(.+)$/u.exec(head);
    if (!named || !branchName(named[1])) return null;
    const name = named[1];
    const loose = (await readSmall(path.join(dir, 'refs', 'heads', ...name.split('/')), gitReal, REF_BYTES))?.trim();
    if (loose !== undefined && COMMIT.test(loose)) return { branch: name, commit: loose };
    const packed = await readSmall(path.join(dir, 'packed-refs'), gitReal, PACKED_BYTES);
    const commit = packed === null ? null : packedCommit(packed, `refs/heads/${name}`);
    return commit ? { branch: name, commit } : null;
  } catch {
    return null;
  }
}

module.exports = { readGitNote };
