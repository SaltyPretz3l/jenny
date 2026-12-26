'use strict';

/**
 * HTML fullscreen bounds for one browser-use WebContentsView: expands the child
 * view to the main window's content rect while a page is in HTML fullscreen,
 * tracks window resizes, and restores panel bounds or exits OS fullscreen when
 * leaving, parking, or disposing.
 *
 * Window fullscreen is exited on leave only when the page owns it (JB-229): the
 * window went fullscreen within ARM_MS of the page's own request, from a
 * windowed state, and the user has not toggled it since. A fullscreen the user
 * entered themselves (F11) stays, however the page's HTML fullscreen ends.
 */

const ARM_MS = 3000;

function createPageFullScreen({
  window, attempt, isActive, setBounds, getHomeRect, now = Date.now,
}) {
  let active = false;
  let restoreUserFullscreen = attempt(() => window.isFullScreen?.()) === true;
  let armedUntil = -1;
  let pageOwnsWindow = false;
  let watchingOwner = false;

  function onWindowEnter() {
    // The window went fullscreen inside the arm window of a page request: the page's.
    // Any other entry is the user's own (F11 and the like).
    pageOwnsWindow = armedUntil >= 0 && now() <= armedUntil;
    armedUntil = -1;
  }

  function onWindowLeave() {
    pageOwnsWindow = false;
  }

  function watchOwner() {
    if (watchingOwner) return;
    watchingOwner = true;
    attempt(() => window.on?.('enter-full-screen', onWindowEnter));
    attempt(() => window.on?.('leave-full-screen', onWindowLeave));
  }

  function unwatchOwner() {
    armedUntil = -1;
    pageOwnsWindow = false;
    if (!watchingOwner) return;
    watchingOwner = false;
    attempt(() => window.removeListener?.('enter-full-screen', onWindowEnter));
    attempt(() => window.removeListener?.('leave-full-screen', onWindowLeave));
  }

  function beforeRequest() {
    const windowFullscreen = attempt(() => window.isFullScreen?.()) === true;
    if (!active) restoreUserFullscreen = windowFullscreen;
    if (windowFullscreen) return;
    armedUntil = now() + ARM_MS;
    watchOwner();
  }
  let listening = false;

  function sync() {
    if (!active || !isActive()) return false;
    const content = attempt(() => window.getContentBounds());
    if (!(content?.width > 0 && content?.height > 0)) return false;
    setBounds({ x: 0, y: 0, width: content.width, height: content.height });
    return true;
  }

  function unwatch() {
    if (!listening) return;
    listening = false;
    attempt(() => window.removeListener?.('resize', sync));
    attempt(() => window.removeListener?.('enter-full-screen', sync));
  }

  function enter() {
    if (!isActive()) return;
    active = true;
    if (!listening) {
      listening = true;
      attempt(() => window.on?.('resize', sync));
      attempt(() => window.on?.('enter-full-screen', sync));
    }
    sync();
  }

  function leave(restoreWindow = false, { force = false } = {}) {
    const was = active;
    active = false;
    unwatch();
    const ownsWindow = pageOwnsWindow;
    unwatchOwner();
    if (restoreWindow && !restoreUserFullscreen && ownsWindow && (was || force) && attempt(() => window.isFullScreen?.()) === true) {
      attempt(() => window.setFullScreen?.(false));
    }
    if ((was || !restoreWindow) && isActive()) setBounds(getHomeRect());
  }

  return {
    beforeRequest,
    isActive: () => active,
    enter,
    leave,
    sync,
  };
}

module.exports = { createPageFullScreen };
