/* renderer/features/renderer-ide-replace-file-pipeline.js - the per-file read, transform, write and
 * refresh pipeline of the Workspace IDE find-and-replace (byte-exact, EOL-preserving, optimistic
 * mtime). Split from renderer-ide-replace-controller.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeReplaceFilePipeline = factory();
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

  const textUtils = resolveModule('rendererIdeReplaceTextUtils', './renderer-ide-replace-text-utils');

  const REGEX_REPLACE_DEADLINE_MS = 1_500;

  function createIdeReplaceFilePipeline(deps) {
    const {
      getIde, getWorkspaceFsApi, getFileOperations, editorHost, callbacks, renderTabs, appendClientLog,
      getRegexEvaluator, getApplySignal, isCancelled,
    } = deps;
    let noBridgeToastShown = false;

    // Read the current raw bytes for a path plus its EOL style and mtime.
    // Prefers the live editor buffer when the file is open (so replaces apply
    // to unsaved edits); else reads from disk. May throw if the file vanished
    // — callers catch.
    async function readFileForReplace(path) {
      const operations = getFileOperations();
      if (editorHost?.hasDocument?.(path) && editorHost.getDocumentKind?.(path) === 'file') {
        const raw = editorHost.getValue?.(path);
        const snapshot = operations?.captureSave(path, {
          content: raw,
          savedVersionId: editorHost.getAltVersionId?.(path),
        });
        if (operations && !snapshot) throw new Error('The open document is no longer current.');
        return {
          raw,
          eol: textUtils.detectEol(raw),
          mtime: editorHost.getMtime?.(path),
          open: true,
          snapshot,
        };
      }
      const api = getWorkspaceFsApi();
      const p = operations ? await operations.readForMutation(path) : await api.readFile({ path });
      const raw = p?.content;
      return {
        // Sniff EOL from content, NOT the payload's eol field — the test
        // harness stub always reports 'lf' even for CRLF buffers.
        raw,
        eol: textUtils.detectEol(raw),
        mtime: p?.mtimeMs,
        open: false,
        snapshot: operations ? p : null,
      };
    }

    // Write new bytes back to disk with optimistic mtime concurrency. Maps the
    // shell's "changed on disk" / *0020 conflict signal to conflict:true so
    // callers can report skipped-on-conflict without clobbering.
    async function writeReplacedFile(path, newRaw, fileState) {
      const operations = getFileOperations();
      if (!operations) {
        if (!noBridgeToastShown) {
          noBridgeToastShown = true;
          callbacks.showShellErrorToast?.(jt('ide.replace.saveUnavailable', 'Workspace file access is unavailable; the file was not saved.'), { title: jt('ide.replace.saveFailedTitle', 'Save Failed'), dedupeKey: 'ide:replace:no-bridge' });
        }
        appendClientLog('WARN', 'ide.replace_write_failed', { path, reason: 'no_bridge' });
        return { ok: false, conflict: false };
      }
      try {
        if (fileState.open) {
          const snapshot = operations.captureSave(path, {
            content: newRaw,
            savedVersionId: editorHost.getAltVersionId?.(path),
          });
          if (!snapshot
            || snapshot.documentId !== fileState.snapshot?.documentId
            || snapshot.editVersion !== fileState.snapshot?.editVersion) {
            return { ok: false, conflict: true };
          }
          const result = await operations.write(snapshot);
          // The write landed, so it is applied (journal + undo) even when the
          // tab closed meanwhile; `current: false` only skips the doc refresh.
          const accepted = operations.acceptWrite(snapshot, result);
          return { ok: true, current: accepted.current, mtimeMs: result.mtimeMs, result, snapshot, exactEdit: accepted.exactEdit };
        }
        const result = await operations.writeMutation(fileState.snapshot, newRaw);
        return { ok: true, mtimeMs: result.mtimeMs, result, snapshot: fileState.snapshot, exactEdit: true };
      } catch (err) {
        const msg = String(err?.message || '');
        const code = String(err?.code || '');
        const conflict = msg.includes('changed on disk') || code.endsWith('0020');
        appendClientLog('WARN', 'ide.replace_write_failed', { path, conflict, message: msg });
        return { ok: false, conflict, error: err };
      }
    }

    // After a successful write to an OPEN file, refresh the live editor buffer
    // so the in-memory document matches what was just written (mtime + eol).
    // A write whose document is no longer current (tab closed) is not refreshed.
    async function refreshOpenDocument(path, newRaw, write, eol) {
      if (write.current === false || !editorHost?.openDocument) return write.current !== false;
      const operations = getFileOperations();
      const markStale = () => {
        resolveModule('rendererIdeState', './renderer-ide-state').setTabStale?.(getIde(), path, true);
        renderTabs();
        return false;
      };
      if (operations && !write.exactEdit) return markStale();
      const applied = await editorHost.openDocument({
        path, content: newRaw, mtimeMs: write.mtimeMs, eol,
        shouldApply: operations ? () => operations.canApplyWrite(write.snapshot) : null,
        onApplied: operations ? () => operations.noteDirty(path, false) : null,
      });
      if (operations && !applied) return markStale();
      renderTabs();
      return true;
    }

    // Regex work runs in the deadline-bounded worker, literal work inline.
    // `position` ({ line, column, expectedPreview }) replaces one occurrence.
    // Resolves { transformed } or { failure: 'cancelled' | 'regex_timeout' | 'regex_unavailable' }.
    async function transformFile(f, resolved, position = null) {
      const task = {
        rawText: f.raw, query: resolved.query, replaceText: resolved.replaceText,
        caseSensitive: resolved.caseSensitive, eol: f.eol, ...(position || {}),
      };
      if (!resolved.useRegex) {
        const literal = { ...task, useRegex: false };
        return { transformed: position ? textUtils.applyReplaceAtPosition(f.raw, literal) : textUtils.applyReplaceToText(f.raw, literal) };
      }
      try {
        const evaluator = await getRegexEvaluator('replace');
        return {
          transformed: await evaluator.evaluate({ op: position ? 'replaceAt' : 'replaceAll', ...task }, {
            signal: getApplySignal(),
            deadlineMs: REGEX_REPLACE_DEADLINE_MS,
          }),
        };
      } catch (error) {
        if (error?.code === 'REGEX_CANCELLED') return { failure: 'cancelled' };
        return { failure: error?.code === 'REGEX_TIMEOUT' ? 'regex_timeout' : 'regex_unavailable' };
      }
    }

    // Read -> transform -> write -> refresh ONE whole file. Returns a
    // disposition the caller aggregates: 'replaced' (with record + count),
    // 'none' (no occurrence / no-op), 'read_failed' (with the caught error to
    // log), 'conflict', or 'write_failed'. This is the single per-file pipeline
    // shared by replaceInFile and replaceAll so the two cannot drift.
    async function replaceWholeFile(path, resolved, epoch) {
      let f;
      try {
        f = await readFileForReplace(path);
      } catch (error) {
        return { outcome: 'read_failed', error };
      }
      if (isCancelled(epoch)) return { outcome: 'cancelled' };
      const { transformed, failure } = await transformFile(f, resolved);
      if (failure) return { outcome: failure };
      if (isCancelled(epoch)) return { outcome: 'cancelled' };
      const { newRaw, count } = transformed || { newRaw: f.raw, count: 0 };
      if (count === 0 || newRaw === f.raw) {
        return { outcome: 'none' };
      }
      const record = {
        path,
        beforeContent: f.raw,
        afterContent: newRaw,
      };
      const w = await writeReplacedFile(path, newRaw, f);
      if (!w.ok) {
        return { outcome: w.conflict ? 'conflict' : 'write_failed' };
      }
      if (isCancelled(epoch)) return { outcome: 'cancelled', committed: true, count, record };
      if (f.open) {
        await refreshOpenDocument(path, newRaw, w, f.eol);
        if (isCancelled(epoch)) return { outcome: 'cancelled', committed: true, count, record };
      }
      return {
        outcome: 'replaced',
        count,
        record,
      };
    }

    return {
      readFileForReplace,
      writeReplacedFile,
      refreshOpenDocument,
      transformFile,
      replaceWholeFile,
      resetNoBridgeToast() { noBridgeToastShown = false; },
    };
  }

  return { createIdeReplaceFilePipeline };
});
