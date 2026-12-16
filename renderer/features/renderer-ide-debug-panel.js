/* renderer/features/renderer-ide-debug-panel.js - row 224 C6: the Debug tab of the Workspace
 * IDE's bottom panel (owner decision D18). One header row holds the paused place and the step
 * buttons; below it three columns sit side by side: the call stack, the variables (with watch
 * expressions) and the debug console.
 *
 * The panel owns no session logic. It reads session.getState() and calls the session's actions
 * (continue, next, selectFrame, addWatch, evaluateConsole and so on). The skeleton (toolbar,
 * columns, the two inputs) is built once per mount element; later renders update the parts in
 * place, so the console input keeps its focus, caret and typed text. Changes are coalesced: a
 * burst of session notifications renders once. One click and one keydown listener on the mount
 * element dispatch by data-ide-debug-* attributes. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeDebugPanel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const fallbackJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};

  const MAX_VARIABLE_ROWS = 2000;
  const MAX_INDENT = 12;
  const MAX_HISTORY = 50;
  const MAX_MESSAGE_CHARS = 300;
  const CONSOLE_CATEGORIES = new Set(['stdout', 'stderr', 'important', 'console', 'input', 'result', 'error', 'session']);

  function resolvePrimitive(injected, globalName, requirePath) {
    if (typeof injected === 'function') return injected;
    if (typeof globalRef[globalName] === 'function') return globalRef[globalName];
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return null;
  }

  function fallbackEscape(value) {
    return String(value == null ? '' : value)
      .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  }

  const lastSegment = (path) => String(path || '').split(/[\\/]/).filter(Boolean).pop() || String(path || '');

  /** The words for a failed start or control call, by the host's error code and hint. */
  function describeDebugError(error, translate) {
    const jt = typeof translate === 'function' ? translate : fallbackJt;
    const e = error || {};
    const code = String(e.code || 'unknown');
    const hint = String(e.hint || '');
    switch (code) {
      case 'needs_trust':
        return jt('ide.debug.error.needsTrust', 'Allow language tools for this project first: use the language item in the status bar.');
      case 'not_found':
      case 'unsupported_program':
      case 'bad_override':
        if (hint === 'install_debugpy') return jt('ide.debug.error.installDebugpy', "debugpy is not installed for this project's Python. Install it with: python -m pip install debugpy");
        if (hint === 'install_lldb_dap') return jt('ide.debug.error.installLldbDap', 'lldb-dap was not found. Install LLVM, or set its program in Settings > Editor.');
        if (hint === 'install_gdb') return jt('ide.debug.error.installGdb', 'gdb was not found. Install gdb 14 or later, or set its program in Settings > Editor.');
        if (hint === 'install_node') return jt('ide.debug.error.installNode', "Node.js was not found on this project's PATH.");
        return jt('ide.debug.error.noDebugger', 'No debugger was found for this file.');
      case 'unsupported_language':
        return jt('ide.debug.error.unsupportedLanguage', 'Files of this language cannot be debugged yet.');
      case 'bad_program':
        return jt('ide.debug.error.badProgram', 'The file to debug must be saved inside the project.');
      case 'bad_cwd':
        return jt('ide.debug.error.badCwd', 'The working folder must be inside the project.');
      case 'busy':
        return jt('ide.debug.error.busy', 'A debug session is already running. Stop it first.');
      case 'disabled':
        return jt('ide.debug.error.disabled', 'Debugging is turned off.');
      case 'no_root':
        return jt('ide.debug.error.noRoot', 'Open a project folder first.');
      case 'adapter_failed': {
        const base = jt('ide.debug.error.adapterFailed', 'The debugger stopped while starting.');
        return hint === 'install_debugpy' ? `${base} ${jt('ide.debug.error.adapterFailedDebugpy', "Install debugpy for this project's Python.")}` : base;
      }
      case 'launch_failed': {
        const message = String(e.message || '').slice(0, MAX_MESSAGE_CHARS);
        return message
          ? jt('ide.debug.error.launchFailedWithMessage', 'The program could not be started: {message}', { message })
          : jt('ide.debug.error.launchFailed', 'The program could not be started.');
      }
      default:
        return jt('ide.debug.error.generic', 'Debugging could not start ({code}).', { code });
    }
  }

  /**
   * @param {object} deps getMountEl, isActivePanel, session, escapeHtml, actionButton, textField,
   *   jt, onOpenFrame(path, line), getStartHint()
   */
  function createIdeDebugPanel(deps) {
    const options = deps || {};
    const getMountEl = typeof options.getMountEl === 'function' ? options.getMountEl : () => null;
    const isActivePanel = typeof options.isActivePanel === 'function' ? options.isActivePanel : () => true;
    const session = options.session || {};
    const jt = typeof options.jt === 'function' ? options.jt : fallbackJt;
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : fallbackEscape;
    const actionButton = resolvePrimitive(options.actionButton, 'inventoryActionButton', '../inventory/action-button');
    const textField = resolvePrimitive(options.textField, 'inventoryTextField', '../inventory/text-field');
    const onOpenFrame = typeof options.onOpenFrame === 'function' ? options.onOpenFrame : () => {};
    const getStartHint = typeof options.getStartHint === 'function' ? options.getStartHint : () => '';
    const frameSource = (() => {
      const view = (typeof options.getMountEl === 'function' && options.getMountEl()?.ownerDocument?.defaultView) || globalRef;
      if (typeof options.requestFrame === 'function') return [options.requestFrame, options.cancelFrame];
      if (typeof view.requestAnimationFrame === 'function') return [(fn) => view.requestAnimationFrame(fn), (id) => view.cancelAnimationFrame?.(id)];
      return [(fn) => setTimeout(fn, 16), (id) => clearTimeout(id)];
    })();
    const requestFrame = frameSource[0];
    const cancelFrame = typeof frameSource[1] === 'function' ? frameSource[1] : () => {};

    let built = null; // { mount, root, status, buttons, regions }
    let painted = new Map(); // region element -> the markup last written
    let scheduled = false;
    let frameHandle = null; // a console-only repaint waiting for the next frame
    let disposed = false;
    let off = null;
    // What was typed into the console here, oldest first; `cursor` walks it, `draft` holds the line being typed.
    const history = [];
    let cursor = -1;
    let draft = '';

    const run = (name, ...args) => (typeof session[name] === 'function' ? session[name](...args) : undefined);

    // ---- skeleton -----------------------------------------------------------------------------

    const BUTTONS = [
      { slot: 'primary', action: 'continue', label: () => jt('ide.debug.button.continue', 'Continue'), title: () => jt('ide.debug.title.continue', 'Continue (F5)') },
      { slot: 'next', action: 'next', label: () => jt('ide.debug.button.stepOver', 'Step over'), title: () => jt('ide.debug.title.stepOver', 'Step over (F10)') },
      { slot: 'stepIn', action: 'stepIn', label: () => jt('ide.debug.button.stepIn', 'Step into'), title: () => jt('ide.debug.title.stepIn', 'Step into (F11)') },
      { slot: 'stepOut', action: 'stepOut', label: () => jt('ide.debug.button.stepOut', 'Step out'), title: () => jt('ide.debug.title.stepOut', 'Step out (Shift+F11)') },
      { slot: 'restart', action: 'restart', label: () => jt('ide.debug.button.restart', 'Restart'), title: () => jt('ide.debug.title.restart', 'Restart (Ctrl+Shift+F5)') },
      { slot: 'stop', action: 'stop', label: () => jt('ide.debug.button.stop', 'Stop'), title: () => jt('ide.debug.title.stop', 'Stop (Shift+F5)') },
    ];

    function buttonMarkup(spec) {
      return actionButton({
        plain: true,
        className: 'ide-terminal-button',
        title: spec.title(),
        trustedHtml: escapeHtml(spec.label()),
        disabled: true,
        dataset: { 'ide-debug-action': spec.action, 'ide-debug-slot': spec.slot },
      });
    }

    function fieldMarkup(kind, placeholder, ariaLabel) {
      return textField({
        className: 'ide-debug-field',
        placeholder,
        ariaLabel,
        maxLength: 10000,
        spellcheck: false,
        dataset: { 'ide-debug-input': kind },
      });
    }

    function section(label, headExtra, body, extraClass) {
      return `<section class="ide-debug-section${extraClass || ''}" role="region" aria-label="${escapeHtml(label)}">`
        + `<h4 class="ide-scm-group-title"><span>${escapeHtml(label)}</span>${headExtra}</h4>${body}</section>`;
    }

    function skeletonMarkup() {
      const clear = actionButton({
        plain: true,
        className: 'ide-debug-clear',
        title: jt('ide.debug.clearConsole.title', 'Clear the console'),
        trustedHtml: escapeHtml(jt('ide.debug.clearConsole', 'Clear')),
        dataset: { 'ide-debug-action': 'clearConsole' },
      });
      const stack = section(jt('ide.debug.callStack', 'Call stack'), '',
        `<div class="ide-debug-list" role="listbox" aria-label="${escapeHtml(jt('ide.debug.callStack', 'Call stack'))}" data-ide-debug-region="frames"></div>`);
      const variables = section(jt('ide.debug.variables', 'Variables'), '',
        `<div class="ide-debug-subtitle">${escapeHtml(jt('ide.debug.watch', 'Watch'))}</div>`
        + '<div data-ide-debug-region="watches"></div>'
        + fieldMarkup('watch', jt('ide.debug.watch.placeholder', 'Add expression'), jt('ide.debug.watch.label', 'Add a watch expression'))
        + '<div data-ide-debug-region="scopes"></div>');
      const consoleSection = section(jt('ide.debug.console', 'Console'), clear,
        '<div class="ide-debug-console" role="log" aria-live="polite" data-ide-debug-region="console"></div>'
        + fieldMarkup('console', jt('ide.debug.console.placeholder', 'Evaluate an expression'), jt('ide.debug.console.label', 'Debug console input')),
      ' ide-debug-section--console');
      return '<div class="ide-debug-panel">'
        + '<div class="ide-terminal-toolbar ide-debug-toolbar">'
        + '<span class="ide-terminal-status" data-ide-debug-status></span>'
        + `<span class="ide-terminal-toolbar-actions">${BUTTONS.map(buttonMarkup).join('')}</span></div>`
        + `<div class="ide-debug-columns">${stack}${variables}${consoleSection}</div>`
        + '</div>';
    }

    function ensureBuilt(mount) {
      if (built && built.mount === mount && mount.contains(built.root)) return true;
      if (!actionButton || !textField) return false;
      unbind();
      mount.innerHTML = skeletonMarkup();
      const rootEl = mount.firstElementChild;
      const regions = {};
      for (const el of rootEl.querySelectorAll('[data-ide-debug-region]')) regions[el.dataset.ideDebugRegion] = el;
      const buttons = {};
      for (const el of rootEl.querySelectorAll('[data-ide-debug-slot]')) buttons[el.dataset.ideDebugSlot] = el;
      built = { mount, root: rootEl, status: rootEl.querySelector('[data-ide-debug-status]'), buttons, regions };
      painted = new Map();
      mount.addEventListener('click', handleClick);
      mount.addEventListener('keydown', handleKeydown);
      return true;
    }

    function unbind() {
      if (!built) return;
      built.mount.removeEventListener('click', handleClick);
      built.mount.removeEventListener('keydown', handleKeydown);
      built = null;
    }

    // ---- painting -----------------------------------------------------------------------------

    function focusKeyOf(el) {
      const active = el.ownerDocument?.activeElement;
      if (!active || active === el || !el.contains(active)) return null;
      for (const attr of ['data-ide-debug-frame', 'data-ide-debug-var']) {
        if (active.hasAttribute(attr)) return { attr, value: active.getAttribute(attr) };
      }
      return null;
    }

    function restoreFocus(el, focusKey) {
      if (!focusKey) return;
      const target = [...el.querySelectorAll(`[${focusKey.attr}]`)].find((node) => node.getAttribute(focusKey.attr) === focusKey.value);
      if (target) target.focus();
    }

    // Writes a list region only when its markup changed; a focused row keeps focus.
    function setRegion(el, markup) {
      if (painted.get(el) === markup) return false;
      const focusKey = focusKeyOf(el);
      el.innerHTML = markup;
      painted.set(el, markup);
      restoreFocus(el, focusKey);
      return true;
    }

    const note = (text, extra) => `<div class="ide-debug-row ide-debug-row--note${extra || ''}">${escapeHtml(text)}</div>`;

    function paintToolbar(s) {
      const state = s.state;
      const { status, buttons } = built;
      let text;
      let warn = false;
      let failed = false;
      let title = '';
      if (state === 'idle' && s.lastError) {
        text = describeDebugError(s.lastError, jt);
        failed = true;
      } else if (state === 'starting') {
        text = jt('ide.debug.status.starting', 'Starting...');
      } else if (state === 'running') {
        text = jt('ide.debug.status.running', 'Running');
      } else if (state === 'stopping') {
        text = jt('ide.debug.status.stopping', 'Stopping...');
      } else if (state === 'paused') {
        warn = true;
        if (s.paused) {
          text = jt('ide.debug.status.pausedAt', 'Paused at {place}', { place: `${lastSegment(s.paused.path)}:${s.paused.line}` });
          title = String(s.paused.path || '');
        } else {
          text = jt('ide.debug.status.pausedOutside', 'Paused (outside the project)');
        }
      } else {
        text = jt('ide.debug.status.idle', 'Not debugging');
      }
      if (status.textContent !== text) status.textContent = text;
      if (title) status.setAttribute('title', title);
      else status.removeAttribute('title');
      status.classList.toggle('ide-terminal-status--warn', warn);
      status.classList.toggle('ide-debug-status--error', failed);

      const paused = state === 'paused';
      const running = state === 'running';
      const primary = buttons.primary;
      const wantPause = running;
      const primaryAction = wantPause ? 'pause' : 'continue';
      if (primary.dataset.ideDebugAction !== primaryAction) {
        primary.dataset.ideDebugAction = primaryAction;
        primary.title = wantPause ? jt('ide.debug.title.pause', 'Pause') : jt('ide.debug.title.continue', 'Continue (F5)');
        primary.textContent = wantPause ? jt('ide.debug.button.pause', 'Pause') : jt('ide.debug.button.continue', 'Continue');
      }
      primary.disabled = !(paused || running);
      buttons.next.disabled = !paused;
      buttons.stepIn.disabled = !paused;
      buttons.stepOut.disabled = !paused;
      buttons.restart.disabled = !(running || paused);
      buttons.stop.disabled = !(state === 'starting' || running || paused);
    }

    function frameMarkup(frame, selected) {
      const source = frame.source || {};
      const path = source.path ? String(source.path) : '';
      const where = path ? `${lastSegment(path)}:${frame.line}` : String(source.name || '');
      const cls = `ide-debug-row ide-debug-frame${selected ? ' ide-debug-row--selected' : ''}${path ? '' : ' ide-debug-row--outside'}`;
      return `<div class="${cls}" role="option" tabindex="0" aria-selected="${selected ? 'true' : 'false'}" data-ide-debug-frame="${escapeHtml(frame.id)}" title="${escapeHtml(path ? `${path}:${frame.line}` : where)}">`
        + `<span class="ide-debug-name">${escapeHtml(frame.name)}</span><span class="ide-debug-muted">${escapeHtml(where)}</span></div>`;
    }

    function paintFrames(s) {
      const frames = Array.isArray(s.frames) ? s.frames : [];
      let markup;
      if (frames.length) markup = frames.map((frame) => frameMarkup(frame, frame.id === s.selectedFrameId)).join('');
      else markup = s.state === 'paused' ? note(jt('ide.debug.noFrames', 'No call stack.')) : note(jt('ide.debug.notPaused', 'Not paused.'));
      setRegion(built.regions.frames, markup);
    }

    function paintWatches(s) {
      const watches = Array.isArray(s.watches) ? s.watches : [];
      const remove = (id) => actionButton({
        plain: true,
        className: 'ide-debug-remove',
        title: jt('ide.debug.watch.remove', 'Remove'),
        trustedHtml: 'x',
        dataset: { 'ide-debug-action': 'removeWatch', 'ide-debug-id': String(id) },
      });
      setRegion(built.regions.watches, watches.map((watch) => {
        const body = watch.error
          ? `<span class="ide-debug-name">${escapeHtml(watch.expression)}</span><span class="ide-debug-muted"> = ${escapeHtml(watch.error)}</span>`
          : `<span class="ide-debug-name">${escapeHtml(watch.expression)}</span><span class="ide-debug-value"> = ${escapeHtml(watch.result)}</span>`;
        const typeTitle = watch.type ? ` title="${escapeHtml(watch.type)}"` : '';
        return `<div class="ide-debug-row ide-debug-row--pair ide-debug-watch${watch.error ? ' ide-debug-row--error' : ''}"${typeTitle}>${body}${remove(watch.id)}</div>`;
      }).join(''));
    }

    function rowAttrs(ref, expanded) {
      return ref > 0 ? ` role="button" tabindex="0" aria-expanded="${expanded ? 'true' : 'false'}" data-ide-debug-var="${ref}"` : '';
    }

    // The scopes, each with its variables below it; an expandable variable opens in place.
    function scopesMarkup(s) {
      const out = [];
      const budget = { rows: 0, capped: false };
      const indent = (depth) => `ide-debug-depth-${Math.min(depth, MAX_INDENT)}`;
      const twisty = (ref, expanded) => `<span class="ide-debug-twisty" aria-hidden="true">${ref > 0 ? `<span class="inv-disclosure-chevron${expanded ? ' is-open' : ''}" aria-hidden="true"></span>` : ''}</span>`;

      function entriesOf(ref, depth, trail) {
        const entry = s.variables.get(ref);
        if (!entry || entry.loading) {
          out.push(note(jt('ide.debug.loading', 'Loading...'), ` ${indent(depth)}`));
          return;
        }
        if (entry.error) {
          out.push(note(jt('ide.debug.variablesError', 'Could not read the values.'), ` ${indent(depth)}`));
          return;
        }
        for (const item of Array.isArray(entry.items) ? entry.items : []) {
          if (budget.rows >= MAX_VARIABLE_ROWS) {
            budget.capped = true;
            return;
          }
          budget.rows += 1;
          const ref2 = Number(item.variablesReference) > 0 ? Number(item.variablesReference) : 0;
          const open = ref2 > 0 && s.expanded.has(ref2);
          out.push(`<div class="ide-debug-row ide-debug-row--pair ide-debug-row--child ide-debug-variable ${indent(depth)}"${rowAttrs(ref2, open)} title="${escapeHtml(item.type || '')}">`
            + `${twisty(ref2, open)}<span class="ide-debug-name">${escapeHtml(item.name)}: </span><span class="ide-debug-value">${escapeHtml(item.value)}</span></div>`);
          if (open && !trail.has(ref2)) entriesOf(ref2, depth + 1, new Set(trail).add(ref2));
          if (budget.capped) return;
        }
      }

      for (const scope of Array.isArray(s.scopes) ? s.scopes : []) {
        const ref = Number(scope.variablesReference) > 0 ? Number(scope.variablesReference) : 0;
        const open = ref > 0 && s.expanded.has(ref);
        out.push(`<div class="ide-debug-row ide-debug-scope"${rowAttrs(ref, open)}>${twisty(ref, open)}<span class="ide-debug-name">${escapeHtml(scope.name)}</span></div>`);
        if (open) entriesOf(ref, 1, new Set([ref]));
        if (budget.capped) break;
      }
      if (budget.capped) out.push(note(jt('ide.debug.moreValues', 'More values are not shown.')));
      if (!out.length && s.state !== 'paused') out.push(note(jt('ide.debug.notPaused', 'Not paused.')));
      return out.join('');
    }

    function paintConsole(s) {
      const el = built.regions.console;
      const lines = Array.isArray(s.console) ? s.console : [];
      let markup;
      if (lines.length) {
        markup = lines.map((line) => {
          const category = CONSOLE_CATEGORIES.has(line.category) ? line.category : 'console';
          return `<div class="ide-debug-console-line ide-debug-console-line--${category}">${escapeHtml(line.text)}</div>`;
        }).join('');
      } else {
        markup = s.state === 'idle' ? note(String(getStartHint() || '')) : '';
      }
      if (painted.get(el) === markup) return;
      const atBottom = !painted.has(el) || el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
      el.innerHTML = markup;
      painted.set(el, markup);
      if (atBottom) el.scrollTop = el.scrollHeight;
    }

    function render() {
      const mount = getMountEl();
      if (disposed || !mount || !isActivePanel()) return;
      if (!ensureBuilt(mount)) return;
      const s = session.getState();
      paintToolbar(s);
      paintFrames(s);
      paintWatches(s);
      setRegion(built.regions.scopes, scopesMarkup(s));
      paintConsole(s);
    }

    function scheduleRender(why) {
      if (disposed) return;
      if (why === 'console') {
        // Output arrives as one event per chunk: paint it once a frame, not once an event.
        if (frameHandle !== null || scheduled) return;
        frameHandle = requestFrame(() => {
          frameHandle = null;
          render();
        });
        return;
      }
      if (scheduled) return;
      scheduled = true;
      Promise.resolve().then(() => {
        scheduled = false;
        render();
      });
    }

    // ---- events -------------------------------------------------------------------------------

    function openFrame(frameEl) {
      const id = frameEl.getAttribute('data-ide-debug-frame');
      const frame = (session.getState().frames || []).find((item) => String(item.id) === id);
      if (!frame) return;
      run('selectFrame', frame.id);
      const path = frame.source && frame.source.path;
      if (path) onOpenFrame(String(path), frame.line);
    }

    function activate(target) {
      if (!target || typeof target.closest !== 'function') return false;
      const actionEl = target.closest('[data-ide-debug-action]');
      if (actionEl) {
        if (actionEl.disabled) return true;
        const action = actionEl.dataset.ideDebugAction;
        if (action === 'removeWatch') run('removeWatch', Number(actionEl.dataset.ideDebugId));
        else if (['continue', 'pause', 'next', 'stepIn', 'stepOut', 'restart', 'stop', 'clearConsole'].includes(action)) run(action);
        else return false;
        return true;
      }
      const frameEl = target.closest('[data-ide-debug-frame]');
      if (frameEl) {
        openFrame(frameEl);
        return true;
      }
      const varEl = target.closest('[data-ide-debug-var]');
      if (varEl) {
        run('toggleExpand', Number(varEl.getAttribute('data-ide-debug-var')));
        return true;
      }
      return false;
    }

    const handleClick = (event) => { activate(event.target); };

    function remember(value) {
      if (history[history.length - 1] !== value) history.push(value);
      while (history.length > MAX_HISTORY) history.shift();
      cursor = -1;
      draft = '';
    }

    function walkHistory(input, step) {
      if (!history.length) return;
      if (cursor === -1) {
        if (step > 0) return;
        draft = input.value;
        cursor = history.length - 1;
      } else {
        cursor += step;
        if (cursor >= history.length) cursor = -1;
        else if (cursor < 0) cursor = 0;
      }
      input.value = cursor === -1 ? draft : history[cursor];
    }

    function handleInputKey(event, input) {
      const kind = input.getAttribute('data-ide-debug-input');
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        const value = String(input.value || '').trim();
        event.preventDefault();
        if (!value) return;
        input.value = '';
        if (kind === 'watch') {
          run('addWatch', value);
        } else {
          remember(value);
          run('evaluateConsole', value);
        }
      } else if (kind === 'console' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        walkHistory(input, event.key === 'ArrowUp' ? -1 : 1);
      }
    }

    function handleKeydown(event) {
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const input = target.closest('[data-ide-debug-input]');
      if (input) {
        handleInputKey(event, input);
        return;
      }
      if (event.key === 'Enter' && target.matches('[data-ide-debug-frame], [data-ide-debug-var]')) {
        if (activate(target)) event.preventDefault();
      }
    }

    function focusConsole() {
      const input = built?.root.querySelector('[data-ide-debug-input="console"]');
      if (input) input.focus();
    }

    function dispose() {
      disposed = true;
      if (frameHandle !== null) cancelFrame(frameHandle);
      frameHandle = null;
      if (typeof off === 'function') off();
      off = null;
      unbind();
    }

    if (typeof session.onChange === 'function') off = session.onChange(scheduleRender);

    return { render, dispose, focusConsole };
  }

  return { createIdeDebugPanel, describeDebugError };
});
