'use strict';

// The opt-in tray icon (row 229 R2.1, threat T14): the window hides only
// while an icon exists, and comes back when the icon goes.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteTray } = require('../../services/main/remote-tray');

function setup({ failIcon = false, failTray = false } = {}) {
  const world = { trays: [], window: null, menus: [], iconLoads: 0 };
  world.window = {
    hidden: false, shown: 0, focused: 0, restored: 0, minimized: false, destroyed: false,
    isDestroyed() { return this.destroyed; },
    isMinimized() { return this.minimized; },
    restore() { this.restored += 1; this.minimized = false; },
    hide() { this.hidden = true; },
    show() { this.hidden = false; this.shown += 1; },
    focus() { this.focused += 1; },
  };
  const tray = createRemoteTray({
    loadIcon: async () => { world.iconLoads += 1; if (failIcon) throw new Error('no icon'); return { icon: true }; },
    createTray: (icon) => {
      if (failTray) throw new Error('no indicator host');
      const made = {
        icon, destroyed: false, handlers: {}, tooltip: '', menu: null,
        setToolTip(text) { this.tooltip = text; },
        setContextMenu(menu) { this.menu = menu; },
        on(name, fn) { this.handlers[name] = fn; },
        isDestroyed() { return this.destroyed; },
        destroy() { this.destroyed = true; },
      };
      world.trays.push(made);
      return made;
    },
    buildMenu: (template) => { world.menus.push(template); return { template }; },
    getMainWindow: () => world.window,
    tooltip: 'Jenny',
  });
  return { tray, world };
}

test('no icon until asked; the window is never hidden without one', async () => {
  const { tray, world } = setup();
  assert.deepEqual(tray.status(), { active: false, reason: '' });
  assert.equal(tray.hideWindow(world.window), false);
  assert.equal(world.window.hidden, false);
  assert.equal(world.trays.length, 0);
  assert.equal(world.iconLoads, 0);
});

test('with the icon up a close hides the window; a click brings it back', async () => {
  const { tray, world } = setup();
  await tray.sync(true);
  assert.deepEqual(tray.status(), { active: true, reason: '' });
  assert.equal(world.trays.length, 1);
  assert.equal(world.trays[0].tooltip, 'Jenny');
  // One entry, the platform's own Quit: a real quit, never a hide.
  assert.deepEqual(world.menus, [[{ role: 'quit' }]]);
  await tray.sync(true);
  assert.equal(world.trays.length, 1, 'a second sync makes no second icon');

  assert.equal(tray.hideWindow(world.window), true);
  assert.equal(world.window.hidden, true);
  world.window.minimized = true;
  world.trays[0].handlers.click();
  assert.equal(world.window.hidden, false);
  assert.equal(world.window.restored, 1);
  assert.equal(world.window.focused, 1);
});

test('an icon that cannot be made leaves a normal close and says why (T14)', async () => {
  for (const options of [{ failIcon: true }, { failTray: true }]) {
    const { tray, world } = setup(options);
    await tray.sync(true);
    assert.deepEqual(tray.status(), { active: false, reason: 'unavailable' });
    assert.equal(tray.hideWindow(world.window), false);
    assert.equal(world.window.hidden, false);
  }
});

test('turning the tray off, or losing the icon, brings a hidden window back', async () => {
  const { tray, world } = setup();
  await tray.sync(true);
  tray.hideWindow(world.window);
  await tray.sync(false);
  assert.equal(world.trays[0].destroyed, true);
  assert.equal(world.window.hidden, false);
  assert.equal(world.window.shown, 1);
  assert.equal(tray.hideWindow(world.window), false);

  // The icon was destroyed behind our back: the next close is a normal close,
  // and the next sync makes a new icon.
  await tray.sync(true);
  world.trays[1].destroyed = true;
  assert.equal(tray.hideWindow(world.window), false);
  await tray.sync(true);
  assert.equal(world.trays.length, 3);
  assert.equal(tray.status().active, true);
});

test('on then off before the icon loaded makes no icon; quit removes it and leaves the window alone', async () => {
  const quick = setup();
  const first = quick.tray.sync(true);
  const second = quick.tray.sync(false);
  await Promise.all([first, second]);
  assert.equal(quick.tray.status().active, false);
  assert.equal(quick.world.trays.filter((made) => !made.destroyed).length, 0);

  const { tray, world } = setup();
  await tray.sync(true);
  tray.hideWindow(world.window);
  tray.dispose();
  assert.equal(world.trays[0].destroyed, true);
  assert.equal(world.window.shown, 0, 'a quit does not flash the window');
  assert.equal(tray.hideWindow(world.window), false);
  assert.throws(() => createRemoteTray({}), TypeError);
});

test('a destroyed or missing window is never touched', async () => {
  const { tray, world } = setup();
  await tray.sync(true);
  world.window.destroyed = true;
  assert.equal(tray.hideWindow(world.window), false);
  assert.equal(tray.hideWindow(null), false);
  world.trays[0].handlers.click();
  assert.equal(world.window.shown, 0);
});

// The owner's menu (/po-review #1, D4 A): Open, a status line, Pause, Quit.
function menuSetup() {
  const world = { trays: [], menus: [], paused: 0, notices: 0, shown: 0 };
  const win = { isDestroyed: () => false, isMinimized: () => false, hide() {}, show() { world.shown += 1; }, focus() {} };
  const tray = createRemoteTray({
    loadIcon: async () => ({}),
    createTray: () => {
      const made = { destroyed: false, on() {}, setToolTip() {}, setContextMenu(menu) { this.menu = menu; }, isDestroyed() { return this.destroyed; }, destroy() { this.destroyed = true; } };
      world.trays.push(made);
      return made;
    },
    buildMenu: (template) => { world.menus.push(template); return template; },
    getMainWindow: () => win,
    labels: ({ connected }) => ({ open: 'Open Jenny', status: `phones: ${connected}`, pause: 'Pause Remote Control' }),
    onPause: () => { world.paused += 1; },
    notifyHidden: () => { world.notices += 1; },
  });
  return { tray, world, win };
}

test('the menu is Open, a disabled status line, Pause, a separator and the real Quit', async () => {
  const { tray, world } = menuSetup();
  await tray.sync(true, { connected: 2 });
  const menu = world.menus.at(-1);
  assert.deepEqual(menu.map((item) => item.label || item.role || item.type), ['Open Jenny', 'phones: 2', 'Pause Remote Control', 'separator', 'quit']);
  assert.equal(menu[1].enabled, false);
  assert.equal(menu[4].role, 'quit', 'Quit is the platform role, never a hide');
  assert.equal(menu[4].click, undefined);

  menu[0].click();
  assert.equal(world.shown, 1);
  // Pause shows the window before the switch goes off (the icon goes with it).
  menu[2].click();
  assert.equal(world.shown, 2);
  assert.equal(world.paused, 1);
});

test('the status line follows the connected count without rebuilding an unchanged menu', async () => {
  const { tray, world } = menuSetup();
  await tray.sync(true, { connected: 0 });
  await tray.sync(true, { connected: 0 });
  assert.equal(world.menus.length, 1);
  await tray.sync(true, { connected: 1 });
  assert.equal(world.menus.length, 2);
  assert.equal(world.menus[1][1].label, 'phones: 1');
  assert.equal(world.trays.length, 1, 'the same icon');
  await tray.sync(true, { connected: 'x' });
  assert.equal(world.menus.length, 2);
});

test('the still-running notice is the owner\'s to send, and a failing one is swallowed', async () => {
  const { tray, world } = menuSetup();
  tray.notifyHidden();
  assert.equal(world.notices, 1);
  const broken = createRemoteTray({
    loadIcon: async () => ({}), createTray: () => ({}), buildMenu: () => ({}),
    notifyHidden: () => { throw new Error('no notification centre'); },
    labels: () => { throw new Error('no words'); },
  });
  broken.notifyHidden();
  await broken.sync(true);
  assert.equal(broken.status().active, true, 'a labels failure falls back to Quit alone');
});
