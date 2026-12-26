'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { sandboxError, digest } = require('./sandbox-errors');
const { removeTree } = require('../fs-remove-no-follow');
const { isFeatureEnabledByDefault } = require('../feature-flags');
const { isSensitiveDirectoryName, isSensitiveFileParts } = require('../tools/sensitive-paths');
const { foldName } = require('./sandbox-protected-paths');
const LIMITS = Object.freeze({ bytes: 64 * 1024 * 1024, entries: 2048, depth: 32, pathBytes: 4096 });
const OMITTED_LISTED = 32;
const OMITTED_PATH_CHARS = 512;
// Row 214 S4: credential files and folders stay out of the sandbox (flag sandbox_omit_sensitive).
function sandboxOmitSensitive(env = process.env) {
  return isFeatureEnabledByDefault(env.JENNY_ENABLE_SANDBOX_OMIT_SENSITIVE, true);
}
// A folder is judged by every folder on its path, as a file is (JB-030): `.ssh/sub` is inside `.ssh`.
function isOmittedEntry(isDirectory, relative) {
  const parts = String(relative).split('/');
  return isDirectory ? parts.some((part) => isSensitiveDirectoryName(part)) : isSensitiveFileParts(parts);
}
// Git's own store and Jenny's project folder stay out too, as they do in Synced workspace: a committed
// credential file can be read back out of `.git/objects`, and `.jenny` holds backups (gate 2026-12-23).
const STATE_NAMES = new Set(['.git', '.jenny']);
// A git store under any other name (`.bare`, one a `.git` file points at): HEAD beside objects/ and refs/.
async function isGitStore(directory) {
  for (const name of ['HEAD', 'objects', 'refs']) { // HEAD first: one read for a folder that is none
    if (!await fs.lstat(path.join(directory, name)).then(() => true, () => false)) return false;
  }
  return true;
}
// What a restore point leaves out of `paths` (untracked files): the same credential files, and a git store's own files.
async function checkpointOmissions(root, paths, omitSensitive = true) {
  if (!omitSensitive) return () => false;
  const stores = [];
  for (const file of paths) {
    if (!file.endsWith('/HEAD')) continue;
    const folder = file.slice(0, -'HEAD'.length);
    if (await isGitStore(path.join(root, ...folder.split('/')))) stores.push(folder);
  }
  return (relative) => isOmittedEntry(false, relative) || stores.some((folder) => relative.startsWith(folder));
}
// The bounded list a receipt and the result text carry, and the true total.
function omittedSummary(paths) {
  const sorted = [...paths].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return { omitted: sorted.slice(0, OMITTED_LISTED).map(item => ({ path: item.slice(0, OMITTED_PATH_CHARS), reason: 'sensitive' })),
    omittedCount: sorted.length };
}
function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === b.nlink;
}
async function assertDirectory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw sandboxError('snapshot_directory_invalid');
  if (path.resolve(await fs.realpath(directory)) !== path.resolve(directory)) throw sandboxError('snapshot_reparse_point');
  return stat;
}
async function createWorkspaceSnapshot(options) {
  let cleanupConfirmed = true;
  const closeHandle = async handle => {
    try { await handle.close(); } catch (error) { cleanupConfirmed = false; throw error; }
  };
  try { return await stageWorkspaceSnapshot({ ...options, closeHandle }); }
  finally { options.onSettled?.({ cleanupConfirmed }); }
}
// posixNames: a Linux-only consumer (hosted staging) may keep '\' and ':' in names,
// which the Linux worker accepts; desktop keeps rejecting them for Windows hosts.
async function stageWorkspaceSnapshot({ root, stagingRoot, forbiddenRoots = [], signal, limits = LIMITS, closeHandle, posixNames = false, id: requestedId = null,
  omitSensitive = sandboxOmitSensitive() }) {
  root = path.resolve(root);
  const rootInfo = await assertDirectory(root);
  const rootIdentity = digest([root, rootInfo.dev, rootInfo.ino]);
  for (const forbidden of forbiddenRoots) {
    if (inside(root, path.resolve(forbidden)) || inside(path.resolve(forbidden), root)) {
      throw sandboxError('snapshot_profile_overlap');
    }
  }
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  await assertDirectory(stagingRoot);
  if (inside(root, stagingRoot)) throw sandboxError('snapshot_stage_inside_workspace');
  // A caller that must name the copy before staging (hosted admission) passes its own UUID.
  const id = requestedId === null ? randomUUID() : String(requestedId);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(id)) throw sandboxError('snapshot_id_invalid');
  const directory = path.join(stagingRoot, id);
  await fs.mkdir(directory, { mode: 0o755 });
  let entries = 0;
  let bytes = 0;
  const manifest = [];
  const observed = [];
  const omittedPaths = [];
  const check = () => { if (signal?.aborted) throw sandboxError('sandbox_cancelled'); };
  async function visit(source, destination, prefix, depth) {
    check();
    const before = await assertDirectory(source);
    observed.push([source, before]);
    const handle = await fs.opendir(source);
    try { for (let entry; (entry = await handle.read()) !== null;) {
      check();
      entries += 1;
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (entries > limits.entries || depth > limits.depth
        || Buffer.byteLength(relative) > limits.pathBytes || (!posixNames && /[\\:]/u.test(entry.name))
        || entry.name.includes(String.fromCharCode(0))) {
        throw sandboxError('snapshot_limit');
      }
      const input = path.join(source, entry.name);
      const output = path.join(destination, entry.name);
      // Never opened, so git may work in the folder while the copy is made.
      if (omitSensitive && STATE_NAMES.has(foldName(entry.name))) continue;
      const initial = await fs.lstat(input);
      if (omitSensitive && initial.isDirectory() && await isGitStore(input)) continue;
      observed.push([input, initial]);
      if (initial.isSymbolicLink() || !inside(root, await fs.realpath(input))) throw sandboxError('snapshot_link_rejected');
      if (omitSensitive && isOmittedEntry(initial.isDirectory(), relative)) {
        omittedPaths.push(relative);
        continue;
      }
      if (initial.isDirectory()) {
        await fs.mkdir(output, { mode: 0o755 });
        manifest.push([relative, 'directory']);
        await visit(input, output, relative, depth + 1);
      } else if (initial.isFile() && initial.nlink === 1) {
        bytes += initial.size;
        if (bytes > limits.bytes) throw sandboxError('snapshot_limit');
        const inputHandle = await fs.open(input, 'r');
        try {
          const opened = await inputHandle.stat();
          if (!same(initial, opened) || !inside(root, await fs.realpath(input))) throw sandboxError('snapshot_changed');
          const data = Buffer.alloc(initial.size);
          let offset = 0;
          while (offset < data.length) {
            check();
            const read = await inputHandle.read(data, offset, Math.min(65536, data.length - offset), offset);
            if (!read.bytesRead) throw sandboxError('snapshot_changed');
            offset += read.bytesRead;
          }
          if (!same(initial, await inputHandle.stat()) || !same(initial, await fs.lstat(input))
            || !inside(root, await fs.realpath(input))) throw sandboxError('snapshot_changed');
          // Preserve POSIX executable bits; never preserve setuid/setgid or group/world writes.
          const mode = initial.mode & 0o111 ? 0o555 : 0o444;
          const target = await fs.open(output, 'wx', mode);
          try { await target.writeFile(data); await target.sync(); } finally { await closeHandle(target); }
          manifest.push([relative, initial.size, digest(data), mode]);
        } finally { await closeHandle(inputHandle); }
      } else throw sandboxError('snapshot_special_file_rejected');
    } } finally { await closeHandle(handle); }
    if (!same(before, await fs.lstat(source))) throw sandboxError('snapshot_changed');
    await fs.chmod(destination, 0o555);
  }
  try {
    await visit(root, directory, '', 1);
    for (const [source, initial] of observed) {
      check();
      if (!same(initial, await fs.lstat(source)) || !inside(root, await fs.realpath(source))) throw sandboxError('snapshot_changed');
    }
    manifest.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    return { id, directory, root, rootIdentity, digest: digest(manifest), entries, bytes,
      ...(omitSensitive ? omittedSummary(omittedPaths) : {}) };
  } catch (error) {
    await removeSnapshot({ directory, stagingRoot });
    throw error;
  }
}
async function verifyWorkspaceSnapshot(snapshot) {
  if (snapshot.rootIdentity) {
    const current = await assertDirectory(snapshot.root);
    if (digest([snapshot.root, current.dev, current.ino]) !== snapshot.rootIdentity) throw sandboxError('snapshot_changed');
  }
  const manifest = [];
  let bytes = 0;
  async function visit(directory, prefix = '', depth = 1) {
    const before = await assertDirectory(directory);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      if (manifest.length >= LIMITS.entries || depth > LIMITS.depth || Buffer.byteLength(relative) > LIMITS.pathBytes) throw sandboxError('snapshot_limit');
      const file = path.join(directory, entry.name);
      const info = await fs.lstat(file);
      if (info.isSymbolicLink() || !inside(snapshot.directory, await fs.realpath(file))) throw sandboxError('snapshot_changed');
      if (info.isDirectory()) {
        manifest.push([relative, 'directory']); await visit(file, relative, depth + 1);
      } else if (info.isFile() && info.nlink === 1) {
        bytes += info.size;
        if (bytes > LIMITS.bytes) throw sandboxError('snapshot_limit');
        const content = await fs.readFile(file);
        if (content.length !== info.size || !same(info, await fs.lstat(file))) throw sandboxError('snapshot_changed');
        manifest.push([relative, info.size, digest(content), info.mode & 0o111 ? 0o555 : 0o444]);
      } else throw sandboxError('snapshot_changed');
    }
    if (!same(before, await fs.lstat(directory))) throw sandboxError('snapshot_changed');
  }
  await visit(snapshot.directory);
  manifest.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  if (digest(manifest) !== snapshot.digest) throw sandboxError('snapshot_changed');
}
async function removeSnapshot({ directory, stagingRoot }) {
  const resolved = path.resolve(directory);
  const parent = path.resolve(stagingRoot);
  if (path.dirname(resolved) !== parent || !/^[a-f0-9-]{36}$/u.test(path.basename(resolved))) {
    throw sandboxError('snapshot_cleanup_path_invalid');
  }
  await assertDirectory(parent);
  const stat = await fs.lstat(resolved).catch((error) => { if (error.code !== 'ENOENT') throw error; return null; });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw sandboxError('snapshot_cleanup_path_invalid');
  // POSIX immutable staging directories need owner write permission for removal.
  async function writable(directory) {
    await fs.chmod(directory, 0o755);
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) await writable(path.join(directory, entry.name));
    }
  }
  if (process.platform !== 'win32') await writable(resolved);
  await removeTree(resolved, { fsImpl: fs });
}
module.exports = { createWorkspaceSnapshot, verifyWorkspaceSnapshot, removeSnapshot, LIMITS, inside, sandboxOmitSensitive, isGitStore, isOmittedEntry, checkpointOmissions, omittedSummary };
