'use strict';

// Force local (E64) hold for Desktop Remote Control (row 229), after the
// pattern in services/team/force-local-hold.js.
//
// - `held()` is the synchronous admission answer: it flips the moment a change
//   is seen, before any socket is closed, and fails closed (a mode that cannot
//   be read counts as Force local on).
// - `changed()` serializes the slow part: `hold()` closes every listener,
//   stream and push call; `release()` starts Remote Control again if the owner
//   had it on. A change that arrives while one is running is applied after it,
//   and only the latest state is acted on.
// What to bring back is the caller's business; nothing about a hold is stored.

const OFF = 'disabled';

function forceLocalOn(readMode) {
  if (typeof readMode !== 'function') return true;
  try { return readMode() !== OFF; } catch { return true; }
}

function createRemoteForceLocal({ readMode, hold, release, onError } = {}) {
  if (typeof hold !== 'function' || typeof release !== 'function') {
    throw new TypeError('remote force-local needs hold and release');
  }
  let wanted = forceLocalOn(readMode);
  // Nothing is running when the controller is made, so there is nothing to hold or bring back yet.
  let applied = wanted;
  let running = null;
  let disposed = false;

  function report(phase, error) {
    if (typeof onError !== 'function') return;
    try { onError(phase, error); } catch { /* reporting never breaks the hold */ }
  }

  async function settle() {
    while (!disposed && applied !== wanted) {
      const target = wanted;
      try {
        if (target) await hold();
        else await release();
      } catch (error) {
        report(target ? 'hold' : 'release', error);
      }
      // A failed release leaves Remote Control stopped, which is the safe side;
      // a failed hold has still denied admission through held().
      applied = target;
    }
  }

  function changed() {
    wanted = disposed ? true : forceLocalOn(readMode);
    if (!running) {
      running = settle().finally(() => { running = null; });
    }
    return running;
  }

  return Object.freeze({
    // True while Force local is on, or after dispose.
    held: () => disposed || wanted || forceLocalOn(readMode),
    changed,
    idle: () => running || Promise.resolve(),
    dispose: () => { disposed = true; wanted = true; },
  });
}

module.exports = { createRemoteForceLocal, forceLocalOn };
