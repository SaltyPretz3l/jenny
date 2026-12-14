'use strict';

// Row 235 W2.1 follow-up (owner, 2026-12-10): the retired SessionShadowStore left a full copy of every
// pre-upgrade chat in <userData>/session-shadow.json, session-shadow/ and the migration side files
// (`.migrated-<ms>`, `.corrupt-<ms>`). Nothing reads them, and deleting a chat no longer scrubs them, so
// they go at startup. Best effort, async (off the startup path) and idempotent: once gone, a start costs
// one lstat and one readdir. Removal never follows a link (fs-remove-no-follow), so a planted junction is
// unlinked, not emptied.

const fs = require('node:fs');
const path = require('node:path');

const { removeFile, removeTree } = require('../fs-remove-no-follow');

const SHADOW_DIRECTORY = 'session-shadow';
const SHADOW_FILE = 'session-shadow.json';
const SHADOW_SIDE_FILE = /^session-shadow\.json\.(?:migrated|corrupt)-\d{10,16}$/u;

async function removeLegacyShadowStore(userDataPath, { logger = null, fsImpl = fs } = {}) {
  if (typeof userDataPath !== 'string' || !userDataPath) return { removed: 0, failed: 0 };
  let names;
  try {
    names = await fsImpl.promises.readdir(userDataPath);
  } catch {
    return { removed: 0, failed: 0 };
  }
  const targets = names.filter((name) => name === SHADOW_DIRECTORY || name === SHADOW_FILE || SHADOW_SIDE_FILE.test(name));
  let removed = 0;
  let failed = 0;
  for (const name of targets) {
    const target = path.join(userDataPath, name);
    try {
      const stat = await fsImpl.promises.lstat(target);
      // A real directory is only expected at session-shadow/; any link or file is unlinked, never entered.
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        if (name !== SHADOW_DIRECTORY) continue;
        await removeTree(target, { fsImpl });
      } else {
        await removeFile(target, { fsImpl });
      }
      removed += 1;
    } catch (error) {
      if (error?.code !== 'ENOENT') failed += 1;
    }
  }
  if (removed || failed) {
    try {
      logger?.(failed ? 'WARN' : 'INFO', 'session.legacy_shadow_removed', { removed, failed });
    } catch {
      // Logging must not turn a cleanup into a failure.
    }
  }
  return { removed, failed };
}

module.exports = { removeLegacyShadowStore };
