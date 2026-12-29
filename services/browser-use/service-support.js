'use strict';

/**
 * The browser service's fixed wording and small pure helpers (row 114). Messages
 * are written for the model. Logs carry event names and generic reasons only.
 */

const { fail } = require('./result-format');

const KNOWN_ACTIONS = Object.freeze(['navigate', 'read', 'find', 'click', 'type', 'select', 'scroll', 'press', 'screenshot', 'wait', 'close', 'ad_block']);
const MAX_TARGET_CHARS = 80;
// The words the page overlay shows (row 227). The renderer sends them in the app's language; these are only for before it has.
const DEFAULT_CUE_LABELS = Object.freeze({
  jenny: 'Jenny',
  clicking: 'Clicking',
  typing: 'Typing',
  choosing: 'Choosing',
  scrollingDown: '↓ Scrolling down',
  scrollingUp: '↑ Scrolling up',
  reading: 'Reading',
  searching: 'Searching',
  looking: 'Looking',
  watching: 'Watching…',
  opening: 'Opening {host}…',
  selected: 'Selected',
  waitingForApproval: 'Waiting for approval',
});
const CUE_LABEL_KEYS = Object.freeze(Object.keys(DEFAULT_CUE_LABELS));
const noop = () => {};

const MESSAGES = Object.freeze({
  noPage: 'No page is open. Use navigate to open one.',
  paused: 'The user still has the browser and has stopped using it. Stop here and tell them what you were about to do.',
  handedBack: 'The user handed the browser back. Your last step may not have run and the page may have changed, so check the page below and carry on.',
  crashed: 'The page crashed and was reset. Use navigate to open it again. Sign-ins are gone.',
  stepFailed: 'The browser step failed.',
  couldNotStart: 'The browser could not start.',
  unavailable: 'The browser is not available.',
  cancelled: 'The action was cancelled.',
  closed: 'Closed the browser page. Its sign-ins and site data are gone.',
  offline: 'Refused: this chat may not use the internet now, because Force local or offline lockdown is on. Do not try again. Tell the user if the task needs a web page.',
  userHasPage: 'The user has the browser right now, so it was not closed. Ask them to close it or hand it back.',
  adBlockOn: 'Ad blocking is on for this chat. The page reloaded.',
  adBlockOff: 'Ad blocking is off for this chat. The page reloaded. The user can see that you turned it off.',
  adBlockSame: 'Ad blocking was already set that way, so nothing changed.',
  adBlockNeedsValue: 'ad_block needs enabled set to true or false.',
  adBlockUserHas: 'The user has the browser right now, so ad blocking was not changed.',
  unknownAction: `action must be one of ${KNOWN_ACTIONS.join(', ')}.`,
});

// `reason` is what the panel says about a page that is gone; the rest is for the model.
const NOTES = Object.freeze({
  evicted: { status: 'browser_closed', reason: 'evicted', message: 'The browser page was closed to make room for another chat. Use navigate to open a new one. Sign-ins are gone.' },
  idle: { status: 'browser_closed', reason: 'idle', message: 'The browser page was closed because it sat unused. Use navigate to open a new one. Sign-ins are gone.' },
  userClosed: { status: 'browser_closed', reason: 'user', message: 'The user closed the browser page. Do not reopen it unless they ask.' },
  modelClosed: { status: 'browser_closed', reason: 'user', message: 'You closed the browser page. Use navigate to open a new one if the user asks.' },
  finished: { status: 'browser_closed', reason: 'user', message: 'The browser page is already closed: it was closed when this chat reported back, so nothing is left open. Use navigate to open a new one if the user asks.' },
  offline: { status: 'browser_closed', reason: 'user', message: 'The browser page was closed because Force local or offline lockdown was turned on. Do not try to open it again. Tell the user if the task needs a web page.' },
  crashFatal: { status: 'browser_closed', reason: 'crash', message: 'The page crashed and could not be restarted. Use navigate to open a new one. Sign-ins are gone.' },
});

const CLOSED_STATE = Object.freeze({
  open: false,
  mode: 'model',
  url: '',
  title: '',
  loading: false,
  busy: false,
  action: '',
  target: '',
  asking: false,
  waiting: false,
  only_me: null,
  closed_reason: '',
});

function validBounds(bounds) {
  return Boolean(bounds) && typeof bounds === 'object'
    && ['x', 'y', 'width', 'height'].every((key) => Number.isInteger(bounds[key]))
    && bounds.width > 0 && bounds.height > 0;
}

// What the panel's status line names. A navigate shows the host only: the rest of an address can hold a token.
function targetOf(input) {
  if (input.action === 'press') return String(input.key ?? '').slice(0, MAX_TARGET_CHARS);
  return input.action === 'navigate' ? hostnameOf(input.url).slice(0, MAX_TARGET_CHARS) : '';
}

/** The hostname of an address, or '' when it is not one. */
function hostnameOf(url) {
  try {
    return new URL(String(url)).hostname;
  } catch (_error) {
    return '';
  }
}

/** Aborts `controller` when `signal` fires, running `onStop` first. Returns the unlink function. */
function linkAbort(signal, controller, onStop) {
  if (!signal) return noop;
  const onAbort = () => {
    try { onStop(); } catch (_error) { /* stopping a page is best effort */ }
    controller.abort();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/** The model's ad_block step. Reloading is the only effect on the page. */
function runAdBlockAction(entry, input) {
  if (typeof input.enabled !== 'boolean') return fail('invalid_arguments', MESSAGES.adBlockNeedsValue);
  if (entry.mode === 'user') return fail('refused', MESSAGES.adBlockUserHas);
  const changed = entry.host.setAdBlock(input.enabled, 'model');
  const status = input.enabled ? 'ad_block_on' : 'ad_block_off';
  if (!changed) return { ok: true, status, message: MESSAGES.adBlockSame };
  return { ok: true, status, message: input.enabled ? MESSAGES.adBlockOn : MESSAGES.adBlockOff };
}

/** What a step that was cut short answers, by why it was cut short. `note` is the page's closing note, if any. */
function overrideResult(reason, note, result) {
  const wait = result?.humanWaitMs > 0 ? { humanWaitMs: result.humanWaitMs } : {};
  if (reason === 'crash') return { ...fail('page_crashed', MESSAGES.crashed), ...wait };
  if (reason === 'dispose') return { ...fail('unavailable', MESSAGES.unavailable), ...wait };
  const closing = note || NOTES.userClosed;
  return { ...fail(closing.status, closing.message), ...wait };
}

/** Counts one browser step against the turn's budget; a failure once it is spent. */
function stepLimitFailure(entry, ctx, maxStepsPerTurn) {
  const turn = ctx.turnId || ctx.callId;
  if (turn !== entry.turnKey) {
    entry.turnKey = turn;
    entry.steps = 0;
  }
  if (entry.steps >= maxStepsPerTurn) {
    return fail('step_limit', `You have used all ${maxStepsPerTurn} browser steps for this turn. Stop here and tell the user where you got to.`);
  }
  entry.steps += 1;
  return null;
}

/** Downloads a person started, by chat. They outlive their page, so only going offline has to find and stop them. */
function createDownloadList() {
  const running = new Map();
  return {
    add(sessionId, item) {
      running.set(item, sessionId);
      item.once('done', () => running.delete(item));
    },
    cancel(matches = () => true) {
      for (const [item, sessionId] of [...running]) {
        if (!matches(sessionId)) continue;
        running.delete(item);
        try { item.cancel(); } catch (_error) { /* it ended by itself */ }
      }
    },
  };
}

/** One chat's page, or the standard answer that it has none. */
function createEntryLookup(entries) {
  const noPage = () => ({ ok: false, reason: 'no_page' });
  const withEntry = (sessionId, run) => {
    const entry = entries.get(sessionId);
    return entry ? run(entry) : noPage();
  };
  return { noPage, withEntry };
}

module.exports = {
  CLOSED_STATE, CUE_LABEL_KEYS, DEFAULT_CUE_LABELS, KNOWN_ACTIONS, MAX_TARGET_CHARS, MESSAGES, NOTES, createDownloadList, createEntryLookup, hostnameOf, linkAbort, noop,
  overrideResult, runAdBlockAction, stepLimitFailure, targetOf, validBounds,
};
