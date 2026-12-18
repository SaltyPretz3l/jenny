'use strict';

// Bounded span timer for the post-window startup block in main.js (row 203 C2).
// Records inclusive duration of the navigation-commit block, each named child
// step inside it, the navigation-commit wait, and any unattributed gap so
// startup logs attribute post-window time to specific stages without logging
// paths, content, or identifiers.

function createStartupSpanRecorder({ now = () => performance.now() } = {}) {
  let windowCreatedAt = null;
  let commitStartedAt = null;
  let commitReason = '';
  let navCommitWaitMs = null;
  let totalMs = null;
  const spans = Object.create(null);

  function markWindowCreated() {
    windowCreatedAt = now();
  }

  function startCommitBlock(reason = '') {
    commitStartedAt = now();
    commitReason = String(reason || '').trim().slice(0, 32);
    if (windowCreatedAt !== null) {
      navCommitWaitMs = Math.max(Math.round(commitStartedAt - windowCreatedAt), 0);
    }
  }

  function measure(name, fn) {
    const key = String(name || '').trim().slice(0, 48);
    const startedAt = now();
    try {
      return fn();
    } finally {
      if (key) {
        const elapsed = Math.max(now() - startedAt, 0);
        spans[key] = (spans[key] || 0) + elapsed;
      }
    }
  }

  function finishCommitBlock() {
    if (commitStartedAt !== null) {
      totalMs = Math.max(Math.round(now() - commitStartedAt), 0);
    }
    const roundedSpans = {};
    let attributed = 0;
    for (const [key, value] of Object.entries(spans)) {
      const rounded = Math.round(value);
      roundedSpans[key] = rounded;
      attributed += rounded;
    }
    const unattributedMs = totalMs !== null ? Math.max(totalMs - attributed, 0) : null;
    return {
      ...(navCommitWaitMs !== null ? { navCommitWaitMs } : {}),
      ...(commitReason ? { navCommitReason: commitReason } : {}),
      ...(totalMs !== null ? { postWindowTotalMs: totalMs } : {}),
      ...(unattributedMs !== null ? { unattributedMs } : {}),
      ...roundedSpans,
    };
  }

  return {
    markWindowCreated,
    startCommitBlock,
    measure,
    finishCommitBlock,
  };
}

module.exports = { createStartupSpanRecorder };
