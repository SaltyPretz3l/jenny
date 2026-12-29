/* renderer/chat/renderer-chat-right-stack.js - the Chat room's one right-hand stack (UMD).
 *
 * Row 190. The Chat room's workbench (renderer-chat-workbench.js) has one right stack: Session, Artifacts,
 * Changes and Project, plus optional views that join when first opened (file preview, Browser, Terminal,
 * Runs, Activity). Row 195: one view may show more than one mode (Project: Tasks and Notes; Runs: the list
 * and a helper's page); picking its tab opens the mode it last showed. This module keeps that stack and the
 * panels in step:
 *
 *   - The side panel (#artifactReviewPanel) is ONE live element. Its mode names the view that shows it
 *     (MODE_VIEW), and present() moves the panel into that view's host: the method the chat dock already
 *     uses, one element moved between hosts and never copied. The rail's state machine still owns the
 *     mode and the open state; it calls present() instead of sizing itself while this stack is active.
 *   - A tab the person picks (the view becomes shown) opens its mode through openMode(); the Session tab,
 *     and a stack that is collapsed or folded, close the panel without a dismissal.
 *   - The panel's own Close collapses the stack, or closes an optional view's tab.
 *
 * `presenting` guards the loop: a reveal this module makes never re-opens the mode that asked for it.
 * No DOM of its own, no storage.
 *
 * Row 204: the Chat room's bench is its drawer and rail (renderer-chat-workbench.js), not a stack: Runs, Terminal and
 * Live are permanent icons there, so only File, Browser and Activity are optional, and a panel opens the drawer only
 * when the person asked for it (info.userAsked) or Auto-open artifacts did; otherwise its icon gets a badge.
 * Row 206: Session is a column of its own there and never one of this stack's views, so showing Session no longer
 * closes the panel. The panel follows the detail pane alone: closed while the pane is closed, folded or behind
 * another view, and back as it was left when the pane shows its view again.
 *
 * Wave 4: the Workspace and the Board make their own instance over their workbench, with only the modes
 * they have a view for (deps.modeViews; row 195: Artifacts, Project and Runs in both), all of them
 * optional. serves(mode) tells the side panel whether the room on screen can show a mode beside its work. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatRightStack = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Side-panel mode -> the right-stack view that shows it.
  const MODE_VIEW = Object.freeze({
    artifact: 'artifacts',
    code_review: 'changes',
    tasks: 'project',
    notes: 'project',
    project_recap: 'project',
    file_preview: 'preview',
    browser: 'browser',
    live: 'live-view',
    terminal: 'terminal',
    background_tasks: 'runs',
    subagents: 'helpers',
  });

  // Wave 4: each other room's stack by its view name ('ide', 'board'); the side panel asks for the one on screen.
  const rooms = new Map();
  // The side panel's state machine, handed over once by the app (renderer-app-chat-workbench-composition.js).
  let panelAccess = { rail: () => null, openMode: () => false };
  function setPanelAccess(access) { panelAccess = Object.assign({}, panelAccess, access || {}); }
  function registerRoom(view, getStack) {
    rooms.set(view, getStack);
    return () => { if (rooms.get(view) === getStack) rooms.delete(view); };
  }
  function roomStack(view) {
    const get = rooms.get(view);
    return (get && get()) || null;
  }

  /* deps = {
   *   bench: { hostFor, isViewVisible, revealView, collapseStackOf, hasView, addView, removeView, getActiveView },
   *   getPanel() -> the side panel element or null,
   *   rail() -> { visible: bool, mode: string, collapse() } | null (the side panel's state machine),
   *   openMode(mode) -> bool (opens a mode with its content, as the old toolbar buttons did),
 *   resumeMode?(mode) -> bool (shows a mode again as it was left; absent: openMode),
   *   modeFor?(viewId, modes) -> the mode a view with several should open on (absent or unknown: the last it showed),
   *   modeViews?: { [mode]: viewId } (default MODE_VIEW), optionalViews?: viewId[] (views that join when opened and leave on Close) } */
  function createChatRightStack(deps) {
    const d = deps || {};
    const bench = d.bench;
    const modeViews = d.modeViews || MODE_VIEW;
    const optionalViews = d.optionalViews || [];
    // A view's modes in the order listed: the first is the one it opens on until it has shown another.
    const viewModes = Object.keys(modeViews).reduce((out, mode) => { (out[modeViews[mode]] = out[modeViews[mode]] || []).push(mode); return out; }, {});
    const lastMode = {};
    function modeOf(viewId) {
      const modes = viewModes[viewId];
      if (!modes) return '';
      let wanted;
      try { wanted = typeof d.modeFor === 'function' ? d.modeFor(viewId, modes.slice()) : ''; } catch (_error) { wanted = ''; }
      if (modes.indexOf(wanted) >= 0) return wanted;
      return modes.indexOf(lastMode[viewId]) >= 0 ? lastMode[viewId] : modes[0];
    }
    const serves = (mode) => Object.prototype.hasOwnProperty.call(modeViews, mode);
    // This room's view for a mode: the Chat room falls back to Artifacts; a room without the mode has none.
    const viewOf = (mode) => (serves(mode) ? modeViews[mode] : (d.modeViews ? '' : 'artifacts'));
    let presenting = false;
    let shownMode = ''; // the mode the panel last showed in its view; '' while it is closed
    // The mode afterRender closed because its view stopped showing (a fold, a collapsed stack). When that view shows
    // again the panel comes back as it was left: no fresh content, no focus taken from the composer.
    let suspendedMode = '';

    function guarded(run) {
      const was = presenting;
      presenting = true;
      try { return run(); } finally { presenting = was; }
    }

    function railState() {
      try { return typeof d.rail === 'function' ? d.rail() : null; } catch (_error) { return null; }
    }

    function placePanel(viewId) {
      const panel = typeof d.getPanel === 'function' ? d.getPanel() : null;
      const host = panel ? bench.hostFor(viewId) : null;
      if (host && panel.parentNode !== host) host.appendChild(panel);
      return panel;
    }

    // The rail's classes on the panel and the chat view while hosted.
    // Before any reveal: a reveal re-renders the stack, which reads this state.
    function applyPanelChrome(info, visible, mode) {
      const { panel, chatView } = info;
      if (panel) {
        panel.classList.toggle('code-review-mode', mode === 'code_review');
        panel.dataset.artifactReviewMode = mode;
        panel.classList.toggle('hidden', !visible);
      }
      if (chatView) {
        chatView.classList.toggle('artifact-review-mode', visible);
        chatView.classList.toggle('code-review-open', visible && mode === 'code_review');
      }
    }

    // Row 204 (D10), Chat only: a panel that asks to show while nobody asked for it stays closed. Its view gets its
    // icon (a contextual one joins the rail) and, for an open (info.explicit), its badge; a view on screen keeps its own panel.
    function presentQuietly(info, viewId, mode) {
      applyPanelChrome(info || {}, false, mode);
      lastMode[viewId] = mode;
      const was = shownMode;
      shownMode = '';
      guarded(() => {
        if (!bench.hasView(viewId)) bench.addView(viewId);
        const state = railState();
        if (state && state.visible) state.collapse();
      });
      suspendedMode = mode;
      if (info && info.explicit === true && typeof d.onQuiet === 'function') d.onQuiet(viewId);
      // Another view's panel was on screen: it comes back as it was left (its scope, its page), not opened afresh.
      const active = bench.getActiveView();
      if (was && active && active !== viewId && bench.isViewVisible(active)) { suspendedMode = was; onViewShown(active); }
      return true;
    }

    // The panel on screen stops showing: its view's drawer follows (a contextual view leaves the rail). closeRail: the
    // rail's state machine still says open and is told to close first.
    function closeShown(closeRail) {
      const shownView = viewOf(shownMode);
      shownMode = '';
      let removed = false;
      guarded(() => {
        const state = closeRail ? railState() : null;
        if (state && state.visible) state.collapse();
        // The panel's own Close (or a rule that closed it) while its view shows: the stack follows.
        if (bench.isViewVisible(shownView) && bench.getActiveView(shownView) === shownView) {
          removed = optionalViews.indexOf(shownView) >= 0;
          if (removed) bench.removeView(shownView);
          else bench.collapseStackOf(shownView);
        }
      });
      if (removed) afterRemove();
      return true;
    }

    // The rail's layout pass, while this stack is active. info = { visible, mode, panel?, chatView?, explicit?, userAsked?, waiting? }
    // (userAsked: the person asked for this panel, or the opt-in Auto-open artifacts did).
    function present(info) {
      const visible = Boolean(info && info.visible);
      const mode = String((info && info.mode) || 'artifact');
      // Another room adds its optional tab only on an open made there (info.explicit), never because the panel
      // was already open when the room came on screen: the tab would cover the chat in the dock.
      const viewId = viewOf(mode);
      const shows = visible && Boolean(viewId) && (!d.modeViews || bench.hasView(viewId) || (info && info.explicit === true));
      const asked = Boolean(info && info.userAsked === true);
      if (shows && !d.modeViews && !asked && !bench.isViewVisible(viewId)) {
        // A panel on screen that hands the column back to Artifacts closed itself (Escape in Changes, a file preview
        // that lost its chat or its folder): its view closes. Nobody asked for Artifacts, so nothing opens in its place.
        if (mode === 'artifact' && shownMode && shownMode !== mode && !(info && info.explicit === true)) return closeShown(true);
        return presentQuietly(info, viewId, mode);
      }
      applyPanelChrome(info || {}, shows, mode);
      if (shows) {
        // Workspace and Board: reveal on a new mode or an explicit open only (the rail presents on every render pass,
        // and a stack the solver keeps folded would otherwise force a render each time). Chat: only on a user-asked open.
        // A view the room shows by itself (quietViews) is not uncovered by a panel left open in another room.
        const reveal = d.modeViews ? (info && info.explicit === true) || (shownMode !== mode && (d.quietViews || []).indexOf(viewId) < 0) : asked;
        shownMode = mode;
        lastMode[viewId] = mode;
        suspendedMode = '';
        guarded(() => {
          if (!bench.hasView(viewId)) bench.addView(viewId);
          const panel = placePanel(viewId);
          if (panel) panel.classList.remove('hidden');
          if (reveal && !bench.isViewVisible(viewId)) bench.revealView(viewId, { quiet: !asked });
        });
        return true;
      }
      // A panel that never showed (no chat to show it for) is no dismissal: its view keeps showing. In Chat neither is an
      // open one that lost its chat for now (info.waiting: signed out, no chat selected): the drawer stays as it was.
      if (!shownMode) return true;
      if (!d.modeViews && info && info.waiting === true) { shownMode = ''; return true; }
      return closeShown(false);
    }

    // Chat's drawer goes back to the view open before a contextual one; that view's panel opens once presenting ends.
    function afterRemove() {
      if (typeof bench.afterRemove === 'function') bench.afterRemove();
    }

    // A view became shown (a tab, a strip button, a reveal). Opens its mode, or closes the panel for Activity.
    function onViewShown(viewId) {
      if (presenting) return;
      const state = railState();
      const resume = suspendedMode;
      suspendedMode = '';
      if (viewId === 'activity') {
        if (state && state.visible) guarded(() => state.collapse());
        return;
      }
      // The panel already shows one of this view's modes (Notes inside Project): it only needs its host.
      if (state && state.visible && viewModes[viewId] && viewOf(state.mode) === viewId && serves(state.mode)) { placePanel(viewId); return; }
      const mode = modeOf(viewId);
      if (!mode) return;
      guarded(() => {
        if (resume === mode && typeof d.resumeMode === 'function') d.resumeMode(mode);
        else if (typeof d.openMode === 'function') d.openMode(mode);
      });
      placePanel(viewId);
    }

    // After every workbench render: a panel whose view is no longer shown (collapsed, folded, moved behind
    // another tab) closes without a dismissal; it reopens when its view shows again.
    function afterRender() {
      if (presenting) return;
      const state = railState();
      if (!state || !state.visible) return;
      if (bench.isViewVisible(viewOf(state.mode))) return;
      const mode = state.mode;
      guarded(() => state.collapse());
      suspendedMode = mode;
    }

    // An optional view's own Close action.
    function closeView(viewId) {
      if (optionalViews.indexOf(viewId) < 0) return false;
      const state = railState();
      if (state && state.visible && viewOf(state.mode) === viewId) guarded(() => state.collapse());
      guarded(() => bench.removeView(viewId));
      afterRemove();
      return true;
    }

    return { present, onViewShown, afterRender, closeView, serves, size: d.bench.size || null };
  }

  // The side panel's home in #chatView: before the Activity panel while that is home too, else last.
  function parkSidePanel(panel) {
    const doc = panel && panel.ownerDocument;
    const view = doc && doc.getElementById('chatView');
    const context = doc && doc.getElementById('chatContextPanel');
    if (view) view.insertBefore(panel, context && context.parentNode === view ? context : null);
  }

  /* Wave 4: another room's stack over its own workbench (the Workspace's, the Board's). A view named
   * in opts.fixedViews is always there; any other joins beside the first of opts.near the layout holds, and its Close takes it out.
   * opts = { workbench, getLayout(), commit(next), model, ops, modeViews, near: viewId[], jt?, icons?, doc? }; the
   *   panel is #artifactReviewPanel and its state machine is the one setPanelAccess was given. Returns the stack plus views(): the room's view entries for those tabs, and dispose(). */
  function createRoomStack(opts) {
    const o = opts || {};
    const wb = o.workbench;
    const ids = Object.keys(o.modeViews).map((mode) => o.modeViews[mode]).filter((id, at, list) => list.indexOf(id) === at);
    const fixed = o.fixedViews || []; // always in the room's tree: no Close, never removed
    const optional = ids.filter((id) => fixed.indexOf(id) < 0);
    const hasView = (id) => o.model.findView(o.getLayout(), id) !== null;
    // The room's own view (the chat, else Changes) in the stack that holds a fixed one.
    const ownBeside = (id) => {
      const at = o.model.findView(o.getLayout(), id);
      return at ? ['chat', 'changes'].find((own) => { const found = o.model.findView(o.getLayout(), own); return Boolean(found) && found.stackId === at.stackId; }) : undefined;
    };
    const getPanel = () => (o.doc || globalThis.document)?.getElementById('artifactReviewPanel') || null;
    // The live panel never leaves the page inside a tab's host: every room finds it in the document.
    const sendPanelHome = (id) => {
      const panel = getPanel();
      if (panel && wb.hostFor(id)?.contains(panel)) { panel.classList.add('hidden'); parkSidePanel(panel); }
    };
    const bench = {
      hostFor: (id) => wb.hostFor(id),
      isViewVisible: (id) => wb.isViewVisible(id),
      revealView: (id, opts) => wb.revealView(id, opts),
      // A fixed view whose panel closed gives way to the chat; folding its stack would take the chat away too.
      collapseStackOf: (id) => { const own = fixed.indexOf(id) >= 0 ? ownBeside(id) : ''; return own ? wb.revealView(own, { quiet: true }) : wb.collapseStackOf(id); },
      getActiveView: (id) => wb.getActiveView(id),
      hasView,
      addView(id) {
        const near = hasView(id) ? null : (o.near || []).find(hasView);
        if (near) o.commit(o.ops.addView(o.getLayout(), id, near));
      },
      // A view that leaves takes its host out of the document: the live panel goes home first, hidden.
      removeView(id) {
        if (!hasView(id)) return;
        sendPanelHome(id);
        // The tab in front leaves: the chat comes forward, not a neighbour whose panel is not open.
        const own = o.model.findView(o.getLayout(), id).active ? ownBeside(id) : '';
        const next = o.ops.removeView(o.getLayout(), id);
        o.commit(own ? o.model.setActiveView(next, own) : next);
      },
    };
    const stack = createChatRightStack({
      bench, getPanel, modeViews: o.modeViews, optionalViews: optional, quietViews: o.autoRuns ? fixed.concat('runs') : fixed,
      rail: () => panelAccess.rail(),
      openMode: (mode) => panelAccess.openMode(mode),
    });
    // A tab saved in the room's layout would come back empty after a restart (as in Chat, its tab joins when the
    // panel opens here): the room starts without them, and on the chat where a fixed one was in front.
    const start = o.getLayout();
    let next = optional.filter(hasView).reduce((tree, id) => o.ops.removeView(tree, id), start);
    fixed.forEach((id) => { const own = ownBeside(id); if (own && o.model.findView(next, id).active) next = o.model.setActiveView(next, own); });
    if (next !== start) o.commit(next);
    const jt = typeof o.jt === 'function' ? o.jt : (key, fallback) => fallback;
    // Shown while the side panel has nothing to put in Project: no chat is selected (styles/ide-chat-dock.css hides it otherwise).
    const projectHost = fixed.indexOf('project') >= 0 ? wb.hostFor('project') : null;
    if (projectHost) {
      const empty = projectHost.ownerDocument.createElement('p');
      empty.className = 'room-project-empty';
      empty.textContent = jt('board.project.noChat', 'Pick or start a chat to see its project here.');
      projectHost.appendChild(empty);
    }
    const icons = () => o.icons || (globalThis.rendererChatWorkbench && globalThis.rendererChatWorkbench.ICONS) || {}; // Chat's room may load after this one
    const LABELS = {
      artifacts: () => jt('chat.workbench.view.artifacts', 'Artifacts'),
      project: () => jt('chat.workbench.view.project', 'Project'),
      runs: () => jt('chat.workbench.view.runs', 'Runs'),
      helpers: () => jt('chat.workbench.view.helpers', 'Helpers'),
    };
    // Runs and Helpers carry what is running, as Chat's rail does: a tab past the edge then puts its dot on the More button.
    const win = (o.doc || globalThis.document)?.defaultView || globalThis;
    const counts = {
      runs: () => win.rendererBackgroundTasksPanel?.runningCount?.() || 0,
      helpers: () => win.rendererSubagentHelpers?.runningCount?.() || 0,
    };
    // autoRuns: a run that just started brings the Runs tab in behind the view on screen. Once per run, so a Runs tab
    // the person closed stays closed until the next one starts.
    const runsSeen = new Set();
    function sync() {
      if (typeof o.autoRuns !== 'function' || !o.autoRuns()) return;
      const fresh = (win.rendererBackgroundTasksPanel?.runningIds?.() || []).filter((id) => !runsSeen.has(id));
      fresh.forEach((id) => runsSeen.add(id));
      const near = fresh.length && !hasView('runs') ? (o.near || []).find(hasView) : '';
      if (!near) return;
      const tree = o.getLayout();
      const at = o.model.findView(tree, near);
      const front = o.model.listViews(tree).find((id) => { const found = o.model.findView(tree, id); return found.stackId === at.stackId && found.active; });
      const joined = o.model.setActiveView(o.ops.addView(tree, 'runs', near), front);
      o.commit(o.model.setCollapsed(joined, o.model.findView(joined, 'runs').stackId, at.collapsed));
    }
    let countsShown = '';
    function onSignals() {
      sync();
      const now = ids.map((id) => (counts[id] && hasView(id) ? counts[id]() : 0)).join();
      if (now === countsShown) return;
      countsShown = now;
      wb.render();
    }
    win.addEventListener?.('jenny:side-signals-changed', onSignals);
    const dispose = () => win.removeEventListener?.('jenny:side-signals-changed', onSignals);
    function views() {
      const out = {};
      ids.forEach((id) => {
        const label = LABELS[id];
        out[id] = {
          label,
          count: counts[id],
          get icon() { return icons()[id]; },
          onShow: () => stack.onViewShown(id),
          onPark: () => sendPanelHome(id), // Zen Mode, or a team board's Project
          actions: () => (fixed.indexOf(id) >= 0 ? [] : [{ name: 'close', label: jt('chat.workbench.closeView', 'Close {name}', { name: label() }), icon: icons().close }]),
          onAction: (name) => { if (name === 'close') stack.closeView(id); },
        };
      });
      return out;
    }
    // Before a reset: the room's tabs leave the way their Close takes them, so the live panel goes home first.
    const releaseViews = () => ids.forEach((id) => bench.removeView(id));
    // A view the room cannot show now (a team board's Project) sends its panel to Chat instead.
    const serves = (mode) => stack.serves(mode) && (typeof o.isViewAvailable !== 'function' || o.isViewAvailable(o.modeViews[mode]) !== false);
    return Object.assign({}, stack, { views, ids, releaseViews, dispose, sync, serves });
  }

  // Shared right-rail preview surface reset (row 235 W1.4, Drift Bug #4):
  // clears every header/meta field AND hides every artifact/editor/jump action
  // button so switching between any of the 7 rail modes never leaks stale chrome.
  function prepareRailPreviewSurface(surface) {
    if (!surface) return null;
    surface.detailPanel?.classList?.remove('hidden');
    for (const hidden of [
      surface.detailEmpty, surface.metaPane, surface.saveButton, surface.revertButton,
      surface.revealButton, surface.openExternalButton, surface.deleteButton,
      surface.jumpButton, surface.editorShell, surface.dirtyBadge,
    ]) {
      hidden?.classList?.add('hidden');
    }
    for (const field of [
      surface.detailKicker, surface.detailTitle, surface.detailPath,
      surface.detailStatus, surface.detailNote,
    ]) {
      if (field) field.textContent = '';
    }
    if (surface.detailMeta) surface.detailMeta.replaceChildren();
    if (surface.provenanceTimeline) surface.provenanceTimeline.replaceChildren();
    const host = surface.previewContent || surface;
    host?.classList?.remove?.('hidden');
    return host;
  }

  return { createChatRightStack, createRoomStack, parkSidePanel, prepareRailPreviewSurface, setPanelAccess, registerRoom, roomStack, MODE_VIEW };
});
