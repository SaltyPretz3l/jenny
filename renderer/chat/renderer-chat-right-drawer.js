/* renderer/chat/renderer-chat-right-drawer.js - the right side of the Chat room: Session and the detail pane (UMD).
 *
 * Row 204 made the drawer; row 206 (the quiet chat room spec, 3.5, C16 and C17) made it two
 * docked columns. Inside #chatWorkbench the order is: the workbench's split (Chats | Chat), the Session column, the
 * detail pane's sash, the detail pane, the 38px rail (renderer-chat-right-rail.js). Neither is in the layout tree.
 *
 *   - Session (#chatSessionColumn): one host, a fixed 280px times the text scale, no header, no sash.
 *   - The detail pane (#chatRightDrawer): one view at a time in two hosts (one shared slot for every side-panel view,
 *     Activity's), a 36px header row (the view's name; Back, Wide, Maximize, Close) and a sash. Two remembered width
 *     classes: compact (Project, Runs, Activity) and wide (the rest). Minimums scale with the text scale.
 *   - solveRoom() is the fit rule. Session is the first to give way: it shows while the rail, Chats as wide as it is,
 *     the detail pane as wide as it wants to be and Session leave the chat its comfortable width (CHAT_COMFORT).
 *     Otherwise it fades out and comes back when there is room again. With a pane open the pane's header then gets
 *     Back (Session stays open underneath: "covered"). When not even the pane fits beside the chat it folds to 0px
 *     (`hidden`, never a strip) and stays open; a user open then shows it as an overlay over the chat, the only width
 *     at which anything covers the chat. Escape or a pointer down outside closes an overlay.
 *   - Maximize (never stored): the pane is laid over the chat and Session, from the chat's start to the rail, until
 *     Restore (the same button), Escape with the focus in the pane, Close, or restore() (a chat switch). A spacer
 *     keeps the pane's place in the row, so nothing underneath is laid out again. While it is maximized and
 *     deps.isWaiting() says Jenny waits for an answer, the header says so with a Back to chat button.
 * No storage of its own: deps.onPersist(state) gets every change worth keeping. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatRightDrawer = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RAIL_WIDTH = 38;
  const SESSION_WIDTH = 280;
  const CHAT_COMFORT = 480; // under it the message box folds its controls (styles/chat-composer-shell-v2.css)
  const WIDE_READING_MAX = 680;
  const CLASS_DEFAULTS = Object.freeze({ compact: 340, wide: 480 });
  const CLASS_MIN = Object.freeze({ compact: 280, wide: 320 });
  const SIZE_MAX = 2400;
  // group: where the rail shows the icon; contextual views show only while their panel is open. column: Session, the
  // one view with a column of its own. ownHeader: the view's panel brings the one 36px header row; the pane's label
  // shows only while that panel is absent.
  const VIEWS = Object.freeze({
    session: Object.freeze({ group: 'chat', column: true }),
    artifacts: Object.freeze({ group: 'chat', widthClass: 'wide', ownHeader: true }),
    changes: Object.freeze({ group: 'chat', widthClass: 'wide', ownHeader: true }),
    project: Object.freeze({ group: 'chat', widthClass: 'compact', ownHeader: true }),
    runs: Object.freeze({ group: 'tools', widthClass: 'compact', hideable: true, ownHeader: true }),
    helpers: Object.freeze({ group: 'tools', widthClass: 'compact', hideable: true, ownHeader: true }),
    terminal: Object.freeze({ group: 'tools', widthClass: 'wide', hideable: true, ownHeader: true }),
    'live-view': Object.freeze({ group: 'tools', widthClass: 'wide', hideable: true, ownHeader: true }),
    browser: Object.freeze({ group: 'contextual', widthClass: 'wide', ownHeader: true }),
    preview: Object.freeze({ group: 'contextual', widthClass: 'wide', ownHeader: true }),
    activity: Object.freeze({ group: 'contextual', widthClass: 'compact', ownHeader: true }),
  });
  const ORDER = Object.freeze(['session', 'artifacts', 'changes', 'project', 'runs', 'helpers', 'terminal', 'live-view', 'browser', 'preview', 'activity']);
  const FALLBACK_VIEW = 'artifacts'; // the detail pane's view when none is remembered

  /* The fit rule for both columns (pure). o = { room, rail, centreMin, comfort (the chat's width Session leaves it),
   * chatsStrip, chatsWidth (Chats now), sessionOpen, sessionWidth, detailOpen, wanted, min }, every width already
   * scaled. The pane is measured against the chat's floor and a folded Chats, Session against the room as it is.
   * Returns { session: 'closed' | 'inline' | 'covered' | 'folded', detail: { mode: 'closed' | 'inline' | 'folded',
   * width, max } }. */
  function solveRoom(o) {
    const avail = Math.floor(o.room - o.rail - o.centreMin - o.chatsStrip);
    // What the detail pane may take before Session has to go.
    const spare = Math.floor(o.room - o.rail - Math.max(o.comfort, o.centreMin) - o.chatsWidth - o.sessionWidth);
    const alone = !o.sessionOpen ? 'closed' : (spare >= 0 ? 'inline' : 'folded');
    if (!o.detailOpen) return { session: alone, detail: { mode: 'closed', width: 0, max: avail } };
    if (avail < o.min) return { session: alone, detail: { mode: 'folded', width: 0, max: avail } };
    const width = Math.max(o.min, Math.min(o.wanted, avail));
    return { session: !o.sessionOpen ? 'closed' : (spare >= width ? 'inline' : 'covered'), detail: { mode: 'inline', width, max: avail } };
  }

  /* deps = { doc, win, jt, actionButton, sashLib, icons, views?, state ({ sessionOpen, open, activeView, compactWidth,
   *   wideWidth, hiddenTools }), labelOf(id), hasOwnHeader?(id) (the view's panel is on screen in its host; absent:
   *   always), getRoomWidth(), getCentreMin() (scaled), chatsStrip, getChatsWidth(), getFontScale(), getCentreInset?() (px from the
   *   room's start to the chat's), isWaiting?() -> bool, isInside(node) (a column or the rail), onPersist(state),
   *   onChange(), onAction(name), onMaximized?(bool), onOverlayDismissed(opener, viewId) } */
  function createChatRightDrawer(deps) {
    const d = deps;
    const doc = d.doc;
    const jt = typeof d.jt === 'function' ? d.jt : (k, def) => def;
    const views = d.views || VIEWS;
    const icons = d.icons || {};
    const specOf = (id) => views[id] || VIEWS[FALLBACK_VIEW];
    const classOf = (id) => (specOf(id).widthClass === 'compact' ? 'compact' : 'wide');
    const state = Object.assign({ sessionOpen: false }, d.state);
    if (!views[state.activeView] || specOf(state.activeView).column === true) state.activeView = FALLBACK_VIEW;
    let overlay = ''; // '' | 'session' | 'detail': the one column shown over the chat
    let overlayOpener = null;
    let wideExpanded = false;
    let maximized = false;
    let coveredTold = false;
    let solved = { session: 'closed', detail: { mode: 'closed', width: 0, max: 0 }, min: 0, cls: 'wide' };
    let mode = 'closed'; // the detail pane: closed | inline | folded | overlay
    let sessionMode = 'closed'; // Session: closed | inline | covered | folded | overlay
    let room = 0;
    let fit = null; // solveRoom's last input, for a drag's preview
    let sessionEnd = RAIL_WIDTH; // Session's distance from the room's end edge while it was last docked
    let last = { cls: '', width: 0, mode: '' };
    let headerKey = '';
    let controlsWidth = 0; // the controls' last measured width; 0: not measured on screen yet

    const el = (tag, cls) => { const node = doc.createElement(tag); if (cls) node.className = cls; return node; };
    const session = el('aside', 'chat-session-column');
    session.id = 'chatSessionColumn';
    session.hidden = true;
    const drawer = el('aside', 'chat-right-drawer');
    drawer.id = 'chatRightDrawer';
    drawer.hidden = true;
    const spacer = el('div', 'chat-right-drawer-spacer'); // the pane's place in the row while it is maximized
    spacer.setAttribute('aria-hidden', 'true');
    const header = el('div', 'chat-right-drawer-header');
    const title = el('span', 'chat-right-drawer-title');
    title.setAttribute('dir', 'auto');
    const controls = el('div', 'chat-right-drawer-controls');
    header.append(title, controls);
    const body = el('div', 'chat-right-drawer-body');
    const host = (key, parent) => {
      const node = el('div');
      node.className = 'wb-view-host chat-drawer-host';
      node.id = 'chatDrawer-' + key;
      node.setAttribute('data-wb-view', key);
      node.setAttribute('tabindex', '-1');
      node.hidden = true;
      parent.appendChild(node);
      return node;
    };
    const hosts = { session: host('session', session), panel: host('panel', body), activity: host('activity', body) };
    hosts.session.hidden = false; // its column is what shows and hides
    drawer.append(header, body);
    const hostFor = (id) => (id === 'session' || id === 'activity' ? hosts[id] : hosts.panel);

    const sash = d.sashLib.buildSash(doc, { splitId: 'chat-drawer', index: 0, dir: 'row' });
    sash.classList.add('chat-right-sash');

    const scale = () => { const s = Number(d.getFontScale()); return Number.isFinite(s) && s > 0 ? s : 1; };
    const minOf = (cls) => Math.round(CLASS_MIN[cls] * scale());
    const sessionWidth = () => Math.round(SESSION_WIDTH * scale());
    const classWidth = (cls) => (cls === 'wide' ? state.wideWidth : state.compactWidth);
    function wantedWidth(cls) {
      if (cls === 'wide' && wideExpanded) {
        const max = room > 0 ? Math.floor(0.55 * (room - RAIL_WIDTH)) : WIDE_READING_MAX;
        return Math.max(classWidth(cls), Math.min(WIDE_READING_MAX, max));
      }
      return classWidth(cls);
    }

    function solve() {
      const cls = classOf(state.activeView);
      const min = minOf(cls);
      room = Math.round(Number(d.getRoomWidth()) || 0); // first: the Wide width below reads it
      const wanted = wantedWidth(cls);
      // A room not on screen yet (no size) keeps what is open at its wanted width; the next render measures it.
      if (room <= 0) {
        const width = Math.max(min, wanted);
        return { session: state.sessionOpen ? 'inline' : 'closed', detail: state.open ? { mode: 'inline', width, max: width } : { mode: 'closed', width: 0, max: width }, min, cls };
      }
      fit = {
        room, rail: RAIL_WIDTH, centreMin: d.getCentreMin(), comfort: Math.round(CHAT_COMFORT * scale()),
        chatsStrip: d.chatsStrip, chatsWidth: d.getChatsWidth(),
        sessionOpen: state.sessionOpen === true, sessionWidth: sessionWidth(), detailOpen: state.open === true, wanted, min,
      };
      return Object.assign(solveRoom(fit), { min, cls });
    }

    function button(name, label, title_, icon, extra) {
      return d.actionButton(Object.assign({
        id: 'drawer-' + name, plain: true, className: 'chat-right-drawer-action', ariaLabel: label, title: title_ || label,
        dataset: { 'drawer-action': name }, trustedHtml: icon || '',
      }, extra || {}));
    }

    // Start to end: Back (while the pane has Session's place), the waiting notice, Wide, Maximize or Restore, Close.
    function renderHeader(cls) {
      const id = state.activeView;
      const name = d.labelOf(id);
      const waiting = maximized && typeof d.isWaiting === 'function' && d.isWaiting() === true
        ? jt('chat.rightDrawer.waiting', 'Jenny is waiting for you') : '';
      const parts = [];
      if (sessionMode === 'covered' && !maximized) parts.push(button('back', jt('chat.rightDrawer.backToSession', 'Back to Session'), '', icons.back));
      if (waiting) {
        parts.push('<span class="chat-right-drawer-waiting" role="status"></span>' + d.actionButton({
          id: 'drawer-back-to-chat', size: 'sm', className: 'chat-right-drawer-back-to-chat',
          label: jt('chat.rightDrawer.backToChat', 'Back to chat'), dataset: { 'drawer-action': 'back-to-chat' },
        }));
      }
      if (cls === 'wide' && !maximized) parts.push(button('wide', jt('chat.rightDrawer.wide', 'Wide'), '', icons.wide, { ariaPressed: wideExpanded }));
      if (mode === 'inline') {
        const label = maximized ? jt('chat.rightDrawer.restore', 'Restore') : jt('chat.rightDrawer.maximize', 'Maximize');
        parts.push(button('maximize', label, '', maximized ? icons.restore : icons.maximize, { ariaPressed: maximized }));
      }
      parts.push(button('close', jt('chat.workbench.closeView', 'Close {name}', { name }), '', icons.close));
      const key = name + '\n' + waiting + '\n' + parts.join('');
      const repaint = key !== headerKey;
      if (repaint) {
        // A control that held focus keeps it across the repaint (Wide and Maximize flip their pressed state through here).
        const held = controls.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-drawer-action') : '';
        headerKey = key;
        title.textContent = name;
        controls.innerHTML = parts.join(''); // inventory buttons with trusted static icons
        if (waiting) controls.querySelector('.chat-right-drawer-waiting').textContent = waiting;
        if (held) controls.querySelector('[data-drawer-action="' + held + '"]')?.focus({ preventScroll: true });
      }
      syncOwnHeader(id, repaint); // the controls' width is read only when they changed
    }

    /* A view with its own header and its panel on screen: the label leaves (and the accessibility tree), the end
       controls sit over the panel's row, and the header follows the body in the DOM so focus reaches the panel's row
       first, then the pane's controls (reading order, start to end). Otherwise the label row shows. */
    function syncOwnHeader(id, measure) {
      const own = specOf(id).ownHeader === true && (typeof d.hasOwnHeader !== 'function' || d.hasOwnHeader(id) === true);
      title.hidden = own;
      if (own) title.setAttribute('aria-hidden', 'true'); else title.removeAttribute('aria-hidden');
      if (own) {
        const was = drawer.dataset.ownHeader === 'true';
        drawer.dataset.ownHeader = 'true';
        if (drawer.lastChild !== header) drawer.appendChild(header);
        if (!measure && was && controlsWidth > 0) return; // the controls did not change: no layout read
        // Measured while the room is hidden (another room on screen) the width reads 0: the last width stays and
        // the next layout measures again, or the panel's own buttons would sit under the pane's.
        controlsWidth = Math.round(controls.getBoundingClientRect().width || 0);
        if (controlsWidth > 0 || !was) drawer.style.setProperty('--chat-drawer-controls-inline-size', controlsWidth + 'px');
      } else {
        if (drawer.firstChild !== header) drawer.insertBefore(header, drawer.firstChild);
        if (drawer.dataset.ownHeader) {
          delete drawer.dataset.ownHeader;
          drawer.style.removeProperty('--chat-drawer-controls-inline-size');
        }
      }
    }

    function applySash() {
      if (mode !== 'inline' || maximized) { sash.remove(); return; }
      if (drawer.parentNode && sash.nextSibling !== drawer) drawer.parentNode.insertBefore(sash, drawer);
      sash.setAttribute('aria-label', jt('chat.rightDrawer.resize', 'Resize {name}', { name: d.labelOf(state.activeView) }));
      sash.setAttribute('aria-valuenow', String(solved.detail.width));
      sash.setAttribute('aria-valuemin', String(solved.min));
      sash.setAttribute('aria-valuemax', String(Math.max(solved.min, Math.min(SIZE_MAX, solved.detail.max))));
    }

    // A column as the row's cell (inline), over the chat (overlay), or out of the way.
    function place(node, how, width) {
      node.hidden = how !== 'inline' && how !== 'overlay';
      if (how === 'overlay') node.dataset.overlay = 'true'; else delete node.dataset.overlay;
      if (how === 'inline') { node.style.flex = '0 0 ' + width + 'px'; node.style.removeProperty('inline-size'); }
      else if (how === 'overlay') { node.style.removeProperty('flex'); node.style.inlineSize = width + 'px'; }
      else { node.style.removeProperty('flex'); node.style.removeProperty('inline-size'); }
    }

    /* Session in or out of the row. It fades (CSS, data-fade) when the room changed around it: the row takes its new
       shape at once, so the chat is laid out once, and a leaving Session fades where it stood. */
    function placeSession(detailWidth) {
      const was = !session.hidden;
      place(session, sessionMode, sessionWidth());
      if (was === session.hidden) {
        if (room > 0 && last.mode) session.dataset.fade = 'true'; else delete session.dataset.fade;
        session.style.setProperty('--chat-session-fade-end', sessionEnd + 'px');
        session.style.setProperty('--chat-session-fade-size', sessionWidth() + 'px');
      }
      if (!session.hidden) sessionEnd = RAIL_WIDTH + (sessionMode === 'inline' && mode === 'inline' ? detailWidth + 1 : 0); // 1: the sash
    }

    // While the pane's sash drags, Session leaves and comes back with the pointer; the commit lays the rest out.
    function previewWidth(px) {
      const next = fit ? solveRoom(Object.assign({}, fit, { wanted: px })).session : sessionMode;
      if (next !== sessionMode || next === 'inline') { sessionMode = next; placeSession(px); }
    }

    // The pane over the chat and Session: absolute from the chat's start to the rail (CSS), its place kept by a spacer.
    function applyMaximized(width) {
      if (maximized) {
        drawer.dataset.maximized = 'true';
        const inset = typeof d.getCentreInset === 'function' ? Math.round(Number(d.getCentreInset()) || 0) : 0;
        drawer.style.setProperty('--chat-detail-start', Math.max(0, inset) + 'px');
        spacer.style.flex = '0 0 ' + width + 'px';
        if (drawer.parentNode && spacer.nextSibling !== drawer) drawer.parentNode.insertBefore(spacer, drawer);
      } else if (drawer.dataset.maximized) {
        delete drawer.dataset.maximized;
        drawer.style.removeProperty('--chat-detail-start');
        spacer.remove();
      }
      session.toggleAttribute('inert', maximized);
      if (maximized !== coveredTold) {
        coveredTold = maximized;
        if (typeof d.onMaximized === 'function') d.onMaximized(maximized);
      }
    }

    // The DOM for the current state and room. Called on every change and every room render.
    function layout() {
      solved = solve();
      if (overlay === 'detail' && (solved.detail.mode !== 'folded' || !state.open)) overlay = '';
      if (overlay === 'session' && (solved.session !== 'folded' || !state.sessionOpen)) overlay = '';
      mode = !state.open ? 'closed' : (overlay === 'detail' ? 'overlay' : solved.detail.mode);
      sessionMode = !state.sessionOpen ? 'closed' : (overlay === 'session' ? 'overlay' : solved.session);
      if (mode !== 'inline') maximized = false;
      const showing = mode === 'inline' || mode === 'overlay';
      const width = mode === 'overlay' ? Math.max(solved.min, wantedWidth(solved.cls)) : solved.detail.width;
      placeSession(width);
      session.setAttribute('aria-label', d.labelOf('session'));
      drawer.dataset.widthClass = solved.cls;
      // A class switch animates (CSS: never while dragging, never under reduced motion); a resize does not.
      if (showing && last.mode === mode && last.cls && last.cls !== solved.cls && last.width && last.width !== width) drawer.dataset.animate = 'true';
      else if (last.width !== width) delete drawer.dataset.animate;
      place(drawer, mode, width);
      applyMaximized(width);
      last = { cls: solved.cls, width: showing ? width : 0, mode };
      const active = state.activeView;
      hosts.activity.hidden = active !== 'activity';
      hosts.panel.hidden = active === 'activity';
      drawer.setAttribute('aria-label', d.labelOf(active));
      renderHeader(solved.cls);
      applySash();
      syncOutside();
      return mode;
    }

    const persist = () => { if (typeof d.onPersist === 'function') d.onPersist(getState()); };
    const changed = () => { layout(); if (typeof d.onChange === 'function') d.onChange(); };
    const overOpts = (o, folded) => { if (o && o.overlay === true && folded) { overlay = folded; overlayOpener = o.opener || null; } };

    // Opens the detail pane on a view. opts.overlay: a user open shows over the chat while the pane would be folded.
    function open(id, opts) {
      if (specOf(id).column === true) { openSession(opts); return; }
      if (classOf(id) !== classOf(state.activeView)) wideExpanded = false;
      state.activeView = id;
      state.open = true;
      solved = solve();
      overOpts(opts, solved.detail.mode === 'folded' ? 'detail' : '');
      persist();
      changed();
    }

    // Shows Session. Where the detail pane has its place (they do not both fit) the pane closes: this is Back.
    function openSession(opts) {
      state.sessionOpen = true;
      maximized = false;
      solved = solve();
      if (solved.session === 'covered') { state.open = false; solved = solve(); }
      overOpts(opts, solved.session === 'folded' ? 'session' : '');
      persist();
      changed();
    }

    function closeSession() {
      const was = state.sessionOpen;
      state.sessionOpen = false;
      if (overlay === 'session') { overlay = ''; overlayOpener = null; }
      if (was) persist();
      changed();
    }

    // Closes the detail pane (Session is its own column and stays as it is).
    function collapse() {
      const was = state.open;
      state.open = false;
      maximized = false;
      if (overlay === 'detail') { overlay = ''; overlayOpener = null; }
      if (was) persist();
      changed();
    }

    // Switches the pane's view without opening it (a tool hidden while it was the active one).
    function setActiveView(id) {
      const next = specOf(id).column === true ? FALLBACK_VIEW : id;
      if (classOf(next) !== classOf(state.activeView)) wideExpanded = false;
      state.activeView = next;
      persist();
      changed();
    }

    function setWidth(px) {
      const cls = classOf(state.activeView);
      const value = Math.min(SIZE_MAX, Math.max(CLASS_MIN[cls], Math.round(Number(px) || 0)));
      wideExpanded = false;
      state[cls === 'wide' ? 'wideWidth' : 'compactWidth'] = value;
      persist();
      changed();
      return true;
    }

    function resetWidths() {
      state.compactWidth = CLASS_DEFAULTS.compact;
      state.wideWidth = CLASS_DEFAULTS.wide;
      wideExpanded = false;
      persist();
      changed();
    }

    function toggleWide() {
      if (classOf(state.activeView) !== 'wide') return;
      wideExpanded = !wideExpanded;
      changed();
    }

    // Maximize and Restore. Only a docked pane maximizes; nothing is stored.
    function setMaximized(on) {
      const next = on === true && mode === 'inline';
      if (next === maximized) return false;
      maximized = next;
      changed();
      return true;
    }

    function setHiddenTools(list) {
      state.hiddenTools = list.slice();
      persist();
      changed();
    }

    // ── the sash: the workbench's own drag and keyboard, aimed at the detail pane ──
    const sashCtl = d.sashLib.createSash({
      resolve: () => (mode === 'inline' && !maximized ? {
        splitId: 'chat-drawer', childId: 'drawer', dir: 'row', before: false, cell: drawer, node: null,
        storedPx: solved.detail.width, minPx: solved.min, maxPx: Math.max(solved.min, Math.min(SIZE_MAX, solved.detail.max)),
      } : null),
      clamp: (_node, _dir, px, target) => {
        const next = Math.min(target.maxPx, Math.max(target.minPx, Math.round(px)));
        if (sash.dataset.dragging === 'true') previewWidth(next);
        return next;
      },
      commit: (_split, _child, px) => setWidth(px),
    });
    const onSashDown = (event) => { delete drawer.dataset.animate; sashCtl.onPointerDown(event); };
    sash.addEventListener('pointerdown', onSashDown);
    sash.addEventListener('keydown', sashCtl.onKeyDown);
    sash.addEventListener('pointercancel', () => layout()); // the drag is undone: so is what it did to Session
    header.addEventListener('click', (event) => {
      const hit = event.target && event.target.closest ? event.target.closest('[data-drawer-action]') : null;
      if (hit && typeof d.onAction === 'function') d.onAction(hit.getAttribute('data-drawer-action'), hit);
    });
    drawer.addEventListener('transitionend', (event) => { if (event.target === drawer && event.propertyName === 'flex-basis') delete drawer.dataset.animate; });

    session.addEventListener('transitionend', (event) => { if (event.target === session && event.propertyName === 'opacity') delete session.dataset.fade; });

    // ── the overlay: Escape or a pointer down outside the columns and the rail closes it ──
    function dismissOverlay(restoreFocus) {
      if (!overlay) return false;
      const opener = overlayOpener;
      const viewId = overlay === 'session' ? 'session' : state.activeView;
      if (overlay === 'session') closeSession(); else collapse();
      if (restoreFocus && typeof d.onOverlayDismissed === 'function') d.onOverlayDismissed(opener, viewId);
      return true;
    }
    function onKeyDown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (maximized && drawer.contains(event.target)) { event.preventDefault(); setMaximized(false); return; }
      if (!overlay || !d.isInside(event.target)) return;
      event.preventDefault();
      dismissOverlay(true);
    }
    function onOutside(event) {
      if (overlay && !d.isInside(event.target)) dismissOverlay(false);
    }
    let outsideBound = false;
    function syncOutside() {
      const want = Boolean(overlay);
      if (want === outsideBound) return;
      outsideBound = want;
      if (want) doc.addEventListener('pointerdown', onOutside, true); else doc.removeEventListener('pointerdown', onOutside, true);
    }
    drawer.addEventListener('keydown', onKeyDown);
    session.addEventListener('keydown', onKeyDown);

    function getState() {
      return {
        sessionOpen: state.sessionOpen === true, open: state.open === true, activeView: state.activeView,
        compactWidth: state.compactWidth, wideWidth: state.wideWidth, hiddenTools: (state.hiddenTools || []).slice(),
      };
    }

    function dispose() {
      sashCtl.dispose();
      if (outsideBound) doc.removeEventListener('pointerdown', onOutside, true);
      outsideBound = false;
      if (coveredTold && typeof d.onMaximized === 'function') d.onMaximized(false);
      sash.remove();
      spacer.remove();
      session.remove();
      drawer.remove();
    }

    const sessionVisible = () => (sessionMode === 'inline' || sessionMode === 'overlay') && !maximized;
    const showing = () => mode === 'inline' || mode === 'overlay';
    return {
      drawer, session, hostFor, hosts, layout, open, openSession, closeSession, collapse, setActiveView, setWidth, resetWidths,
      toggleWide, setHiddenTools, onKeyDown, getState, dispose,
      toggleMaximize: () => setMaximized(!maximized),
      restore: () => setMaximized(false),
      isMaximized: () => maximized,
      syncHeader: () => { if (!drawer.hidden) syncOwnHeader(state.activeView); }, // the panel came or went in its host
      getMode: () => mode,
      getSessionMode: () => sessionMode,
      isShowing: showing,
      isViewVisible: (id) => (specOf(id).column === true ? sessionVisible() : showing() && state.activeView === id),
      activeView: () => state.activeView,
      size: () => ({ width: showing() ? last.width : 0, room, max: solved.detail.max }),
    };
  }

  return { createChatRightDrawer, solveRoom, VIEWS, ORDER, RAIL_WIDTH, SESSION_WIDTH, CHAT_COMFORT };
});
