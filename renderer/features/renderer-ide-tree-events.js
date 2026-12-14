/* renderer/features/renderer-ide-tree-events.js - click, focus-out and input delegation for the
 * Workspace IDE explorer host. Split from renderer-ide-tree.js; the tree binds these once. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeTreeEvents = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function createIdeTreeEvents(deps) {
    const {
      selection, treeFilter, editSession, render, onOpenFile, onChooseWorkspaceRoot, onOpenProjectMenu,
      onOpenProjectNudge, beginCreate, resolveTargetDir, collapseAllDirs, refreshLoadedDirectories,
      toggleGeneratedDirectories, cycleSortMode, toggleDir, renderedRows, setFocusedPath, setFocusAfterRender,
      getPendingEdit, getCommittingEdit, setCommittingEdit, cancelEdit, commitEdit,
    } = deps;

    function handleClick(event) {
      if (event.target?.closest?.('.ide-tree-row--edit')) {
        return;
      }
      if (event.target?.closest?.('[data-ide-tree-choose-root]')) {
        onChooseWorkspaceRoot?.();
        return;
      }
      const headerAction = event.target?.closest?.('[data-ide-tree-action]');
      if (headerAction) {
        const action = headerAction.dataset.ideTreeAction;
        if (action === 'new-file') {
          beginCreate(resolveTargetDir(), 'create-file');
        } else if (action === 'new-folder') {
          beginCreate(resolveTargetDir(), 'create-directory');
        } else if (action === 'collapse-all') {
          collapseAllDirs();
        } else if (action === 'refresh') {
          refreshLoadedDirectories();
        } else if (action === 'toggle-generated') {
          toggleGeneratedDirectories();
        } else if (action === 'cycle-sort') {
          cycleSortMode();
        } else if (action === 'toggle-filter') {
          treeFilter?.toggle();
        } else if (action === 'project-menu') {
          onOpenProjectMenu(headerAction);
        } else if (action === 'project-nudge') {
          onOpenProjectNudge(headerAction.dataset.ideProjectId || '');
        }
        return;
      }
      const row = event.target?.closest?.('[data-ide-tree-path]');
      if (!row) {
        return;
      }
      setFocusedPath(row.dataset.ideTreePath);
      setFocusAfterRender(true);
      if (event.ctrlKey || event.metaKey) {
        selection.toggle(row.dataset.ideTreePath);
        render();
        return;
      }
      if (event.shiftKey) {
        selection.extendRange(renderedRows().map((rendered) => rendered.path), row.dataset.ideTreePath);
        render();
        return;
      }
      selection.replace([row.dataset.ideTreePath], row.dataset.ideTreePath);
      if (row.dataset.ideTreeKind === 'directory') {
        toggleDir(row.dataset.ideTreePath);
        return;
      }
      render();
      onOpenFile(row.dataset.ideTreePath, { preview: event.detail < 2 });
    }

    function handleFocusOut(event) {
      const pendingEdit = getPendingEdit();
      const committingEdit = getCommittingEdit();
      if (!pendingEdit || committingEdit) {
        return;
      }
      const target = event.target;
      // Re-renders disconnect the input first; only a live blur cancels.
      if (!target?.closest?.('[data-ide-tree-edit-control]') || !target.isConnected) {
        return;
      }
      const value = String(target.value == null ? '' : target.value);
      if ((pendingEdit.mode === 'rename' && value === pendingEdit.originalName)
        || (pendingEdit.mode !== 'rename' && value.trim() === '')) {
        cancelEdit();
        return;
      }
      const result = editSession.onInput(target);
      if (!result.ok) {
        return;
      }
      const edit = pendingEdit;
      setCommittingEdit(edit);
      editSession.queueBlurCommit(() => commitEdit(value, { edit }));
    }

    function handleInput(event) {
      const control = event.target?.closest?.('[data-ide-tree-edit-control]');
      if (control) {
        editSession.onInput(control);
      }
    }

    return { handleClick, handleFocusOut, handleInput };
  }

  return { createIdeTreeEvents };
});
