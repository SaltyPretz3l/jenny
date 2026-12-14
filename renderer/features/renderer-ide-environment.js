/* renderer/features/renderer-ide-environment.js - row 224 slice A4: the Workspace IDE's
 * project-environment UI. A status-bar item says which file gives the project its
 * environment ("`.env` · 6 variables"); clicking it opens a small card (the file, when it
 * was captured, the variable NAMES, Change file / Turn off / Recapture); a setup script
 * is captured only after the owner answers "Run it" in the trust prompt for the file as
 * it is now.
 *
 * The renderer is given names only: the main process (workspaceEnvironment.* IPC) never
 * sends a value, a file's content or an absolute path. Everything built here from a file
 * or variable name is escaped. The pure view functions (statusView, cardMarkup,
 * trustPayload) are exported for tests; createIdeEnvironment owns the state, the card,
 * the file list and the prompt. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeEnvironment = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const SCROLL_NAMES_AFTER = 12;
  const PROMPT_STATES = new Set(['needs_confirm', 'changed']);
  // Class lists kept as parts: the quick-open row and overlay styling this list shares.
  const SELECTED_ROW = ['ide-picker-row--selected', 'ide-quick-open-row--selected'].join(' ');
  const PICKER_CLASS = ['ide-quick-open', 'ide-env-picker'].join(' ');

  function resolveModule(globalName, requirePath) {
    if (typeof globalRef[globalName] === 'function' || (globalRef[globalName] && typeof globalRef[globalName] === 'object')) {
      return globalRef[globalName];
    }
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return null;
  }

  // Thunks so each message keeps a literal key the i18n scanner can read.
  const FAILURES = {
    not_found: () => jt('ide.environment.failure.notFound', 'The file is no longer in the project.'),
    outside_root: () => jt('ide.environment.failure.outsideRoot', 'The file is outside the project folder.'),
    not_a_file: () => jt('ide.environment.failure.notAFile', 'That is not a file.'),
    too_large: () => jt('ide.environment.failure.tooLarge', 'The file is too large to use.'),
    unreadable: () => jt('ide.environment.failure.unreadable', 'The file could not be read.'),
    timeout: () => jt('ide.environment.failure.timeout', 'Capturing took too long.'),
    helper_unavailable: () => jt('ide.environment.failure.helper', 'The helper that reads the environment is not running.'),
    helper_exited: () => jt('ide.environment.failure.helper', 'The helper that reads the environment is not running.'),
    helper_stopped: () => jt('ide.environment.failure.helper', 'The helper that reads the environment is not running.'),
    changed: () => jt('ide.environment.failure.changed', 'The file changed while you were looking at it. Review it again.'),
    bad_path: () => jt('ide.environment.failure.badPath', 'That path cannot be used.'),
  };

  function failureText(code) {
    const known = FAILURES[String(code || '')];
    return known ? known() : jt('ide.environment.failure.other', 'The environment could not be captured ({code}).', { code: String(code || 'unknown') });
  }

  const SHELL_NAMES = {
    auto: () => jt('ide.environment.shell.auto', 'chosen from the file type'),
    powershell: () => jt('ide.environment.shell.powershell', 'Windows PowerShell'),
    pwsh: () => jt('ide.environment.shell.pwsh', 'PowerShell'),
    cmd: () => jt('ide.environment.shell.cmd', 'Command Prompt'),
    bash: () => jt('ide.environment.shell.bash', 'Bash'),
    zsh: () => jt('ide.environment.shell.zsh', 'Zsh'),
  };

  function fileName(setting) {
    return String(setting?.path || '').split(/[\\/]/).filter(Boolean).pop() || '';
  }

  /**
   * What the status-bar item shows for a description from workspaceEnvironment.describe.
   * Null when there is nothing to show yet (no description, or no project folder).
   * @returns {{ state: string, tone: string, text: string, title: string, disabled: boolean } | null}
   */
  function statusView(description) {
    if (!description || description.ok === false || typeof description.state !== 'string') return null;
    const file = fileName(description.setting);
    const view = (tone, text, title, disabled = false) => ({ state: description.state, tone, text, title, disabled });
    switch (description.state) {
      case 'disabled':
        return view('muted', jt('ide.environment.status.none', 'No environment'),
          jt('ide.environment.status.disabledTitle', 'Project environments are switched off, so commands get Jenny’s own environment.'), true);
      case 'off':
        return view('muted', jt('ide.environment.status.none', 'No environment'),
          jt('ide.environment.status.noneTitle', 'No project environment: commands get Jenny’s own. Choose a file to add one.'));
      case 'loading':
        return view('active', jt('ide.environment.status.loading', 'Environment: loading…'),
          jt('ide.environment.status.loadingTitle', 'Reading the project environment'));
      case 'needs_confirm':
        return view('warn', jt('ide.environment.status.waiting', 'Environment: waiting for you'),
          jt('ide.environment.status.waitingTitle', 'The setup script has not been confirmed'));
      case 'changed':
        return view('warn', jt('ide.environment.status.confirmAgain', 'Environment: confirm again'),
          jt('ide.environment.status.changedTitle', '{file} changed since you confirmed it', { file }));
      case 'failed':
        return view('error', jt('ide.environment.status.failed', 'Environment: failed'), failureText(description.code));
      default: {
        const count = Array.isArray(description.names) ? description.names.length : 0;
        return view('ok',
          jtn('ide.environment.status.ready', count, { file, count }, '{file} · {count} variable', '{file} · {count} variables'),
          jt('ide.environment.status.readyTitle', 'Project environment: applied to the terminal, Run tasks, tests and Jenny’s commands'));
      }
    }
  }

  // "captured 2 min ago": coarse on purpose.
  function whenText(at, now) {
    const seconds = Math.max(0, Math.round((now - at) / 1000));
    if (seconds < 45) return jt('ide.environment.when.now', 'just now');
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return jt('ide.environment.when.minutes', '{count} min ago', { count: minutes });
    const hours = Math.round(minutes / 60);
    if (hours < 24) return jtn('ide.environment.when.hours', hours, { count: hours }, '{count} hour ago', '{count} hours ago');
    const days = Math.round(hours / 24);
    return jtn('ide.environment.when.days', days, { count: days }, '{count} day ago', '{count} days ago');
  }

  function namesMarkup(names, escapeHtml) {
    const list = Array.isArray(names) ? names : [];
    if (!list.length) return '';
    const held = jt('ide.environment.name.heldTitle', 'Looks like a secret or steers code: kept from Jenny’s commands');
    const plain = jt('ide.environment.name.title', 'Name only; values are never shown');
    const items = list.map((entry) => {
      const hidden = entry && entry.agentHidden === true;
      return `<span class="ide-env-name${hidden ? ' ide-env-name--held' : ''}"${hidden ? ' data-agent-hidden="true"' : ''}`
        + ` title="${escapeHtml(hidden ? held : plain)}">${escapeHtml(String(entry && entry.name))}</span>`;
    }).join('');
    const scroll = list.length > SCROLL_NAMES_AFTER ? ' ide-env-names--scroll' : '';
    return `<div class="ide-env-names${scroll}">${items}</div>`;
  }

  // The one line saying where the environment applies.
  function appliesNote(names) {
    const hidden = (Array.isArray(names) ? names : []).filter((entry) => entry && entry.agentHidden === true).length;
    return hidden > 0
      ? jt('ide.environment.card.appliesHeld', 'Applied to the terminal, Run tasks and tests. Jenny’s own commands get these without the {count} marked.', { count: hidden })
      : jt('ide.environment.card.applies', 'Applied to the terminal, Run tasks and tests. Jenny’s own commands get these too.');
  }

  function cardNote(description) {
    switch (description.state) {
      case 'disabled': return jt('ide.environment.card.disabled', 'Project environments are switched off, so commands get Jenny’s own environment.');
      case 'off': return jt('ide.environment.card.off', 'No project environment: commands get Jenny’s own. Choose a .env file or a setup script in this project.');
      case 'loading': return jt('ide.environment.card.loading', 'Reading the file…');
      case 'needs_confirm': return jt('ide.environment.card.needsConfirm', 'This setup script has not been confirmed. It runs only after you say so, and nothing from it is applied until then.');
      case 'changed': return jt('ide.environment.card.changed', 'This setup script changed since you confirmed it. Nothing from it is applied until you confirm it again.');
      case 'failed': return failureText(description.code);
      default: return appliesNote(description.names);
    }
  }

  /**
   * The card's inner HTML for a description (empty for none). Every file and variable name
   * is escaped; buttons come from the inventory action button.
   * @param {object} description
   * @param {{ escapeHtml?: Function, actionButton?: Function, now?: number }} [options]
   */
  function cardMarkup(description, options = {}) {
    if (!description || description.ok === false || typeof description.state !== 'string') return '';
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const actionButton = typeof options.actionButton === 'function'
      ? options.actionButton
      : resolveModule('inventoryActionButton', '../inventory/action-button');
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const state = description.state;
    const file = fileName(description.setting);
    const captured = Number(description.capturedAt) > 0 && (state === 'ready' || state === 'failed')
      ? ` · ${jt('ide.environment.card.captured', 'captured {when}', { when: whenText(Number(description.capturedAt), now) })}`
      : '';
    const head = `<div class="ide-env-card-head"><span class="ide-picker-name">${escapeHtml(jt('ide.environment.card.title', 'Project environment'))}</span>`
      + (file ? `<span class="ide-picker-path">${escapeHtml(file + captured)}</span>` : '') + '</div>';
    const warnings = Array.isArray(description.warnings) && description.warnings.length > 0
      ? `<p class="ide-chip-note">${escapeHtml(jt('ide.environment.card.skipped', 'Some lines in the file could not be read and were skipped.'))}</p>`
      : '';
    const button = (action, label, variant = 'ghost') => (typeof actionButton === 'function'
      ? actionButton({ label, variant, size: 'sm', dataset: { 'ide-env-action': action } })
      : '');
    const change = button('change', jt('ide.environment.card.change', 'Change file…'));
    let actions = change;
    if (PROMPT_STATES.has(state)) {
      actions = change + button('open', jt('ide.environment.card.open', 'Open file'))
        + button('turn-off', jt('ide.environment.card.turnOff', 'Turn off'))
        + button('review', jt('ide.environment.card.review', 'Review and run'), 'primary');
    } else if (state === 'ready' || state === 'failed') {
      actions = change + button('turn-off', jt('ide.environment.card.turnOff', 'Turn off'))
        + button('recapture', jt('ide.environment.card.recapture', 'Recapture'), 'primary');
    } else if (state === 'loading') {
      actions = change + button('turn-off', jt('ide.environment.card.turnOff', 'Turn off'));
    } else if (state === 'disabled') {
      actions = '';
    }
    return head
      + `<p class="ide-chip-note">${escapeHtml(cardNote(description))}</p>`
      + (state === 'ready' || state === 'failed' ? namesMarkup(description.names, escapeHtml) : '')
      + warnings
      + (actions ? `<div class="ide-confirm-actions">${actions}</div>` : '');
  }

  const groupFingerprint = (fingerprint) => String(fingerprint || '').replace(/(.{4})(?=.)/g, '$1 ');

  /**
   * The words of the trust prompt (the confirm dialog's `accept` config) for a setup
   * script that needs the owner's answer, plus the fingerprint "Run it" confirms. Null when
   * there is nothing to confirm. The dialog escapes every point.
   */
  function trustPayload(description) {
    const script = description && description.script;
    if (!description || !PROMPT_STATES.has(description.state) || !script || !script.fingerprint || !script.sha256) return null;
    const setting = description.setting || {};
    const file = String(setting.path || '');
    const lines = Number(script.lines) || 0;
    const shell = (SHELL_NAMES[setting.shell] || SHELL_NAMES.auto)();
    const args = Array.isArray(setting.args) && setting.args.length > 0
      ? setting.args.join(' ')
      : jt('ide.environment.trust.noArgs', 'none');
    return {
      title: description.state === 'changed'
        ? jt('ide.environment.trust.titleChanged', '{file} changed: run it again?', { file })
        : jt('ide.environment.trust.title', 'Run {file}?', { file }),
      message: jt('ide.environment.trust.message', 'Jenny will run it once, read the variables it sets, and apply them to the terminal, Run tasks and tests in this project.'),
      points: [
        jtn('ide.environment.trust.file', lines, { file, count: lines }, 'File: {file} ({count} line)', 'File: {file} ({count} lines)'),
        jt('ide.environment.trust.shell', 'Shell: {shell}', { shell }),
        jt('ide.environment.trust.args', 'Arguments: {args}', { args }),
        jt('ide.environment.trust.fingerprint', 'Fingerprint: {fingerprint}', { fingerprint: groupFingerprint(script.fingerprint) }),
      ],
      footnote: jt('ide.environment.trust.footnote', 'This covers this file as it is now. If it changes, Jenny asks again. Files it loads are not checked.'),
      noLabel: jt('ide.environment.trust.no', 'Not now'),
      noDetail: jt('ide.environment.trust.noDetail', 'Nothing runs'),
      yesLabel: jt('ide.environment.trust.yes', 'Run it'),
      yesDetail: jt('ide.environment.trust.yesDetail', 'Run the script once and apply what it sets'),
      sha256: script.sha256,
    };
  }

  function createIdeEnvironment(deps) {
    const options = deps || {};
    const getDom = typeof options.getDom === 'function' ? options.getDom : () => ({});
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => null;
    const getConfirmDialog = typeof options.getConfirmDialog === 'function' ? options.getConfirmDialog : () => null;
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : resolveModule('inventoryActionButton', '../inventory/action-button');
    const popover = typeof options.popover === 'function' ? options.popover : null;
    const overlayUtils = options.pickerOverlayUtils || resolveModule('rendererIdePickerOverlay', './renderer-ide-picker-overlay') || {};
    const onOpenFile = typeof options.onOpenFile === 'function' ? options.onOpenFile : noop;
    const requestStatusRender = typeof options.requestStatusRender === 'function' ? options.requestStatusRender : noop;
    const showError = typeof options.showError === 'function' ? options.showError : noop;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();

    let description = null;
    let host = null;
    let picker = null;
    let rows = null; // null while the file list loads
    let matches = [];
    let unsubscribe = null;
    let disposed = false;
    let refocusTrigger = false;

    const getStatus = () => statusView(description);

    // A newer description replaces the old one; the item and an open card follow it.
    function adopt(next) {
      if (disposed || !next || next.ok === false) return false;
      description = next;
      requestStatusRender();
      renderCard();
      return true;
    }

    async function call(name, payload) {
      const api = getApi();
      if (!api || typeof api[name] !== 'function') return { ok: false, code: 'unavailable' };
      try {
        return (await api[name](payload)) || { ok: false, code: 'unavailable' };
      } catch (_error) {
        return { ok: false, code: 'unavailable' };
      }
    }

    async function refresh() {
      adopt(await call('describe'));
    }

    // Applies an answer that is a description, or says why it is not one.
    function settle(result) {
      if (!adopt(result)) {
        showError(failureText(result && result.code));
        void refresh();
        return false;
      }
      return true;
    }

    function start() {
      const api = getApi();
      if (!api || unsubscribe) return;
      if (typeof api.onChange === 'function') unsubscribe = api.onChange((next) => { adopt(next); }) || null;
      void refresh();
    }

    // ---- the card ----
    function ensureHost() {
      const shell = getDom().ideShell || null;
      if (!shell || !popover || typeof shell.appendChild !== 'function') return null;
      if (host && shell.contains(host)) return host;
      const doc = shell.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc) return null;
      const wrap = doc.createElement('div');
      wrap.innerHTML = popover({ id: 'ideEnvironmentCard', className: 'ide-chip-popover ide-env-card', ariaLabel: jt('ide.environment.card.title', 'Project environment') });
      host = wrap.firstChild;
      host.addEventListener('click', handleCardClick);
      host.addEventListener('keydown', (event) => { if (event.key === 'Escape') refocusTrigger = true; });
      // The item may have been redrawn while the card was open: give focus back to the live one.
      host.addEventListener('inv-popover-toggle', (event) => {
        if (event.detail && event.detail.open === false && refocusTrigger) {
          refocusTrigger = false;
          getDom().ideStatusBar?.querySelector?.('[data-ide-status-action="environment"]')?.focus?.();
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

    function renderCard() {
      if (!host || !popover || !popover.isOpen(host)) return;
      const focused = host.ownerDocument?.activeElement;
      const focusedAction = focused && host.contains(focused) ? focused.getAttribute?.('data-ide-env-action') : null;
      host.innerHTML = cardMarkup(description, { escapeHtml, actionButton, now: now() });
      if (focusedAction) host.querySelector(`[data-ide-env-action="${focusedAction}"]`)?.focus?.();
    }

    function openCard(anchor) {
      const view = getStatus();
      if (!view || view.disabled) return;
      const popEl = ensureHost();
      if (!popEl) return;
      // Clicking the item again closes the card and keeps focus on the item.
      if (popover.isOpen(popEl)) {
        popover.close(popEl, { restoreFocus: true });
        return;
      }
      popEl.innerHTML = cardMarkup(description, { escapeHtml, actionButton, now: now() });
      position(anchor);
      popover.open(popEl, { trigger: anchor || null });
      // A change since the last description is on its way: show it when it lands.
      void refresh();
    }

    function closeCard() {
      if (host && popover && popover.isOpen(host)) popover.close(host);
    }

    function handleCardClick(event) {
      const button = event.target?.closest?.('[data-ide-env-action]');
      const action = button?.getAttribute('data-ide-env-action');
      if (action === 'recapture') {
        void call('recapture').then(settle);
      } else if (action === 'turn-off') {
        void call('turnOff').then(settle);
      } else if (action === 'change') {
        closeCard();
        void openFilePicker();
      } else if (action === 'review') {
        closeCard();
        void reviewAndRun();
      } else if (action === 'open') {
        closeCard();
        if (description?.setting?.path) onOpenFile(description.setting.path);
      }
    }

    // ---- the trust prompt ----
    async function reviewAndRun() {
      const payload = trustPayload(description);
      const dialog = getConfirmDialog();
      if (!payload || !dialog || typeof dialog.accept !== 'function') return;
      const { sha256, ...words } = payload;
      if (await dialog.accept(words) !== true) return;
      // Confirms only the bytes the prompt showed: main refuses a file that changed since.
      settle(await call('confirmScript', { sha256 }));
    }

    // ---- Change file ----
    function rowMarkup(index, selected, name, detail) {
      return `<div class="ide-picker-row ide-quick-open-row${selected ? ` ${SELECTED_ROW}` : ''}"`
        + ` role="option" aria-selected="${selected ? 'true' : 'false'}" data-ide-env-pick-index="${index}" title="${escapeHtml(name)}">`
        + `<span class="ide-picker-name ide-quick-open-name">${escapeHtml(name)}</span>`
        + (detail ? `<span class="ide-picker-path ide-quick-open-path">${escapeHtml(detail)}</span>` : '')
        + '</div>';
    }

    const status = (text) => `<div class="ide-picker-status ide-quick-open-status">${escapeHtml(text)}</div>`;

    async function chooseRow(row) {
      if (!row) return;
      if (row.kind === 'none') {
        settle(await call('turnOff'));
        return;
      }
      const result = await call('set', row.kind === 'script'
        ? { kind: 'script', path: row.path, shell: 'auto', args: [] }
        : { kind: 'dotenv', path: row.path });
      // A setup script was just picked: ask about it now instead of leaving the owner to find the card.
      if (settle(result) && PROMPT_STATES.has(result.state)) void reviewAndRun();
    }

    function ensurePicker() {
      if (picker) return picker;
      if (typeof overlayUtils.createIdePickerOverlay !== 'function') return null;
      picker = overlayUtils.createIdePickerOverlay({
        getDom,
        overlayClass: PICKER_CLASS,
        panelClass: 'ide-quick-open-panel',
        fieldClass: 'ide-quick-open-field',
        resultsClass: 'ide-quick-open-results',
        overlayAttrs: { 'data-ide-env-picker': '1' },
        placeholder: jt('ide.environment.picker.placeholder', 'Pick the file that sets this project’s environment…'),
        ariaLabel: jt('ide.environment.picker.label', 'Environment file'),
        resultsAriaLabel: jt('ide.environment.picker.results', 'Environment files'),
        inputDataset: { 'ide-env-picker-input': '1' },
        inputSelector: '[data-ide-env-picker-input]',
        rowSelector: '[data-ide-env-pick-index]',
        callbacks: {
          resetOnOpen: () => { rows = null; },
          loadItems: async () => {
            const result = await call('candidates');
            rows = result.ok === true && Array.isArray(result.files) ? result.files : [];
          },
          isLoading: () => rows === null,
          renderLoadingStatus: () => status(jt('ide.environment.picker.loading', 'Looking for files…')),
          computeMatches: (query) => {
            const needle = String(query || '').trim().toLowerCase();
            const all = [{ kind: 'none', path: '', label: jt('ide.environment.picker.none', 'No environment') }, ...(rows || [])];
            matches = all.filter((row) => !needle || String(row.path || row.label).toLowerCase().includes(needle));
            return matches;
          },
          buildRowMarkup: (row, index, selected) => (row.kind === 'none'
            ? rowMarkup(index, selected, row.label, jt('ide.environment.picker.noneDetail', 'Commands get Jenny’s own environment'))
            : rowMarkup(index, selected, row.path, row.kind === 'script'
              ? jt('ide.environment.picker.script', 'Setup script')
              : jt('ide.environment.picker.dotenv', '.env file'))),
          renderEmptyStatus: () => status(jt('ide.environment.picker.empty', 'Nothing matches.')),
          onSubmit: (row, { close }) => { close(); void chooseRow(row); },
          onRowClick: (rowEl, { close }) => {
            const row = matches[Number(rowEl.dataset.ideEnvPickIndex)];
            close();
            void chooseRow(row);
          },
        },
      });
      return picker;
    }

    async function openFilePicker() {
      const overlay = ensurePicker();
      if (overlay) overlay.open();
    }

    function dispose() {
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
      unsubscribe = null;
      picker?.dispose?.();
      picker = null;
      if (host && host.parentNode) host.parentNode.removeChild(host);
      host = null;
    }

    return { start, refresh, getStatus, openCard, openFilePicker, reviewAndRun, dispose };
  }

  return { createIdeEnvironment, statusView, cardMarkup, trustPayload, failureText };
});
