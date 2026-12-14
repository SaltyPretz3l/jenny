/* renderer/features/renderer-ide-diff-review-writes.js - the diff-tab safety writes: confirm-gated
 * whole-file revert and per-hunk Accept/Reject against the captured "Jenny's version". Split from
 * renderer-ide-diff-controller.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDiffReviewWrites = factory();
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

  const { toLf: normalizeDiffText, restoreEol } = resolveModule(
    'rendererIdeReplaceTextUtils',
    './renderer-ide-replace-text-utils'
  );
  const { isLegacyWorkspaceId } = resolveModule('rendererIdeDiffText', './renderer-ide-diff-text');

  function createIdeDiffReviewWrites(deps) {
    const {
      editorHost, workspaceIdentityEnforced, getWorkspaceId, getWorkspaceFsApi, getFileOperations, getIde,
      ideStateUtils, confirmDialog, contexts, changeDiffId, beginWrite, endWrite, isCurrentWrite, isDisposed,
      changesToast, appendClientLog, renderTabs, showDiffTab, renderToolbar, fileNameOf, hunkUtils,
      perHunkAvailable, safeWrite,
    } = deps;
    const {
      readDiskMeta, refuseMixedEol, writeFileSafe, refreshOpenBuffer,
    } = safeWrite;

    // Restore the pre-change snapshot of a Jenny change, confirm-gated.
    // Called from the diff-tab toolbar. Reads the
    // snapshot and writes it back with the file's current EOL (watcher
    // reconciles) — except a created file, which has no "before" snapshot to
    // restore to and is instead removed through the guarded workspace-fs
    // delete path (OS recycle bin), never written empty.
    async function revertChange(change) {
      if (isDisposed() || !change?.path || !editorHost) {
        return false;
      }
      // Revert writes to disk, so it requires a POSITIVE workspace-identity
      // match — legacy (unstamped) changes may open read-only diffs but never
      // revert. Defense-in-depth behind the panel's own affordance gating.
      if (workspaceIdentityEnforced) {
        const originWorkspaceId = String(change.workspaceId || '');
        const currentWorkspaceId = String(getWorkspaceId() || '');
        if (!originWorkspaceId || !currentWorkspaceId
          || isLegacyWorkspaceId(originWorkspaceId)
          || originWorkspaceId !== currentWorkspaceId) {
          changesToast(
            jt('ide.diff.workspaceUnavailable', 'This change belongs to a workspace that is not currently available.'),
            `ide:revert-workspace:${String(change.changeId || '').slice(0, 80)}`
          );
          return 'workspace_unavailable';
        }
      }
      const api = getWorkspaceFsApi();
      if (!api?.readFile) {
        return false;
      }
      const writeToken = beginWrite();
      if (!writeToken) return false;
      try {
        const isCreated = !change.beforeHash || change.status === 'created';
        let original = isCreated ? '' : null;
        if (!isCreated && typeof api.readPreChange === 'function') {
          try {
            const result = await api.readPreChange({ path: change.path, beforeHash: change.beforeHash });
            if (!isCurrentWrite(writeToken)) {
              return false;
            }
            if (result?.found) {
              original = normalizeDiffText(result.content);
            }
          } catch (error) {
            if (!isCurrentWrite(writeToken)) return false;
            appendClientLog('WARN', 'ide.revert_pre_change_read_failed', {
              message: String(error?.message || error || ''),
            });
          }
        }
        const fileName = fileNameOf(change.path);
        if (original === null) {
          changesToast(jt('ide.diff.fileOriginalUnavailableForRevert', 'The original version of {file} is no longer available, so this change can’t be reverted.', { file: fileName }), `ide:revert:${change.path}`);
          return false;
        }
        // Capture the on-disk state BEFORE the prompt so an edit made while the
        // dialog is open is caught (reading the mtime baseline only afterward
        // would already reflect that edit and defeat the optimistic guard).
        const before = await readDiskMeta(change.path);
        if (!isCurrentWrite(writeToken)) {
          return false;
        }
        const revertFailed = jt('ide.diff.revertFailed', 'Could not revert {file}.', { file: fileName });
        if (!isCreated && before.mixedEol) {
          return refuseMixedEol(revertFailed, `ide:revert:${change.path}`);
        }
        const unsavedNote = editorHost.isDirty?.(change.path) === true
          ? jt('ide.diff.unsavedEditsDiscarded', 'Your unsaved edits to this file will be discarded.')
          : '';
        const approved = confirmDialog && typeof confirmDialog.confirm === 'function'
          ? await confirmDialog.confirm({
            title: jt('ide.diff.revertChangeTitle', 'Revert this change?'),
            message: (isCreated
              ? jt('ide.diff.revertCreatedChangeMessage', 'Revert Jenny’s change to “{file}”? Jenny created this file, so reverting deletes it (moved to the recycle bin, not erased).', { file: fileName })
              : jt('ide.diff.revertChangedFileMessage', 'Revert Jenny’s change to “{file}”? This restores the version from before Jenny’s edit and overwrites the current contents.', { file: fileName }))
              + (unsavedNote ? ' ' + unsavedNote : ''),
            confirmLabel: isCreated ? jt('common.delete', 'Delete') : jt('common.revert', 'Revert'),
            cancelLabel: jt('ide.diff.keepChanges', 'Keep Changes'),
            variant: 'danger',
          })
          : false;
        if (!approved) {
          return false;
        }
        if (!isCurrentWrite(writeToken)) {
          return false;
        }
        // Re-read after the prompt: if the file changed on disk while the dialog
        // was open, abort rather than overwriting that edit with the snapshot.
        const after = await readDiskMeta(change.path);
        if (!isCurrentWrite(writeToken)) {
          return false;
        }
        if (after.lf !== before.lf) {
          changesToast(jt('ide.diff.changedOnDiskNotReverted', '{file} changed on disk; not reverted.', { file: fileName }), `ide:revert:${change.path}`);
          return false;
        }
        if (isCreated) {
          // A created file has no "before" content to restore to: reverting it
          // means removing what Jenny added, so it goes through the same guarded
          // delete path the Explorer uses (OS recycle bin), never a raw unlink
          // and never an empty-file overwrite that would silently discard the
          // fact this path ever existed.
          if (typeof api.delete !== 'function') {
            changesToast(jt('ide.diff.workspaceFileAccessUnavailableForDelete', 'Workspace file access is unavailable; the file was not deleted.'), `ide:revert:${change.path}`);
            appendClientLog('WARN', 'ide.safety_write_failed', { path: change.path, reason: 'no_delete_bridge' });
            return false;
          }
          try {
            await api.delete({ path: change.path });
          } catch (error) {
            if (!isCurrentWrite(writeToken)) return false;
            changesToast(jt('ide.diff.deleteFailed', 'Could not delete {file}.', { file: fileName }), `ide:revert:${change.path}`);
            appendClientLog('WARN', 'ide.revert_delete_failed', {
              message: String(error?.message || error || ''),
            });
            return false;
          }
          if (!isCurrentWrite(writeToken)) return false;
          // The file is gone: close any open tab/document for it directly
          // (mirrors renderer-ide-file-lifecycle.js's closeTab primitives) rather
          // than pushing it onto the reopen stack, which lives one layer up and
          // would otherwise offer to resurrect a path that no longer exists.
          const ideForClose = getIde();
          const wasPrimaryActive = ideForClose.activeTabPath === change.path;
          const nextActivePath = typeof ideStateUtils.closeTab === 'function'
            ? ideStateUtils.closeTab(ideForClose, change.path)
            : ideForClose.activeTabPath;
          editorHost.closeDocument(change.path);
          getFileOperations()?.close(change.path);
          if (wasPrimaryActive && nextActivePath && editorHost.hasDocument(nextActivePath)) {
            editorHost.activateDocument(nextActivePath);
          } else if (wasPrimaryActive) {
            editorHost.showEmpty();
          }
        } else {
          if (after.mixedEol) {
            return refuseMixedEol(revertFailed, `ide:revert:${change.path}`);
          }
          const content = restoreEol(original, after.eol);
          const write = await writeFileSafe(change.path, content, after);
          if (!isCurrentWrite(writeToken)) {
            return false;
          }
          if (!write.ok) {
            if (write.noBridge) return false;
            changesToast(write.conflict
              ? jt('ide.diff.changedOnDiskNotReverted', '{file} changed on disk; not reverted.', { file: fileName })
              : revertFailed, `ide:revert:${change.path}`);
            return false;
          }
          await refreshOpenBuffer(change.path, content, write, after.eol);
          if (!isCurrentWrite(writeToken)) return false;
        }
        const ctx = contexts.get(changeDiffId(change));
        if (ctx) {
          // The change is fully reverted: collapse the open diff and retire the
          // per-hunk controls (perHunkAvailable short-circuits on ctx.reverted,
          // so the captured base is no longer consulted).
          ctx.reverted = true;
          ctx.rejected = new Set();
          ctx.conflicts = [];
          if (isCreated) {
            // Nothing is left to diff once the file is deleted: collapse the
            // diff tab itself instead of showing an empty-vs-empty comparison.
            const ide = getIde(), group = ideStateUtils.getTab(ide, ctx.id)?.group;
            const groupTabs = group ? ide.openTabs.filter((tab) => tab.group === group) : [];
            const at = groupTabs.findIndex((tab) => tab.path === ctx.id);
            const neighbour = groupTabs[at + 1] || groupTabs[at - 1];
            const nextAfterDiff = ideStateUtils.closeTab?.(ide, ctx.id);
            editorHost.closeDocument(ctx.id);
            contexts.delete(ctx.id);
            // closeDocument blanks the editor when the diff was the active
            // document; land on the tab the IDE state selected, as the
            // file-tab close above does, instead of a stale or empty pane.
            if (group) { if (neighbour) (ide.groupActive || (ide.groupActive = {}))[group] = neighbour.path; }
            else if (nextAfterDiff && editorHost.hasDocument?.(nextAfterDiff)) editorHost.activateDocument(nextAfterDiff);
            else editorHost.showEmpty?.();
          } else if (ctx.originalText !== null) {
            await editorHost.openDiffDocument({
              id: ctx.id,
              label: ctx.label,
              languagePath: ctx.path,
              original: ctx.originalText,
              modified: original,
              shouldApply: () => isCurrentWrite(writeToken),
            });
            if (!isCurrentWrite(writeToken)) return false;
            if (getIde().activeTabPath === ctx.id || Object.values(getIde().groupActive || {}).includes(ctx.id)) {
              showDiffTab(ctx.id);
            }
          }
        }
        renderTabs();
        return true;
      } finally {
        endWrite(writeToken);
      }
    }

    // Toggle one hunk's decision and write the recomputed file. Decisions are
    // always applied against the captured base ("Jenny's version"), so the
    // splice math never drifts; we additionally verify disk still matches the
    // last decision result before writing, so an external edit can't be clobbered.
    async function toggleHunk(id, index) {
      const ctx = contexts.get(id);
      if (isDisposed() || !ctx || !perHunkAvailable(ctx)) {
        return false;
      }
      // An open buffer with unsaved edits would be silently overwritten by the
      // write-back; refuse rather than clobber the user's in-flight work.
      if (editorHost.isDirty?.(ctx.path) === true) {
        changesToast(jt('ide.diff.saveOrDiscardBeforeReview', 'Save or discard your unsaved edits to {file} before reviewing individual changes.', { file: fileNameOf(ctx.path) }), `ide:hunk:${ctx.path}`);
        return false;
      }
      const writeToken = beginWrite();
      if (!writeToken) return false;
      try {
        const next = new Set(ctx.rejected);
        if (next.has(index)) {
          next.delete(index);
        } else {
          next.add(index);
        }
        const out = hunkUtils.applyHunkDecisions(ctx.baseModifiedText, ctx.hunks, { rejected: next });
        if (out.conflicts.includes(index)) {
          ctx.conflicts = out.conflicts;
          changesToast(jt('ide.diff.partNoLongerApplicable', 'This part of the change can no longer be applied separately. Use “Revert this change” instead.'), `ide:hunk:${ctx.path}`);
          renderToolbar();
          return false;
        }
        const expectedCurrent = hunkUtils.applyHunkDecisions(ctx.baseModifiedText, ctx.hunks, { rejected: ctx.rejected }).text;
        const meta = await readDiskMeta(ctx.path);
        if (!isCurrentWrite(writeToken)) {
          return false;
        }
        if (meta.lf !== expectedCurrent) {
          changesToast(jt('ide.diff.changedOnDiskNotUpdated', '{file} changed on disk; not updated.', { file: fileNameOf(ctx.path) }), `ide:hunk:${ctx.path}`);
          return false;
        }
        if (meta.mixedEol) {
          return refuseMixedEol(jt('ide.diff.updateFailed', 'Could not update {file}.', { file: fileNameOf(ctx.path) }), `ide:hunk:${ctx.path}`);
        }
        const content = restoreEol(out.text, meta.eol);
        const write = await writeFileSafe(ctx.path, content, meta, 'ide:hunk:no-bridge');
        if (!isCurrentWrite(writeToken)) {
          return false;
        }
        if (!write.ok) {
          if (write.noBridge) return false;
          changesToast(write.conflict
            ? jt('ide.diff.changedOnDiskNotUpdated', '{file} changed on disk; not updated.', { file: fileNameOf(ctx.path) })
            : jt('ide.diff.updateFailed', 'Could not update {file}.', { file: fileNameOf(ctx.path) }), `ide:hunk:${ctx.path}`);
          return false;
        }
        ctx.rejected = next;
        ctx.conflicts = out.conflicts;
        await refreshOpenBuffer(ctx.path, content, write, meta.eol);
        if (!isCurrentWrite(writeToken)) return false;
        // Reflect the decision in the diff pane (original vs the current result).
        await editorHost.openDiffDocument({
          id: ctx.id,
          label: ctx.label,
          languagePath: ctx.path,
          original: ctx.originalText,
          modified: out.text,
          shouldApply: () => isCurrentWrite(writeToken),
        });
        if (!isCurrentWrite(writeToken)) return false;
        if (getIde().activeTabPath === ctx.id || Object.values(getIde().groupActive || {}).includes(ctx.id)) {
          showDiffTab(ctx.id);
        }
        renderTabs();
        return true;
      } finally {
        endWrite(writeToken);
      }
    }

    return { revertChange, toggleHunk };
  }

  return { createIdeDiffReviewWrites };
});
