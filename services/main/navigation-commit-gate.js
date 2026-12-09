'use strict';

// Runs `run` once, synchronously, in the tick the window's first navigation
// commits. The renderer process starts and commits its page only when the main
// thread is free, so building the backend and the IPC handlers straight after
// createWindow() held the renderer's first script back by the length of that
// block (startup review 2026-11-29: renderer-script-start 750 ms -> 315 ms).
//
// Ordering contract: a renderer cannot send IPC before its page has committed,
// and `run` finishes inside the commit notification, before the main process
// reads another message. So every handler `run` registers exists before the
// first renderer call, as it did when the block ran in the createWindow() tick.
// A failed load, a destroyed window or the cap runs it too: boot never waits
// longer than `capMs` for a page.
const DEFAULT_CAP_MS = 250;
const COMMIT_EVENTS = Object.freeze([
  ['did-navigate', 'commit'],
  ['did-fail-load', 'load-failed'],
  ['destroyed', 'destroyed'],
]);

function runAtNavigationCommit(webContents, run, options = {}) {
  const { capMs = DEFAULT_CAP_MS, setTimer = setTimeout, clearTimer = clearTimeout } = options;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const listeners = [];
    const settle = (reason) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimer(timer);
      for (const [eventName, listener] of listeners) {
        try {
          webContents.removeListener(eventName, listener);
        } catch (_error) {
          // A destroyed webContents has no listeners left to remove.
        }
      }
      try {
        run(reason);
        resolve(reason);
      } catch (error) {
        reject(error);
      }
    };
    if (!webContents || typeof webContents.once !== 'function' || typeof webContents.removeListener !== 'function') {
      settle('no-window');
      return;
    }
    for (const [eventName, reason] of COMMIT_EVENTS) {
      const listener = () => settle(reason);
      listeners.push([eventName, listener]);
      webContents.once(eventName, listener);
    }
    timer = setTimer(() => settle('cap'), capMs);
  });
}

module.exports = { runAtNavigationCommit };
