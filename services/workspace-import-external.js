/* services/workspace-import-external.js - the external-import pipeline of WorkspaceImportService
 * (progress events, source scan and preview, external tree copy, the mutation-leased import
 * run), extracted for the file-size ceiling. Installed on the service prototype
 * (installPrototypeMethods) so the class surface and test stubs stay unchanged. It reuses the
 * copy engine's `_resolveTarget` / `_copyFile` / `_createDirectory`, so every target is still
 * resolved and revalidated through the service's pinned `_rootOperations`. */

'use strict';

const { buildPathLogHint, normalizeWorkspaceRelPath } = require('./workspace-ide-path-guard');
const { cancellationReason } = require('./workspace-ide-enumerator');
const {
  assertImportScanAllowed, previewExternalSources, scanExternalSources,
} = require('./workspace-import-scan');
const { COPY_ERROR_CODES, IMPORT_ERROR_CODES, joinRel } = require('./workspace-import-copy');

const PROGRESS_INTERVAL_MS = 100, PROGRESS_ITEM_INTERVAL = 64;

function importCancelledError() {
  const error = new Error('Workspace import cancelled.');
  error.code = 'import_cancelled';
  return error;
}

const externalImportMethods = {
  _checkImportBoundary(controller, operation) {
    const reason = cancellationReason({
      signal: controller.signal,
      assertCurrent: () => this._rootOperations.assertCurrent(operation),
    });
    if (reason) throw importCancelledError();
  },

  _createProgressState(importId) {
    return {
      importId,
      completedFiles: 0,
      completedDirectories: 0,
      completedBytes: 0,
      totalFiles: 0,
      totalDirectories: 0,
      totalBytes: 0,
      processedItems: 0,
      totalItems: 0,
      maxCopiedFiles: Number.POSITIVE_INFINITY,
      lastPhase: '',
      lastSentAt: Number.NEGATIVE_INFINITY,
      lastSentItems: 0,
    };
  },

  _progressPercent(progress, phase) {
    if (phase === 'done') return 100;
    if (phase === 'scanning') return 0;
    if (progress.totalBytes > 0) {
      return Math.min(100, Math.floor((progress.completedBytes / progress.totalBytes) * 100));
    }
    if (progress.totalFiles > 0) {
      return Math.min(100, Math.floor((progress.completedFiles / progress.totalFiles) * 100));
    }
    if (progress.totalItems > 0) {
      return Math.min(100, Math.floor((progress.processedItems / progress.totalItems) * 100));
    }
    return 0;
  },

  _emitImportProgress(progress, phase, {
    currentName = '',
    force = false,
    terminal = false,
  } = {}) {
    const now = this._now();
    const phaseChanged = progress.lastPhase !== phase;
    const enoughTime = now - progress.lastSentAt >= PROGRESS_INTERVAL_MS;
    const enoughItems = progress.processedItems - progress.lastSentItems >= PROGRESS_ITEM_INTERVAL;
    if (!force && !terminal && !phaseChanged && !enoughTime && !enoughItems) return;
    const payload = {
      import_id: progress.importId,
      phase,
      completed_files: progress.completedFiles,
      total_files: progress.totalFiles,
      completed_bytes: progress.completedBytes,
      total_bytes: progress.totalBytes,
      current_name: currentName ? this._path.basename(String(currentName)) : '',
      percent: this._progressPercent(progress, phase),
      terminal: terminal === true,
    };
    progress.lastPhase = phase;
    progress.lastSentAt = now;
    progress.lastSentItems = progress.processedItems;
    try {
      const pending = this._sendProgress(payload);
      Promise.resolve(pending).catch(() => {
        this._log('WARN', 'workspace_fs.import_progress_failed', {
          import_id: progress.importId,
          phase,
        });
      });
    } catch (_error) {
      this._log('WARN', 'workspace_fs.import_progress_failed', {
        import_id: progress.importId,
        phase,
      });
    }
  },

  async previewImport(payload = {}) {
    const sources = this._normalizeExternalSources(payload?.sources);
    return this._withRead(async (operation) => {
      return previewExternalSources({
        fs: this._fs,
        path: this._path,
        platform: this._platform,
        now: this._now,
        payload: payload || {},
        sources,
        root: operation.root,
        largeTreeFiles: this._limits.largeTreeFiles,
        largeTreeBytes: this._limits.largeTreeBytes,
        isFatalError: (error) => this._isFatalOperationError(error),
        checkBoundary: () => {
          cancellationReason({
            signal: operation.signal,
            assertCurrent: () => this._rootOperations.assertCurrent(operation),
          });
        },
      });
    });
  },

  _externalSkip(skipped, source, code, message) {
    const entry = {
      source,
      code: String(code || 'import_failed'),
      message: String(message || 'This item could not be imported.').slice(0, 200),
    };
    skipped.push(entry);
    this._log('WARN', 'workspace_fs.import_entry_skipped', {
      ...buildPathLogHint(this._path.basename(source)),
      code: entry.code,
    });
  },

  _recordCopiedFile(progress, sourcePath, bytes) {
    progress.completedFiles += 1;
    if (progress.completedFiles > progress.maxCopiedFiles) {
      throw this._importError(
        IMPORT_ERROR_CODES.SOURCE_CHANGED,
        'The import source changed after it was scanned.'
      );
    }
    progress.completedBytes += Number(bytes) || 0;
    progress.processedItems += 1;
    this._emitImportProgress(progress, 'copying', { currentName: sourcePath });
  },

  _recordCopiedDirectory(progress, sourcePath) {
    progress.completedDirectories += 1;
    progress.processedItems += 1;
    this._emitImportProgress(progress, 'copying', { currentName: sourcePath });
  },

  async _copyExternalDirectoryContents({
    sourcePath,
    targetRel,
    root,
    operation,
    skipped,
    progress,
    checkBoundary,
  }) {
    checkBoundary();
    let names;
    try {
      let stats = await this._fs.lstat(sourcePath);
      checkBoundary();
      if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('source_changed');
      names = await this._fs.readdir(sourcePath);
      checkBoundary();
      stats = await this._fs.lstat(sourcePath);
      checkBoundary();
      if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('source_changed');
    } catch (error) {
      if (error?.code === 'import_cancelled' || this._isFatalOperationError(error)) throw error;
      this._externalSkip(
        skipped, sourcePath, IMPORT_ERROR_CODES.SOURCE_CHANGED,
        'This source changed after it was scanned.'
      );
      return;
    }
    names.sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      checkBoundary();
      const childSourcePath = this._path.join(sourcePath, name);
      const childTargetRel = joinRel(targetRel, name);
      try {
        const stats = await this._fs.lstat(childSourcePath);
        checkBoundary();
        if (stats.isSymbolicLink()) {
          this._externalSkip(
            skipped,
            childSourcePath,
            COPY_ERROR_CODES.SYMLINK_SKIPPED,
            'Symbolic links are skipped during import.'
          );
          progress.processedItems += 1;
          continue;
        }
        if (stats.isDirectory()) {
          await this._createChildDirectory(root, childTargetRel, operation);
          this._recordCopiedDirectory(progress, childSourcePath);
          await this._copyExternalDirectoryContents({
            sourcePath: childSourcePath,
            targetRel: childTargetRel,
            root,
            operation,
            skipped,
            progress,
            checkBoundary,
          });
          continue;
        }
        if (!stats.isFile()) {
          this._externalSkip(
            skipped,
            childSourcePath,
            COPY_ERROR_CODES.UNSUPPORTED_ENTRY,
            'Only regular files and folders can be imported.'
          );
          progress.processedItems += 1;
          continue;
        }
        const candidate = await this._resolveTarget(
          root,
          childTargetRel,
          'file',
          'fail',
          operation
        );
        await this._copyFile(
          childSourcePath,
          root,
          childTargetRel,
          'fail',
          operation,
          candidate,
          checkBoundary
        );
        this._recordCopiedFile(progress, childSourcePath, stats.size);
      } catch (error) {
        if (error?.code === 'import_cancelled' || this._isFatalOperationError(error)) throw error;
        this._externalSkip(
          skipped,
          childSourcePath,
          error?.code,
          'This item could not be imported.'
        );
      }
    }
  },

  _importResult(importId, cancelled, imported, skipped, progress) {
    return {
      ok: true,
      importId,
      cancelled,
      imported,
      skipped,
      totals: {
        files: progress.completedFiles,
        directories: progress.completedDirectories,
        bytes: progress.completedBytes,
      },
    };
  },

  async _runExternalImport({
    payload,
    importId,
    sources,
    destination,
    collisionPolicy,
    controller,
    progress,
  }) {
    const imported = [];
    const skipped = [];
    return this._withMutation(payload, async (operation) => {
      const checkBoundary = () => this._checkImportBoundary(controller, operation);
      try {
        this._emitImportProgress(progress, 'scanning', { force: true });
        const scan = await scanExternalSources({
          fs: this._fs,
          path: this._path,
          platform: this._platform,
          now: this._now,
          sources,
          root: operation.root,
          largeTreeFiles: this._limits.largeTreeFiles,
          largeTreeBytes: this._limits.largeTreeBytes,
          checkBoundary,
          isFatalError: (error) => this._isFatalOperationError(error),
          onEntry: ({ kind, name, stats }) => {
            if (kind === 'file') {
              progress.completedFiles += 1;
              progress.completedBytes += Number(stats.size) || 0;
            }
            progress.processedItems += 1;
            this._emitImportProgress(progress, 'scanning', { currentName: name });
          },
        });
        assertImportScanAllowed({
          scan,
          path: this._path,
          rootPath: operation.root.realPath,
          allowLargeTree: payload.allowLargeTree === true,
          allowSensitive: payload.allowSensitive === true,
          largeTreeFiles: this._limits.largeTreeFiles,
          largeTreeBytes: this._limits.largeTreeBytes,
          errorCodes: IMPORT_ERROR_CODES,
        });
        progress.totalFiles = scan.totals.files;
        progress.totalDirectories = scan.totals.directories;
        progress.totalBytes = scan.totals.bytes;
        progress.totalItems = scan.entries;
        progress.maxCopiedFiles = scan.totals.files + 256;
        progress.completedFiles = 0;
        progress.completedDirectories = 0;
        progress.completedBytes = 0;
        progress.processedItems = 0;
        this._emitImportProgress(progress, 'copying', { force: true });

        for (const source of scan.inspected) {
          checkBoundary();
          if (source.kind === 'error') {
            this._externalSkip(
              skipped,
              source.source,
              source.error?.code,
              'This source could not be inspected.'
            );
            continue;
          }
          if (source.kind === 'symlink') {
            this._externalSkip(
              skipped,
              source.source,
              COPY_ERROR_CODES.SYMLINK_SKIPPED,
              'Symbolic links are skipped during import.'
            );
            progress.processedItems += 1;
            continue;
          }
          try {
            const currentStats = await this._fs.lstat(source.source);
            checkBoundary();
            const stillSameKind = source.kind === 'file'
              ? currentStats.isFile() && !currentStats.isSymbolicLink()
              : source.kind === 'directory'
                ? currentStats.isDirectory() && !currentStats.isSymbolicLink()
                : false;
            if (!stillSameKind) {
              this._externalSkip(
                skipped,
                source.source,
                'source_changed',
                'This source changed after it was scanned.'
              );
              continue;
            }
            const requestedRel = normalizeWorkspaceRelPath(joinRel(destination, source.name), { strictName: true, relocationFrom: source.name });
            let candidate = await this._resolveTarget(
              operation.root,
              requestedRel,
              source.kind,
              collisionPolicy,
              operation
            );
            if (source.kind === 'file') {
              candidate = await this._copyFile(
                source.source,
                operation.root,
                requestedRel,
                collisionPolicy,
                operation,
                candidate,
                checkBoundary
              );
              this._recordCopiedFile(progress, source.source, currentStats.size);
            } else {
              candidate = await this._createDirectory(
                operation.root,
                requestedRel,
                collisionPolicy,
                operation,
                candidate
              );
              this._recordCopiedDirectory(progress, source.source);
            }
            imported.push({
              source: source.source,
              path: candidate.relPath,
              kind: source.kind,
              ...(candidate.relPath !== requestedRel ? { renamedFrom: source.name } : {}),
            });
            if (source.kind === 'directory') {
              await this._copyExternalDirectoryContents({
                sourcePath: source.source,
                targetRel: candidate.relPath,
                root: operation.root,
                operation,
                skipped,
                progress,
                checkBoundary,
              });
            }
          } catch (error) {
            if (error?.code === 'import_cancelled' || this._isFatalOperationError(error)) throw error;
            this._externalSkip(
              skipped,
              source.source,
              error?.code,
              'This source could not be imported.'
            );
          }
        }
        checkBoundary();
        return this._importResult(importId, false, imported, skipped, progress);
      } catch (error) {
        if (error?.code !== 'import_cancelled') throw error;
        if (progress.lastPhase === 'scanning') Object.assign(progress, {
          completedFiles: 0, completedDirectories: 0, completedBytes: 0 });
        return this._importResult(importId, true, imported, skipped, progress);
      }
    });
  },
};

module.exports = { externalImportMethods };
