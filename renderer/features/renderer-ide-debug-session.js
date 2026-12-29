/* renderer/features/renderer-ide-debug-session.js - row 224 C6: the Debug tab's client of the
 * debug host (window.jennyShell.workspaceDebug, services/main/ipc-registration/workspace-debug-ipc.js).
 *
 * It holds what the panel, the editor and the status bar show: the session's state, the paused
 * place, the call stack and the selected frame, the scopes and the variables loaded so far, the
 * watch expressions, the debug console and the project's breakpoints. Main owns the session and
 * keeps the breakpoints (in Jenny's profile, per project); this module keeps a copy and asks.
 *
 * States follow the host: idle, starting, running, paused, stopping. Every answer that arrives
 * after the program moved on (a newer stop, a continue, an end) is dropped by its generation.
 * Paths are project-relative; a frame outside the project has `source.path === null`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDebugSession = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_CONSOLE_LINES = 1000;
  const MAX_CONSOLE_CHARS = 256 * 1024;
  const MAX_WATCHES = 50;
  const MAX_EXPRESSION_CHARS = 10000;
  const MAX_AUTO_SCOPES = 3;
  const STATES = new Set(['idle', 'starting', 'running', 'paused', 'stopping']);
  // The answer to a request that began in another project.
  const STALE = Object.freeze({ ok: false, code: 'stale' });

  const fallbackJt = (key, text, params) => (params
    ? String(text).replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match))
    : text);

  function emptyRun() {
    return { threadId: null, frames: [], selectedFrameId: null, scopes: [], variables: new Map(), expanded: new Set(), paused: null };
  }

  /**
   * @param {object} deps
   * @param {() => object|null} deps.getApi window.jennyShell.workspaceDebug
   * @param {Function} [deps.jt]
   */
  function createIdeDebugSession(deps) {
    const d = deps || {};
    const jt = typeof d.jt === 'function' ? d.jt : fallbackJt;
    const listeners = new Set();
    let state = 'idle';
    let kind = null;
    let reason = '';
    let run = emptyRun();
    // Bumped whenever the program moves on: answers for an older generation are dropped.
    let generation = 0;
    // Bumped by a project switch: nothing that began before it may change what is shown after (JB-510).
    let rootEpoch = 0;
    // The project of the newest launch that began a session.
    let liveEpoch = 0;
    let watches = [];
    let nextWatchId = 1;
    let consoleLines = [];
    let consoleChars = 0;
    let lastError = null;
    // path -> [{ line, condition?, verified? }], the active project's.
    let breakpoints = new Map();
    const breakpointChains = new Map();
    let offEvent = null;
    let disposed = false;

    function emit(why) {
      for (const listener of [...listeners]) {
        try { listener(why); } catch (_error) { /* a listener's failure is its own */ }
      }
    }

    const api = () => d.getApi?.() || null;

    async function call(method, payload) {
      const target = api();
      if (typeof target?.[method] !== 'function') return { ok: false, code: 'unavailable' };
      try {
        const answer = await target[method](payload);
        return answer && typeof answer === 'object' ? answer : { ok: false, code: 'failed' };
      } catch (_error) {
        return { ok: false, code: 'failed' };
      }
    }

    function fail(answer) {
      lastError = { code: String(answer?.code || 'failed'), hint: answer?.hint ? String(answer.hint) : null, message: String(answer?.message || '') };
      emit('error');
      return answer;
    }

    // ---- console --------------------------------------------------------------------------

    function appendConsole(category, text) {
      const value = String(text || '');
      if (!value) return;
      consoleLines.push({ category, text: value });
      consoleChars += value.length;
      while (consoleLines.length > MAX_CONSOLE_LINES || (consoleChars > MAX_CONSOLE_CHARS && consoleLines.length > 1)) {
        consoleChars -= consoleLines.shift().text.length;
      }
      emit('console');
    }

    function clearConsole() {
      consoleLines = [];
      consoleChars = 0;
      emit('console');
    }

    // ---- the paused program -----------------------------------------------------------------

    function moveOn() {
      generation += 1;
      run = { ...emptyRun(), threadId: run.threadId };
      for (const watch of watches) Object.assign(watch, { result: '', type: '', variablesReference: 0, error: '' });
    }

    async function loadVariables(reference, gen = generation) {
      if (!Number.isInteger(reference) || reference <= 0) return;
      run.variables.set(reference, { loading: true, items: [], error: '' });
      emit('variables');
      const answer = await call('variables', { variablesReference: reference });
      if (gen !== generation) return;
      run.variables.set(reference, answer.ok
        ? { loading: false, items: Array.isArray(answer.variables) ? answer.variables : [], error: '' }
        : { loading: false, items: [], error: String(answer.code || 'failed') });
      emit('variables');
    }

    async function evaluateWatch(watch, gen = generation) {
      if (state !== 'paused') return;
      const answer = await call('evaluate', { expression: watch.expression, frameId: run.selectedFrameId ?? undefined });
      if (gen !== generation || !watches.includes(watch)) return;
      Object.assign(watch, answer.ok
        ? { result: String(answer.result ?? ''), type: String(answer.type || ''), variablesReference: Number(answer.variablesReference) || 0, error: '' }
        : { result: '', type: '', variablesReference: 0, error: String(answer.message || answer.code || 'failed') });
      emit('watch');
    }

    async function loadFrame(frameId, gen = generation) {
      run.selectedFrameId = frameId;
      run.scopes = [];
      run.variables = new Map();
      run.expanded = new Set();
      emit('frames');
      const answer = await call('scopes', { frameId });
      if (gen !== generation || run.selectedFrameId !== frameId) return;
      run.scopes = answer.ok && Array.isArray(answer.scopes) ? answer.scopes : [];
      emit('variables');
      // The first cheap scopes open by themselves (Locals, usually).
      for (const scope of run.scopes.filter((item) => !item.expensive && item.variablesReference > 0).slice(0, MAX_AUTO_SCOPES)) {
        run.expanded.add(scope.variablesReference);
        void loadVariables(scope.variablesReference, gen);
      }
      for (const watch of watches) void evaluateWatch(watch, gen);
    }

    async function onStopped(event) {
      moveOn();
      const gen = generation;
      run.threadId = Number.isInteger(event.threadId) ? event.threadId : run.threadId;
      reason = String(event.reason || '');
      emit('paused');
      const answer = await call('stackTrace', run.threadId === null ? {} : { threadId: run.threadId });
      if (gen !== generation) return;
      run.frames = answer.ok && Array.isArray(answer.frames) ? answer.frames : [];
      // The paused place is the first frame in the project (the top one may be a library's).
      const top = run.frames[0] || null;
      const here = run.frames.find((frame) => frame?.source?.path) || null;
      run.paused = here ? { path: here.source.path, line: here.line, name: here.name, top: here === top } : null;
      emit('paused');
      if (top) await loadFrame((here || top).id, gen);
    }

    function onEvent(event) {
      if (disposed || !event || typeof event !== 'object') return;
      switch (event.type) {
        case 'state':
          if (!STATES.has(event.state)) return;
          state = event.state;
          reason = String(event.reason || '');
          if (state !== 'paused') {
            if (run.paused || run.frames.length) moveOn();
          }
          if (state === 'idle') kind = null;
          emit('state');
          break;
        case 'stopped':
          state = 'paused';
          void onStopped(event);
          break;
        case 'continued':
          moveOn();
          if (state === 'paused') state = 'running';
          emit('state');
          break;
        case 'output':
          appendConsole(['stdout', 'stderr', 'important', 'console'].includes(event.category) ? event.category : 'console', event.text);
          break;
        case 'ended': {
          const code = Number.isInteger(event.code) ? event.code : null;
          appendConsole('session', code === null
            ? jt('ide.debug.console.ended', 'Debugging ended.')
            : jt('ide.debug.console.endedCode', 'Debugging ended (exit code {code}).', { code }));
          break;
        }
        default:
          break;
      }
    }

    // ---- actions ----------------------------------------------------------------------------

    /** Starts debugging `path` (project-relative). Answers the host's answer. */
    async function start(options) {
      const o = options || {};
      const payload = { path: String(o.path || ''), languageId: String(o.languageId || '') };
      if (Array.isArray(o.args)) payload.args = o.args.map(String);
      if (o.cwd) payload.cwd = String(o.cwd);
      if (o.stopOnEntry === true) payload.stopOnEntry = true;
      return launch('start', payload);
    }

    /** Row 224 C7: debugs a run target by id; main maps it to a launch. `file` fills `${file}`. */
    async function startTarget(options) {
      const o = options || {};
      const payload = { id: String(o.id || '') };
      if (o.file) payload.file = String(o.file);
      const answer = await launch('startTarget', payload);
      if (answer.ok && answer.envIgnored === true) {
        appendConsole('console', jt('ide.debug.targetEnvIgnored', "This target's own environment entries are not applied while debugging."));
      }
      return answer;
    }

    async function launch(method, payload) {
      const epoch = rootEpoch;
      lastError = null;
      if (state !== 'idle') return fail({ ok: false, code: 'busy' });
      clearConsole();
      moveOn();
      state = 'starting';
      liveEpoch = epoch; // from its start on: an older launch's late answer must not stop it (JB-676)
      emit('state');
      const answer = await call(method, payload);
      if (epoch !== rootEpoch) return abandon(answer, epoch);
      if (!answer.ok) {
        if (state === 'starting') state = 'idle';
        emit('state');
        return fail(answer);
      }
      const status = await call('status');
      if (epoch !== rootEpoch) return abandon(answer, epoch);
      kind = status?.kind || kind;
      if (state === 'starting') state = String(answer.state || 'running');
      emit('state');
      return answer;
    }

    // A launch answered after a project switch: its program must not run on unseen. A session
    // the new project has started since is left alone.
    async function abandon(answer, epoch) {
      if (answer.ok && liveEpoch <= epoch) await call('stop', {});
      return STALE;
    }

    const control = (method) => async (payload) => {
      const epoch = rootEpoch;
      lastError = null;
      const answer = await call(method, payload || {});
      return answer.ok || epoch !== rootEpoch ? answer : fail(answer);
    };
    const stepper = (method) => async () => {
      if (state !== 'paused') return { ok: false, code: 'not_paused' };
      return control(method)({ threadId: run.threadId ?? undefined });
    };

    async function selectFrame(frameId) {
      if (state !== 'paused' || !run.frames.some((frame) => frame.id === frameId)) return;
      await loadFrame(frameId);
    }

    function toggleExpand(reference) {
      if (!Number.isInteger(reference) || reference <= 0) return;
      if (run.expanded.has(reference)) {
        run.expanded.delete(reference);
        emit('variables');
        return;
      }
      run.expanded.add(reference);
      if (!run.variables.has(reference) || run.variables.get(reference).error) void loadVariables(reference);
      else emit('variables');
    }

    function addWatch(expression) {
      const text = String(expression || '').trim();
      if (!text || text.length > MAX_EXPRESSION_CHARS || watches.length >= MAX_WATCHES) return null;
      const watch = { id: nextWatchId, expression: text, result: '', type: '', variablesReference: 0, error: '' };
      nextWatchId += 1;
      watches = [...watches, watch];
      emit('watch');
      void evaluateWatch(watch);
      return watch.id;
    }

    function removeWatch(id) {
      const next = watches.filter((watch) => watch.id !== id);
      if (next.length === watches.length) return;
      watches = next;
      emit('watch');
    }

    /** Runs a console line in the selected frame and prints it and its result. */
    async function evaluateConsole(expression) {
      const text = String(expression || '').trim();
      if (!text || text.length > MAX_EXPRESSION_CHARS) return { ok: false, code: 'bad_expression' };
      appendConsole('input', `> ${text}`);
      if (state === 'idle' || state === 'starting' || state === 'stopping') {
        appendConsole('error', jt('ide.debug.console.noSession', 'Nothing is being debugged.'));
        return { ok: false, code: 'no_session' };
      }
      const epoch = rootEpoch;
      const answer = await call('evaluate', { expression: text, frameId: state === 'paused' ? run.selectedFrameId ?? undefined : undefined });
      if (epoch !== rootEpoch) return STALE;
      appendConsole(answer.ok ? 'result' : 'error', answer.ok ? String(answer.result ?? '') : String(answer.message || answer.code || 'failed'));
      return answer;
    }

    // ---- breakpoints -------------------------------------------------------------------------

    /** Reads the active project's breakpoints from main (after a project switch too). */
    async function loadBreakpoints() {
      const epoch = rootEpoch;
      const answer = await call('breakpoints');
      if (epoch !== rootEpoch) return;
      breakpoints = new Map();
      if (answer.ok && answer.files && typeof answer.files === 'object') {
        for (const [path, list] of Object.entries(answer.files)) {
          if (Array.isArray(list)) breakpoints.set(path, list.map((item) => ({ ...item, verified: false })));
        }
      }
      emit('breakpoints');
    }

    const getBreakpoints = (path) => (breakpoints.get(path) || []).map((item) => ({ ...item }));
    const hasBreakpoint = (path, line) => (breakpoints.get(path) || []).some((item) => item.line === line);
    const breakpointPaths = () => [...breakpoints.keys()];

    // One change per file at a time, in order.
    function setFileBreakpoints(path, list) {
      const file = String(path || '');
      if (!file) return Promise.resolve({ ok: false, code: 'bad_path' });
      const sorted = [...list].sort((a, b) => a.line - b.line);
      if (sorted.length) breakpoints.set(file, sorted.map((item) => ({ ...item, verified: false })));
      else breakpoints.delete(file);
      emit('breakpoints');
      const previous = breakpointChains.get(file) || Promise.resolve();
      const epoch = rootEpoch;
      const next = previous.then(async () => {
        // Main writes to whichever project is open: a change for the old one is not sent.
        if (epoch !== rootEpoch) return STALE;
        const answer = await call('setBreakpoints', { path: file, breakpoints: sorted.map(({ line, condition }) => (condition ? { line, condition } : { line })) });
        if (epoch !== rootEpoch) return STALE;
        if (!answer.ok) return fail(answer);
        // A newer change to this file wins over this answer.
        if (breakpointChains.get(file) !== next) return answer;
        const kept = Array.isArray(answer.breakpoints) ? answer.breakpoints : [];
        if (kept.length) breakpoints.set(file, sorted.map((item, index) => ({ ...item, verified: kept[index]?.verified === true })));
        emit('breakpoints');
        return answer;
      });
      breakpointChains.set(file, next);
      void next.finally(() => { if (breakpointChains.get(file) === next) breakpointChains.delete(file); });
      return next;
    }

    /** Adds a breakpoint on `line` of `path`, or removes the one there. */
    function toggleBreakpoint(path, line) {
      if (!Number.isInteger(line) || line < 1) return Promise.resolve({ ok: false, code: 'bad_line' });
      const current = breakpoints.get(path) || [];
      const next = current.some((item) => item.line === line)
        ? current.filter((item) => item.line !== line)
        : [...current, { line }];
      return setFileBreakpoints(path, next.map(({ line: at, condition }) => (condition ? { line: at, condition } : { line: at })));
    }

    // ---- life -------------------------------------------------------------------------------

    /** Listens to the host and reads the project's breakpoints. */
    function begin() {
      if (offEvent || disposed) return;
      const target = api();
      if (typeof target?.onEvent === 'function') offEvent = target.onEvent(onEvent) || null;
      const epoch = rootEpoch;
      void call('status').then((answer) => {
        if (epoch === rootEpoch && answer.ok && STATES.has(answer.state)) {
          state = answer.state;
          kind = answer.kind || null;
          emit('state');
        }
      });
      void loadBreakpoints();
    }

    /** A project switch: the old project's session was stopped in main; its views go. */
    function resetForRoot() {
      rootEpoch += 1;
      breakpoints = new Map();
      breakpointChains.clear();
      moveOn();
      state = 'idle';
      kind = null;
      reason = '';
      lastError = null;
      watches = [];
      clearConsole();
      emit('breakpoints');
      emit('state');
      void loadBreakpoints();
    }

    function getState() {
      return {
        state, kind, reason, lastError,
        threadId: run.threadId,
        frames: run.frames,
        selectedFrameId: run.selectedFrameId,
        scopes: run.scopes,
        variables: run.variables,
        expanded: run.expanded,
        paused: run.paused,
        watches,
        console: consoleLines,
      };
    }

    function onChange(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof offEvent === 'function') offEvent();
      offEvent = null;
      listeners.clear();
    }

    return {
      begin,
      start,
      startTarget,
      stop: control('stop'),
      restart: control('restart'),
      continue: stepper('continue'),
      next: stepper('next'),
      stepIn: stepper('stepIn'),
      stepOut: stepper('stepOut'),
      pause: async () => (state === 'running' ? control('pause')({ threadId: run.threadId ?? undefined }) : { ok: false, code: 'not_running' }),
      selectFrame,
      toggleExpand,
      addWatch,
      removeWatch,
      evaluateConsole,
      clearConsole,
      loadBreakpoints,
      getBreakpoints,
      hasBreakpoint,
      breakpointPaths,
      toggleBreakpoint,
      setFileBreakpoints,
      resetForRoot,
      getState,
      onChange,
      dispose,
    };
  }

  return { createIdeDebugSession };
});
