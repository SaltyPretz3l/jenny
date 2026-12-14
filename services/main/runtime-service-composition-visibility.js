'use strict';

// The window-visibility pause hook. main.js hands the window's hide / minimise /
// show / restore signal (main-window-composition) to the hook it builds before
// the window exists; services built after the window subscribe to it, so the
// signal never depends on a service that is not there yet.
function createWindowVisibilityHook() {
  let visible = true;
  const listeners = new Set();
  return {
    setVisible(next) {
      const nextVisible = next !== false;
      if (nextVisible === visible) return;
      visible = nextVisible;
      for (const listener of [...listeners]) {
        try {
          listener(visible);
        } catch (_error) {
          // One subscriber failing never blocks the others.
        }
      }
    },
    isVisible: () => visible,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// Pauses the stats monitor while the window is hidden or minimised and resumes
// it with one immediate tick so the title-bar read-out catches up. start() and
// stop() keep their meaning: a stopped monitor stays stopped whatever the
// window does, and a start while hidden waits for the window to come back.
function createStatsVisibilityPause(monitor, onVisibilityChange = null) {
  const startTimer = monitor.start.bind(monitor);
  const stopTimer = monitor.stop.bind(monitor);
  let running = false;
  let visible = true;
  monitor.start = () => {
    running = true;
    if (visible) startTimer();
  };
  monitor.stop = () => {
    running = false;
    stopTimer();
  };
  return {
    setVisible(next) {
      const nextVisible = next !== false;
      if (nextVisible === visible) return;
      visible = nextVisible;
      try { onVisibilityChange?.(visible); } catch (_error) { /* the skills watchers follow; never blocks this pause */ }
      if (!running) return;
      if (!visible) {
        stopTimer();
        return;
      }
      startTimer();
      monitor.emit('stats', monitor.sample());
    },
    isVisible: () => visible,
  };
}

module.exports = { createStatsVisibilityPause, createWindowVisibilityHook };
