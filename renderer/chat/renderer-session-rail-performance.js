/* renderer/chat/renderer-session-rail-performance.js - the rail's Performance section (UMD).

   Row 59 checkpoint 6, reshaped by row 204 (Session hub, decision D7). One controller per pane rail. Data:
   window.jennyShell.performance.getSnapshot (frozen W4 shape {ok, settings, inference, gpu}, plus row 187's
   model_memory_split array) fetched on mount, on a session change and on performance.onChanged for this session (or a host-wide event),
   coalesced to one request in flight. An absent bridge means nothing renders.

   - The section is NOT one of the five summary sections (not in SECTION_KEYS, never persisted): it is
     appended after them while settings.show_counter is on, expanded; a click folds it for this pane only.
     With the counter off it still appears for an active calibrated GPU warning (gpu_warnings_enabled on).
   - Header: the decode rate ("48 tok/s" live, "48 tok/s avg" on a settled turn). Body: a 2x2 grid (Writing,
     First token, Prompt reading, Cached) while a turn has numbers, else one quiet line, never rows of dashes.
     Every metric reads its own state: warming is "Measuring...", stale keeps its value labelled "stale" (a
     number past its freshness window is never painted as live, even if no refetch has arrived: the renderer
     ages it locally and a safety refetch is scheduled), a finished turn shows the terminal averages,
     unavailable names the engine, not_applicable is a dash.
   - Graphics memory, one voice: "used / total" from the adapter reading the title bar and the Health popover
     also show. In order: an active calibrated warning (amber alert, details, Dismiss), else the engine's
     shared-memory spill cue, else (healthy) a quiet line, or a closed "Hardware memory" disclosure while the
     title bar already shows the load.
   - Row 187 W2, counter on only: under the GPU cue, one closed line per loaded model ("Qwen4 28.1 GB") that
     opens to its memory split (weights, context, other), then "Using the GPU now": the programs that keep the
     GPU busy, busiest first. A reading that is missing or bad is "not available", never 0.
   Pure builders (buildPerformanceView, bodyHtml) take the snapshot and a clock; the controller owns the
   bridge, the timers and the DOM. Every dynamic string goes through escapeHtml. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('./renderer-session-rail-render'));
    return;
  }
  root.rendererSessionRailPerformance = factory(root.stringUtils, root.inventoryActionButton, root.rendererSessionRailRender);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, defaultActionButton, railRender) {
  'use strict';

  const escapeHtml = stringUtils.escapeHtml;
  // Row 187 W2 + Concurrency D1 A / D2 A: GPU read-outs, aggregate strip and rollup builders live in renderer-session-rail-render.js.
  const {
    formatGigabytes, describeModels, describeGpuUse, modelHtml, useHtml,
    describeAggregate, describeRollup, aggregateHtml, rollupHtml,
  } = railRender.performanceGpu;
  const SCHEMA_VERSION = 1;
  const LOCAL_STALE_MS = 3000; // a live reading older than this (renderer clock) is aged to stale
  const SAFETY_REFETCH_MS = 2600; // the service marks a rate stale 2.5 s after its last measurement
  const TERMINAL_PHASES = Object.freeze(['finished', 'failed', 'cancelled']);
  const ENGINE_NAMES = Object.freeze({ ninfer: 'NInfer', 'llama-server': 'llama-server', strata: 'Strata', ollama: 'Ollama' });
  const GB = 1024 ** 3;
  const SPILL_CUE_BYTES = GB; // the engine holds this much shared memory: replies may be slower
  const WARNING_STATES = Object.freeze(['possible_spill', 'possible_contention', 'low_headroom']);
  const HOST_SESSION_ID = null; // a warning is the card's, not a chat's: dismissed at host scope, as the Health popover does

  function fallbackJt(key, fallback, params) {
    return params
      ? String(fallback).replace(/\{(\w+)\}/g, (match, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match))
      : String(fallback);
  }

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);

  // ── Formatting ───────────────────────────────────────────────────────────
  function formatRate(value, jt = fallbackJt) {
    if (!finite(value) || value < 0) return '';
    const shown = value >= 1000 ? `${(value / 1000).toFixed(1)}k` : (value >= 10 ? String(Math.round(value)) : value.toFixed(1));
    return jt('chat.sessionRail.performance.rate', '{value} tok/s', { value: shown });
  }

  function formatDuration(ms, jt = fallbackJt) {
    if (!finite(ms) || ms < 0) return '';
    return ms < 1000
      ? jt('chat.sessionRail.performance.milliseconds', '{value} ms', { value: Math.round(ms) })
      : jt('chat.sessionRail.performance.seconds', '{value} s', { value: (ms / 1000).toFixed(1) });
  }

  const formatPercent = (fraction) => (finite(fraction) && fraction >= 0 ? `${Math.round(Math.min(fraction, 1) * 100)}%` : '');

  // ── Metric states ────────────────────────────────────────────────────────
  function engineName(inference, jt) {
    const kind = isObject(inference) && isObject(inference.observation) ? inference.observation.provider_kind : '';
    return ENGINE_NAMES[kind] || jt('chat.sessionRail.performance.thisEngine', 'this engine');
  }

  /* One measured value as {text, meta, state, tone}. `terminalValue` (a finished turn's average)
     wins when present and is labelled as an average; `ageSensitive` ages a live reading to stale. */
  function describeMetric(metric, options) {
    const { jt, format, terminalValue = null, ageMs = 0, ageSensitive = false, inference = null } = options;
    if (finite(terminalValue)) {
      return { text: format(terminalValue), meta: jt('chat.sessionRail.performance.average', 'average'), state: 'average', tone: 'value' };
    }
    const source = isObject(metric) ? metric : { state: 'unavailable', value: null };
    let state = source.state;
    if (state === 'available' && (!finite(source.value) || (ageSensitive && ageMs > LOCAL_STALE_MS))) state = finite(source.value) ? 'stale' : 'unavailable';
    switch (state) {
      case 'available': return { text: format(source.value), meta: '', state: 'available', tone: 'value' };
      case 'warming': return { text: jt('chat.sessionRail.performance.measuring', 'Measuring…'), meta: '', state: 'warming', tone: 'muted' };
      case 'stale': return { text: finite(source.value) ? format(source.value) : '', meta: jt('chat.sessionRail.performance.stale', 'stale'), state: 'stale', tone: 'muted' };
      case 'not_applicable': return { text: '—', meta: '', state: 'not_applicable', tone: 'muted' };
      case 'available_next_request': return { text: jt('chat.sessionRail.performance.nextRequest', 'from the next request'), meta: '', state: 'available_next_request', tone: 'muted' };
      default: return { text: jt('chat.sessionRail.performance.notReported', 'not reported by {engine}', { engine: engineName(inference, jt) }), meta: '', state: 'unavailable', tone: 'muted' };
    }
  }

  function describeFirstToken(inference, jt) {
    const observation = isObject(inference) && isObject(inference.observation) ? inference.observation : null;
    if (observation && finite(observation.time_to_first_generated_token_ms)) {
      return { text: formatDuration(observation.time_to_first_generated_token_ms, jt), meta: '', state: 'available', tone: 'value' };
    }
    if (!isObject(inference)) return { text: '—', meta: '', state: 'idle', tone: 'muted' };
    const waiting = observation ? ['waiting', 'loading', 'prefill'].includes(observation.phase) : isObject(inference.live_decode) && inference.live_decode.state === 'warming';
    if (waiting) return { text: jt('chat.sessionRail.performance.measuring', 'Measuring…'), meta: '', state: 'warming', tone: 'muted' };
    return describeMetric(null, { jt, format: String, inference });
  }

  /* The adapter's used / total, "29.4 / 31.8 GB": the shared adapter reading the main process publishes
     (adapter.memory, the same one the title bar and the Health popover show), else the raw byte fields.
     The same small function lives in renderer-header-utils and the Health popover; one test feeds all three. */
  function formatAdapterUsage(adapter, jt = fallbackJt) {
    if (!isObject(adapter)) return '';
    const shared = isObject(adapter.memory) ? adapter.memory : null;
    let used = shared ? shared.used_bytes : adapter.dedicated_used_bytes;
    let total = shared ? shared.total_bytes : adapter.dedicated_total_bytes;
    if (!finite(used) && finite(total) && finite(adapter.dedicated_free_bytes)) used = total - adapter.dedicated_free_bytes;
    if (!finite(used) || !finite(total) || total <= 0 || used < 0) return '';
    return jt('chat.sessionRail.performance.usageGb', '{used} / {total} GB', { used: (Math.min(used, total) / GB).toFixed(1), total: (total / GB).toFixed(1) });
  }

  function isWarningActive(gpu, settings, nowMs) {
    const warning = isObject(gpu) && isObject(gpu.warning) ? gpu.warning : null;
    if (!warning || !isObject(settings) || settings.gpu_warnings_enabled !== true || !WARNING_STATES.includes(warning.state)) return false;
    return !(finite(warning.dismissed_until) && warning.dismissed_until > nowMs);
  }

  /* The graphics-memory cue, in order of precedence: an active calibrated warning, else the engine's
     shared-memory spill (reached before any warning episode latches), else healthy (a quiet line, or only
     a closed disclosure while the title bar already shows the load). `lines` is the breakdown. */
  function describeGpuCue(gpu, settings, { counterOn = false, titlebarLoadOn = false, nowMs = 0, jt = fallbackJt } = {}) {
    const none = { kind: 'none', text: '', lines: [], warningId: null, state: '' };
    if (!isObject(gpu)) return none;
    const adapter = isObject(gpu.adapter) && gpu.state !== 'unavailable' ? gpu.adapter : null;
    const usage = formatAdapterUsage(adapter, jt);
    const managed = isObject(gpu.managed_process) && gpu.state !== 'unavailable' ? gpu.managed_process : null;
    const dedicated = managed ? formatGigabytes(managed.dedicated_bytes, jt) : '';
    const shared = managed ? formatGigabytes(managed.shared_bytes, jt) : '';
    const lines = [];
    if (usage) lines.push(jt('chat.sessionRail.performance.detailAdapter', 'Adapter: {usage} used.', { usage }));
    if (dedicated && shared) lines.push(jt('chat.sessionRail.performance.detailEngine', 'Engine: {dedicated} video memory + {shared} shared.', { dedicated, shared }));
    else if (dedicated) lines.push(jt('chat.sessionRail.performance.detailEngineDedicated', 'Engine: {dedicated} video memory.', { dedicated }));
    if (isWarningActive(gpu, settings, nowMs)) {
      const state = gpu.warning.state;
      const text = state === 'possible_spill' ? jt('chat.sessionRail.performance.alertSpill', 'Spilling into shared memory. Replies may slow down.')
        : state === 'possible_contention' ? jt('chat.sessionRail.performance.alertContention', 'Another app is using video memory.')
          : jt('chat.sessionRail.performance.alertLowHeadroom', 'Video memory is nearly full.');
      return { kind: 'warning', text, lines, state, warningId: typeof gpu.warning.warning_id === 'string' ? gpu.warning.warning_id : null };
    }
    if (!counterOn) return none;
    if (managed && ['fresh', 'partial'].includes(gpu.state) && finite(managed.shared_bytes) && managed.shared_bytes >= SPILL_CUE_BYTES) {
      return { kind: 'spill', text: jt('chat.sessionRail.performance.spillCue', 'Using {shared} of shared memory. Replies may be slower.', { shared }), lines, state: '', warningId: null };
    }
    if (titlebarLoadOn) return lines.length ? { ...none, kind: 'hardware', lines } : none;
    const stale = gpu.state === 'stale' && usage ? ` \u00b7 ${jt('chat.sessionRail.performance.stale', 'stale')}` : '';
    const text = usage ? jt('chat.sessionRail.performance.gpuLine', 'GPU: {usage} used', { usage }) + stale : jt('chat.sessionRail.performance.gpuNotReported', 'GPU: not reported');
    return { ...none, kind: 'line', text };
  }

  /* snapshot: {settings, inference, gpu, model_memory_split} from performance.getSnapshot (or null before the first answer).
     ageMs: how long ago it was fetched, on the renderer clock. titlebarLoadOn: the title bar already shows the
     machine load (appearance.titlebarLoad). nowMs: the clock a warning's dismissal is compared with. */
  function buildPerformanceView({ snapshot = null, ageMs = 0, jt = fallbackJt, titlebarLoadOn = false, nowMs = Date.now() } = {}) {
    const settings = isObject(snapshot) && isObject(snapshot.settings) ? snapshot.settings : null;
    const counterOn = Boolean(settings && settings.show_counter === true);
    const inference = isObject(snapshot) && isObject(snapshot.inference) ? snapshot.inference : null;
    const observation = inference && isObject(inference.observation) ? inference.observation : null;
    const terminal = Boolean(observation && TERMINAL_PHASES.includes(observation.phase));
    const live = inference || {};
    const gpu = describeGpuCue(isObject(snapshot) ? snapshot.gpu : null, settings, { counterOn, titlebarLoadOn, nowMs, jt });
    // Both GPU read-outs belong to the counter: off, nothing new renders.
    const models = counterOn ? describeModels(isObject(snapshot) ? snapshot.model_memory_split : null, jt) : [];
    const use = counterOn ? describeGpuUse(isObject(snapshot) ? snapshot.gpu : null, models, jt) : null;
    const aggregate = counterOn ? describeAggregate(isObject(snapshot) ? snapshot.aggregate : null, jt) : null;
    const rollup = counterOn ? describeRollup(isObject(snapshot) ? snapshot.session_rollup : null, jt) : null;
    let rows = [];
    let header = '';
    let decode = null;
    if (counterOn && inference) {
      const writing = describeMetric(live.live_decode, { jt, format: (value) => formatRate(value, jt), terminalValue: terminal ? observation.terminal_decode_tps : null, ageMs, ageSensitive: true, inference });
      const reading = describeMetric(live.live_prefill, { jt, format: (value) => formatRate(value, jt), terminalValue: terminal ? observation.terminal_prefill_tps : null, ageMs, ageSensitive: true, inference });
      const cache = describeMetric(live.cache_fraction, { jt, format: formatPercent, inference });
      rows = [
        { key: 'writing', label: jt('chat.sessionRail.performance.writing', 'Writing'), ...writing },
        { key: 'first_token', label: jt('chat.sessionRail.performance.firstToken', 'First token'), ...describeFirstToken(inference, jt) },
        { key: 'prompt_reading', label: jt('chat.sessionRail.performance.promptReading', 'Prompt reading'), ...reading },
        { key: 'cache', label: jt('chat.sessionRail.performance.cached', 'Cached'), ...cache },
      ];
      if (writing.state === 'available' || writing.state === 'warming') header = writing.text;
      else if (writing.state === 'average') header = jt('chat.sessionRail.performance.headerAverage', '{value} avg', { value: writing.text });
      else if (writing.state === 'stale') header = writing.meta;
      decode = live.live_decode;
    }
    if (aggregate) header = aggregate.header;
    return {
      enabled: counterOn || gpu.kind === 'warning',
      counterOn,
      title: jt('chat.sessionRail.performance.title', 'Performance'),
      header,
      rows,
      aggregate,
      rollup,
      idle: jt('chat.sessionRail.performance.idle', 'Speed and cache numbers show after your next reply.'),
      gpu,
      models,
      use,
      attention: gpu.kind === 'warning' || gpu.kind === 'spill' ? 'warn' : '',
      live: (counterOn && !terminal && isObject(decode) && (decode.state === 'available' || decode.state === 'warming')) || Boolean(aggregate),
    };
  }

  // ── Markup ───────────────────────────────────────────────────────────────
  function cellValueHtml(row) {
    const meta = row.meta ? `<span class="session-rail-perf-meta">${escapeHtml(row.meta)}</span>` : '';
    return `${row.text ? `<span class="session-rail-perf-number">${escapeHtml(row.text)}</span>` : ''}${meta}`;
  }

  function cellHtml(row) {
    return `<div class="session-rail-perf-cell" data-row-key="${escapeHtml(row.key)}" data-state="${escapeHtml(row.state)}" data-tone="${escapeHtml(row.tone)}">`
      + `<span class="session-rail-perf-label">${escapeHtml(row.label)}</span>`
      + `<span class="session-rail-perf-value">${cellValueHtml(row)}</span></div>`;
  }

  // A details disclosure keeps the open state the reader gave it across re-renders (openDetails: Set of keys).
  function detailsHtml(key, label, lines, openDetails) {
    if (!lines.length) return '';
    const open = openDetails && openDetails.has(key) ? ' open' : '';
    return `<details class="session-rail-perf-details inv-disclosure" data-rail-perf-details="${escapeHtml(key)}"${open}><summary>${escapeHtml(label)}</summary>`
      + lines.map((line) => `<p class="session-rail-perf-detail-line">${escapeHtml(line)}</p>`).join('') + '</details>';
  }

  // The GPU side as one string: the cue, the model lines and "Using the GPU now". render() compares it to skip repaints.
  function gpuHtml(view, options) {
    const { openDetails } = options;
    const models = view.models.map((model) => modelHtml(model, openDetails)).join('');
    const quiet = view.gpu.kind === 'line';
    const cue = cueHtml(view.gpu, options, quiet ? models : '');
    const own = models && !quiet ? `<div class="session-rail-perf-note" data-gpu-cue="models">${models}</div>` : '';
    return cue + own + useHtml(view.use);
  }

  function cueHtml(cue, options, inside) {
    const { actionButton, openDetails, jt = fallbackJt } = options;
    const details = jt('chat.sessionRail.performance.details', 'Details');
    if (cue.kind === 'warning') {
      const dismiss = actionButton
        ? actionButton({ label: jt('chat.sessionRail.performance.dismiss', 'Dismiss'), variant: 'ghost', size: 'sm', className: 'session-rail-perf-dismiss', dataset: { 'rail-performance-dismiss': 'true' } })
        : '';
      return `<div class="session-rail-perf-alert" role="status" data-gpu-cue="warning" data-gpu-state="${escapeHtml(cue.state)}">`
        + `<div class="session-rail-perf-alert-head"><span class="session-rail-perf-alert-text">${escapeHtml(cue.text)}</span>${cue.warningId ? dismiss : ''}</div>`
        + `${detailsHtml('warning', details, cue.lines, openDetails)}</div>`;
    }
    if (cue.kind === 'spill') {
      return `<div class="session-rail-perf-note" data-gpu-cue="spill" data-tone="warn"><p class="session-rail-perf-note-text">${escapeHtml(cue.text)}</p>${detailsHtml('spill', details, cue.lines, openDetails)}</div>`;
    }
    if (cue.kind === 'hardware') {
      return `<div class="session-rail-perf-note" data-gpu-cue="hardware">${detailsHtml('hardware', jt('chat.sessionRail.performance.hardwareMemory', 'Hardware memory'), cue.lines, openDetails)}</div>`;
    }
    if (cue.kind === 'line') return `<div class="session-rail-perf-note" data-gpu-cue="line"><p class="session-rail-perf-note-text">${escapeHtml(cue.text)}</p>${inside}</div>`;
    return '';
  }

  // The body in two parts: the turn's figures and the GPU side, which sits in a display: contents wrapper so a new
  // GPU sample replaces only its own markup (row 187 W2). options: {actionButton, openDetails (Set), jt}
  function bodyParts(view, options) {
    const o = options || {};
    const settings = { actionButton: o.actionButton || defaultActionButton, openDetails: o.openDetails || null, jt: o.jt || fallbackJt };
    const agg = view.counterOn ? aggregateHtml(view.aggregate) : '';
    const roll = view.counterOn ? rollupHtml(view.rollup, settings.openDetails) : '';
    const grid = !view.counterOn ? ''
      : view.rows.length ? `<div class="session-rail-perf-grid">${view.rows.map(cellHtml).join('')}</div>`
        : `<p class="session-rail-perf-quiet" data-row-key="idle">${escapeHtml(view.idle)}</p>`;
    return { turn: agg + grid + roll, agg, roll, gpu: gpuHtml(view, settings) };
  }

  const wrapGpu = (gpu) => `<div class="session-rail-perf-gpu" data-rail-perf-gpu>${gpu}</div>`;

  function bodyHtml(view, options) {
    const { turn, gpu } = bodyParts(view, options);
    return turn + wrapGpu(gpu);
  }

  // ── Controller ───────────────────────────────────────────────────────────
  function createRailPerformance(options) {
    const o = options || {};
    const win = o.win;
    const doc = o.doc;
    if (!win || !doc) return null;
    const jt = typeof o.jt === 'function' ? o.jt : fallbackJt;
    const bridge = o.bridge || (win.jennyShell && win.jennyShell.performance) || null;
    const bridgeOk = Boolean(bridge && typeof bridge.getSnapshot === 'function');
    const makeButton = o.actionButton || win.inventoryActionButton || defaultActionButton;
    const idPrefix = `${o.idPrefix || 'session-rail'}-performance`;
    const getSessionId = typeof o.getSessionId === 'function' ? o.getSessionId : () => '';
    const now = typeof o.now === 'function' ? o.now : () => Date.now();
    // The title bar's machine-load read-out is on (appearance.titlebarLoad, mirrored on <html data-titlebar-load>).
    const titlebarLoadOn = typeof o.isTitlebarLoadOn === 'function'
      ? () => Boolean(o.isTitlebarLoadOn())
      : () => Boolean(doc.documentElement && doc.documentElement.dataset && doc.documentElement.dataset.titlebarLoad === 'on');

    let disposed = false;
    let shown = o.shown !== false; // row 195: a section nobody can see fetches nothing and runs no timer
    let sessionId = String(getSessionId() || '').trim();
    let snapshot = null;
    let fetchedAt = 0;
    let fetching = false;
    let queued = false;
    let timer = 0;
    // Folded unless a calibrated warning is active or the reader opened it. `choice` is the reader's last say
    // (null, true, false); a fold made during a warning is forgotten when that warning clears.
    let open = false;
    let choice = null;
    let built = false;
    let lastTurn = '';
    let lastAgg = '';
    let lastRoll = '';
    let lastGpu = '';
    const lastCellValues = new Map();
    const openDetails = new Set(); // details disclosures the reader opened: kept across re-renders
    let lastValue = '';
    let tray = null;
    let unsubscribe = null;
    const lastCached = new Map(); // chat + engine -> the last cached share it reported (a settled turn stops saying it)
    let view = buildPerformanceView({ jt, nowMs: now() });
    let toldAttention = view.attention; // o.onAttention hears each change once (the Session icon's warning dot)

    const host = doc.createElement('section');
    host.className = 'session-rail-section session-rail-performance';
    host.setAttribute('data-section', 'performance');
    host.setAttribute('data-state', 'idle');
    host.hidden = true;

    function build() {
      if (built) return;
      built = true;
      const head = makeButton({
        plain: true, className: 'session-rail-section-head', domId: `${idPrefix}-head`, ariaExpanded: open, ariaControls: `${idPrefix}-body`,
        dataset: { 'rail-performance-head': 'true' },
        trustedHtml: `${railRender.CHEVRON}<span class="session-rail-section-title">${escapeHtml(view.title)}</span><span class="session-rail-section-value" data-rail-perf-value></span>`,
      });
      host.innerHTML = `${head}<div class="session-rail-section-body" id="${idPrefix}-body" role="group" aria-labelledby="${idPrefix}-head" data-rail-perf-body></div>`;
    }

    function patchGridCells(bodyNode, rows) {
      const grid = bodyNode.querySelector('.session-rail-perf-grid');
      if (!grid || grid.children.length !== rows.length) return false;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const cell = grid.children[i];
        if (!cell || cell.getAttribute('data-row-key') !== row.key) return false;
        if (cell.getAttribute('data-state') !== row.state) cell.setAttribute('data-state', row.state);
        if (cell.getAttribute('data-tone') !== row.tone) cell.setAttribute('data-tone', row.tone);
        const valueEl = cell.querySelector('.session-rail-perf-value');
        const nextVal = cellValueHtml(row);
        if (valueEl && lastCellValues.get(row.key) !== nextVal) {
          valueEl.innerHTML = nextVal;
          lastCellValues.set(row.key, nextVal);
        }
      }
      return true;
    }

    function patchAggregateInPlace(bodyNode, nextAgg) {
      if (Boolean(lastAgg) !== Boolean(nextAgg)) return false;
      if (!nextAgg) return true;
      const strip = bodyNode.querySelector('[data-rail-perf-aggregate="true"]');
      if (!strip) return false;
      if (lastAgg === nextAgg) return true;
      const scratch = doc.createElement('div');
      scratch.innerHTML = nextAgg;
      const fresh = scratch.firstElementChild;
      if (!fresh) return false;
      strip.innerHTML = fresh.innerHTML;
      return true;
    }

    // A new GPU sample replaces the GPU side only; a focused model line keeps its focus.
    function replaceGpu(gpuNode, markup) {
      const active = doc.activeElement;
      const focusedKey = active && gpuNode.contains(active) && active.closest('[data-rail-perf-details]')
        ? active.closest('[data-rail-perf-details]').getAttribute('data-rail-perf-details') : null;
      gpuNode.innerHTML = markup;
      if (focusedKey === null) return;
      const again = [...gpuNode.querySelectorAll('[data-rail-perf-details]')].find((node) => node.getAttribute('data-rail-perf-details') === focusedKey);
      const summary = again && again.querySelector('summary');
      if (summary && typeof summary.focus === 'function') summary.focus();
    }

    function render() {
      if (disposed) return;
      view = buildPerformanceView({ snapshot, ageMs: fetchedAt ? Math.max(0, now() - fetchedAt) : 0, jt, titlebarLoadOn: titlebarLoadOn(), nowMs: now() });
      const warning = view.gpu.kind === 'warning';
      if (!warning && choice === false) choice = null;
      open = choice === null ? warning : choice;
      host.hidden = !view.enabled;
      placeHost();
      if (view.enabled) {
        build();
        const headNode = host.querySelector('[data-rail-performance-head]');
        const expanded = open ? 'true' : 'false';
        if (headNode && headNode.getAttribute('aria-expanded') !== expanded) headNode.setAttribute('aria-expanded', expanded);
        const valueNode = host.querySelector('[data-rail-perf-value]');
        const bodyNode = host.querySelector('[data-rail-perf-body]');
        const { turn, agg, roll, gpu: gpuMarkup } = bodyParts(view, { actionButton: makeButton, openDetails, jt });
        if (valueNode && lastValue !== view.header) { valueNode.textContent = view.header; lastValue = view.header; }
        if (bodyNode && (lastTurn !== turn || lastGpu !== gpuMarkup)) {
          const gpuNode = bodyNode.querySelector('[data-rail-perf-gpu]');
          const turnKept = lastTurn === turn || (
            lastRoll === roll && view.counterOn && view.rows.length
            && patchAggregateInPlace(bodyNode, agg)
            && patchGridCells(bodyNode, view.rows)
          );
          if (turnKept && gpuNode) {
            if (lastGpu !== gpuMarkup) replaceGpu(gpuNode, gpuMarkup);
          } else {
            bodyNode.innerHTML = turn + wrapGpu(gpuMarkup);
            lastCellValues.clear();
            for (const row of view.rows) lastCellValues.set(row.key, cellValueHtml(row));
          }
          lastTurn = turn;
          lastAgg = agg;
          lastRoll = roll;
          lastGpu = gpuMarkup;
        }
        const nextState = view.rows.length ? view.rows[0].state : 'idle';
        if (host.getAttribute('data-state') !== nextState) host.setAttribute('data-state', nextState);
      }
      if (view.attention !== toldAttention) {
        toldAttention = view.attention;
        try { if (typeof o.onAttention === 'function') o.onAttention(view.attention); } catch (_error) { /* the icon is not this section's to break on */ }
      }
    }

    function scheduleSafetyRefetch() {
      if (timer) win.clearTimeout(timer);
      timer = 0;
      const anyLive = view.live || Boolean(view.aggregate && view.aggregate.activeCount > 0);
      if (disposed || !shown || !anyLive) return;
      timer = win.setTimeout(() => { timer = 0; void fetchSnapshot(); }, SAFETY_REFETCH_MS);
    }

    async function fetchSnapshot() {
      const sid = sessionId;
      if (disposed || !bridgeOk || !sid || !shown) return;
      if (fetching) { queued = true; return; }
      fetching = true;
      const response = await Promise.resolve()
        .then(() => bridge.getSnapshot({ schema_version: SCHEMA_VERSION, session_id: sid }))
        .catch(() => null);
      fetching = false;
      if (disposed) return;
      if (sid === sessionId) {
        if (isObject(response) && response.ok === true) {
          snapshot = {
            settings: response.settings, inference: keepCached(sid, response.inference),
            aggregate: response.aggregate, session_rollup: response.session_rollup,
            gpu: response.gpu, model_memory_split: response.model_memory_split,
          };
          fetchedAt = now();
        } else if (snapshot) {
          // A failed refresh keeps the last reading, every live rate demoted to stale.
          snapshot = { ...snapshot, inference: staleInference(snapshot.inference) };
        }
        render();
        scheduleSafetyRefetch();
      }
      if (queued) { queued = false; void fetchSnapshot(); }
    }

    function keepCached(sid, inference) {
      const metric = isObject(inference) ? inference.cache_fraction : null;
      if (!isObject(metric)) return inference;
      const key = `${sid}|${engineName(inference, jt)}`;
      if (metric.state === 'available' && finite(metric.value)) {
        lastCached.delete(key); lastCached.set(key, metric); // newest last, for the bound below
        if (lastCached.size > 32) lastCached.delete(lastCached.keys().next().value);
        return inference;
      }
      return metric.state === 'unavailable' && lastCached.has(key) ? { ...inference, cache_fraction: lastCached.get(key) } : inference;
    }

    // A refresh that failed turns every live reading into a stale one (value kept, never live).
    function staleInference(inference) {
      if (!isObject(inference)) return inference;
      const age = (metric) => (isObject(metric) && metric.state === 'available' ? { ...metric, state: 'stale' } : metric);
      return { ...inference, live_decode: age(inference.live_decode), live_prefill: age(inference.live_prefill) };
    }

    function setSession(next) {
      const id = String(next || '').trim();
      if (disposed || id === sessionId) return;
      sessionId = id;
      snapshot = null;
      fetchedAt = 0;
      queued = false;
      render();
      if (timer) { win.clearTimeout(timer); timer = 0; }
      void fetchSnapshot();
    }

    // Shown or not: hiding stops the timer; showing again reads once (the rail's own view of what changed while it was away).
    function setVisible(next) {
      const value = next === true;
      if (disposed || value === shown) return;
      shown = value;
      if (!shown) { if (timer) win.clearTimeout(timer); timer = 0; return; }
      void fetchSnapshot();
    }

    // The host joins the tray (as its last section) only while the counter is on: off, it is not in the DOM.
    function placeHost() {
      if (!tray) return;
      if (!view.enabled) { host.remove(); return; }
      if (host.parentNode !== tray || tray.lastElementChild !== host) tray.appendChild(host);
    }

    function attach(target) {
      if (disposed || !target) return;
      tray = target;
      placeHost();
    }

    // Dismiss: hide the active warning for ten minutes at the service. A stale warning id re-reads the snapshot.
    async function dismissWarning() {
      const warningId = view.gpu.warningId;
      if (disposed || !bridgeOk || !warningId || typeof bridge.dismissWarning !== 'function') return;
      const response = await Promise.resolve()
        .then(() => bridge.dismissWarning({ schema_version: SCHEMA_VERSION, session_id: HOST_SESSION_ID, warning_id: warningId }))
        .catch(() => null);
      if (disposed) return;
      if (isObject(response) && response.ok === true && snapshot && isObject(response.gpu)) {
        snapshot = { ...snapshot, gpu: response.gpu };
        render();
      } else void fetchSnapshot();
    }

    host.addEventListener('toggle', (event) => {
      const details = event.target && event.target.closest ? event.target.closest('[data-rail-perf-details]') : null;
      if (!details || !host.contains(details)) return;
      const key = details.getAttribute('data-rail-perf-details');
      if (details.open) openDetails.add(key); else openDetails.delete(key);
    }, true);

    host.addEventListener('click', (event) => {
      const dismiss = event.target && event.target.closest ? event.target.closest('[data-rail-performance-dismiss]') : null;
      if (dismiss && host.contains(dismiss)) { event.preventDefault(); void dismissWarning(); return; }
      const head = event.target && event.target.closest ? event.target.closest('[data-rail-performance-head]') : null;
      if (!head || !host.contains(head)) return;
      event.preventDefault();
      open = !open;
      choice = open;
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    if (bridgeOk && typeof bridge.onChanged === 'function') {
      const release = bridge.onChanged((event) => {
        if (disposed || !isObject(event)) return;
        if (event.session_id !== null && event.session_id !== undefined && event.session_id !== sessionId) return;
        // Settings changes always refetch; everything else only while the counter is on, plus a GPU change
        // while warnings are on (the section shows an active warning without the counter).
        const settings = snapshot && snapshot.settings;
        if (event.scope === 'settings' || !snapshot || (settings && settings.show_counter === true)
          || (settings && settings.gpu_warnings_enabled === true && event.scope === 'gpu')) void fetchSnapshot();
      });
      if (typeof release === 'function') unsubscribe = release;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (timer) win.clearTimeout(timer);
      timer = 0;
      try { if (unsubscribe) unsubscribe(); } catch (_error) { /* best-effort teardown */ }
      unsubscribe = null;
      host.remove();
    }

    if (bridgeOk && sessionId && shown) void fetchSnapshot();

    return {
      attach, setSession, setVisible, dispose,
      // The rail's Session icon: 'warn' while a calibrated warning or the shared-memory cue is on show. A pure read.
      attention: () => (disposed ? '' : view.attention),
      refresh: () => { void fetchSnapshot(); },
      getView: () => view,
      isAvailable: () => bridgeOk,
      elements: { host },
    };
  }

  return {
    LOCAL_STALE_MS, SAFETY_REFETCH_MS,
    formatRate, formatDuration, formatPercent, formatGigabytes, formatAdapterUsage,
    describeMetric, describeFirstToken, describeGpuCue, buildPerformanceView, bodyHtml, createRailPerformance,
  };
});
