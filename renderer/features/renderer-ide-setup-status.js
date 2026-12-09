/* renderer/features/renderer-ide-setup-status.js
 *
 * The Workspace status bar's quiet item "Setup: n missing": shown while a project is open, the
 * check has answered, and the project uses at least one tool that is not on this PC. Clicking it
 * opens Settings > Editor at the "Tools on this PC" group (renderer-settings-editor-setup.js).
 *
 * The answer comes from workspaceSetup.describe(). Nothing here runs on a timer or at app boot:
 * the item asks when the status bar first draws it for a project folder, again when the folder
 * changes, and takes the Settings group's answer when that group finishes a check (notifyChanged),
 * so a "Check again" there updates the bar without a second question. The pure statusView is
 * exported for tests; createSetupStatus owns the stored view. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeSetupStatus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  function noop() {}

  const MAX_TOOLS = 40;

  /**
   * { text, title, count } for an answer from describe (or the Settings group's reading of one);
   * null unless the check is on, a project is open and it uses a tool that is not found.
   */
  function statusView(data) {
    if (!data || typeof data !== 'object' || data.ok !== true || data.enabled !== true) return null;
    if (!data.project || data.project.open !== true || !Array.isArray(data.tools)) return null;
    const count = data.tools.slice(0, MAX_TOOLS).filter((tool) => tool && tool.uses === true && tool.found !== true).length;
    if (count < 1) return null;
    return {
      text: jt('ide.setup.status.text', 'Setup: {n} missing', { n: count }),
      title: jt('ide.setup.status.title', 'Tools this project can use that are not on this PC'),
      count,
    };
  }

  // Live items, so the Settings group can hand its answer to every status bar that is showing one.
  const listeners = new Set();
  // A click that came before the Settings scripts loaded: the group takes it when it first mounts.
  let focusRequested = false;
  function takeFocusRequest() {
    const asked = focusRequested;
    focusRequested = false;
    return asked;
  }

  /**
   * Called by the Settings group after each answer: `answer` is its reading of describe (or null
   * when the check is off or failed).
   */
  function notifyChanged(answer) {
    listeners.forEach((listener) => { listener(answer); });
  }

  /**
   * deps: api (or getApi) = workspaceSetup, getRootKey (optional) = the open folder, onChange =
   * redraw the bar, onOpen = open Settings > Editor. Returns { getStatus, refresh, open, dispose }.
   */
  function createSetupStatus(deps) {
    const options = deps || {};
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => options.api || null;
    const getRootKey = typeof options.getRootKey === 'function' ? options.getRootKey : null;
    const onChange = typeof options.onChange === 'function' ? options.onChange : noop;
    const onOpen = typeof options.onOpen === 'function' ? options.onOpen : noop;
    let view = null;
    let seenRoot = null;
    let sequence = 0;
    let disposed = false;
    let asking = 0;

    function adopt(answer) {
      view = statusView(answer);
      onChange();
    }

    async function refresh() {
      const mine = ++sequence;
      const api = getApi();
      let asked;
      try { asked = api && typeof api.describe === 'function' ? api.describe() : null; } catch (_error) { asked = null; }
      let answer;
      // Always awaited, so the bar is never redrawn from inside the draw that asked (getStatus runs while it renders).
      asking += 1;
      try { answer = await asked; } catch (_error) { answer = null; }
      asking -= 1;
      if (mine !== sequence || disposed) return;
      adopt(answer);
    }

    function onNotified(answer) {
      // While this item's own question is out (the project just changed), its answer is the one that counts.
      if (disposed || asking > 0) return;
      adopt(answer);
    }
    listeners.add(onNotified);

    // The view for the folder that is open. A new folder drops the old answer and asks again; no folder asks nothing.
    function getStatus() {
      if (getRootKey && !disposed) {
        const key = String(getRootKey() || '');
        if (key !== seenRoot) {
          seenRoot = key;
          view = null;
          sequence += 1;
          globalThis.rendererSettingsEditorSetup?.invalidate?.(); // Settings asks again for the new project
          if (key) void refresh();
        }
      }
      return view;
    }

    // Settings opens on the group: the group is asked to take focus, or told when it loads.
    function open() {
      const group = globalThis.rendererSettingsEditorSetup;
      if (group && typeof group.requestFocus === 'function') group.requestFocus();
      else focusRequested = true;
      onOpen();
    }

    function dispose() {
      disposed = true;
      listeners.delete(onNotified);
    }

    return { getStatus, refresh, open, dispose };
  }

  return { statusView, createSetupStatus, notifyChanged, takeFocusRequest };
});
