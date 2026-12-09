'use strict';

// Row 224 C6: breakpoints per project, kept in Jenny's profile
// (`workspace-breakpoints.json`), never in the project. Keyed by the project folder however
// it is spelled (rootKey); files are project-relative paths with `/`. Bounded: 200
// projects (the least recently changed go first), 500 files a project, 1,000 breakpoints a
// file, 5,000 a project. A condition is kept as text (1,000 characters) and is never run
// here. An unreadable file is an empty store.

const { FileJsonStore } = require('./backend/file-json-store');
const { rootKey } = require('./workspace-project-environment');
const { cleanRelativePath } = require('./workspace-lsp-mapping');

const STORE_VERSION = 1;
const MAX_PROJECTS = 200;
const MAX_FILES = 500;
const MAX_PER_FILE = 1000;
const MAX_PER_PROJECT = 5000;
const MAX_CONDITION_CHARS = 1000;
const MAX_LINE = 10_000_000;

function emptyState() {
  return { version: STORE_VERSION, projects: {} };
}

/** One file's list, rebuilt, sorted by line and without a line twice; null when it is not a list. */
function cleanList(value) {
  if (!Array.isArray(value)) return null;
  const byLine = new Map();
  for (const item of value.slice(0, MAX_PER_FILE)) {
    const line = item?.line;
    if (!Number.isInteger(line) || line < 1 || line > MAX_LINE) continue;
    const condition = typeof item.condition === 'string' && item.condition.trim() !== ''
      ? item.condition.slice(0, MAX_CONDITION_CHARS) : '';
    byLine.set(line, condition ? { line, condition } : { line });
  }
  return [...byLine.values()].sort((a, b) => a.line - b.line);
}

function cleanFiles(value) {
  const files = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return files;
  let total = 0;
  for (const [relative, list] of Object.entries(value)) {
    if (Object.keys(files).length >= MAX_FILES) break;
    const clean = cleanRelativePath(relative);
    const breakpoints = cleanList(list);
    if (!clean || !breakpoints || breakpoints.length === 0) continue;
    const room = MAX_PER_PROJECT - total;
    if (room <= 0) break;
    files[clean] = breakpoints.slice(0, room);
    total += files[clean].length;
  }
  return files;
}

/**
 * @param {object} deps
 * @param {string} [deps.filePath] the JSON file in Jenny's profile (required without `store`)
 * @param {{ readWithStatus: Function, write: Function }} [deps.store] tests
 * @param {() => number} [deps.now]
 * @param {string} [deps.platform]
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createBreakpointStore({ filePath, store = null, now = () => Date.now(), platform = process.platform, logger = () => {} } = {}) {
  const backing = store || new FileJsonStore(filePath, { logger, writeDebounceMs: 400 });
  let state = null;

  function readState() {
    if (state) return state;
    state = emptyState();
    try {
      const { value } = backing.readWithStatus(emptyState());
      if (value?.version === STORE_VERSION && value.projects && typeof value.projects === 'object' && !Array.isArray(value.projects)) {
        for (const [key, project] of Object.entries(value.projects).slice(0, MAX_PROJECTS)) {
          if (typeof key !== 'string' || !key) continue;
          state.projects[key] = { updated_at: Number(project?.updated_at) || 0, files: cleanFiles(project?.files) };
        }
      }
    } catch (_error) {
      // an unreadable store is an empty one
    }
    return state;
  }

  function writeState() {
    const { projects } = readState();
    const keys = Object.keys(projects);
    if (keys.length > MAX_PROJECTS) {
      keys.sort((a, b) => projects[a].updated_at - projects[b].updated_at);
      for (const key of keys.slice(0, keys.length - MAX_PROJECTS)) delete projects[key];
    }
    try {
      backing.write(state);
    } catch (error) {
      try { logger('WARN', 'workspace_debug_breakpoints.write_failed', { code: String(error?.code || 'failed') }); } catch (_e) { /* logging never breaks a save */ }
    }
  }

  /** `{ path: [{ line, condition? }] }` for the project (a copy). */
  function get(root) {
    const key = rootKey(root, platform);
    const project = key ? readState().projects[key] : null;
    const copy = {};
    if (!project) return copy;
    for (const [relative, list] of Object.entries(project.files)) copy[relative] = list.map((item) => ({ ...item }));
    return copy;
  }

  /**
   * Replaces one file's breakpoints (an empty list removes the file). Answers the list as
   * kept, or null when the root, path or list is not one.
   */
  function set(root, relative, list) {
    const key = rootKey(root, platform);
    const clean = cleanRelativePath(relative);
    const breakpoints = cleanList(list);
    if (!key || !clean || !breakpoints) return null;
    const { projects } = readState();
    const project = projects[key] || { updated_at: 0, files: Object.create(null) };
    const others = Object.entries(project.files).filter(([name]) => name !== clean);
    const used = others.reduce((sum, [, items]) => sum + items.length, 0);
    if (breakpoints.length > 0 && !Object.hasOwn(project.files, clean) && others.length >= MAX_FILES) return null;
    const kept = breakpoints.slice(0, Math.max(0, MAX_PER_PROJECT - used));
    const files = Object.create(null);
    for (const [name, items] of others) files[name] = items;
    if (kept.length > 0) files[clean] = kept;
    project.files = files;
    project.updated_at = now();
    if (Object.keys(files).length === 0) delete projects[key];
    else projects[key] = project;
    writeState();
    return kept.map((item) => ({ ...item }));
  }

  return Object.freeze({ get, set, flush: () => backing.flush?.() });
}

module.exports = { MAX_PER_FILE, MAX_FILES, createBreakpointStore, cleanList };
