/* renderer/shell/renderer-settings-offline-wikipedia.js
 *
 * Settings > Tools > Offline Wikipedia (row 288, D1 A / D2 B).
 * Main owns kiwix-serve, file validation, pinned download, and persisted settings
 * (services/offline-wikipedia-service.js); this controller owns the view model,
 * the three always-visible flat rows, the inline GPL-3.0 / SHA-256 setup drawer,
 * live download progress, and one bridge subscription.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsOfflineWikipediaUtils = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
    || globalThis.jennyI18nFallback
    || function (key, fallback, params) {
      if (!params) return fallback;
      return String(fallback).replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
      ));
    };

  // The file's own date, as the month and year a reader needs to judge how old an article is.
  function editionLabel(edition) {
    const at = /^\d{4}-\d{2}-\d{2}$/.test(edition) ? new Date(`${edition}T00:00:00Z`) : null;
    return at && Number.isFinite(at.getTime())
      ? new Intl.DateTimeFormat(globalThis.jennyI18n?.locale || 'en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(at) : edition;
  }

  const VALID_STATES = new Set(['stopped', 'starting', 'ready', 'crashed']);
  const WORKING_PHASES = new Set(['downloading', 'checking', 'publishing']);
  const RETRYABLE_PROBLEMS = new Set([
    'file_not_found', 'file_unreadable', 'kiwix_port_busy', 'kiwix_start_failed', 'kiwix_readiness_timeout',
    'kiwix_runtime_missing',
  ]);
  const PATH_REFUSED_PROBLEMS = new Set([
    'file_link_in_path', 'file_network_or_device_path', 'file_subst_drive',
    'file_not_regular_file', 'file_too_broad', 'file_invalid_path', 'file_not_absolute', 'file_inside_project',
  ]);
  const FOCUS_FALLBACKS = Object.freeze({
    offlineWikipediaSetUp: ['offlineWikipediaAcceptInstall', 'offlineWikipediaCloseDisclosure'],
    offlineWikipediaCloseDisclosure: ['offlineWikipediaSetUp'],
    offlineWikipediaAcceptInstall: ['offlineWikipediaCancelInstall', 'offlineWikipediaSetUp', 'offlineWikipediaChooseFile'],
    offlineWikipediaCancelInstall: ['offlineWikipediaSetUp', 'offlineWikipediaChooseFile'],
    offlineWikipediaRetry: ['offlineWikipediaChooseFile'],
  });
  const BYTES_PER_MB = 1000 * 1000;
  const CONFIRM_INSTALL = Object.freeze({ confirmed: true });

  const stringUtils = (typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null);
  const { escapeHtml, clearHtml, setSanitizedHtml } = stringUtils;

  function text(value, max = 4096) {
    return String(value == null ? '' : value).trim().slice(0, max);
  }

  function count(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }

  function megabytes(bytes) {
    return (bytes / BYTES_PER_MB).toFixed(1);
  }

  function normalizePlan(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const activeRaw = source.active && typeof source.active === 'object' ? source.active : null;
    const phase = activeRaw && WORKING_PHASES.has(activeRaw.phase) ? activeRaw.phase : '';
    return {
      supported: source.supported === true,
      installed: source.installed === true,
      version: text(source.version, 40) || '4.0.0',
      archiveBytes: count(source.archiveBytes),
      extractedBytes: count(source.extractedBytes),
      source: text(source.source, 120) || 'download.kiwix.org',
      license: text(source.license, 60) || 'GPL-3.0-or-later',
      active: phase ? {
        phase,
        downloadedBytes: count(activeRaw.downloadedBytes),
        totalBytes: count(activeRaw.totalBytes) || count(source.archiveBytes),
      } : null,
    };
  }

  function normalizeState(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const available = source.available !== false;
    const state = VALID_STATES.has(source.state) ? source.state : 'stopped';
    return {
      available,
      enabled: source.enabled === true,
      zimPath: text(source.zimPath, 4096),
      state,
      problem: text(source.problem, 120),
      edition: text(source.edition, 120),
      wikiHost: text(source.wikiHost, 120),
      localOnly: source.localOnly === true,
      lastInstallCode: text(source.lastInstallCode, 80),
      plan: normalizePlan(source.plan),
    };
  }

  function isRetryableProblem(model) {
    if (!model.enabled || !model.zimPath) return false;
    if (model.state === 'crashed') return true;
    return RETRYABLE_PROBLEMS.has(model.problem) || model.problem.startsWith('kiwix_exited:');
  }

  function localOnlyMessage() {
    return jt('models.library.runtime.localOnly', 'Local only is on, so Jenny downloads nothing.');
  }

  function problemMessage(code) {
    const problem = text(code, 120);
    if (!problem) return '';
    if (problem === 'unsupported_platform') return jt('settings.wikipedia.unsupported', 'Windows only for now.');
    if (problem === 'file_not_chosen') return jt('settings.wikipedia.problem.noFile', 'Choose a local Wikipedia .zim file to start.');
    if (problem === 'not_installed') return jt('settings.wikipedia.problem.notInstalled', 'Set up the local search program (kiwix-serve) to start.');
    if (problem === 'file_not_found' || problem === 'file_missing') {
      return jt('settings.wikipedia.problem.fileNotFound', 'File not found. Check the drive or choose another .zim file.');
    }
    if (problem === 'file_not_zim') return jt('settings.wikipedia.problem.notZim', 'That file is not a valid Kiwix .zim archive.');
    if (problem === 'file_name_unsupported') {
      return jt('settings.wikipedia.problem.nameUnsupported', 'Rename the .zim file using plain letters, digits, dots, hyphens, or underscores (no spaces or accents).');
    }
    if (PATH_REFUSED_PROBLEMS.has(problem)) {
      return jt('settings.wikipedia.problem.pathRefused', 'Choose an ordinary local .zim file (no links, network shares, or device paths).');
    }
    if (problem === 'file_unreadable') return jt('settings.wikipedia.problem.unreadable', 'Jenny could not read that .zim file. Check permissions and try again.');
    if (problem === 'kiwix_runtime_missing') {
      return jt('settings.wikipedia.problem.runtimeMissing', 'Windows is missing the Microsoft Visual C++ Redistributable (x64), which the local search program needs. Install it, then try Retry.');
    }
    if (problem === 'kiwix_port_busy') return jt('settings.wikipedia.problem.portBusy', 'Local port 8036 is already in use by another program.');
    if (problem === 'kiwix_file_not_wikipedia') return jt('settings.wikipedia.problem.notWikipedia', 'That .zim file is not a Wikipedia archive.');
    if (problem === 'kiwix_file_no_index') return jt('settings.wikipedia.problem.noIndex', 'That .zim file has no full-text search index.');
    if (problem === 'kiwix_readiness_timeout') return jt('settings.wikipedia.problem.timeout', 'The local search program did not respond in time. Try Retry.');
    if (problem === 'kiwix_catalog_invalid') return jt('settings.wikipedia.problem.catalogInvalid', 'Jenny could not read the catalogue in that .zim file.');
    if (problem.startsWith('kiwix_exited:')) return jt('settings.wikipedia.problem.crashed', 'The local search program stopped unexpectedly. Try Retry.');
    if (problem === 'kiwix_start_failed') return jt('settings.wikipedia.problem.startFailed', 'The local search program could not start. Try Retry.');
    return jt('settings.wikipedia.problem.generic', 'Offline Wikipedia is not ready. Check your file and try Retry.');
  }

  function installErrorMessage(code) {
    const reason = text(code, 80);
    if (!reason || reason === 'cancelled') return '';
    if (reason === 'local_only') return localOnlyMessage();
    if (reason === 'download_failed') {
      return jt('settings.wikipedia.install.downloadFailed', 'Not installed · download.kiwix.org could not be reached. Nothing was changed.');
    }
    if (reason === 'integrity_mismatch') {
      return jt('settings.wikipedia.install.integrityMismatch', 'Not installed · The download did not match the expected SHA-256 fingerprint and was deleted.');
    }
    if (reason === 'unpack_failed' || reason === 'install_invalid') {
      return jt('settings.wikipedia.install.invalid', 'Not installed · The downloaded archive could not be verified. Nothing was changed.');
    }
    if (reason === 'publish_failed') {
      return jt('settings.wikipedia.install.publishFailed', 'Not installed · Could not write kiwix-serve to disk. Check free space and try again.');
    }
    return jt('settings.wikipedia.install.failed', 'Not installed · kiwix-serve could not be installed. Nothing was changed.');
  }

  function statusFor(model) {
    if (!model.plan.supported) {
      return {
        pillState: '',
        pillLabel: jt('settings.wikipedia.status.notAvailable', 'Not available'),
        help: jt('settings.wikipedia.unsupported', 'Windows only for now.'),
      };
    }
    if (!model.enabled) {
      return {
        pillState: '',
        pillLabel: '',
        help: jt('settings.wikipedia.help.off', 'Search and read a local Wikipedia .zim file with no internet.'),
      };
    }
    if (model.state === 'ready') {
      return {
        pillState: 'ready',
        pillLabel: model.edition
          ? jt('settings.wikipedia.status.readyEdition', 'Ready · {edition}', { edition: editionLabel(model.edition) })
          : jt('settings.wikipedia.status.ready', 'Ready'),
        help: jt('settings.wikipedia.help.ready', 'Available in every personal chat, even offline or under Local only.'),
      };
    }
    if (model.state === 'starting') {
      return {
        pillState: '',
        pillLabel: jt('settings.wikipedia.status.starting', 'Starting…'),
        help: jt('settings.wikipedia.help.starting', 'Starting local Wikipedia search…'),
      };
    }
    if (model.problem === 'file_not_found' || model.problem === 'file_missing') {
      return {
        pillState: 'blocked',
        pillLabel: jt('settings.wikipedia.status.fileNotFound', 'File not found'),
        help: problemMessage(model.problem),
      };
    }
    if (model.problem === 'file_not_chosen' || model.problem === 'not_installed') {
      return {
        pillState: 'blocked',
        pillLabel: jt('settings.wikipedia.status.needsSetup', 'Needs setup'),
        help: problemMessage(model.problem),
      };
    }
    if (model.problem === 'kiwix_port_busy') {
      return {
        pillState: 'blocked',
        pillLabel: jt('settings.wikipedia.status.portBusy', 'Port 8036 busy'),
        help: problemMessage(model.problem),
      };
    }
    if (model.problem === 'kiwix_file_not_wikipedia') {
      return {
        pillState: 'blocked',
        pillLabel: jt('settings.wikipedia.status.notWikipedia', 'Not a Wikipedia file'),
        help: problemMessage(model.problem),
      };
    }
    if (model.problem === 'kiwix_file_no_index') {
      return {
        pillState: 'blocked',
        pillLabel: jt('settings.wikipedia.status.noIndex', 'No search index'),
        help: problemMessage(model.problem),
      };
    }
    if (model.problem === 'kiwix_readiness_timeout') {
      return {
        pillState: 'blocked',
        pillLabel: jt('settings.wikipedia.status.timeout', 'Timed out'),
        help: problemMessage(model.problem),
      };
    }
    return {
      pillState: 'blocked',
      pillLabel: jt('settings.wikipedia.status.stopped', 'Stopped'),
      help: problemMessage(model.problem) || jt('settings.wikipedia.problem.generic', 'Offline Wikipedia is not ready. Check your file and try Retry.'),
    };
  }

  function statusPillMarkup(label, state) {
    if (!label) return '';
    return '<span class="settings-page-status" role="status"'
      + (state ? ' data-state="' + escapeHtml(state) + '"' : '') + '>'
      + (state ? '<span class="settings-page-status-dot" aria-hidden="true"></span>' : '')
      + escapeHtml(label) + '</span>';
  }

  function ensureHostGroup(documentRef) {
    if (!documentRef || typeof documentRef.getElementById !== 'function') return { group: null, host: null };
    let group = documentRef.getElementById('toolsWikipediaGroup');
    let host = documentRef.getElementById('toolsWikipediaHost');
    if (host) return { group, host };
    const webList = documentRef.getElementById('toolsWebList');
    const webGroup = webList?.closest?.('.settings-group') || null;
    if (!webGroup || typeof documentRef.createElement !== 'function') return { group: null, host: null };
    group = documentRef.createElement('div');
    group.className = 'settings-group';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-labelledby', 'toolsWikipediaHeading');
    group.id = 'toolsWikipediaGroup';
    group.dataset.featureFlag = 'offline_wikipedia';
    group.hidden = true;
    const heading = documentRef.createElement('h4');
    heading.className = 'settings-group-heading';
    heading.id = 'toolsWikipediaHeading';
    heading.textContent = jt('settings.tools.wikipedia.heading', 'Offline Wikipedia');
    host = documentRef.createElement('div');
    host.id = 'toolsWikipediaHost';
    group.appendChild(heading);
    group.appendChild(host);
    webGroup.after(group);
    return { group, host };
  }

  function createOfflineWikipediaController(options = {}) {
    const windowRef = options.windowRef || (typeof globalThis !== 'undefined' ? globalThis.window || globalThis : null);
    const documentRef = options.documentRef || windowRef?.document || null;
    const ensured = (!options.host && documentRef) ? ensureHostGroup(documentRef) : { group: null, host: null };
    const host = options.host || ensured.host || documentRef?.getElementById?.('toolsWikipediaHost') || null;
    const group = options.group || ensured.group || documentRef?.getElementById?.('toolsWikipediaGroup') || null;
    const inventory = options.inventory || windowRef?.inventory || {};
    const getBridge = typeof options.getBridge === 'function'
      ? options.getBridge
      : () => windowRef?.jennyShell?.offlineWikipedia || null;

    let model = normalizeState({ available: false, plan: { supported: true } });
    let loaded = false;
    let disclosureOpen = false;
    let pending = false;
    let actionError = '';
    let disposed = false;
    let unsubscribe = null;
    let generation = 0;
    let paintedMarkup = null;
    const cleanups = [];

    function button(id, label, variant = 'secondary', size = 'sm', disabled = false) {
      if (typeof inventory.actionButton !== 'function') return '';
      return inventory.actionButton({
        id,
        label,
        variant,
        size,
        disabled: disabled || pending || !getBridge(),
      });
    }

    function disclosureMarkup() {
      const archiveMb = model.plan.archiveBytes ? megabytes(model.plan.archiveBytes) : '18.4';
      const extractedMb = model.plan.extractedBytes ? String(Math.round(model.plan.extractedBytes / BYTES_PER_MB)) : '45';
      const facts = [
        [jt('settings.wikipedia.fact.version', 'Version'), jt('settings.wikipedia.fact.versionValue', 'kiwix-serve {version} (Windows x64)', { version: model.plan.version })],
        [jt('settings.wikipedia.fact.source', 'Source'), jt('settings.wikipedia.fact.sourceValue', '{source}, checked against a SHA-256 fingerprint built into Jenny', { source: model.plan.source })],
        [jt('settings.wikipedia.fact.size', 'Size'), jt('settings.wikipedia.fact.sizeValue', '{download} MB download (about {unpacked} MB unpacked)', { download: archiveMb, unpacked: extractedMb })],
        [jt('settings.wikipedia.fact.runs', 'Runs'), jt('settings.wikipedia.fact.runsValue', 'only on this PC (127.0.0.1:8036); stops when switched off or when Jenny quits')],
      ];
      return '<div class="pdf-addon-disclosure">'
        + '<p class="settings-group-copy">' + escapeHtml(jt('settings.wikipedia.disclosure', 'Jenny downloads kiwix-serve, an open-source program licensed under GNU GPL-3.0-or-later. Jenny is MIT-licensed and does not bundle it; installing it is your choice.')) + '</p>'
        + '<dl class="pdf-addon-facts">'
        + facts.map(([term, value]) => '<dt>' + escapeHtml(term) + '</dt><dd>' + escapeHtml(value) + '</dd>').join('')
        + '</dl>'
        + '</div>'
        + '<div class="settings-actions">'
        + button('offlineWikipediaAcceptInstall', jt('settings.wikipedia.acceptInstall', 'Accept and install'), 'primary', 'md', model.localOnly)
        + button('offlineWikipediaCloseDisclosure', jt('common.cancel', 'Cancel'), 'secondary', 'md', false)
        + '</div>';
    }

    function progressBlockMarkup() {
      const active = model.plan.active;
      if (!active || typeof inventory.statusRow !== 'function') return '';
      let message = jt('settings.wikipedia.install.installing', 'Installing…');
      let progress = null;
      if (active.phase === 'downloading') {
        message = active.totalBytes
          ? jt('settings.wikipedia.install.downloading', 'Downloading · {done} of {total} MB', {
            done: megabytes(active.downloadedBytes),
            total: megabytes(active.totalBytes),
          })
          : jt('settings.wikipedia.install.downloadingStart', 'Downloading…');
        if (active.totalBytes) {
          progress = {
            value: active.downloadedBytes,
            max: active.totalBytes,
            label: jt('settings.wikipedia.install.downloadProgress', 'Download progress'),
            warningThreshold: 2,
            dangerThreshold: 2,
          };
        }
      } else if (active.phase === 'checking') {
        message = jt('settings.wikipedia.install.checking', 'Checking fingerprint and version…');
      }
      return inventory.statusRow({
        tone: 'pending',
        spinner: true,
        message,
        progress,
        ariaLive: 'polite',
      }) + '<p class="settings-field-note">' + escapeHtml(jt('settings.wikipedia.install.workingNote', 'Then: verify fingerprint → check version → start Wikipedia. Chats keep working meanwhile.')) + '</p>';
    }

    function getMarkup() {
      if (!model.available || typeof inventory.settingsField !== 'function' || typeof inventory.toggleSwitch !== 'function') {
        return '';
      }
      const supported = model.plan.supported;
      const parentOff = !model.enabled || !supported;
      const working = Boolean(model.plan.active);
      const summary = statusFor(model);

      // 1. Main switch row
      const toggleHtml = inventory.toggleSwitch({
        id: 'offlineWikipediaEnabled',
        label: jt('settings.tools.wikipedia.heading', 'Offline Wikipedia'),
        bare: true,
        checked: model.enabled && supported,
        disabled: !supported || pending || !getBridge(),
        labelledBy: 'toolsWikipediaSwitchTitle',
      });
      const mainRow = inventory.settingsField({
        id: 'offlineWikipediaRow',
        variant: 'row',
        titleId: 'toolsWikipediaSwitchTitle',
        label: jt('settings.tools.wikipedia.heading', 'Offline Wikipedia'),
        help: summary.help,
        controlHtml: statusPillMarkup(summary.pillLabel, summary.pillState) + toggleHtml,
      });

      // 2. Wikipedia .zim file sub-row (always visible, greyed while off)
      const missingFile = model.enabled && (model.problem === 'file_not_found' || model.problem === 'file_missing');
      const fileHelp = !model.zimPath
        ? jt('settings.wikipedia.file.none', 'No file chosen yet.')
        : (missingFile
          ? jt('settings.wikipedia.file.savedKept', '{path} (saved path kept)', { path: model.zimPath })
          : model.zimPath);
      const retryButton = !parentOff && isRetryableProblem(model)
        ? button('offlineWikipediaRetry', jt('common.retry', 'Retry'), 'secondary', 'sm', false)
        : '';
      const chooseLabel = model.zimPath
        ? jt('settings.wikipedia.file.change', 'Change…')
        : jt('settings.wikipedia.file.choose', 'Choose file…');
      const fileRow = inventory.settingsField({
        id: 'offlineWikipediaFileRow',
        variant: 'row',
        className: 'settings-field--sub',
        dataset: parentOff ? { 'setting-parent-off': 'true' } : undefined,
        label: jt('settings.wikipedia.file.label', 'Wikipedia file (.zim)'),
        help: fileHelp,
        controlHtml: retryButton + button('offlineWikipediaChooseFile', chooseLabel, 'secondary', 'sm', parentOff),
      });

      // 3. Search program (kiwix-serve) sub-row (always visible, greyed while off)
      const archiveMb = model.plan.archiveBytes ? megabytes(model.plan.archiveBytes) : '18.4';
      let programHelp;
      let programControl;
      if (!supported) {
        programHelp = jt('settings.wikipedia.unsupported', 'Windows only for now.');
        programControl = statusPillMarkup(jt('settings.wikipedia.status.notAvailable', 'Not available'), '');
      } else if (working) {
        programHelp = jt('settings.wikipedia.program.helpLocal', 'Runs locally on 127.0.0.1:8036 only while on.');
        programControl = statusPillMarkup(jt('settings.wikipedia.program.working', 'Working…'), '')
          + button('offlineWikipediaCancelInstall', jt('common.cancel', 'Cancel'), 'secondary', 'sm', model.plan.active.phase === 'publishing');
      } else if (model.plan.installed) {
        programHelp = jt('settings.wikipedia.program.installedHelp', 'kiwix-serve {version} installed. Runs locally on 127.0.0.1:8036 only while on.', { version: model.plan.version });
        programControl = statusPillMarkup(jt('settings.wikipedia.program.installed', 'Installed'), parentOff ? '' : 'ready');
      } else if (model.localOnly) {
        programHelp = jt('settings.wikipedia.program.localOnlyHelp', 'Local only is on, so Jenny downloads nothing. Already-installed Wikipedia keeps working.');
        programControl = statusPillMarkup(jt('settings.wikipedia.program.localOnly', 'Local only'), parentOff ? '' : 'blocked')
          + button('offlineWikipediaSetUp', jt('settings.wikipedia.program.setUp', 'Set up…'), 'secondary', 'sm', true);
      } else {
        programHelp = jt('settings.wikipedia.program.notInstalledHelp', 'Not installed (kiwix-serve {version}, ~{size} MB download).', { version: model.plan.version, size: archiveMb });
        const setupBtn = !disclosureOpen
          ? button('offlineWikipediaSetUp', model.lastInstallCode && model.lastInstallCode !== 'cancelled'
            ? jt('common.retry', 'Retry')
            : jt('settings.wikipedia.program.setUp', 'Set up…'), 'secondary', 'sm', parentOff)
          : '';
        programControl = statusPillMarkup(jt('settings.wikipedia.program.notInstalled', 'Not installed'), '') + setupBtn;
      }

      const programRow = inventory.settingsField({
        id: 'offlineWikipediaProgramRow',
        variant: 'row',
        className: 'settings-field--sub',
        dataset: parentOff ? { 'setting-parent-off': 'true' } : undefined,
        label: jt('settings.wikipedia.program.label', 'Search program'),
        help: programHelp,
        controlHtml: programControl,
      });

      const showDisclosure = !parentOff && !model.plan.installed && !working && disclosureOpen;
      const installError = !parentOff && !working && !model.plan.installed ? installErrorMessage(model.lastInstallCode) : '';
      const alertText = actionError || installError;
      const blockParts = [
        showDisclosure ? disclosureMarkup() : '',
        working ? progressBlockMarkup() : '',
        alertText ? '<p class="settings-field-note" role="alert">' + escapeHtml(alertText) + '</p>' : '',
      ].filter(Boolean).join('');

      return mainRow + fileRow + programRow
        + (blockParts ? '<div class="settings-field-block wikipedia-settings-sub-block" data-wikipedia-block>' + blockParts + '</div>' : '');
    }

    function restoreFocus(activeAction, activeToggle) {
      if (activeAction) {
        const candidates = [activeAction, ...(FOCUS_FALLBACKS[activeAction] || [])];
        for (const action of candidates) {
          const el = host.querySelector?.(`[data-action="${action}"]`);
          if (el && !el.disabled) { el.focus?.(); return; }
        }
        host.querySelector?.('[data-inv-toggle="offlineWikipediaEnabled"]')?.focus?.();
        return;
      }
      if (activeToggle) host.querySelector?.(`[data-inv-toggle="${activeToggle}"]`)?.focus?.();
    }

    function render() {
      if (disposed || !host) return;
      if (group && loaded) group.hidden = !model.available;
      host.dataset.wikipediaState = model.available ? (model.enabled ? model.state : 'off') : 'unavailable';
      const markup = getMarkup();
      if (markup === paintedMarkup) return;
      const active = documentRef?.activeElement;
      const activeAction = active && host.contains?.(active) ? active.getAttribute?.('data-action') : '';
      const activeToggle = active && host.contains?.(active) ? active.getAttribute?.('data-inv-toggle') : '';
      if (markup) setSanitizedHtml(host, markup);
      else clearHtml(host);
      paintedMarkup = markup;
      restoreFocus(activeAction, activeToggle);
    }

    function setModel(raw) {
      if (disposed) return;
      const next = normalizeState(raw);
      if (!next.enabled) {
        disclosureOpen = false;
        actionError = '';
      } else if (next.plan.installed || next.plan.active) {
        disclosureOpen = false;
      }
      model = next;
      loaded = true;
      render();
    }

    async function refresh() {
      const bridge = getBridge();
      if (!bridge || typeof bridge.getState !== 'function') {
        setModel({ available: false });
        return model;
      }
      const request = ++generation;
      try {
        const result = await bridge.getState();
        if (!disposed && request === generation) setModel(result);
      } catch (_error) {
        if (!disposed && request === generation && !loaded) setModel({ available: false });
      }
      return model;
    }

    async function invoke(method, payload) {
      const bridge = getBridge();
      if (pending || !bridge || typeof bridge[method] !== 'function') return;
      pending = true;
      actionError = '';
      render();
      const request = ++generation;
      try {
        const result = payload === undefined ? await bridge[method]() : await bridge[method](payload);
        if (disposed) return;
        if (result && result.ok === false && result.authorized !== false) {
          if (method === 'chooseFile' && result.reason) actionError = problemMessage(result.reason);
          else if (method === 'install' && result.reason) actionError = installErrorMessage(result.reason);
          else actionError = jt('settings.wikipedia.actionFailed', 'That did not work. Try again.');
        }
        if (request === generation && result && typeof result === 'object' && ('state' in result || 'available' in result)) {
          setModel(result);
        }
      } catch (_error) {
        actionError = jt('settings.wikipedia.actionFailed', 'That did not work. Try again.');
      } finally {
        pending = false;
        render();
      }
    }

    function onClick(event) {
      const target = event?.target?.closest?.('[data-action^="offlineWikipedia"]');
      if (!target || !host?.contains?.(target) || target.disabled) return;
      const action = target.getAttribute('data-action');
      if (action === 'offlineWikipediaSetUp') { disclosureOpen = true; actionError = ''; render(); return; }
      if (action === 'offlineWikipediaCloseDisclosure') { disclosureOpen = false; render(); return; }
      if (action === 'offlineWikipediaChooseFile') void invoke('chooseFile');
      else if (action === 'offlineWikipediaRetry') void invoke('retry');
      else if (action === 'offlineWikipediaAcceptInstall') void invoke('install', CONFIRM_INSTALL);
      else if (action === 'offlineWikipediaCancelInstall') void invoke('cancel');
    }

    function onToggleChange(event) {
      if (event?.detail?.id !== 'offlineWikipediaEnabled') return;
      void invoke('setEnabled', { enabled: event.detail.checked === true });
    }

    function bind() {
      if (disposed) return;
      if (host?.addEventListener) {
        inventory.toggleSwitch?.initToggleHandlers?.(documentRef || host);
        host.addEventListener('click', onClick);
        host.addEventListener('inv-toggle-change', onToggleChange);
        cleanups.push(() => {
          host.removeEventListener('click', onClick);
          host.removeEventListener('inv-toggle-change', onToggleChange);
        });
      }
      const bridge = getBridge();
      if (bridge && typeof bridge.onChanged === 'function') {
        try {
          const maybe = bridge.onChanged((state) => {
            generation += 1;
            setModel(state);
          });
          if (typeof maybe === 'function') unsubscribe = maybe;
        } catch (_error) { /* refresh() still hydrates once */ }
      }
      render();
      void refresh();
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      if (typeof unsubscribe === 'function') {
        try { unsubscribe(); } catch (_error) { /* best effort */ }
      }
      for (const cleanup of cleanups.splice(0)) cleanup();
    }

    return { bind, dispose, refresh, render, getModel: () => ({ ...model, plan: { ...model.plan } }) };
  }

  function bindOfflineWikipediaSettings(windowRef, registerCleanup) {
    const controller = createOfflineWikipediaController({ windowRef, documentRef: windowRef.document });
    controller.bind();
    registerCleanup(() => controller.dispose());
  }

  return {
    bindOfflineWikipediaSettings,
    createOfflineWikipediaController,
    normalizeState,
    problemMessage,
    installErrorMessage,
    statusFor,
  };
});
