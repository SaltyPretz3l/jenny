'use strict';

// Coalesces a burst of calls into one trailing call after a quiet window. The
// timer is unref'd (it never holds the process open) and `cancel()` drops a
// pending call (shutdown / dispose).
function createTrailingCall(fn, windowMs, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  const cancel = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const call = () => {
    cancel();
    timer = setTimer(() => {
      timer = null;
      fn();
    }, windowMs);
    timer?.unref?.();
  };
  return { call, cancel };
}

module.exports = { createTrailingCall };
