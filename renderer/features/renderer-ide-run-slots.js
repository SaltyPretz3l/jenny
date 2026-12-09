/* renderer/features/renderer-ide-run-slots.js - row 224 slice B5 (owner decision D8): the
 * Run view's two slots. One build and one run may be live together, as the main-process
 * run-task service allows; each slot owns its task's identity and life here: the
 * main-assigned taskId, the pre-ready event buffer, the start timeout, the kill answer and
 * the "stop unconfirmed" warning. The Run view (renderer-ide-run-scripts.js) owns the
 * shared scrollback, the footer and the problem matchers and hears about each step through
 * hooks.
 *
 * Every rule the single-run view had stays per slot: only an EXACT taskId match may paint
 * or settle (a late or stale event is inert, never scanned); events heard before start()
 * answers are held in a bounded buffer and replayed once the taskId is known; a start that
 * answers after its timeout, a Stop or teardown has its task killed by id; a kill answer
 * marks only the row that still owns it.
 *
 * The toolbar is today's single row while no build is live. While a build runs, or has
 * just ended beside a live run, it is two rows in one `.ide-run-slots` wrapper, each with
 * its own Stop (the run row also keeps Clear). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeRunSlots = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const SLOTS = Object.freeze(['build', 'run']);
  const DEFAULT_START_TIMEOUT_MS = 10000;
  const STOPPED = Object.freeze({ ok: false, code: null, stopped: true, startFailed: false });
  const START_FAILED = Object.freeze({ ok: false, code: null, stopped: false, startFailed: true });
  function noop() {}

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return {};
  }

  function messageOf(error) {
    return String((error && error.message) || error || '');
  }

  // A target's kind decides its slot, as main decides it.
  function slotForKind(kind) {
    return kind === 'build' || kind === 'configure' ? 'build' : 'run';
  }

  // "Build" / "Run": what a row and the footer call a slot.
  function slotWord(name) {
    return name === 'build' ? jt('ide.runSlots.build', 'Build') : jt('ide.runSlots.run', 'Run');
  }

  // "Build · demo": a slot and the task in it.
  function slotName(name, label) {
    const word = slotWord(name);
    return label ? jt('ide.runSlots.named', '{slot} · {label}', { slot: word, label }) : word;
  }

  function outcomeOf(code, stopped, startFailed) {
    return { ok: !stopped && !startFailed && code === 0, code, stopped, startFailed };
  }

  /**
   * @param {object} deps
   * @param {() => object|null} deps.getApi the workspaceRunTask bridge (kill)
   * @param {object} [deps.hooks] onBegin(slot, request), onStarted(slot, result, request),
   *   onOutput(slot, chunk), onFinished(slot, outcome), onKilled(slot), onStartFailed(slot, request),
   *   onRefused(slot, message), onNote(text), onStateChange()
   */
  function createRunSlots(deps) {
    const options = deps || {};
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => null;
    const startTimeoutMs = Number.isFinite(options.startTimeoutMs) ? options.startTimeoutMs : DEFAULT_START_TIMEOUT_MS;
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : noop;
    const toast = typeof options.toast === 'function' ? options.toast : noop;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : resolveModule('inventoryActionButton', '../inventory/action-button');
    const streams = options.terminalStreamUtils || resolveModule('rendererTerminalStreamUtils', '../shared/terminal-stream-utils');
    const hooks = options.hooks || {};
    const hook = (name, ...args) => (typeof hooks[name] === 'function' ? hooks[name](...args) : undefined);
    let disposed = false;

    function makeSlot(name) {
      return {
        name,
        taskId: '', // the main-assigned identity of this slot's task
        label: '',
        running: false,
        begun: false, // this dispatch has painted its start (a target begins only once main accepts it)
        startedAt: 0,
        killUnconfirmed: false, // cleared only by a new task in this slot, never by Clear
        generation: 0, // local, never transmitted: tells a late start() answer apart
        rowOwner: 0, // the generation whose task this row shows (0: none)
        dispatching: false,
        startTimer: null,
        lingering: false, // the build ended while a run was live: its row stays until the run ends
        settle: null, // resolves the running dispatch's outcome
        buffer: streams.createPreReadyEventBuffer({
          sizeOf: (kind, payload) => (kind === 'data' ? String(payload?.chunk || '').length : 0),
          onDrop: (stats) => appendClientLog('WARN', 'ide.run.preready_buffer_dropped', stats),
        }),
      };
    }
    const slots = { build: makeSlot('build'), run: makeSlot('run') };

    function clearTimer(slot) {
      if (slot.startTimer) {
        clearTimeout(slot.startTimer);
        slot.startTimer = null;
      }
    }

    function settleOutcome(slot, outcome) {
      const settle = slot.settle;
      slot.settle = null;
      if (settle) settle(outcome);
    }

    // A slot's task ended (or was stopped): the build row lingers only beside a live run.
    function afterEnd(slot) {
      if (slot.name === 'build') slot.lingering = slots.run.running;
      else slots.build.lingering = false;
    }

    function begin(slot, request, generation) {
      slot.rowOwner = generation;
      slot.begun = true;
      slot.label = String(request.label || '');
      slot.startedAt = now();
      slot.killUnconfirmed = false;
      slot.lingering = false;
      if (slot.name === 'run') slots.build.lingering = false;
      hook('onBegin', slot.name, request);
    }

    // A start that did not happen. A script run says so in the output, the footer and a
    // toast, as before; a target (deferred) changes nothing but the footer line.
    function fail(slot, request, output, message, logEvent, logFields) {
      slot.running = false;
      settleOutcome(slot, START_FAILED);
      if (request.deferBegin === true) {
        hook('onRefused', slot.name, message);
        hook('onStateChange');
        appendClientLog('WARN', logEvent, logFields);
        return;
      }
      hook('onStartFailed', slot.name, request);
      hook('onNote', output);
      hook('onStateChange');
      toast(message);
      appendClientLog('WARN', logEvent, logFields);
    }

    function slotFor(taskId) {
      if (!taskId) return null;
      return SLOTS.map((name) => slots[name]).find((slot) => slot.taskId === taskId) || null;
    }

    function finish(slot, payload) {
      const stopped = payload?.status === 'killed';
      const startFailed = Boolean(payload?.errorCode);
      const code = payload && !payload.errorCode && payload.code != null ? Number(payload.code) : null;
      hook('onFinished', slot.name, { exitCode: code, stopped, startFailed }, payload);
      slot.running = false;
      slot.taskId = '';
      afterEnd(slot);
      settleOutcome(slot, outcomeOf(code, stopped, startFailed));
      hook('onStateChange');
    }

    function applyData(payload) {
      const slot = slotFor(String(payload?.taskId || ''));
      if (slot) hook('onOutput', slot.name, String(payload.chunk || ''));
    }

    function applyExit(payload) {
      const slot = slotFor(String(payload?.taskId || ''));
      if (slot) finish(slot, payload);
    }

    const isBuffering = (slot) => slot.dispatching === true && !slot.taskId;

    // An event for a live task applies now; one nobody owns yet is held by every slot
    // still waiting for its taskId (each replays only its own).
    function handle(kind, payload) {
      if (slotFor(String(payload?.taskId || ''))) {
        (kind === 'data' ? applyData : applyExit)(payload);
        return;
      }
      for (const name of SLOTS) {
        if (isBuffering(slots[name])) slots[name].buffer.push(kind, payload);
      }
    }

    function replay(slot) {
      const own = (apply) => (payload) => {
        if (slot.taskId && String(payload?.taskId || '') === slot.taskId) apply(payload);
      };
      slot.buffer.replay({ data: own(applyData), exit: own(applyExit) });
    }

    // main reports whether the process TREE was confirmed dead; a rejected request is
    // unconfirmed too. Only the row's own task may be marked.
    function settleKill(slot, request, owner) {
      Promise.resolve(request)
        .then(streams.killOutcomeConfirmed, () => false)
        .then((confirmed) => {
          if (confirmed || disposed || slot.rowOwner !== owner) return;
          slot.killUnconfirmed = true;
          hook('onNote', jt('ide.runScripts.stopUnconfirmedOutput', '\n[run] stop unconfirmed — the process tree may still be running'));
          hook('onStateChange');
          appendClientLog('WARN', 'ide.run.kill_unconfirmed', {});
        });
    }

    /**
     * Starts one task in `name`. The slot must be idle (the caller refuses otherwise).
     * request: { label, start: () => Promise<result>, deferBegin?: boolean, ...anything the
     * hooks read }. Resolves once start() has settled with { started, outcome, result };
     * `outcome` resolves when the task ends: { ok (exit code 0), code, stopped, startFailed }.
     */
    async function dispatch(name, request) {
      const slot = slots[name];
      let resolveOutcome;
      const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
      if (disposed || !slot) {
        resolveOutcome(START_FAILED);
        return { started: false, outcome };
      }
      settleOutcome(slot, STOPPED);
      slot.settle = resolveOutcome;
      const deferred = request.deferBegin === true;
      slot.generation += 1;
      const generation = slot.generation;
      slot.begun = false;
      if (!deferred) begin(slot, request, generation);
      slot.running = true;
      slot.taskId = '';
      slot.buffer.discard();
      slot.dispatching = true; // events heard from here until settlement buffer, not drop
      if (!deferred) hook('onStateChange');
      let timedOut = false;
      clearTimer(slot);
      slot.startTimer = setTimeout(() => {
        slot.startTimer = null;
        if (generation !== slot.generation) return;
        timedOut = true;
        slot.dispatching = false;
        slot.buffer.discard(); // a dead dispatch's events must never replay later
        fail(slot, request, jt('ide.runScripts.startTimeoutOutput', '\n[run] timed out waiting for the task to start'),
          jt('ide.runScripts.startTimeout', 'The task did not start in time. Try again.'), 'ide.run.start_timeout', {});
      }, startTimeoutMs);
      let result;
      try {
        result = await request.start();
      } catch (error) {
        clearTimer(slot);
        if (generation === slot.generation) {
          slot.dispatching = false;
          slot.buffer.discard();
        }
        if (disposed || timedOut || generation !== slot.generation) return { started: false, outcome };
        const message = messageOf(error);
        fail(slot, request, '\n[run] ' + message,
          jt('ide.runScripts.startFailedWithMessage', 'Could not start the task. {message}', { message }), 'ide.run.dispatch_failed', { message });
        return { started: false, outcome };
      }
      clearTimer(slot);
      if (generation === slot.generation) slot.dispatching = false;
      if (disposed || timedOut || generation !== slot.generation) {
        // main spawned a task nobody is waiting for: kill it by its id so it cannot run on invisibly.
        const api = getApi();
        if (result && result.ok && result.taskId && api && typeof api.kill === 'function') {
          settleKill(slot, api.kill({ taskId: result.taskId }), generation);
        }
        return { started: false, outcome };
      }
      if (!result || result.ok === false) {
        slot.buffer.discard();
        const message = (result && result.message) || jt('ide.runScripts.startFailed', 'Could not start the task.');
        fail(slot, request, '\n[run] ' + message, message, 'ide.run.dispatch_failed', { code: (result && result.code) || '' });
        return { started: false, outcome, result };
      }
      slot.taskId = String(result.taskId || '');
      if (!slot.taskId) {
        slot.buffer.discard();
        fail(slot, request, jt('ide.runScripts.missingTaskIdOutput', '\n[run] could not start the task (no task id)'),
          jt('ide.runScripts.missingTaskId', 'Could not start the task (no task id).'), 'ide.run.no_session', {});
        return { started: false, outcome };
      }
      if (deferred) begin(slot, request, generation);
      hook('onStarted', name, result, request);
      if (deferred) hook('onStateChange');
      // A buffered exit for THIS taskId settles the task right here.
      replay(slot);
      appendClientLog('INFO', 'ide.run.dispatched', {});
      return { started: true, outcome, result };
    }

    // One-click Stop for one slot: main owns the taskId, so this always targets the real
    // child process tree, whatever the output said.
    function kill(name = 'run') {
      const slot = slots[name];
      if (disposed || !slot) return;
      clearTimer(slot);
      slot.generation += 1; // a pending start() in flight is now stale too
      slot.dispatching = false;
      slot.buffer.discard();
      const api = getApi();
      if (slot.taskId && api && typeof api.kill === 'function') {
        settleKill(slot, api.kill({ taskId: slot.taskId }), slot.rowOwner);
      }
      if (!slot.running && !slot.taskId) return;
      const begun = slot.begun;
      slot.running = false;
      slot.taskId = '';
      afterEnd(slot);
      if (begun) hook('onKilled', slot.name);
      settleOutcome(slot, STOPPED);
      hook('onStateChange');
    }

    function quiet(slot) {
      slot.generation += 1;
      clearTimer(slot);
      slot.running = false;
      slot.taskId = '';
      slot.dispatching = false;
      slot.buffer.discard();
      settleOutcome(slot, STOPPED);
    }

    // Root switch: main tears the old root's tasks down; neither row may keep describing them.
    function resetForRoot() {
      if (disposed) return;
      for (const name of SLOTS) {
        const slot = slots[name];
        quiet(slot);
        slot.rowOwner = 0;
        slot.killUnconfirmed = false;
        slot.lingering = false;
        slot.label = '';
        slot.startedAt = 0;
        slot.begun = false;
      }
    }

    function dispose() {
      disposed = true;
      for (const name of SLOTS) quiet(slots[name]);
    }

    function statusOf(slot) {
      if (slot.running) return 'running';
      return slot.killUnconfirmed ? 'unconfirmed' : 'idle';
    }

    // Three words, not two: an unconfirmed kill is not "idle".
    function stateWord(slot) {
      if (slot.running) return jt('ide.runScripts.statusRunning', 'running');
      return slot.killUnconfirmed ? jt('ide.runScripts.statusStopUnconfirmed', 'stop unconfirmed') : jt('ide.runScripts.statusIdle', 'idle');
    }

    const twoRows = () => slots.build.running || slots.build.lingering;

    function stopButton(name, named) {
      const dataset = named ? { 'ide-run-action': 'kill', 'ide-run-slot': name } : { 'ide-run-action': 'kill' };
      return actionButton({
        plain: true,
        className: 'ide-terminal-button',
        title: name === 'build'
          ? jt('ide.runSlots.stopBuild', 'Stop the build (kills the process tree)')
          : jt('ide.runScripts.stopRunningTask', 'Stop the running task (kills the process tree)'),
        trustedHtml: 'Stop',
        disabled: !slots[name].running,
        dataset,
      });
    }

    function clearButton() {
      return actionButton({
        plain: true,
        className: 'ide-terminal-button',
        title: jt('ide.runScripts.clearOutput', 'Clear run output'),
        trustedHtml: 'Clear',
        dataset: { 'ide-run-action': 'clear' },
      });
    }

    function rowMarkup(name) {
      return '<div class="ide-terminal-toolbar">'
        + `<span class="ide-terminal-status" data-ide-run-status="${name}"></span>`
        + '<span class="ide-terminal-toolbar-actions">'
        + stopButton(name, true)
        + (name === 'run' ? clearButton() : '')
        + '</span></div>';
    }

    // The toolbar for the current state: today's single row, or the two slot rows.
    function toolbarMarkup() {
      if (typeof actionButton !== 'function') return '';
      if (twoRows()) return '<div class="ide-run-slots">' + rowMarkup('build') + rowMarkup('run') + '</div>';
      return '<div class="ide-terminal-toolbar">'
        + '<span class="ide-terminal-status" data-ide-run-status></span>'
        + '<span class="ide-terminal-toolbar-actions">'
        + stopButton('run', false)
        + clearButton()
        + '</span></div>';
    }

    function syncRow(panel, name, named) {
      const slot = slots[name];
      const status = panel.querySelector(named ? `[data-ide-run-status="${name}"]` : '[data-ide-run-status]');
      if (status) {
        const unconfirmed = !slot.running && slot.killUnconfirmed;
        const word = stateWord(slot);
        status.textContent = named
          ? jt('ide.runSlots.row', '{name} · {state}', { name: slotName(name, slot.label), state: word })
          : word;
        status.classList.toggle('ide-terminal-status--running', slot.running);
        status.classList.toggle('ide-terminal-status--warn', unconfirmed);
      }
      const stop = panel.querySelector(named
        ? `[data-ide-run-action="kill"][data-ide-run-slot="${name}"]`
        : '[data-ide-run-action="kill"]');
      if (stop) stop.disabled = !slot.running;
    }

    // Brings the painted toolbar in line with the slots: swaps one row for two (or back)
    // in place, then updates each row's words and Stop.
    function syncToolbar(panel) {
      if (!panel || typeof panel.querySelector !== 'function') return;
      const two = twoRows();
      const wrapper = panel.querySelector('.ide-run-slots');
      const current = wrapper || panel.querySelector('.ide-terminal-toolbar');
      if (current && Boolean(wrapper) !== two) current.outerHTML = toolbarMarkup();
      if (two) {
        syncRow(panel, 'build', true);
        syncRow(panel, 'run', true);
      } else {
        syncRow(panel, 'run', false);
      }
    }

    return {
      dispatch,
      kill,
      handleData: (payload) => handle('data', payload),
      handleExit: (payload) => handle('exit', payload),
      isRunning: (name) => (name ? slots[name]?.running === true : SLOTS.some((slot) => slots[slot].running)),
      get: (name) => {
        const slot = slots[name];
        return slot ? { taskId: slot.taskId, label: slot.label, status: statusOf(slot), startedAt: slot.startedAt } : null;
      },
      resetForRoot,
      dispose,
      toolbarMarkup,
      syncToolbar,
    };
  }

  return { createRunSlots, slotForKind, slotName, slotWord, SLOTS };
});
