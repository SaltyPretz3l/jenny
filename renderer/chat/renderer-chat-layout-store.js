/* renderer/chat/renderer-chat-layout-store.js - what the Chat room's layout remembers (UMD).
 *
 * Row 206 (the Quiet Chat room, C16): one localStorage record, `jenny.chat.layout.v3`:
 *   { v: 3, profile: 'chat', chats: { width, collapsed }, session: { open },
 *     rightDrawer: { open, activeView, compactWidth, wideWidth, hiddenTools } }
 * The workbench lays out Chats and the chat panes only (layoutFromChats / chatsFromLayout turn `chats` into its
 * tree and back). Session is a column of its own (`session`); `rightDrawer` is the detail pane beside it, whose
 * view is never Session. Maximize is not stored. loadState() always returns a full, valid state; a damaged record
 * reads as the fresh default and never throws.
 *
 * Migration, once, when there is no v3 record. Each older record is first read as row 204's shape (one drawer whose
 * view could be Session), then carried over: Chats, the two widths and the hidden tools are copied; a drawer open
 * on Session gives Session open; a drawer open on another view gives the detail pane open on that view and Session
 * closed; otherwise both are closed.
 *   - from `jenny.chat.layout.v2` (row 204), as it stands; a damaged v2 record gives the fresh default.
 *   - else from `jenny.chat.layout.v1` (row 190): the Chats stack's width and collapsed state; the stack that held
 *     Session gives `open` (not collapsed), the view (renamed views kept, a contextual or unknown view is Session)
 *     and the width of the active view's class. A damaged v1 record gives the fresh default.
 *   - else the old shell's Chats width and collapsed state (`jenny.panels.v2` byView.chat).
 * v3 is written at once; the old keys are left in place and never read again. Every storage access is guarded. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererChatLayoutStore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LAYOUT_KEY = 'jenny.chat.layout.v3';
  const V2_KEY = 'jenny.chat.layout.v2';
  const V1_KEY = 'jenny.chat.layout.v1';
  const LEGACY_PANELS_KEY = 'jenny.panels.v2';
  const LEGACY_MIN = 120;
  const SIZE_MAX = 2400;
  const CLASS_DEFAULTS = Object.freeze({ compact: 340, wide: 480 });
  const CLASS_MIN = Object.freeze({ compact: 280, wide: 320 });
  // The permanent detail views a record may name as the one last open, with their width class.
  const VIEW_CLASS = Object.freeze({
    artifacts: 'wide', changes: 'wide', project: 'compact', runs: 'compact', helpers: 'compact', terminal: 'wide', 'live-view': 'wide',
  });
  const FALLBACK_VIEW = 'artifacts';
  // Rows 190 and 204: Session was one of the drawer's views, and the one an unknown view fell back to.
  const OLD_VIEW_CLASS = Object.freeze(Object.assign({ session: 'compact' }, VIEW_CLASS));
  const HIDEABLE = Object.freeze(['runs', 'helpers', 'terminal', 'live-view']);

  // Row 195: Tasks and Notes became one Project view; Background tasks became Runs. Helpers is its own right-rail view.
  const RENAMED_VIEWS = Object.freeze({ tasks: 'project', notes: 'project', background: 'runs' });
  const renamed = (id) => (Object.prototype.hasOwnProperty.call(RENAMED_VIEWS, id) ? RENAMED_VIEWS[id] : id);
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const isObj = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

  function inRange(value, min, max) {
    const n = Number(value);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : null;
  }
  const clamp = (value, min) => Math.min(SIZE_MAX, Math.max(min, Math.round(value)));
  const viewOf = (id) => (typeof id === 'string' && has(VIEW_CLASS, renamed(id)) ? renamed(id) : FALLBACK_VIEW);
  const oldViewOf = (id) => (typeof id === 'string' && has(OLD_VIEW_CLASS, renamed(id)) ? renamed(id) : 'session');

  // The stack holding a view, with the size of its cell in the split that holds it (null when it is the root).
  function findStack(node, viewId, size, depth) {
    if (!isObj(node) || depth > 32) return null;
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        const hit = isObj(child) ? findStack(child.node, viewId, child.size, depth + 1) : null;
        if (hit) return hit;
      }
      return null;
    }
    return Array.isArray(node.views) && node.views.map(renamed).indexOf(viewId) >= 0 ? { stack: node, size } : null;
  }

  function createChatLayoutStore({ storage, model }) {
    const defaultChatsWidth = () => {
      const hit = findStack(model.createDefaultLayout('chat').root, 'chats', null, 0);
      return (hit && Number(hit.size)) || 320;
    };

    function freshState() {
      return {
        v: 3,
        profile: 'chat',
        chats: { width: defaultChatsWidth(), collapsed: false },
        session: { open: false },
        rightDrawer: { open: false, activeView: FALLBACK_VIEW, compactWidth: CLASS_DEFAULTS.compact, wideWidth: CLASS_DEFAULTS.wide, hiddenTools: [] },
      };
    }

    // Row 204's shape, for the records read once on the way to v3: one drawer, Session among its views.
    const oldState = () => ({ chats: freshState().chats, rightDrawer: Object.assign(freshState().rightDrawer, { activeView: 'session' }) });

    // Any value to a full, valid state: each field it cannot read keeps the fresh default.
    function normalizeState(value) {
      const out = freshState();
      if (!isObj(value)) return out;
      const chats = isObj(value.chats) ? value.chats : {};
      const width = inRange(chats.width, LEGACY_MIN, SIZE_MAX);
      if (width !== null) out.chats.width = width;
      out.chats.collapsed = chats.collapsed === true;
      out.session.open = isObj(value.session) && value.session.open === true;
      const drawer = isObj(value.rightDrawer) ? value.rightDrawer : {};
      out.rightDrawer.open = drawer.open === true;
      out.rightDrawer.activeView = viewOf(drawer.activeView);
      const compact = drawer.compactWidth;
      const wide = drawer.wideWidth;
      if (typeof compact === 'number' && Number.isFinite(compact)) out.rightDrawer.compactWidth = clamp(compact, CLASS_MIN.compact);
      if (typeof wide === 'number' && Number.isFinite(wide)) out.rightDrawer.wideWidth = clamp(wide, CLASS_MIN.wide);
      const hidden = Array.isArray(drawer.hiddenTools) ? drawer.hiddenTools : [];
      out.rightDrawer.hiddenTools = HIDEABLE.filter((id) => hidden.indexOf(id) >= 0);
      return out;
    }

    function read(key) {
      try {
        const raw = storage.getItem(key);
        return raw === null || raw === undefined ? undefined : JSON.parse(raw);
      } catch (_error) {
        return null; // damaged or blocked: read as "unreadable", not "absent"
      }
    }
    function write(key, value) {
      try { storage.setItem(key, JSON.stringify(value)); } catch (_error) { /* a full or blocked store only costs the memory */ }
    }

    // An older record (row 204's shape) carried over: what was open stays open, in its own column.
    function carryOver(old) {
      const state = normalizeState(old); // Chats, the widths, the hidden tools
      const drawer = isObj(old) && isObj(old.rightDrawer) ? old.rightDrawer : {};
      const onSession = oldViewOf(drawer.activeView) === 'session';
      state.session.open = drawer.open === true && onSession;
      state.rightDrawer.open = drawer.open === true && !onSession;
      return state;
    }

    function fromV1(saved) {
      const state = oldState();
      const layout = isObj(saved) ? model.normalizeLayout(saved, 'chat') : null;
      if (!layout || !isObj(saved.root)) return state;
      const chats = findStack(saved.root, 'chats', null, 0);
      if (chats) {
        const width = inRange(chats.size, LEGACY_MIN, SIZE_MAX);
        if (width !== null) state.chats.width = width;
        state.chats.collapsed = chats.stack.collapsed === true;
      }
      const right = findStack(saved.root, 'session', null, 0);
      if (right) {
        const drawer = state.rightDrawer;
        drawer.open = right.stack.collapsed !== true;
        drawer.activeView = oldViewOf(right.stack.active);
        const size = Number(right.size);
        const cls = OLD_VIEW_CLASS[drawer.activeView];
        if (Number.isFinite(size) && size > 0) drawer[cls === 'wide' ? 'wideWidth' : 'compactWidth'] = clamp(size, CLASS_MIN[cls]);
      }
      return state;
    }

    function fromLegacyShell() {
      const state = oldState();
      const panels = read(LEGACY_PANELS_KEY);
      const chat = isObj(panels) && isObj(panels.byView) ? panels.byView.chat : null;
      const width = inRange(chat && chat.width, LEGACY_MIN, SIZE_MAX);
      if (width !== null) state.chats.width = width;
      state.chats.collapsed = Boolean(chat && chat.collapsed === true);
      return state;
    }

    function loadState() {
      const saved = read(LAYOUT_KEY);
      if (saved !== undefined) {
        if (isObj(saved) && Number(saved.v) >= 3) return normalizeState(saved); // a newer build's record: what this one knows, read in place
        const fresh = freshState(); // a damaged record resets to the default
        write(LAYOUT_KEY, fresh);
        return fresh;
      }
      const v2 = read(V2_KEY);
      let migrated;
      if (v2 !== undefined) {
        migrated = isObj(v2) && Number(v2.v) >= 2 ? carryOver(v2) : freshState();
      } else {
        const v1 = read(V1_KEY);
        migrated = carryOver(v1 === undefined ? fromLegacyShell() : fromV1(v1));
      }
      write(LAYOUT_KEY, migrated);
      return migrated;
    }

    function saveState(state) {
      write(LAYOUT_KEY, normalizeState(state));
    }

    // The workbench's tree for a `chats` record: the Chat default with the Chats stack's width and collapsed state.
    // The default's right-hand stack stays in the stored tree but is never rendered (the binding prunes it).
    function layoutFromChats(chats) {
      let layout = model.createDefaultLayout('chat');
      const found = model.findView(layout, 'chats');
      if (!found || !isObj(chats)) return layout;
      const width = inRange(chats.width, LEGACY_MIN, SIZE_MAX);
      if (width !== null) layout = model.setStackSize(layout, found.stackId, width);
      if (chats.collapsed === true) layout = model.setCollapsed(layout, found.stackId, true);
      return layout;
    }

    // And back: a tree that moved Chats out of the root row (a drop) keeps the previous width.
    function chatsFromLayout(layout, previous) {
      const prev = isObj(previous) ? previous : freshState().chats;
      const hit = layout && isObj(layout.root) && layout.root.dir === 'row' && Array.isArray(layout.root.children)
        ? layout.root.children.find((child) => isObj(child) && isObj(child.node) && Array.isArray(child.node.views) && child.node.views.indexOf('chats') >= 0)
        : null;
      if (!hit) return { width: prev.width, collapsed: prev.collapsed === true };
      const width = inRange(hit.size, LEGACY_MIN, SIZE_MAX);
      return { width: width === null ? prev.width : width, collapsed: hit.node.collapsed === true };
    }

    return { loadState, saveState, normalizeState, freshState, layoutFromChats, chatsFromLayout };
  }

  return { createChatLayoutStore, LAYOUT_KEY, V2_KEY, V1_KEY };
});
