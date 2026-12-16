/* renderer/features/renderer-project-create.js - "New project" from the Chats sidebar (row 251).
 * Main picks the folder and finds or creates
 * its project (projects.createFromFolder); the Workspace never changes (D1 A). With chats, they
 * move there through the switcher's move engine (one toast, Undo, Open as Workspace); without,
 * a new chat opens in it, because the Chats panel shows a project only once it has a chat.
 *
 * Lazily loaded with renderer-project-menu.js and before renderer-project-switcher.js, which
 * composes it with its own cache, move engine and new-chat path.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererProjectCreate = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function noop() {}

  // ctx: { windowRef, jt, jtn, getProjectsApi, workspaceRootService, showToast, showError,
  //   appendClientLog, refresh, projectById, labelFor, currentProject, openProjectAsWorkspace,
  //   newChatInProject, moveSessionsToProject, emitChanged, isDisposed, uniqueIds }
  function createProjectFromFolderFlow(ctx) {
    const { jt, jtn } = ctx;

    function canCreateFromFolder() {
      const api = ctx.getProjectsApi();
      return Boolean(api && typeof api.createFromFolder === 'function');
    }

    function createdMessage(result, project, ids, moved) {
      const params = { name: project.name, path: project.rootPath, count: moved, workspace: '' };
      if (result.created !== true) {
        if (!ids.length) return jt('projects.create.existingWithChat', 'That folder is already the project "{name}". Started a new chat in it.', params);
        return ids.length === 1
          ? jt('projects.create.existingMovedOne', 'That folder is already the project "{name}". Moved this chat there.', params)
          : jtn('projects.create.existingMovedMany', moved, params, 'That folder is already the project "{name}". Moved {count} chat there.', 'That folder is already the project "{name}". Moved {count} chats there.');
      }
      // "Your Workspace stays on…" only when there is a Workspace project and it is another one.
      const current = ctx.currentProject();
      const stays = Boolean(current && current.id !== project.id);
      params.workspace = stays ? ctx.labelFor(current.id) : '';
      // One chat reads "this chat" (its own key); several are counted (a plural, as movedOne / movedMany).
      if (ids.length === 1) {
        return stays
          ? jt('projects.create.createdAndMovedOne', 'New project "{name}" from {path}. Moved this chat there. Your Workspace stays on {workspace}.', params)
          : jt('projects.create.createdAndMovedOneNoWorkspace', 'New project "{name}" from {path}. Moved this chat there.', params);
      }
      if (ids.length) {
        return stays
          ? jtn('projects.create.createdAndMovedMany', moved, params, 'New project "{name}" from {path}. Moved {count} chat there. Your Workspace stays on {workspace}.', 'New project "{name}" from {path}. Moved {count} chats there. Your Workspace stays on {workspace}.')
          : jtn('projects.create.createdAndMovedManyNoWorkspace', moved, params, 'New project "{name}" from {path}. Moved {count} chat there.', 'New project "{name}" from {path}. Moved {count} chats there.');
      }
      return stays
        ? jt('projects.create.createdWithChat', 'New project "{name}" from {path}, with a new chat in it. Your Workspace stays on {workspace}.', params)
        : jt('projects.create.createdWithChatNoWorkspace', 'New project "{name}" from {path}, with a new chat in it.', params);
    }

    function failureReason(result) {
      return String((result && (result.reason || (result.error && result.error.reason))) || '');
    }

    // Resolves main's answer, plus moveOutcome on a move; null when main offers no picker.
    // options: { sessionIds?, source }
    async function createProjectFromFolder(options) {
      const o = options || {};
      const api = ctx.getProjectsApi();
      if (!api || typeof api.createFromFolder !== 'function') return null;
      let result;
      try {
        result = await api.createFromFolder({});
      } catch (error) {
        result = { ok: false, error: { message: error && error.message ? error.message : String(error) } };
      }
      if (ctx.isDisposed()) return result;
      if (!result || result.ok !== true) {
        const reason = failureReason(result);
        // A picker already open (a second click, or Change folder in Settings) is not a failure.
        if (reason === 'canceled' || reason === 'cancelled' || reason === 'choose_in_progress') return result;
        ctx.appendClientLog('WARN', 'projects.create_from_folder_failed', { reason: reason.slice(0, 80) });
        ctx.showError(reason === 'project_store_read_only'
          ? jt('settings.projects.readOnly', 'Projects are read-only in this window.')
          : jt('projects.create.failed', 'Jenny couldn\'t create a project for this folder.'));
        return result;
      }
      const raw = result.project || {};
      const id = String(raw.id || '').trim();
      if (!id) return result;
      await ctx.refresh({ force: true });
      if (ctx.isDisposed()) return result;
      const listed = ctx.projectById(id);
      const project = {
        id,
        name: listed ? ctx.labelFor(id) : String(raw.name || ''),
        rootPath: (listed && listed.rootPath) || String(raw.root_path || ''),
      };
      const groups = (ctx.windowRef && ctx.windowRef.rendererChatsPanelProjects) || globalThis.rendererChatsPanelProjects;
      if (groups && typeof groups.expandProject === 'function') groups.expandProject(ctx.windowRef, id);
      const current = ctx.currentProject();
      const switchable = typeof (ctx.workspaceRootService && ctx.workspaceRootService.switchToProject) === 'function';
      const actions = (current && current.id === id) || !switchable
        ? []
        : [{
          id: 'open-as-workspace', kind: 'secondary',
          label: jt('projects.create.openAsWorkspace', 'Open as Workspace'),
          onClick: () => Promise.resolve(ctx.openProjectAsWorkspace(id)).catch(noop),
        }];
      const ids = ctx.uniqueIds(o.sessionIds || []);
      const out = Object.assign({}, result);
      const params = { name: project.name, path: project.rootPath };
      if (ids.length) {
        const moved = await ctx.moveSessionsToProject(ids, id, {
          source: o.source || 'menu',
          lead: (count) => createdMessage(result, project, ids, count),
          extraActions: actions,
        });
        out.moveOutcome = moved;
        if (ctx.isDisposed()) return out;
        // Nothing moved: the move engine said why a chat could not move, if one could not;
        // the project itself still needs saying (it shows in Chats only once it has a chat).
        if (moved && !moved.moved.length) {
          const nothingToMove = moved.unchanged.length === ids.length;
          const message = nothingToMove
            ? jt('projects.create.alreadyThere', 'That folder is already the project "{name}". Nothing to move.', params)
            : result.created === true ? jt('projects.create.createdNoChat', 'New project "{name}" from {path}. It shows in Chats once it has a chat.', params) : '';
          if (message) ctx.showToast(message, { tone: 'info', dedupeKey: 'projects:created', actions });
        }
      } else {
        const chatId = await ctx.newChatInProject(id);
        if (ctx.isDisposed()) return out;
        // No chat was made (newChatInProject resolved null): say so instead of claiming one.
        const message = chatId
          ? createdMessage(result, project, ids, 0)
          : result.created === true
            ? jt('projects.create.createdNoChat', 'New project "{name}" from {path}. It shows in Chats once it has a chat.', params)
            : jt('projects.create.existingNoChat', 'That folder is already the project "{name}". Jenny couldn\'t open a new chat in it.', params);
        ctx.showToast(message, { tone: 'info', dedupeKey: 'projects:created', actions });
      }
      ctx.appendClientLog('INFO', 'projects.created_from_folder', {
        source: String(o.source || ''), created: result.created === true, chats: ids.length,
      });
      ctx.emitChanged('create');
      return out;
    }

    return { canCreateFromFolder, createProjectFromFolder };
  }

  return { createProjectFromFolderFlow };
});
