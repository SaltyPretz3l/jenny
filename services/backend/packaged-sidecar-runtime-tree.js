'use strict';

// The one-dir packaged sidecar (row 203, S2): the launcher named by the
// manifest's artifact_name plus a runtime folder beside it that holds
// PyInstaller's unpacked contents. One file used to carry everything, so its
// hash covered everything; here the manifest carries a second digest for the
// folder:
//
//   layout: "onedir", runtime_dir: "sidecar-runtime",
//   runtime_files: <count>, runtime_sha256: <tree digest>
//
// Tree digest: sha256 over one line per file, "<posix relative path>\t<size>\t
// <file sha256>\n", sorted by path. scripts/packaging/build_sidecar_artifact.py
// (runtime_tree_digest) writes it; build/afterPack.js rewrites it after signing.
// Anything in the folder that is not a regular file or a directory fails the
// check: the build puts none there.
//
// A manifest without `layout`, or with "onefile", has no runtime folder.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LAYOUT_ONEDIR = 'onedir';
const LAYOUT_ONEFILE = 'onefile';
const HASH_CHUNK_BYTES = 1024 * 1024;

// Same shape as the launch module's failure messages: packaging diagnostics.
function invalid(reason) {
  return { ok: false, reason };
}

function readRuntimeManifest(manifest) {
  const layout = String(manifest?.layout || LAYOUT_ONEFILE).trim();
  if (layout === LAYOUT_ONEFILE) return { ok: true, runtime: null };
  if (layout !== LAYOUT_ONEDIR) return invalid(`Packaged sidecar manifest layout is unknown: ${layout}.`);
  const dirName = String(manifest.runtime_dir || '').trim();
  if (!dirName || dirName === '.' || dirName === '..' || path.basename(dirName) !== dirName || /[\\/]/.test(dirName)) {
    return invalid('Packaged sidecar manifest runtime_dir must be a folder name.');
  }
  const sha256 = String(manifest.runtime_sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return invalid('Packaged sidecar manifest runtime_sha256 is invalid.');
  }
  const files = manifest.runtime_files;
  if (!Number.isSafeInteger(files) || files <= 0) {
    return invalid('Packaged sidecar manifest runtime_files is invalid.');
  }
  return { ok: true, runtime: { dirName, files, sha256 } };
}

// Every regular file under rootDir as { relative, filePath }, sorted by its
// posix relative path.
function listRuntimeFiles(rootDir, fsImpl = fs) {
  const found = [];
  const pending = [''];
  while (pending.length > 0) {
    const relativeDir = pending.pop();
    for (const entry of fsImpl.readdirSync(path.join(rootDir, relativeDir), { withFileTypes: true })) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        pending.push(relative);
      } else if (entry.isFile()) {
        found.push({ relative, filePath: path.join(rootDir, relative) });
      } else {
        throw new Error(`unexpected entry in the sidecar runtime folder: ${relative}`);
      }
    }
  }
  return found.sort((left, right) => (left.relative < right.relative ? -1 : (left.relative > right.relative ? 1 : 0)));
}

function hashFileSync(filePath, fsImpl) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const handle = fsImpl.openSync(filePath, 'r');
  let size = 0;
  try {
    for (;;) {
      const bytesRead = fsImpl.readSync(handle, buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      size += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fsImpl.closeSync(handle);
  }
  return { size, sha256: hash.digest('hex') };
}

function hashFileAsync(filePath, fsImpl) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const stream = fsImpl.createReadStream(filePath, { highWaterMark: HASH_CHUNK_BYTES });
    stream.on('error', reject);
    stream.on('data', (chunk) => { size += chunk.length; hash.update(chunk); });
    stream.on('end', () => resolve({ size, sha256: hash.digest('hex') }));
  });
}

function treeLine(relative, file) {
  return `${relative}\t${file.size}\t${file.sha256}\n`;
}

function hashRuntimeTreeSync(rootDir, fsImpl = fs) {
  const files = listRuntimeFiles(rootDir, fsImpl);
  const tree = crypto.createHash('sha256');
  for (const { relative, filePath } of files) tree.update(treeLine(relative, hashFileSync(filePath, fsImpl)));
  return { files: files.length, sha256: tree.digest('hex') };
}

// Streams each file, so the main process stays responsive while it runs.
async function hashRuntimeTree(rootDir, fsImpl = fs) {
  const files = listRuntimeFiles(rootDir, fsImpl);
  const tree = crypto.createHash('sha256');
  for (const { relative, filePath } of files) tree.update(treeLine(relative, await hashFileAsync(filePath, fsImpl)));
  return { files: files.length, sha256: tree.digest('hex') };
}

// '' when the folder matches the manifest, else why it does not.
function runtimeMismatch(runtime, actual) {
  if (actual.files !== runtime.files) {
    return `Packaged sidecar runtime folder holds ${actual.files} files, the manifest lists ${runtime.files}.`;
  }
  if (actual.sha256 !== runtime.sha256) return 'Packaged sidecar runtime folder does not match the manifest.';
  return '';
}

module.exports = {
  hashRuntimeTree,
  hashRuntimeTreeSync,
  listRuntimeFiles,
  readRuntimeManifest,
  runtimeMismatch,
};
