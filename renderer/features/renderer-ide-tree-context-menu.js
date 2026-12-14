/* renderer/features/renderer-ide-tree-context-menu.js - the Workspace IDE explorer context menu:
 * row and root items, clipboard entries and the controller-owned extras. Split from
 * renderer-ide-tree.js. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeTreeContextMenu = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function createIdeTreeContextMenu(deps) {
    const {
      contextMenu, getMountEl, isActivePanel, getRootNeedsChoose, getRootError, selection, clipboard, render,
      showError, toMessage, deleteEntry, beginRename, beginCreate, parentDirOf, buildFileContextMenuItems,
      buildDirectoryContextMenuItems, buildRootContextMenuItems, refreshLoadedDirectories, collapseAllDirs,
    } = deps;

    function createMenuItems(dirPath) {
      return [
        { label: jt('ide.tree.newFile', 'New File'), action: () => beginCreate(dirPath, 'create-file') },
        { label: jt('ide.tree.newFolder', 'New Folder'), action: () => beginCreate(dirPath, 'create-directory') },
        { separator: true },
      ];
    }

    function showMenu(event, items) {
      if (typeof contextMenu?.show !== 'function') {
        return;
      }
      contextMenu.show({
        rootEl: getMountEl() || null,
        anchorX: event.clientX,
        anchorY: event.clientY,
        items,
        onActionError: (error) => {
      showError(toMessage(error, jt('ide.treeMutations.operationFailed', 'The file operation failed.')), {
            title: jt('ide.explorer.workspace', 'Workspace'),
            dedupeKey: 'ide:tree:op',
          });
        },
      });
    }

    function handleContextMenu(event) {
      // The tree binds BOTH the rail + secondary hosts (it may live on either
      // side); only act when explorer is the active panel AND the event is in
      // explorer's current host - never preventDefault over the other host.
      if (!isActivePanel() || getRootNeedsChoose()) {
        return;
      }
      const host = getMountEl();
      if (!host || !host.contains(event.target)) {
        return;
      }
      event.preventDefault();
      const row = event.target?.closest?.('[data-ide-tree-path]');
      if (row) {
        const path = row.dataset.ideTreePath;
        const kind = row.dataset.ideTreeKind;
        const items = createMenuItems(kind === 'directory' ? path : parentDirOf(path));
        const deleteItem = { label: jt('common.delete', 'Delete'), action: () => deleteEntry(path, kind) };
        items.push(
          { label: jt('common.rename', 'Rename'), action: () => beginRename(path, kind) },
          deleteItem
        );
        const utilityItems = kind === 'directory'
          ? buildDirectoryContextMenuItems(path)
          : buildFileContextMenuItems(path);
        deleteItem.danger = true;
        const seedClipboardTarget = () => {
          if (!selection.has(path)) {
            selection.replace([path], path);
            render();
          }
        };
        items.push(
          { separator: true },
          {
            label: jt('ide.tree.cut', 'Cut'), shortcutHint: 'Ctrl+X', action: () => {
              seedClipboardTarget(); clipboard.cut();
            },
          },
          {
            label: jt('common.copy', 'Copy'), shortcutHint: 'Ctrl+C', action: () => {
              seedClipboardTarget(); clipboard.copy();
            },
          },
          {
            label: jt('ide.tree.duplicate', 'Duplicate'), shortcutHint: 'Ctrl+D', action: () => {
              seedClipboardTarget(); return clipboard.duplicate();
            },
          }
        );
        if (clipboard.hasContent()) {
          items.push({
            label: jt('ide.tree.paste', 'Paste'), shortcutHint: 'Ctrl+V',
            action: () => clipboard.paste(kind === 'directory' ? path : parentDirOf(path)),
          });
        }
        if (kind !== 'directory') {
          utilityItems.unshift(...buildDirectoryContextMenuItems(parentDirOf(path), {
            includePathUtilities: false, includeTerminal: false,
          }));
        }
        if (utilityItems.length) items.push({ separator: true });
        items.push(...utilityItems);
        showMenu(event, items);
        return;
      }
      if (getRootError()) {
        return;
      }
      const items = createMenuItems('');
      if (clipboard.hasContent()) {
        items.push(
          { label: jt('ide.tree.paste', 'Paste'), shortcutHint: 'Ctrl+V', action: () => clipboard.paste('') },
          { separator: true }
        );
      }
      items.push(
        { label: jt('common.refresh', 'Refresh'), action: () => refreshLoadedDirectories() },
        { label: jt('ide.tree.collapseAll', 'Collapse All'), action: () => collapseAllDirs() },
        ...buildRootContextMenuItems()
      );
      showMenu(event, items);
    }

    return { handleContextMenu };
  }

  return { createIdeTreeContextMenu };
});
