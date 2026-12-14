// Change detection for the user and project skill roots (never the read-only
// packaged bundle). Each root gets one debounced recursive fs.watch. A root that
// cannot be watched (missing folder, a platform without recursive watch, a
// watcher error) is covered by a slow fallback timer that asks the owner to
// re-check and retries the watch. Every timer is unref()ed and non-persistent
// watchers never keep the process alive; pause() and close() release them all.

const fs = require('fs');

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_FALLBACK_MS = 60_000;

function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

function closeQuietly(watcher) {
  try {
    watcher?.close?.();
  } catch (_error) {
    // A watcher that already failed has nothing left to close.
  }
}

function createSkillsWatcher({
  onChange,
  watchImpl = fs.watch,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  fallbackMs = DEFAULT_FALLBACK_MS,
  logger = null,
} = {}) {
  const bound = new Map();
  const failed = new Set();
  let wanted = new Set();
  let debounceTimer = null;
  let fallbackTimer = null;
  let closed = false;

  function log(level, event, details) {
    if (typeof logger === 'function') logger(level, event, details);
  }

  function notify(source) {
    try {
      onChange?.(source);
    } catch (error) {
      log('WARN', 'skills.watch_callback_failed', { message: String(error?.message || error) });
    }
  }

  function schedule() {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = unrefTimer(setTimeout(() => {
      debounceTimer = null;
      notify('watch');
    }, debounceMs));
  }

  function syncFallbackTimer() {
    const needed = !closed && failed.size > 0 && fallbackMs > 0;
    if (needed && !fallbackTimer) {
      fallbackTimer = unrefTimer(setInterval(() => {
        const retry = [...failed];
        failed.clear();
        for (const root of retry) if (wanted.has(root)) bind(root);
        syncFallbackTimer();
        notify('fallback');
      }, fallbackMs));
    } else if (!needed && fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
  }

  function bind(root) {
    let watcher;
    try {
      watcher = watchImpl(root, { recursive: true, persistent: false }, schedule);
    } catch (error) {
      failed.add(root);
      log('INFO', 'skills.watch_unavailable', { path: root, code: String(error?.code || '') });
      return;
    }
    if (typeof watcher?.on === 'function') {
      watcher.on('error', (error) => {
        closeQuietly(watcher);
        if (bound.get(root) === watcher) bound.delete(root);
        failed.add(root);
        log('INFO', 'skills.watch_failed', { path: root, code: String(error?.code || '') });
        syncFallbackTimer();
        schedule();
      });
    }
    bound.set(root, watcher);
  }

  function reset() {
    for (const watcher of bound.values()) closeQuietly(watcher);
    bound.clear();
    failed.clear();
    wanted = new Set();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    if (fallbackTimer) clearInterval(fallbackTimer);
    fallbackTimer = null;
  }

  return {
    // Watch exactly these roots and keep `missingRoots` (folders the last scan
    // did not find) on the fallback timer. A root that already failed is
    // retried by that timer, not on every call.
    update(roots, missingRoots = []) {
      if (closed) return;
      const missing = new Set(missingRoots.filter(Boolean));
      wanted = new Set([...roots.filter(Boolean), ...missing]);
      for (const [root, watcher] of [...bound]) {
        if (wanted.has(root) && !missing.has(root)) continue;
        closeQuietly(watcher);
        bound.delete(root);
      }
      for (const root of [...failed]) if (!wanted.has(root)) failed.delete(root);
      for (const root of missing) failed.add(root);
      for (const root of wanted) if (!bound.has(root) && !failed.has(root)) bind(root);
      syncFallbackTimer();
    },
    // Release every watcher and timer; update() starts them again.
    pause: reset,
    close() {
      closed = true;
      reset();
    },
    snapshot: () => ({
      watched: [...bound.keys()],
      unwatched: [...failed],
      debouncing: debounceTimer !== null,
      fallbackActive: fallbackTimer !== null,
    }),
  };
}

module.exports = { DEFAULT_DEBOUNCE_MS, DEFAULT_FALLBACK_MS, createSkillsWatcher };
