'use strict';

/**
 * The main-process owner of model-driven browsing (roadmap row 114): one page per
 * chat, at most a few at once, driven one step at a time by the action layer and
 * handed to the user when they touch it while the model is working on it.
 *
 * Every Electron object is injected, so this runs in plain Node. The lifecycle
 * rules (open, busy, user-held, crash, inactivity, cap) are the state table in
 * the row 114 browser-use plan. Messages are written for the model, and
 * logs carry event names and generic reasons only, never an address or page text.
 */

const { createCueDirector } = require('./action-cues');
const { createConsentGate, refusalMessage } = require('./consent-gate');
const { createChordForwarder } = require('./input-watch');
const { createPageActions, createReaderBridge } = require('./page-actions');
const { createPageHost } = require('./page-host');
const { createPageLock } = require('./page-lock');
const { READER_WORLD_ID, buildReaderCall } = require('./page-reader-script');
const { FIXED_PORTS } = require('./reserved-ports');
const { fail, tooManyPagesMessage } = require('./result-format');
const { createSettler } = require('./settle');
const { classifyUrl, createUrlGuard, listensOnThisPc, withDefaultScheme } = require('./url-guard');
const { createUserControls } = require('./user-controls');
const { createUserHold, isHeldByUser } = require('./user-hold');
const { createPanelSeat } = require('./panel-seat');
const {
  CLOSED_STATE, KNOWN_ACTIONS, MAX_TARGET_CHARS, MESSAGES, NOTES, linkAbort, noop, overrideResult: overrideFor, runAdBlockAction, stepLimitFailure: countStep, targetOf,
  createDownloadList, createEntryLookup,
} = require('./service-support');

const KNOWN_ACTION_SET = new Set(KNOWN_ACTIONS);
const MAX_CLOSED_NOTES = 32;
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const CHANGED_METHOD = 'browserUse.onChanged';
const ACTIVITY_TOUCH_MS = 1000; // mouse moves arrive far faster than an idle timer needs
const USER_ACTING_MS = 2000; // a click and the page it opens; a locked page (row 285) is not reached on an older one
const USER_BROWSING_MS = 15000; // long enough for a clicked link to finish redirecting, short enough that a page cannot use a stale click

function createBrowserUseService({
  createView, sessionFromPartition, getMainWindow, getReservedPorts, getRunningTurnId, isOwnedServer = null, sendBridgeEvent, logger,
  canOpenByHand, isOffline = () => false, showMenu, writeClipboard, revealFile, adBlocker = null, isAppMuted = () => false, onChatSound = noop, getActionCues = null, persistActionCues = null,
  loadLockedPorts = null, saveLockedPorts = null,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, randomToken,
  inactivityMs = 600000, maxPages = 2, maxStepsPerTurn = 30, holdIdleMs = 1800000,
}) {
  const entries = new Map();
  const notes = new Map();
  const chains = new Map();
  const inflight = new Map();
  const pendingDisposals = new Set();
  const downloads = createDownloadList();
  const lock = createPageLock({ load: loadLockedPorts, save: saveLockedPorts });
  let disposed = false;
  let disposePromise = null;
  const forwardChord = createChordForwarder(getMainWindow);

  const log = (level, event, fields = {}) => { try { logger?.(level, event, fields); } catch (_error) { /* logging never breaks a step */ } };
  const actionLogger = { warn: () => log('WARN', 'browser_use.action_warning') };
  const reservedPorts = () => {
    try { return getReservedPorts?.() ?? FIXED_PORTS; } catch (_error) { return FIXED_PORTS; }
  };
  const readerFor = ({ host }) => createReaderBridge({
    webContents: host.actionContents, buildReaderCall, worldId: READER_WORLD_ID, getGeneration: host.getGeneration,
  });
  const cues = createCueDirector({
    getEnabled: getActionCues, persistEnabled: persistActionCues, runningTurn: (sessionId) => runningTurn(sessionId), readerFor,
    isCurrent: (entry) => entries.get(entry.sessionId) === entry, setTimer, clearTimer, logger: log,
  });

  // Force local, or offline lockdown of this chat (JB-504). No answer is a yes: nothing may leave on a doubt.
  const offline = (sessionId) => {
    try { return isOffline(sessionId) !== false; } catch (_error) { return true; }
  };

  // ---- pages only the owner may use (row 285) ----

  // The address asked for, then the page still showing: the old page works until the new one arrives, or stays if it never does.
  const pageVerdicts = ({ url, pending_url: pending, failed }) => [pending, failed, url].filter(Boolean).map((address) => classifyUrl(address));
  const isOnlyMe = (entry, info = entry.host.info()) => pageVerdicts(info).some(lock.isLocked) || entry.host.showsLocked();
  const onlyMeState = (entry, info) => isOnlyMe(entry, info) || (pageVerdicts(info)[0]?.isLoopback === true ? false : null);
  const onlyMeRefusal = () => fail('refused', refusalMessage('only_me'));

  function stopStep({ current }) {
    if (!current) return;
    current.reason = current.reason || 'user';
    current.controller.abort();
  }

  // The model has nothing left to do here: a running step stops, and one waiting for a hand back ends.
  function leaveToOwner(entry) {
    cues.clear(entry, true);
    stopStep(entry);
    entry.mode = 'model';
    entry.userBrowsingUntil = now() + USER_BROWSING_MS;
    entry.userTouched = true;
    entry.hold.end();
    touch(entry);
  }

  function noteOpenedByHand(entry, verdict) {
    if (lock.noteOpenedByHand(verdict, { usedByModel: entry.usedPorts.has(verdict.port) })) leaveToOwner(entry);
  }

  // A link the owner followed. Not while they hold a page they took over: they are helping a task along, and Jenny goes on after.
  function noteArrival(entry) {
    if (entry.mode !== 'user' && isHeldByUser(entry, now())) noteOpenedByHand(entry, classifyUrl(entry.host.currentUrl()));
  }

  /** The owner's own switch for the page showing. Nothing the model can call reaches it. */
  function setPageLock(sessionId, locked) {
    return withEntry(sessionId, (entry) => {
      const verdicts = pageVerdicts(entry.host.info());
      const verdict = verdicts.find(lock.isLocked) || verdicts[0];
      if (verdict?.isLoopback !== true) return { ok: false, reason: 'not_local' };
      lock.set(verdict, locked);
      if (!locked && entry.mode === 'user') returnToModel(entry);
      for (const other of entries.values()) {
        if (locked && isOnlyMe(other)) leaveToOwner(other);
        // It was let in, but still shows parts of another page that was not. Loaded again it is refused those.
        else if (!locked && other.host.showsLocked() && !pageVerdicts(other.host.info()).some(lock.isLocked)) other.host.loadUrl(other.host.currentUrl());
        notify(other);
      }
      return { ok: true, only_me: isOnlyMe(entry) };
    });
  }

  // ---- state pushes and notes ----

  function stateOf(entry) {
    const { current } = entry;
    const info = entry.host.info();
    return {
      open: true, mode: entry.mode, ...info, busy: current !== null,
      action: current?.action || '', target: current?.target || '', asking: current?.asking === true, waiting: entry.waiting,
      crashed: entry.crashed, user_touched: entry.userTouched, stopped_short: entry.stoppedShort, action_cues: cues.enabled(), only_me: onlyMeState(entry, info), closed_reason: '',
    };
  }

  function push(sessionId, state) {
    try { sendBridgeEvent?.(CHANGED_METHOD, { session_id: sessionId, ...state }); } catch (_error) { /* the renderer may be gone */ }
  }

  function notify(entry) {
    if (entries.get(entry.sessionId) !== entry) return;
    const state = stateOf(entry);
    const sent = JSON.stringify(state);
    if (sent === entry.lastSent) return;
    entry.lastSent = sent;
    push(entry.sessionId, state);
    onChatSound(entry.sessionId, state.sound);
  }

  function rememberNote(sessionId, note) {
    notes.delete(sessionId);
    notes.set(sessionId, note);
    while (notes.size > MAX_CLOSED_NOTES) notes.delete(notes.keys().next().value);
  }

  function trackDisposal(promise) {
    const tracked = Promise.resolve(promise).catch(() => false).finally(() => pendingDisposals.delete(tracked));
    pendingDisposals.add(tracked);
    return tracked;
  }

  // ---- timers ----

  function clearEntryTimer(entry) {
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = null;
  }

  function armTimer(entry) {
    clearEntryTimer(entry);
    if (entry.current || disposed || entries.get(entry.sessionId) !== entry) return;
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (entry.current || entries.get(entry.sessionId) !== entry) return;
      // Someone is looking at it or holding it. Hiding it or handing it back restarts the wait.
      if (entry.panelBounds || entry.mode === 'user' || entry.host.keepsPageAlive()) {
        armTimer(entry);
        return;
      }
      log('INFO', 'browser_use.closed_idle');
      removeEntry(entry, NOTES.idle, 'idle');
    }, inactivityMs);
    entry.timer?.unref?.();
  }

  function touch(entry) {
    if (entries.get(entry.sessionId) !== entry) return;
    entry.lastActiveAt = now();
    if (!entry.current) armTimer(entry);
  }

  // ---- entry lifecycle ----

  // The turn running in this chat now, or '' between turns. A failed lookup reads as no turn, so nothing can hang on it.
  function runningTurn(sessionId) {
    try { return String(getRunningTurnId?.(sessionId) || ''); } catch (_error) { return ''; }
  }

  // Working on the page, not merely running: a turn that has not touched the page has nothing to take back.
  const isWorkingOnPage = (entry) => entry.current !== null || (entry.turnKey !== '' && runningTurn(entry.sessionId) === entry.turnKey);

  function enterUserMode(entry, reason) {
    if (entries.get(entry.sessionId) !== entry) return;
    entry.handAt = now();
    if (entry.mode === 'user') return;
    cues.clear(entry, true); // never under the user's own mouse
    // Between tasks the page is simply the user's: nothing is taken over, so nothing can wait on it later.
    // On a page that is theirs alone there is nothing to take over either.
    if (isOnlyMe(entry) || (reason !== 'panel' && !isWorkingOnPage(entry))) {
      entry.userBrowsingUntil = now() + USER_BROWSING_MS;
      if (!entry.userTouched) {
        entry.userTouched = true;
        notify(entry);
      }
      return;
    }
    entry.mode = 'user';
    entry.heldTurn = entry.current ? entry.turnKey : runningTurn(entry.sessionId);
    entry.hold.begin();
    stopStep(entry);
    log('INFO', 'browser_use.take_over', { reason });
    touch(entry);
    notify(entry);
  }

  function returnToModel(entry, fields) {
    entry.mode = 'model'; entry.userBrowsingUntil = 0;
    entry.hold.end();
    entry.host?.leaveFullScreen?.();
    log('INFO', 'browser_use.hand_back', fields);
    touch(entry);
    notify(entry);
  }

  function buildHost(entry, keptSettings = null) {
    return createPageHost({
      keptSettings,
      createView,
      sessionFromPartition,
      getMainWindow,
      randomToken,
      urlGuard: entry.urlGuard,
      consent: entry.consent,
      isUserHolding: () => isHeldByUser(entry, now()),
      isUserActing: () => isHeldByUser(entry, now()) && now() - entry.handAt < USER_ACTING_MS,
      isModelActing: () => entry.current !== null,
      isLocked: lock.isLocked,
      onNavigated: () => noteArrival(entry),
      adBlocker,
      isAppMuted,
      onBrowserChord: (chord) => controls.onChord(entry, chord),
      onContextMenu: (params) => controls.onContextMenu(entry, params),
      onDownload: (item) => downloads.add(entry.sessionId, item),
      onUserInput: (reason) => enterUserMode(entry, reason),
      onActivity: () => { if (now() - entry.lastActiveAt >= ACTIVITY_TOUCH_MS) touch(entry); },
      onCrash: () => handleCrash(entry),
      onChanged: () => notify(entry),
      forwardChord,
      logger,
      now,
      setTimer,
      clearTimer,
    });
  }

  function openEntry(sessionId) {
    const entry = {
      sessionId, host: null, consent: null, urlGuard: null, mode: 'model', current: null, turnKey: '', steps: 0,
      heldTurn: '', userBrowsingUntil: 0, handAt: 0, userTouched: false, stoppedShort: false, crashed: false, waiting: false, waitedCall: '',
      crashNote: false, usedPorts: new Set(), panelBounds: null, lastSize: { ...DEFAULT_VIEWPORT }, lastActiveAt: now(), timer: null, lastSent: '',
    };
    entry.hold = createUserHold({ getLastActiveAt: () => entry.lastActiveAt, idleLimitMs: holdIdleMs, now, setTimer, clearTimer });
    entry.urlGuard = createUrlGuard({ resolveHost: (host) => entry.host.resolveHost(host), reservedPorts, portInUse: listensOnThisPc, now });
    const ownedServer = typeof isOwnedServer === 'function' ? (verdict, options) => isOwnedServer(sessionId, verdict, options) : null;
    entry.consent = createConsentGate({ urlGuard: entry.urlGuard, getCurrentUrl: () => entry.host?.currentUrl() || '', isOwnedServer: ownedServer, isLocked: lock.isLocked, now });
    void adBlocker?.ready?.();
    entry.host = buildHost(entry);
    entries.set(sessionId, entry);
    return entry;
  }

  function removeEntry(entry, note, reason) {
    if (entries.get(entry.sessionId) === entry) entries.delete(entry.sessionId);
    clearEntryTimer(entry);
    cues.stopWatch(entry);
    if (note) rememberNote(entry.sessionId, note);
    if (entry.current) {
      entry.current.reason = reason;
      entry.current.controller.abort();
    }
    entry.hold.end();
    trackDisposal(entry.host.dispose());
    push(entry.sessionId, { ...CLOSED_STATE, closed_reason: note?.reason || '' });
    onChatSound(entry.sessionId, null);
  }

  function handleCrash(entry) {
    if (entries.get(entry.sessionId) !== entry) return;
    log('WARN', 'browser_use.page_crashed');
    const keptSettings = entry.host.keptSettings();
    trackDisposal(entry.host.dispose());
    entry.mode = 'model';
    entry.userBrowsingUntil = 0;
    entry.crashed = true;
    cues.forget(entry);
    try {
      entry.host = buildHost(entry, keptSettings);
      controls.dress(entry);
      if (entry.panelBounds) entry.host.place(entry.panelBounds);
      else entry.host.offscreen(entry.lastSize);
    } catch (_error) {
      removeEntry(entry, NOTES.crashFatal, 'crash');
      return;
    }
    if (entry.current) {
      entry.current.reason = 'crash';
      entry.current.controller.abort();
    } else {
      entry.crashNote = true;
    }
    entry.hold.end();
    touch(entry);
    notify(entry);
  }

  /** Closes the least recently active page nobody is using, if the cap needs one gone. */
  function makeRoom() {
    if (entries.size < maxPages) return true;
    let victim = null;
    for (const entry of entries.values()) {
      // A page someone has been using by hand counts; the idle close is what frees it.
      const inUse = entry.current || entry.mode !== 'model' || entry.userTouched || entry.panelBounds || inflight.has(entry.sessionId) || entry.host.keepsPageAlive();
      if (!inUse && (!victim || entry.lastActiveAt < victim.lastActiveAt)) victim = entry;
    }
    if (!victim) return false;
    log('INFO', 'browser_use.evicted');
    removeEntry(victim, NOTES.evicted, 'evicted');
    return true;
  }

  // ---- running a step ----

  const overrideResult = (reason, sessionId, result) => overrideFor(reason, notes.get(sessionId), result);

  // The status line says when a step is waiting on the user rather than on the page.
  function watchAsk(entry, current, authorize, stepCues, host) {
    if (typeof authorize !== 'function') return authorize;
    const setAsking = (asking) => {
      current.asking = asking;
      notify(entry);
      stepCues.asking(asking, host);
    };
    return async (...args) => {
      setAsking(true);
      try {
        return await authorize(...args);
      } finally {
        setAsking(false);
      }
    };
  }

  async function invokeAction(entry, input, ctx, signal) {
    const { host, current } = entry;
    const reader = readerFor(entry);
    const settler = createSettler({ webContents: host.actionContents, reader });
    const stepCues = cues.forStep(entry, reader);
    const asked = watchAsk(entry, current, ctx.authorize, stepCues, input.action === 'navigate' ? current.target : '');
    const gate = entry.consent.forCall({ authorize: asked, callId: ctx.callId, toolInput: input, signal, userText: ctx.userText });
    const onTarget = (facts) => {
      current.target = String(facts?.name ?? '').slice(0, MAX_TARGET_CHARS);
      notify(entry);
    };
    const actions = createPageActions({
      webContents: host.actionContents, reader, gate, settler, logger: actionLogger, onTarget, armView: host.armView, getSound: host.sound, cues: stepCues,
    });
    if (!Object.hasOwn(actions, input.action)) return fail('invalid_arguments', MESSAGES.unknownAction);
    return actions[input.action](input, { signal });
  }

  async function runCall(entry, input, ctx) {
    if (isOnlyMe(entry)) return onlyMeRefusal();
    const controller = new AbortController();
    const current = { controller, reason: '', action: input.action, target: targetOf(input), asking: false };
    entry.current = current;
    entry.crashed = false;
    entry.host.setStepActive(true);
    clearEntryTimer(entry);
    notify(entry);
    const unlink = linkAbort(ctx.abortSignal, controller, () => entry.host.stopLoading());
    let result;
    try {
      result = await invokeAction(entry, input, ctx, controller.signal);
    } catch (_error) {
      log('WARN', 'browser_use.step_failed');
      result = fail('unavailable', MESSAGES.stepFailed);
    } finally {
      unlink();
      if (entry.current === current) {
        entry.current = null;
        entry.host.setStepActive(false);
      }
    }
    const heldByUser = current.reason === 'user';
    if (current.reason && !heldByUser) result = overrideResult(current.reason, entry.sessionId, result);
    if (entries.get(entry.sessionId) === entry) {
      const landed = classifyUrl(entry.host.currentUrl());
      if (isOnlyMe(entry)) result = { ...onlyMeRefusal(), ...(result?.humanWaitMs > 0 ? { humanWaitMs: result.humanWaitMs } : {}) };
      else if (landed.isLoopback && result?.ok === true) entry.usedPorts.add(landed.port);
      entry.lastActiveAt = now();
      armTimer(entry);
      notify(entry);
      cues.afterStep(entry);
    }
    return heldByUser ? resumeAfterUser(entry, ctx, result?.humanWaitMs) : result;
  }

  // The step stays open while the user has the page, so the turn carries on once they hand it back.
  async function resumeAfterUser(entry, ctx, earlierWaitMs = 0) {
    entry.waiting = true;
    entry.waitedCall = ctx.callId || '';
    notify(entry);
    const { ended, waitedMs } = await entry.hold.wait({ signal: ctx.abortSignal, suspendClocks: ctx.suspendTurnClocks });
    entry.waiting = false;
    if (ended !== 'stopped') entry.waitedCall = '';
    notify(entry);
    const humanWaitMs = earlierWaitMs + waitedMs;
    const wait = humanWaitMs > 0 ? { humanWaitMs } : {};
    if (ended === 'stopped') return { ...fail('cancelled', MESSAGES.cancelled), ...wait };
    if (ended === 'idle') return { ...fail('paused_by_user', MESSAGES.paused), ...wait };
    if (entries.get(entry.sessionId) !== entry) return overrideResult(disposed ? 'dispose' : 'close', entry.sessionId, wait);
    if (entry.crashNote) {
      entry.crashNote = false;
      return { ...fail('page_crashed', MESSAGES.crashed), ...wait };
    }
    const page = await runCall(entry, { action: 'read' }, ctx);
    const totalWaitMs = humanWaitMs + (page.humanWaitMs || 0);
    const result = page.status === 'ok' ? { ...page, status: 'handed_back', message: MESSAGES.handedBack } : page;
    return totalWaitMs > 0 ? { ...result, humanWaitMs: totalWaitMs } : result;
  }

  // A navigate that can only be refused must not cost another chat its page.
  function refusedBeforeOpening(url) {
    // The same spelling repair page-actions applies, so a bare localhost:3000 is judged as http://.
    const verdict = classifyUrl(withDefaultScheme(String(url ?? '')), { kind: 'navigation', reservedPorts: reservedPorts() });
    return verdict.allowed || verdict.reason === 'invalid_url' ? null : fail('refused', refusalMessage(verdict.reason));
  }

  function acquireEntry(sessionId) {
    if (!makeRoom()) return { failure: fail('too_many_pages', tooManyPagesMessage(maxPages)) };
    try {
      const entry = openEntry(sessionId);
      controls.dress(entry);
      notes.delete(sessionId);
      return { entry };
    } catch (_error) {
      log('WARN', 'browser_use.start_failed');
      return { failure: fail('unavailable', MESSAGES.couldNotStart) };
    }
  }

  // Past the paused check every call is a step: a model stuck in a loop hits the limit.
  const stepLimitFailure = (entry, ctx) => countStep(entry, ctx, maxStepsPerTurn);

  async function runLocked(input, ctx) {
    if (disposed) return fail('unavailable', MESSAGES.unavailable);
    if (ctx.abortSignal?.aborted) return fail('cancelled', MESSAGES.cancelled);
    if (offline(ctx.sessionId) && input.action !== 'close') return fail('refused', MESSAGES.offline);
    let entry = entries.get(ctx.sessionId);
    if (!entry) {
      if (input.action !== 'navigate') {
        const note = notes.get(ctx.sessionId);
        return note ? fail(note.status, note.message) : fail('no_page', MESSAGES.noPage);
      }
      const refused = lock.isLocked(classifyUrl(withDefaultScheme(String(input.url ?? '')))) ? onlyMeRefusal() : refusedBeforeOpening(input.url);
      if (refused) return refused;
      const acquired = acquireEntry(ctx.sessionId);
      if (acquired.failure) return acquired.failure;
      entry = acquired.entry;
    }
    if (isOnlyMe(entry)) return onlyMeRefusal();
    if (input.action === 'close') {
      if (entry.mode === 'user') return fail('refused', MESSAGES.userHasPage);
      removeEntry(entry, NOTES.modelClosed, 'close');
      return { ok: true, status: 'closed', message: MESSAGES.closed };
    }
    if (input.action === 'ad_block') return stepLimitFailure(entry, ctx) || runAdBlockAction(entry, input);
    if (entry.mode === 'user') {
      // Asking Jenny for more is handing the page back. Only the turn it was taken from waits.
      if (entry.heldTurn === (ctx.turnId || ctx.callId)) return resumeAfterUser(entry, ctx);
      returnToModel(entry, { reason: 'new_request' });
    }
    entry.userBrowsingUntil = 0;
    entry.userTouched = false;
    const limited = stepLimitFailure(entry, ctx);
    if (limited) return limited;
    if (entry.crashNote) {
      entry.crashNote = false;
      if (input.action !== 'navigate') return fail('page_crashed', MESSAGES.crashed);
    }
    return runCall(entry, input, ctx);
  }

  // One call per chat at a time. Counted before it is queued so eviction sees a waiting chat as busy.
  function enqueue(sessionId, task) {
    inflight.set(sessionId, (inflight.get(sessionId) || 0) + 1);
    const run = (chains.get(sessionId) || Promise.resolve()).then(task).finally(() => {
      const left = (inflight.get(sessionId) || 1) - 1;
      if (left > 0) inflight.set(sessionId, left); else inflight.delete(sessionId);
    });
    const tail = run.then(noop, noop);
    chains.set(sessionId, tail);
    tail.then(() => { if (chains.get(sessionId) === tail) chains.delete(sessionId); });
    return run;
  }

  function execute(input, ctx = {}) {
    if (disposed) return Promise.resolve(fail('unavailable', MESSAGES.unavailable));
    const action = input && typeof input === 'object' && !Array.isArray(input) ? input.action : undefined;
    if (typeof action !== 'string' || !KNOWN_ACTION_SET.has(action)) {
      return Promise.resolve(fail('invalid_arguments', MESSAGES.unknownAction));
    }
    const context = ctx && typeof ctx === 'object' ? ctx : {};
    if (typeof context.sessionId !== 'string' || !context.sessionId) {
      return Promise.resolve(fail('unavailable', MESSAGES.unavailable));
    }
    return enqueue(context.sessionId, () => runLocked(input, context))
      .catch(() => fail('unavailable', MESSAGES.stepFailed))
      .then((result) => noteHowStepEnded(context.sessionId, result));
  }

  // A step that did not work is the one sign the model may be waiting on the user: only then does the panel offer to tell it to carry on.
  function noteHowStepEnded(sessionId, result) {
    const entry = entries.get(sessionId);
    if (entry) {
      entry.stoppedShort = result?.ok !== true;
      notify(entry);
    }
    return result;
  }

  // ---- panel and user controls ----

  function getState(sessionId) {
    const entry = entries.get(sessionId);
    return entry ? stateOf(entry) : { ...CLOSED_STATE, closed_reason: notes.get(sessionId)?.reason || '' };
  }

  const { noPage, withEntry } = createEntryLookup(entries);

  function ownsContents(contents) {
    return [...entries.values()].some((entry) => entry.host.webContents === contents);
  }

  async function capture(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry || isHeldByUser(entry, now())) return noPage();
    const shot = await entry.host.capture();
    return shot.ok && !isHeldByUser(entry, now()) ? shot : { ok: false, reason: 'capture_failed' };
  }

  function takeOver(sessionId) {
    return withEntry(sessionId, (entry) => {
      enterUserMode(entry, 'panel');
      return { ok: true };
    });
  }

  function handBack(sessionId) {
    return withEntry(sessionId, (entry) => {
      if (entry.mode === 'user') returnToModel(entry);
      return { ok: true };
    });
  }

  // Whether this call spent its time waiting for a hand back, so a Stop can say so. Holds during the wait and after a Stop.
  function waitedOnUser(sessionId, callId) {
    return Boolean(callId) && entries.get(sessionId)?.waitedCall === callId;
  }

  // `offline`: closed by lockdown, not by the user, so what is still downloading for this chat stops too.
  async function close(sessionId, { offline: wentOffline = false } = {}) {
    if (wentOffline) downloads.cancel((id) => id === sessionId);
    const entry = entries.get(sessionId);
    if (!entry) return noPage();
    removeEntry(entry, wentOffline ? NOTES.offline : NOTES.userClosed, 'close');
    await entry.host.dispose().catch(noop);
    return { ok: true };
  }

  // Force local went on. Unlike dispose, the service goes on working for when it is turned off again.
  async function closeAll() {
    downloads.cancel();
    for (const entry of [...entries.values()]) removeEntry(entry, NOTES.offline, 'close');
    await Promise.allSettled([...pendingDisposals]);
  }

  // A chat that reported back to the chat that started it is done with its page. One the user has used by hand, or
  // that is still playing something, stays. Unlike eviction, a page that is only on show closes: watching is not using.
  function closeFinished(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry || entry.current || inflight.has(sessionId)) return false;
    if (entry.mode === 'user' || entry.userTouched || now() < entry.userBrowsingUntil || entry.host.keepsPageAlive()) return false;
    log('INFO', 'browser_use.closed_finished');
    removeEntry(entry, NOTES.finished, 'close');
    return true;
  }

  function dispose() {
    if (!disposePromise) {
      disposed = true;
      for (const entry of [...entries.values()]) removeEntry(entry, null, 'dispose');
      disposePromise = Promise.allSettled([...pendingDisposals]).then(noop);
    }
    return disposePromise;
  }

  const seat = createPanelSeat({ entries, getMainWindow, touch });
  const controls = createUserControls({
    entries,
    canOpen: canOpenByHand,
    isOffline: offline,
    showMenu,
    writeClipboard,
    revealFile,
    log,
    openForUser: (sessionId, url) => {
      const refused = refusedBeforeOpening(url);
      if (refused) return { failure: 'refused' };
      const acquired = acquireEntry(sessionId);
      return acquired.failure ? { failure: acquired.failure.status } : acquired;
    },
    driveByHand: (entry) => {
      entry.crashed = false;
      enterUserMode(entry, 'hand');
    },
    noteOpenedByHand,
    finishByHand: (entry) => {
      touch(entry);
      notify(entry);
    },
    pushCommand: (entry, command) => push(entry.sessionId, { ...stateOf(entry), command }),
    focusApp: () => { try { getMainWindow?.()?.webContents?.focus?.(); } catch (_error) { /* the window is going away */ } },
  });

  const toggleSound = (sessionId) => withEntry(sessionId, (entry) => {
    entry.host.toggleSound();
    return { ok: true };
  });
  const setAdBlock = (sessionId, enabled) => withEntry(sessionId, (entry) => ({ ok: true, changed: entry.host.setAdBlock(enabled, 'user') }));
  const applyAppMute = () => { for (const entry of entries.values()) entry.host.applyMute(); };
  // The switch is app-wide: every open page follows it at once, and the panels hear of it.
  const setActionCues = (_sessionId, enabled) => {
    const on = cues.setEnabled(enabled);
    for (const entry of entries.values()) {
      if (!on) cues.clear(entry, true);
      notify(entry);
    }
    return { ok: true, enabled: on };
  };

  return {
    execute, getState, ...seat, ownsContents, capture, takeOver, handBack, waitedOnUser, close, closeAll, closeFinished, dispose,
    toggleSound, setAdBlock, setActionCues, setPageLock, applyAppMute,
    navigate: controls.navigate,
    zoom: controls.zoom,
    find: controls.find,
    stopFind: controls.stopFind,
    siteInfo: controls.siteInfo,
    removeSite: controls.removeSite,
    revealDownload: controls.revealDownload,
    configure: (sessionId, fields) => {
      cues.configure(fields);
      return controls.configure(sessionId, fields);
    },
  };
}

module.exports = { createBrowserUseService };
