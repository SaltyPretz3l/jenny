'use strict';

// The phone's own Back (the Android button and gesture, the iOS edge swipe) closes what is open instead of leaving
// Jenny. While a sheet or a screen is open the page keeps exactly one extra history entry; Back spends it, the page
// closes one thing, and a new entry is added if something is still open. The entry holds a marker and nothing else:
// no chat id, no title, and the address never changes.
const MARK = 'jennyBack';

function createBackGuard({
  win, history, isOpen, onBack, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id),
}) {
  const usable = Boolean(win && typeof win.addEventListener === 'function' && history
    && typeof history.pushState === 'function' && typeof history.back === 'function');
  let timer = null;
  // Our own history.back() is on its way: its popstate is not the person's.
  let returning = false;
  let disposed = false;
  const held = () => Boolean(history.state && history.state[MARK]);

  function settle() {
    timer = null;
    if (disposed || returning) return;
    const open = isOpen();
    if (open && !held()) {
      history.pushState({ [MARK]: true }, '');
    } else if (!open && held()) {
      returning = true;
      history.back();
    }
  }

  // Waits for the current click to finish, so a sheet that closes as a chat opens costs no history step.
  function sync() {
    if (!usable || disposed || timer !== null) return;
    timer = setTimer(settle, 0);
  }

  function onPop(event) {
    if (disposed) return;
    if (returning) { returning = false; sync(); return; }
    // The browser already slid the page (a swipe): do not slide it a second time.
    if (isOpen()) onBack({ animated: event.hasUAVisualTransition !== true });
    sync();
  }

  if (usable) win.addEventListener('popstate', onPop);

  return Object.freeze({
    sync,
    dispose() {
      // The entry goes with what it stood for, or the next Back would do nothing.
      if (usable && !disposed && !returning && held()) history.back();
      disposed = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      if (usable) win.removeEventListener('popstate', onPop);
    },
  });
}

module.exports = { createBackGuard };
