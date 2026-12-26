'use strict';

// The phone page's in-memory state (row 229, phone C2 + v1.1 appearance prefs).
// Chats, replies, diffs and file names live here and nowhere else: nothing but the five UI
// preferences below (R12) is ever written to the phone's storage.
const { applyPalette, isThemeId } = require('./remote-palette');

const PREF_OPEN_ON = 'jenny.remote.openOn';
const PREF_LAST_STOP = 'jenny.remote.lastStop';
const PREF_THEME = 'jenny.remote.theme';
const PREF_TEXT_SIZE = 'jenny.remote.textSize';
// The theme Desktop last showed, so the next start has no flash before it is heard from.
const PREF_PC_THEME = 'jenny.remote.pcTheme';
const STOPS = Object.freeze(['chats', 'team', 'settings']);
const OPEN_ON_VALUES = Object.freeze(['last', ...STOPS]);
const THEME_VALUES = Object.freeze(['pc', 'system', 'dark', 'light']);
const TEXT_SIZE_VALUES = Object.freeze(['compact', 'default', 'large']);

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

// Desktop's theme as it was told, or null when it is not a theme this page knows.
function knownAppearance(value) {
  if (!value || typeof value !== 'object' || !isThemeId(value.palette_id)) return null;
  return { palette_id: value.palette_id, follow_system: value.follow_system === true };
}

function systemPalette(doc) {
  const win = doc && doc.defaultView;
  const light = Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-color-scheme: light)').matches);
  return light ? 'chalk' : 'slate';
}

// `pc` is Desktop's { palette_id, follow_system }; with none, or one that follows its own system, 'pc' is System.
function resolvePalette(theme, doc, pc = null) {
  if (theme === 'light') return 'chalk';
  if (theme === 'dark') return 'slate';
  const told = theme === 'pc' ? knownAppearance(pc) : null;
  return told && !told.follow_system ? told.palette_id : systemPalette(doc);
}

function applyAppearance(doc, { theme = 'pc', textSize = 'default', pc = null } = {}) {
  if (!doc || !doc.documentElement) return;
  applyPalette(doc, resolvePalette(theme, doc, pc), systemPalette(doc));
  if (textSize === 'compact' || textSize === 'large') doc.documentElement.setAttribute('data-rp-size', textSize);
  else doc.documentElement.removeAttribute('data-rp-size');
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
    // This phone's Full control as the PC last said it (remote-full.js), or null before it was asked.
    full: null,
  };
}

// The newest page of chats, joined to the earlier ones already loaded, so a refresh never takes them away. The next
// page is asked for from the last row there is. `fresh` starts over: after a gap, a chat may have gone unheard.
function joinSessions({ sessions, sessionsNextCursor }, data, fresh) {
  const page = data.sessions || [];
  const cursor = typeof data.next_cursor === 'string' && data.next_cursor ? data.next_cursor : null;
  const at = cursor && !fresh ? sessions.findIndex((row) => row.session_id === cursor) : -1;
  const known = new Set(page.map((row) => row.session_id));
  const earlier = at >= 0 ? sessions.slice(at + 1).filter((row) => !known.has(row.session_id)) : [];
  if (!earlier.length) return { sessions: page, sessionsNextCursor: cursor };
  return { sessions: page.concat(earlier), sessionsNextCursor: sessionsNextCursor && earlier.at(-1).session_id };
}

// Reads that never overlap: one asked for while another is on its way runs once after it.
function oneAtATime(read, wanted) {
  let reading = false;
  let again = false;
  return async function request() {
    if (!wanted()) return;
    if (reading) { again = true; return; }
    reading = true;
    try {
      do { again = false; await read(); } while (again && wanted());
    } finally { reading = false; }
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
    return THEME_VALUES.includes(value) ? value : 'pc';
  }

  // The theme Desktop shows, and while it has not been heard from, the one it showed last.
  function pcAppearance() {
    const told = current.bootstrap && current.bootstrap.appearance;
    if (!told) {
      try {
        return knownAppearance(JSON.parse(read(PREF_PC_THEME)));
      } catch {
        return null;
      }
    }
    const known = knownAppearance(told);
    const text = known ? JSON.stringify(known) : '';
    if (known && read(PREF_PC_THEME) !== text) write(PREF_PC_THEME, text);
    return known;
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
    pcAppearance,
    setOpenOn: (value) => { if (OPEN_ON_VALUES.includes(value)) write(PREF_OPEN_ON, value); },
    setLastStop: (value) => { if (STOPS.includes(value)) write(PREF_LAST_STOP, value); },
    setTheme: (value) => { if (THEME_VALUES.includes(value)) { write(PREF_THEME, value); notify(); } },
    setTextSize: (value) => { if (TEXT_SIZE_VALUES.includes(value)) { write(PREF_TEXT_SIZE, value); notify(); } },
  });
}

module.exports = {
  createRemoteState,
  oneAtATime,
  joinSessions,
  openingStop,
  applyAppearance,
  resolvePalette,
  PREF_OPEN_ON,
  PREF_LAST_STOP,
  PREF_THEME,
  PREF_TEXT_SIZE,
  PREF_PC_THEME,
  STOPS,
  OPEN_ON_VALUES,
  THEME_VALUES,
  TEXT_SIZE_VALUES,
  defaultStorage,
};
