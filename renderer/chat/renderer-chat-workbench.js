/* renderer/chat/renderer-chat-workbench.js - the Chat room's binding to the workbench (UMD).
 *
 * Row 190 put the Chat room on the workbench (renderer-ide-workbench.js); row 204 (decision B1 of
 * the chat right rail session hub plan) moved its right side out of the layout tree.
 * #chatWorkbench is a flex row of:
 *   - the workbench's split host (the engine's root): Chats | the chat panes. The centre is a wrapper that adopts
 *     the open-chat tab row (#workspaceRailShell) and #chatView itself; the Chats panel's content
 *     (#sidebarHistorySection) moves into the `chats` host, with New chat as its header action and strip button;
 *   - the Session column, then the detail pane with its sash (renderer-chat-right-drawer.js; row 206): Session and
 *     one detail view at a time, each 0px when closed;
 *   - the 38px rail (renderer-chat-right-rail.js), always there.
 * renderer-chat-right-stack.js keeps the one live side panel in step with the detail pane, through the bench below.
 *
 * Every element is moved, never copied, and unmount() puts each back where it was (renderer teardown).
 * The centre's floor is 360px per visible pane; two panes that cannot have it beside the rail and a folded Chats
 * strip fold the second (`data-split-folded` on #chatView). The room hides with #chatView through
 * html[data-active-view]. Its layout record is renderer-chat-layout-store.js's. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-chat-right-drawer'), require('./renderer-chat-right-rail'),
      require('../features/renderer-ide-workbench-sash'), require('../inventory/action-button'), require('../inventory/context-menu'));
    return;
  }
  root.rendererChatWorkbench = factory(root.rendererChatRightDrawer, root.rendererChatRightRail, root.rendererIdeWorkbenchSash,
    root.inventoryActionButton, root.inventoryContextMenu);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (drawerMod, railMod, sashMod, actionButtonMod, contextMenuMod) {
  'use strict';

  const PANE_MIN = 360;
  const CONTEXTUAL = Object.freeze(['preview', 'browser', 'activity']);
  const { ICONS, viewLabels } = railMod; // the rail module keeps the room's icons and view names

  /* deps = { doc, win, workbenchUtils, layoutModel, layoutOps, store, rightStackUtils, jt,
   *   newChat(), focusComposer() -> bool, getFontScale?() -> number,
   *   openMode(mode) -> bool, resumeMode?(mode) -> bool, rail() -> { visible, mode, collapse() } | null,
   *   badges?: { [viewId]: () => ({ count?, dot?: { tone, pulse? }, label? }) | null }, modeFor?(viewId, modes) -> mode,
   *   isViewAvailable?(viewId) -> bool (Terminal), isActivityAvailable?() -> bool, isLiveViewAvailable?() -> bool,
   *   closeActivity?(), onSessionShown?(), isWaiting?() -> bool (Jenny waits for an answer in the shown chat),
 *   onUnmount?(), onRendered?(), log?(level, event, payload),
   *   drawerViews? (the drawer's view table, for a test), drawerUtils?, railUtils?, sashLib?, actionButton?, contextMenu? } */
  function createChatWorkbench(deps) {
    const d = deps || {};
    const doc = d.doc;
    const win = d.win || (doc && doc.defaultView);
    const jt = typeof d.jt === 'function' ? d.jt : (k, def) => def;
    const model = d.layoutModel;
    const ops = d.layoutOps;
    const log = typeof d.log === 'function' ? d.log : () => {};
    const g = typeof globalThis !== 'undefined' ? globalThis : {};
    const drawerLib = d.drawerUtils || drawerMod || g.rendererChatRightDrawer;
    const railLib = d.railUtils || railMod || g.rendererChatRightRail;
    const labels = viewLabels(jt);
    const labelOf = (id) => (labels[id] ? labels[id]() : String(id));

    let state = null; // the layout record (renderer-chat-layout-store.js)
    let layout = null; // the workbench's tree: Chats | centre
    let workbench = null;
    let rightStack = null;
    let drawer = null;
    let railUi = null;
    let rootEl = null;
    let splitEl = null;
    let centreEl = null;
    let moved = [];
    let observers = [];
    let frame = 0;
    let mounted = false;
    let splitFolded = false;
    let shownView = null; // the detail view on screen, for onViewShown
    let sessionShown = false;
    let hiddenRight = null; // { session, detail }: what Ctrl+Alt+B hid, for the next press
    let back = null; // { view, open } before a contextual view opened
    const contextual = new Set(); // contextual views on the rail now
    const quiet = new Set(); // views a panel asked to show without the user: a dot until shown
    const openers = {}; // contextual view -> the element that opened it
    // A saved panel view reopens its panel once the room is on screen: reopening it while another room shows
    // would pull the user into Chat (or open the panel in that room) at boot.
    let pendingReopen = false;
    const chatShown = () => { const view = doc.documentElement.dataset.activeView; return !view || view === 'chat'; };
    const views = () => (drawerLib && (d.drawerViews || drawerLib.VIEWS)) || {};
    const isContextual = (id) => CONTEXTUAL.indexOf(id) >= 0;

    const byId = (id) => doc.getElementById(id);
    const chatView = () => byId('chatView');

    function available(id) {
      if (!views()[id]) return false;
      if (id === 'activity') return typeof d.isActivityAvailable !== 'function' || d.isActivityAvailable() === true;
      if (id === 'live-view' && typeof d.isLiveViewAvailable === 'function' && d.isLiveViewAvailable() !== true) return false; // row 197
      return typeof d.isViewAvailable !== 'function' || d.isViewAvailable(id) !== false;
    }

    function reopenSaved() {
      if (!pendingReopen || !mounted || !chatShown()) return;
      pendingReopen = false;
      const shown = drawer.isShowing() ? drawer.activeView() : null;
      if (shown) rightStack.onViewShown(shown);
    }

    function paneCount() {
      const view = chatView();
      return view && view.dataset && view.dataset.paneCount === '2' ? 2 : 1;
    }

    function fontScale() {
      if (typeof d.getFontScale === 'function') return d.getFontScale();
      const raw = win && win.getComputedStyle ? Number.parseFloat(win.getComputedStyle(doc.documentElement).getPropertyValue('--font-scale')) : NaN;
      return Number.isFinite(raw) && raw > 0 ? raw : 1;
    }

    const roomWidth = () => (rootEl ? rootEl.getBoundingClientRect().width : 0);

    /* Two panes keep 360px each, or the second folds: decided before the solve, from the room's width less the rail
       and the strip Chats folds to, so the fold happens only after Chats and the drawer have both folded. */
    function decideSplit() {
      const view = chatView();
      if (!view || !rootEl) return;
      const width = roomWidth();
      const want = paneCount() === 2 && width > 0 && width - drawerLib.RAIL_WIDTH - model.STRIP_SIZE < 2 * PANE_MIN * fontScale();
      if (want === splitFolded && (view.dataset.splitFolded === 'true') === want) return;
      splitFolded = want;
      if (want) view.dataset.splitFolded = 'true';
      else delete view.dataset.splitFolded;
    }

    const centreMin = () => (paneCount() === 2 && !splitFolded ? 2 * PANE_MIN : PANE_MIN);

    // The record keeps Session and the detail pane apart; the drawer module holds both in one state.
    function keepRight({ sessionOpen, ...detail }) {
      state.session = { open: sessionOpen === true };
      state.rightDrawer = detail;
    }
    function save() {
      if (!state) return;
      if (drawer) keepRight(drawer.getState());
      d.store.saveState(state);
    }

    // The workbench's commit: only the Chats stack's width and fold are kept; a drop elsewhere snaps back.
    function commit(next) {
      if (!mounted || !next) return;
      state.chats = d.store.chatsFromLayout(next, state.chats);
      layout = d.store.layoutFromChats(state.chats);
      save();
      render(); // the drawer too: Session gives way to a wider Chats, and a maximized pane starts where the chat does
    }

    function render() {
      if (!mounted) return;
      decideSplit();
      drawer.layout(); // first: the split's width is what the drawer leaves
      workbench.render();
    }

    function scheduleRender() {
      if (!mounted || frame) return;
      const raf = win && typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : (fn) => setTimeout(fn, 16);
      frame = raf(() => { frame = 0; render(); });
    }

    // After every render (the workbench's, which every drawer change ends in): the rail, the shown view's panel, and
    // a panel whose view stopped showing (Only while Chat is on screen: another room may be showing the panel.)
    function afterRender() {
      if (!mounted || !drawer) return;
      const now = drawer.isShowing() ? drawer.activeView() : null;
      if (now) quiet.delete(now);
      railUi.render();
      const previous = shownView;
      shownView = now;
      if (now && now !== previous && rightStack && chatShown()) rightStack.onViewShown(now);
      if (rightStack && chatShown()) rightStack.afterRender();
      const sessionNow = drawer.isViewVisible('session');
      if (sessionNow && !sessionShown && chatShown() && typeof d.onSessionShown === 'function') d.onSessionShown();
      sessionShown = sessionNow;
      reopenSaved();
      drawer.syncHeader(); // the shown view's panel may have just come into its host
      if (typeof d.onRendered === 'function') d.onRendered();
    }

    function badgeOf(id) {
      let badge;
      try { badge = typeof d.badges?.[id] === 'function' ? d.badges[id]() : null; } catch (_error) { badge = null; }
      if (!railLib.normalizeBadge(badge) && quiet.has(id)) badge = { dot: { tone: 'accent' } };
      return badge;
    }

    // The rail's icons: chat views, tools (a hidden one only while it has a badge or shows), contextual views on demand.
    function railItems() {
      const hidden = drawer.getState().hiddenTools;
      return drawerLib.ORDER.filter((id) => {
        if (!available(id)) return false;
        if (isContextual(id)) return contextual.has(id);
        if (hidden.indexOf(id) < 0) return true;
        return Boolean(railLib.normalizeBadge(badgeOf(id))) || drawer.isViewVisible(id);
      }).map((id) => ({ id, label: labelOf(id), group: views()[id].group, pressed: drawer.isViewVisible(id), badge: badgeOf(id) }));
    }

    function focusIn(el) { if (el && el.isConnected && typeof el.focus === 'function') { el.focus({ preventScroll: true }); return true; } return false; }

    // Opens Session or the detail pane on a view (a rail click, a shortcut, a panel the person asked for).
    // opts.overlay: over the chat while it would be folded; opts.focus: into the view's host.
    function openView(id, opts) {
      const o = opts || {};
      if (!mounted || !available(id) || (isContextual(id) && !contextual.has(id))) return false;
      const at = doc.activeElement;
      const how = { overlay: o.overlay !== false, opener: o.opener || (at && at !== doc.body ? at : null) };
      if (id === 'session') {
        drawer.openSession(how);
      } else {
        const active = drawer.activeView();
        if (!isContextual(id)) back = null;
        else if (!isContextual(active) || !drawer.isShowing()) back = { view: isContextual(active) ? 'session' : active, open: drawer.isShowing() };
        quiet.delete(id);
        drawer.open(id, how);
      }
      if (o.focus) focusIn(drawer.hostFor(id));
      return true;
    }

    const collapseDrawer = () => { if (mounted) drawer.collapse(); };

    function addContextual(id) {
      if (!isContextual(id) || contextual.has(id) || !available(id)) return;
      contextual.add(id);
      const at = doc.activeElement;
      openers[id] = at && at !== doc.body && !drawer.drawer.contains(at) ? at : null;
      if (mounted) railUi.render();
    }

    const parkSidePanel = (panel) => { if (panel) d.rightStackUtils.parkSidePanel(panel); }; // its home in #chatView

    // The view's panel is on screen in its host, so its header is the drawer's one row (spec section 5).
    function panelOnScreen(id) {
      const panel = byId(id === 'activity' ? 'chatContextPanel' : 'artifactReviewPanel');
      return Boolean(panel && panel.parentNode === drawer.hostFor(id) && !panel.classList.contains('hidden'));
    }

    // Activity (#chatContextPanel, flag activity_monitor) is a contextual view: open, its panel moves into the drawer;
    // closed, it goes home and its icon leaves. Its column in #chatView is gone.
    function parkActivity() {
      const panel = byId('chatContextPanel');
      const view = chatView();
      if (panel && view && panel.parentNode !== view) view.appendChild(panel);
    }

    // A contextual view leaves: its icon goes, the live panel goes home (hidden) when it showed there, and the drawer
    // goes back to the view open before it, or closes if it was closed then. opts.fromPanel: Activity closed itself.
    function removeContextual(id, opts) {
      if (!contextual.has(id)) return;
      const panel = byId('artifactReviewPanel');
      const wasActive = drawer.activeView() === id;
      if (id !== 'activity' && wasActive && panel && drawer.hosts.panel.contains(panel)) {
        panel.classList.add('hidden');
        parkSidePanel(panel);
      }
      contextual.delete(id);
      quiet.delete(id);
      delete openers[id];
      if (id === 'activity') parkActivity();
      if (wasActive) {
        const to = back && available(back.view) ? back : { view: 'session', open: false };
        const showing = drawer.isShowing();
        back = null;
        if (showing && to.open) drawer.open(to.view);
        else { drawer.setActiveView(to.view); if (showing) drawer.collapse(); }
      } else {
        railUi.render();
      }
      if (id === 'activity' && !(opts && opts.fromPanel) && typeof d.closeActivity === 'function') d.closeActivity();
    }

    function syncActivity() {
      const panel = byId('chatContextPanel');
      if (!mounted || !panel) return;
      if (panel.classList.contains('activity-mode') && available('activity')) {
        addContextual('activity');
        const host = drawer.hostFor('activity');
        if (panel.parentNode !== host) host.appendChild(panel);
        if (!drawer.isViewVisible('activity')) openView('activity', { overlay: true });
      } else if (contextual.has('activity')) {
        removeContextual('activity', { fromPanel: true });
      }
    }

    // The header's Close on a contextual view: its panel closes, its icon leaves, focus goes back to what opened it.
    function closeContextual(id) {
      const opener = openers[id];
      // The panel hears its view's Close first (Browser stays closed for this chat until its chip is used).
      const panel = byId('artifactReviewPanel');
      if (panel && win && typeof win.CustomEvent === 'function') panel.dispatchEvent(new win.CustomEvent('jenny:drawer-view-closed', { detail: { view: id } }));
      rightStack.closeView(id);
      // The closed view's icon is gone: the view the pane went back to, else the rail's first icon.
      if (!focusIn(opener)) railUi.focusView(drawer.isShowing() ? drawer.activeView() : 'session');
    }

    // The detail pane's header. Close hides the pane; only Browser, File and Activity lose their icon with it.
    function onDrawerAction(name) {
      const id = drawer.activeView();
      if (name === 'wide') drawer.toggleWide();
      else if (name === 'maximize') drawer.toggleMaximize();
      else if (name === 'back-to-chat') { drawer.restore(); focusComposer(); }
      else if (name === 'back') { collapseDrawer(); if (!focusIn(drawer.hostFor('session'))) railUi.focusView('session'); }
      else if (name === 'close' && isContextual(id)) closeContextual(id);
      else if (name === 'close') { collapseDrawer(); railUi.focusView(id); }
    }

    // A tool hidden while its view shows: the detail pane closes with it.
    function setToolHidden(id, hide) {
      const list = drawer.getState().hiddenTools.filter((x) => x !== id);
      if (hide) list.push(id);
      drawer.setHiddenTools(list);
      if (!hide || drawer.activeView() !== id) return;
      const showing = drawer.isShowing();
      drawer.setActiveView('session'); // no view of its own: the pane's fallback
      if (showing) drawer.collapse();
    }

    function customizeItems() {
      const hidden = drawer.getState().hiddenTools;
      const items = drawerLib.ORDER.filter((id) => views()[id]?.hideable === true && available(id)).map((id) => {
        const shown = hidden.indexOf(id) < 0;
        return { label: labelOf(id), toggle: true, checked: shown, action: () => setToolHidden(id, shown) };
      });
      if (items.length) items.push({ separator: true });
      items.push({ label: jt('chat.rightRail.resetWidths', 'Reset drawer widths'), action: () => drawer.resetWidths() });
      return items;
    }

    function buildViews() {
      const newChatAction = () => [{ name: 'new-chat', label: jt('chat.workbench.newChat', 'New chat'), icon: ICONS.newChat }];
      return {
        chats: {
          label: labels.chats,
          icon: ICONS.chats,
          actions: newChatAction,
          stripActions: newChatAction,
          onAction: (name) => { if (name === 'new-chat' && typeof d.newChat === 'function') d.newChat(); },
        },
      };
    }

    // The Chats stack's More menu keeps Reset layout only: the Chat room has no docking (D2). The Chats panel's own
    // actions come first, since its header row (and that row's overflow button) is hidden here.
    function chatMenu(base) {
      return {
        show(opts) {
          const reset = jt('ide.workbench.resetLayout', 'Reset layout');
          const kept = ((opts && opts.items) || []).filter((item) => item && !item.separator && item.label === reset);
          const panel = typeof d.panelMenuItems === 'function' ? (d.panelMenuItems() || []) : [];
          const items = panel.length && kept.length ? panel.concat([{ separator: true }], kept) : panel.concat(kept);
          if (items.length && base && typeof base.show === 'function') base.show(Object.assign({}, opts, { items }));
        },
        hide: () => base && base.hide && base.hide(),
      };
    }

    function move(node, parent, before) {
      if (!node || !parent) return;
      moved.push({ node, parent: node.parentNode, next: node.nextSibling });
      parent.insertBefore(node, before || null);
    }

    function focusComposer() {
      // Never take focus from inside the centre: a fold or reopen must not move a caret mid-typing.
      const active = doc.activeElement;
      if (centreEl && active && centreEl.contains(active)) return true;
      return typeof d.focusComposer === 'function' && d.focusComposer() === true;
    }

    function buildRight(sashLib, actionButton, contextMenu) {
      const saved = Object.assign({ sessionOpen: Boolean(state.session && state.session.open === true) }, state.rightDrawer);
      // A saved view that is unavailable now (a flag off) or contextual: Session opens in its place.
      if (!available(saved.activeView) || isContextual(saved.activeView)) {
        saved.sessionOpen = saved.sessionOpen || saved.open === true;
        saved.open = false;
        saved.activeView = 'session'; // the drawer reads it as "no view": its fallback
      }
      drawer = drawerLib.createChatRightDrawer({
        doc, win, jt, actionButton, sashLib, icons: ICONS, views: views(), state: saved, labelOf,
        hasOwnHeader: panelOnScreen,
        getRoomWidth: roomWidth,
        getCentreMin: () => Math.round(centreMin() * fontScale()),
        chatsStrip: model.STRIP_SIZE,
        getChatsWidth: () => (state.chats.collapsed ? model.STRIP_SIZE : state.chats.width),
        getFontScale: fontScale,
        // Maximize lays the pane over the chat from the chat's own start edge; the chat underneath takes no input.
        getCentreInset: () => {
          const [centre, whole] = [centreEl.getBoundingClientRect(), rootEl.getBoundingClientRect()];
          return win.getComputedStyle(rootEl).direction === 'rtl' ? whole.right - centre.right : centre.left - whole.left;
        },
        onMaximized: (on) => { if (centreEl) centreEl.toggleAttribute('inert', on); },
        isWaiting: d.isWaiting,
        // A menu or popover opened from a column mounts outside it: a click in one is not a click away.
        isInside: (node) => Boolean(node && (drawer.drawer.contains(node) || drawer.session.contains(node) || railUi.el.contains(node)
          || node.closest?.('[role="menu"],[role="dialog"],[role="listbox"]'))),
        onPersist: (next) => { keepRight(next); d.store.saveState(state); },
        onChange: () => { if (mounted && workbench) workbench.render(); },
        onAction: onDrawerAction,
        onOverlayDismissed: (opener, viewId) => { if (!focusIn(opener)) railUi.focusView(viewId); }, // Escape: back to the opener
      });
      railUi = railLib.createChatRightRail({
        doc, jt, actionButton, contextMenu, icons: ICONS, getItems: railItems, customizeItems,
        // An icon whose view shows closes it (Session its column, any other the detail pane); else it opens.
        onActivate: (id, el) => {
          if (!drawer.isViewVisible(id)) openView(id, { opener: el, overlay: true });
          else if (id === 'session') drawer.closeSession();
          else collapseDrawer();
        },
      });
      railUi.el.addEventListener('keydown', drawer.onKeyDown);
      rootEl.append(drawer.session, drawer.drawer, railUi.el);
      // The bench the side panel's stack drives: the drawer and the rail, never a layout tree.
      const bench = {
        hostFor: (id) => drawer.hostFor(id),
        isViewVisible: (id) => drawer.isViewVisible(id),
        revealView: (id) => openView(id, { overlay: true }),
        collapseStackOf: collapseDrawer,
        getActiveView: () => drawer.activeView(),
        hasView: (id) => (isContextual(id) ? contextual.has(id) : available(id)),
        addView: addContextual,
        removeView: (id) => removeContextual(id),
        // After a removal made while the stack was presenting: the view the drawer went back to gets its panel.
        afterRemove: () => { if (drawer.isShowing() && chatShown()) rightStack.onViewShown(drawer.activeView()); },
        size: { get: () => drawer.size(), set: (px) => drawer.setWidth(px) }, // Wide (row 197) reads and sets the active class
      };
      rightStack = d.rightStackUtils.createChatRightStack({
        bench,
        optionalViews: CONTEXTUAL.slice(),
        getPanel: () => byId('artifactReviewPanel'),
        rail: d.rail,
        openMode: d.openMode,
        resumeMode: d.resumeMode,
        modeFor: d.modeFor,
        onQuiet: (id) => { if (!drawer.isViewVisible(id)) { quiet.add(id); railUi.render(); } },
      });
    }

    function mount() {
      if (mounted) return true;
      const view = chatView();
      const history = byId('sidebarHistorySection');
      const context = byId('chatContextPanel'); // read now: the centre is out of the document until the first render
      const sidePanel = byId('artifactReviewPanel');
      const sashLib = d.sashLib || sashMod || g.rendererIdeWorkbenchSash;
      const actionButton = d.actionButton || actionButtonMod || g.inventoryActionButton;
      const contextMenu = d.contextMenu || contextMenuMod || g.inventoryContextMenu;
      if (!view || !view.parentNode || !history || !d.workbenchUtils || !model || !ops || !drawerLib || !railLib || !sashLib || typeof actionButton !== 'function') return false;
      state = d.store.loadState();
      layout = d.store.layoutFromChats(state.chats);
      rootEl = doc.createElement('div');
      rootEl.id = 'chatWorkbench';
      rootEl.className = 'chat-workbench';
      splitEl = doc.createElement('div');
      splitEl.className = 'ide-workbench chat-workbench-split';
      rootEl.appendChild(splitEl);
      centreEl = doc.createElement('div');
      centreEl.className = 'chat-workbench-centre';
      view.parentNode.insertBefore(rootEl, view);
      moved = [];
      move(byId('workspaceRailShell'), centreEl);
      move(view, centreEl);
      mounted = true;
      try {
        buildRight(sashLib, actionButton, contextMenu);
        workbench = d.workbenchUtils.createIdeWorkbench({
          getRoot: () => splitEl,
          idPrefix: 'chat-',
          getLayout: () => layout,
          commitLayout: commit,
          views: buildViews(),
          isViewAvailable: (id) => id === 'chats', // the right-hand views live in the drawer, never in the tree
          getEditorElement: () => centreEl,
          getGroupElement: () => null,
          focusEditor: focusComposer,
          resetLayout: () => commit(d.store.layoutFromChats(d.store.freshState().chats)),
          getFontScale: fontScale,
          getCentreMinWidth: centreMin,
          contextMenu: chatMenu(contextMenu),
          onRendered: afterRender,
          jt,
        });
        move(history, workbench.hostFor('chats'));
        // A Chats list covering a narrow room makes way for the chat picked in it, the one already open included.
        workbench.hostFor('chats').addEventListener('click', (event) => {
          if (!event.ctrlKey && !event.metaKey && !event.shiftKey && event.target?.closest?.('.session-row__open')) workbench.showEditor();
        });
        doc.documentElement.dataset.chatWorkbench = 'on';
        if (typeof win.ResizeObserver === 'function') {
          const resize = new win.ResizeObserver(scheduleRender);
          resize.observe(rootEl);
          observers.push(resize);
        }
        if (typeof win.MutationObserver === 'function') {
          const panes = new win.MutationObserver(scheduleRender);
          panes.observe(view, { attributes: true, attributeFilter: ['data-pane-count'] });
          observers.push(panes);
          const activity = new win.MutationObserver(syncActivity);
          if (context) activity.observe(context, { attributes: true, attributeFilter: ['class'] });
          observers.push(activity);
          // The side panel shown or hidden without a render (no chat for now): the drawer's label row follows.
          const header = new win.MutationObserver(() => { if (mounted) drawer.syncHeader(); });
          if (sidePanel) header.observe(sidePanel, { attributes: true, attributeFilter: ['class'] });
          header.observe(drawer.hosts.panel, { childList: true });
          observers.push(header);
        }
        // A panel view saved as the shown one reopens its panel (Session needs nothing): the first render opens it
        // while Chat is on screen (afterRender), else the first render with Chat on screen does (reopenSaved).
        pendingReopen = !chatShown();
        render();
        syncActivity();
        return true;
      } catch (error) {
        log('ERROR', 'chat_workbench.mount_failed', { message: String((error && error.message) || error).slice(0, 200) });
        unmount();
        return false;
      }
    }

    function unmount() {
      if (!rootEl) return;
      mounted = false;
      observers.forEach((o) => o.disconnect());
      observers = [];
      if (frame && win && typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(frame);
      frame = 0;
      // Back where each came from, last moved first; the side panel and Activity go home too.
      const panel = byId('artifactReviewPanel');
      const view = chatView();
      parkActivity();
      if (panel && view && !view.contains(panel)) parkSidePanel(panel);
      for (let i = moved.length - 1; i >= 0; i -= 1) {
        const m = moved[i];
        if (m.parent) m.parent.insertBefore(m.node, m.next && m.next.parentNode === m.parent ? m.next : null);
      }
      moved = [];
      if (view && view.dataset) delete view.dataset.splitFolded;
      splitFolded = false;
      if (workbench) workbench.dispose();
      if (drawer) drawer.dispose();
      if (railUi) railUi.dispose();
      workbench = null;
      drawer = null;
      railUi = null;
      rightStack = null;
      contextual.clear();
      quiet.clear();
      back = null;
      shownView = null;
      sessionShown = false;
      hiddenRight = null;
      rootEl.remove();
      rootEl = null;
      splitEl = null;
      centreEl = null;
      delete doc.documentElement.dataset.chatWorkbench;
      if (typeof d.onUnmount === 'function') d.onUnmount();
    }

    return {
      mount,
      unmount,
      isMounted: () => mounted,
      render: scheduleRender,
      getLayout: () => layout,
      getRightStack: () => (mounted ? rightStack : null),
      getDrawerState: () => (mounted ? Object.assign(drawer.getState(), { mode: drawer.getMode(), sessionMode: drawer.getSessionMode(), maximized: drawer.isMaximized(), contextual: Array.from(contextual) }) : null),
      restoreDetail: () => { // another chat: a maximized detail pane goes back to its column, a covering Chats list to its strip
        if (!mounted) return false;
        workbench.showEditor();
        return Boolean(drawer.restore());
      },
      hostFor: (id) => (mounted ? (id === 'chats' ? workbench.hostFor(id) : drawer.hostFor(id)) : null),
      isViewVisible: (id) => mounted && (id === 'chats' ? workbench.isViewVisible(id) : drawer.isViewVisible(id)),
      revealView: (id, opts) => mounted && (id === 'chats' ? workbench.revealView(id, opts) : openView(id, { overlay: true, focus: opts && opts.focus })),
      openView: (id, opts) => openView(id, Object.assign({ overlay: true }, opts || {})),
      collapseDrawer: () => { if (!mounted) return false; collapseDrawer(); return true; },
      // Ctrl+B ('chats'): fold or reopen Chats. Ctrl+Alt+B or Ctrl+\ ('right'): Session and the detail pane leave
      // together and come back as they were (Session when nothing was); closing from inside moves focus to the
      // composer, opening leaves focus where it was. False while unmounted.
      toggle(which) {
        if (!mounted) return false;
        if (which === 'chats') {
          if (workbench.isViewVisible('chats')) workbench.collapseStackOf('chats');
          else workbench.revealView('chats');
          return true;
        }
        if (drawer.isViewVisible('session') || drawer.isShowing()) {
          const at = doc.activeElement;
          const inside = drawer.drawer.contains(at) || drawer.session.contains(at);
          hiddenRight = { session: drawer.getState().sessionOpen, detail: drawer.isShowing() };
          drawer.closeSession();
          collapseDrawer();
          if (inside) focusComposer();
        } else {
          const was = hiddenRight || { session: true, detail: false };
          hiddenRight = null;
          const last = drawer.activeView();
          const detail = was.detail && available(last) && (!isContextual(last) || contextual.has(last));
          if (was.session || !detail) openView('session', { overlay: true });
          if (detail) openView(last, { overlay: true });
        }
        return true;
      },
      dispose: unmount,
    };
  }

  return { createChatWorkbench, ICONS, PANE_MIN, CONTEXTUAL };
});
