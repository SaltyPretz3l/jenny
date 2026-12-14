/* renderer/features/renderer-ide-diff-safe-write.js - EOL-preserving, optimistic-mtime file I/O for the
 * Workspace IDE diff safety writes (revert and per-hunk). Split from
 * renderer-ide-diff-controller.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDiffSafeWrite = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  const { toLf: normalizeDiffText, detectEol } = resolveModule(
    'rendererIdeReplaceTextUtils',
    './renderer-ide-replace-text-utils'
  );
  const { hasMixedEol } = resolveModule('rendererIdeDiffText', './renderer-ide-diff-text');

  function createIdeDiffSafeWrite(deps) {
    const {
      editorHost, getFileOperations, readCurrent, getIde, renderTabs, showShellErrorToast, appendClientLog,
      changesToast,
    } = deps;

    // Read the current on-disk content to detect its EOL + mtime. A vanished
    // file degrades to LF / no mtime (the write then recreates it).
    async function readDiskMeta(path) {
      try {
        const payload = await readCurrent(path);
        const raw = payload?.content;
        return {
          raw, lf: normalizeDiffText(raw), eol: detectEol(raw), mixedEol: hasMixedEol(raw),
          mtime: payload?.mtimeMs, snapshot: getFileOperations() ? payload : null,
        };
      } catch (_error) {
        return { raw: null, lf: null, eol: 'lf', mixedEol: false, mtime: undefined };
      }
    }

    // A mixed-EOL file is refused through the ordinary failure toast.
    function refuseMixedEol(message, dedupeKey) {
      changesToast(message, dedupeKey);
      appendClientLog('WARN', 'ide.safety_write_refused', { reason: 'mixed_eol' });
      return false;
    }

    async function writeFileSafe(path, content, meta, noBridgeDedupeKey = 'ide:revert:no-bridge') {
      const operations = getFileOperations();
      if (!operations) {
        showShellErrorToast(jt('ide.diff.workspaceFileAccessUnavailable', 'Workspace file access is unavailable; the file was not saved.'), { title: jt('ide.diff.saveFailed', 'Save Failed'), dedupeKey: noBridgeDedupeKey });
        appendClientLog('WARN', 'ide.safety_write_failed', { path, reason: 'no_bridge' });
        return { ok: false, conflict: false, noBridge: true };
      }
      try {
        const openSnapshot = editorHost?.hasDocument?.(path)
          ? operations.captureSave(path, { content: editorHost.getValue?.(path), savedVersionId: editorHost.getAltVersionId?.(path) })
          : null;
        const result = await operations.writeMutation(meta.snapshot, content);
        const accepted = openSnapshot ? operations.acceptWrite(openSnapshot, result) : { current: false, exactEdit: true };
        return { ok: true, mtimeMs: result.mtimeMs, result, openSnapshot, exactEdit: accepted.exactEdit };
      } catch (error) {
        const message = String(error?.message || '');
        const code = String(error?.code || '');
        const conflict = message.includes('changed on disk') || code.endsWith('0020');
        appendClientLog('WARN', 'ide.safety_write_failed', { conflict, message });
        return { ok: false, conflict, error };
      }
    }

    // After writing, refresh an OPEN file buffer so the in-memory document
    // matches disk; the watcher also fires, but this keeps the editor immediate.
    async function refreshOpenBuffer(path, content, write, eol) {
      if (editorHost?.hasDocument?.(path)
        && editorHost.getDocumentKind?.(path) === 'file'
        && typeof editorHost.openDocument === 'function') {
        const operations = getFileOperations();
        if (operations && (!write.openSnapshot || !write.exactEdit)) {
          const ide = getIde(); ide.staleByPath = ide.staleByPath || {}; ide.staleByPath[path] = true;
          renderTabs(); return false;
        }
        const applied = await editorHost.openDocument({
          path, content, mtimeMs: write.mtimeMs, eol,
          shouldApply: operations ? () => operations.canApplyWrite(write.openSnapshot) : null,
          onApplied: operations ? () => operations.noteDirty(path, false) : null,
        });
        if (operations && !applied) {
          const ide = getIde(); ide.staleByPath = ide.staleByPath || {}; ide.staleByPath[path] = true;
          renderTabs(); return false;
        }
        renderTabs();
      }
      return true;
    }

    return {
      readDiskMeta, refuseMixedEol, writeFileSafe, refreshOpenBuffer,
    };
  }

  return { createIdeDiffSafeWrite };
});
