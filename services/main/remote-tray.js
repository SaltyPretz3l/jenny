'use strict';

// The opt-in system tray icon for Desktop Remote Control (row 229 R2.1). It
// exists only while Remote Control runs with "keep running in the tray" on,
// so a phone can still reach Jenny after the window is closed.
//
// T14: the window is hidden only while a tray icon exists. If the icon cannot
// be made, a close stays a normal close and `status().reason` says why. When
// the icon goes away for any reason the hidden window comes back, so there is
// never a running Jenny with no window and no icon.
//
// The menu: Open Jenny, a status line, Pause Remote Control, then the
// platform's own Quit (always a real quit: the shutdown fence and tasks run).
// A click on the icon shows the window. Without `labels` the menu is Quit
// alone. The first time a close hides the window one notice says Jenny is
// still running. This module is loaded on first use, never at boot.

function noop() {}

function usable(win) {
  return Boolean(win) && (typeof win.isDestroyed !== 'function' || !win.isDestroyed());
}

function createRemoteTray({
  createTray,
  buildMenu,
  loadIcon,
  getMainWindow = () => null,
  tooltip = 'Jenny',
  log = noop,
  // (info) => { open, status, pause } for the menu; info is { connected }.
  labels = null,
  // Turns Remote Control off (the menu's Pause entry).
  onPause = noop,
  // Shows the operating system's "still running" notice.
  notifyHidden = noop,
} = {}) {
  if (typeof createTray !== 'function' || typeof buildMenu !== 'function' || typeof loadIcon !== 'function') {
    throw new TypeError('remote tray needs createTray, buildMenu and loadIcon');
  }
  let tray = null;
  let wanted = false;
  let reason = '';
  let hidden = false;
  let work = Promise.resolve();
  let info = { connected: 0 };
  let menuKey = '';

  function showWindow() {
    hidden = false;
    const win = getMainWindow();
    if (!usable(win)) return;
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
      win.show();
      win.focus?.();
    } catch {
      log('WARN', 'remote.tray_show_failed');
    }
  }

  function alive() {
    return Boolean(tray) && (typeof tray.isDestroyed !== 'function' || !tray.isDestroyed());
  }

  function remove({ restoreWindow }) {
    const old = tray;
    tray = null;
    if (old) {
      try { old.destroy(); } catch { /* already gone */ }
    }
    if (restoreWindow && hidden) showWindow();
  }

  function template() {
    let words;
    try { words = typeof labels === 'function' ? labels(info) : null; } catch { words = null; }
    if (!words) return [{ role: 'quit' }];
    return [
      { label: String(words.open), click: showWindow },
      { label: String(words.status), enabled: false },
      // The icon goes when Remote Control stops, so the window is shown first.
      { label: String(words.pause), click: () => { showWindow(); try { onPause(); } catch { log('WARN', 'remote.tray_pause_failed'); } } },
      { type: 'separator' },
      // The platform's own quit (a real quit), under the name the notice uses.
      { role: 'quit', ...(words.quit ? { label: String(words.quit) } : {}) },
    ];
  }

  function paintMenu(target) {
    const next = template();
    const key = JSON.stringify(next.map((item) => item.label || item.role || item.type));
    if (target === tray && key === menuKey) return;
    target.setContextMenu?.(buildMenu(next));
    menuKey = key;
  }

  async function make() {
    try {
      const icon = await loadIcon();
      if (!wanted || tray) return;
      const made = createTray(icon);
      made.setToolTip?.(tooltip);
      paintMenu(made);
      made.on?.('click', showWindow);
      made.on?.('double-click', showWindow);
      tray = made;
      reason = '';
    } catch {
      tray = null;
      reason = 'unavailable';
      log('WARN', 'remote.tray_unavailable');
    }
  }

  // Makes or removes the icon; calls are applied in order. `nextInfo` feeds
  // the menu's status line.
  function sync(next, nextInfo = null) {
    wanted = next === true;
    if (nextInfo && Number.isInteger(nextInfo.connected)) info = { connected: nextInfo.connected };
    work = work.then(async () => {
      if (wanted && !alive()) {
        tray = null;
        await make();
      } else if (!wanted && tray) {
        remove({ restoreWindow: true });
        reason = '';
      } else if (wanted) {
        try { paintMenu(tray); } catch { log('WARN', 'remote.tray_menu_failed'); }
      }
    }).catch(noop);
    return work;
  }

  // Hides the window instead of closing it. False means: close normally.
  function hideWindow(win) {
    if (!wanted || !alive() || !usable(win) || typeof win.hide !== 'function') return false;
    try {
      win.hide();
      hidden = true;
      return true;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    sync,
    hideWindow,
    // Called by the owner of the "shown once" flag, after a hide.
    notifyHidden: () => { try { notifyHidden(); } catch { log('WARN', 'remote.tray_notice_failed'); } },
    status: () => ({ active: alive(), reason }),
    // Quit: the icon goes and the window is left alone.
    dispose: () => { wanted = false; remove({ restoreWindow: false }); },
  });
}

// The Electron pieces. A packaged Windows or macOS build has no icon file on
// disk, so the icon is read from the executable.
function createElectronRemoteTray({ iconPath = null, getMainWindow, log, onPause } = {}) {
  const { Tray, Menu, Notification, app, nativeImage } = require('electron');
  const { t } = require('../i18n-main');
  return createRemoteTray({
    onPause,
    labels: ({ connected }) => ({
      open: t('remoteTray.open', 'Open Jenny'),
      status: connected > 0
        ? t('remoteTray.connected', 'Remote Control: phones connected: {count}', { count: connected })
        : t('remoteTray.idle', 'Remote Control: no phone connected'),
      pause: t('remoteTray.pause', 'Pause Remote Control'),
      quit: t('remoteTray.quit', 'Quit Jenny'),
    }),
    notifyHidden: () => {
      if (!Notification || (typeof Notification.isSupported === 'function' && !Notification.isSupported())) return;
      new Notification({
        title: t('remoteTray.hidden.title', 'Jenny is still running'),
        body: t('remoteTray.hidden.body', 'Your phone can still reach it. To stop Jenny, right-click its icon beside the clock and choose Quit Jenny.'),
      }).show();
    },
    createTray: (icon) => new Tray(icon),
    buildMenu: (template) => Menu.buildFromTemplate(template),
    loadIcon: async () => {
      const image = iconPath ? nativeImage.createFromPath(iconPath) : await app.getFileIcon(process.execPath);
      if (!image || image.isEmpty()) throw new Error('no_icon');
      return image;
    },
    getMainWindow,
    tooltip: app.getName(),
    log,
  });
}

module.exports = { createRemoteTray, createElectronRemoteTray };
