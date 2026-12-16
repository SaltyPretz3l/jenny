/* renderer/shell/renderer-settings-editor-setup.js
 *
 * The "Tools on this PC" group of the Settings Editor section: a read-only list of the tools the
 * Workspace can use (language servers, debuggers, build tools, Docker, Node.js, Jenny's helper), what
 * this PC has, and for a missing one the command to run in a terminal. Jenny never downloads or runs
 * one. The answer comes from workspaceSetup.describe(), asked when the section first draws, on "Check
 * again", after the project changed (invalidate()) and on a repaint half a minute or more after the
 * last answer, so reopening Settings after an install shows it. The section calls rows() while it
 * renders and bind() once from bindEditorSection.
 *
 * Everything from describe() is untrusted: readData() types and caps it (names 80, where 260, version
 * 40), and every string is escaped before it reaches markup. Without the API, or when the answer is
 * not ok or the check is switched off, rows() returns null and the section draws no group at all. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsEditorSetup = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = globalThis.stringUtils || require('../../shared/string-utils');
  const hintsLib = globalThis.rendererIdeToolHints || (typeof require === 'function' ? require('../features/renderer-ide-tool-hints') : null);

  const HEADING_ID = 'settingsEditorSetupHeading';
  const COPY = 'setup-copy';
  const RECHECK = 'setup-recheck';
  const MAX_NAME = 80;
  const MAX_WHERE = 260;
  const MAX_VERSION = 40;
  const MAX_TOOLS = 40;
  const INFO_TTL_MS = 30000; // a repaint older than this asks again; a repaint sooner never does
  const COPIED_MS = 1500;
  const SOURCES = new Set(['path', 'project', 'custom', 'bundled']);
  const IDS = hintsLib ? hintsLib.TOOL_IDS : [];
  // eslint-disable-next-line no-control-regex -- control characters in a path or version are dropped.
  const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
  const cap = (value, max) => (typeof value === 'string' ? value.replace(CONTROL_RE, ' ').trim().slice(0, max) : '');

  const dot = (tone) => '<span class="status-dot status-dot--' + tone + '" aria-hidden="true"></span>';
  const heading = () => jt('settings.editor.setup.heading', 'Tools on this PC');

  // ---- the answer, typed and capped ----

  /** The tools and project of an ok, switched-on answer; null for anything else. Idempotent. */
  function readData(answer) {
    if (!answer || typeof answer !== 'object' || answer.ok !== true || answer.enabled !== true || !Array.isArray(answer.tools)) return null;
    const project = answer.project && typeof answer.project === 'object' ? answer.project : {};
    const seen = new Set();
    const tools = [];
    answer.tools.slice(0, MAX_TOOLS).forEach((item) => {
      if (!item || typeof item !== 'object' || !IDS.includes(item.id) || seen.has(item.id)) return;
      seen.add(item.id);
      tools.push({
        id: item.id, found: item.found === true, where: cap(item.where, MAX_WHERE), version: cap(item.version, MAX_VERSION),
        source: SOURCES.has(item.source) ? item.source : '', needs: item.needs === 'node' ? 'node' : '', uses: item.uses === true,
      });
    });
    return { ok: true, enabled: true, project: { open: project.open === true, name: cap(project.name, MAX_NAME) }, tools, checking: answer.checking === true };
  }

  // ---- views (pure) ----

  function hintOf(hints, id) {
    const hint = typeof hints === 'function' ? hints(id) : null;
    return hint && typeof hint === 'object' ? hint : null;
  }
  const toolName = (hints, id) => cap(hintOf(hints, id)?.name, MAX_NAME);
  const projectName = (data) => data.project.name || jt('settings.editor.setup.project.fallback', 'This project');

  /** The summary line: `<p class="setup-summary" aria-live="polite">` with a dot and one sentence. */
  function summaryView(raw, hints) {
    const data = readData(raw);
    const live = (tone, text) => '<p class="setup-summary" aria-live="polite">' + dot(tone) + '<span>' + escapeHtml(text) + '</span></p>';
    if (!data || data.checking) return live('pending', jt('settings.editor.setup.summary.pending', 'Looking for tools on this PC…'));
    if (!data.project.open) {
      const found = data.tools.filter((tool) => tool.found).length;
      return live('muted', jt('settings.editor.setup.summary.noProject', 'No project is open, so this lists everything. {found} of {total} found.', { found, total: data.tools.length }));
    }
    const missing = data.tools.filter((tool) => tool.uses && !tool.found);
    const project = projectName(data);
    if (!missing.length) return live('ok', jt('settings.editor.setup.summary.ready', '{project} has everything it can use.', { project }));
    const names = missing.map((tool) => toolName(hints || defaultHints(), tool.id) || tool.id).join(', ');
    return live('warn', missing.length === 1
      ? jt('settings.editor.setup.summary.missingOne', '{project} can use 1 tool that is not on this PC: {names}.', { project, names })
      : jt('settings.editor.setup.summary.missingMany', '{project} can use {n} tools that are not on this PC: {names}.', { project, n: missing.length, names }));
  }

  // What a found tool shows: where it is and its version, one line.
  function foundText(tool) {
    if (tool.id === 'helper') return jt('settings.editor.setup.found.helper', 'Part of Jenny');
    const base = [tool.where, tool.version].filter(Boolean).join(' · ');
    if (!base) return jt('settings.editor.setup.found.plain', 'Found.');
    return tool.source === 'project' ? jt('settings.editor.setup.found.project', 'In this project: {text}', { text: base }) : base;
  }

  /** One tool's row. `hints(id)` gives { name, what, note, command }; `data.checking` shows the checking state. */
  function rowView(tool, raw, hints) {
    const data = readData(raw);
    const hint = hintOf(hints, tool && tool.id);
    if (!data || !hint) return '';
    const own = data.tools.find((item) => item.id === tool.id);
    if (!own) return '';
    const anyUsed = data.project.open && data.tools.some((item) => item.uses);
    const relevant = !anyUsed || own.uses;
    const status = data.checking ? 'checking' : own.found ? 'found' : 'missing';
    const tone = status === 'checking' ? 'pending' : status === 'found' ? 'ok' : own.uses && data.project.open ? 'warn' : 'muted';
    const name = cap(hint.name, MAX_NAME);
    let body;
    if (status === 'checking') {
      body = '<p class="settings-field-help">' + escapeHtml(jt('settings.editor.setup.checking', 'Checking…')) + '</p>';
    } else if (status === 'found') {
      const text = foundText(own);
      body = '<p class="settings-field-help setup-row-where" title="' + escapeHtml(text) + '">' + escapeHtml(text) + '</p>';
    } else {
      const node = data.tools.find((item) => item.id === 'node');
      const needsNode = own.needs === 'node' && node && !node.found;
      const sentence = [jt('settings.editor.setup.notFound', 'Not found.')]
        .concat(needsNode ? [jt('settings.editor.setup.needsNode', 'Needs Node.js, which is also missing.')] : [])
        .concat(hint.note ? [String(hint.note)] : []).join(' ');
      const command = typeof hint.command === 'string' ? hint.command : '';
      body = '<p class="settings-field-help">' + escapeHtml(sentence) + '</p>'
        + (command ? '<div class="setup-command"><code>' + escapeHtml(command) + '</code>' + copyButton(own.id) + '</div>' : '');
    }
    return '<div class="settings-field settings-field--row setup-row" data-tool="' + escapeHtml(own.id) + '" data-status="' + status + '" data-relevant="' + (relevant ? 'true' : 'false') + '">'
      + '<div class="settings-field-text"><span class="settings-field-title">' + dot(tone) + escapeHtml(name)
      + ' <span class="setup-row-for">' + escapeHtml(cap(hint.what, MAX_WHERE)) + '</span></span>' + body + '</div>'
      + '<div class="settings-field-control"></div></div>';
  }

  function buttons() {
    return (typeof globalThis !== 'undefined' && globalThis.inventoryActionButton)
      || (typeof require === 'function' ? require('../inventory/action-button') : null);
  }
  function copyButton(id) {
    const actionButton = buttons();
    return actionButton ? actionButton({ id: COPY, label: jt('settings.editor.setup.copy', 'Copy'), variant: 'ghost', size: 'sm', dataset: { 'setup-copy': id } }) : '';
  }
  function recheckButton(checking) {
    const actionButton = buttons();
    return actionButton ? actionButton({
      id: RECHECK, size: 'sm', ariaBusy: checking, // never disabled: a disabled button loses the keyboard's place
      label: checking ? jt('settings.editor.setup.checking', 'Checking…') : jt('settings.editor.setup.recheck', 'Check again'),
    }) : '';
  }

  /**
   * The rows: with a project that uses some tools, "This project uses" and a fold "Other tools" (open
   * when `otherOpen`); otherwise everything in list order.
   */
  function listView(raw, hints, otherOpen) {
    const data = readData(raw);
    if (!data) return '';
    const row = (tool) => rowView(tool, data, hints);
    const mine = data.tools.filter((tool) => tool.uses);
    if (!data.project.open || !mine.length) return data.tools.map(row).join('');
    const rest = data.tools.filter((tool) => !tool.uses);
    const missing = rest.filter((tool) => !tool.found).length;
    const count = missing && !data.checking
      ? jt('settings.editor.setup.other.countMissing', '{count} · {missing} not found', { count: rest.length, missing })
      : String(rest.length);
    return '<h5 class="setup-subheading">' + escapeHtml(jt('settings.editor.setup.thisProject', 'This project uses')) + '</h5>' + mine.map(row).join('')
      + '<details class="settings-fold setup-other inv-disclosure"' + (otherOpen ? ' open' : '') + '><summary>' + escapeHtml(jt('settings.editor.setup.other', 'Other tools'))
      + ' <span class="settings-fold-count">' + escapeHtml(count) + '</span></summary>' + rest.map(row).join('') + '</details>';
  }

  // ---- state per section container ----

  const entries = new WeakMap();
  let lastContainer = null;
  let focusPending = false;
  let focusAgain = false; // the first answer repaints the group and drops focus: focus the heading once more
  let epoch = 0; // raised when the open project changes: an answer from before it is asked for again

  /** The open project changed: the next paint of the group asks again. */
  function invalidate() {
    epoch += 1;
  }

  function entryFor(container) {
    if (!entries.has(container)) entries.set(container, { data: null, settled: false, pending: false, checking: false, at: 0, seq: 0, epoch, otherOpen: false });
    return entries.get(container);
  }
  function setupApi() {
    const shell = typeof window !== 'undefined' && window.jennyShell;
    const api = shell && shell.workspaceSetup;
    return api && typeof api.describe === 'function' ? api : null;
  }
  function currentPlatform() {
    return hintsLib ? hintsLib.detectPlatform(typeof window !== 'undefined' ? window : undefined) : 'linux';
  }
  function defaultHints() {
    const platform = currentPlatform();
    return (id) => (hintsLib ? hintsLib.toolHint(id, platform) : null);
  }

  // Asks for the answer. A newer ask makes an older one still in flight stale: its answer is dropped.
  // `fresh` ("Check again") tells main to search now instead of reusing its last answer.
  function fetchInfo(entry, onDone, fresh) {
    const api = setupApi();
    const seq = ++entry.seq;
    entry.pending = true;
    entry.epoch = epoch;
    Promise.resolve().then(() => (api ? api.describe(fresh ? { fresh: true } : undefined) : null)).then((result) => result, () => null).then((answer) => {
      if (seq !== entry.seq) return;
      const failed = !answer || answer.ok !== true;
      entry.pending = false;
      entry.checking = false;
      entry.settled = true;
      entry.at = Date.now();
      // A failed ask keeps the list it had (and its Check again button); only "switched off" removes the group.
      entry.data = failed && entry.data ? entry.data : readData(answer);
      const status = globalThis.rendererIdeSetupStatus;
      if (status && typeof status.notifyChanged === 'function') status.notifyChanged(entry.data);
      if (typeof onDone === 'function') onDone();
      if (focusAgain) { focusAgain = false; focusPending = true; applyFocus(); }
    });
  }

  // The group scrolls into view and takes focus once, after the next paint (or now, when it is painted).
  function applyFocus() {
    if (!focusPending || !lastContainer) return;
    const target = lastContainer.querySelector('#' + HEADING_ID);
    if (!target) return;
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start' });
    if (typeof target.focus === 'function') target.focus();
    // A page that is not shown yet cannot take focus: the request stays for the next paint.
    const doc = target.ownerDocument;
    if (doc && doc.activeElement !== undefined && doc.activeElement !== target) return;
    focusPending = false;
    focusAgain = !entries.get(lastContainer)?.settled;
  }
  function requestFocus() {
    focusPending = true;
    Promise.resolve().then(applyFocus);
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(applyFocus); // once more, after Settings is shown
  }

  /**
   * The group's inner HTML parts, or null when the check is unavailable (no API, an answer that is not
   * ok, or the check switched off). { container, onLoaded } = the section's container and its repaint.
   */
  function rows(ctx) {
    const container = ctx && ctx.container;
    if (!container || !setupApi()) return null;
    const entry = entryFor(container);
    const fold = container.querySelector('details.setup-other');
    if (fold) entry.otherOpen = fold.open === true;
    const stale = entry.settled && !entry.pending && (entry.epoch !== epoch || Date.now() - entry.at >= INFO_TTL_MS);
    if (!entry.pending && (!entry.settled || stale)) fetchInfo(entry, ctx.onLoaded);
    lastContainer = container;
    const status = globalThis.rendererIdeSetupStatus;
    if (status && typeof status.takeFocusRequest === 'function' && status.takeFocusRequest()) focusPending = true;
    if (focusPending) Promise.resolve().then(applyFocus);
    if (entry.settled && !entry.data) return null;
    const hints = defaultHints();
    const data = entry.data ? Object.assign({}, entry.data, { checking: entry.checking }) : null;
    return [
      '<p class="settings-group-copy">' + escapeHtml(jt('settings.editor.setup.note', 'What the Workspace can use for code, debugging, builds and containers. Jenny finds these on your PC and never downloads one: to add a tool, run its command in a terminal, then press Check again.')) + '</p>',
      summaryView(data, hints),
      '<div class="setup-list">' + (data ? listView(data, hints, entry.otherOpen) : '') + '</div>',
      '<div class="settings-actions">' + recheckButton(entry.checking) + '</div>',
    ];
  }

  // ---- Copy and Check again ----

  const copyTimers = new WeakMap();
  function clipboard() {
    const fromWindow = typeof window !== 'undefined' && window.navigator && window.navigator.clipboard;
    const fromGlobal = typeof navigator !== 'undefined' && navigator.clipboard;
    const board = fromWindow || fromGlobal;
    return board && typeof board.writeText === 'function' ? board : null;
  }
  function copyCommand(button) {
    const hint = hintOf(defaultHints(), button.getAttribute('data-setup-copy'));
    const board = clipboard();
    if (!hint || !hint.command || !board) return;
    Promise.resolve().then(() => board.writeText(hint.command)).then(() => {
      button.textContent = jt('settings.editor.setup.copied', 'Copied');
      clearTimeout(copyTimers.get(button));
      copyTimers.set(button, setTimeout(() => { button.textContent = jt('settings.editor.setup.copy', 'Copy'); }, COPIED_MS));
    }, function ignore() {}); // a refused write leaves the label alone
  }
  function recheck(container, repaint) {
    const entry = entryFor(container);
    if (entry.checking) return;
    // Each repaint rewrites the group, so the button the keyboard was on is put back in focus.
    const paint = () => {
      if (typeof repaint === 'function') repaint();
      const doc = container.ownerDocument;
      const button = container.querySelector('[data-editor-group="setup"] [data-action="' + RECHECK + '"]');
      if (button && typeof button.focus === 'function' && doc && (!doc.activeElement || doc.activeElement === doc.body)) button.focus();
    };
    entry.checking = true;
    fetchInfo(entry, paint, true);
    paint(); // the checking state shows at once
  }

  // One delegated click listener for the group's buttons; the section's signal removes it.
  function bind({ container, registerListener, listenerOptions, repaint }) {
    registerListener(container, 'click', (event) => {
      const button = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-editor-group="setup"] [data-action]') : null;
      if (!button || button.disabled) return;
      const action = button.getAttribute('data-action');
      if (action === COPY) copyCommand(button);
      else if (action === RECHECK) recheck(container, repaint);
    }, listenerOptions);
  }

  return { HEADING_ID, heading, readData, summaryView, rowView, listView, rows, bind, requestFocus, invalidate };
});
