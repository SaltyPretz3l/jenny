/* services/workspace-ide-listing.js - directory listing and Quick Open file-walk methods of
 * WorkspaceIdeService, extracted for the file-size ceiling. Installed on the service prototype
 * (installPrototypeMethods) so the class surface and test stubs stay unchanged; every method
 * keeps using the service's pinned-root plumbing (`_withRootOperation`, `_rootOperations`). */

'use strict';

const { WORKSPACE_FS_ERROR_CODES, workspaceFsError } = require('./workspace-ide-errors');
const { buildPathLogHint } = require('./workspace-ide-path-guard');
const {
  buildEnumerationMeta,
  cancellationReason,
  iterateDirectoryEntries,
  normalizePositiveInteger,
  walkWorkspaceFiles,
} = require('./workspace-ide-enumerator');
const { resolveWalkIgnorePolicy } = require('./workspace-ide-ignore-policy');
const {
  isAmbiguousGeneratedDirectoryName, isBuildManifestFileName,
  isGeneratedDirectoryName, pruneAmbiguousGeneratedEntries,
} = require('./workspace-ide-generated-directories');

const LIST_MAX_ENTRIES = 2000;
const LIST_MAX_SCANNED_ENTRIES = 10000;
const LIST_MAX_DURATION_MS = 2000;
// Skipped at every level of the explorer tree (renderer can opt in later).
const LIST_SKIP_NAMES = new Set(['.git']);
const LIST_ALL_MAX_FILES = 20000;

const listingMethods = {
  // Resolves a directory payload path against the operation's pinned root.
  async _resolveDirectoryForList(value, operation) {
    const raw = String(value ?? '').replace(/\\/g, '/');
    if (!raw.trim() || raw === '.') {
      await this._rootOperations.revalidateRoot(operation.root, operation);
      return { relPath: '', realPath: operation.root.realPath, token: null };
    }
    const relPath = this._normalizeRelPath(raw);
    const directory = await this._rootOperations.resolveLeaf(
      operation.root,
      relPath,
      operation
    );
    if (!directory.stats?.isDirectory?.()) {
      throw workspaceFsError(
        WORKSPACE_FS_ERROR_CODES.NOT_A_DIRECTORY,
        'Path is not a directory.',
        buildPathLogHint(relPath)
      );
    }
    return { relPath, realPath: directory.realPath, token: directory };
  },

  async _revalidateDirectoryForList(resolved, operation) {
    if (resolved.token) {
      await this._rootOperations.revalidateLeaf(operation.root, resolved.token, operation);
      return;
    }
    await this._rootOperations.revalidateRoot(operation.root, operation);
  },

  // Complete listings retain directory-first/name ordering. Once a budget is
  // hit, the result is explicitly a locally sorted streamed subset; finding a
  // globally alphabetic prefix would require the unbounded full enumeration
  // this API is designed to avoid.
  async listDirectory(payload = {}, existingOperation = null) {
    return this._withRootOperation('read', payload, existingOperation, async (operation) => {
      const resolved = await this._resolveDirectoryForList(payload.path, operation);
      const { relPath, realPath } = resolved;
      const maxEntries = normalizePositiveInteger(payload.maxEntries, LIST_MAX_ENTRIES, LIST_MAX_ENTRIES);
      const maxScannedEntries = normalizePositiveInteger(
        payload.maxScannedEntries,
        LIST_MAX_SCANNED_ENTRIES,
        LIST_MAX_SCANNED_ENTRIES
      );
      const maxDurationMs = normalizePositiveInteger(
        payload.maxDurationMs,
        LIST_MAX_DURATION_MS,
        LIST_MAX_DURATION_MS * 5
      );
      const state = {
        now: this._now,
        startedAt: this._now(),
        filesScanned: 0,
        directoriesScanned: 1,
        entriesScanned: 0,
      };
      const classified = [];
      const hideGenerated = payload.showGenerated !== true;
      let hasBuildManifest = false; // ambiguous generated names prune post-loop (sibling module)
      let stopReason = null;
      const checkLifecycle = () => {
        const cancelled = cancellationReason({
          signal: operation.signal,
          assertCurrent: () => this._rootOperations.assertCurrent(operation),
        });
        if (cancelled) return cancelled;
        if (this._now() - state.startedAt >= maxDurationMs) return 'time_limit';
        return null;
      };
      const checkStop = () => {
        const lifecycleStop = checkLifecycle();
        if (lifecycleStop) return lifecycleStop;
        if (state.entriesScanned >= maxScannedEntries) return 'entry_limit';
        return null;
      };
      try {
        for await (const dirent of iterateDirectoryEntries(this._fs, realPath, {
          onCleanupError: () => this._log('WARN', 'workspace_fs.directory_close_degraded', {
            operation: 'list_directory',
          }),
        })) {
          stopReason = checkStop();
          if (stopReason) break;
          state.entriesScanned += 1;
          if (LIST_SKIP_NAMES.has(dirent.name)) continue;
          const kind = dirent.isSymbolicLink()
            ? 'symlink'
            : dirent.isDirectory()
              ? 'directory'
              : dirent.isFile()
                ? 'file'
                : '';
          if (!kind) continue;
          if (kind === 'directory' && hideGenerated
            && isGeneratedDirectoryName(dirent.name, { platform: this._platform })
            && !isAmbiguousGeneratedDirectoryName(dirent.name, { platform: this._platform })) continue;
          if (classified.length >= maxEntries) {
            stopReason = 'item_limit';
            break;
          }
          if (kind === 'file') {
            state.filesScanned += 1;
            if (isBuildManifestFileName(dirent.name, { platform: this._platform })) hasBuildManifest = true;
          }
          classified.push({ name: dirent.name, kind });
        }
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw workspaceFsError(
            WORKSPACE_FS_ERROR_CODES.NOT_FOUND,
            'Directory not found in the workspace.',
            buildPathLogHint(relPath)
          );
        }
        if (error?.code === 'ENOTDIR') {
          throw workspaceFsError(
            WORKSPACE_FS_ERROR_CODES.NOT_A_DIRECTORY,
            'Path is not a directory.',
            buildPathLogHint(relPath)
          );
        }
        throw error;
      }
      await this._revalidateDirectoryForList(resolved, operation);
      const visible = hideGenerated && hasBuildManifest
        ? pruneAmbiguousGeneratedEntries(classified, { platform: this._platform })
        : classified;
      visible.sort((a, b) => {
        const kindOrder = Number(a.kind !== 'directory') - Number(b.kind !== 'directory');
        return kindOrder || a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      const entries = [];
      for (const entry of visible) {
        const lifecycleStop = checkLifecycle();
        stopReason = stopReason || lifecycleStop;
        if (lifecycleStop) break;
        const entryRelPath = relPath ? `${relPath}/${entry.name}` : entry.name;
        let size = 0;
        let mtimeMs = 0;
        try {
          const stats = await this._fs.lstat(this._path.join(realPath, entry.name));
          this._rootOperations.assertCurrent(operation);
          size = stats.size;
          mtimeMs = stats.mtimeMs;
        } catch (error) {
          if (String(error?.code || '').startsWith('CMP-')) throw error;
          /* entry vanished or became unreadable; keep zeroed metadata */
        }
        entries.push({ name: entry.name, relPath: entryRelPath, kind: entry.kind, size, mtimeMs });
      }
      stopReason = stopReason || checkLifecycle();
      await this._revalidateDirectoryForList(resolved, operation);
      const metadata = buildEnumerationMeta(state, stopReason);
      if (metadata.truncated) {
        this._log('WARN', 'workspace_fs.list_directory_truncated', {
          reason: metadata.truncationReason,
          entries_scanned: metadata.entriesScanned,
          result_count: entries.length,
        });
      }
      return {
        path: relPath,
        entries,
        ...metadata,
        ordering: metadata.truncated ? 'streamed_subset' : 'directory_first_name',
        rootId: operation.context.rootId,
        generation: operation.context.generation,
      };
    });
  },

  // Streamed breadth-first file walk for Quick Open. Every result is pinned to
  // one root lease; the shared enumerator applies file/directory/entry/time
  // budgets while producing paths and closes the active directory on cancel.
  async listAllFiles(payload = {}, existingOperation = null) {
    return this._withRootOperation('read', payload, existingOperation, async (operation) => {
      const root = operation.root;
      const files = [];
      const ignorePolicy = await resolveWalkIgnorePolicy({
        gitService: this._gitServiceProvider?.(), signal: operation.signal,
        platform: this._platform, extraSkipNames: ['node_modules'],
      });
      const metadata = await walkWorkspaceFiles({
        fs: this._fs,
        resolveDirectory: async (relPath) => {
          await this._rootOperations.revalidateRoot(root, operation);
          if (!relPath) return root.realPath;
          const directory = await this._rootOperations.resolveLeaf(root, relPath, operation);
          return directory.stats?.isDirectory?.() ? directory.realPath : null;
        },
        onFile: async (relPath) => {
          files.push(relPath);
          return true;
        },
        // A caller in this process may leave folders out before they are entered.
        shouldSkipDirectory: (name, relPath) => ignorePolicy.shouldSkipDirectory(name, relPath)
          || (typeof payload.skip === 'function' && payload.skip(relPath, { directory: true })),
        shouldSkipError: (error) => (
          error?.code === WORKSPACE_FS_ERROR_CODES.NOT_FOUND
          || error?.code === 'ENOENT'
          || error?.code === 'EACCES'
        ),
        maxFiles: normalizePositiveInteger(payload.maxFiles, LIST_ALL_MAX_FILES, LIST_ALL_MAX_FILES),
        maxDirectories: payload.maxDirectories,
        maxEntries: payload.maxEntries,
        maxDurationMs: payload.maxDurationMs,
        signal: operation.signal,
        assertCurrent: () => this._rootOperations.assertCurrent(operation),
        now: this._now,
        onCleanupError: () => this._log('WARN', 'workspace_fs.directory_close_degraded', {
          operation: 'list_all',
        }),
      });
      if (metadata.truncated) {
        this._log('WARN', 'workspace_fs.list_all_truncated', {
          root_id: operation.context.rootId,
          root_generation: operation.context.generation,
          reason: metadata.truncationReason,
          totals_known: metadata.totalsKnown,
          files_scanned: metadata.filesScanned,
          directories_scanned: metadata.directoriesScanned,
          entries_scanned: metadata.entriesScanned,
          elapsed_ms: metadata.elapsedMs,
        });
      }
      return {
        files,
        ...metadata,
        ignoreSource: ignorePolicy.describe().source,
        rootId: operation.context.rootId,
        generation: operation.context.generation,
      };
    });
  },
};

module.exports = { listingMethods };
