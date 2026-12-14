/* renderer/features/renderer-ide-lsp-status.js - row 224 C2 (spec C12): the Workspace IDE's
 * language-server item. A status-bar item says what the active file's language server is
 * doing ("Python · pyright"); clicking it opens the server menu (one row per language, a
 * Restart for a stopped server, Forget permission, Server paths) or, while the project has
 * not yet allowed language tools and something would run, the question "Let language tools
 * run in this project?" on the confirm dialog. The question never opens by itself.
 *
 * The renderer is given labels and versions by main (workspaceLsp.* IPC); both are server
 * text, so everything built from them is escaped before it reaches HTML, and the dialog
 * gets plain strings. The pure view functions (statusView, questionPayload, menuMarkup) are
 * exported for tests; createIdeLspStatus owns the state, the menu and the question. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeLspStatus = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const defaultJt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  // The fixed order of the menu and the question.
  const LANGUAGES = ['cpp', 'python', 'typescript', 'rust'];
  // Per-server memory limits (D3 A), in GB: the title of a server stopped for using too much.
  const MEMORY_GB = { cpp: 2, python: 4, typescript: 2, rust: 3 };
  const SERVER_NAMES = { cpp: 'clangd', python: 'pyright', typescript: 'TypeScript', rust: 'rust-analyzer' };
  const DEFAULT_LANGUAGE_FOR_ID = {
    c: 'cpp', cpp: 'cpp', 'objective-c': 'cpp', 'objective-cpp': 'cpp', cuda: 'cpp', python: 'python', typescript: 'typescript', typescriptreact: 'typescript',
    javascript: 'typescript', javascriptreact: 'typescript', rust: 'rust',
  };
  const RESTING_REASONS = new Set(['', 'idle', 'closed']);

  function resolveModule(name, requirePath) {
    if (globalRef[name] && (typeof globalRef[name] === 'function' || typeof globalRef[name] === 'object')) return globalRef[name];
    if (typeof require === 'function') {
      try { return require(requirePath); } catch (_error) { /* unavailable */ }
    }
    return null;
  }

  function languageOfId(languageId) {
    return DEFAULT_LANGUAGE_FOR_ID[String(languageId || '')] || null;
  }

  // The word for the language in the item: it follows the Monaco id, not the server.
  function languageWord(language, languageId, jt) {
    const id = String(languageId || '');
    if (language === 'cpp') return id === 'c' ? jt('ide.lsp.status.lang.c', 'C') : jt('ide.lsp.status.lang.cpp', 'C++');
    if (language === 'python') return jt('ide.lsp.status.lang.python', 'Python');
    if (language === 'rust') return jt('ide.lsp.status.lang.rust', 'Rust');
    return id.startsWith('javascript') ? jt('ide.lsp.status.lang.javascript', 'JavaScript') : jt('ide.lsp.status.lang.typescript', 'TypeScript');
  }

  // The name in the menu and the question, covering every file the server reads.
  function groupName(language, jt) {
    if (language === 'cpp') return jt('ide.lsp.menu.lang.cpp', 'C and C++');
    if (language === 'python') return jt('ide.lsp.menu.lang.python', 'Python');
    if (language === 'rust') return jt('ide.lsp.menu.lang.rust', 'Rust');
    return jt('ide.lsp.menu.lang.typescript', 'TypeScript and JavaScript');
  }

  function fileWord(language, jt) {
    if (language === 'cpp') return jt('ide.lsp.menu.file.cpp', 'a C or C++ file');
    if (language === 'python') return jt('ide.lsp.menu.file.python', 'a Python file');
    if (language === 'rust') return jt('ide.lsp.menu.file.rust', 'a Rust file');
    return jt('ide.lsp.menu.file.typescript', 'a TypeScript or JavaScript file');
  }

  function labelOf(language, entry) {
    return String((entry && entry.label) || SERVER_NAMES[language] || '');
  }

  // What to do about a server that was not found, by the code main gave.
  function missingHint(language, code, jt, label) {
    if (code === 'node_not_found') {
      return jt('ide.lsp.menu.hint.nodeNotFound', '{label} was found but Node.js was not. Install Node.js or set its path.', { label });
    }
    if (code === 'bad_override') return jt('ide.lsp.menu.hint.badOverride', 'The program you set cannot be used. Set it again in Server paths.');
    if (code === 'unsupported_program') return jt('ide.lsp.menu.hint.unsupported', 'Pick the program itself, not a .cmd or .bat launcher.');
    if (code === 'disabled') return jt('ide.lsp.menu.hint.disabled', 'Turned off for this language.');
    if (language === 'cpp') {
      return jt('ide.lsp.menu.hint.cpp', 'Looked on your PATH and in the project environment. Install LLVM (it includes clangd), or set its path.');
    }
    if (language === 'python') {
      return jt('ide.lsp.menu.hint.python', 'Looked on your PATH and in the project environment. Install pyright (npm install -g pyright, or pip install pyright), or set its path.');
    }
    if (language === 'typescript') {
      return jt('ide.lsp.menu.hint.typescript', 'Looked in the project and on your PATH. Add typescript to the project (npm install -D typescript), or set its path.');
    }
    return jt('ide.lsp.menu.hint.rust', 'Looked on your PATH and in the project environment. Run rustup component add rust-analyzer, or set its path.');
  }

  // A server that is not in this state is broken, resting, or off: why, in words.
  function offTitle(entry, language, label, jt) {
    if (entry.reason === 'memory') {
      return jt('ide.lsp.status.memoryTitle', '{label} used more than {gb} GB and was stopped. Click to restart it.', { label, gb: MEMORY_GB[language] });
    }
    if (entry.reason === 'crash_limit') return jt('ide.lsp.status.crashLimitTitle', '{label} stopped three times. Click to restart it.', { label });
    if (entry.reason === 'start_failed') return jt('ide.lsp.status.startFailedTitle', '{label} did not start. Click for details.', { label });
    return jt('ide.lsp.status.stoppedTitle', '{label} is stopped. Click to restart it.', { label });
  }

  /**
   * One server as the item and the menu word it: the dot, the item's text and title, and the
   * menu row's words. `entry` is one element of describe().languages.
   * @returns {{ tone: string, text: string, title: string, words: string, restart: boolean, why: string }}
   */
  function entryView(entry, ctx) {
    const { language, languageId, trusted, jt } = ctx;
    const word = languageWord(language, languageId, jt);
    const label = labelOf(language, entry);
    const out = (tone, text, title, words, extra = {}) => ({ tone, text, title, words, restart: false, why: '', ...extra });
    if (!entry.found) {
      const why = missingHint(language, entry.code, jt, label);
      if (language === 'typescript' && entry.code !== 'bad_override' && entry.code !== 'unsupported_program') {
        return out('muted', jt('ide.lsp.status.builtIn', '{lang} · built-in', { lang: word }),
          jt('ide.lsp.status.builtInTitle', 'The editor’s built-in checker. It sees open files only.'),
          jt('ide.lsp.menu.builtIn', 'built-in checker'), { notFound: true, builtIn: true });
      }
      return out('muted', jt('ide.lsp.status.noServer', '{lang}: no server', { lang: word }),
        entry.code === 'not_found' || !entry.code
          ? jt('ide.lsp.status.noServerTitle', 'No {server} found on this PC or in the project environment.', { server: SERVER_NAMES[language] })
          : why,
        jt('ide.lsp.menu.noServer', 'no server found'), { why, notFound: true });
    }
    if (!trusted) {
      return out('pending', jt('ide.lsp.status.waiting', '{lang}: waiting for you', { lang: word }),
        jt('ide.lsp.status.waitingTitle', 'Language tools are not allowed in this project yet. Click to see what would run.'),
        jt('ide.lsp.menu.waiting', '{label} · waiting for you', { label }));
    }
    const restarting = entry.reason === 'restarting' || (entry.state === 'stopped' && entry.reason === 'crashed');
    if (restarting) {
      return out('warn', jt('ide.lsp.status.restarting', '{lang}: restarting', { lang: word }),
        jt('ide.lsp.status.restartingTitle', '{label} stopped unexpectedly. Trying again.', { label }),
        jt('ide.lsp.menu.restarting', '{label} · restarting', { label }));
    }
    if (entry.state === 'starting') {
      return out('active', jt('ide.lsp.status.starting', '{lang}: starting…', { lang: word }),
        jt('ide.lsp.status.startingTitle', 'Starting {label}', { label }),
        jt('ide.lsp.menu.starting', '{label} · starting…', { label }));
    }
    if (entry.state === 'ready') {
      const title = language === 'typescript'
        ? jt('ide.lsp.status.tsReadyTitle', 'This project’s TypeScript server checks this file.')
        : jt('ide.lsp.status.readyTitle', 'Ready. Click for every server in this project.');
      return out('ok', jt('ide.lsp.status.ready', '{lang} · {label}', { lang: word, label }), title,
        jt('ide.lsp.menu.ready', '{label} · ready', { label }));
    }
    if (entry.state === 'stopped' && RESTING_REASONS.has(String(entry.reason || ''))) {
      return out('muted', jt('ide.lsp.status.ready', '{lang} · {label}', { lang: word, label }),
        jt('ide.lsp.status.restingTitle', 'Resting. It starts again when you edit.'),
        jt('ide.lsp.menu.resting', '{label} · resting: starts when you open {file}', { label, file: fileWord(language, jt) }));
    }
    const failed = entry.reason === 'crash_limit' || entry.reason === 'start_failed';
    let words = jt('ide.lsp.menu.stopped', '{label} · stopped', { label });
    if (entry.reason === 'memory') {
      words = jt('ide.lsp.menu.memory', '{label} · stopped: used more than {gb} GB', { label, gb: MEMORY_GB[language] });
    } else if (entry.reason === 'crash_limit') {
      words = jt('ide.lsp.menu.crashLimit', '{label} · stopped three times', { label });
    } else if (entry.reason === 'start_failed') {
      words = jt('ide.lsp.menu.startFailed', '{label} · stopped: did not start', { label });
    }
    return out(failed ? 'error' : 'warn', jt('ide.lsp.status.stopped', '{lang}: stopped', { lang: word }),
      offTitle(entry, language, label, jt), words, { restart: true });
  }

  /**
   * What the status-bar item shows. Null when the file's language has no server, or main has
   * not described the project yet.
   * @param {{ enabled: boolean, trusted: boolean, byLanguage: object } | null} state
   * @returns {{ text: string, tone: string, title: string, disabled: boolean } | null}
   */
  function statusView(state, languageId, jt = defaultJt) {
    const language = languageOfId(languageId);
    if (!language || !state) return null;
    if (state.enabled === false) {
      return {
        text: jt('ide.lsp.status.off', 'Language tools: off'),
        tone: 'muted',
        title: jt('ide.lsp.status.offTitle', 'Turned off (JENNY_ENABLE_IDE_LSP=0)'),
        disabled: true,
      };
    }
    const entry = state.byLanguage[language];
    if (!entry) return null;
    const view = entryView(entry, { language, languageId, trusted: state.trusted, jt });
    return { text: view.text, tone: view.tone, title: view.title, disabled: false };
  }

  // ---- the question ----

  function pointFor(language, entry, jt) {
    const name = groupName(language, jt);
    const label = labelOf(language, entry);
    const inModules = language === 'python' || language === 'typescript';
    if (!entry.found) {
      if (entry.code === 'disabled') return '';
      if (entry.code === 'node_not_found') return jt('ide.lsp.question.nodeMissing', '{name}: {label} was found but Node.js was not, so nothing runs for these', { name, label });
      if (entry.code === 'bad_override' || entry.code === 'unsupported_program') {
        return jt('ide.lsp.question.badProgram', '{name}: the program you set cannot be used, so nothing runs for these', { name });
      }
      if (language === 'cpp') return jt('ide.lsp.question.none.cpp', '{name}: no clangd found, so nothing runs for these', { name });
      if (language === 'python') return jt('ide.lsp.question.none.python', '{name}: no pyright found, so nothing runs for these', { name });
      if (language === 'typescript') return jt('ide.lsp.question.none.typescript', '{name}: no TypeScript server found, so nothing runs for these', { name });
      return jt('ide.lsp.question.none.rust', '{name}: no rust-analyzer found, so nothing runs for these', { name });
    }
    if (entry.source === 'custom') return jt('ide.lsp.question.custom', '{name}: the program you set, {label}', { name, label });
    if (entry.source === 'project') {
      const version = String(entry.version || '');
      if (language === 'typescript' && /^TypeScript\b/.test(label)) {
        return version
          ? jt('ide.lsp.question.projectTs', '{name}: TypeScript {version}’s server, this project’s own copy', { name, version })
          : jt('ide.lsp.question.projectTsBare', '{name}: TypeScript’s server, this project’s own copy', { name });
      }
      const named = version ? `${label} ${version}` : label;
      return inModules
        ? jt('ide.lsp.question.projectModules', '{name}: {named}, this project’s own copy in node_modules', { name, named })
        : jt('ide.lsp.question.project', '{name}: {named}, this project’s own copy', { name, named });
    }
    if (language === 'rust') {
      return jt('ide.lsp.question.pathRust', '{name}: {label} from your PATH. It builds the project’s build scripts and macros, in target\\rust-analyzer', { name, label });
    }
    return jt('ide.lsp.question.path', '{name}: {label} from your PATH', { name, label });
  }

  /** The confirm dialog's `accept` config for the question, from the described servers. */
  function questionPayload(state, jt = defaultJt) {
    const points = [];
    for (const language of LANGUAGES) {
      const entry = state && state.byLanguage[language];
      const point = entry ? pointFor(language, entry, jt) : '';
      if (point) points.push(point);
    }
    return {
      title: jt('ide.lsp.question.title', 'Let language tools run in this project?'),
      message: jt('ide.lsp.question.message', 'They give you errors as you type, hover, go to definition and rename. To do that they read every file in this project, and some run its code.'),
      points,
      footnote: jt('ide.lsp.question.footnote', 'This covers the whole project and any debugger you start in it. It is not asked again when the project updates these tools. Forget it from the language menu.'),
      noLabel: jt('ide.lsp.question.no', 'Not now'),
      noDetail: '',
      yesLabel: jt('ide.lsp.question.yes', 'Allow'),
      yesDetail: '',
    };
  }

  // ---- the menu ----

  function failureText(code, jt) {
    if (code === 'no_root') return jt('ide.lsp.menu.failure.noRoot', 'Open a project folder first.');
    if (code === 'unavailable') return jt('ide.lsp.menu.failure.unavailable', 'Language tools are not available right now.');
    return jt('ide.lsp.menu.failure.other', 'Language tools could not be changed ({code}).', { code: String(code || 'unknown') });
  }

  /**
   * The menu's inner HTML. The active file's language comes first, the rest in the fixed
   * order. Every server-sent string is escaped; buttons come from the inventory action button.
   */
  function menuMarkup(state, options = {}) {
    const jt = options.jt || defaultJt;
    const escapeHtml = options.escapeHtml || defaultEscape;
    const actionButton = options.actionButton;
    const button = (action, label, extra = {}) => (typeof actionButton === 'function'
      ? actionButton({ label, variant: 'ghost', size: 'sm', dataset: { 'ide-lsp-action': action, ...(extra.dataset || {}) }, disabled: extra.disabled === true, title: extra.title || '' })
      : '');
    const active = languageOfId(options.activeLanguageId);
    const order = active ? [active, ...LANGUAGES.filter((language) => language !== active)] : LANGUAGES;
    const rows = order.filter((language) => state && state.byLanguage[language]).map((language) => {
      const entry = state.byLanguage[language];
      const view = entryView(entry, { language, languageId: '', trusted: state.trusted, jt });
      const off = view.notFound === true && view.builtIn !== true;
      return `<div class="ide-lsp-row${off ? ' ide-lsp-row--off' : ''}" data-ide-lsp-language="${escapeHtml(language)}">`
        + `<span class="status-dot status-dot--${escapeHtml(view.tone)}" aria-hidden="true"></span>`
        + `<span class="ide-lsp-row-lang">${escapeHtml(groupName(language, jt))}</span>`
        + `<span class="ide-lsp-row-state">${escapeHtml(view.words)}</span>`
        + (view.restart ? button('restart', jt('ide.lsp.menu.restart', 'Restart'), { dataset: { 'ide-lsp-language': language } }) : '')
        + (off && view.why ? `<span class="ide-lsp-row-why">${escapeHtml(view.why)}</span>` : '')
        + '</div>';
    }).join('');
    const trusted = !state || state.trusted === true;
    return `<div class="ide-env-card-head"><span class="ide-picker-name">${escapeHtml(jt('ide.lsp.menu.title', 'Language servers'))}</span>`
      + `<span class="ide-picker-path">${escapeHtml(jt('ide.lsp.menu.scope', 'this project'))}</span></div>`
      + rows
      + '<div class="ide-confirm-actions">'
      + button('forget', jt('ide.lsp.menu.forget', 'Forget permission'), trusted ? {} : { disabled: true, title: jt('ide.lsp.menu.forgetOffTitle', 'Nothing is allowed in this project yet.') })
      + button('paths', jt('ide.lsp.menu.paths', 'Server paths…'))
      + '</div>';
  }

  function createIdeLspStatus(deps) {
    const options = deps || {};
    const jt = typeof options.jt === 'function' ? options.jt : defaultJt;
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => null;
    const getConfirmDialog = typeof options.getConfirmDialog === 'function' ? options.getConfirmDialog : () => null;
    const getDom = typeof options.getDom === 'function' ? options.getDom : () => ({});
    const getActiveLanguageId = typeof options.getActiveLanguageId === 'function' ? options.getActiveLanguageId : () => '';
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const actionButton = typeof options.actionButton === 'function' ? options.actionButton : resolveModule('inventoryActionButton', '../inventory/action-button');
    const popover = typeof options.popover === 'function' ? options.popover : null;
    const openServerSettings = typeof options.openServerSettings === 'function' ? options.openServerSettings : noop;
    const requestStatusRender = typeof options.requestStatusRender === 'function' ? options.requestStatusRender : noop;
    const showError = typeof options.showError === 'function' ? options.showError : noop;
    // Called once the owner allowed language tools (the controller resyncs the open files then).
    const onConfirmed = typeof options.onConfirmed === 'function' ? options.onConfirmed : noop;

    let state = null; // { enabled, trusted, byLanguage } once main has described the project
    let host = null;
    let statusBarEl = null;
    let unsubscribe = null;
    let disposed = false;
    let refocusTrigger = false;
    let inflight = null; // the describe in progress; a request that arrives meanwhile runs once more after it
    let again = false;
    const asked = new Set(); // languages whose missing description was already asked for

    function adopt(next) {
      if (disposed || !next || next.ok === false || !Array.isArray(next.languages)) return false;
      const byLanguage = {};
      for (const entry of next.languages) {
        if (entry && LANGUAGES.includes(entry.language)) byLanguage[entry.language] = { ...entry };
      }
      state = { enabled: next.enabled !== false, trusted: next.trusted === true, byLanguage };
      requestStatusRender();
      renderMenu();
      return true;
    }

    async function call(name, payload) {
      const api = getApi();
      if (!api || typeof api[name] !== 'function') return { ok: false, code: 'unavailable' };
      try {
        return (await (payload === undefined ? api[name]() : api[name](payload))) || { ok: false, code: 'unavailable' };
      } catch (_error) {
        return { ok: false, code: 'unavailable' };
      }
    }

    function describeNow() {
      if (inflight) {
        again = true;
        return inflight;
      }
      inflight = (async () => {
        try {
          do {
            again = false;
            adopt(await call('describe'));
          } while (again && !disposed);
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    }

    async function refresh() {
      asked.clear();
      await describeNow();
    }

    // Applies an answer that is a description, or says why it is not one.
    function settle(result) {
      if (!adopt(result)) {
        showError(failureText(result && result.code, jt));
        void refresh();
        return false;
      }
      return true;
    }

    function onEvent(event) {
      if (!event || event.type !== 'status' || !state || !state.byLanguage[event.language]) return;
      Object.assign(state.byLanguage[event.language], { state: event.state, reason: String(event.reason || '') });
      requestStatusRender();
      renderMenu();
    }

    function start() {
      const api = getApi();
      if (!api || unsubscribe) return;
      if (typeof api.onEvent === 'function') unsubscribe = api.onEvent(onEvent) || null;
      void describeNow();
    }

    function getStatus() {
      const languageId = getActiveLanguageId();
      const language = languageOfId(languageId);
      if (!language) return null;
      // The file's language has no description yet: ask once, and show the item when it lands.
      if (!disposed && !inflight && !asked.has(language) && (!state || (state.enabled && !state.byLanguage[language]))) {
        asked.add(language);
        void describeNow();
      }
      return statusView(state, languageId, jt);
    }

    // ---- the menu ----
    function ensureHost(anchor) {
      const shell = getDom().ideShell || anchor?.closest?.('#ideShell, .ide-shell') || null;
      if (!shell || !popover || typeof shell.appendChild !== 'function') return null;
      if (host && shell.contains(host)) return host;
      const doc = shell.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!doc) return null;
      const wrap = doc.createElement('div');
      wrap.innerHTML = popover({ id: 'ideLspMenu', className: 'ide-chip-popover ide-lsp-menu', ariaLabel: jt('ide.lsp.menu.title', 'Language servers') });
      host = wrap.firstChild;
      host.addEventListener('click', handleMenuClick);
      host.addEventListener('keydown', (event) => { if (event.key === 'Escape') refocusTrigger = true; });
      // The item is redrawn whenever a status changes: give focus back to the live one.
      host.addEventListener('inv-popover-toggle', (event) => {
        if (event.detail && event.detail.open === false && refocusTrigger) {
          refocusTrigger = false;
          (getDom().ideStatusBar || statusBarEl)?.querySelector?.('[data-ide-status-action="lsp"]')?.focus?.();
        }
      });
      shell.appendChild(host);
      popover.initPopoverHandlers(shell);
      return host;
    }

    // The item sits at the right of the bar: the menu hangs from its right edge.
    function position(anchor, shell) {
      if (!host || !shell || typeof anchor?.getBoundingClientRect !== 'function') return;
      const a = anchor.getBoundingClientRect();
      const s = shell.getBoundingClientRect();
      host.style.left = 'auto';
      host.style.right = `${Math.max(4, s.right - a.right)}px`;
      host.style.bottom = `${Math.max(0, s.bottom - a.top + 4)}px`;
    }

    function menuHtml() {
      return menuMarkup(state, { jt, escapeHtml, actionButton, activeLanguageId: getActiveLanguageId() });
    }

    function renderMenu() {
      if (!host || !popover || !popover.isOpen(host)) return;
      const focused = host.ownerDocument?.activeElement;
      const key = focused && host.contains(focused)
        ? `[data-ide-lsp-action="${focused.getAttribute('data-ide-lsp-action')}"]${focused.dataset?.ideLspLanguage ? `[data-ide-lsp-language="${focused.dataset.ideLspLanguage}"]` : ''}`
        : '';
      host.innerHTML = menuHtml();
      if (key) host.querySelector(key)?.focus?.();
    }

    function closeMenu() {
      if (host && popover && popover.isOpen(host)) popover.close(host);
    }

    function handleMenuClick(event) {
      const button = event.target?.closest?.('[data-ide-lsp-action]');
      if (!button || button.disabled) return;
      const action = button.getAttribute('data-ide-lsp-action');
      if (action === 'restart') {
        const language = button.getAttribute('data-ide-lsp-language');
        void call('restart', { language }).then(settle);
      } else if (action === 'forget') {
        closeMenu();
        void call('forget').then(settle);
      } else if (action === 'paths') {
        closeMenu();
        openServerSettings();
      }
    }

    // ---- the question ----
    async function openQuestion() {
      const dialog = getConfirmDialog();
      if (!state || !dialog || typeof dialog.accept !== 'function') return false;
      if (await dialog.accept(questionPayload(state, jt)) !== true) return false;
      const ok = settle(await call('confirm'));
      if (ok) {
        try { onConfirmed(); } catch (_error) { /* the permission is recorded; a resync failure is not the question's */ }
      }
      return ok;
    }

    const anySource = () => Object.values(state.byLanguage).some((entry) => entry.found);

    /**
     * The click on the item. While the project has not allowed language tools and something
     * would run, it asks; otherwise it opens the menu (and again closes it). A switched-off
     * feature does nothing: the item's title says why.
     */
    function openMenu(anchor) {
      const view = getStatus();
      if (!view || view.disabled || !state) return;
      if (!state.trusted && anySource()) {
        closeMenu();
        void openQuestion();
        return;
      }
      const popEl = ensureHost(anchor);
      if (!popEl) return;
      statusBarEl = anchor?.parentElement || statusBarEl;
      if (popover.isOpen(popEl)) {
        popover.close(popEl, { restoreFocus: true });
        return;
      }
      popEl.innerHTML = menuHtml();
      position(anchor, popEl.parentNode);
      popover.open(popEl, { trigger: anchor || null });
      // A change since the last description is on its way: show it when it lands.
      void refresh();
    }

    function dispose() {
      disposed = true;
      if (typeof unsubscribe === 'function') unsubscribe();
      unsubscribe = null;
      if (host && host.parentNode) host.parentNode.removeChild(host);
      host = null;
    }

    return { start, dispose, refresh, getStatus, openMenu, openQuestion };
  }

  return { createIdeLspStatus, statusView, questionPayload, menuMarkup, languageOfId, failureText };
});
