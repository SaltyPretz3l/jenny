'use strict';

const fs = require('fs');
const path = require('path');
const { removeTree } = require('../fs-remove-no-follow');

const { parsePreservedCorruptName } = require('../backend/corrupt-file-preserve');
const { WORKSPACE_PORTABLE_NAMES } = require('./data-inventory');
const { DERIVED_INDEX_CHILDREN, isDerivedIndexCorruptCopy } = require('./derived-indexes');
const {
  STORAGE_ROOT_CHILDREN, isSameLocation, isWithinOrEqual, pathsOverlap, separateStorageRoot,
} = require('./storage-root-paths');

const MAX_RETAINED_WORKSPACE_CHILDREN = 50;
const KNOWN_RUNTIME_CHILDREN = Object.freeze([
  'background-memory',
  'logs',
  // Builtin MCP server operation ledger; default root when no state root is set (sidecar/ai/config.py).
  'operation-ledger',
  'jenny_memory.db',
  'memory.db',
  'ollama-catalog.json',
  'sidecar.log',
]);
// The user's own skills (row 103): never a known child, removed only on the
// uninstall assistant's explicit "Also remove my skills" choice.
const RUNTIME_SKILLS_NAME = 'skills';

const KNOWN_USER_DATA_CHILDREN = Object.freeze([
  '.jenny',
  'agents', // the owner's personal specialists (specialists/specialist-files.js)
  'attachments',
  'backend-sidecar',
  'background-memory',
  'blob_storage',
  // Pictures on project boards and their unreferenced index (boards/board-assets.js).
  'board-assets',
  // Project boards, their journals and proposals, and the board index (boards/board-store.js).
  'boards',
  'background-jobs.json', // main/background-job-record.js
  'Cache',
  // Before and after pictures of changed pages (change-pictures/picture-store.js).
  'change-pictures',
  'Code Cache',
  // V8 compile cache for the main-process module graph (main.js).
  'compile-cache',
  'Cookies',
  'Cookies-journal',
  'chatgpt-plan-usage.json', // chatgpt-plan-usage-store.js
  'cost-tracker.json',
  'Crashpad',
  'data-lifecycle',
  'databases',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'diagnostics',
  'Dictionary',
  'disabled-startup-shortcuts',
  'engines',
  // Per-chat "Export" copies and the primary-chat reset copy (primary-chat-reset.js).
  'exports',
  'file-access-rules.json',
  'GPUCache',
  'GrShaderCache',
  'home-ai-journal.json',
  'home-calendar.json',
  'image-engine-scratch',
  'image-engine.pid',
  'image-engine.pid.tmp',
  'image-models.json',
  'image-models.json.part',
  'IndexedDB',
  // Offline Wikipedia's kiwix-serve program and its process record (row 288; kiwix-install.js, kiwix-lifecycle.js).
  'kiwix',
  'kiwix-serve.pid',
  'knowledge.json',
  'llama-server-fit-cache.json', // backend/llama-server-fit-cache.js
  'llama-server.pid',
  'Local State',
  'Local Storage',
  'logs',
  'mcp-servers.json',
  'model-fit-observations.json', // main/backend-service-wiring.js, model-fit-observation-store.js
  'model-load-durations.json', // main/backend-service-wiring.js, model-load-duration-store.js
  'model-recommendation-catalog.json',
  'model-recommendation-catalog.json.meta.json',
  'Network',
  'Network Persistent State',
  'ninfer-serve.pid', // ninfer-lifecycle.js
  // Builtin MCP server operation ledger under the Electron state root (sidecar/ai/config.py).
  'operation-ledger',
  // Outside files open in the IDE at exit, restored at launch (row 137, main/outside-files/outside-file-service.js).
  'outside-files.json',
  'ollama-catalog.json',
  'ollama-process.json',
  'personality',
  'plugins',
  'Preferences',
  'project-delete-operations.json',
  'profile-owner.json', // host/profile-ownership.js
  'project-notes',
  'project-tool-rules.json',
  'projects.json',
  'QuotaManager',
  'QuotaManager-journal',
  'remote-action-log.json', // remote/remote-action-log.js (row 277)
  'run-commands.json', // run-view/run-command-store.js (row 197)
  'run-gpu-memory.json', // run-view/run-gpu-memory.js (row 197)
  'secure-state.json',
  'session-runtime',
  'session-runtime-budgets',
  'session-runtime-lineage',
  'session-runtime-checkpoints',
  // Per-session shadow store directory, derived from session-shadow.json (session-storage-fs-utils.js).
  'session-shadow',
  'session-shadow.json',
  'Session Storage',
  'sessions',
  'sessions.json',
  'settings-change-log.json', // settings-change-log-store.js (row 202 S2)
  'Shared Dictionary',
  'SharedStorage',
  'SharedStorage-wal',
  'shell-config.json',
  // Canonical sidecar memory (not a derived index) and its WAL siblings (managed-sidecar-config.js).
  'sidecar-memory.db',
  'sidecar-memory.db-wal',
  'sidecar-memory.db-shm',
  'SingletonCookie',
  'SingletonLock',
  'SingletonSocket',
  // Managed Strata runtime (row 200): run config, ready files, server log, pack receipts (strata-lifecycle.js, strata-config.js).
  'strata',
  'strata-serve.pid', // strata-lifecycle.js
  'terminal-repairs.json',
  'todo-lists',
  'tool-permissions.json',
  'TransportSecurity',
  'Trust Tokens',
  'Trust Tokens-journal',
  'turn-event-journal.json',
  'turn-event-journal.json.journal', // turn-event-journal.js partition root
  'update-state.json',
  'usage-history.json',
  'usage-rollup.json', // usage-rollup.js (durable daily usage aggregate for Home stats)
  'VideoDecodeStats',
  'vllm-process.json',
  'WebStorage',
  'window-state.json',
  'workspace-active-use.json', // workspace-active-use-tracker.js
  // Hot-exit backups of unsaved IDE buffers (workspace-backup-service.js, row 82 D3).
  'workspace-backups',
  // Change-set undo store (sidecar workspace_mutation_journal_store.py under the Electron state root).
  'workspace-recovery',
  'workspace-snapshots',
  // Rebuildable sidecar indexes and their WAL siblings (derived-indexes.js).
  ...DERIVED_INDEX_CHILDREN,
]);

const SESSION_MIGRATION_BACKUP_NAME = /^sessions\.json\.migrated-\d{10,16}$/;
const ATOMIC_WRITE_TEMP_NAME = /^(.+)\.\d{10,16}\.[0-9a-f]{12}\.tmp$/;

// Leftovers Jenny's own writers create beside a known profile file: the
// preserved damaged copy of a store (`<known>.corrupt-<ms>`), the pre-split
// session backup, an atomic-write temp orphaned by a crash, and a derived
// index the sidecar set aside as unreadable (with its -wal/-shm). Exact name
// contracts only; the caller also requires a regular file.
function isOwnedDerivedName(name) {
  const text = String(name || '');
  const corruptBase = parsePreservedCorruptName(text)?.baseName;
  if (corruptBase && KNOWN_USER_DATA_CHILDREN.includes(corruptBase)) return true;
  if (SESSION_MIGRATION_BACKUP_NAME.test(text) || isDerivedIndexCorruptCopy(text)) return true;
  const tempBase = ATOMIC_WRITE_TEMP_NAME.exec(text)?.[1];
  return Boolean(tempBase) && KNOWN_USER_DATA_CHILDREN.includes(tempBase);
}

function listOwnedDerivedFiles(userDataPath) {
  if (!fs.existsSync(userDataPath)) return [];
  return fs.readdirSync(userDataPath, { withFileTypes: true })
    .filter((dirent) => dirent.isFile() && isOwnedDerivedName(dirent.name))
    .map((dirent) => dirent.name)
    .sort();
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function boundedFsReason(error, fallback = 'inspection_failed') {
  return String(error?.code || fallback).slice(0, 64);
}

function cleanupResult(target, status, reason = '') {
  return {
    kind: String(target?.kind || '').slice(0, 48),
    name: String(target?.name || (target?.kind === 'workspace_metadata' ? '.jenny' : '')).slice(0, 160),
    status,
    ...(reason ? { reason } : {}),
  };
}

// Workspace caches that go when the archived workspace data goes but are never
// part of the archive: the omission store (`.jenny/omissions/`), redacted tool
// output with its own expiry.
const WORKSPACE_PURGE_ONLY_NAMES = Object.freeze(['omissions']);
const WORKSPACE_CHILD_KINDS = Object.freeze({
  workspace_archived_child: WORKSPACE_PORTABLE_NAMES,
  workspace_cache_child: WORKSPACE_PURGE_ONLY_NAMES,
});


// Only the exact string 'all' selects whole-.jenny removal. Anything else,
// including a missing value, removes just the children the workspace archive
// carries (WORKSPACE_PORTABLE_NAMES) and the purge-only caches.
function buildCleanupTargets({
  userDataPath,
  runtimePath = '',
  workspaceRoot = '',
  removeWorkspaceData = false,
  workspaceRemovalScope = 'archived',
  includeUserData = true,
  removeSkills = false,
  storageRoot = '',
  removeStorageModels = false,
} = {}) {
  if (includeUserData && !String(userDataPath || '').trim()) {
    throw new TypeError('buildCleanupTargets requires userDataPath.');
  }
  const targets = [];
  if (includeUserData) {
    const root = path.resolve(userDataPath);
    if (root === path.parse(root).root) {
      throw new TypeError('Jenny user data cannot be a filesystem root.');
    }
    for (const name of KNOWN_USER_DATA_CHILDREN) {
      const targetPath = path.join(root, name);
      if (fs.existsSync(targetPath)) {
        targets.push({ kind: 'user_data_child', root, name, path: targetPath });
      }
    }
    for (const name of listOwnedDerivedFiles(root)) {
      targets.push({ kind: 'user_data_derived_child', root, name, path: path.join(root, name) });
    }
  }
  if (runtimePath) {
    const root = path.resolve(runtimePath);
    for (const name of KNOWN_RUNTIME_CHILDREN) {
      targets.push({ kind: 'runtime_child', root, name, path: path.join(root, name) });
    }
    if (removeSkills === true) {
      targets.push({ kind: 'runtime_skills', root, name: RUNTIME_SKILLS_NAME, path: path.join(root, RUNTIME_SKILLS_NAME) });
    }
  }
  const separateRoot = removeStorageModels === true ? separateStorageRoot(userDataPath, storageRoot) : '';
  if (separateRoot) {
    for (const name of STORAGE_ROOT_CHILDREN) {
      const targetPath = path.join(separateRoot, name);
      // A folder that holds the profile is never a target, whatever the setting says.
      if (fs.existsSync(targetPath) && !pathsOverlap(targetPath, userDataPath)) {
        targets.push({ kind: 'storage_root_child', root: separateRoot, name, path: targetPath });
      }
    }
  }
  if (removeWorkspaceData && workspaceRoot) {
    const root = path.resolve(workspaceRoot);
    if (workspaceRemovalScope === 'all') {
      targets.push({ kind: 'workspace_metadata', root, path: path.join(root, '.jenny') });
    } else {
      const metadataRoot = path.join(root, '.jenny');
      for (const [kind, names] of Object.entries(WORKSPACE_CHILD_KINDS)) {
        for (const name of names) {
          const targetPath = path.join(metadataRoot, name);
          if (fs.existsSync(targetPath)) {
            targets.push({ kind, root: metadataRoot, name, path: targetPath });
          }
        }
      }
    }
  }
  return targets;
}

function validateCleanupTarget(target, { storageRoot = '' } = {}) {
  const resolved = path.resolve(String(target?.path || ''));
  if (!resolved || resolved === path.parse(resolved).root) return false;
  const root = path.resolve(String(target.root || ''));
  if (!root || root === path.parse(root).root) return false;
  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  if (target.kind === 'storage_root_child') {
    return STORAGE_ROOT_CHILDREN.includes(target.name) && relative === target.name
      && Boolean(storageRoot) && isSameLocation(root, storageRoot);
  }
  if (target.kind === 'runtime_child') {
    return KNOWN_RUNTIME_CHILDREN.includes(target.name) && relative === target.name;
  }
  if (target.kind === 'runtime_skills') {
    return target.name === RUNTIME_SKILLS_NAME && relative === RUNTIME_SKILLS_NAME;
  }
  if (target.kind === 'user_data_child') {
    return KNOWN_USER_DATA_CHILDREN.includes(target.name) && relative === target.name;
  }
  if (target.kind === 'user_data_derived_child') {
    return isOwnedDerivedName(target.name) && relative === target.name;
  }
  if (Object.hasOwn(WORKSPACE_CHILD_KINDS, target.kind)) {
    return WORKSPACE_CHILD_KINDS[target.kind].includes(target.name)
      && relative === target.name
      && path.basename(root) === '.jenny';
  }
  return target.kind === 'workspace_metadata' && relative === '.jenny';
}

function hasUnsafeDescendant(rootPath, limit = 100_000) {
  const queue = [rootPath];
  let visited = 0;
  while (queue.length) {
    const current = queue.shift();
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      visited += 1;
      if (visited > limit || dirent.isSymbolicLink()) return true;
      if (dirent.isDirectory()) queue.push(path.join(current, dirent.name));
    }
  }
  return false;
}

function validateExistingCleanupTarget(target, stat) {
  if (stat.isSymbolicLink()) return false;
  if (target.kind === 'user_data_derived_child' && !stat.isFile()) return false;
  if (target.root) {
    const rootStat = safeLstat(target.root);
    if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return false;
    const realRoot = fs.realpathSync.native(target.root);
    const realTarget = fs.realpathSync.native(target.path);
    const relative = path.relative(realRoot, realTarget);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  }
  return !stat.isDirectory() || !hasUnsafeDescendant(target.path);
}

function listUnknownRuntimeChildren(runtimePath) {
  if (!runtimePath || !fs.existsSync(runtimePath)) return [];
  const rootStat = safeLstat(runtimePath);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return [];
  const known = new Set(KNOWN_RUNTIME_CHILDREN.map((name) => name.toLocaleLowerCase('en-US')));
  return fs.readdirSync(runtimePath)
    .filter((name) => !known.has(name.toLocaleLowerCase('en-US')))
    .sort();
}

function listUnknownUserDataChildren(userDataPath, storageRoot = '') {
  if (!userDataPath || !fs.existsSync(userDataPath)) return [];
  const rootStat = safeLstat(userDataPath);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return [];
  const known = new Set(KNOWN_USER_DATA_CHILDREN.map((name) => name.toLocaleLowerCase('en-US')));
  const owned = new Set(listOwnedDerivedFiles(userDataPath));
  return fs.readdirSync(userDataPath)
    .filter((name) => !known.has(name.toLocaleLowerCase('en-US')) && !owned.has(name))
    // A models folder kept inside the profile is the root's to keep, not an unknown item.
    .filter((name) => !storageRoot || !isWithinOrEqual(storageRoot, path.join(userDataPath, name)))
    .sort();
}

// After an archived-scope removal, drop .jenny only when nothing else is in it.
// Returns the names that were deliberately kept (never reported as retained
// results: they were not part of the archive, so keeping them is not a failure).
async function finishArchivedWorkspaceRemoval(workspaceRoot, results) {
  const metadataRoot = path.join(path.resolve(workspaceRoot), '.jenny');
  const stat = safeLstat(metadataRoot);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [];
  const failed = new Set(results
    .filter((entry) => Object.hasOwn(WORKSPACE_CHILD_KINDS, entry.kind) && entry.status === 'retained')
    .map((entry) => entry.name));
  const remaining = fs.readdirSync(metadataRoot);
  if (remaining.length === 0) {
    try {
      await fs.promises.rmdir(metadataRoot);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        results.push(cleanupResult({ kind: 'workspace_metadata', name: '.jenny' }, 'retained', boundedFsReason(error)));
      }
    }
    return [];
  }
  return remaining.filter((name) => !failed.has(name)).sort();
}

async function cleanupJennyData(options = {}) {
  // Row 216 phase 2: cleanup never touches a separate storage root, except the three folders an explicit choice names.
  const storageRoot = separateStorageRoot(options?.userDataPath, options?.storageRoot);
  const targets = buildCleanupTargets({ ...options, storageRoot });
  const results = [];
  for (const target of targets) {
    // Defense in depth: nothing in, equal to, or around the storage root goes, unless it is
    // one of the three folders an explicit choice named.
    if (storageRoot && target.kind !== 'storage_root_child' && pathsOverlap(storageRoot, target.path)) {
      results.push(cleanupResult(target, 'retained', 'storage_root'));
      continue;
    }
    if (!validateCleanupTarget(target, { storageRoot })) {
      results.push(cleanupResult(target, 'retained', 'unsafe_target'));
      continue;
    }
    try {
      const stat = safeLstat(target.path);
      if (!stat) {
        results.push(cleanupResult(target, 'absent'));
        continue;
      }
      if (!validateExistingCleanupTarget(target, stat)) {
        results.push(cleanupResult(target, 'retained', 'reparse_or_symlink'));
        continue;
      }
      // lstat proved a plain file or a real directory whose tree held no link; removeTree keeps that
      // file-or-tree choice per entry and never enters a link that appears after the scan, where Node's
      // rm would follow a junction on a Windows EPERM retry (see fs-remove-no-follow).
      await removeTree(target.path);
      results.push(cleanupResult(target, 'removed'));
    } catch (error) {
      results.push(cleanupResult(target, 'retained', boundedFsReason(error, 'remove_failed')));
    }
  }
  let keptWorkspaceChildren = [];
  if (options.removeWorkspaceData && options.workspaceRoot && options.workspaceRemovalScope !== 'all') {
    try {
      keptWorkspaceChildren = await finishArchivedWorkspaceRemoval(options.workspaceRoot, results);
    } catch (error) {
      results.push(cleanupResult({ kind: 'workspace_metadata', name: '.jenny' }, 'retained', boundedFsReason(error)));
    }
  }
  let unknownRuntimeChildren = [];
  let unknownUserDataChildren = [];
  try {
    unknownRuntimeChildren = listUnknownRuntimeChildren(options.runtimePath);
  } catch (error) {
    results.push(cleanupResult({ kind: 'runtime_inventory', name: '.companion' }, 'retained', boundedFsReason(error)));
  }
  try {
    unknownUserDataChildren = listUnknownUserDataChildren(options.userDataPath, storageRoot);
  } catch (error) {
    results.push(cleanupResult({ kind: 'profile_inventory', name: 'Jenny profile' }, 'retained', boundedFsReason(error)));
  }
  if (
    !results.some((entry) => entry.status === 'retained')
    && unknownUserDataChildren.length === 0
    && options.includeUserData !== false
    && !(storageRoot && isWithinOrEqual(options.userDataPath, storageRoot))
  ) {
    try {
      await fs.promises.rmdir(path.resolve(options.userDataPath));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        results.push(cleanupResult({ kind: 'profile_root', name: 'Jenny profile' }, 'retained', boundedFsReason(error)));
      }
    }
  }
  const incomplete = results.some((entry) => entry.status === 'retained');
  const warnings = [];
  if (unknownRuntimeChildren.length) warnings.push(`Retained ${unknownRuntimeChildren.length} unknown runtime item(s).`);
  if (unknownUserDataChildren.length) warnings.push(`Retained ${unknownUserDataChildren.length} unknown profile item(s).`);
  if (keptWorkspaceChildren.length) {
    warnings.push(`Kept ${keptWorkspaceChildren.length} workspace .jenny item(s) that are not part of the archive.`);
  }
  return {
    ok: !incomplete,
    status: incomplete ? 'incomplete' : 'complete',
    results,
    warnings,
    unknownRuntimeChildren,
    unknownUserDataChildren,
    retainedWorkspaceChildren: keptWorkspaceChildren
      .slice(0, MAX_RETAINED_WORKSPACE_CHILDREN)
      .map((name) => name.slice(0, 160)),
  };
}

module.exports = {
  KNOWN_USER_DATA_CHILDREN,
  KNOWN_RUNTIME_CHILDREN,
  WORKSPACE_PURGE_ONLY_NAMES,
  buildCleanupTargets,
  cleanupJennyData,
  listOwnedDerivedFiles,
  validateCleanupTarget,
};
