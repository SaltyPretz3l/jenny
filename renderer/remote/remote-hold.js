'use strict';

// A long press (row 277, Wave 2): on a chat in the list and on the person's own message.
const HOLD_MS = 500;
const HOLD_SLACK_PX = 10;

// Calls `onHold` after a long press or a context menu, while `canHold` says so. The answer says whether the press that
// is ending was one, so its tap opens nothing.
function watchHold(node, {
  canHold = () => true, onHold, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
}) {
  const doc = node.ownerDocument;
  let timer = null;
  let start = null;
  let held = false;
  // Watched on the page: a finger may lift over something else, or the list may scroll under it.
  const watched = {
    pointerup: () => stop(),
    pointercancel: () => stop(),
    scroll: () => stop(),
    pointermove: (event) => { if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > HOLD_SLACK_PX) stop(); },
  };
  function stop() {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
    for (const [type, listener] of Object.entries(watched)) doc.removeEventListener(type, listener, true);
  }
  function fire() {
    stop();
    held = true;
    onHold();
  }
  node.addEventListener('pointerdown', (event) => {
    stop();
    held = false;
    if (event.button || !canHold()) return;
    start = { x: event.clientX, y: event.clientY };
    for (const [type, listener] of Object.entries(watched)) doc.addEventListener(type, listener, true);
    // A row that was drawn again meanwhile is no longer the one under the finger.
    timer = setTimer(() => { if (node.isConnected) fire(); else stop(); }, HOLD_MS);
  });
  node.addEventListener('contextmenu', (event) => {
    if (!canHold()) return;
    event.preventDefault();
    if (!held) fire();
  });
  // Without this the lift makes a tap of its own, on whatever is under the finger by then: the sheet's backdrop.
  node.addEventListener('touchend', (event) => { if (held && event.cancelable) event.preventDefault(); });
  node.addEventListener('keydown', () => { held = false; });
  return () => held;
}

module.exports = { watchHold };
