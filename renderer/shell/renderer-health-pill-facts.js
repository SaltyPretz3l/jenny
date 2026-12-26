/* renderer/shell/renderer-health-pill-facts.js - the health popover's runtime facts (UMD).

   Row 210 split these out of renderer-health-pill-markup-utils.js (which re-exports them, so callers keep
   their imports): the generic popover's fact lines, the shared used / total reading of the card, and the
   engine popover's Technical details grid. Strings resolve through jt() at call time, so a test that
   reloads markup-utils under a stub catalog sees its keys here too. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'));
    return;
  }
  root.rendererHealthPillFacts = factory(root.stringUtils, root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton) {
  'use strict';
  const fallbackJt = function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jt = function (k, d, p) { return ((globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || fallbackJt)(k, d, p); };
  const jtn = function (k, count, params, one, other) {
    const tn = globalThis.jennyI18n && globalThis.jennyI18n.tn;
    return tn ? tn(k, count, params, one, other) : jt.call(null, k, count === 1 ? one : other, params); // .call: the ledger reads literal keys only
  };

  const escapeHtml = stringUtils.escapeHtml;
  const normString = stringUtils.normalizeString;
  const PROVIDER_ENGINE_RESIDENCY = Object.freeze({ chatgpt: 'remote', 'api-provider': 'remote', 'codex-cli': 'cli' });
  const SERVER_LABELS = Object.freeze({ ninfer: 'NInfer', strata: 'Strata' });

  // An inventory primitive: the barrel's (globalThis.inventory) first, then the module's global, then the injected one.
  function resolvePrimitive(name, globalName, injected) {
    const inv = globalThis.inventory;
    if (inv && typeof inv[name] === 'function') return inv[name];
    for (const candidate of [globalThis[globalName], injected]) {
      if (typeof candidate === 'function') return candidate;
      if (candidate && typeof candidate[name] === 'function') return candidate[name];
    }
    return null;
  }

  // The Auto run's pause, in the words the chip, the facts and the grid share ('' when not paused).
  function pauseText(pauseState) {
    if (pauseState === 'requested') return jt('healthPill.runMode.pauseRequested', 'Auto · Pause requested');
    if (pauseState === 'paused') return jt('healthPill.runMode.paused', 'Auto · Paused');
    return '';
  }

  function pickPositiveNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function arrayLength(value) {
    return Array.isArray(value) ? value.length : 0;
  }

  function buildPopoverRow(label, valueHtml, valueClass) {
    const cls = ['workbench-health-popover-row-value'];
    if (valueClass) cls.push('workbench-health-popover-row-value-' + valueClass);
    return ''
      + '<div class="workbench-health-popover-row">'
      + '<span class="workbench-health-popover-row-label">' + escapeHtml(label) + '</span>'
      + '<span class="' + cls.join(' ') + '">' + valueHtml + '</span>'
      + '</div>';
  }

  // Remote Control's "Phones" row (row 229 C7): drawn only while the lazily loaded watcher is live and Remote Control is on.
  function remoteRowHtml() {
    const live = globalThis.rendererRemoteWatchLive;
    try { return live && typeof live.rowHtml === 'function' ? String(live.rowHtml() || '') : ''; } catch (_error) { return ''; }
  }

  // The engine popover has no facts lines: the row alone, in the facts region, or nothing.
  function buildRemoteRegion() {
    const row = remoteRowHtml();
    return row ? '<div class="workbench-health-popover-facts">' + row + '</div>' : '';
  }

  function formatLifecycleDetail(lifecycle) {
    if (!lifecycle || lifecycle.available !== true) {
      return { html: escapeHtml(jt('healthPill.lifecycleUnavailable', 'lifecycle facet unavailable')), valueClass: 'muted' };
    }
    const parts = [];
    const phase = normString(lifecycle.phase);
    if (phase && phase !== 'unknown') parts.push('phase ' + phase);
    if (Number.isFinite(lifecycle.pid) && lifecycle.pid > 0) parts.push('pid ' + lifecycle.pid);
    const startupMs = pickPositiveNumber(lifecycle.startup_ms);
    if (startupMs != null) {
      const seconds = startupMs >= 1000 ? (startupMs / 1000).toFixed(2) + 's' : startupMs + 'ms';
      parts.push(jt('healthPill.launchedIn', 'launched in {duration}', { duration: seconds }));
    }
    const detail = normString(lifecycle.detail);
    if (detail) parts.push(detail);
    if (parts.length === 0) {
      return { html: escapeHtml('idle'), valueClass: 'muted' };
    }
    return { html: escapeHtml(parts.join(' · ')), valueClass: '' };
  }

  /* The managed NInfer or Strata server when it is what serves runtime.model, so the
   * engine reads NInfer or Strata, not the raw openai-compatible it speaks through
   * (gate 2026-10-14 F19). llama-server stays byte-identical. */
  // The key a server alias and a model name are compared by: case and a trailing :latest ignored.
  const modelKey = (value) => normString(value).toLowerCase().replace(/:latest$/, '');

  function managedServerForModel(runtime) {
    const facet = runtime && runtime.managed_server;
    if (!facet || typeof facet !== 'object' || (facet.kind !== 'ninfer' && facet.kind !== 'strata')) return null;
    if (normString(runtime.engine) !== 'openai-compatible') return null;
    const alias = modelKey(facet.alias);
    return alias && alias === modelKey(runtime.model) ? { state: normString(facet.state).toLowerCase(), kind: facet.kind } : null;
  }

  const loadFailure = () => globalThis.jennyModelLoadFailure || require('../shared/model-load-failure');

  function engineLabelForRuntime(runtime) {
    const managed = managedServerForModel(runtime);
    const wire = normString(runtime && runtime.engine);
    return managed ? SERVER_LABELS[managed.kind] : wire === 'api-provider' ? loadFailure().cloudEngineName(wire, runtime.model) : wire;
  }

  /* What the runtime says about its model: whether it is held, and whether a provider (cloud or CLI) serves it. */
  function readModelResidency(runtime) {
    const ninfer = managedServerForModel(runtime);
    // A crashed or stopped NInfer no longer holds the model, whatever the last status said.
    const loaded = !!runtime && runtime.model_loaded === true
      && !(ninfer && (ninfer.state === 'crashed' || ninfer.state === 'stopped'));
    const runtimeModel = runtime && runtime.local_runtime && runtime.local_runtime.model;
    // The sidecar's residency wins; before its first status arrives, only the provider engines are named.
    const residency = normString(runtimeModel && runtimeModel.residency)
      || PROVIDER_ENGINE_RESIDENCY[normString(runtime && runtime.engine)] || 'local';
    const configured = runtimeModel && typeof runtimeModel.configured === 'boolean'
      ? runtimeModel.configured : !!normString(runtime && runtime.model);
    const isProvider = residency === 'remote' || residency === 'cli';
    const providerTag = !isProvider ? '' : (configured
      ? (residency === 'remote' ? jt('healthPill.configuredCloud', 'Configured (cloud)') : jt('healthPill.configuredCli', 'Configured (CLI)'))
      : jt('healthPill.notConfigured', 'Not configured'));
    return { loaded, isProvider, configured, providerTag };
  }

  function formatEngineModel(snapshot) {
    const runtime = snapshot && snapshot.runtime ? snapshot.runtime : null;
    const engine = engineLabelForRuntime(runtime) || jt('healthPill.noEngine', 'no engine');
    const model = loadFailure().plainModelId(runtime && runtime.model) || jt('healthPill.noModel', 'no model');
    const held = readModelResidency(runtime);
    const tag = held.isProvider ? held.providerTag : (held.loaded ? 'loaded' : 'unloaded');
    const valueClass = (held.isProvider ? held.configured : held.loaded) ? 'success' : 'muted';
    return { html: escapeHtml(engine + ' · ' + model + ' · ' + tag), valueClass };
  }

  /* One managed-server facet as the popover reads it. The state, alias, port, acceleration mode and custom build
   * label are normalised once here for the fact line and the grid (a build label names itself 'build 10683',
   * 1-9 digits, no leading zero; bundled, env, custom and unknown add nothing). */
  function readServerFacet(facet, kind) {
    const build = /^build ([1-9]\d{0,8})$/.exec(typeof facet.runtime_label === 'string' ? facet.runtime_label : '');
    return {
      kind,
      state: normString(facet.state).toLowerCase(),
      lastError: normString(facet.last_error),
      alias: normString(facet.alias),
      port: Number(facet.port),
      mode: normString(facet.acceleration_mode).toLowerCase(),
      build: build ? build[1] : '',
      watchdog: facet.stopped_by === 'watchdog',
      watts: Number(facet.watchdog_watts) || 0,
    };
  }

  // The llama-server facet: managed_server when it is the llama-server, else the older runtime.llama_server.
  function llamaServerFacet(runtime) {
    const managed = runtime && runtime.managed_server;
    const facet = managed && typeof managed === 'object' && managed.kind === 'llama-server' ? managed : runtime && runtime.llama_server;
    return facet && typeof facet === 'object' && !Array.isArray(facet) ? readServerFacet(facet, 'llama-server') : null;
  }

  /* The engine as a person names it (popover header, meta line and grid), where engineLabelForRuntime() is the
   * pill's name: NInfer or Strata serving the model, llama-server when the openai-compatible engine is that
   * managed server, the product name of the others, else the wire name. */
  function friendlyEngineName(runtime) {
    const managed = managedServerForModel(runtime);
    if (managed) return SERVER_LABELS[managed.kind];
    const wire = normString(runtime && runtime.engine);
    if (wire === 'openai-compatible' && !readModelResidency(runtime).isProvider) {
      const llama = llamaServerFacet(runtime);
      if (llama && (['ready', 'starting', 'stopping'].includes(llama.state)
        || (modelKey(llama.alias) && modelKey(llama.alias) === modelKey(runtime.model)))) return 'llama-server';
    }
    if (wire === 'ollama') return 'Ollama';
    return loadFailure().cloudEngineName(wire, runtime && runtime.model) || wire;
  }

  /* The managed server facet: runtime.managed_server (llama-server or NInfer,
   * row 54), else runtime.llama_server from a snapshot that predates it. Only
   * a server that is running, coming up, crashed, or failed to (re)start
   * carries information; a clean 'stopped' (the normal state while Ollama is
   * the engine) renders nothing. */
  function formatManagedServer(snapshot) {
    const runtime = snapshot && snapshot.runtime;
    const managed = runtime && runtime.managed_server;
    const facet = managed && typeof managed === 'object' ? managed : runtime && runtime.llama_server;
    if (!facet || typeof facet !== 'object' || Array.isArray(facet)) return null;
    const kind = facet === managed && (facet.kind === 'ninfer' || facet.kind === 'strata') ? facet.kind : 'llama-server';
    const { state, lastError, alias, port, mode, build, watchdog, watts } = readServerFacet(facet, kind);
    if (!state || state === 'unknown' || (state === 'stopped' && !lastError)) return null;
    let detail = state;
    let valueClass = 'muted';
    if (state === 'ready') {
      detail = 'serving' + (alias ? ' ' + alias : '') + (port > 0 ? ' on :' + port : '')
        + (mode && mode !== 'off' && mode !== 'unknown' ? ' · ' + mode : '')
        + (build ? jt('models.library.buildSuffix', ' · build {build}', { build }) : '');
      valueClass = 'success';
    } else if (state === 'crashed' && (kind === 'ninfer' || kind === 'strata') && watchdog) {
      detail = jt('healthPill.serverWatchdogStopped', 'stopped by the power watchdog ({watts} W)', { watts });
      valueClass = 'danger';
    } else if (state === 'crashed') {
      detail = jt('healthPill.serverStoppedUnexpectedly', 'stopped unexpectedly{alias}', { alias: alias ? ' (' + alias + ')' : '' });
      valueClass = 'danger';
    } else if (state === 'stopped') {
      detail = jt('healthPill.serverFailedToStart', 'failed to start{alias}: {error}', { alias: alias ? ' (' + alias + ')' : '', error: lastError });
      valueClass = 'danger';
    }
    return {
      html: escapeHtml((SERVER_LABELS[kind] || 'llama-server') + ' · ' + detail),
      valueClass,
      kind,
      needsRestart: state === 'crashed' || state === 'stopped',
    };
  }

  // Decimal units, as the model sources report sizes: one download, one GB
  // total.
  const BYTE_UNIT_BASE = 1000;
  function formatByteCount(value) {
    const bytes = pickPositiveNumber(value);
    if (bytes == null || bytes === 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let scaled = bytes;
    let unit = 0;
    while (scaled >= BYTE_UNIT_BASE && unit < units.length - 1) {
      scaled /= BYTE_UNIT_BASE;
      unit += 1;
    }
    return (scaled >= 10 || unit === 0 ? scaled.toFixed(0) : scaled.toFixed(1)) + ' ' + units[unit];
  }

  function formatModelAcquisition(snapshot) {
    const lifecycle = snapshot && snapshot.runtime && snapshot.runtime.lifecycle;
    const acquisition = lifecycle && lifecycle.model_acquisition;
    if (!acquisition || typeof acquisition !== 'object') {
      return { html: escapeHtml(jt('healthPill.noAcquisition', 'no acquisition in progress')), valueClass: 'muted' };
    }
    const requestedModel = normString(acquisition.requested_model) || jt('healthPill.noModelRequested', 'no model requested');
    const stage = normString(acquisition.stage) || 'unloaded';
    const percent = Math.max(0, Math.min(100, Number(acquisition.percent) || 0));
    const completed = formatByteCount(acquisition.completed_bytes);
    const total = formatByteCount(acquisition.total_bytes);
    const separator = ' \u00b7 ';
    const bytes = completed ? separator + completed + (total ? ' / ' + total : '') : '';
    const percentText = stage === 'acquiring' ? separator + Math.round(percent) + '%' : '';
    return {
      html: escapeHtml(requestedModel + separator + stage + percentText + bytes),
      valueClass: stage === 'unavailable' ? 'danger' : stage === 'ready' ? 'success' : 'muted',
    };
  }

  // m:ss, the one clock for the pill's live load label and the popover.
  function formatLoadClock(ms) {
    const seconds = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }

  /* While a model loads, what the same model took last time (the backend's
   * bounded per-model memory, model_acquisition.last_load_ms). Nothing when
   * no earlier load is known or nothing is loading. */
  function buildLastLoadFact(lifecycleFacet) {
    const acquisition = lifecycleFacet && lifecycleFacet.model_acquisition;
    if (!acquisition || typeof acquisition !== 'object') return '';
    const stage = normString(acquisition.stage).toLowerCase();
    const lastMs = Number(acquisition.last_load_ms);
    if ((stage !== 'loading' && stage !== 'model_loading') || !Number.isFinite(lastMs) || lastMs <= 0) return '';
    return '<div class="workbench-health-popover-fact" data-health-fact="last-load">'
      + escapeHtml(jt('healthPill.popover.lastLoad', 'Last time: {duration}', { duration: formatLoadClock(lastMs) }))
      + '</div>';
  }

  function formatRecentIssues(snapshot) {
    const logs = snapshot && snapshot.logs ? snapshot.logs : null;
    const slowOps = snapshot && snapshot.slow_operations ? snapshot.slow_operations : null;
    const issueCount = logs && logs.available === true ? arrayLength(logs.recent_issues) : 0;
    const slowCount = slowOps && slowOps.available === true ? arrayLength(slowOps.items) : 0;
    if (issueCount === 0 && slowCount === 0) {
      return { html: escapeHtml(jt('healthPill.noRecentIssues', 'no warnings or slow operations')), valueClass: 'success', none: true };
    }
    const parts = [];
    if (issueCount > 0) parts.push(jtn('healthPill.recentIssueCount', issueCount, { count: issueCount }, '{count} recent issue', '{count} recent issues'));
    if (slowCount > 0) parts.push(jtn('healthPill.slowOperationCount', slowCount, { count: slowCount }, '{count} slow op', '{count} slow ops'));
    const valueClass = issueCount > 0 ? 'warning' : 'muted';
    return { html: escapeHtml(parts.join(' · ')), valueClass };
  }

  // The card's used / total in MiB, as the title bar and Session's Performance section read it: the main process's
  // shared adapter reading when the payload has it, else the sample's MiB figures (absent is not 0). One rule for the
  // popover's bar, its fact line and its signature (row 210 C2).
  function adapterUsageMb(gpu) {
    const shared = gpu && gpu.adapterMemory;
    if (shared && Number.isFinite(shared.used_bytes) && Number.isFinite(shared.total_bytes)) {
      return { usedMb: shared.used_bytes / 1048576, totalMb: shared.total_bytes / 1048576 };
    }
    const figure = (value) => (value === null || value === undefined || value === '' ? NaN : Number(value));
    return { usedMb: figure(gpu && gpu.usedMb), totalMb: figure(gpu && gpu.totalMb) };
  }

  // One decimal, GiB: "29.7 / 31.8 GB".
  function formatAdapterUsage(gpu) {
    const { usedMb, totalMb } = adapterUsageMb(gpu);
    return Number.isFinite(usedMb) && usedMb >= 0 && Number.isFinite(totalMb) && totalMb > 0
      ? (usedMb / 1024).toFixed(1) + ' / ' + (totalMb / 1024).toFixed(1) + ' GB'
      : '';
  }

  function formatLoadPercent(value) {
    const n = value === null || value === undefined || value === '' ? NaN : Number(value);
    return Number.isFinite(n) ? Math.round(n) + '%' : '';
  }

  /* Machine load as one flat fact: CPU, then GPU utilization and VRAM when the
   * sampler has them (never on Windows ARM), RAM without a VRAM sample. No
   * stats yet renders nothing rather than invented zeros. */
  function readLoad(stats) {
    const arch = normString(stats.arch).toLowerCase();
    const blocked = (arch === 'arm' || arch === 'arm64') && normString(stats.platform) !== 'darwin';
    const gpu = !blocked && stats.gpuMemory && typeof stats.gpuMemory === 'object' ? stats.gpuMemory : null;
    return {
      cpu: formatLoadPercent(stats.cpuPercent),
      gpuUtil: gpu && gpu.utilAvailable === true ? formatLoadPercent(gpu.utilPercent) : '',
      usage: gpu && gpu.available === true ? formatAdapterUsage(gpu) : '',
      ram: formatLoadPercent(stats.ramPercent),
    };
  }

  function buildLoadFact(stats) {
    if (!stats || typeof stats !== 'object') return '';
    const load = readLoad(stats);
    const parts = [];
    if (load.cpu) parts.push(jt('titlebar.metrics.cpu', 'CPU') + ' ' + load.cpu);
    if (load.gpuUtil) parts.push(jt('titlebar.metrics.gpu', 'GPU') + ' ' + load.gpuUtil);
    if (load.usage) parts.push(jt('titlebar.metrics.vram', 'VRAM') + ' ' + load.usage);
    else if (load.ram) parts.push(jt('titlebar.metrics.ram', 'RAM') + ' ' + load.ram);
    return parts.length
      ? '<div class="workbench-health-popover-fact" data-health-fact="load">' + escapeHtml(parts.join(' · ')) + '</div>'
      : '';
  }

  // The generic popover's facts body, one line per runtime fact (the engine popover reads buildTechGrid instead).
  function buildFactsBody(snapshot, extras) {
    const lifecycleFacet = snapshot.runtime && snapshot.runtime.lifecycle;
    const lifecycle = formatLifecycleDetail(lifecycleFacet);
    const engine = formatEngineModel(snapshot);
    const issues = formatRecentIssues(snapshot);
    const acquisition = formatModelAcquisition(snapshot);
    const managedServer = formatManagedServer(snapshot);
    const runMode = extras && extras.runMode === 'auto' ? 'auto' : 'ask';
    const pauseState = extras && ['requested', 'paused'].includes(extras.pauseState)
      ? extras.pauseState
      : 'none';
    const pauseSummary = pauseText(pauseState);
    const runModeSummary = jt('healthPill.runMode.autoSummary', 'Auto — tools run without asking')
      + (pauseSummary ? ' · ' + pauseSummary : '');
    const hasLifecycle = lifecycleFacet && lifecycleFacet.available === true
      && lifecycle.html !== escapeHtml('idle');
    /* The composer always emits a model_acquisition object (idle stages mirror
     * lifecycle state), so presence alone would render a permanent filler row —
     * only an in-flight or failed acquisition carries information. */
    const acquisitionStage = normString(
      lifecycleFacet && lifecycleFacet.model_acquisition && lifecycleFacet.model_acquisition.stage
    ).toLowerCase();
    const hasAcquisition = acquisitionStage === 'acquiring' || acquisitionStage === 'unavailable';
    const hasIssues = issues.none !== true;

    return '<div class="workbench-health-popover-facts">'
      + (runMode === 'auto'
        ? buildPopoverRow(
          jt('healthPill.runMode.rowLabel', 'Run mode'),
          escapeHtml(runModeSummary),
          pauseState === 'paused' ? 'danger' : (pauseState === 'requested' ? 'warning' : '')
        )
        : '')
      + remoteRowHtml()
      + '<div class="workbench-health-popover-fact workbench-health-popover-row-value-'
      + engine.valueClass + '">' + engine.html + '</div>'
      + (hasLifecycle
        ? '<div class="workbench-health-popover-fact">' + lifecycle.html + '</div>'
        : '')
      + buildLastLoadFact(lifecycleFacet)
      + (hasAcquisition
        ? '<div class="workbench-health-popover-fact workbench-health-popover-row-value-'
          + acquisition.valueClass + '">' + acquisition.html + '</div>'
        : '')
      + (managedServer
        ? '<div class="workbench-health-popover-fact workbench-health-popover-row-value-'
          + managedServer.valueClass + '">' + managedServer.html + '</div>'
        : '')
      + (hasIssues
        ? '<div class="workbench-health-popover-fact workbench-health-popover-row-value-warning">'
          + issues.html + '</div>'
        : '')
      + buildLoadFact(extras && extras.systemStats)
      + '</div>';
  }

  /* Row 210 C7: the engine popover's Technical details, a selectable two-column grid in place of the
   * generic popover's fact lines. Rows in order, each only when it has a value; no <em>. */
  const SEP = ' · ';
  const nowrap = (text) => '<span class="workbench-health-popover-nowrap">' + escapeHtml(text) + '</span>';
  const gridRow = (label, valueHtml, valueClass) => '<dt>' + escapeHtml(label) + '</dt><dd'
    + (valueClass ? ' class="workbench-health-popover-row-value-' + valueClass + '"' : '') + '>' + valueHtml + '</dd>';
  const dangerSpan = (text) => '<span class="workbench-health-popover-danger">' + escapeHtml(SEP + text) + '</span>';

  // What the managed server naming the engine is doing, after the engine's names.
  function techServerDetail(runtime, friendly) {
    const managed = managedServerForModel(runtime);
    const server = managed ? readServerFacet(runtime.managed_server, managed.kind)
      : (friendly === 'llama-server' ? llamaServerFacet(runtime) : null);
    if (!server) return '';
    if (server.state === 'starting') return escapeHtml(SEP + jt('healthPill.tech.serverStarting', 'starting'));
    if (server.state === 'stopping') return escapeHtml(SEP + jt('healthPill.tech.serverStopping', 'stopping'));
    if (server.state === 'ready') {
      return escapeHtml((server.port > 0 ? SEP + ':' + server.port : '')
        + (server.mode && server.mode !== 'off' && server.mode !== 'unknown' ? SEP + server.mode : '')
        + (server.build ? jt('models.library.buildSuffix', ' · build {build}', { build: server.build }) : ''));
    }
    if (server.state === 'stopped') {
      return server.lastError
        ? dangerSpan(jt('healthPill.tech.serverFailed', 'failed to start: {error}', { error: server.lastError }))
        : escapeHtml(SEP + jt('healthPill.tech.serverStopped', 'stopped'));
    }
    if (server.state !== 'crashed') return '';
    return dangerSpan(server.watchdog && SERVER_LABELS[server.kind]
      ? jt('healthPill.serverWatchdogStopped', 'stopped by the power watchdog ({watts} W)', { watts: server.watts })
      : jt('healthPill.tech.serverCrashed', 'stopped unexpectedly'));
  }

  function techEngineRow(runtime) {
    const wire = normString(runtime.engine);
    const friendly = friendlyEngineName(runtime);
    const names = wire && friendly !== wire
      ? nowrap(friendly) + ' ' + nowrap('(' + wire + ')')
      : nowrap(wire || jt('healthPill.noEngine', 'no engine'));
    return gridRow(jt('healthPill.tech.engine', 'Engine'), names + techServerDetail(runtime, friendly));
  }

  function techModelRow(runtime, lifecycle, acquisition, loadClock) {
    const states = [normString(lifecycle.model_state).toLowerCase(), normString(acquisition.stage).toLowerCase()];
    const inState = (...names) => states.some((state) => names.includes(state));
    const runtimeModel = normString(runtime.model);
    const requested = normString(acquisition.requested_model) || runtimeModel || jt('healthPill.noModel', 'no model');
    const held = readModelResidency(runtime);
    let value;
    if (inState('loading', 'model_loading')) {
      const lastMs = Number(acquisition.last_load_ms);
      value = jt('healthPill.tech.modelLoading', '{model} · loading {clock}', { model: requested, clock: loadClock || '0:00' })
        + (lastMs > 0 ? jt('healthPill.tech.modelLastLoad', ' · last {clock}', { clock: formatLoadClock(lastMs) }) : '');
    } else if (inState('unavailable', 'model_unavailable')) {
      value = jt('healthPill.tech.modelUnavailable', '{model} · unavailable', { model: requested });
    } else if (held.isProvider) {
      value = (runtimeModel || jt('healthPill.noModel', 'no model')) + SEP + held.providerTag;
    } else if (held.loaded && runtimeModel) {
      value = jt('healthPill.tech.modelLoaded', '{model} · loaded', { model: runtimeModel });
    } else {
      value = jt('healthPill.tech.noModel', 'none loaded');
    }
    return gridRow(jt('healthPill.tech.model', 'Model'), escapeHtml(value));
  }

  function techDownloadRow(runtime, acquisition) {
    if (normString(acquisition.stage).toLowerCase() !== 'acquiring') return '';
    const model = normString(acquisition.requested_model) || normString(runtime.model) || jt('healthPill.noModel', 'no model');
    const done = formatByteCount(acquisition.completed_bytes);
    const total = formatByteCount(acquisition.total_bytes);
    const percent = Math.round(Math.max(0, Math.min(100, Number(acquisition.percent) || 0)));
    return gridRow(jt('healthPill.tech.download', 'Download'),
      escapeHtml(model + SEP + percent + '%' + (done ? SEP + done + (total ? ' / ' + total : '') : '')));
  }

  function techSidecarRow(lifecycle) {
    if (lifecycle.available !== true) return '';
    const phase = normString(lifecycle.phase);
    const parts = [phase && phase !== 'unknown' ? phase : normString(lifecycle.state)].filter(Boolean);
    if (Number.isFinite(lifecycle.pid) && lifecycle.pid > 0) parts.push(jt('healthPill.tech.pid', 'pid {pid}', { pid: lifecycle.pid }));
    const startupMs = pickPositiveNumber(lifecycle.startup_ms);
    if (startupMs) parts.push(jt('healthPill.tech.startedIn', 'started in {seconds} s', { seconds: (startupMs / 1000).toFixed(2) }));
    return parts.length ? gridRow(jt('healthPill.tech.sidecar', 'Sidecar'), escapeHtml(parts.join(SEP))) : '';
  }

  function techSystemRow(stats) {
    if (!stats || typeof stats !== 'object') return '';
    const load = readLoad(stats);
    const parts = [];
    if (load.cpu) parts.push(jt('titlebar.metrics.cpu', 'CPU') + ' ' + load.cpu);
    if (load.gpuUtil) parts.push(jt('titlebar.metrics.gpu', 'GPU') + ' ' + load.gpuUtil);
    if (load.ram) parts.push(jt('titlebar.metrics.ram', 'RAM') + ' ' + load.ram);
    return parts.length ? gridRow(jt('healthPill.tech.system', 'System'), escapeHtml(parts.join(SEP))) : '';
  }

  // The issue count is a link to Logs; at the status read's limit it reads "25+", the count is a floor.
  function techLogsRow(snapshot, recentLogLimit) {
    const logs = snapshot.logs && snapshot.logs.available === true ? arrayLength(snapshot.logs.recent_issues) : 0;
    const slowOps = snapshot.slow_operations && snapshot.slow_operations.available === true ? arrayLength(snapshot.slow_operations.items) : 0;
    const label = jt('healthPill.tech.logs', 'Logs');
    if (logs === 0 && slowOps === 0) return gridRow(label, escapeHtml(jt('healthPill.noRecentIssues', 'no warnings or slow operations')));
    const limit = Number(recentLogLimit);
    const parts = [];
    if (logs > 0) {
      const text = limit > 0 && logs >= limit
        ? jt('healthPill.tech.issuesAtLimit', '{count}+ recent issues', { count: limit })
        : jtn('healthPill.recentIssueCount', logs, { count: logs }, '{count} recent issue', '{count} recent issues');
      const button = resolvePrimitive('actionButton', 'inventoryActionButton', actionButton);
      parts.push(button
        ? button({ plain: true, className: 'workbench-health-popover-issues', label: text, dataset: { 'health-pill-action': 'open-logs' } })
        : '<span class="workbench-health-popover-issues">' + escapeHtml(text) + '</span>');
    }
    if (slowOps > 0) parts.push(escapeHtml(jtn('healthPill.slowOperationCount', slowOps, { count: slowOps }, '{count} slow op', '{count} slow ops')));
    return gridRow(label, parts.join(escapeHtml(SEP)));
  }

  function runModeRow(extras) {
    if (extras.runMode !== 'auto') return '';
    const label = jt('healthPill.runMode.rowLabel', 'Run mode');
    const paused = pauseText(extras.pauseState);
    if (paused) return gridRow(label, escapeHtml(paused), extras.pauseState === 'paused' ? 'danger' : 'warning');
    return gridRow(label, escapeHtml(jt('healthPill.tech.runModeAuto', 'Auto · tools run without asking')));
  }

  /* extras: { runMode, pauseState, systemStats, recentLogLimit, loadClock }, any absent; loadClock is the live
   * m:ss of a load in progress, which the caller computes. */
  function buildTechGrid(snapshot, extras) {
    const snap = snapshot || {};
    const ex = extras || {};
    const runtime = snap.runtime && typeof snap.runtime === 'object' ? snap.runtime : {};
    const lifecycle = runtime.lifecycle && typeof runtime.lifecycle === 'object' ? runtime.lifecycle : {};
    const acquisition = lifecycle.model_acquisition && typeof lifecycle.model_acquisition === 'object' ? lifecycle.model_acquisition : {};
    return '<dl class="workbench-health-popover-grid">'
      + runModeRow(ex)
      + techEngineRow(runtime)
      + techModelRow(runtime, lifecycle, acquisition, ex.loadClock)
      + techDownloadRow(runtime, acquisition)
      + techSidecarRow(lifecycle)
      + techSystemRow(ex.systemStats)
      + techLogsRow(snap, ex.recentLogLimit)
      + '</dl>';
  }

  return {
    resolvePrimitive,
    pauseText,
    readModelResidency,
    pickPositiveNumber,
    arrayLength,
    buildPopoverRow,
    buildRemoteRegion,
    formatLifecycleDetail,
    managedServerForModel,
    engineLabelForRuntime,
    friendlyEngineName,
    formatEngineModel,
    formatManagedServer,
    formatByteCount,
    formatModelAcquisition,
    formatLoadClock,
    buildLastLoadFact,
    formatRecentIssues,
    adapterUsageMb,
    formatAdapterUsage,
    formatLoadPercent,
    buildLoadFact,
    buildFactsBody,
    buildTechGrid,
  };
});
