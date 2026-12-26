(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../shared/string-utils'),
      require('../inventory/action-button'),
      require('../inventory/badge'),
      require('./renderer-health-pill-facts'),
      require('./renderer-health-pill-popover-patch'),
      require('../inventory/toggle-switch'),
      require('../inventory/spinner')
    );
    return;
  }
  root.rendererHealthPillMarkupUtils = factory(
    root.stringUtils,
    root.inventoryActionButton,
    root.inventoryBadge,
    root.rendererHealthPillFacts,
    root.rendererHealthPillPopoverPatch,
    root.inventoryToggleSwitch,
    root.inventorySpinner
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, injectedActionButton, injectedBadge, facts, patch, injectedToggle, injectedSpinner) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };

  const ID_PILL_BUTTON = 'workbenchHealthPillButton';
  const ID_POPOVER = 'workbenchHealthPopover';

  const escapeHtml = stringUtils.escapeHtml;
  const normString = stringUtils.normalizeString;
  // The fact formatters live in renderer-health-pill-facts.js (row 210); these names stay importable from here.
  const { buildPopoverRow, formatManagedServer, formatLoadClock } = facts;

  const runModeText = (pauseState) => facts.pauseText(pauseState) || jt('healthPill.runMode.autoChip', 'Auto');

  /* The health dot, plus (only while Auto run is on) the run-mode chip as its
   * own button beside it: it opens the run-mode setting, not this dialog. The
   * dot's name carries every visible segment (status, engine, model, unseen
   * errors, remote devices); the badge itself is presentational. */
  function buildPillMarkup(toneLabel, options) {
    const opts = options || {};
    const tone = escapeHtml(toneLabel.tone || 'muted');
    const words = normString(toneLabel.words);
    // A load's clock keeps its own box so a long model name gives way before it (gate 2026-12-12).
    const clock = toneLabel.loading ? String(toneLabel.clock || '') : '';
    const fullLabel = String(words || toneLabel.label || '');
    const clocked = Boolean(clock) && fullLabel.endsWith(clock);
    const labelHtml = clocked
      ? '<span class="workbench-health-pill-name">' + escapeHtml(fullLabel.slice(0, fullLabel.length - clock.length)) + '</span>'
        + '<span class="workbench-health-pill-clock">' + escapeHtml(clock) + '</span>'
      : escapeHtml(words || toneLabel.label || 'Unknown');
    const runMode = opts.runMode === 'auto' ? 'auto' : 'ask';
    const pauseState = ['requested', 'paused'].includes(opts.pauseState) ? opts.pauseState : 'none';
    const unseen = Number(opts.unseenErrorCount) || 0;
    const segments = (Array.isArray(toneLabel.segments) ? toneLabel.segments : [])
      .filter((segment) => segment && normString(segment.label));
    const accessibleLabel = [
      normString(toneLabel.statusLabel) || words || normString(toneLabel.label) || jt('healthPill.unknown', 'Unknown'),
      words ? '' : normString(opts.engine),
      words ? '' : normString(opts.model),
      unseen > 0 ? jtn('healthPill.popover.recentErrorCount', unseen, { count: unseen }, '{count} recent error', '{count} recent errors') : '',
    ].concat(segments.map((segment) => normString(segment.label))).filter(Boolean).join(' · ');
    const badge = unseen > 0
      ? '<span class="workbench-health-pill-error-badge" aria-hidden="true">'
        + (unseen > 9 ? '9+' : unseen) + '</span>'
      : '';
    const segmentHtml = segments.map((segment) => '<span class="workbench-health-pill-label" data-health-tone="'
      + escapeHtml(segment.tone || 'neutral') + '">' + escapeHtml(segment.label) + '</span>').join('');
    const actionButton = runMode === 'auto' ? resolveActionButtonPrimitive() : null;
    const modeText = runModeText(pauseState);
    const modeChip = actionButton
      ? actionButton({
        label: modeText,
        plain: true,
        className: 'workbench-health-pill-mode',
        ariaLabel: jt('healthPill.runMode.chipLabel', 'Run mode: {mode}', { mode: modeText }),
        title: jt('healthPill.runMode.chipLabel', 'Run mode: {mode}', { mode: modeText }),
        dataset: { 'run-mode': 'auto', 'pause-state': pauseState, 'health-pill-action': 'open-run-mode' },
      })
      : '';
    const actionBtn = resolveActionButtonPrimitive();
    const pillMarkup = actionBtn({
      plain: true,
      // Only a model name may be cut short; a state word ("Model failed") is always whole.
      className: 'workbench-health-pill' + (words ? ' workbench-health-pill--named' : '')
        + (toneLabel.loading || ['loaded', 'team', 'cloud'].includes(toneLabel.kind) ? '' : ' workbench-health-pill--state'),
      domId: ID_PILL_BUTTON,
      dataset: { 'health-tone': tone },
      ariaHaspopup: 'dialog',
      ariaExpanded: false,
      ariaControls: ID_POPOVER,
      ariaLabel: accessibleLabel,
      title: words ? words + '. ' + jt('healthPill.named.hint', 'Click for the engine and graphics memory.') : accessibleLabel,
      trustedHtml: '<span class="workbench-health-pill-dot" aria-hidden="true"></span>'
        + (toneLabel.tone === 'success' && !words
          ? ''
          : '<span class="workbench-health-pill-label' + (clocked ? ' workbench-health-pill-label--clocked' : '') + '">' + labelHtml + '</span>')
        + segmentHtml
        + badge,
    });
    return pillMarkup + modeChip;
  }

  const resolvePrimitive = facts.resolvePrimitive;
  const resolveActionButtonPrimitive = () => resolvePrimitive('actionButton', 'inventoryActionButton', injectedActionButton);
  const resolveBadgePrimitive = () => resolvePrimitive('badge', 'inventoryBadge', injectedBadge);
  const resolveToggleSwitchPrimitive = () => resolvePrimitive('toggleSwitch', 'inventoryToggleSwitch', injectedToggle);
  const resolveSpinnerPrimitive = () => resolvePrimitive('spinner', 'inventorySpinner', injectedSpinner);

  function formatRelativeTime(at, nowMs) {
    const then = Number(at) || 0;
    const now = Number(nowMs) || Date.now();
    const deltaSeconds = Math.max(0, Math.round((now - then) / 1000));
    if (deltaSeconds < 60) return jt('healthPill.justNow', 'just now');
    const minutes = Math.floor(deltaSeconds / 60);
    if (minutes < 60) return minutes + 'm ago';
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.floor(hours / 24) + 'd ago';
  }

  /* EH-W11: "Recent errors" popover section — at most five entries
   * (code badge + title + relative time); empty
   * center omits the whole section so the popover reads as before. */
  function buildRecentErrorsSection(extras) {
    const recentErrors = extras && Array.isArray(extras.recentErrors) ? extras.recentErrors : [];
    if (!recentErrors.length) return '';
    const badge = resolveBadgePrimitive();
    const makeButton = resolveActionButtonPrimitive();
    const nowMs = extras && Number(extras.nowMs) > 0 ? Number(extras.nowMs) : Date.now();
    const rows = recentErrors.slice(0, 5).map(function buildErrorRow(entry) {
      const source = entry && typeof entry === 'object' ? entry : {};
      const code = normString(source.code);
      const title = normString(source.title) || 'Error';
      const codeBadge = code && badge
        ? badge({ tone: source.severity === 'danger' ? 'danger' : 'default', size: 'sm', text: code, className: 'workbench-health-popover-error-code' })
        : '';
      return buildPopoverRow(
        formatRelativeTime(source.at, nowMs),
        codeBadge + '<span class="workbench-health-popover-error-title">' + escapeHtml(title) + '</span>',
        source.severity === 'danger' ? 'danger' : 'warning'
      );
    }).join('');
    return ''
      + '<div class="workbench-health-popover-errors">'
      + '<div class="workbench-health-popover-errors-head">'
      + '<span class="workbench-health-popover-errors-title">' + escapeHtml(jt('healthPill.popover.recentErrors', 'Recent errors')) + '</span>'
      + (makeButton ? makeButton({ label: jt('healthPill.popover.clearErrors', 'Clear errors'), plain: true, className: 'workbench-health-popover-action', dataset: { 'health-pill-action': 'clear-errors' } }) : '')
      + '</div>'
      + '<div class="workbench-health-popover-rows">' + rows + '</div>'
      + '</div>';
  }

  const statusHead = (label) => '<div class="workbench-health-popover-status">'
    + '<span class="workbench-health-pill-dot" aria-hidden="true"></span><span>' + escapeHtml(label) + '</span></div>';
  const emptyHint = (label) => '<div class="workbench-health-popover-empty">' + escapeHtml(label) + '</div>';
  const hintLine = (text) => (text ? '<p class="workbench-health-popover-hint">' + escapeHtml(text) + '</p>' : '');
  const summaryLine = (text) => (text ? '<div class="workbench-health-popover-summary">' + escapeHtml(text) + '</div>' : '');

  // The engine action in flight (D4 A): the word the badge shows and the label the button shows.
  function busyWords(action) {
    switch (action) {
      case 'unload-llama':
      case 'unload-model': return { word: jt('healthPill.engine.busyUnloading', 'Unloading'), label: jt('healthPill.engine.unloadingLabel', 'Unloading…') };
      case 'load-default': return { word: jt('healthPill.engine.busyStarting', 'Starting'), label: jt('healthPill.engine.startingLabel', 'Starting…') };
      case 'retry-model': return { word: jt('healthPill.engine.busyRetrying', 'Retrying'), label: jt('healthPill.engine.retryingLabel', 'Retrying…') };
      default: return /^restart-/.test(action)
        ? { word: jt('healthPill.engine.busyRestarting', 'Restarting'), label: jt('healthPill.engine.restartingLabel', 'Restarting…') } : null;
    }
  }

  // The managed server's restart action, when it crashed or failed to start.
  function restartActions(snapshot) {
    const managed = formatManagedServer(snapshot);
    if (!managed || !managed.needsRestart) return [];
    if (managed.kind === 'ninfer') return [{ label: jt('healthPill.popover.restartNinfer', 'Restart NInfer'), action: 'restart-ninfer' }];
    if (managed.kind === 'strata') return [{ label: jt('healthPill.popover.restartStrata', 'Restart Strata'), action: 'restart-strata' }];
    return [{ label: jt('healthPill.popover.restartLlamaServer', 'Restart llama-server'), action: 'restart-llama-server' }];
  }

  /* The small pill buttons under the header. While one runs (extras.busy names it) it keeps its place with a spinner
     and its busy label, and every other button in the row is disabled. Returns the markup and the busy words. */
  function buildActionsRegion(actions, busy) {
    const makeButton = resolveActionButtonPrimitive();
    if (!actions.length || !makeButton) return { html: '', busy: null };
    const active = actions.find((entry) => entry.action === busy) || null;
    const words = active ? busyWords(active.action) : null; // every engine action has its busy words
    const makeSpinner = resolveSpinnerPrimitive();
    const html = '<div class="workbench-health-popover-model-actions">' + actions.map((entry) => {
      const running = entry === active;
      return makeButton({
        label: entry.label,
        size: 'sm',
        variant: entry.primary ? 'primary' : undefined,
        title: entry.title,
        disabled: Boolean(active) && !running,
        ariaBusy: running,
        trustedHtml: running ? (makeSpinner ? '<span aria-hidden="true">' + makeSpinner({ size: 'sm', label: words.label }) + '</span>' : '') + escapeHtml(words.label) : undefined,
        dataset: { 'health-pill-action': entry.action },
      });
    }).join('') + '</div>';
    return { html, busy: words };
  }

  /* The links under the body: Models, Diagnostics, Logs, and the count of recent log issues ("25+" at the limit). */
  function buildNavRegion(snapshot, extras) {
    const makeButton = resolveActionButtonPrimitive();
    if (!makeButton) return '';
    const makeBadge = resolveBadgePrimitive();
    const link = (label, action) => makeButton({ label, plain: true, className: 'workbench-health-popover-link', dataset: { 'health-pill-action': action } });
    const logs = snapshot && snapshot.logs;
    const issues = logs && logs.available === true ? facts.arrayLength(logs.recent_issues) : 0;
    const limit = Number(extras && extras.recentLogLimit) || 0;
    const count = issues > 0 && makeBadge
      ? makeBadge({ tone: 'warning', size: 'sm', text: limit > 0 && issues >= limit ? limit + '+' : String(issues), className: 'workbench-health-popover-issues-count' })
      : '';
    return '<nav class="workbench-health-popover-nav" aria-label="' + escapeHtml(jt('healthPill.popover.navLabel', 'Open')) + '">'
      + link(jt('healthPill.popover.models', 'Models'), 'open-models')
      + link(jt('healthPill.popover.diagnostics', 'Diagnostics'), 'open-runtime-health')
      + link(jt('healthPill.popover.logs', 'Logs'), 'open-logs')
      + count + '</nav>';
  }

  function buildPrefRegion(extras) {
    const makeSwitch = resolveToggleSwitchPrimitive();
    return makeSwitch ? makeSwitch({
      id: 'health-titlebar-load',
      label: jt('healthPill.popover.showLoad', 'Show load in title bar'),
      checked: Boolean(extras && extras.titlebarLoad === true),
      className: 'workbench-health-popover-pref',
    }) : '';
  }

  // The engine header: dot, the model (or "No model loaded"), the state badge, one caption line.
  function buildEngineHead(engine, badge) {
    const makeBadge = resolveBadgePrimitive();
    return '<div class="workbench-health-popover-head">'
      + '<span class="workbench-health-pill-dot" aria-hidden="true"></span>'
      + '<div class="workbench-health-popover-head-text"><div class="workbench-health-popover-title-row">'
      + '<span class="workbench-health-popover-name' + (engine.idle ? ' workbench-health-popover-name--idle' : '') + '" title="' + escapeHtml(engine.name) + '">' + escapeHtml(engine.name) + '</span>'
      + (makeBadge ? makeBadge({ tone: badge.tone, size: 'sm', text: badge.text, className: 'workbench-health-popover-badge' }) : '')
      + '</div>'
      + (engine.meta ? '<div class="workbench-health-popover-meta" title="' + escapeHtml(engine.meta) + '">' + escapeHtml(engine.meta) + '</div>' : '')
      + '</div></div>';
  }

  // Graphics memory: title, "Live", the card and its size, the bar and legend (or the one unknown line).
  function buildMemoryRegion(memory) {
    if (!memory) return '';
    const title = jt('healthPill.engine.cardTitleNone', 'Graphics memory');
    return '<section class="workbench-health-popover-memory" aria-label="' + escapeHtml(title) + '" data-engine-gpu>'
      + '<div class="workbench-health-popover-memory-head">'
      + '<span class="workbench-health-popover-memory-title">' + escapeHtml(title)
      + '<span class="workbench-health-popover-live" title="' + escapeHtml(jt('healthPill.engine.liveTitle', 'Updates every 2 seconds')) + '">'
      + escapeHtml(jt('healthPill.engine.live', 'Live')) + '</span></span>'
      + (memory.card ? '<span class="workbench-health-popover-memory-card" title="' + escapeHtml(memory.cardTitle) + '">' + escapeHtml(memory.card) + '</span>' : '')
      + '</div>'
      + (memory.barHtml
        ? memory.barHtml + '<div class="mm-legend">' + memory.legendHtml + '</div>'
        : '<div class="workbench-health-popover-gpu-state">' + escapeHtml(memory.unknown) + '</div>')
      + '</section>';
  }

  /* The popover as named regions (spec section 3): the view buildPopoverShell() renders and the controller patches in
     place. extras: recentErrors, runMode, pauseState, systemStats, titlebarLoad, gpuSection, engine (describeEngine's
     view model or null), busy (the engine action in flight), recentLogLimit. */
  function buildPopoverRegions(state, snapshot, extras) {
    const ex = extras || {};
    const ariaLabel = jt('healthPill.popover.ariaLabel', 'Runtime health');
    if (state.error) {
      return { className: 'workbench-health-popover', tone: 'danger', ariaLabel, regions: { head: statusHead(jt('healthPill.error', 'Error')), hint: emptyHint(state.error) } };
    }
    if (!snapshot) {
      return { className: 'workbench-health-popover', tone: 'pending', ariaLabel, regions: { head: statusHead(jt('healthPill.popover.loadingStatus', 'Loading status…')), hint: emptyHint(jt('healthPill.popover.loading', 'Loading')) } };
    }
    const engine = ex.engine || null;
    const shared = { warning: ex.gpuSection || '', errors: buildRecentErrorsSection(ex), nav: buildNavRegion(snapshot, ex), pref: buildPrefRegion(ex) };
    if (engine) {
      const row = buildActionsRegion([...engine.actions, ...restartActions(snapshot)], ex.busy);
      const tech = facts.buildTechGrid(snapshot, { runMode: ex.runMode, pauseState: ex.pauseState, systemStats: ex.systemStats, recentLogLimit: ex.recentLogLimit, loadClock: engine.clock });
      return {
        className: 'workbench-health-popover workbench-health-popover--engine',
        tone: row.busy ? 'pending' : (state.toneLabel.tone || 'muted'),
        ariaLabel: jt('healthPill.engine.ariaLabel', 'Engine and graphics memory'),
        regions: {
          head: buildEngineHead(engine, row.busy && ex.busy !== 'unload-llama' ? { tone: 'pending', text: row.busy.word } : engine.badge),
          hint: hintLine(engine.hint),
          actions: row.html,
          memory: buildMemoryRegion(engine.memory),
          facts: facts.buildRemoteRegion(), // row 229 C7: the one Phones line, visible without opening Technical details
          ...shared,
          tech: '<details class="workbench-health-popover-tech inv-disclosure"><summary>' + escapeHtml(jt('healthPill.engine.tech', 'Technical details')) + '</summary>' + tech + '</details>',
        },
      };
    }
    const summary = normString(state.toneLabel && state.toneLabel.summary);
    const lifecycle = snapshot.runtime && snapshot.runtime.lifecycle;
    const row = buildActionsRegion([
      ...(lifecycle && lifecycle.model_state === 'unavailable' ? [{ label: jt('healthPill.popover.retry', 'Retry'), action: 'retry-model' }] : []),
      ...restartActions(snapshot),
    ], ex.busy);
    return {
      className: 'workbench-health-popover',
      tone: state.toneLabel.tone || 'muted',
      ariaLabel,
      regions: {
        head: statusHead(state.toneLabel.label),
        hint: summaryLine(summary),
        actions: row.html,
        facts: facts.buildFactsBody(snapshot, ex),
        ...shared,
      },
    };
  }

  function buildPopoverMarkup(state, snapshot, extras) {
    return patch.buildPopoverShell(buildPopoverRegions(state, snapshot, extras));
  }

  function positionPopover(button, popover) {
    if (!button || !popover) return;
    const rect = button.getBoundingClientRect();
    const view = (popover.ownerDocument && popover.ownerDocument.defaultView) || {};
    const viewportH = view.innerHeight || 800;
    const viewportW = view.innerWidth || 1200;
    // Always below the pill (and the title bar): a tall popover scrolls inside its own height instead of flipping above.
    const bar = typeof button.closest === 'function' ? button.closest('.titlebar') : null;
    const top = Math.round(Math.max(rect.bottom, bar ? bar.getBoundingClientRect().bottom : 0) + 8);
    const popWidth = popover.offsetWidth || 320;
    let left = Math.round(rect.right - popWidth);
    if (left < 12) left = 12;
    if (left + popWidth > viewportW - 12) left = viewportW - popWidth - 12;
    popover.style.top = top + 'px';
    popover.style.maxHeight = Math.max(0, viewportH - top - 16) + 'px';
    popover.style.left = left + 'px';
  }

  return {
    ID_PILL_BUTTON,
    ID_POPOVER,
    escapeHtml,
    buildPillMarkup,
    buildPopoverRow,
    buildPopoverMarkup,
    buildPopoverRegions,
    buildRecentErrorsSection,
    formatRelativeTime,
    formatLoadClock,
    adapterUsageMb: facts.adapterUsageMb,
    readModelResidency: facts.readModelResidency,
    engineLabelForRuntime: facts.engineLabelForRuntime,
    friendlyEngineName: facts.friendlyEngineName,
    formatEngineModel: facts.formatEngineModel,
    formatModelAcquisition: facts.formatModelAcquisition,
    formatRecentIssues: facts.formatRecentIssues,
    positionPopover,
  };
});
