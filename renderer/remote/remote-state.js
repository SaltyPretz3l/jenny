'use strict';

// The phone page's in-memory state (row 229, phone C2 + v1.1 appearance prefs).
// Chats, replies, diffs and file names live here and nowhere else: nothing but the four UI
// preferences below (R12) is ever written to the phone's storage.
const PREF_OPEN_ON = 'jenny.remote.openOn';
const PREF_LAST_STOP = 'jenny.remote.lastStop';
const PREF_THEME = 'jenny.remote.theme';
const PREF_TEXT_SIZE = 'jenny.remote.textSize';
const STOPS = Object.freeze(['chats', 'team', 'settings']);
const OPEN_ON_VALUES = Object.freeze(['last', ...STOPS]);
const THEME_VALUES = Object.freeze(['system', 'dark', 'light']);
const TEXT_SIZE_VALUES = Object.freeze(['compact', 'default', 'large']);
const THEME_COLORS = Object.freeze({ slate: '#15181c', chalk: '#f3f5f7' });

function defaultStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

// The stop Jenny opens on. A stop that is not available (Team without a team) falls back to Chats.
function openingStop({ openOn, lastStop, available }) {
  const stops = Array.isArray(available) ? available : ['chats'];
  const wanted = openOn === 'last' ? lastStop : openOn;
  return STOPS.includes(wanted) && stops.includes(wanted) ? wanted : 'chats';
}

function resolvePalette(theme, doc) {
  if (theme === 'light') return 'chalk';
  if (theme === 'dark') return 'slate';
  const win = doc && doc.defaultView;
  const light = Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: light)').matches);
  return light ? 'chalk' : 'slate';
}

function applyAppearance(doc, { theme = 'system', textSize = 'default' } = {}) {
  if (!doc || !doc.documentElement) return;
  const palette = resolvePalette(theme, doc);
  doc.documentElement.setAttribute('data-palette', palette);
  if (textSize === 'compact' || textSize === 'large') doc.documentElement.setAttribute('data-rp-size', textSize);
  else doc.documentElement.removeAttribute('data-rp-size');
  const meta = typeof doc.querySelector === 'function' ? doc.querySelector('meta[name="theme-color"]') : null;
  if (meta) meta.setAttribute('content', THEME_COLORS[palette]);
}

function initialState() {
  return {
    // boot, pair or ready
    phase: 'boot',
    session: null,
    bootstrap: null,
    sessions: [],
    sessionsNextCursor: null,
    sessionsLoaded: false,
    inbox: [],
    inboxLoaded: false,
    // open or reconnecting
    connection: 'open',
    // One line shown on the Chats list, or an empty string.
    notice: '',
  };
}

function createRemoteState({ storage } = {}) {
  const store = storage === undefined ? defaultStorage() : storage;
  const listeners = new Set();
  let current = initialState();

  function read(key) {
    try {
      return store ? store.getItem(key) : null;
    } catch {
      return null;
    }
  }

  function write(key, value) {
    try {
      if (store) store.setItem(key, value);
    } catch {
      // A phone that refuses storage simply does not remember.
    }
  }

  function notify() {
    for (const listener of [...listeners]) listener(current);
  }

  function set(patch) {
    current = { ...current, ...patch };
    notify();
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function openOn() {
    const value = read(PREF_OPEN_ON);
    return OPEN_ON_VALUES.includes(value) ? value : 'last';
  }

  function lastStop() {
    const value = read(PREF_LAST_STOP);
    return STOPS.includes(value) ? value : '';
  }

  function theme() {
    const value = read(PREF_THEME);
    return THEME_VALUES.includes(value) ? value : 'system';
  }

  function textSize() {
    const value = read(PREF_TEXT_SIZE);
    return TEXT_SIZE_VALUES.includes(value) ? value : 'default';
  }

  return Object.freeze({
    get: () => current,
    set,
    subscribe,
    reset: () => { current = initialState(); notify(); },
    openOn,
    lastStop,
    theme,
    textSize,
    setOpenOn: (value) => { if (OPEN_ON_VALUES.includes(value)) write(PREF_OPEN_ON, value); },
    setLastStop: (value) => { if (STOPS.includes(value)) write(PREF_LAST_STOP, value); },
    setTheme: (value) => { if (THEME_VALUES.includes(value)) { write(PREF_THEME, value); notify(); } },
    setTextSize: (value) => { if (TEXT_SIZE_VALUES.includes(value)) { write(PREF_TEXT_SIZE, value); notify(); } },
  });
}

module.exports = {
  createRemoteState,
  openingStop,
  applyAppearance,
  resolvePalette,
  PREF_OPEN_ON,
  PREF_LAST_STOP,
  PREF_THEME,
  PREF_TEXT_SIZE,
  STOPS,
  OPEN_ON_VALUES,
  THEME_VALUES,
  TEXT_SIZE_VALUES,
};
