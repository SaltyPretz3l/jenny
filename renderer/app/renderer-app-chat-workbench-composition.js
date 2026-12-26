/* renderer/app/renderer-app-chat-workbench-composition.js - builds and keeps the Chat room's workbench (UMD).
 *
 * Row 190. renderer-chat-workbench.js is the binding; this composition hands it the app's seams (the side panel's
 * state machine through the shell artifact bridge, the session rail's host, New chat, the composer) and mounts it
 * once at boot: the Chat room is always on the workbench (Wave 5 deleted the old shell and its kill switch).
 * The live controller is published as window.rendererChatWorkbenchController for the shortcuts. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererAppChatWorkbenchComposition = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* An open Artifacts pane follows the chat (owner, 2026-12-23): it closes on the way to a chat that has none and comes
   * back with the next chat that has some, unless another view is open by then. One the user opened in an empty chat
   * stays, and with two panes on screen a click between them never moves the layout.
   * d = { count(sessionId) -> number | null (not loaded yet), isShown(), isDetailOpen(), isSplit(), close(), open() } */
  function createArtifactsFollow(d) {
    let waiting = null; // the chat just shown, until its messages are counted
    let fromEmpty = false;
    let putAway = false;
    function settle() {
      if (waiting === null) return;
      const count = d.count(waiting);
      if (count === null) return;
      waiting = null;
      if (d.isSplit()) return;
      if (count === 0) {
        if (!d.isShown() || fromEmpty) return;
        putAway = true;
        d.close();
      } else if (putAway) {
        putAway = false;
        if (!d.isDetailOpen()) d.open();
      }
    }
    return {
      chatChanged(from, to) { fromEmpty = d.count(from) === 0; waiting = to; settle(); },
      counted(sessionId) { if (sessionId === waiting) settle(); },
    };
  }

  /* o = { state, windowRef, documentRef, getArtifactBridge() -> shell artifact bridge, applyViewChrome(),
   *       appendClientLog(), registerCleanup() } */
  function composeChatWorkbench(o) {
    const win = o.windowRef;
    const doc = o.documentRef;
    const log = (...args) => { try { o.appendClientLog?.(...args); } catch (_error) { /* logging never blocks */ } };
    let controller = null;
    const jt = (key, fallback, params) => (win.jennyI18n?.t ? win.jennyI18n.t(key, fallback, params) : fallback);

    const focusedPane = () => doc.querySelector('#chatView > .chat-pane[data-pane-focused="true"]') || doc.getElementById('chatPane0');

    // Changes waiting for the owner (row 204, section 7.3). While the Changes client is loaded its cached list answers
    // (reading it never starts a load). Before that, a small watcher: the suggestedChanges.onChanged event (it carries
    // pending_count) and one list() per chat change and per window focus. Never the Changes view's scripts, no timer.
    let stopChangesWatch = null;
    const pendingBySession = new Map();
    let listedFor = '';
    const currentSession = () => String(o.state?.currentSessionId || '');
    // The rail repaints only when the shown chat's count changed (a window focus or another chat's event costs no render).
    function notePending(sessionId, count) {
      const before = pendingBySession.get(sessionId) || 0;
      pendingBySession.set(sessionId, count);
      if (pendingBySession.size > 32) pendingBySession.delete(pendingBySession.keys().next().value);
      if (count !== before && sessionId === currentSession()) onSignals();
    }
    function listPending(sessionId) {
      const api = win.jennyShell?.suggestedChanges;
      if (!sessionId || typeof api?.list !== 'function') return;
      Promise.resolve().then(() => api.list({ sessionId })).then((list) => {
        if (list && list.ok !== false) notePending(sessionId, Number(list.pending_count) || 0);
      }, () => {});
    }
    let stopPendingEvents = null;
    try {
      stopPendingEvents = win.jennyShell?.suggestedChanges?.onChanged?.((event) => {
        const sessionId = String(event?.session_id || '');
        if (!sessionId) return;
        if (typeof event.pending_count === 'number' && Number.isFinite(event.pending_count)) notePending(sessionId, event.pending_count);
        else if (sessionId === currentSession()) listPending(sessionId);
      }) || null;
    } catch (_error) { stopPendingEvents = null; }
    // Back in the window: one read for the shown chat, unless another room shows or the Changes client already holds its list.
    const onWindowFocus = () => {
      const sessionId = currentSession();
      const view = doc.documentElement.dataset.activeView;
      if ((view && view !== 'chat') || win.rendererSuggestedChangesClient?.getSharedClient?.()?.peek?.(sessionId)) return;
      listedFor = sessionId;
      listPending(sessionId);
    };
    win.addEventListener?.('focus', onWindowFocus);
    function changesWaiting() {
      const sessionId = currentSession();
      const client = win.rendererSuggestedChangesClient?.getSharedClient?.() || null;
      if (client && typeof client.peek === 'function') {
        if (!stopChangesWatch && typeof client.subscribe === 'function') stopChangesWatch = client.subscribe(() => onSignals());
        const list = client.peek(sessionId);
        if (list) return Number(list.pending_count) || 0;
      }
      if (sessionId && sessionId !== listedFor) { listedFor = sessionId; listPending(sessionId); }
      return pendingBySession.get(sessionId) || 0;
    }

    // Artifacts: an accent dot from a turn's new artifacts while the drawer is closed or on another view, until
    // Artifacts shows (per chat, in memory only; renderer-shell-artifact-bridge.js sends the event).
    const artifactsUnread = new Set();
    const onArtifactsArrived = (event) => {
      const sessionId = String(event?.detail?.sessionId || '');
      if (!sessionId || (sessionId === currentSession() && controller?.isViewVisible?.('artifacts') === true)) return;
      artifactsUnread.add(sessionId);
      if (artifactsUnread.size > 64) artifactsUnread.delete(artifactsUnread.values().next().value);
      onSignals();
    };
    win.addEventListener?.('jenny:artifacts-arrived', onArtifactsArrived);
    function settleArtifacts() { if (controller?.isViewVisible?.('artifacts') === true) artifactsUnread.delete(currentSession()); }

    function build() {
      const utils = win.rendererChatWorkbench;
      const model = win.jennyWorkbenchLayoutModel;
      if (!utils || !model || !win.rendererChatLayoutStore || !win.rendererChatRightStack) return null;
      let storage;
      try { storage = win.localStorage; } catch (_error) { storage = null; }
      return utils.createChatWorkbench({
        doc,
        win,
        workbenchUtils: win.rendererIdeWorkbench,
        layoutModel: model,
        layoutOps: win.jennyWorkbenchLayoutOps,
        store: win.rendererChatLayoutStore.createChatLayoutStore({ storage: storage || { getItem: () => null, setItem: () => {} }, model }),
        rightStackUtils: win.rendererChatRightStack,
        jt,
        newChat: () => doc.getElementById('newChatButton')?.click?.(),
        panelMenuItems: () => win.rendererChatsPanelMenuItems?.() || [],
        focusComposer: () => {
          const input = focusedPane()?.querySelector?.('[data-chat-node="chatInput"]');
          if (!input || typeof input.focus !== 'function') return false;
          input.focus({ preventScroll: true });
          return true;
        },
        openMode: (mode) => o.getArtifactBridge()?.openRailMode?.(mode) === true,
        resumeMode: (mode) => o.getArtifactBridge()?.resumeRailMode?.(mode) === true,
        rail: () => o.getArtifactBridge()?.getRailState?.() || null,
        // Row 204: the rail's quiet badges (a count means "look here"; a dot "something changed").
        badges: {
          session: () => { const asked = win.rendererSessionRail?.attention?.(); return asked ? { dot: asked } : null; }, // { tone: 'warn' } or { pulse: true }; the rail normalises it
          artifacts: () => (artifactsUnread.has(currentSession()) ? { dot: { tone: 'accent' } } : null),
          changes: () => { const count = changesWaiting(); return count > 0 ? { count } : null; },
          project: () => (win.rendererProjectTabSignals?.noteChanged?.() === true ? { dot: { tone: 'accent' }, label: jt('chat.workbench.noteChanged', 'a note changed') } : null),
          runs: () => {
            const count = win.rendererBackgroundTasksPanel?.runningCount?.() || 0;
            return count > 0 ? { count, dot: { tone: 'accent', pulse: true }, label: jt('chat.rightRail.running', '{count} running', { count }) } : null;
          },
          helpers: () => {
            const count = win.rendererSubagentHelpers?.runningCount?.() || 0;
            return count > 0 ? { count, dot: { tone: 'accent', pulse: true }, label: jt('chat.rightRail.running', '{count} running', { count }) } : null;
          },
        },
        // The chat pane's More menu offered Terminal on the same condition (row 178).
        isViewAvailable: (id) => id !== 'terminal' || (typeof win.rendererChatTerminalPanel?.toggle === 'function'
          && Boolean(win.jennyShell?.workspacePty) && o.state?.features?.featureFlags?.chat_terminal_panel !== false),
        modeFor: (viewId) => (viewId === 'project' ? win.rendererProjectTabSignals?.preferredSide?.() || '' : ''),
        isActivityAvailable: () => o.state?.features?.featureFlags?.activity_monitor === true,
        isLiveViewAvailable: () => o.state?.features?.featureFlags?.live_run_view !== false, // row 197
        // The tab's Close: Activity's own close control (renderer-chat-activity.js listens on the document).
        closeActivity: () => doc.querySelector('#chatContextPanel.activity-mode [data-activity-action="close"]')?.click?.(),
        onSessionShown: () => { win.rendererSessionRail?.syncHosts?.(); syncSessionOwner(); },
        // Row 206: a maximized detail pane says so when a tool approval waits in the shown chat.
        isWaiting: () => {
          const sessionId = currentSession();
          return Boolean(sessionId) && [...(o.state?.pendingToolApprovals?.values?.() || [])].some((approval) => String(approval?.sessionId || '') === sessionId);
        },
        onUnmount: () => { win.rendererSessionRail?.syncHosts?.(); settleProject(); },
        // A fold, reopen, room switch or pane count change: the rail catches up when shown, the owner line follows.
        onRendered: () => { win.rendererSessionRail?.syncHosts?.(); syncSessionOwner(); settleProject(); settleArtifacts(); },
        log,
      });
    }

    // Workspace and Board host the same side panel in their own stacks (Wave 4): they drive it through this access.
    win.rendererChatRightStack?.setPanelAccess?.({
      rail: () => o.getArtifactBridge()?.getRailState?.() || null,
      openMode: (mode) => o.getArtifactBridge()?.openRailMode?.(mode) === true,
    });

    // The focused chat pane's session rail lives in the Session view; every other rail hides.
    win.rendererSessionRail?.configure?.({
      getHost: (pane) => {
        if (!controller || !controller.isMounted()) return null;
        const inChat = Boolean(pane && pane.closest && pane.closest('#chatView'));
        return inChat && pane.dataset?.paneFocused === 'true' ? controller.hostFor('session') : null;
      },
      isShown: () => doc.documentElement.dataset.activeView === 'chat' && controller?.isViewVisible?.('session') === true,
      // Row 195: "Running now" reads Runs + Helpers, so the Session rail never disagrees; helper rows open Helpers, runs open Runs.
      getRunningRows: (sessionId) => {
        const runs = win.rendererBackgroundTasksPanel?.runningRows?.(sessionId);
        const helpers = win.rendererSubagentHelpers?.runningRows?.(sessionId);
        if (runs === null && helpers === null) return null;
        return [].concat(Array.isArray(runs) ? runs : [], Array.isArray(helpers) ? helpers : []);
      },
      openRun: (id, context) => (String(id || '').startsWith('helper:')
        ? win.rendererSubagentHelpers?.openRun?.(id, { sessionId: context?.ownerSessionId })
        : win.rendererBackgroundTasksPanel?.openRun?.(id, { sessionId: context?.ownerSessionId })),
      openRuns: (context) => win.rendererBackgroundTasksPanel?.open?.({ sessionId: context?.ownerSessionId }),
      // Row 206 C22: how many of the tasks pane's rows have finished, and Stop for a task that has one.
      getFinishedCount: (sessionId) => win.rendererBackgroundTasksPanel?.finishedCount?.(sessionId) ?? null,
      stopRun: (id, context) => win.rendererBackgroundTasksPanel?.stopRun?.(id, { sessionId: context?.ownerSessionId }),
      // The checklist is the focused chat's (the Tasks list read the same source before it moved here).
      getChecklist: (sessionId) => (sessionId === o.state?.currentSessionId ? win.rendererProjectTabSignals?.checklist?.() || [] : []),
      isFullAuto: (sessionId) => win.rendererPrimaryChatStore?.peekDefaultPrimaryChatStore?.()?.fullAutoFor?.(sessionId) === 'armed',
      // Row 204: the hub's Project button and its links into Settings (absent: the control is disabled with a reason).
      getProjectSwitcher: typeof o.getProjectSwitcher === 'function' ? () => o.getProjectSwitcher() : null,
      openSettings: typeof o.openSettingsSection === 'function' ? (...args) => o.openSettingsSection(...args) : null,
      showToast: typeof o.showToast === 'function' ? (...args) => o.showToast(...args) : null,
      // Row 206 C25, the Context table: the bridge Settings saves a model's auto-compact point through, the chat's model
      // (as the composer ring names it), and the titles of the always-on memories in the preview (only those ids).
      getModelTuning: () => win.jennyShell?.modelTuning || null,
      getActiveModel: (sessionId) => {
        const session = (Array.isArray(o.state?.sessions) ? o.state.sessions : []).find((entry) => String(entry?.id || '') === String(sessionId || ''));
        return String(session?.preferred_model || session?.last_model_used || o.state?.status?.model || '').trim();
      },
      readMemoryTitles: (ids) => Promise.resolve().then(() => win.jennyShell?.memory?.listApproved?.()).then((listed) => {
        const wanted = new Set(ids);
        const titles = {};
        for (const row of Array.isArray(listed?.memories) ? listed.memories : []) {
          const id = String(row?.id ?? '');
          if (wanted.has(id) && typeof row.title === 'string') titles[id] = row.title;
        }
        return titles;
      }),
    });

    // Two panes: the Session view names the focused pane's chat ("From <title>") through the side panel's one builder
    // (renderer-shell-side-panel.js); it writes only when the chat or its title changes.
    function syncSessionOwner() {
      const host = controller?.isMounted() ? controller.hostFor('session') : null;
      if (host) o.getArtifactBridge()?.sidePanel?.syncOwnerLine?.(host, 'session', { sessionId: currentSession() });
    }

    // Row 195: the Project tab stopped showing, so a task Delete held for its Undo line is carried out.
    let projectShown = false;
    function settleProject() {
      const shown = controller?.isViewVisible?.('project') === true;
      if (projectShown && !shown) win.rendererProjectTabSignals?.settle?.();
      projectShown = shown;
    }
    // A count or a dot moved (a run started or ended, a note changed): the strip repaints on the next frame.
    // controller.render() ends in onRendered, which brings the Session rail up to date too.
    function onSignals() { if (controller?.isMounted()) controller.render(); }
    win.addEventListener?.('jenny:side-signals-changed', onSignals);

    // The focused pane or its chat changed: its rail moves into Session, the owner line follows, and the icons'
    // badges are read again for that chat (a closed drawer has nothing else to repaint them).
    // Another chat: a maximized detail pane goes back to its column first (row 206: Maximize ends on a chat switch).
    let focusedSession = currentSession();
    const follow = createArtifactsFollow({
      count: (id) => o.getArtifactBridge()?.countSessionArtifacts?.(id) ?? null,
      isShown: () => controller?.isViewVisible?.('artifacts') === true,
      isDetailOpen: () => controller?.getDrawerState?.()?.open === true,
      isSplit: () => doc.querySelectorAll('#chatView > .chat-pane').length > 1,
      close: () => controller.collapseDrawer(),
      open: () => controller.openView('artifacts', { overlay: false }),
    });
    const onArtifactsCounted = (event) => { if (controller?.isMounted()) follow.counted(String(event?.detail?.sessionId || '')); };
    win.addEventListener?.('jenny:artifacts-counted', onArtifactsCounted);
    const onFocusedChat = () => {
      if (!controller?.isMounted()) return;
      if (focusedSession !== currentSession()) {
        const from = focusedSession;
        focusedSession = currentSession();
        controller.restoreDetail?.();
        follow.chatChanged(from, focusedSession);
      }
      win.rendererSessionRail?.syncHosts?.();
      syncSessionOwner();
      onSignals();
    };
    win.addEventListener?.('jenny:focused-chat-changed', onFocusedChat);

    // Wave 3: one header row per pane (renderer-chat-pane-rows.js); renderer-workspace-session-utils.js reads it.
    const rows = win.rendererChatPaneRows?.createChatPaneRows?.({ doc, win, state: o.state, getKit: () => win.rendererWorkspaceChromeKit, jt, log }) || null;

    function mount() {
      if (!controller) controller = build();
      if (!controller) return false;
      if (controller.isMounted()) return true;
      if (!controller.mount()) { log('WARN', 'chat_workbench.mount_skipped', {}); return false; }
      win.rendererChatWorkbenchController = controller;
      o.getArtifactBridge()?.syncArtifactReviewLayout?.();
      win.rendererSessionRail?.syncHosts?.();
      syncSessionOwner();
      o.applyViewChrome?.();
      if (rows) { rows.attach(); win.rendererChatPaneRowsLive = rows; }
      win.rendererWorkspaceChromeKit?.renderChrome?.();
      return true;
    }

    // Row 197: a Runs row opens Live's mode (its scripts load on that first render).
    const liveView = { open: () => o.getArtifactBridge()?.openRailMode?.('live') === true };
    win.rendererLiveRunView = liveView;

    mount();
    o.registerCleanup?.(() => {
      if (win.rendererLiveRunView === liveView) delete win.rendererLiveRunView;
      win.removeEventListener?.('jenny:focused-chat-changed', onFocusedChat);
      win.removeEventListener?.('jenny:side-signals-changed', onSignals);
      win.removeEventListener?.('jenny:artifacts-arrived', onArtifactsArrived);
      win.removeEventListener?.('jenny:artifacts-counted', onArtifactsCounted);
      win.removeEventListener?.('focus', onWindowFocus);
      stopChangesWatch?.();
      try { stopPendingEvents?.(); } catch (_error) { /* best-effort */ }
      rows?.dispose?.();
      if (win.rendererChatPaneRowsLive === rows) delete win.rendererChatPaneRowsLive;
      controller?.dispose?.();
      if (win.rendererChatWorkbenchController === controller) win.rendererChatWorkbenchController = null;
      win.rendererSessionRail?.configure?.({ getHost: null });
      win.rendererChatRightStack?.setPanelAccess?.({ rail: () => null, openMode: () => false });
    });
    return { mount, getController: () => controller };
  }

  return { composeChatWorkbench, createArtifactsFollow };
});
