'use strict';
// Row 244: the Settings side of project hooks (`projectHooks.*`). The renderer names a project
// by id and a hook by id; the folder always comes from the project store. What it is shown is
// project content, so hidden characters are written out here and the text is escaped there.
// A refusal resolves `{ ok: false, code }`; nothing here throws and no path is ever logged.

const path = require('node:path');

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { HOOKS_DIR, HOOKS_FILE, showHidden } = require('../../workspace-project-hooks');
const { createStarterHooks } = require('../../workspace-project-hooks-starter');

const refusal = (code) => ({ ok: false, code });
const textOf = (value) => (typeof value === 'string' ? value : '');

const hookView = (hook, lastRun) => ({
  id: hook.id,
  event: hook.event,
  matcher: hook.matcher,
  status: hook.status,
  off: hook.off,
  reviewable: Boolean(hook.token),
  code: hook.code || (hook.files.some((file) => file.code) ? 'unreadable_file' : null),
  last_run: lastRun,
});

/**
 * @param {object} deps
 * @param {object} deps.host the holder from createProjectHooksHost
 * @param {(projectId: string) => ({ root_path?: string }|undefined)} deps.captureProject throws for an unknown project
 * @param {(target: string) => Promise<string>} [deps.openPath] resolves '' on success
 * @param {(level: string, event: string, fields: object) => void} [deps.logger]
 */
function createProjectHooksHandlers({ host, captureProject, openPath = null, logger = () => {} }) {
  async function view(root) {
    const { state, code, hookId, hooks } = await host.hooks.describe(root);
    return {
      ok: true,
      enabled: true,
      state,
      problem: code ? { code, hook_id: hookId } : null,
      hooks: hooks.map((hook) => hookView(hook, host.lastRun(root, hook.id))),
    };
  }

  // Runs `action(root, payload)` for the named project; a change answers with the new list.
  const forProject = (action) => async (_event, payload) => {
    if (!host.isEnabled()) return refusal('disabled');
    let root;
    try {
      root = textOf(captureProject(textOf(payload?.projectId).trim())?.root_path);
    } catch (_error) {
      root = '';
    }
    if (!root) return refusal('project_unavailable');
    try {
      return await action(root, payload);
    } catch (_error) {
      logger('WARN', 'project_hooks.settings_failed', {});
      return refusal('failed');
    }
  };
  const change = (action) => forProject(async (root, payload) => {
    const result = await action(root, payload);
    return result.ok ? view(root) : refusal(result.code);
  });

  async function review(root, payload) {
    const answer = await host.hooks.review(root, textOf(payload.id));
    if (!answer.ok) return refusal(answer.code);
    const { hook, files, token } = answer;
    return {
      ok: true,
      id: hook.id,
      event: hook.event,
      matcher: hook.matcher,
      command: hook.command.map(showHidden),
      timeout_seconds: hook.timeout_seconds,
      files: files.map((file) => ({ ...file, path: showHidden(file.path) })),
      token,
    };
  }

  async function openFile(root) {
    const { state, code } = await host.hooks.describe(root);
    if (state === 'none' || code === 'unsafe_path') return refusal(code || 'not_found');
    if (!openPath) return refusal('unavailable');
    return (await openPath(path.join(root, HOOKS_DIR, HOOKS_FILE))) ? refusal('open_failed') : { ok: true };
  }

  const describe = forProject(view);
  return Object.freeze({
    'projectHooks.describe': async (event, payload) => (host.isEnabled()
      ? describe(event, payload)
      : { ok: true, enabled: false, state: 'none', problem: null, hooks: [] }),
    'projectHooks.review': forProject(review),
    'projectHooks.confirm': change((root, payload) => host.hooks.confirm(root, textOf(payload.id), textOf(payload.token))),
    'projectHooks.confirmRemoval': change((root, payload) => host.hooks.confirmRemoval(root, textOf(payload.id))),
    'projectHooks.setOff': change((root, payload) => (typeof payload.off === 'boolean'
      ? host.hooks.setOff(root, textOf(payload.id), payload.off)
      : refusal('bad_request'))),
    'projectHooks.openFile': forProject(openFile),
    // The file opens beside the new row; a PC with no editor for it still gets the row.
    'projectHooks.createStarter': change(async (root) => {
      const created = await createStarterHooks(root);
      if (created.ok) await openFile(root);
      return created;
    }),
  });
}

/** Registers the `projectHooks.*` invoke handlers. */
function registerProjectHooksIpc(ipcMain, deps, authorization) {
  registerIpcInvokeHandlers(ipcMain, createProjectHooksHandlers(deps), authorization);
}

module.exports = { createProjectHooksHandlers, registerProjectHooksIpc };
