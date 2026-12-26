'use strict';

// new-test-file: services/browser-use/page-fullscreen.js had no test file; it is a separate unit from page-host.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createPageFullScreen } = require('../services/browser-use/page-fullscreen');

function build({ startFullscreen = false } = {}) {
  const emitter = new EventEmitter();
  const calls = { bounds: [] };
  let clock = 0;
  const window = {
    fullScreen: startFullscreen,
    isFullScreen: () => window.fullScreen,
    setFullScreen(value) { window.fullScreen = Boolean(value); },
    getContentBounds: () => ({ x: 0, y: 0, width: 1600, height: 900 }),
    on(event, listener) { emitter.on(event, listener); return window; },
    removeListener(event, listener) { emitter.removeListener(event, listener); return window; },
    emit: (event) => emitter.emit(event),
    listenerCount: (event) => emitter.listenerCount(event),
  };
  const fullScreen = createPageFullScreen({
    window,
    attempt: (fn) => { try { return fn(); } catch { return undefined; } },
    isActive: () => true,
    setBounds: (rect) => calls.bounds.push(rect),
    getHomeRect: () => ({ x: 10, y: 20, width: 300, height: 200 }),
    now: () => clock,
  });
  return { window, fullScreen, calls, advance: (ms) => { clock += ms; } };
}

function pageRequestsFullscreen({ window, fullScreen }) {
  fullScreen.beforeRequest();
  window.fullScreen = true;
  window.emit('enter-full-screen');
}

test('a forced leave exits the window fullscreen the page itself caused', () => {
  const world = build();
  pageRequestsFullscreen(world);
  world.fullScreen.leave(true, { force: true });
  assert.equal(world.window.fullScreen, false);
  assert.equal(world.window.listenerCount('enter-full-screen'), 0);
  assert.equal(world.window.listenerCount('leave-full-screen'), 0);
});

test('JB-229: F11 after the page request is user-owned and survives a forced leave', () => {
  const world = build();
  world.fullScreen.beforeRequest();
  world.advance(10000);
  world.window.fullScreen = true;
  world.window.emit('enter-full-screen');
  world.fullScreen.leave(true, { force: true });
  assert.equal(world.window.fullScreen, true);
});

test('JB-229: the user toggling fullscreen off and on again after the page entered keeps it on a forced leave', () => {
  const world = build();
  pageRequestsFullscreen(world);
  world.advance(10000);
  world.window.fullScreen = false;
  world.window.emit('leave-full-screen');
  world.window.fullScreen = true;
  world.window.emit('enter-full-screen');
  world.fullScreen.leave(true, { force: true });
  assert.equal(world.window.fullScreen, true);
});

test('fullscreen the user already had before the request is never exited', () => {
  const world = build({ startFullscreen: true });
  world.fullScreen.beforeRequest();
  world.fullScreen.enter();
  world.fullScreen.leave(true);
  assert.equal(world.window.fullScreen, true);
  assert.deepEqual(world.calls.bounds.at(-1), { x: 10, y: 20, width: 300, height: 200 });
});

test('a window that was never fullscreen stays windowed and keeps its listeners clean on a plain leave', () => {
  const world = build();
  world.fullScreen.beforeRequest();
  world.fullScreen.leave(true);
  assert.equal(world.window.fullScreen, false);
  assert.equal(world.window.listenerCount('enter-full-screen'), 0);
});
