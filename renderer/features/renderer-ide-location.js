/* renderer/features/renderer-ide-location.js - row 224 slice D4: the Workspace IDE's location
 * item. The first item of the status bar says where the project's processes run: "This PC",
 * or "Container: <name>" while the project's dev container is open. Clicking it opens a small
 * menu (This PC, Open in dev container, Reopen on this PC, Rebuild container, Cancel); an
 * unconfirmed devcontainer.json is opened only after the owner answers "Open in dev
 * container" in a prompt that lists what the config would run.
 *
 * The renderer gets a view from main (workspaceDevcontainer.* IPC): the config's own words
 * (commands, mounts, arguments, variable NAMES), never a value or a path on this PC. Every
 * string in it is untrusted, so it is typed and bounded in readView and reaches the page as
 * text only. The pure functions (readView, statusView, menuMarkup, trustPayload) are
 * exported for tests; createIdeLocation owns the state, the menu, the prompt and the log. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLocation = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const defaultJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  function noop() {}

  const REASONS = new Set(['', 'disabled', 'no_root', 'no_config', 'invalid_config', 'no_cli', 'no_docker', 'helper_unavailable']);
  const STATES = new Set(['closed', 'opening', 'open', 'closing', 'failed']);
  const MAX_TEXT = 2000; // main's longest field (the host command)
  const MAX_ITEMS = 200;
  const MAX_LOG_LINES = 200;
  const MAX_LOG_LINE_CHARS = 2000;
  // Rounds of "ask, confirm, open" for a config that keeps changing: each needs the owner's yes.
  const MAX_TRUST_ROUNDS = 3;
  // Control characters in a line of tool output (colour codes and the like) are dropped.
  // eslint-disable-next-line no-control-regex -- stripping them is the point.
  const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

  // ---- the view main sent ----

  const text = (value, max = MAX_TEXT) => (typeof value === 'string' ? value.slice(0, max) : '');
  const list = (value) => (Array.isArray(value) ? value.filter((entry) => typeof entry === 'string').slice(0, MAX_ITEMS).map((entry) => entry.slice(0, MAX_TEXT)) : []);
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const cleanLine = (value) => text(value, MAX_LOG_LINE_CHARS).replace(CONTROL_RE, '');
  const codeOf = (value) => (typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : '');

  function readConfig(config) {
    if (!isObject(config)) return null;
    return {
      path: text(config.path), sha256: text(config.sha256, 64), name: text(config.name, 200), kind: text(config.kind, 20), image: text(config.image),
      workspaceFolder: text(config.workspaceFolder), initializeCommand: text(config.initializeCommand), containerCommands: list(config.containerCommands),
      mounts: list(config.mounts), runArgs: list(config.runArgs), forwardPorts: list(config.forwardPorts), containerEnvNames: list(config.containerEnvNames),
      remoteEnvNames: list(config.remoteEnvNames), features: list(config.features), privileged: config.privileged === true, capAdd: list(config.capAdd), otherKeys: list(config.otherKeys),
      truncated: config.truncated === true,
    };
  }

  /**
   * A view from describe, a change event, or a refused action (which carries the current view
   * with ok: false and a code). Null when the answer holds no view. Fields are typed and bounded.
   */
  function readView(answer) {
    if (!isObject(answer) || typeof answer.state !== 'string') return null;
    const container = isObject(answer.container) ? { name: text(answer.container.name, 200), forwardPorts: list(answer.container.forwardPorts) } : null;
    const trust = isObject(answer.trust) ? answer.trust : {};
    return {
      enabled: answer.enabled !== false,
      available: answer.available === true,
      reason: REASONS.has(answer.reason) ? answer.reason : '',
      state: STATES.has(answer.state) ? answer.state : 'closed',
      config: readConfig(answer.config),
      trust: { trusted: trust.trusted === true, reason: codeOf(trust.reason) },
      container,
      lastError: codeOf(answer.lastError),
    };
  }

  // ---- the item ----

  const containerName = (view, jt) => (view.container && view.container.name) || (view.config && view.config.name) || jt('ide.location.defaultName', 'dev container');

  /**
   * What the status-bar item shows: { tone, text, title }. The tone is a status dot colour, or
   * empty for none. Null until main has described a project.
   */
  function statusView(view, jt = defaultJt) {
    if (!view || typeof view !== 'object') return null;
    if (view.state === 'opening') {
      return { tone: '', text: jt('ide.location.opening', 'Opening container…'), title: jt('ide.location.openingTitle', 'The dev container is being made') };
    }
    if (view.state === 'closing') {
      return { tone: '', text: jt('ide.location.closing', 'Closing container…'), title: jt('ide.location.closingTitle', 'The dev container is closing') };
    }
    if (view.state === 'open' && view.enabled !== false) {
      return {
        tone: 'active',
        text: jt('ide.location.container', 'Container: {name}', { name: containerName(view, jt) }),
        title: jt('ide.location.containerTitle', 'The terminal, Run tasks, tests, language servers and the debugger run in the dev container'),
      };
    }
    return { tone: '', text: jt('ide.location.thisPc', 'This PC'), title: jt('ide.location.thisPcTitle', 'Everything runs on this PC') };
  }

  // ---- the menu ----

  function reasonText(view, jt) {
    const reason = view.enabled === false ? 'disabled' : view.reason;
    if (reason === 'no_config') return jt('ide.location.reason.noConfig', 'This project has no devcontainer.json');
    if (reason === 'invalid_config') return jt('ide.location.reason.invalidConfig', 'The project’s devcontainer.json could not be read');
    if (reason === 'no_cli') return jt('ide.location.reason.noCli', 'Needs the dev container tool: npm install -g @devcontainers/cli');
    if (reason === 'no_docker') return jt('ide.location.reason.noDocker', 'Needs Docker: install Docker Desktop or Docker Engine and start it');
    if (reason === 'helper_unavailable') return jt('ide.location.reason.helper', 'Jenny’s toolchain helper is not available');
    if (reason === 'disabled') return jt('ide.location.reason.disabled', 'Dev containers are turned off');
    if (reason === 'no_root') return jt('ide.location.reason.noRoot', 'Open a project first');
    return jt('ide.location.reason.unavailable', 'Not available right now');
  }

  // The words for a failure code, in a sentence about the container not opening.
  function failureText(code, jt) {
    let why = String(code || 'unknown');
    if (code === 'config_changed') why = jt('ide.location.failure.configChanged', 'devcontainer.json changed while the container was being made');
    else if (code === 'timeout') why = jt('ide.location.failure.timeout', 'Making the container took too long');
    else if (code === 'tool_unavailable') why = jt('ide.location.failure.toolUnavailable', 'The dev container tool or Docker could not be started');
    return jt('ide.location.failure', 'The container could not be opened ({why})', { why });
  }

  /**
   * The menu's inner HTML for a view. Every string from main is escaped; buttons come from the
   * inventory action button.
   * @param {object} view from readView
   * @param {{ jt?: Function, escapeHtml?: Function, actionButton?: Function, error?: string, logLines?: string[], logOpen?: boolean }} [options]
   */
  function menuMarkup(view, options = {}) {
    const jt = options.jt || defaultJt;
    const escapeHtml = options.escapeHtml || defaultEscape;
    const actionButton = options.actionButton;
    if (!view || typeof actionButton !== 'function') return '';
    const option = (action, label, extra = {}) => actionButton({
      plain: true,
      className: `ide-chip-option${extra.current ? ' ide-chip-option--active' : ''}`,
      role: extra.radio ? 'menuitemradio' : 'menuitem',
      disabled: Boolean(extra.reason),
      title: extra.reason || '',
      dataset: { 'ide-location-action': action },
      trustedHtml: `<span class="ide-chip-option-label">${escapeHtml(label)}</span>${extra.reason ? `<span class="ide-chip-option-desc">${escapeHtml(extra.reason)}</span>` : ''}`,
    });
    const note = (words, attributes = '') => `<div class="ide-chip-note" role="note"${attributes}>${escapeHtml(words)}</div>`;
    const labels = {
      reopen: jt('ide.location.reopen', 'Reopen on this PC'),
      rebuild: jt('ide.location.rebuild', 'Rebuild container'),
      open: jt('ide.location.open', 'Open in dev container'),
    };
    const parts = [];
    if (view.state === 'open' || view.state === 'closing') {
      const busy = view.state === 'closing' ? jt('ide.location.closingReason', 'The container is closing') : '';
      parts.push(option('container', jt('ide.location.container', 'Container: {name}', { name: containerName(view, jt) }), { current: true, radio: true }),
        option('reopen', labels.reopen, { reason: busy }), option('rebuild', labels.rebuild, { reason: busy }));
      const ports = view.container ? view.container.forwardPorts : [];
      if (ports.length > 0) parts.push(note(jt('ide.location.ports', 'Ports named in devcontainer.json: {ports}', { ports: ports.join(', ') })));
    } else if (view.state === 'opening') {
      const busy = jt('ide.location.openingReason', 'The container is being made');
      parts.push(option('this-pc', jt('ide.location.thisPc', 'This PC'), { current: true, radio: true }),
        option('cancel', jt('ide.location.cancel', 'Cancel')), option('open', labels.open, { reason: busy }), option('rebuild', labels.rebuild, { reason: busy }));
    } else {
      parts.push(option('this-pc', jt('ide.location.thisPc', 'This PC'), { current: true, radio: true }),
        option('open', labels.open, { reason: view.available ? '' : reasonText(view, jt) }));
      if (view.state === 'failed') parts.push(note(failureText(view.lastError, jt)));
      parts.push(option('rebuild', labels.rebuild, { reason: jt('ide.location.noContainerReason', 'No container is open') }));
    }
    if (options.error) parts.push(note(options.error, ' data-ide-location-error="1"'));
    const lines = Array.isArray(options.logLines) ? options.logLines : [];
    if ((view.state === 'opening' || view.state === 'failed') && lines.length > 0) {
      parts.push(`<details class="ide-location-log inv-disclosure"${options.logOpen ? ' open' : ''}><summary>${escapeHtml(jt('ide.location.showLog', 'Show log'))}</summary>`
        + `<pre class="ide-location-log-text" data-ide-location-log>${escapeHtml(lines.join('\n'))}</pre></details>`);
    }
    return parts.join('');
  }

  // ---- the trust prompt ----

  function builtFrom(config, jt) {
    if (config.kind === 'dockerfile') return jt('ide.location.trust.dockerfile', 'A Dockerfile in the project');
    if (config.kind === 'compose') return jt('ide.location.trust.compose', 'Docker Compose files in the project');
    return config.image ? jt('ide.location.trust.image', 'Image: {image}', { image: config.image }) : jt('ide.location.trust.notStated', 'Not stated');
  }

  /**
   * The words of the trust prompt (the confirm dialog's `accept` config) for the config as it is
   * now, one line per thing it holds. Null when there is no config to ask about.
   */
  function trustPayload(view, jt = defaultJt) {
    const config = view && view.config;
    if (!config) return null;
    const points = [];
    const add = (words) => { if (words) points.push(words); };
    const some = (key, words, join = ', ') => { if (Array.isArray(config[key]) && config[key].length > 0) add(words(config[key].join(join))); };
    if (config.path) add(jt('ide.location.trust.file', 'File: {path}', { path: config.path }));
    add(builtFrom(config, jt));
    if (config.initializeCommand) add(jt('ide.location.trust.initialize', 'Runs on this PC before the container starts: {command}', { command: config.initializeCommand }));
    some('containerCommands', (commands) => jt('ide.location.trust.commands', 'Runs inside the container: {commands}', { commands }));
    some('mounts', (mounts) => jt('ide.location.trust.mounts', 'Mounts: {mounts}', { mounts }));
    some('runArgs', (args) => jt('ide.location.trust.runArgs', 'Docker arguments: {args}', { args }), ' ');
    if (config.privileged) add(jt('ide.location.trust.privileged', 'Privileged container'));
    some('capAdd', (caps) => jt('ide.location.trust.capAdd', 'Added capabilities: {caps}', { caps }));
    some('otherKeys', (keys) => jt('ide.location.trust.otherKeys', 'Also sets: {keys}', { keys }));
    some('features', (features) => jt('ide.location.trust.features', 'Features: {features}', { features }));
    const names = [...new Set([...config.containerEnvNames, ...config.remoteEnvNames])];
    if (names.length > 0) add(jt('ide.location.trust.variables', 'Variables it sets (names only): {names}', { names: names.join(', ') }));
    if (config.truncated) add(jt('ide.location.trust.truncated', 'The list was cut short: read the file itself'));
    return {
      title: jt('ide.location.trust.title', 'Open this project in its dev container?'),
      message: jt('ide.location.trust.message', 'This project’s dev container config runs commands: the first one on this PC before the container starts, the rest inside the container.'),
      points,
      footnote: jt('ide.location.trust.footnote', 'This covers the config as it is now. If it changes, Jenny asks again.'),
      noLabel: jt('ide.location.trust.no', 'Not now'),
      noDetail: jt('ide.location.trust.noDetail', 'Nothing runs'),
      yesLabel: jt('ide.location.trust.yes', 'Open in dev container'),
      yesDetail: jt('ide.location.trust.yesDetail', 'Make the container and run its commands'),
    };
  }

  // ---- the item's owner ----

  function createIdeLocation(deps) {
    const options = deps || {};
    const jt = typeof options.jt === 'function' ? options.jt : defaultJt;
    const getDom = typeof options.getDom === 'function' ? options.getDom : () => ({});
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => null;
    const getConfirmDialog = typeof options.getConfirmDialog === 'function' ? options.getConfirmDialog : () => null;
    const getRootKey = typeof options.getRootKey === 'function' ? options.getRootKey : () => '';
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : null;
    const popover = typeof options.popover === 'function' ? options.popover : null;
    const requestStatusRender = typeof options.requestStatusRender === 'function' ? options.requestStatusRender : noop;
    const showError = typeof options.showError === 'function' ? options.showError : noop;

    let view = null; // the last view main sent for the open project
    let lines = []; // the container tool's last output lines
    let menuError = '';
    let host = null;
    let started = false;
    let disposed = false;
    let flowing = false; // an open is being asked or made
    let refocusTrigger = false;
    let seenRoot = '';
    let sequence = 0;
    let unsubscribeChange = null;
    let unsubscribeLog = null;

    const rootKey = () => String(getRootKey() || '');
    const liveAnchor = () => getDom().ideStatusBar?.querySelector?.('[data-ide-status-action="location"]') || null;

    async function call(name, payload) {
      const api = getApi();
      if (!api || typeof api[name] !== 'function') return { ok: false, code: 'unavailable' };
      try {
        return (await (payload === undefined ? api[name]() : api[name](payload))) || { ok: false, code: 'unavailable' };
      } catch (_error) {
        return { ok: false, code: 'unavailable' };
      }
    }

    // A newer view replaces the old one; the item and an open menu follow it.
    function adopt(answer) {
      const next = readView(answer);
      if (disposed || !next) return null;
      if (view && view.state !== next.state) menuError = '';
      view = next;
      requestStatusRender();
      renderMenu();
      return next;
    }

    async function refresh() {
      const mine = ++sequence;
      const answer = await call('describe');
      if (mine !== sequence || disposed) return;
      if (!adopt(answer) && answer && answer.code === 'no_root') {
        view = null;
        requestStatusRender();
      }
    }

    // A new project folder: the old answer is not about it. Main is asked again.
    function getStatus() {
      const key = rootKey();
      if (started && key !== seenRoot) {
        seenRoot = key;
        view = null;
        lines = [];
        menuError = '';
        void refresh();
      }
      return statusView(view, jt);
    }

    function onLogLine(event) {
      const line = cleanLine(event && event.text);
      if (!line) return;
      lines.push(line);
      if (lines.length > MAX_LOG_LINES) lines = lines.slice(-MAX_LOG_LINES);
      const pre = host && host.querySelector('[data-ide-location-log]');
      if (pre) pre.textContent = lines.join('\n');
      else renderMenu();
    }

    async function loadLog() {
      if (lines.length > 0) return;
      const answer = await call('log');
      if (disposed || lines.length > 0 || !answer || answer.ok !== true || !Array.isArray(answer.lines)) return;
      lines = answer.lines.slice(-MAX_LOG_LINES).map(cleanLine).filter(Boolean);
      renderMenu();
    }

    function start() {
      const api = getApi();
      if (!api || started) return;
      started = true;
      seenRoot = rootKey();
      if (typeof api.onChange === 'function') unsubscribeChange = api.onChange((next) => { adopt(next); }) || null;
      if (typeof api.onLog === 'function') unsubscribeLog = api.onLog(onLogLine) || null;
      void refresh();
    }

    // ---- the menu ----
    function ensureHost() {
      const shell = getDom().ideShell || null;
      if (!shell || !popover || typeof shell.appendChild !== 'function') return null;
      if (host && shell.contains(host)) return host;
      const doc = shell.ownerDocument || options.document || (typeof document !== 'undefined' ? document : null);
      if (!doc) return null;
      const wrap = doc.createElement('div');
      wrap.innerHTML = popover({ id: 'ideLocationMenu', className: 'ide-chip-popover ide-location-menu', ariaLabel: jt('ide.location.menuLabel', 'Where this project runs') });
      host = wrap.firstChild;
      host.setAttribute('role', 'menu');
      host.addEventListener('click', handleMenuClick);
      host.addEventListener('keydown', (event) => { if (event.key === 'Escape') refocusTrigger = true; });
      // The item is redrawn whenever its state changes: give focus back to the live one.
      host.addEventListener('inv-popover-toggle', (event) => {
        if (event.detail && event.detail.open === false && refocusTrigger) {
          refocusTrigger = false;
          liveAnchor()?.focus?.();
        }
      });
      shell.appendChild(host);
      popover.initPopoverHandlers(shell);
      return host;
    }

    function position(anchor) {
      const shell = getDom().ideShell || null;
      if (!host || !shell || typeof anchor?.getBoundingClientRect !== 'function') return;
      const a = anchor.getBoundingClientRect();
      const s = shell.getBoundingClientRect();
      host.style.left = `${Math.max(4, a.left - s.left)}px`;
      host.style.bottom = `${Math.max(0, s.bottom - a.top + 4)}px`;
    }

    function menuHtml() {
      return menuMarkup(view, {
        jt, escapeHtml, actionButton, error: menuError, logLines: lines, logOpen: host?.querySelector?.('.ide-location-log')?.open === true,
      });
    }

    function paint() {
      host.innerHTML = menuHtml();
      // aria-checked tracks the current choice (the primitive cannot emit it).
      host.querySelectorAll('[role="menuitemradio"]').forEach((button) => {
        button.setAttribute('aria-checked', button.classList.contains('ide-chip-option--active') ? 'true' : 'false');
      });
    }

    function renderMenu() {
      if (!host || !popover || !view || !popover.isOpen(host)) return;
      const focused = host.ownerDocument?.activeElement;
      const action = focused && host.contains(focused) ? focused.getAttribute?.('data-ide-location-action') : null;
      paint();
      if (action) host.querySelector(`[data-ide-location-action="${action}"]`)?.focus?.();
    }

    function closeMenu() {
      if (host && popover && popover.isOpen(host)) popover.close(host);
    }

    function openMenu(anchor, config = {}) {
      if (!view) return;
      const popEl = ensureHost();
      if (!popEl) return;
      // Clicking the item again closes the menu and keeps focus on the item.
      if (popover.isOpen(popEl)) {
        popover.close(popEl, { restoreFocus: true });
        return;
      }
      if (config.keepError !== true) menuError = '';
      paint();
      position(anchor);
      popover.open(popEl, { trigger: anchor || null });
      // A change since the last view is on its way: show it when it lands.
      void refresh();
      if (view.state === 'opening' || view.state === 'failed') void loadLog();
    }

    // The error line lives in the menu: bring the menu back where the owner can read it.
    function showMenuError(words) {
      menuError = words;
      const anchor = liveAnchor();
      if (anchor) openMenu(anchor, { keepError: true });
      else showError(words);
    }

    // ---- actions ----
    async function askTrust() {
      const shown = view && view.config;
      const payload = trustPayload(view, jt);
      const dialog = getConfirmDialog();
      if (!payload || !shown || !dialog || typeof dialog.accept !== 'function') return false;
      if (await dialog.accept(payload) !== true) return false;
      // Confirms only the bytes the prompt showed: main refuses a file that changed since.
      const answer = await call('confirmTrust', { sha256: shown.sha256 });
      const next = adopt(answer);
      if (answer && answer.ok !== false && next && next.trust.trusted) return true;
      showMenuError(jt('ide.location.trustChanged', 'devcontainer.json changed: look at it again'));
      return false;
    }

    async function openFlow(rebuild) {
      if (flowing || !view) return false;
      flowing = true;
      menuError = '';
      try {
        let ask = view.trust.trusted !== true;
        for (let round = 0; round < MAX_TRUST_ROUNDS; round += 1) {
          if (ask && !(await askTrust())) return false;
          lines = [];
          const answer = await call('open', { rebuild: rebuild === true });
          const next = adopt(answer);
          if (answer.ok !== false) return true;
          // The file changed since it was confirmed: ask again from the fresh view.
          if (answer.code === 'needs_trust' && next) {
            ask = true;
            continue;
          }
          if (answer.code !== 'cancelled' && answer.code !== 'busy') showError(failureText(answer.code, jt));
          return false;
        }
        return false;
      } finally {
        flowing = false;
      }
    }

    async function simpleAction(name) {
      const answer = await call(name);
      adopt(answer);
      if (answer.ok === false) showError(jt('ide.location.actionFailed', 'The dev container could not be changed ({code})', { code: String(answer.code || 'unknown') }));
    }

    function handleMenuClick(event) {
      const button = event.target?.closest?.('[data-ide-location-action]');
      if (!button || button.disabled) return;
      const action = button.getAttribute('data-ide-location-action');
      closeMenu();
      if (action === 'open') void openFlow(false);
      else if (action === 'rebuild') void openFlow(true);
      else if (action === 'reopen') void simpleAction('close');
      else if (action === 'cancel') void simpleAction('cancel');
    }

    function dispose() {
      disposed = true;
      if (typeof unsubscribeChange === 'function') unsubscribeChange();
      if (typeof unsubscribeLog === 'function') unsubscribeLog();
      unsubscribeChange = null;
      unsubscribeLog = null;
      if (host && host.parentNode) host.parentNode.removeChild(host);
      host = null;
    }

    return { start, refresh, getStatus, openMenu, dispose };
  }

  /**
   * Builds the item, hands it to the status bar, starts it and registers its cleanup: the
   * controller's whole wiring for it. `popover` and `actionButton` may be the raw modules.
   */
  function wireIdeLocation(deps) {
    const options = deps || {};
    const item = createIdeLocation({
      ...options,
      popover: typeof options.popover === 'function' ? options.popover : options.popover?.default,
      actionButton: typeof options.actionButton === 'function' ? options.actionButton : null,
    });
    options.statusBar?.attachLocation?.({ getStatus: () => item.getStatus(), onOpen: (chip) => item.openMenu(chip) });
    if (typeof options.registerCleanup === 'function') options.registerCleanup(() => item.dispose());
    item.start();
    return item;
  }

  return { createIdeLocation, wireIdeLocation, readView, statusView, menuMarkup, trustPayload, failureText };
});
