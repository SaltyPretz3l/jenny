'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { DATA_ERROR_CODES } = require('../backend/error-codes');
const { removeFileSync } = require('../fs-remove-no-follow');
const { exportSession } = require('../backend/session-export-import');
const { listDerivedIndexFiles } = require('./derived-indexes');
const { collectRuntimeArchiveEntries } = require('./runtime-archive');
const {
  COORDINATION_CATEGORY, COORDINATION_LOGICAL_PATH, captureSessionCoordination,
} = require('./session-coordination-archive');
const { MAX_SQLITE_SNAPSHOT_BYTES, snapshotSqliteDatabase } = require('./sqlite-snapshot');
const { runStepsInSlices } = require('../time-sliced-steps');

const MAX_INVENTORY_FILES = 10_000;
const MAX_INVENTORY_FILE_BYTES = 8 * 1024 * 1024 * 1024;
const WORKSPACE_PORTABLE_NAMES = Object.freeze([
  'artifacts',
  'backups',
  'tool-results',
  'omissions.db',
  'artifact-manifest.json',
]);

function inventoryError(reason, message) {
  return Object.assign(new Error(message), { code: DATA_ERROR_CODES.SOURCE_UNREADABLE, reason });
}

function isContainedRealPath(rootPath, candidatePath) {
  const root = fs.realpathSync.native(path.resolve(rootPath));
  const candidate = fs.realpathSync.native(path.resolve(candidatePath));
  const relative = path.relative(root, candidate);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function collectDirectoryFiles(rootPath, logicalPrefix, category, output, limits) {
  if (!fs.existsSync(rootPath)) return;
  const rootStat = fs.lstatSync(rootPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw inventoryError('source_unreadable', 'An archive source directory is unsafe.');
  }
  const queue = [rootPath];
  while (queue.length) {
    const current = queue.shift();
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const candidate = path.join(current, dirent.name);
      const stat = fs.lstatSync(candidate);
      if (dirent.isSymbolicLink() || stat.isSymbolicLink()) {
        throw inventoryError('source_unreadable', 'An archive source contains an unsafe link.');
      }
      if (!isContainedRealPath(rootPath, candidate)) {
        throw inventoryError('source_unreadable', 'An archive source escapes its owner root.');
      }
      if (stat.isDirectory()) {
        queue.push(candidate);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > limits.maxFileBytes) {
        throw inventoryError('source_too_large', 'An archive source exceeds the supported per-file size.');
      }
      if (output.length >= limits.maxFiles) {
        throw new Error('Jenny data inventory exceeds the supported file count.');
      }
      const relative = path.relative(rootPath, candidate).split(path.sep).join('/');
      output.push({
        logicalPath: `${logicalPrefix}/${relative}`,
        category,
        sourcePath: candidate,
        size: stat.size,
      });
    }
  }
}

function addFileIfPresent(output, sourcePath, logicalPath, category, limits) {
  if (!fs.existsSync(sourcePath)) return;
  const stat = fs.lstatSync(sourcePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw inventoryError('source_unreadable', 'An archive source file is unsafe.');
  }
  if (stat.size > limits.maxFileBytes) {
    throw inventoryError('source_too_large', 'An archive source exceeds the supported per-file size.');
  }
  output.push({ logicalPath, category, sourcePath, size: stat.size });
}

function spoolEntry(stagingDir, data, limits) {
  assertInventoryCapacity([], data.length, limits);
  const sourcePath = path.join(stagingDir, `inventory-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(sourcePath, data, { flag: 'wx' });
    return { sourcePath, size: data.length };
  } catch (error) {
    removeFileSync(sourcePath);
    throw error;
  }
}

function addDatabaseIfPresent(output, sourcePath, logicalPath, category, limits) {
  if (!fs.existsSync(sourcePath)) return;
  const stat = fs.lstatSync(sourcePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw inventoryError('source_unreadable', 'An archive source file is unsafe.');
  }
  if (stat.size > limits.maxFileBytes) {
    throw inventoryError('source_too_large', 'An archive source exceeds the supported per-file size.');
  }
  assertInventoryCapacity(output, stat.size, limits);
  output.push({
    logicalPath,
    category,
    size: stat.size,
    produce(stagingDir) {
      const current = fs.lstatSync(sourcePath);
      if (!current.isFile() || current.isSymbolicLink()) {
        throw inventoryError('source_unreadable', 'An archive source file is unsafe.');
      }
      const data = snapshotSqliteDatabase(sourcePath, {
        stagingDir,
        maxBytes: Math.min(limits.maxFileBytes, MAX_SQLITE_SNAPSHOT_BYTES),
      });
      return spoolEntry(stagingDir, data, limits);
    },
  });
}

function assertInventoryCapacity(output, size, limits) {
  if (output.length >= limits.maxFiles) {
    throw new Error('Jenny data inventory exceeds the supported file count.');
  }
  if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxFileBytes) {
    throw new Error('A Jenny data item exceeds the supported archive size.');
  }
}

function collectSessionEntries(sessionStore, attachmentStore, output, limits) {
  if (!sessionStore || typeof sessionStore.listSessions !== 'function') return;
  const summaries = sessionStore.listSessions();
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    const sessionId = String(summary?.id || '').trim();
    if (!sessionId) continue;
    assertInventoryCapacity(output, 0, limits);
    const token = crypto.createHash('sha256').update(sessionId).digest('hex');
    output.push({
      logicalPath: `sessions/${token}.json`,
      category: 'chats',
      produce(stagingDir) {
        let payload;
        try {
          payload = exportSession(sessionStore, sessionId, attachmentStore, {
            requireManagedMedia: true,
            includeTurnEvents: true,
          });
        } catch (_error) {
          throw inventoryError('source_unreadable', 'Managed session media could not be archived.');
        }
        if (!payload) return null;
        return spoolEntry(stagingDir, Buffer.from(payload, 'utf8'), limits);
      },
      restoreMetadata: { session_id: sessionId.slice(0, 160) },
    });
  }
}

// Trusted archive only: the sessions' incarnations and coordination records, after the session entries.
function collectCoordinationEntry(sessionStore, output, limits) {
  const data = captureSessionCoordination(sessionStore);
  if (!data) return;
  assertInventoryCapacity(output, data.length, limits);
  output.push({ logicalPath: COORDINATION_LOGICAL_PATH, category: COORDINATION_CATEGORY, data });
}

function countSessionAttachments(sessionStore) {
  let count = 0;
  for (const step of attachmentCountSteps(sessionStore, (n) => { count += n; })) step();
  return count;
}

// The Data settings overview loads at boot: count one chat per step, yielding between slices.
async function countSessionAttachmentsAsync(sessionStore) {
  let count = 0;
  await runStepsInSlices(attachmentCountSteps(sessionStore, (n) => { count += n; }));
  return count;
}

function attachmentCountSteps(sessionStore, add) {
  if (!sessionStore || typeof sessionStore.listSessions !== 'function') return [];
  return (sessionStore.listSessions() || []).map((summary) => () => {
    const session = sessionStore.getSession?.(summary?.id);
    for (const message of session?.messages || []) add(Array.isArray(message?.attachments) ? message.attachments.length : 0);
  });
}

function collectWorkspaceEntries(workspaceRoot, entries, limits) {
  if (!workspaceRoot) return;
  const metadataRoot = path.join(path.resolve(workspaceRoot), '.jenny');
  if (!fs.existsSync(metadataRoot)) return;
  const metadataStat = fs.lstatSync(metadataRoot);
  if (!metadataStat.isDirectory() || metadataStat.isSymbolicLink()) {
    throw inventoryError('source_unreadable', 'Workspace archive metadata is unsafe.');
  }
  for (const name of WORKSPACE_PORTABLE_NAMES) {
    const candidate = path.join(metadataRoot, name);
    if (!fs.existsSync(candidate)) continue;
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      collectDirectoryFiles(candidate, `workspace/${name}`, 'workspace', entries, limits);
    } else {
      addFileIfPresent(entries, candidate, `workspace/${name}`, 'workspace', limits);
    }
  }
  if (entries.length > limits.maxFiles) {
    throw new Error('Jenny data inventory exceeds the supported file count.');
  }
}

function collectWorkspaceInventory({
  workspaceRoot,
  maxFiles = MAX_INVENTORY_FILES,
  maxFileBytes = MAX_INVENTORY_FILE_BYTES,
} = {}) {
  const entries = [];
  collectWorkspaceEntries(workspaceRoot, entries, { maxFiles, maxFileBytes });
  return { entries, counts: { workspace: entries.length, totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0) } };
}

function collectDataInventory({
  userDataPath,
  runtimePath = '',
  workspaceRoot = '',
  includeWorkspace = false,
  sessionStore = null,
  attachmentStore = null,
  portablePreferences = null,
  portableShellConfig = null,
  runtimeArchivePort = null,
  includeMemoryDatabases = true,
  maxFiles = MAX_INVENTORY_FILES,
  maxFileBytes = MAX_INVENTORY_FILE_BYTES,
} = {}) {
  const userRoot = path.resolve(String(userDataPath || ''));
  if (!String(userDataPath || '').trim()) {
    throw new TypeError('collectDataInventory requires userDataPath.');
  }
  const limits = { maxFiles, maxFileBytes };
  const entries = [];
  collectSessionEntries(sessionStore, attachmentStore, entries, limits);
  collectCoordinationEntry(sessionStore, entries, limits);
  if (portablePreferences) {
    const data = Buffer.from(JSON.stringify(portablePreferences, null, 2), 'utf8');
    assertInventoryCapacity(entries, data.length, limits);
    entries.push({
      logicalPath: 'preferences/portable-preferences.json',
      category: 'preferences',
      data,
    });
  }
  if (portableShellConfig) {
    const data = Buffer.from(JSON.stringify(portableShellConfig, null, 2), 'utf8');
    assertInventoryCapacity(entries, data.length, limits);
    entries.push({
      logicalPath: 'preferences/shell-config.json',
      category: 'preferences',
      data,
    });
  }
  for (const entry of collectRuntimeArchiveEntries(userRoot, { runtimeArchivePort })) {
    assertInventoryCapacity(entries, entry.data.length, limits);
    entries.push(entry);
  }
  collectDirectoryFiles(
    path.join(userRoot, 'personality', 'default-workspace'),
    'personality',
    'personality',
    entries,
    limits
  );
  collectDirectoryFiles(path.join(userRoot, 'agents'), 'agents', 'personality', entries, limits); // personal specialists
  addFileIfPresent(entries, path.join(userRoot, 'home-calendar.json'), 'calendar/home-calendar.json', 'memory', limits);
  collectDirectoryFiles(path.join(userRoot, 'project-notes'), 'notes', 'memory', entries, limits);
  collectDirectoryFiles(path.join(userRoot, 'boards'), 'boards', 'boards', entries, limits);
  collectDirectoryFiles(path.join(userRoot, 'board-assets'), 'board-assets', 'boards', entries, limits);
  if (includeMemoryDatabases) {
    addDatabaseIfPresent(entries, path.join(userRoot, 'sidecar-memory.db'), 'memory/sidecar-memory.db', 'memory', limits);
  }
  if (includeMemoryDatabases && runtimePath) {
    addDatabaseIfPresent(entries, path.join(runtimePath, 'jenny_memory.db'), 'memory/jenny_memory.db', 'memory', limits);
    addDatabaseIfPresent(entries, path.join(runtimePath, 'memory.db'), 'memory/legacy-memory.db', 'memory', limits);
  }
  if (includeWorkspace && workspaceRoot) {
    collectWorkspaceEntries(workspaceRoot, entries, limits);
  }
  if (entries.length > maxFiles) {
    throw new Error('Jenny data inventory exceeds the supported file count.');
  }
  const counts = {
    chats: 0,
    attachments: 0,
    memory: 0,
    workspace: 0,
    preferences: 0,
    projects: 0,
    permissions: 0,
    totalBytes: 0,
  };
  for (const entry of entries) {
    counts.totalBytes += entry.data ? entry.data.length : Number(entry.size || 0);
    if (entry.category === 'chats') counts.chats += 1;
    if (entry.category === 'memory' || entry.category === 'personality') counts.memory += 1;
    if (entry.category === 'workspace') counts.workspace += 1;
    if (entry.category === 'preferences') counts.preferences += 1;
    if (entry.category === 'project_state') counts.projects += 1;
    if (entry.category === 'tool_permissions') counts.permissions += 1;
  }
  counts.attachments = countSessionAttachments(sessionStore);
  // Derived indexes are reported (size only) but never archived: they rebuild.
  return { entries, counts, derived: listDerivedIndexFiles(userRoot) };
}

module.exports = {
  WORKSPACE_PORTABLE_NAMES,
  collectDataInventory,
  collectWorkspaceInventory,
  countSessionAttachments,
  countSessionAttachmentsAsync,
};
