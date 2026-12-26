'use strict';

// Keeps the PC from sleeping while Remote Control runs (row 277), so a phone does not lose it. Off unless the owner
// chose otherwise: `plugged_in` holds only on mains power, `always` on battery too. The screen may still turn off,
// and closing a laptop's lid or choosing Sleep still sleeps: Electron's `prevent-app-suspension` stops only the
// idle timer. Nothing is held while Remote Control is off, held by Force local, or closing.
const HOLD = 'prevent-app-suspension';
// Electron documents `on-battery` for macOS only and `on-ac` for macOS and Windows, so the source is also asked.
const POWER_CHECK_MS = 60 * 1000;

function createRemoteKeepAwake({
  powerSaveBlocker, powerMonitor = null, log = () => {}, setTimer = setInterval, clearTimer = clearInterval,
} = {}) {
  let id = null;
  let running = false;
  let mode = 'off';
  let timer = null;

  function onBattery() {
    try {
      return typeof powerMonitor?.isOnBatteryPower === 'function' ? powerMonitor.isOnBatteryPower() === true : powerMonitor?.onBatteryPower === true;
    } catch {
      return true; // unknown power: `plugged_in` holds nothing
    }
  }

  function apply() {
    const wanted = running && (mode === 'always' || (mode === 'plugged_in' && !onBattery()));
    try {
      if (wanted && id === null) id = powerSaveBlocker.start(HOLD);
      else if (!wanted && id !== null) {
        const held = id;
        id = null;
        powerSaveBlocker.stop(held);
      }
    } catch {
      log('WARN', 'remote.keep_awake_failed');
    }
  }

  // The power source matters only to `plugged_in`, so it is listened to only then.
  function watch() {
    const wanted = running && mode === 'plugged_in';
    if (wanted === (timer !== null)) return;
    if (wanted) {
      timer = setTimer(apply, POWER_CHECK_MS);
      timer?.unref?.();
    } else {
      clearTimer(timer);
      timer = null;
    }
    for (const event of ['on-ac', 'on-battery']) powerMonitor?.[wanted ? 'on' : 'off']?.(event, apply);
  }

  function sync(snapshot) {
    running = snapshot?.phase === 'running';
    mode = snapshot?.settings?.keep_awake || 'off';
    watch();
    apply();
  }

  return Object.freeze({ sync, dispose: () => sync(null) });
}

module.exports = { createRemoteKeepAwake };
