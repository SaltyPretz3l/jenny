'use strict';

// Shared durable filesystem primitives for Node services and hosts (Row 235 W2.3).
// Centralizes transient-error classification, Windows-safe rename retries,
// atomic/durable file writes, O_NOFOLLOW double-fstat reads, and bounded
// corrupt-file set-aside so no caller silently drops EBUSY/EPERM handling.

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

// Windows antivirus, search indexer, or backup software sharing locks.
const SHARING_LOCK_ERROR_CODES = Object.freeze(new Set(['EBUSY', 'EPERM', 'EACCES']));

// Transient OS read/rename errors worth retrying with a short bounded backoff.
const RETRYABLE_FS_ERROR_CODES = Object.freeze(new Set([
  ...SHARING_LOCK_ERROR_CODES, 'EMFILE', 'ENFILE', 'EAGAIN',
]));

// Passing I/O errors that must never latch a durable store as corrupted.
const TRANSIENT_FS_ERROR_CODES = Object.freeze(new Set([
  ...RETRYABLE_FS_ERROR_CODES, 'EIO', 'EWOULDBLOCK', 'EINTR', 'ENOMEM',
]));

const RENAME_RETRY_DELAYS_MS = Object.freeze([20, 60, 150]);
const RENAME_RETRY_COOLDOWN_MS = 5_000;
const RENAME_ASYNC_RETRY_DELAYS_MS = Object.freeze([50, 100, 250, 500, 1000, 2000, 3000]);
const PUBLISH_RENAME_DELAYS_MS = Object.freeze([500, 500, 500]);
const KEPT_STAMP = /^[0-9]{17}$/u;

const renameRetryExhaustedAt = new Map();

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isSharingLockError = (error) => SHARING_LOCK_ERROR_CODES.has(error?.code);
const isRetryableFsError = (error) => RETRYABLE_FS_ERROR_CODES.has(error?.code);
const isTransientFsError = (error) => TRANSIENT_FS_ERROR_CODES.has(error?.code);

function renameWithRetrySync(from, to, {
  fsImpl = fs,
  delaysMs = RENAME_RETRY_DELAYS_MS,
  sleep = sleepSync,
  now = Date.now,
  ignoreCooldown = false,
  retryCodes = RETRYABLE_FS_ERROR_CODES,
} = {}) {
  const coolingDown = !ignoreCooldown
    && now() - (renameRetryExhaustedAt.get(to) ?? -Infinity) < RENAME_RETRY_COOLDOWN_MS;
  const delays = coolingDown ? [] : delaysMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fsImpl.renameSync(from, to);
      renameRetryExhaustedAt.delete(to);
      return;
    } catch (error) {
      if (!retryCodes.has(error?.code)) throw error;
      if (attempt >= delays.length) {
        if (delays.length) {
          for (const [held, at] of renameRetryExhaustedAt) {
            if (now() - at >= RENAME_RETRY_COOLDOWN_MS) renameRetryExhaustedAt.delete(held);
          }
          renameRetryExhaustedAt.set(to, now());
        }
        throw error;
      }
      sleep(delays[attempt]);
    }
  }
}

async function renameWithRetryAsync(from, to, {
  fsImpl = fs,
  delaysMs = RENAME_ASYNC_RETRY_DELAYS_MS,
  sleep = sleepAsync,
  isSuperseded = () => false,
  retryCodes = RETRYABLE_FS_ERROR_CODES,
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsImpl.promises.rename(from, to);
      renameRetryExhaustedAt.delete(to);
      return true;
    } catch (error) {
      if (attempt >= delaysMs.length || !retryCodes.has(error?.code)) throw error;
      await sleep(delaysMs[attempt]);
      if (isSuperseded()) {
        await fsImpl.promises.unlink(from).catch(() => {});
        return false;
      }
    }
  }
}

function sameFileIdentity(left, right) {
  return !left.ino || !right.ino
    ? left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
    : left.dev === right.dev && left.ino === right.ino;
}

// Reads a regular single-name file of at most `maxBytes` without following links
// and verifies it did not change while read. Returns null on ENOENT.
function readDurableBytes(filePath, {
  fsImpl = fs,
  maxBytes = 8 * 1024 * 1024,
  verifyPathIdentity = false,
  skipRealpath = false,
  invalidFileError = 'invalid_metadata_file',
  changedError = 'metadata_changed_during_read',
} = {}) {
  let fd;
  try {
    let beforePath = null;
    let resolvedPath = null;
    const realpath = (target) => (typeof fsImpl.realpathSync?.native === 'function'
      ? fsImpl.realpathSync.native(target)
      : fsImpl.realpathSync(target));
    if (verifyPathIdentity) {
      beforePath = fsImpl.lstatSync(filePath);
      if (!skipRealpath) resolvedPath = realpath(filePath);
      if (!beforePath.isFile() || beforePath.isSymbolicLink() || beforePath.nlink !== 1) {
        throw new Error(invalidFileError);
      }
    }
    const flags = fsImpl.constants.O_RDONLY
      | (fsImpl.constants.O_NOFOLLOW || 0)
      | (fsImpl.constants.O_NONBLOCK || 0);
    fd = fsImpl.openSync(filePath, flags);
    const stat = fsImpl.fstatSync(fd);
    if (
      !stat.isFile()
      || stat.nlink !== 1
      || stat.size > maxBytes
      || (verifyPathIdentity && !sameFileIdentity(beforePath, stat))
    ) {
      throw new Error(invalidFileError);
    }
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fsImpl.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    const after = fsImpl.fstatSync(fd);
    if (
      offset !== stat.size
      || after.size !== stat.size
      || after.ctimeMs !== stat.ctimeMs
      || after.mtimeMs !== stat.mtimeMs
      || after.nlink !== 1
    ) {
      throw new Error(changedError);
    }
    if (verifyPathIdentity) {
      const afterPath = fsImpl.lstatSync(filePath);
      if (
        afterPath.isSymbolicLink()
        || !afterPath.isFile()
        || afterPath.nlink !== 1
        || !sameFileIdentity(after, afterPath)
        || (!skipRealpath && realpath(filePath) !== resolvedPath)
      ) {
        throw new Error(changedError);
      }
    }
    return buffer.subarray(0, offset);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function readDurableJson(filePath, {
  requireObject = true,
  invalidRootError = 'invalid_metadata_root',
  ...options
} = {}) {
  const bytes = readDurableBytes(filePath, options);
  if (bytes === null) return null;
  const value = JSON.parse(bytes.toString('utf8'));
  if (requireObject && (!value || typeof value !== 'object' || Array.isArray(value))) {
    throw new Error(invalidRootError);
  }
  return value;
}

function syncDirectorySync(directory, fsImpl = fs) {
  if (process.platform === 'win32') return;
  const directoryFd = fsImpl.openSync(directory, 'r');
  try {
    fsImpl.fsyncSync(directoryFd);
  } finally {
    fsImpl.closeSync(directoryFd);
  }
}

function writeAtomicSync(filePath, content, {
  fsImpl = fs,
  pathImpl = path,
  makeDirectory = true,
  dirMode = 0o700,
  chmodDir = true,
  tempPrefix = '.host-',
  tempRandomBytes = 16,
  mode = 0o600,
  fsync = true,
  syncDir = true,
  dirError = 'invalid_metadata_directory',
  cleanupAggregateError = true,
  assertSafePath = null,
  ignoreCooldown = false,
} = {}) {
  const directory = pathImpl.dirname(filePath);
  if (makeDirectory) fsImpl.mkdirSync(directory, { recursive: true, mode: dirMode });
  const directoryStat = fsImpl.lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error(dirError);
  }
  if (typeof assertSafePath === 'function') assertSafePath(filePath);
  if (makeDirectory && chmodDir && process.platform !== 'win32') {
    fsImpl.chmodSync(directory, dirMode);
  }
  const temp = pathImpl.join(directory, `${tempPrefix}${randomBytes(tempRandomBytes).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fsImpl.openSync(temp, 'wx', mode);
    fsImpl.writeFileSync(fd, content, 'utf8');
    if (fsync) fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = undefined;
    renameWithRetrySync(temp, filePath, { fsImpl, ignoreCooldown });
    if (syncDir) syncDirectorySync(directory, fsImpl);
  } catch (error) {
    if (fd !== undefined) {
      fsImpl.closeSync(fd);
      fd = undefined;
    }
    try {
      fsImpl.unlinkSync(temp);
    } catch (cleanupError) {
      if (cleanupAggregateError && cleanupError?.code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], 'metadata_write_failed', { cause: cleanupError });
      }
    }
    throw error;
  } finally {
    if (fd !== undefined) fsImpl.closeSync(fd);
  }
}

function writeDurableJson(filePath, value, options) {
  writeAtomicSync(filePath, JSON.stringify(value), options);
}

async function writeAtomicAsync(filePath, content, {
  fsImpl = fs,
  pathImpl = path,
  makeDirectory = true,
  tempPath = null,
  syncFile = null,
  syncDir = null,
  isSuperseded = () => false,
  delaysMs = RENAME_ASYNC_RETRY_DELAYS_MS,
  retryCodes = RETRYABLE_FS_ERROR_CODES,
} = {}) {
  const directory = pathImpl.dirname(filePath);
  if (makeDirectory) await fsImpl.promises.mkdir(directory, { recursive: true });
  const targetTemp = tempPath || `${filePath}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsImpl.promises.writeFile(targetTemp, content, 'utf8');
    if (typeof syncFile === 'function') await syncFile(targetTemp);
    if (isSuperseded()) {
      await fsImpl.promises.unlink(targetTemp).catch(() => {});
      return false;
    }
    const renamed = await renameWithRetryAsync(targetTemp, filePath, {
      fsImpl, delaysMs, isSuperseded, retryCodes,
    });
    if (!renamed) return false;
    if (typeof syncDir === 'function') await syncDir(directory);
    return true;
  } catch (error) {
    await fsImpl.promises.unlink(targetTemp).catch(() => {});
    throw error;
  }
}

function renameDurable(fromPath, toPath, { fsImpl = fs, pathImpl = path } = {}) {
  const directory = pathImpl.dirname(fromPath);
  if (pathImpl.dirname(toPath) !== directory) throw new Error('rename_cross_directory');
  try {
    fsImpl.lstatSync(toPath);
    throw Object.assign(new Error('rename_target_exists'), { code: 'EEXIST' });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  renameWithRetrySync(fromPath, toPath, { fsImpl });
  syncDirectorySync(directory, fsImpl);
}

function utcStamp(ms) {
  try {
    const stamp = new Date(ms).toISOString().replace(/[^0-9]/gu, '');
    return KEPT_STAMP.test(stamp) ? stamp : null;
  } catch {
    return null;
  }
}

function renameLanded(fromPath, toPath, fsImpl = fs) {
  try {
    fsImpl.lstatSync(fromPath);
    return false;
  } catch (error) {
    if (error?.code !== 'ENOENT') return false;
  }
  try {
    return fsImpl.lstatSync(toPath).isFile();
  } catch {
    return false;
  }
}

function setAsideFile(filePath, {
  suffix = '.unreadable-',
  now = Date.now(),
  maxKeep = 3,
  assertSafePath = null,
  renameFile = renameDurable,
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  const directory = pathImpl.dirname(filePath);
  const prefix = `${pathImpl.basename(filePath)}${suffix}`;
  let keptName = null;
  let target = null;
  let syncFailed = false;
  try {
    const stamp = utcStamp(now);
    if (stamp === null) throw new Error('set_aside_bad_clock');
    keptName = `${prefix}${stamp}`;
    target = pathImpl.join(directory, keptName);
    if (typeof assertSafePath === 'function') {
      assertSafePath(filePath);
      assertSafePath(target);
    }
    renameFile(filePath, target);
  } catch (error) {
    if (target === null || !renameLanded(filePath, target, fsImpl)) {
      return {
        ok: false,
        passing: TRANSIENT_FS_ERROR_CODES.has(typeof error?.code === 'string' ? error.code : null),
        error,
      };
    }
    syncFailed = true;
  }
  let kept;
  try {
    const others = fsImpl.readdirSync(directory)
      .filter((name) => name !== keptName && name.startsWith(prefix) && KEPT_STAMP.test(name.slice(prefix.length)))
      .sort();
    kept = others.length + 1;
    for (const name of others.slice(0, Math.max(0, others.length - (maxKeep - 1)))) {
      try {
        const candidate = pathImpl.join(directory, name);
        if (typeof assertSafePath === 'function') assertSafePath(candidate);
        if (fsImpl.lstatSync(candidate).isFile()) {
          fsImpl.unlinkSync(candidate);
          kept -= 1;
        }
      } catch {
        // A file that cannot go, or that the guard refuses, stays and is counted.
      }
    }
  } catch {
    kept = null;
  }
  return { ok: true, keptName, kept, syncFailed };
}

module.exports = {
  PUBLISH_RENAME_DELAYS_MS,
  RENAME_ASYNC_RETRY_DELAYS_MS,
  RENAME_RETRY_DELAYS_MS,
  RETRYABLE_FS_ERROR_CODES,
  SHARING_LOCK_ERROR_CODES,
  TRANSIENT_FS_ERROR_CODES,
  isRetryableFsError,
  isSharingLockError,
  isTransientFsError,
  readDurableBytes,
  readDurableJson,
  renameDurable,
  renameWithRetryAsync,
  renameWithRetrySync,
  setAsideFile,
  sleepAsync,
  sleepSync,
  utcStamp,
  writeAtomicAsync,
  writeAtomicSync,
  writeDurableJson,
};
