/* renderer/features/renderer-ide-targets.js - row 224 slice B5 (owner decision D17): the
 * Workspace IDE's build, run and test targets. One status-bar item, "Target: <name>", opens
 * one list in the quick-open look, grouped Configure / Build / Run / Test: the name, the
 * command as written beside it, and the source at the right edge; the last line names the
 * keys and how many entries were skipped and why. Enter makes a target the active one;
 * Ctrl+Enter also starts it. Ctrl+Shift+B builds the active target (buildActive) and "Run
 * Active Target" builds then runs (startActive). Row 224 C7: a run target the debugger can
 * start gets Debug beside Run: Shift+Enter in the list, "Targets: Debug Active Target" and F5
 * in a C, C++ or Rust file build what it needs, then debug it (debugActive).
 *
 * The main process (workspaceTargets.* IPC) gives labels, kinds, sources and the command
 * as written, never a path, a folder or an environment value; a start sends the target id
 * only. Starting goes through the Run view (runScripts.runTarget), so output, Stop and the
 * footer behave as for a script. The active target is remembered per project root for this
 * app run (there is no per-project view-state store in the IDE to keep it in). Everything
 * built here from a label or a command is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererIdeTargets = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  function noop() {}

  const defaultEscape = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const KIND_ORDER = Object.freeze(['configure', 'build', 'run', 'test']);
  const MAX_REASONS = 3;
  const MAX_PICKER_ROWS = 50; // as the script picker; typing narrows the list
  // Class lists kept as parts: the quick-open row and overlay styling this list shares.
  const SELECTED_ROW = ['ide-picker-row--selected', 'ide-quick-open-row--selected'].join(' ');
  const OVERLAY_CLASS = ['ide-quick-open', 'ide-target-picker'].join(' ');
  const PANEL_CLASS = ['ide-quick-open-panel', 'ide-target-panel'].join(' ');

  function resolveModule(globalName, requirePath) {
    if (globalRef[globalName]) return globalRef[globalName];
    if (typeof require === 'function') {
      try {
        return require(requirePath);
      } catch (_error) {
        /* unavailable */
      }
    }
    return null;
  }

  // Thunks so each heading keeps a literal key the i18n scanner can read.
  const GROUPS = {
    configure: () => jt('ide.targets.group.configure', 'Configure'),
    build: () => jt('ide.targets.group.build', 'Build'),
    run: () => jt('ide.targets.group.run', 'Run'),
    test: () => jt('ide.targets.group.test', 'Test'),
  };

  // The plain name of where a target came from (product names stay as they are written).
  const SOURCE_NAMES = {
    npm: 'npm',
    pyproject: 'pyproject',
    just: 'just',
    cargo: 'Cargo',
    'cmake-presets': () => jt('ide.targets.source.cmakePresets', 'CMake presets'),
    'cmake-file-api': 'CMake',
    'vscode-tasks': () => jt('ide.targets.source.vscodeTasks', 'VS Code tasks'),
    'vscode-launch': () => jt('ide.targets.source.vscodeLaunch', 'VS Code launch'),
  };

  function sourceName(source) {
    const name = SOURCE_NAMES[String(source || '')];
    if (typeof name === 'function') return name();
    return name || String(source || '');
  }

  // Why entries were skipped, grouped so the last line stays short.
  const REASON_GROUPS = {
    parse_error: 'parse',
    unsupported_form: 'unsupported',
    unsupported_glob: 'unsupported',
    needs_arguments: 'arguments',
    outside_root: 'outside',
    too_large: 'large',
    file_limit: 'large',
    too_many_targets: 'large',
    package_limit: 'large',
    too_deep: 'large',
    name_too_long: 'large',
    unreadable: 'unreadable',
  };
  const REASON_TEXT = {
    parse: (count) => jtn('ide.targets.skip.parse', count, { count }, '{count} parse error', '{count} parse errors'),
    unsupported: (count) => jt('ide.targets.skip.unsupported', '{count} unsupported', { count }),
    arguments: (count) => jtn('ide.targets.skip.arguments', count, { count }, '{count} needs arguments', '{count} need arguments'),
    outside: (count) => jt('ide.targets.skip.outside', '{count} outside the project', { count }),
    large: (count) => jt('ide.targets.skip.large', '{count} too large', { count }),
    unreadable: (count) => jt('ide.targets.skip.unreadable', '{count} unreadable', { count }),
    other: (count) => jt('ide.targets.skip.other', '{count} other', { count }),
  };

  /**
   * What the status-bar item shows. Null when no project is open.
   * @param {{ hasRoot: boolean, enabled: boolean, label?: string, running?: boolean }} state
   * @returns {{ text: string, tone: string, title: string, disabled: boolean } | null}
   */
  function statusView(state) {
    if (!state || !state.hasRoot) return null;
    const none = jt('ide.targets.status.none', 'Target: none');
    if (!state.enabled) {
      return { text: none, tone: 'muted', title: jt('ide.targets.status.disabledTitle', 'Project targets are switched off.'), disabled: true };
    }
    const label = String(state.label || '');
    if (!label) {
      return { text: none, tone: 'muted', title: jt('ide.targets.status.noneTitle', 'Pick the build, run or test target for this project'), disabled: false };
    }
    return {
      text: jt('ide.targets.status.active', 'Target: {label}', { label }),
      tone: state.running ? 'active' : 'muted',
      title: state.running
        ? jt('ide.targets.status.runningTitle', '{label} is running. Pick another target', { label })
        : jt('ide.targets.status.activeTitle', 'Active target: {label}. Ctrl+Shift+B builds it. Pick another target', { label }),
      disabled: false,
    };
  }

  /** The list's last line: the keys, then how many entries were skipped and why (three reasons at most). */
  function footerLine(listing) {
    const debuggable = Array.isArray(listing && listing.targets) && listing.targets.some((target) => target && target.debuggable === true);
    const keys = debuggable
      ? jt('ide.targets.footer.keysDebug', 'Enter: make active · Ctrl+Enter: start now · Shift+Enter: debug')
      : jt('ide.targets.footer.keys', 'Enter: make active · Ctrl+Enter: start now');
    const count = Number(listing && listing.skippedCount) || 0;
    if (count <= 0) return keys;
    const tally = new Map();
    for (const entry of Array.isArray(listing.skipped) ? listing.skipped : []) {
      const group = REASON_GROUPS[String(entry && entry.reason || '')] || 'other';
      tally.set(group, (tally.get(group) || 0) + 1);
    }
    const reasons = [...tally.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_REASONS)
      .map(([group, n]) => REASON_TEXT[group](n));
    const skipped = jtn('ide.targets.footer.skipped', count, { count }, '{count} entry skipped', '{count} entries skipped');
    return reasons.length
      ? jt('ide.targets.footer.withReasons', '{keys} · {skipped} ({reasons})', { keys, skipped, reasons: reasons.join(', ') })
      : jt('ide.targets.footer.withSkipped', '{keys} · {skipped}', { keys, skipped });
  }

  // The plain line for a list that has nothing to show.
  function emptyLine(state, query) {
    if (state === 'disabled') return jt('ide.targets.empty.disabled', 'Project targets are switched off.');
    if (state === 'failed') return jt('ide.targets.empty.helper', 'The helper that reads targets is not available.');
    if (query) return jt('ide.targets.empty.noMatch', 'Nothing matches.');
    return jt('ide.targets.empty.none', 'No targets found in this project.');
  }

  function createIdeTargets(deps) {
    const options = deps || {};
    const getDom = typeof options.getDom === 'function' ? options.getDom : () => ({});
    const getApi = typeof options.getApi === 'function' ? options.getApi : () => null;
    const getRunScripts = typeof options.getRunScripts === 'function' ? options.getRunScripts : () => null;
    const getDebug = typeof options.getDebug === 'function' ? options.getDebug : () => null;
    const getRootKey = typeof options.getRootKey === 'function' ? options.getRootKey : () => '';
    const isEnabled = typeof options.isEnabled === 'function' ? options.isEnabled : () => true;
    const escapeHtml = typeof options.escapeHtml === 'function' ? options.escapeHtml : defaultEscape;
    const requestStatusRender = typeof options.requestStatusRender === 'function' ? options.requestStatusRender : noop;
    const overlayUtils = options.pickerOverlayUtils || resolveModule('rendererIdePickerOverlay', './renderer-ide-picker-overlay') || {};

    const actives = new Map(); // root key -> { id, label } (this app run)
    let listing = null; // { root, state: 'ready' | 'disabled' | 'failed', targets, skipped, skippedCount }
    let loading = false;
    const busy = new Map(); // active target id -> tasks running on its behalf
    let picker = null;
    let rows = [];
    let headingsArmed = false; // a full paint (not an arrow-key row swap) draws the headings
    let ctrlEnter = false;
    let shiftEnter = false;
    let disposed = false;

    const rootKey = () => String(getRootKey() || '');
    const listingFor = (key) => (listing && listing.root === key ? listing : null);

    // The active target for the open project, or null (an id the last list no longer has is none).
    function activeEntry() {
      const key = rootKey();
      const entry = key ? actives.get(key) : null;
      if (!entry) return null;
      const known = listingFor(key);
      if (known && known.state === 'ready' && !known.targets.some((target) => target.id === entry.id)) return null;
      return entry;
    }

    function getStatus() {
      const key = rootKey();
      const entry = activeEntry();
      const known = listingFor(key);
      return statusView({
        hasRoot: Boolean(key),
        enabled: isEnabled() && !(known && known.state === 'disabled'),
        label: entry ? entry.label : '',
        running: Boolean(entry) && (busy.get(entry.id) || 0) > 0,
      });
    }

    async function load() {
      const key = rootKey();
      if (!key) return null;
      const api = getApi();
      let reply;
      try {
        reply = api && typeof api.list === 'function' ? await api.list() : { ok: false, code: 'unavailable' };
      } catch (_error) {
        reply = { ok: false, code: 'unavailable' };
      }
      if (disposed || rootKey() !== key) return null;
      if (reply && reply.ok === true) {
        listing = {
          root: key,
          state: 'ready',
          targets: Array.isArray(reply.targets) ? reply.targets : [],
          skipped: Array.isArray(reply.skipped) ? reply.skipped : [],
          skippedCount: Number(reply.skippedCount) || 0,
        };
      } else {
        listing = { root: key, state: reply && reply.code === 'disabled' ? 'disabled' : 'failed', targets: [], skipped: [], skippedCount: 0 };
      }
      requestStatusRender();
      return listing;
    }

    async function refresh() {
      return load();
    }

    // The list for the open project, loaded once when nothing is known yet.
    async function ensureListing() {
      return listingFor(rootKey()) || load();
    }

    function findTarget(known, id) {
      return known && known.state === 'ready' ? known.targets.find((target) => target.id === id) || null : null;
    }

    async function setActive(id) {
      const known = await ensureListing();
      const target = findTarget(known, String(id || ''));
      if (!target) return false;
      actives.set(known.root, { id: target.id, label: target.label });
      requestStatusRender();
      return true;
    }

    async function activeTarget() {
      if (!activeEntry()) return null;
      const known = await ensureListing();
      const entry = activeEntry();
      return entry ? findTarget(known, entry.id) : null;
    }

    // A `dependsOn` entry names a target by id or, as tasks.json does, by label in the same file.
    function buildDependencies(known, target) {
      const list = [];
      for (const name of Array.isArray(target.dependsOn) ? target.dependsOn : []) {
        const found = known.targets.find((item) => item.id === name)
          || known.targets.find((item) => item.source === target.source && item.file === target.file && item.label === name);
        if (found && found.kind === 'build' && !list.includes(found)) list.push(found);
      }
      return list;
    }

    function mark(ownerId, delta) {
      busy.set(ownerId, Math.max(0, (busy.get(ownerId) || 0) + delta));
      requestStatusRender();
    }

    // Starts one target through the Run view; resolves its outcome ({ ok } is exit code 0).
    async function startTarget(target, ownerId) {
      const runScripts = getRunScripts();
      if (!runScripts || typeof runScripts.runTarget !== 'function') return { ok: false };
      mark(ownerId, 1);
      try {
        const started = await runScripts.runTarget({ id: target.id, kind: target.kind, label: target.label, display: target.display });
        if (!started || !started.started) return { ok: false };
        return (await started.outcome) || { ok: false };
      } finally {
        mark(ownerId, -1);
      }
    }

    // One after another, stopping at the first that does not exit with code 0.
    // Also at a project switch: what follows would start in the project that is open now (JB-510).
    async function runChain(list, ownerId) {
      const key = rootKey();
      mark(ownerId, 1);
      try {
        for (const target of list) {
          const outcome = await startTarget(target, ownerId);
          if (!outcome || outcome.ok !== true || rootKey() !== key) return false;
        }
        return true;
      } finally {
        mark(ownerId, -1);
      }
    }

    function notice(text) {
      const runScripts = getRunScripts();
      if (runScripts && typeof runScripts.showNotice === 'function') runScripts.showNotice(text);
    }

    /**
     * Ctrl+Shift+B. A build or configure target starts; a run or test target builds its
     * build dependencies. False when no target is active, so the caller can fall back.
     */
    async function buildActive() {
      const target = await activeTarget();
      if (!target) return false;
      if (target.kind === 'build' || target.kind === 'configure') {
        void startTarget(target, target.id);
        return true;
      }
      const list = buildDependencies(listingFor(rootKey()), target);
      if (!list.length) {
        notice(jt('ide.targets.nothingToBuild', 'This target has nothing to build.'));
        return true;
      }
      await runChain(list, target.id);
      return true;
    }

    /** "Run builds then runs": a run or test target's builds first (each must exit 0), then the target. */
    async function startActive() {
      const target = await activeTarget();
      if (!target) return false;
      if (target.kind === 'build' || target.kind === 'configure') return buildActive();
      const list = buildDependencies(listingFor(rootKey()), target);
      if (list.length && !(await runChain(list, target.id))) return true;
      void startTarget(target, target.id);
      return true;
    }

    // A Cargo run target is debugged from its built file: its package's build comes first.
    function debugBuilds(known, target) {
      const list = buildDependencies(known, target);
      if (!list.length && target.source === 'cargo') {
        const build = known.targets.find((item) => item.kind === 'build' && item.source === 'cargo' && item.file === target.file);
        if (build) list.push(build);
      }
      return list;
    }

    /**
     * Debug beside Run (row 224 C7): the active run target's builds (each must exit 0), then
     * the debugger. False when no target is active, so the caller can offer the list.
     */
    async function debugActive() {
      const target = await activeTarget();
      if (!target) return false;
      const debug = getDebug();
      if (target.debuggable !== true || !debug || typeof debug.startTarget !== 'function') {
        notice(jt('ide.targets.notDebuggable', 'This target cannot be debugged. Pick a program, a CMake executable, a Cargo binary or a launch.json entry.'));
        return { ok: false, code: 'not_debuggable' };
      }
      const list = debugBuilds(listingFor(rootKey()), target);
      if (list.length && !(await runChain(list, target.id))) return { ok: false, code: 'build_failed' };
      return debug.startTarget(target);
    }

    // ---- the picker ----
    const status = (text, extra = '') => `<div class="ide-picker-status ide-quick-open-status${extra}">${escapeHtml(text)}</div>`;

    function rowMarkup(target, index, selected) {
      const off = target.runnable === false;
      const title = off
        ? jt('ide.targets.row.unusable', 'This target cannot be run as written.')
        : `${target.label} · ${target.display}`;
      let heading = '';
      if (headingsArmed && (index === 0 || rows[index - 1].kind !== target.kind)) {
        heading = status((GROUPS[target.kind] || GROUPS.run)(), ' ide-target-group');
      }
      return heading
        + `<div class="ide-picker-row ide-quick-open-row${selected ? ` ${SELECTED_ROW}` : ''}${off ? ' ide-target-row--off' : ''}"`
        + ` role="option" aria-selected="${selected ? 'true' : 'false'}"${off ? ' aria-disabled="true"' : ''}`
        + ` data-ide-target-index="${index}" title="${escapeHtml(title)}">`
        + `<span class="ide-picker-name ide-quick-open-name">${escapeHtml(target.label)}</span>`
        + `<span class="ide-picker-path ide-quick-open-path">${escapeHtml(target.display)}</span>`
        + `<span class="ide-target-source">${escapeHtml(sourceName(target.source))}</span>`
        + '</div>';
    }

    function computeRows(query) {
      headingsArmed = true;
      const known = listingFor(rootKey());
      const needle = String(query || '').trim().toLowerCase();
      const all = known && known.state === 'ready' ? known.targets : [];
      rows = KIND_ORDER.flatMap((kind) => all.filter((target) => target.kind === kind
        && (!needle || String(target.label).toLowerCase().includes(needle) || String(target.display).toLowerCase().includes(needle))))
        .slice(0, MAX_PICKER_ROWS);
      return rows;
    }

    function choose(target, start, debug) {
      if (!target) return;
      const key = rootKey();
      if (!key) return;
      actives.set(key, { id: target.id, label: target.label });
      requestStatusRender();
      if (debug && target.debuggable === true) void debugActive();
      else if (start) void startActive();
    }

    // The overlay's Enter handler does not pass the key event on: the Ctrl key is read
    // here first, in the capture phase on the overlay.
    function watchCtrl() {
      const stage = getDom().ideEditorStage || getDom().ideView || null;
      const overlay = stage && typeof stage.querySelector === 'function' ? stage.querySelector('[data-ide-target-picker]') : null;
      if (!overlay || overlay.__ideTargetCtrlWatch) return;
      overlay.__ideTargetCtrlWatch = true;
      overlay.addEventListener('keydown', (event) => {
        ctrlEnter = event.key === 'Enter' && (event.ctrlKey === true || event.metaKey === true);
        shiftEnter = event.key === 'Enter' && event.shiftKey === true && !ctrlEnter;
      }, true);
    }

    function ensurePicker() {
      if (picker) return picker;
      if (typeof overlayUtils.createIdePickerOverlay !== 'function') return null;
      picker = overlayUtils.createIdePickerOverlay({
        getDom,
        overlayClass: OVERLAY_CLASS,
        panelClass: PANEL_CLASS,
        fieldClass: 'ide-quick-open-field',
        resultsClass: 'ide-quick-open-results',
        overlayAttrs: { 'data-ide-target-picker': '1' },
        placeholder: jt('ide.targets.picker.placeholder', 'Pick a target (type to filter)'),
        ariaLabel: jt('ide.targets.picker.label', 'Project target'),
        resultsAriaLabel: escapeHtml(jt('ide.targets.picker.results', 'Project targets')),
        inputDataset: { 'ide-target-picker-input': '1' },
        inputSelector: '[data-ide-target-picker-input]',
        rowSelector: '[data-ide-target-index]',
        callbacks: {
          resetOnOpen: () => { loading = true; },
          loadItems: async () => {
            try {
              await load();
            } finally {
              loading = false;
            }
          },
          isLoading: () => loading && !listingFor(rootKey()),
          renderLoadingStatus: () => status(jt('ide.targets.picker.loading', 'Looking for targets…')),
          computeMatches: computeRows,
          buildRowMarkup: rowMarkup,
          renderTrailingStatus: () => {
            headingsArmed = false;
            return status(footerLine(listingFor(rootKey())), ' ide-target-keys');
          },
          renderEmptyStatus: (query) => {
            headingsArmed = false;
            const known = listingFor(rootKey());
            return status(emptyLine(known ? known.state : (isEnabled() ? 'ready' : 'disabled'), query));
          },
          onSubmit: (target, { close }) => {
            const start = ctrlEnter;
            const debug = shiftEnter;
            ctrlEnter = false;
            shiftEnter = false;
            close();
            choose(target, start, debug);
          },
          onRowClick: (rowEl, { close }) => {
            const target = rows[Number(rowEl.dataset.ideTargetIndex)];
            close();
            choose(target, false);
          },
        },
      });
      return picker;
    }

    // The status-bar item's action: the list (also when switched off, where it says so).
    async function openPicker() {
      if (!rootKey()) return false;
      const overlay = ensurePicker();
      if (!overlay || !overlay.open()) return false;
      watchCtrl();
      return true;
    }

    function dispose() {
      disposed = true;
      picker?.dispose?.();
      picker = null;
    }

    return { getStatus, openPicker, refresh, setActive, buildActive, startActive, debugActive, dispose };
  }

  return { createIdeTargets, statusView, footerLine, sourceName };
});
