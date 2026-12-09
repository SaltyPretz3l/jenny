'use strict';

// The Chat room's binding in JSDOM with the real workbench, layout model, ops, right stack and inventory menu:
// the rig of tests/renderer-chat-right-rail.test.js and tests/renderer-chat-room-columns.test.js.

const { JSDOM } = require('jsdom');

const model = require('../../renderer/shared/workbench-layout-model');
const ops = require('../../renderer/shared/workbench-layout-ops');
const workbenchUtils = require('../../renderer/features/renderer-ide-workbench');
const { createChatWorkbench } = require('../../renderer/chat/renderer-chat-workbench');
const { createChatLayoutStore, LAYOUT_KEY } = require('../../renderer/chat/renderer-chat-layout-store');
const rightStackUtils = require('../../renderer/chat/renderer-chat-right-stack');

function memoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), map };
}

const SHELL = '<!doctype html><html data-active-view="chat"><body>'
  + '<div id="workspace"><aside id="viewPanel"><div id="sidebarHistorySection"><h2 class="sidebar-title">Chats</h2>'
  + '<button id="newChatButton" class="new-chat-button">New chat</button></div></aside>'
  + '<main class="main-stage"><div id="workspaceRailShell"></div>'
  + '<section id="chatView" class="chat-view" data-pane-count="1"><div class="chat-pane" id="chatPane0" data-pane-id="0" data-pane-focused="true">'
  + '<textarea data-chat-node="chatInput"></textarea></div>'
  + '<aside id="artifactReviewPanel" class="artifact-review-panel hidden"></aside>'
  + '<aside id="chatContextPanel"></aside></section></main></div></body></html>';

// The side panel's state machine: an open the person asked for (userAsked) or a quiet one (an automatic open).
function fakeRail(getStack) {
  const rail = { visible: false, mode: 'artifact', opened: [], resumed: [], collapses: 0 };
  rail.sync = (extra) => getStack()?.present({ visible: rail.visible, mode: rail.mode, ...extra });
  rail.open = (mode) => { rail.opened.push(mode); rail.visible = true; rail.mode = mode; rail.sync({ explicit: true, userAsked: true }); return true; };
  rail.openQuiet = (mode) => { rail.visible = true; rail.mode = mode; rail.sync({ explicit: true }); };
  rail.close = () => { rail.visible = false; rail.sync({ explicit: true }); };
  rail.state = () => ({ visible: rail.visible, mode: rail.mode, collapse: () => { rail.collapses += 1; rail.visible = false; rail.sync({}); } });
  return rail;
}

// The width a docked column takes from the row (0 while hidden or shown over the chat).
function basisOf(node) {
  return node && !node.hidden && !node.dataset.overlay ? Number.parseFloat(node.style.flex.split(' ')[2]) || 0 : 0;
}

/* opts = { width (the room's), centreLeft (where the chat starts in the room), storage | storageRef, badges,
 *   drawerViews, isWaiting, onSessionShown } */
function setup(opts = {}) {
  const dom = new JSDOM(SHELL, { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const storage = opts.storageRef || memoryStorage(opts.storage);
  let width = opts.width || 0;
  win.HTMLElement.prototype.getBoundingClientRect = function rect() {
    let w = 0;
    let left = 0;
    if (this.id === 'chatWorkbench') w = width;
    else if (width && (this.classList.contains('chat-workbench-split') || this.classList.contains('chat-workbench-centre'))) {
      w = width - 38 - basisOf(doc.getElementById('chatRightDrawer')) - basisOf(doc.getElementById('chatSessionColumn'));
      if (this.classList.contains('chat-workbench-centre')) { left = opts.centreLeft || 0; w -= left; }
    }
    return { width: w, height: w ? 800 : 0, top: 0, left, right: left + w, bottom: w ? 800 : 0, x: left, y: 0 };
  };
  const badges = opts.badges || {};
  let bench = null;
  const rail = fakeRail(() => bench && bench.getRightStack());
  bench = createChatWorkbench({
    doc, win, workbenchUtils, layoutModel: model, layoutOps: ops,
    store: createChatLayoutStore({ storage, model }),
    rightStackUtils,
    jt: (k, d, p) => String(d).replace(/\{(\w+)\}/g, (m, n) => (p && n in p ? p[n] : m)),
    newChat: () => {}, focusComposer: () => { doc.querySelector('[data-chat-node="chatInput"]').focus(); return true; },
    getFontScale: () => 1,
    openMode: (mode) => rail.open(mode),
    resumeMode: (mode) => { rail.resumed.push(mode); return rail.open(mode); },
    rail: () => rail.state(),
    badges,
    drawerViews: opts.drawerViews,
    isActivityAvailable: () => true,
    closeActivity: () => doc.getElementById('chatContextPanel').classList.remove('activity-mode'),
    isWaiting: opts.isWaiting,
    onSessionShown: opts.onSessionShown,
  });
  const q = (s) => doc.querySelector(s);
  const icons = () => Array.from(doc.querySelectorAll('.chat-right-rail [data-rail-view]')).map((b) => b.getAttribute('data-rail-view'));
  const icon = (id) => q(`.chat-right-rail [data-rail-view="${id}"]`);
  const saved = () => JSON.parse(storage.getItem(LAYOUT_KEY));
  const rig = { dom, win, doc, storage, bench, rail, badges, q, icons, icon, saved, setWidth: (w) => { width = w; } };
  // The room at another width, after its render.
  rig.resize = async (w) => { width = w; bench.render(); await frame(rig); };
  // The detail pane's width in the row, and the header controls in order.
  rig.basis = () => Number.parseFloat(q('.chat-right-drawer').style.flex.split(' ')[2]);
  rig.controls = () => Array.from(doc.querySelectorAll('.chat-right-drawer [data-drawer-action]')).map((b) => b.dataset.drawerAction);
  return rig;
}

const frame = (rig) => new Promise((resolve) => rig.win.requestAnimationFrame(() => resolve()));

module.exports = { memoryStorage, SHELL, fakeRail, setup, frame, model, ops, workbenchUtils, rightStackUtils };
