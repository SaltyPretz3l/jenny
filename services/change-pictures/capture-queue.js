'use strict';

/**
 * One capture at a time, newest request wins.
 *
 * Each capture opens hidden windows from a pool of four that the preview and
 * browser tools share, so captures run one after another. A request that has
 * not started yet and is followed by a newer one for the same group (the same
 * turn and size of picture) is dropped without rendering: the newer request
 * covers the same turn's later state, and its own answer replaces this one.
 * A request someone asked to retake (`force`) is never dropped.
 */
function createCaptureQueue() {
  let tail = Promise.resolve();
  // key -> the promise sharing one request's answer.
  const inFlight = new Map();
  // group -> the newest request still waiting for its turn.
  const waiting = new Map();

  // `group` is set for a request that a newer one may replace; `supersededResult`
  // is what the replaced request answers.
  function enqueue(key, task, { group = null, supersededResult = null } = {}) {
    if (inFlight.has(key)) return inFlight.get(key);
    const entry = { key, supersededResult, superseded: false, dropped: null };
    if (group !== null) {
      const older = waiting.get(group);
      if (older) {
        older.superseded = true;
        // Asking for the older request again is a new request, not its dropped answer.
        if (inFlight.get(older.key) === older.tracked) inFlight.delete(older.key);
        older.dropped(older.supersededResult);
      }
      waiting.set(group, entry);
    }
    const step = tail.then(() => {
      if (group !== null && waiting.get(group) === entry) waiting.delete(group);
      return entry.superseded ? entry.supersededResult : task();
    });
    tail = step.catch(() => {});
    const run = new Promise((resolve, reject) => {
      entry.dropped = resolve;
      step.then(resolve, reject);
    });
    const tracked = run.finally(() => {
      if (inFlight.get(key) === tracked) inFlight.delete(key);
    });
    entry.tracked = tracked;
    inFlight.set(key, tracked);
    return tracked;
  }

  return { enqueue };
}

module.exports = { createCaptureQueue };
