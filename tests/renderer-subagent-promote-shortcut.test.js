// new-test-file: Ctrl+B helper promotion is a new surface (row 257 Wave 2, 2E); renderer-global-shortcuts.test.js is at its 600-line cap.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createGlobalShortcutsController } = require('../renderer/shell/renderer-global-shortcuts.js');
const shortcut = require('../renderer/chat/renderer-subagent-promote-shortcut.js');
const monitorView = require('../renderer/chat/renderer-subagent-monitor-view.js');
const { createPaletteProviders } = require('../renderer/shell/renderer-command-palette-providers.js');

const binding = (over = {}) => ({
  attemptId: 'a1', controlRef: 'ref-a1', sessionId: 's1', toolCallId: 'call-1', label: 'Alpha',
  status: 'running', canPromote: true, canStop: true, ...over,
});

const HTML = `
  <div data-pane-id="0">
    <div id="cardWrap"><button type="button" id="card1" data-subagent-open="call-1">Delegation 1</button></div>
    <div id="cardWrap2"><button type="button" id="card2" data-subagent-open="call-2">Delegation 2</button></div>
    <div class="composer-wrap"><button type="button" id="pill" data-subagent-composer-pill="s1">Helpers</button>
      <textarea id="chatInput" data-chat-node="chatInput" class="composer-input"></textarea></div>
  </div>
  <div class="subagent-monitor-shell" data-subagent-page="detail">
    <button type="button" id="back" data-subagent-back>Back</button>
    <button type="button" id="promoteBtn" data-subagent-promote="child-1">Background</button>
  </div>
  <div class="subagent-monitor-shell" data-subagent-page="detail" id="shellNoPromote"><button type="button" id="back2">Back</button></div>
  <div class="subagent-monitor-shell" data-subagent-page="detail" id="shellDisabled">
    <button type="button" id="back3">Back</button>
    <button type="button" id="promoteDisabled" data-subagent-promote="child-2" disabled>Background</button>
  </div>
  <div class="subagent-monitor-shell" data-subagent-page="tree">
    <button type="button" id="row1" data-subagent-select="child-1" data-subagent-promote-ref="ref-a1">Alpha</button>
    <button type="button" id="rowStale" data-subagent-select="child-9" data-subagent-promote-ref="ref-gone">Gone</button>
  </div>
  <div id="ideView"><div class="monaco-editor"><button type="button" id="monaco">editor</button></div></div>`;

function build(t, { activeView = 'chat', bindings = [binding()], overlayOpen = false, bridge } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${HTML}</body></html>`);
  const { window } = dom;
  const doc = window.document;
  doc.documentElement.dataset.activeView = activeView;
  const calls = { toggle: 0, promoted: [], clicks: 0, logs: [], menus: [], consulted: 0 };
  const state = { ui: { activeView }, currentSessionId: 's1', panes: { panes: [{ sessionId: 's1' }] } };
  window.rendererSubagentControls = {
    liveBindings: (sessionId) => bindings.filter((b) => b.sessionId === sessionId).map((b) => ({ ...b })),
  };
  window.jennyShell = {
    subagentControl: {
      promote: async (req) => {
        calls.promoted.push(req);
        return bridge ? bridge(req) : { ok: true, status: 'detached' };
      },
    },
  };
  window.inventoryContextMenu = { show: (opts) => { calls.menus.push(opts); } };
  doc.getElementById('promoteBtn').addEventListener('click', () => { calls.clicks += 1; });
  const controller = createGlobalShortcutsController({
    windowRef: window,
    isOverlayOpen: () => overlayOpen,
    callbacks: {
      setActiveView() {},
      togglePanel() { calls.toggle += 1; return true; },
      // Mirrors the wiring in renderer-app-shell-bindings-controllers.js.
      promoteHelper: () => {
        calls.consulted += 1;
        return state.ui.activeView === 'chat' && shortcut.handleShortcut({ documentRef: doc, state }) === true;
      },
      appendClientLog: (level, name, detail) => calls.logs.push([level, name, detail]),
    },
  });
  controller.bind();
  t.after(() => { controller.dispose(); window.close(); });
  return { window, doc, calls, state };
}

function press(window, target, init = {}) {
  const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ctrlKey: true, key: 'b', code: 'KeyB', ...init });
  target.focus?.();
  target.dispatchEvent(event);
  return event;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('chat idle: Ctrl+B toggles the panel and promotes nothing', async (t) => {
  const env = build(t);
  press(env.window, env.doc.body);
  await settle();
  assert.equal(env.calls.toggle, 1);
  assert.equal(env.calls.promoted.length, 0);
});

test('chat: focus inside a detail with an enabled Background button clicks that button and claims the key', (t) => {
  const env = build(t);
  const event = press(env.window, env.doc.getElementById('back'));
  assert.equal(env.calls.clicks, 1);
  assert.equal(env.calls.toggle, 0);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(env.calls.logs, [['INFO', 'shortcuts.helper_background', {}]]);
});

test('chat: a detail whose Background button is disabled or absent falls through to the panel toggle', (t) => {
  const absent = build(t);
  press(absent.window, absent.doc.getElementById('back2'));
  assert.equal(absent.calls.toggle, 1);
  assert.deepEqual(absent.calls.logs.map((l) => l[1]), ['shortcuts.panel_toggle']);
  const disabled = build(t);
  press(disabled.window, disabled.doc.getElementById('back3'));
  assert.equal(disabled.calls.toggle, 1);
  assert.equal(disabled.calls.promoted.length, 0);
  const ariaDisabled = build(t);
  ariaDisabled.doc.getElementById('promoteBtn').setAttribute('aria-disabled', 'true');
  press(ariaDisabled.window, ariaDisabled.doc.getElementById('back'));
  assert.equal(ariaDisabled.calls.clicks, 0);
  assert.equal(ariaDisabled.calls.toggle, 1);
});

test('chat: a tree row with an eligible binding promotes that exact helper; a stale ref toggles the panel', async (t) => {
  const env = build(t);
  press(env.window, env.doc.getElementById('row1'));
  await settle();
  assert.deepEqual(env.calls.promoted, [{ sessionId: 's1', controlRef: 'ref-a1' }]);
  assert.equal(env.calls.toggle, 0);
  const stale = build(t);
  press(stale.window, stale.doc.getElementById('rowStale'));
  await settle();
  assert.equal(stale.calls.promoted.length, 0);
  assert.equal(stale.calls.toggle, 1);
});

test('chat: a delegation card with one eligible helper promotes it; none toggles the panel', async (t) => {
  const env = build(t);
  press(env.window, env.doc.getElementById('card1'));
  await settle();
  assert.deepEqual(env.calls.promoted, [{ sessionId: 's1', controlRef: 'ref-a1' }]);
  assert.equal(env.calls.toggle, 0);
  const none = build(t);
  press(none.window, none.doc.getElementById('card2'));
  assert.equal(none.calls.toggle, 1);
  assert.equal(none.calls.promoted.length, 0);
});

test('chat: a card with two eligible helpers opens a chooser, never guesses, and Background all waiting promotes both', async (t) => {
  const bindings = [
    binding({ attemptId: 'a2', controlRef: 'ref-a2', label: '<img src=x onerror=alert(1)> Beta' }),
    binding(),
    binding({ attemptId: 'a3', controlRef: 'ref-a3', label: 'Other call', toolCallId: 'call-2' }),
    binding({ attemptId: 'a4', controlRef: 'ref-a4', label: 'Stopping', status: 'stopping' }),
  ];
  const env = build(t, { bindings });
  const card = env.doc.getElementById('card1');
  press(env.window, card);
  await settle();
  assert.equal(env.calls.toggle, 0);
  assert.equal(env.calls.promoted.length, 0, 'nothing is detached before a pick');
  assert.equal(env.calls.menus.length, 1);
  const menu = env.calls.menus[0];
  assert.equal(menu.anchorEl, card);
  assert.equal(menu.placement, 'below');
  assert.ok(menu.heading);
  assert.equal(menu.items.length, 3);
  assert.deepEqual(menu.items.slice(0, 2).map((i) => i.label), ['<img src=x onerror=alert(1)> Beta', 'Alpha'].sort((a, b) => a.localeCompare(b)));
  assert.ok(menu.items[2].label);
  menu.items[2].action();
  await settle();
  assert.deepEqual(env.calls.promoted.map((p) => p.controlRef).sort(), ['ref-a1', 'ref-a2']);
});

test('chat: picking one chooser row promotes only that helper', async (t) => {
  const env = build(t, { bindings: [binding(), binding({ attemptId: 'a2', controlRef: 'ref-a2', label: 'Beta' })] });
  press(env.window, env.doc.getElementById('pill'));
  const menu = env.calls.menus[0];
  assert.equal(menu.placement, 'above');
  assert.equal(menu.anchorEl, env.doc.getElementById('pill'));
  menu.items[1].action();
  await settle();
  assert.deepEqual(env.calls.promoted, [{ sessionId: 's1', controlRef: 'ref-a2' }]);
});

test('chat: the composer textarea keeps Ctrl+B (text surface stand-down)', (t) => {
  const env = build(t);
  press(env.window, env.doc.getElementById('chatInput'));
  assert.equal(env.calls.toggle, 0);
  assert.equal(env.calls.consulted, 0);
  assert.equal(env.calls.promoted.length, 0);
});

test('workspace: Monaco Ctrl+B toggles the panel and the helper callback is not consulted', (t) => {
  const env = build(t, { activeView: 'ide' });
  press(env.window, env.doc.getElementById('monaco'));
  assert.equal(env.calls.toggle, 1);
  assert.equal(env.calls.promoted.length, 0);
  assert.equal(env.calls.clicks, 0);
});

test('board view: Ctrl+B toggles the panel', (t) => {
  const env = build(t, { activeView: 'board' });
  press(env.window, env.doc.getElementById('back'));
  assert.equal(env.calls.toggle, 1);
  assert.equal(env.calls.clicks, 0);
});

test('an open modal overlay and a held key do nothing', (t) => {
  const modal = build(t, { overlayOpen: true });
  press(modal.window, modal.doc.getElementById('back'));
  assert.equal(modal.calls.toggle + modal.calls.clicks + modal.calls.consulted, 0);
  const repeat = build(t);
  press(repeat.window, repeat.doc.getElementById('back'), { repeat: true });
  assert.equal(repeat.calls.toggle + repeat.calls.clicks + repeat.calls.consulted, 0);
});

test('handleShortcut returns false and never throws without the controls module or on a bad document', (t) => {
  const env = build(t);
  delete env.window.rendererSubagentControls;
  assert.equal(shortcut.handleShortcut({ documentRef: env.doc, state: env.state }), false);
  assert.equal(shortcut.handleShortcut({ documentRef: null, state: null }), false);
  assert.equal(shortcut.handleShortcut(), false);
});

function paletteItem(env) {
  const providers = createPaletteProviders({ state: env.state, globalRef: env.window, callbacks: {} });
  return providers.snapshot().find((item) => item.id === 'action:background-helper');
}

test('palette entry: greyed with a reason when nothing is eligible, enabled and promoting with one', async (t) => {
  const none = build(t, { bindings: [binding({ canPromote: false })] });
  none.window.rendererSubagentPromoteShortcut = shortcut;
  const off = paletteItem(none);
  assert.ok(off, 'the entry is listed, never hidden');
  assert.equal(off.group, 'Actions');
  assert.equal(off.disabled, true);
  assert.equal(off.unavailableReason, 'No helper in this chat is running in the foreground.');
  const bare = build(t);
  delete bare.window.rendererSubagentPromoteShortcut;
  assert.equal(paletteItem(bare).disabled, true);

  const one = build(t);
  one.window.rendererSubagentPromoteShortcut = shortcut;
  const on = paletteItem(one);
  assert.equal(on.disabled, false);
  assert.equal(on.label, 'Background running helper');
  on.run();
  await settle();
  assert.deepEqual(one.calls.promoted, [{ sessionId: 's1', controlRef: 'ref-a1' }]);

  const many = build(t, { bindings: [binding(), binding({ attemptId: 'a2', controlRef: 'ref-a2', label: 'Beta' })] });
  many.window.rendererSubagentPromoteShortcut = shortcut;
  paletteItem(many).run();
  assert.equal(many.calls.menus.length, 1);
  assert.equal(many.calls.menus[0].anchorEl, many.doc.getElementById('pill'));
});

test('a refusal is announced once in a polite live region with the existing refusal copy; success announces the move', async (t) => {
  const env = build(t, { bridge: () => ({ ok: false, status: 'rejected', reason: 'disabled' }) });
  const answer = await shortcut.promote({ attemptId: 'a1', controlRef: 'ref-a1', sessionId: 's1', label: 'Alpha' }, 's1', { windowRef: env.window });
  assert.equal(answer.ok, false);
  const regions = env.doc.querySelectorAll('#subagentPromoteAnnounce');
  assert.equal(regions.length, 1);
  assert.equal(regions[0].getAttribute('aria-live'), 'polite');
  assert.ok(regions[0].classList.contains('sr-only'));
  assert.equal(regions[0].textContent, monitorView.promoteRefusalCopy('disabled'));

  const ok = build(t);
  await shortcut.promote({ attemptId: 'a1', controlRef: 'ref-a1', sessionId: 's1', label: 'Alpha' }, 's1', { windowRef: ok.window });
  await shortcut.promote({ attemptId: 'a1', controlRef: 'ref-a1', sessionId: 's1', label: 'Alpha' }, 's1', { windowRef: ok.window });
  assert.equal(ok.doc.querySelectorAll('#subagentPromoteAnnounce').length, 1);
  assert.equal(ok.doc.getElementById('subagentPromoteAnnounce').textContent, 'Moved Alpha to the background.');
});

test('eligibleFor keeps only promotable, non-stopping helpers with a ref, filtered by call, in stable order', () => {
  const controls = {
    liveBindings: () => [
      binding({ attemptId: 'b', label: 'Same' }), binding({ attemptId: 'a', controlRef: 'ref-a', label: 'Same' }),
      binding({ attemptId: 'c', controlRef: '', label: 'No ref' }), binding({ attemptId: 'd', canPromote: false }),
      binding({ attemptId: 'e', status: 'stopping' }), binding({ attemptId: 'f', controlRef: 'ref-f', label: 'Aardvark', toolCallId: 'call-2' }),
    ],
  };
  assert.deepEqual(shortcut.eligibleFor({ controls, sessionId: 's1' }).map((h) => h.attemptId), ['f', 'a', 'b']);
  assert.deepEqual(shortcut.eligibleFor({ controls, sessionId: 's1', toolCallId: 'call-2' }).map((h) => h.attemptId), ['f']);
  assert.deepEqual(shortcut.eligibleFor({ controls: null, sessionId: 's1' }), []);
});
