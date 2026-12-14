'use strict';

// Test-only. Every fsync the code under test asks for returns at once while the stand-in is on; the file system calls
// themselves still run (the same temp file, write, rename and directory steps, the same bytes), only the wait for the
// disk to confirm a flush is skipped. On Windows that wait is 10 to 20 ms per atomic write, which is most of the time of
// a store test that writes a few hundred small files.
//
//   require('./helpers/no-disk-flush').stubForFile();   the stand-in is on for the whole test file (root before/after hooks)
//   await withoutDiskFlush(async () => { ... });         the stand-in is on for one set-up step only (a timing test
//                                                         keeps the real flush for the part it measures)
//
// Not for a file whose subject is the flush itself (a test that needs the real EPERM of a directory fsync). A test that
// spies on `fs.fsyncSync` (t.mock.method) still sees every call: the spy wraps the stand-in, which answers as the real
// call does on success.

const fs = require('node:fs');
const test = require('node:test');

const real = { fsyncSync: fs.fsyncSync, fdatasyncSync: fs.fdatasyncSync, fsync: fs.fsync, fdatasync: fs.fdatasync };
const noopSync = () => undefined;
const noopAsync = (fd, callback) => { process.nextTick(callback, null); };
const noopHandle = async () => undefined;

let handleProto = null;
let realHandle = null;
let depth = 0;

async function enable() {
  depth += 1;
  if (depth > 1) return;
  fs.fsyncSync = noopSync;
  fs.fdatasyncSync = noopSync;
  fs.fsync = noopAsync;
  fs.fdatasync = noopAsync;
  if (!handleProto) {
    const handle = await fs.promises.open(__filename, 'r');
    try { handleProto = Object.getPrototypeOf(handle); } finally { await handle.close(); }
    realHandle = { sync: handleProto.sync, datasync: handleProto.datasync };
  }
  handleProto.sync = noopHandle;
  handleProto.datasync = noopHandle;
}

function disable() {
  depth = Math.max(0, depth - 1);
  if (depth > 0) return;
  Object.assign(fs, real);
  if (handleProto) Object.assign(handleProto, realHandle);
}

async function withoutDiskFlush(run) {
  await enable();
  try { return await run(); } finally { disable(); }
}

function stubForFile() {
  test.before(enable);
  test.after(disable);
}

module.exports = { stubForFile, withoutDiskFlush };
