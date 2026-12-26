'use strict';

const fs = require('fs/promises');
const path = require('path');
const { dirtySummaryHasChanges, parseGitStatusPorcelainSummary } = require('./worktree-service-git');

/* Jenny keeps its own state in a worktree's `.jenny`. Most of it can go with the worktree, but the trash and the
 * backups hold the only copy of what Jenny deleted or replaced there. So only these files, which hold nothing of
 * the user's, are let go; any other file, a new kind included, keeps the worktree. */
const BOOKKEEPING = [
  /^\.gitignore$/u,
  /^workspace-recovery\.json$/u, // a pointer: the record it names is in Jenny's profile
  /^backups\/\.retention-active-use\.json$/u,
  /^backups\/[^/]+\.lock$/u,
];
const IGNORED_JENNY = /^!! "?\.jenny\//u;

/** The top-level names in `.jenny` that hold more than bookkeeping. Links are never followed and always count. */
async function heldInJenny(worktreePath) {
  const root = path.join(worktreePath, '.jenny');
  const holds = async (entry, relative) => {
    if (!entry.isDirectory()) return !(entry.isFile() && BOOKKEEPING.some((name) => name.test(relative)));
    for (const child of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      if (await holds(child, `${relative}/${child.name}`)) return true;
    }
    return false;
  };
  const held = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) if (await holds(entry, entry.name)) held.push(entry.name);
  return held;
}

/**
 * Why a worktree may not be deleted (`refusal` is what the model reads), or null when nothing would be lost. `statusOutput` is
 * `git status --porcelain=v1 --ignored=matching` for the worktree.
 */
async function findLocalChanges(worktreePath, statusOutput) {
  const lines = String(statusOutput || '').split(/\r?\n/u);
  const dirtySummary = parseGitStatusPorcelainSummary(lines.filter((line) => !IGNORED_JENNY.test(line)).join('\n'));
  if (dirtySummaryHasChanges(dirtySummary)) return { refusal: 'Worktree has local changes; refusing to delete.', dirtySummary };
  if (!lines.some((line) => IGNORED_JENNY.test(line))) return null;
  let held;
  try { held = await heldInJenny(worktreePath); } catch (_error) { held = ['']; } // Unreadable: assume it holds something.
  if (!held.length) return null;
  const places = held.slice(0, 5).map((name) => path.posix.join('.jenny', name)).join(', ');
  return {
    refusal: `Worktree still has files Jenny keeps in ${places}, such as deleted files or earlier versions, and they may be the only copies; `
      + 'refusing to delete. The user can restore or remove them first.',
    dirtySummary: { ...dirtySummary, ignored_count: held.length },
  };
}

module.exports = { findLocalChanges };
