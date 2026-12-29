/* renderer/features/renderer-ide-run-scripts.js - "Run scripts" for the Workspace
 * IDE: a package.json npm-script picker + a language-keyed "Run this file"
 * (node/python/bash/…). Built PANEL-FREE - no new rail panel: the entry points
 * are two Monaco editor actions (jenny.run-file + jenny.run-script, both visible
 * in the F1 command palette + the right-click "jenny" group), a script picker on
 * the shared renderer-ide-picker-overlay (quick-open chrome), and
 * a statusbar running indicator + one-click kill (wired by the controller). Run
 * OUTPUT lands in the bottom panel's existing "run" view slot (renderRunPanel()).
 *
 * UIUX-014: each run/script is its OWN isolated main-process child, spawned via
 * the workspaceRunTask bridge (services/workspace-run-task-service.js) - NOT the
 * shared interactive workspace-terminal session. Main assigns the task's identity
 * (taskId) at spawn and stamps every onData/onExit event with it; completion is
 * the real OS process-exit event, never inferred from output content - nothing
 * left for a project script to spoof by printing a marker itself.
 *
 * Injection safety: the active file path AND the script name are single-quoted
 * (single quotes are literal in both PowerShell and POSIX shells) so a crafted
 * name like "$(calc).js" or a script key with metacharacters cannot trigger
 * command substitution - mirrors the renderer-ide-debug-inspector quoting
 * lesson. quoteArg() is SHELL-AWARE: an embedded quote is PowerShell-doubled
 * ('') on win32 and POSIX-escaped ('\'') elsewhere, matching the shell
 * workspace-run-task-runner.js's shellFor() actually spawns per platform -
 * '' would silently DROP the quote under sh (`'a''b'` parses to `ab`).
 *
 * Row 224 B5: two slots (renderer-ide-run-slots.js). Scripts and "Run this file" use the
 * run slot exactly as before; a target from the picker comes in through runTarget({ id }),
 * runs in the slot its kind names (build/configure: build; run/test: run) and shares the
 * scrollback, the footer and the problem matchers. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeRunScripts = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}
  // Outside-Workspace documents (row 137) have no Workspace path to run.
  const isOutsideKey = (key) => typeof key === 'string' && key.startsWith('outside://');

  const TOAST_KEY = 'ide:run';
  const RUN_MARKUP_SENTINEL = '__jenny-ide-run__';
  const MAX_OUTPUT_CHARS = 256 * 1024;
  const MAX_PICKER_ROWS = 50;
  // The start timeout (a hung bridge), the pre-ready event buffer (events that race the
  // start() reply) and the kill answers live per slot in renderer-ide-run-slots.js.

  // language id -> interpreter prefix (checked before the extension fallback so a
  // Monaco language override wins). Multi-token prefixes (npx tsx / go run) are
  // fine - the value is just prepended to the quoted path.
  const LANGUAGE_RUNNERS = {
    javascript: 'node',
    typescript: 'npx tsx',
    python: 'python',
    shellscript: 'bash',
    ruby: 'ruby',
    go: 'go run',
    php: 'php',
  };
  const EXTENSION_RUNNERS = {
    js: 'node', cjs: 'node', mjs: 'node',
    ts: 'npx tsx', mts: 'npx tsx', cts: 'npx tsx',
    py: 'python',
    sh: 'bash', bash: 'bash',
    rb: 'ruby',
    go: 'go run',
    php: 'php',
  };

  // What Windows runs by itself. These open in their own terminal (they may ask for input), in their own folder.
  const PROGRAM_EXTENSIONS = new Set(['exe', 'com', 'bat', 'cmd', 'ps1']);

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) {
      return globalRef[globalName];
    }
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

  // Shell-aware quoting: PowerShell doubles an embedded quote ('') but POSIX
  // sh silently drops it that way ('a''b' -> ab) - see header comment.
  function quoteArg(value, isPosixShell) {
    // PowerShell also ends a string at a curly single quote, which a file name may hold.
    const escaped = isPosixShell ? String(value).replace(/'/g, "'\\''") : String(value).replace(/['\u2018-\u201b]/g, '$&$&');
    return "'" + escaped + "'";
  }

  // One line that runs a program from its own folder, then ends the shell, so the terminal is free for the next Run.
  const SHELL_LINE_VOCABULARY = { powershell: ['& ', '; exit $LASTEXITCODE'], cmd: ['call ', ' & exit'], posix: ['', '; exit'] };
  function programCommand(shell, name) {
    const shellName = String(shell || '').toLowerCase();
    const family = shellName.includes('powershell') || shellName.includes('pwsh') ? 'powershell' : (shellName.includes('cmd') ? 'cmd' : 'posix');
    const [before, after] = SHELL_LINE_VOCABULARY[family];
    const program = { powershell: () => quoteArg('.\\' + name, false), cmd: () => '".\\' + name + '"', posix: () => quoteArg('./' + name, true) }[family]();
    return before + program + after;
  }

  function extensionOf(path) {
    const name = String(path || '').split('/').pop() || '';
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  }

  function baseNameOf(path) {
    return String(path || '').split('/').pop() || String(path || '');
  }

  function createIdeRunScripts(deps) {
    const options = deps || {};
    const getDom = typeof options.getDom === 'function' ? options.getDom : () => ({});
    const isActivePanel = typeof options.isActivePanel === 'function' ? options.isActivePanel : () => false;
    const escapeHtml = typeof options.escapeHtml === 'function'
      ? options.escapeHtml
      : (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
    const editorHost = options.editorHost || null;
    const getWorkspaceFsApi = typeof options.getWorkspaceFsApi === 'function' ? options.getWorkspaceFsApi : () => null;
    // Falls back to the real bridge namespace directly so the controller does not
    // need an extra wiring getter (renderer-ide-controller.js is at its file-size
    // ceiling); tests always inject an explicit fake.
    const getWorkspaceRunTaskApi = typeof options.getWorkspaceRunTaskApi === 'function'
      ? options.getWorkspaceRunTaskApi
      : () => (globalRef.window || globalRef).jennyShell?.workspaceRunTask || null;
    // Opens/reveals the bottom panel on the "run" view (controller wires it to
    // bottomPanel.open('run')) so run output is visible there.
    const openRunPanel = typeof options.openRunPanel === 'function' ? options.openRunPanel : noop;
    // W7c: the terminal bound to the group a run started from, read before the picker takes focus.
    // Each Run carries its own target from its entry point (a later Run cannot retarget it).
    // (options) -> a terminal handle, null when none is free, false when it would not start.
    const openTaskTerminal = typeof options.openTaskTerminal === 'function' ? options.openTaskTerminal : null;
    const getRunTarget = typeof options.getRunTarget === 'function' ? options.getRunTarget : () => '';
    // Fired on every running-state change so the controller can re-render the
    // statusbar indicator (wired to statusBar.render()).
    const onRunStateChange = typeof options.onRunStateChange === 'function' ? options.onRunStateChange : noop;
    const isDiffTabId = typeof options.isDiffTabId === 'function' ? options.isDiffTabId : () => false;
    // Saves one open file (controller wires fileLifecycle.saveFile); resolves true
    // only on a successful save. A dirty buffer is saved before it is run.
    const saveFile = typeof options.saveFile === 'function' ? options.saveFile : () => Promise.resolve(false);
    // Which shell main will spawn (workspace-run-task-runner.js shellFor):
    // win32 -> powershell.exe, else bash -c. quoteArg() needs this to escape
    // an embedded quote correctly for the ACTUAL target shell.
    const isPosixShell = !/^win/i.test(String(options.platform
      || (typeof navigator !== 'undefined' && navigator.platform)
      || (typeof process !== 'undefined' && process.platform) || ''));
    const appendClientLog = typeof options.appendClientLog === 'function' ? options.appendClientLog : noop;
    const showToastMessage = typeof options.showToastMessage === 'function' ? options.showToastMessage : noop;
    const actionButton = resolveModule('inventoryActionButton', '../inventory/action-button');
    const ansiStreamUtils = resolveModule('rendererAnsiStreamUtils', '../../shared/ansi-stream-utils');
    const terminalStreamUtils = resolveModule('rendererTerminalStreamUtils', '../shared/terminal-stream-utils');
    // R1: file:line references in process output paint as link buttons (rootPath = the project folder).
    const outputLinks = resolveModule('rendererIdeOutputLinks', './renderer-ide-output-links');
    // R2: tsc / eslint / pytest / traceback / node-stack lines become Problems (owner `task`).
    const taskProblems = resolveModule('rendererIdeTaskProblems', './renderer-ide-task-problems').createIdeTaskProblems?.({ editorHost, appendClientLog }) || null;
    // Row 224 B5: the build and run slots (renderer-ide-run-slots.js) and the target bridge.
    const runSlotsUtils = resolveModule('rendererIdeRunSlots', './renderer-ide-run-slots');
    const getWorkspaceTargetsApi = typeof options.getWorkspaceTargetsApi === 'function'
      ? options.getWorkspaceTargetsApi
      : () => (globalRef.window || globalRef).jennyShell?.workspaceTargets || null;
    // The project folder, so a target started in a subfolder still resolves paths from the root.
    const getRootPath = typeof options.getRootPath === 'function' ? options.getRootPath : () => '';
    const windowRef = options.windowRef || globalRef.window || globalRef;
    let outputRoot = '';
    let unbindLinks = null;
    // Frame scheduling for the coalesced paint: injectable for deterministic
    // tests, real rAF in the app, a synchronous fallback in jsdom/node.
    const { requestFrame, cancelFrame } = terminalStreamUtils.resolveFrameScheduler(options, globalRef);

    // The Run view's own host (row 40 W3: the workbench injects it); guarded by isActivePanel().
    function getMountEl() {
      return (typeof options.getMountEl === 'function' ? options.getMountEl() : null) || null;
    }

    // UIUX-035 follow-up: ANSI/OSC stripping goes through the shared incremental stateful
    // parser, one per slot: a build and a run interleave their chunks, and one stream's
    // open escape sequence must never swallow the other's text.
    const makeStripper = () => (typeof ansiStreamUtils?.createAnsiStreamStripper === 'function'
      ? ansiStreamUtils.createAnsiStreamStripper()
      : { push: (text) => String(text || ''), reset: noop });
    const strippers = { build: makeStripper(), run: makeStripper() };
    // Output is stored CLEANED as a bounded chunk list in one shared scrollback (both
    // slots append in arrival order); the "> <command>" header echo and "[run] …" notes are
    // ordinary chunks. Painting is rAF-coalesced incremental text-node appends via the
    // shared bounded painter (terminal-stream-utils), never a full rewrite per chunk.
    const painter = terminalStreamUtils.createBoundedScrollbackPainter({
      requestFrame,
      cancelFrame,
      maxChars: MAX_OUTPUT_CHARS,
      getScrollbackEl: () => getScrollbackEl(),
      linkify: typeof actionButton === 'function' && typeof outputLinks.createLinkedFragment === 'function'
        ? (doc, text) => outputLinks.createLinkedFragment(doc, text, { rootPath: outputRoot, actionButton, escapeHtml })
        : undefined,
      applyDroppedMarkers: (pre, dropped) => { pre.dataset.runDroppedChars = String(dropped); },
    });
    let unsubData = null;
    let unsubExit = null;
    let boundMount = null;
    let disposed = false;

    // F5 exit footer: owns each slot's latest record; Ask Jenny/Run again route out.
    const taskFooter = resolveModule('rendererIdeRunTaskFooter', './renderer-ide-run-task-footer').createRunTaskFooter?.({
      actionButton, escapeHtml, isRunning: (slot) => isRunning(slot), now: options.now,
      getOutput: () => { painter.sync(); return getScrollbackEl()?.textContent || ''; },
      onRunAgain: (run) => runAgain(run),
      onAskJenny: typeof options.onAskJenny === 'function' ? options.onAskJenny : noop,
    }) || { begin: noop, finish: noop, setNotice: noop, resetForRoot: noop, render: noop, handleClick: () => false, getLastRun: () => null, getRunLabel: () => 'Run' };

    const otherSlot = (slot) => (slot === 'build' ? 'run' : 'build');

    // UIUX-014: each slot's task identity, pre-ready buffer, start timeout and kill answer
    // live in the slots module; what a step shows lives here.
    const slots = runSlotsUtils.createRunSlots({
      getApi: () => getWorkspaceRunTaskApi(),
      startTimeoutMs: Number.isFinite(options.runStartTimeoutMs) ? options.runStartTimeoutMs : undefined,
      appendClientLog, toast, actionButton, terminalStreamUtils,
      hooks: {
        onBegin: (slot, request) => {
          // A task starting alone replaces the previous output; beside a live one it is appended.
          if (!slots.isRunning(otherSlot(slot))) {
            resetRunOutput();
            outputRoot = '';
          }
          taskFooter.begin({ slot, ...request.record });
          appendCleanText('> ' + request.header + '\n');
        },
        onStarted: (slot, result, request) => {
          const cwd = String(result.cwd || '');
          outputRoot = String(getRootPath() || '') || cwd;
          // The same script's previous problems clear once its new run has started.
          taskProblems?.beginRun(request.problemKey, {
            rootPath: outputRoot, cwdPath: cwd, lane: slot, problemMatcher: result.problemMatcher || request.problemMatcher,
          });
        },
        onOutput: (slot, chunk) => appendProcessOutput(slot, chunk),
        onFinished: (slot, outcome, payload) => {
          taskFooter.finish(outcome, slot);
          taskProblems?.endRun(slot);
          // The dead process can never finish an escape sequence it left open.
          strippers[slot].reset();
          appendCleanText(friendlyExitNote(payload));
        },
        onKilled: (slot) => {
          taskFooter.finish({ stopped: true }, slot);
          strippers[slot].reset();
          appendCleanText('\n[run] stopped');
        },
        onStartFailed: (slot, request) => markStartFailed(request.problemKey, slot),
        onRefused: (_slot, message) => taskFooter.setNotice(message),
        onNote: (text) => appendCleanText(text),
        onStateChange: () => emitRunStateChange(),
      },
    });

    function toast(message) {
      showToastMessage(message, { dedupeKey: TOAST_KEY });
    }

    // Any slot when `slot` is left out (the status bar's "Running…").
    function isRunning(slot) {
      return slots.isRunning(slot) === true;
    }

    /* ---- output rendering (bottom panel "run" slot) ---------------------- */

    function buildPanelMarkup() {
      if (typeof actionButton !== 'function') {
      return '<div class="ide-rail-placeholder">' + escapeHtml(jt('ide.runScripts.outputUnavailable', 'Run output is unavailable in this shell mode.')) + '</div>';
      }
      // Reuses the terminal panel's visual classes so the run view needs no new
      // CSS (consistent console chrome); a distinct data-attr namespace keeps the
      // click handlers separate from the terminal panel sharing this host.
      return '<div class="ide-terminal-panel ide-run-panel">'
        + slots.toolbarMarkup()
        + '<pre class="ide-terminal-scrollback ide-run-scrollback" data-ide-run-scrollback tabindex="0"></pre>'
        + '<div data-ide-run-footer></div>'
        + '</div>';
    }

    function getPanelEl() {
      const mount = getMountEl();
      if (!mount || !isActivePanel()) {
        return null;
      }
      return mount;
    }

    function getScrollbackEl() {
      return getPanelEl()?.querySelector?.('[data-ide-run-scrollback]') || null;
    }

    // Appends ALREADY-CLEAN text (stripped process output, header echo, or a
    // [run] note) to the shared bounded painter (drop-oldest past the cap,
    // running total surfaced as dataset.runDroppedChars — never silent).
    function appendCleanText(text) {
      const cleaned = String(text || '');
      if (!cleaned) {
        return;
      }
      painter.append(cleaned);
      painter.schedule();
    }

    function appendProcessOutput(slot, chunk) {
      const text = strippers[slot].push(chunk).replace(/\r(?!\n)/g, '');
      taskProblems?.push(text, slot);
      appendCleanText(text);
    }

    // Full reset: a task starting alone REPLACES the previous output, and the
    // toolbar Clear empties the panel. The parser reset matters as much as the
    // text reset — a fresh run must never inherit a mid-escape-sequence state
    // from whatever the old process left dangling.
    function resetRunOutput() {
      strippers.build.reset();
      strippers.run.reset();
      painter.reset();
    }

    // Called by the bottom panel's render pass (run branch) AND after each
    // state change so the toolbar/status track both slots.
    function renderRunPanel() {
      const mount = getPanelEl();
      if (!mount) {
        return;
      }
      if (mount.__jennyIdeRailMarkup !== RUN_MARKUP_SENTINEL) {
        mount.innerHTML = buildPanelMarkup();
        mount.__jennyIdeRailMarkup = RUN_MARKUP_SENTINEL;
      }
      painter.syncIfPending(); // collapse any pending frame so the DOM is current
      slots.syncToolbar(mount);
      taskFooter.render(mount.querySelector('[data-ide-run-footer]'));
    }

    // A running-state change repaints the run panel (kill/clear toolbar state)
    // AND the statusbar indicator (the controller wires onRunStateChange).
    function emitRunStateChange() {
      renderRunPanel();
      onRunStateChange();
    }

    /* ---- run-task bridge (UIUX-014: main-owned identity/exit) ------------ */

    function friendlyExitNote(payload) {
      if (payload && payload.errorCode) {
        return '\n[run] ' + (payload.message || jt('ide.runScripts.taskCouldNotRun', 'the task could not run'));
      }
      const code = payload && payload.code != null ? String(payload.code) : '';
      if (payload && payload.status === 'killed') {
        return '\n[run] stopped';
      }
      return code && code !== '0' ? jt('ide.runScripts.exitedWithCode', '\n[run] exited with code {code}', { code }) : '\n[run] finished';
    }

    // Main wires a child's output synchronously inside start(), before its reply,
    // so events can arrive before the taskId: the slots buffer them until it is known.
    function ensureSubscribed() {
      const api = getWorkspaceRunTaskApi();
      if (!api) {
        return;
      }
      if (!unsubData && typeof api.onData === 'function') {
        unsubData = api.onData(slots.handleData) || null;
      }
      if (!unsubExit && typeof api.onExit === 'function') {
        unsubExit = api.onExit(slots.handleExit) || null;
      }
    }

    // A failed start: the footer says so, and the script's previous problems go with it
    // (they belong to a run that is no longer the latest one).
    function markStartFailed(label, slot = 'run') {
      taskFooter.finish({ startFailed: true }, slot);
      taskProblems?.beginRun(label, { lane: slot });
      taskProblems?.endRun(slot);
    }

    async function dispatch(commandString, label, filePath = '', target = '') {
      if (disposed) {
        return undefined;
      }
      if (isRunning('run')) {
        toast(jt('ide.runScripts.taskAlreadyRunning', 'A task is already running. Stop it first.'));
        return undefined;
      }
      const api = getWorkspaceRunTaskApi();
      if (!api || typeof api.start !== 'function' || typeof api.kill !== 'function') {
        toast(jt('ide.runScripts.terminalUnavailable', 'The workspace terminal is unavailable in this shell mode.'));
        return undefined;
      }
      ensureSubscribed();
      openRunPanel(target);
      return slots.dispatch('run', {
        label,
        header: label,
        problemKey: label,
        record: { script: label, command: commandString, path: filePath },
        start: () => api.start({ command: commandString, label }),
      });
    }

    // A refused start's message (or "nothing to build") as the footer line; nothing else changes.
    function showNotice(message) {
      taskFooter.setNotice(message);
      openRunPanel(getRunTarget());
      renderRunPanel();
    }

    // Row 224 B5: a target from the picker. The renderer sends its id only; main finds it,
    // picks its folder and environment, and answers the task id. A refusal is a footer line.
    // Resolves { started, outcome } (outcome: { ok, code, stopped, startFailed } at its end).
    async function runTarget(target) {
      const item = target || {};
      const id = String(item.id || '');
      const refused = { started: false, outcome: Promise.resolve({ ok: false, code: null, stopped: false, startFailed: true }) };
      if (disposed || !id) {
        return refused;
      }
      const slot = runSlotsUtils.slotForKind(item.kind);
      if (isRunning(slot)) {
        showNotice(slot === 'build'
          ? jt('ide.runSlots.buildBusy', 'A build is already running. Stop it, or wait for it to finish.')
          : jt('ide.runSlots.runBusy', 'A task is already running. Stop it, or wait for it to finish.'));
        return refused;
      }
      const targetsApi = getWorkspaceTargetsApi();
      const api = getWorkspaceRunTaskApi();
      if (!targetsApi || typeof targetsApi.start !== 'function' || !api || typeof api.kill !== 'function') {
        showNotice(jt('ide.runSlots.targetsUnavailable', 'Project targets are unavailable in this shell mode.'));
        return refused;
      }
      ensureSubscribed();
      openRunPanel(getRunTarget());
      const label = String(item.label || id);
      const display = String(item.display || label);
      return slots.dispatch(slot, {
        deferBegin: true,
        label,
        header: display,
        problemKey: `target:${id}`,
        problemMatcher: item.problemMatcher,
        record: { slot, script: label, command: display, name: runSlotsUtils.slotName(slot, label), targetId: id, kind: String(item.kind || ''), display },
        start: () => targetsApi.start({ id }),
      });
    }

    // Run again: a target by id, a file run (saved first) or a script, as it was started.
    function runAgain(run) {
      if (run.targetId) {
        return runTarget({ id: run.targetId, kind: run.kind, label: run.script, display: run.display });
      }
      return run.path && editorHost?.isDirty?.(run.path) === true
        ? saveThenRun(run.path, run.command, run.script)
        : dispatch(run.command, run.script, run.path);
    }

    // One-click Stop for one slot (the run slot by default).
    function kill(slot = 'run') {
      slots.kill(slot);
    }

    /* ---- run entry points ----------------------------------------------- */

    function runnerFor(path) {
      const language = editorHost?.getActiveLanguageId?.() || '';
      if (LANGUAGE_RUNNERS[language]) {
        return LANGUAGE_RUNNERS[language];
      }
      return EXTENSION_RUNNERS[extensionOf(path)] || null;
    }

    const isProgram = (path) => !isPosixShell && Boolean(openTaskTerminal) && PROGRAM_EXTENSIONS.has(extensionOf(path));

    // Whether Run is offered for a file that need not be open (the Explorer, a tab, "cannot be shown").
    function canRunFile(path) {
      return Boolean(path) && !isDiffTabId(path) && !isOutsideKey(path) && (isProgram(path) || Boolean(EXTENSION_RUNNERS[extensionOf(path)]));
    }

    function runFile(path) {
      if (!canRunFile(path)) return undefined;
      return isProgram(path) ? runProgram(path) : runWith(EXTENSION_RUNNERS[extensionOf(path)], path, getRunTarget());
    }

    async function runProgram(path) {
      if (editorHost?.isDirty?.(path) === true && !(await saveBeforeRun(path))) return false;
      const name = baseNameOf(path);
      const cwd = path.slice(0, Math.max(0, path.length - name.length - 1));
      const terminal = await Promise.resolve(openTaskTerminal({ cwd })).catch(() => false);
      if (disposed) return false;
      if (!terminal) {
        toast(terminal === null
          ? jt('ide.runScripts.noFreeTerminal', 'All terminals are in use. Close one, then run {name} again.', { name })
          : jt('ide.runScripts.terminalDidNotStart', 'A terminal could not start, so {name} was not run.', { name }));
        return false;
      }
      const sent = await terminal.sendCommand((shell) => programCommand(shell, name)) === true;
      if (!sent) toast(jt('ide.runScripts.programNotSent', '{name} could not be run.', { name }));
      return sent;
    }

    function runActiveFile() {
      const target = getRunTarget();
      const path = editorHost?.getActivePath?.() || '';
      if (!path) {
        return;
      }
      if (isDiffTabId(path)) {
        toast(jt('ide.runScripts.openFileToRun', 'Open the file itself (not a diff or preview tab) to run it.'));
        return;
      }
      if (isOutsideKey(path)) {
        toast(jt('ide.outside.notRunnable', 'Files outside the Workspace can’t be run or debugged from Jenny.'));
        return;
      }
      if (isProgram(path)) return runProgram(path);
      const runner = runnerFor(path);
      if (!runner) {
        const ext = extensionOf(path);
        toast(ext ? jt('ide.runScripts.unsupportedExtension', "Running .{extension} files isn't supported yet.", { extension: ext }) : jt('ide.runScripts.unsupportedFileType', "Running this kind of files isn't supported yet."));
        return undefined;
      }
      return runWith(runner, path, target);
    }

    function runWith(runner, path, target) {
      const command = `${runner} ${quoteArg(path, isPosixShell)}`;
      const label = `${runner} ${baseNameOf(path)}`;
      // The task runs the SAVED file, so persist the visible buffer first. A clean
      // buffer dispatches synchronously, exactly as before.
      return editorHost?.isDirty?.(path) === true ? saveThenRun(path, command, label, target) : dispatch(command, label, path, target);
    }

    async function saveBeforeRun(path) {
      const saved = await Promise.resolve(saveFile(path)).then((ok) => ok === true, () => false);
      if (disposed) return false;
      if (!saved) toast(jt('ide.runScripts.saveBeforeRunFailed', 'Could not save {path}, so it was not run.', { path }));
      return saved;
    }

    async function saveThenRun(path, command, label, target = '') {
      return await saveBeforeRun(path) ? dispatch(command, label, path, target) : undefined;
    }

    function runScript(name, target = '') {
      const scriptName = String(name || '');
      if (!scriptName) {
        return undefined;
      }
      return dispatch(`npm run ${quoteArg(scriptName, isPosixShell)}`, `npm run ${scriptName}`, '', target);
    }

    // Reads package.json via workspaceFs.readFile and extracts the scripts map.
    // Degrades on every failure mode (no bridge / no file / malformed JSON /
    // no scripts) to a tagged empty result the caller turns into a friendly toast.
    async function detectScripts() {
      const api = getWorkspaceFsApi();
      if (!api || typeof api.readFile !== 'function') {
        return { scripts: [], error: 'unavailable' };
      }
      let content;
      try {
        const payload = await api.readFile({ path: 'package.json' });
        content = payload && typeof payload.content === 'string' ? payload.content : '';
      } catch (error) {
        appendClientLog('INFO', 'ide.run.no_package_json', { message: messageOf(error) });
        return { scripts: [], error: 'not-found' };
      }
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch (_error) {
        return { scripts: [], error: 'parse' };
      }
      const scriptsObj = parsed && typeof parsed.scripts === 'object' && parsed.scripts ? parsed.scripts : null;
      if (!scriptsObj) {
        return { scripts: [], error: 'empty' };
      }
      const scripts = Object.keys(scriptsObj)
        .filter((name) => typeof scriptsObj[name] === 'string')
        .map((name) => ({ name, command: String(scriptsObj[name]) }));
      return { scripts, error: scripts.length ? '' : 'empty' };
    }

    function scriptUnavailableMessage(error) {
      switch (error) {
        case 'not-found':
      return jt('ide.runScripts.noPackageJson', 'No package.json found in this workspace.');
        case 'parse':
      return jt('ide.runScripts.packageJsonInvalid', 'package.json could not be parsed.');
        case 'unavailable':
      return jt('ide.runScripts.fileAccessUnavailable', 'Workspace file access is unavailable in this shell mode.');
        default:
      return jt('ide.runScripts.noPackageScripts', 'package.json has no "scripts" to run.');
      }
    }

    // preferBuild: Tasks > Run Build Task runs the package's `build` script directly.
    async function pickAndRunScript(preferBuild = false) {
      const target = getRunTarget();
      const { scripts, error } = await detectScripts();
      if (!scripts.length) {
        toast(scriptUnavailableMessage(error));
        return undefined;
      }
      if (preferBuild === true && scripts.some((script) => script.name === 'build')) return runScript('build', target);
      return openScriptPicker(scripts, target);
    }

    // Tasks: Run Build Task - the package.json `build` script when present, else the picker.
    const runBuildTask = () => pickAndRunScript(true);

    /* ---- script picker (the shared picker overlay, quick-open chrome) ----- */

    let pickerScripts = [];
    let pickerTarget = '';

    function buildPickerRow(script, index, selected) {
      return `<div class="ide-picker-row ide-quick-open-row${selected ? ' ide-picker-row--selected ide-quick-open-row--selected' : ''}"`
        + ` role="option" aria-selected="${selected ? 'true' : 'false'}"`
        + ` data-ide-run-script="${escapeHtml(script.name)}" title="${escapeHtml(script.command)}">`
        + `<span class="ide-picker-name ide-quick-open-name">${escapeHtml(script.name)}</span>`
        + `<span class="ide-picker-path ide-quick-open-path">${escapeHtml(script.command)}</span>`
        + '</div>';
    }

    function matchScripts(query) {
      const needle = String(query || '').toLowerCase();
      return (needle
        ? pickerScripts.filter((s) => s.name.toLowerCase().includes(needle) || s.command.toLowerCase().includes(needle))
        : pickerScripts
      ).slice(0, MAX_PICKER_ROWS);
    }

    const picker = resolveModule('rendererIdePickerOverlay', './renderer-ide-picker-overlay').createIdePickerOverlay?.({
      getDom,
      overlayClass: 'ide-quick-open',
      panelClass: 'ide-quick-open-panel',
      fieldClass: 'ide-quick-open-field',
      resultsClass: 'ide-quick-open-results',
      placeholder: jt('ide.runScripts.runNpmScriptEllipsis', 'Run npm script…'),
      ariaLabel: jt('ide.runScripts.runNpmScript', 'Run npm script'),
      resultsAriaLabel: escapeHtml(jt('ide.runScripts.npmScriptsLabel', 'npm scripts')),
      inputDataset: { 'ide-run-picker-input': '1' },
      inputSelector: '[data-ide-run-picker-input]',
      rowSelector: '[data-ide-run-script]',
      selectedRowSelector: '.ide-quick-open-row--selected',
      callbacks: {
        computeMatches: matchScripts,
        buildRowMarkup: buildPickerRow,
        isLoading: () => false,
        renderEmptyStatus: () => '<div class="ide-picker-status ide-quick-open-status">' + escapeHtml(jt('ide.runScripts.noMatchingScripts', 'No matching scripts.')) + '</div>',
        onSubmit: (script, { close }) => {
          close();
          if (script) runScript(script.name, pickerTarget);
        },
        onRowClick: (rowEl, { close }) => {
          close();
          runScript(rowEl.dataset.ideRunScript || '', pickerTarget);
        },
        onClosed: () => editorHost?.focus?.(),
      },
    }) || null;

    function openScriptPicker(scripts, target = '') {
      pickerScripts = Array.isArray(scripts) ? scripts.slice() : [];
      pickerTarget = target;
      if (!picker || !picker.open()) {
        toast(jt('ide.runScripts.pickerUnavailable', 'The script picker is unavailable in this view.'));
      }
    }

    /* ---- registration / lifecycle --------------------------------------- */

    function registerActions() {
      if (typeof editorHost?.addEditorAction !== 'function') {
        return;
      }
      // selection intents take 1-7, word-wrap 3, debug 8; run follows at 9/10.
      editorHost.addEditorAction({
        id: 'jenny.run-file',
        label: jt('ide.runScripts.runThisFile', 'Run this file'),
        contextMenuGroupId: 'jenny',
        contextMenuOrder: 9,
        run: () => runActiveFile(),
      });
      editorHost.addEditorAction({
        id: 'jenny.run-script',
        label: jt('ide.runScripts.runNpmScriptEllipsis', 'Run npm script…'),
        contextMenuGroupId: 'jenny',
        contextMenuOrder: 10,
        run: () => pickAndRunScript(),
      });
    }

    function handleRunClick(event) {
      if (!isActivePanel()) {
        return;
      }
      if (taskFooter.handleClick(event)) {
        return;
      }
      const action = event.target?.closest?.('[data-ide-run-action]');
      if (!action) {
        return;
      }
      const kind = action.dataset.ideRunAction;
      if (kind === 'kill') {
        kill(action.dataset.ideRunSlot || 'run');
      } else if (kind === 'clear') {
        resetRunOutput();
      }
    }

    function bindEvents() {
      ensureSubscribed();
      const mount = getMountEl();
      // The run view owns its host (#wbView-run); binding
      // on the persistent host (not its churned children) keeps the listener alive
      // across innerHTML repaints, and the isActivePanel guard scopes it.
      if (mount && mount !== boundMount) {
        unbindLinks?.();
        boundMount = mount;
        mount.addEventListener('click', handleRunClick);
        unbindLinks = outputLinks.bindOutputLinkClicks?.(mount, { windowRef, appendClientLog }) || null;
      }
    }

    // Root switch: main tears the old root's task down; the row must not keep
    // describing it. Every in-flight dispatch / late answer is fenced out, and
    // the output, running flag and unconfirmed warning reset with the footer.
    function resetForRoot() {
      if (disposed) return;
      slots.resetForRoot();
      resetRunOutput();
      taskProblems?.clearAll();
      taskFooter.resetForRoot();
      emitRunStateChange();
    }

    function dispose() {
      disposed = true;
      slots.dispose();
      painter.cancel();
      if (boundMount) {
        boundMount.removeEventListener('click', handleRunClick);
        boundMount = null;
      }
      unbindLinks?.();
      unbindLinks = null;
      try {
        unsubData?.();
      } catch (_error) { /* already gone */ }
      unsubData = null;
      try {
        unsubExit?.();
      } catch (_error) { /* already gone */ }
      unsubExit = null;
      picker?.dispose();
      taskProblems?.dispose();
      // The task is main-process-owned; leaving the view does not kill it - main
      // also participates in root-switch/shutdown teardown (workspace-root-
      // runtime.js / runtime-shutdown.js), so a still-running task is never
      // orphaned even if the renderer never calls kill() explicitly.
    }

    return {
      bindEvents,
      canRunFile,
      detectScripts,
      dispose,
      getLastRun: () => taskFooter.getLastRun(),
      getRunLabel: () => taskFooter.getRunLabel(),
      getSlot: (slot) => slots.get(slot),
      getTaskProblems: () => taskProblems,
      isRunning,
      kill,
      openScriptPicker,
      pickAndRunScript,
      registerActions,
      renderRunPanel,
      resetForRoot,
      runActiveFile,
      runBuildTask,
      runFile,
      runScript,
      runTarget,
      showNotice,
    };
  }

  return {
    createIdeRunScripts,
  };
});
