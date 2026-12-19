'use strict';

/**
 * HTML fullscreen bounds for one browser-use WebContentsView: expands the child
 * view to the main window's content rect while a page is in HTML fullscreen,
 * tracks window resizes, and restores panel bounds or exits OS fullscreen when
 * leaving, parking, or disposing.
 */

function createPageFullScreen({ window, attempt, isActive, setBounds, getHomeRect }) {
  let active = false;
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
    if (restoreWindow && (was || force) && attempt(() => window.isFullScreen?.()) === true) {
      attempt(() => window.setFullScreen?.(false));
    }
    if ((was || !restoreWindow) && isActive()) setBounds(getHomeRect());
  }

  return {
    isActive: () => active,
    enter,
    leave,
    sync,
  };
}

module.exports = { createPageFullScreen };
