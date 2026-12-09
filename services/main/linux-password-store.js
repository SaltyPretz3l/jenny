'use strict';

// Electron picks the Linux keyring from the desktop's name. On a desktop it does
// not know (labwc, sway, i3, a bare window manager) it falls back to the
// unprotected basic_text store even while a Secret Service keyring is running,
// and Jenny refuses basic_text, so nothing could be saved there (row 217,
// finding 7). On those desktops select the Secret Service backend, which
// GNOME Keyring, KeePassXC and KWallet 6 all provide.
//
// A switch the person passed always wins. KDE keeps Electron's own choice
// (KWallet). With no Secret Service running the backend reports encryption
// unavailable and Jenny still saves nothing: probed on Electron 45 with a bus
// that has no secret service and with no bus at all, 2026-12-06, no hang.

const PASSWORD_STORE_SWITCH = 'password-store';
const SECRET_SERVICE_BACKEND = 'gnome-libsecret';

function isKdeDesktop(env) {
  const names = String(env.XDG_CURRENT_DESKTOP || '').toLowerCase().split(':');
  if (names.includes('kde')) return true;
  if (String(env.KDE_FULL_SESSION || '').trim()) return true;
  return /kde|plasma/iu.test(String(env.DESKTOP_SESSION || ''));
}

/** The backend to select, or null when Electron's own choice stands. */
function resolveLinuxPasswordStore({ platform, env = {}, hasSwitch = false } = {}) {
  if (platform !== 'linux' || hasSwitch || isKdeDesktop(env)) return null;
  return SECRET_SERVICE_BACKEND;
}

/** Call before the app is ready. Returns the backend it selected, or null. */
function applyLinuxPasswordStore({ app, platform = process.platform, env = process.env }) {
  const backend = resolveLinuxPasswordStore({
    platform, env, hasSwitch: app.commandLine.hasSwitch(PASSWORD_STORE_SWITCH),
  });
  if (backend) app.commandLine.appendSwitch(PASSWORD_STORE_SWITCH, backend);
  return backend;
}

module.exports = {
  PASSWORD_STORE_SWITCH,
  SECRET_SERVICE_BACKEND,
  applyLinuxPasswordStore,
  resolveLinuxPasswordStore,
};
