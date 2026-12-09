'use strict';

/**
 * Browser Use visual cues (row 227), the main-process half: when the page overlay draws, with which
 * words, and how long a step waits so the owner can follow it. The drawing itself is page-overlay.js.
 *
 * Cues run only while the switch is on, the panel shows the page and the model has it. Otherwise no
 * cue call reaches the page and no step waits a millisecond longer. Under reduced motion cues still
 * draw, statically, and nothing waits. Every cue call is best effort: a page that cannot draw (the PDF
 * viewer, a page mid-replace) answers nothing and the step goes on. Pills carry only the fixed words
 * below and a hostname, never typed text or page text.
 */

const { setTimeout: sleep } = require('node:timers/promises');
const { throwIfAborted, waitForAbortable } = require('../browser-session-input');
const { CUE_LABEL_KEYS, DEFAULT_CUE_LABELS } = require('./service-support');

const BEAT_MS = Object.freeze({ clicking: 70, typing: 60, choosing: 60 });
const MAX_GLIDE_MS = 400; // the page answers 140-240; anything more is not believed
const GLIDE_ANSWER_CAP_MS = 500; // a page this slow to answer gets no glide, and the action goes on
const MAX_FIND_TICKS = 8;
const PARKED_CHECK_MS = 1500;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/** The cues of one step. `view()` is read live: the panel can close in the middle of a step. */
function createStepCues({ reader, view, cursor }) {
  let target = null;
  let pinned = false; // an amber spotlight is up and must come down, whatever the panel does meanwhile

  const call = (op, args) => {
    cursor.shown = true; // something may be on the page now, so a clear has work to do
    return Promise.resolve().then(() => reader.call(op, args)).catch(() => null);
  };
  const remember = (x, y) => {
    if (finite(x) && finite(y)) cursor.last = { x: Math.round(x), y: Math.round(y) };
  };
  const rememberRect = (rect) => remember(rect?.centerX, rect?.centerY);

  // Where the cursor goes next starts from where the last target was, drawn or not, so opening the
  // panel mid-turn shows it gliding from the right place.
  function noteTarget(probe) {
    target = typeof probe?.ref === 'string' ? probe.ref : null;
    rememberRect(probe?.rect);
  }

  // Glides to the element and holds a short beat before the action. Abortable: a Stop or the user
  // taking over cancels the wait, and the action that was to follow never runs.
  async function glide(ref, labelKey, signal) {
    const v = view();
    if (!v.on) return;
    const moving = call('cueMove', { ref, from: cursor.last, label: v.labels[labelKey], tone: 'cyan', ring: true, reducedMotion: !v.motion });
    const answer = await waitForAbortable(Promise.race([moving, sleep(GLIDE_ANSWER_CAP_MS, null, { ref: false })]), signal);
    if (answer?.status !== 'ok') return;
    remember(answer.x, answer.y);
    if (!v.motion) return;
    const glideMs = finite(answer.glideMs) ? Math.min(Math.max(answer.glideMs, 0), MAX_GLIDE_MS) : 0;
    // Checked first, so an abort never leaves a rejected sleep with nobody listening.
    throwIfAborted(signal);
    await waitForAbortable(sleep(glideMs + (BEAT_MS[labelKey] || 0), undefined, { signal }), signal);
  }

  // The cue argument a reader op draws with, in the same call that acts, to spread into its arguments.
  // Nothing while cues are off, so the reader sees exactly the old arguments.
  function tag(labelKey) {
    const v = view();
    if (!v.on) return {};
    cursor.shown = true;
    return { cue: { label: v.labels[labelKey], tone: 'cyan', reducedMotion: !v.motion } };
  }

  function scrollArgs(direction) {
    const v = view();
    if (!v.on) return {};
    const label = v.labels[direction === 'up' ? 'scrollingUp' : 'scrollingDown'];
    cursor.shown = true;
    return { smooth: v.motion, cue: { label, direction, reducedMotion: !v.motion } };
  }

  function fire(kind, fields = {}) {
    const v = view();
    if (!v.on) return;
    const label = typeof fields.labelKey === 'string' ? v.labels[fields.labelKey] : undefined;
    const { labelKey: _labelKey, host, ...rest } = fields;
    const args = { kind, reducedMotion: !v.motion, ...rest };
    if (label !== undefined) args.label = host ? label.split('{host}').join(host) : label;
    void call('cueAction', args);
  }

  // The amber spotlight while a step waits for the user's answer: on the element when there is one,
  // otherwise a pill naming the site a navigate wants to open.
  function asking(on, host = '') {
    const v = view();
    if (!on) {
      if (pinned) void call('cueAction', { kind: 'askEnd', reducedMotion: !v.motion });
      pinned = false;
      return;
    }
    if (!v.on) return;
    pinned = true;
    const waiting = v.labels.waitingForApproval;
    if (target) {
      void call('cueMove', { ref: target, from: cursor.last, label: waiting, tone: 'amber', ring: true, reducedMotion: !v.motion })
        .then((answer) => { if (answer?.status === 'ok') remember(answer.x, answer.y); });
      return;
    }
    void call('cueAction', { kind: 'askPage', label: host ? `${waiting} · ${host}` : waiting, reducedMotion: !v.motion });
  }

  const findRefs = (matches) => (Array.isArray(matches) ? matches : [])
    .map((match) => match?.ref).filter((ref) => typeof ref === 'string' && ref).slice(0, MAX_FIND_TICKS);

  return { noteTarget, glide, tag, scrollArgs, fire, verified: rememberRect, asking, findRefs };
}

const OFF_VIEW = Object.freeze({ on: false, motion: false, labels: DEFAULT_CUE_LABELS });

/** Step cues that draw nothing, for an action layer built without them. A fresh one each time: they keep state. */
const offCues = () => createStepCues({ reader: null, view: () => OFF_VIEW, cursor: {} });

/**
 * The service's side: the switch, the renderer's words and reduced motion, each page's last cursor
 * spot, and the parked cursor that fades once the turn that drove the page has ended.
 */
function createCueDirector({
  getEnabled = null, persistEnabled = null, runningTurn, readerFor, isCurrent, setTimer = setTimeout, clearTimer = clearTimeout, logger = null,
}) {
  let enabledHere = true;
  let unsaved = null; // the switch as set, while the store failed to keep it
  let reducedMotion = false;
  let labels = DEFAULT_CUE_LABELS;

  const warn = (event) => { try { logger?.('WARN', event, {}); } catch (_error) { /* logging never breaks a cue */ } };

  function enabled() {
    if (unsaved !== null || typeof getEnabled !== 'function') return unsaved ?? enabledHere;
    try {
      return getEnabled() !== false;
    } catch (_error) {
      return enabledHere;
    }
  }

  const cueState = (entry) => {
    if (!entry.cue) entry.cue = { last: null, timer: null, shown: false };
    return entry.cue;
  };

  const view = (entry) => () => {
    const on = enabled() && entry.panelBounds !== null && entry.mode === 'model';
    return { on, motion: on && !reducedMotion, labels };
  };

  function stopWatch(entry) {
    const state = cueState(entry);
    if (state.timer !== null) clearTimer(state.timer);
    state.timer = null;
  }

  function send(entry, op, args) {
    try {
      void Promise.resolve(readerFor(entry).call(op, args)).catch(() => null);
    } catch (_error) {
      warn('browser_use.cue_failed');
    }
  }

  // Free when nothing was drawn since the last clear: the user's own clicks come through here.
  function clear(entry, immediate) {
    stopWatch(entry);
    const state = cueState(entry);
    if (!state.shown || !isCurrent(entry)) return;
    state.shown = false;
    send(entry, 'cueClear', { immediate: immediate === true });
  }

  // Parked while the turn goes on; the browser has no turn-end event, so the turn is looked up.
  function watchTurn(entry) {
    const state = cueState(entry);
    stopWatch(entry);
    state.timer = setTimer(() => {
      state.timer = null;
      if (!isCurrent(entry) || entry.current) return;
      const turn = runningTurn(entry.sessionId);
      if (!turn || turn !== entry.turnKey || entry.mode !== 'model') {
        clear(entry, false);
        return;
      }
      watchTurn(entry);
    }, PARKED_CHECK_MS);
    state.timer?.unref?.();
  }

  function forStep(entry, reader) {
    stopWatch(entry);
    return createStepCues({ reader, view: view(entry), cursor: cueState(entry) });
  }

  function afterStep(entry) {
    if (!isCurrent(entry) || entry.current) return;
    const state = cueState(entry);
    const v = view(entry)();
    if (v.on) {
      state.shown = true;
      send(entry, 'cueIdle', { label: labels.jenny, at: state.last, reducedMotion: !v.motion });
    }
    // Drawn earlier and hidden now: still faded when the turn ends, so reopening the panel shows no stale cursor.
    if (state.shown) watchTurn(entry);
  }

  // A crashed or replaced page starts with no cursor.
  function forget(entry) {
    stopWatch(entry);
    cueState(entry).last = null;
  }

  function configure({ reducedMotion: reduced, cueLabels } = {}) {
    if (typeof reduced === 'boolean') reducedMotion = reduced;
    if (cueLabels && typeof cueLabels === 'object') {
      const next = {};
      for (const key of CUE_LABEL_KEYS) next[key] = typeof cueLabels[key] === 'string' && cueLabels[key] ? cueLabels[key] : DEFAULT_CUE_LABELS[key];
      labels = Object.freeze(next);
    }
  }

  // Persists through the shell config when wired; a failed write still applies for this run.
  function setEnabled(on) {
    enabledHere = on === true;
    unsaved = null;
    try {
      persistEnabled?.(enabledHere);
    } catch (_error) {
      unsaved = enabledHere;
      warn('browser_use.cue_setting_not_saved');
    }
    return enabledHere;
  }

  return { enabled, setEnabled, configure, forStep, afterStep, clear, forget, stopWatch };
}

module.exports = { DEFAULT_CUE_LABELS, createCueDirector, createStepCues, offCues };
