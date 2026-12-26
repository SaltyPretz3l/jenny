/* renderer/chat/renderer-turn-words-clock.js -- one clock for the words of a running turn (row 206 C5).
 * The steps heading, the last run line and the steady line change their words as a turn runs. Most
 * step events reach the screen through a full render of the turn, a few through the patch lane; a
 * limit in one lane alone would be bypassed by the other. Both lanes ask this clock which words to
 * print. A slot (one per row, in a scope of one chat's running turn) shows new words at most once
 * per hold; words that arrive inside the hold wait, and when the hold ends the clock hands them to
 * its listeners, which write them to the row. A boundary (a note starting, a card arriving, the
 * answer starting, the end of the turn) passes `immediate` and prints at once. A row added at the
 * end is a slot's first words, so it is never delayed. Holds nothing but the last words per slot. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTurnWordsClock = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // The heading and the last run line repaint at most once a second; the steady line keeps its words 600 ms.
  const HEADING_HOLD_MS = 1000;
  const STEADY_HOLD_MS = 600;
  // A thinking sentence followed by another stays up at reading pace (owner pick D1 A, 2026-12-08).
  const STEADY_THINKING_HOLD_MIN_MS = 1800;
  const STEADY_THINKING_HOLD_MAX_MS = 3500;
  const STEADY_THINKING_MS_PER_CHAR = 40;
  const SCOPE_SEPARATOR = '|';

  // How long a thinking sentence stays on the steady line before the newest replaces it.
  function readingHoldMs(text) {
    const length = String(text == null ? '' : text).length;
    return Math.min(STEADY_THINKING_HOLD_MAX_MS, Math.max(STEADY_THINKING_HOLD_MIN_MS, length * STEADY_THINKING_MS_PER_CHAR));
  }

  function scopeKey(sessionId, turnId) {
    const session = String(sessionId == null ? '' : sessionId).trim();
    const turn = String(turnId == null ? '' : turnId).trim();
    return session && turn ? `${session}${SCOPE_SEPARATOR}${turn}` : '';
  }

  function createTurnWordsClock(options = {}) {
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const setTimeoutFn = options.setTimeoutFn || (typeof setTimeout === 'function' ? setTimeout : null);
    const clearTimeoutFn = options.clearTimeoutFn || (typeof clearTimeout === 'function' ? clearTimeout : null);
    const scopes = new Map(); // scope -> Map(slot -> { key, value, shownAt, pending, timer })
    const listeners = new Set();
    if (typeof options.onDue === 'function') listeners.add(options.onDue);

    function cancelTimer(entry) {
      if (entry.timer != null && clearTimeoutFn) clearTimeoutFn(entry.timer);
      entry.timer = null;
    }

    function show(entry, key, value) {
      cancelTimer(entry);
      entry.key = key;
      entry.value = value;
      entry.shownAt = Number(now());
      entry.pending = null;
    }

    function notify(scope, slot, value) {
      for (const listener of [...listeners]) {
        try { listener(scope, slot, value); } catch (_error) { /* a row that has gone is not this clock's concern */ }
      }
    }

    function release(scope, slot) {
      const entry = scopes.get(scope)?.get(slot);
      if (!entry) return;
      entry.timer = null;
      const pending = entry.pending;
      if (!pending) return;
      show(entry, pending.key, pending.value);
      notify(scope, slot, entry.value);
    }

    /**
     * The words to print now for one slot. `key` identifies the words (a string); `value` is what
     * the caller prints for them. Returns `value`, or the value last shown while the hold runs.
     */
    function resolve(scope, slot, key, value, resolveOptions = {}) {
      if (!scope || !slot) return value;
      const holdMs = Number.isFinite(resolveOptions.holdMs) ? Math.max(0, resolveOptions.holdMs) : HEADING_HOLD_MS;
      let slots = scopes.get(scope);
      if (!slots) {
        slots = new Map();
        scopes.set(scope, slots);
      }
      const entry = slots.get(slot);
      if (!entry) {
        slots.set(slot, { key, value, shownAt: Number(now()), pending: null, timer: null });
        return value;
      }
      if (key === entry.key) {
        // The words on screen are the words again: nothing waits any more.
        cancelTimer(entry);
        entry.pending = null;
        entry.value = value;
        return value;
      }
      const waited = Number(now()) - entry.shownAt;
      if (resolveOptions.immediate === true || waited >= holdMs || !setTimeoutFn) {
        show(entry, key, value);
        return value;
      }
      entry.pending = { key, value };
      // The waiting words decide the hold: a step after a reading-pace sentence moves the timer earlier,
      // a sentence that replaces a waiting step moves it back to reading pace.
      const dueAt = entry.shownAt + holdMs;
      if (entry.timer == null || dueAt !== entry.dueAt) {
        cancelTimer(entry);
        entry.dueAt = dueAt;
        entry.timer = setTimeoutFn(() => release(scope, slot), Math.max(0, holdMs - waited));
        entry.timer?.unref?.();
      }
      return entry.value;
    }

    function forget(scope) {
      const slots = scopes.get(scope);
      if (!slots) return;
      for (const entry of slots.values()) cancelTimer(entry);
      scopes.delete(scope);
    }

    // The turn ended or was stopped: its words are no longer held and nothing is owed.
    function clear(scope) {
      forget(scope);
    }

    // The chat was switched away from or closed: every running turn of that chat.
    function clearSession(sessionId) {
      const prefix = `${String(sessionId == null ? '' : sessionId).trim()}${SCOPE_SEPARATOR}`;
      if (prefix === SCOPE_SEPARATOR) return;
      for (const scope of [...scopes.keys()]) {
        if (scope.startsWith(prefix)) forget(scope);
      }
    }

    function reset() {
      for (const scope of [...scopes.keys()]) forget(scope);
    }

    function subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function dispose() {
      reset();
      listeners.clear();
    }

    return {
      resolve, clear, clearSession, reset, subscribe, dispose,
      peek: (scope, slot) => scopes.get(scope)?.get(slot) || null,
      size: () => scopes.size,
    };
  }

  // The app's one clock (real timers). Tests build their own with createTurnWordsClock. A change that
  // comes due goes to the lane that writes rows in place (renderer-stream-tool-patch-utils.js).
  let sharedClock = null;
  function getSharedClock() {
    if (!sharedClock) {
      sharedClock = createTurnWordsClock({
        onDue: (scope, slot) => globalThis.rendererStreamToolPatchUtils?.writeDueWords?.(scope, slot),
      });
    }
    return sharedClock;
  }

  // The renderer is going away: no timer and no held words outlive it.
  function disposeSharedClock() {
    if (sharedClock) sharedClock.dispose();
    sharedClock = null;
  }

  // One row builder draws one pane. When the chat it draws changes, the chat it left has no rows on
  // that pane's screen: its held words and timers go (a pane still showing that chat starts afresh).
  function noteBuilderSession(memo, sessionId, clock) {
    const next = String(sessionId == null ? '' : sessionId).trim();
    if (!memo || !next || memo.sessionId === next) return;
    const left = memo.sessionId;
    memo.sessionId = next;
    if (left) (clock || sharedClock)?.clearSession(left);
  }

  // The parts of a heading's or a run line's summary that are its words. Its state, its clock and
  // whether it is drawn are not held.
  const RUN_WORD_FIELDS = ['sentence', 'lines', 'failedCount', 'notRun', 'notRunTools', 'notRunCount', 'thoughtCount'];

  /**
   * A heading's or a run line's summary with the words the clock allows now.
   * hold: { scope, slot, immediate, clock }; without a scope the summary passes through.
   */
  function holdRunWords(model, hold) {
    if (!model || !hold || !hold.scope || !hold.slot) return model;
    const words = {};
    for (const field of RUN_WORD_FIELDS) words[field] = model[field];
    const shown = (hold.clock || getSharedClock()).resolve(hold.scope, hold.slot, JSON.stringify(words), words, {
      holdMs: HEADING_HOLD_MS, immediate: hold.immediate === true,
    });
    return shown === words ? model : { ...model, ...shown };
  }

  const WAITING_STATES = new Set(['awaiting_approval', 'pending_approval', 'pending_user_input']);
  const rowKind = (row) => String(row && row.kind || '').trim();
  const rowState = (row) => String(row && row.payload && row.payload.state || '').trim();

  /**
   * The full render's hold for one turn: its scope, and whether this render is a boundary that
   * prints at once (a card is waiting; a note or the answer is streaming at the end). A turn that
   * is not running has no hold, and what was held for it is dropped.
   * entries: the row list's [{ row, markup }]; options: the row list's render options.
   */
  function describeTurnHold(entries, options, clock) {
    const source = options || {};
    const scope = scopeKey(source.sessionId, source.turnId);
    if (!scope) return null;
    if (source.turnLive !== true) {
      (clock || getSharedClock()).clear(scope);
      return null;
    }
    const list = Array.isArray(entries) ? entries : [];
    const last = list[list.length - 1];
    const textStreaming = Boolean(last) && rowKind(last.row) === 'assistant_text'
      && /^[^>]*data-streaming-row="true"/.test(String(last.markup || ''));
    const cardWaiting = list.some((entry) => {
      const kind = rowKind(entry && entry.row);
      if (kind === 'approval_gap') return rowState(entry.row) !== 'resolved';
      return (kind === 'tool_call' || kind === 'tool_step') && WAITING_STATES.has(rowState(entry.row));
    });
    return { scope, immediate: textStreaming || cardWaiting, ...(clock ? { clock } : {}) };
  }

  /**
   * The patch lane's hold, read from the turn's rows in the document: the scope the full render
   * stamped on the heading, and the same boundaries. Null when the turn is not held.
   */
  function describeListHold(list, heading, waiting, clock) {
    const scope = heading && typeof heading.getAttribute === 'function' ? heading.getAttribute('data-ledger-scope') || '' : '';
    if (!scope || !list) return null;
    const rows = Array.from(list.children || []).filter((node) => node.getAttribute('data-row-kind') !== 'now_line');
    const last = rows[rows.length - 1];
    const textStreaming = Boolean(last) && last.getAttribute('data-row-kind') === 'assistant_text'
      && last.getAttribute('data-streaming-row') === 'true';
    return { scope, immediate: waiting === true || textStreaming, ...(clock ? { clock } : {}) };
  }

  return {
    createTurnWordsClock, getSharedClock, disposeSharedClock, scopeKey, holdRunWords, describeTurnHold, describeListHold, noteBuilderSession,
    HEADING_HOLD_MS, STEADY_HOLD_MS, STEADY_THINKING_HOLD_MIN_MS, STEADY_THINKING_HOLD_MAX_MS, readingHoldMs,
  };
});
