'use strict';

// The phone page's in-memory state (row 229, phone C2). Chats, replies, diffs and file names live here and
// nowhere else: nothing but the two preferences below is ever written to the phone's storage.
const PREF_OPEN_ON = 'jenny.remote.openOn';
const PREF_LAST_STOP = 'jenny.remote.lastStop';
const STOPS = Object.freeze(['chats', 'team', 'settings']);
const OPEN_ON_VALUES = Object.freeze(['last', ...STOPS]);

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

function initialState() {
  return {
    // boot, pair or ready
    phase: 'boot',
    session: null,
    bootstrap: null,
    sessions: [],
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

  function set(patch) {
    current = { ...current, ...patch };
    for (const listener of [...listeners]) listener(current);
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

  return Object.freeze({
    get: () => current,
    set,
    subscribe,
    reset: () => { current = initialState(); for (const listener of [...listeners]) listener(current); },
    openOn,
    lastStop,
    setOpenOn: (value) => { if (OPEN_ON_VALUES.includes(value)) write(PREF_OPEN_ON, value); },
    setLastStop: (value) => { if (STOPS.includes(value)) write(PREF_LAST_STOP, value); },
  });
}

module.exports = {
  createRemoteState, openingStop, PREF_OPEN_ON, PREF_LAST_STOP, STOPS, OPEN_ON_VALUES,
};
