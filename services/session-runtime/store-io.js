'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MAX_INDEX_BYTES } = require('./contracts');
const { readDurableBytes, writeAtomicSync } = require('../shared/durable-fs');

const STALE_TEMP_PATTERN = /^\.runtime-[0-9a-f]{24}\.tmp$/u;

function createRuntimeStoreIO({ fsImpl = fs, pathImpl = path } = {}) {
  const realpath = (target) => (typeof fsImpl.realpathSync?.native === 'function'
    ? fsImpl.realpathSync.native(target)
    : fsImpl.realpathSync(target));
  function readJson(filePath, { maxBytes = MAX_INDEX_BYTES, skipRealpath = false } = {}) {
    try {
      const bytes = readDurableBytes(filePath, {
        fsImpl,
        maxBytes,
        verifyPathIdentity: true,
        skipRealpath,
        invalidFileError: 'invalid_runtime_document',
        changedError: 'runtime_document_changed_during_read',
      });
      if (bytes === null) return { status: 'missing' };
      return { status: 'ok', value: JSON.parse(bytes.toString('utf8')) };
    } catch (error) {
      if (error?.code === 'ENOENT') return { status: 'missing' };
      return { status: 'corrupt', error };
    }
  }
  function snapshotDirectoryIdentity(directory) {
    try {
      const stat = fsImpl.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      return {
        directory,
        realPath: realpath(directory),
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      };
    } catch (error) {
      if (error?.code === 'ENOENT') return { missing: true, directory };
      return null;
    }
  }
  function verifyDirectoryIdentity(snapshot) {
    if (!snapshot || snapshot.missing) return true;
    const current = snapshotDirectoryIdentity(snapshot.directory);
    if (!current || current.missing || current.realPath !== snapshot.realPath) return false;
    return !snapshot.ino || !current.ino
      ? current.mtimeMs === snapshot.mtimeMs && current.ctimeMs === snapshot.ctimeMs
      : current.dev === snapshot.dev && current.ino === snapshot.ino;
  }
  function writeJsonAtomic(filePath, value) {
    writeAtomicSync(filePath, JSON.stringify(value), {
      fsImpl,
      pathImpl,
      chmodDir: false,
      tempPrefix: '.runtime-',
      tempRandomBytes: 12,
      dirError: 'invalid_runtime_store_directory',
      cleanupAggregateError: false,
    });
  }
  function listJson(directory) {
    try {
      const stat = fsImpl.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_runtime_store_directory');
      return fsImpl.readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => pathImpl.join(directory, entry.name));
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
  }
  function sweepStaleTemp(directory) {
    let entries;
    try {
      const stat = fsImpl.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_runtime_store_directory');
      entries = fsImpl.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return 0;
      throw error;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !STALE_TEMP_PATTERN.test(entry.name)) continue;
      fsImpl.unlinkSync(pathImpl.join(directory, entry.name));
      removed += 1;
    }
    return removed;
  }
  function remove(filePath) {
    try { fsImpl.unlinkSync(filePath); } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return Object.freeze({
    listJson,
    readJson,
    remove,
    snapshotDirectoryIdentity,
    sweepStaleTemp,
    verifyDirectoryIdentity,
    writeJsonAtomic,
  });
}

module.exports = { STALE_TEMP_PATTERN, createRuntimeStoreIO };
