/* renderer/shell/renderer-health-pill-gpu.js - GPU-memory evidence in the health pill (UMD).

   Row 59 checkpoint 6 (chat workspace parity spec, "GPU warnings"). The collector and the
   warning state machine live in Electron; this module only renders what window.jennyShell.performance
   reports and relays one action:
     - describeGpu(gpu, settings, nowMs): the popover section's view model, or null when there is
       nothing to say (warnings off, clear, dismissed, or unknown with no confirmed state to keep).
       low_headroom and possible_contention read as warning, possible_spill as danger, and unknown keeps
       the last confirmed state's wording in a muted tone. Wording says "possible": it observes, it never
       claims a cause, and it offers no remediation, only "Hide for 10 minutes".
     - buildGpuSection(view): the markup (every dynamic string escaped; an external process is named by
       its basename only).
     - createGpuFeed(...): fetches the snapshot, follows performance.onChanged, raises ONE toast per
       warning episode (dedupeKey = warning_id) whose action opens the popover, hides the warning through
       performance.dismissWarning with the CURRENT warning_id (a stale id re-reads the snapshot instead),
       and lets the pill's tone follow the warning. Absent bridge = nothing at all.
   Warnings follow settings.gpu_warnings_enabled and do not depend on the Performance rail section. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('./renderer-health-pill-markup-utils'));
    return;
  }
  root.rendererHealthPillGpu = factory(root.stringUtils, root.inventoryActionButton, root.rendererHealthPillMarkupUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, defaultActionButton, markup) {
  'use strict';

  const escapeHtml = stringUtils.escapeHtml;
  const SCHEMA_VERSION = 1;
  // The bridge scopes every call to a session id; the GPU is host-wide, so a fixed id names no chat.
  const HOST_SESSION_ID = null; // host scope: settings + GPU, no inference
  const GB = 1024 ** 3;
  const CONTENDER_MIN_BYTES = 0.25 * GB; // the contention rule's threshold: only rows at or above it are named
  const TONES = Object.freeze({ low_headroom: 'warning', possible_contention: 'warning', possible_spill: 'danger' });
  const MAX_TOASTED = 16;
  const ACTION_HIDE = 'hide-gpu-warning';

  const fallbackJt = (key, fallback, params) => (params
    ? String(fallback).replace(/\{(\w+)\}/g, (match, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match))
    : String(fallback));
  const resolveJt = () => {
    const i18n = typeof globalThis !== 'undefined' ? globalThis.jennyI18n : null;
    return i18n && typeof i18n.t === 'function' ? i18n.t.bind(i18n) : fallbackJt;
  };
  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const known = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const gigabytes = (bytes, jt) => jt('chat.sessionRail.performance.gigabytes', '{value} GB', { value: (bytes / GB).toFixed(1) });

  /* The popover shows an external process by its basename alone: path separators and control characters
     never reach the markup, and the name is bounded. */
  function safeBasename(value) {
    if (typeof value !== 'string') return '';
    const base = value.split(/[\\/]/).pop() || '';
    return [...base].filter((char) => char.charCodeAt(0) >= 32).join('').trim().slice(0, 64);
  }

  function stateLine(state, jt) {
    switch (state) {
      case 'low_headroom': return jt('healthPill.gpu.state.lowHeadroom', 'GPU memory headroom is low');
      case 'possible_contention': return jt('healthPill.gpu.state.possibleContention', 'Possible GPU memory contention');
      case 'possible_spill': return jt('healthPill.gpu.state.possibleSpill', 'Possible spill into shared GPU memory');
      default: return jt('healthPill.gpu.state.unknown', 'GPU memory can’t be confirmed right now');
    }
  }

  function evidenceLines(gpu, codes, jt) {
    const lines = [];
    const adapter = isObject(gpu.adapter) ? gpu.adapter : {};
    const managed = isObject(gpu.managed_process) ? gpu.managed_process : {};
    if (codes.includes('low_headroom_latched') && known(adapter.dedicated_free_bytes)) {
      lines.push(known(adapter.dedicated_total_bytes)
        ? jt('healthPill.gpu.evidence.free', 'Free GPU memory: {free} of {total}', { free: gigabytes(adapter.dedicated_free_bytes, jt), total: gigabytes(adapter.dedicated_total_bytes, jt) })
        : jt('healthPill.gpu.evidence.freeOnly', 'Free GPU memory: {free}', { free: gigabytes(adapter.dedicated_free_bytes, jt) }));
    }
    if (codes.includes('managed_shared_above_baseline') && known(managed.shared_bytes)) {
      lines.push(jt('healthPill.gpu.evidence.shared', 'The local engine holds {shared} of shared GPU memory, above its usual level.', { shared: gigabytes(managed.shared_bytes, jt) }));
    }
    if (codes.includes('external_dedicated_allocation')) {
      const rows = (Array.isArray(gpu.external_processes) ? gpu.external_processes : [])
        .filter((row) => isObject(row) && known(row.dedicated_bytes) && row.dedicated_bytes >= CONTENDER_MIN_BYTES)
        .sort((a, b) => b.dedicated_bytes - a.dedicated_bytes).slice(0, 2);
      rows.forEach((row) => {
        const name = safeBasename(row.basename);
        const size = gigabytes(row.dedicated_bytes, jt);
        lines.push(name
          ? jt('healthPill.gpu.evidence.external', 'Another process, {name}, holds {size} of GPU memory.', { name, size })
          : jt('healthPill.gpu.evidence.externalUnnamed', 'Another process holds {size} of GPU memory.', { size }));
      });
    }
    if (gpu.state === 'partial' || gpu.truncated === true) lines.push(jt('healthPill.gpu.partial', 'Some processes may not be listed.'));
    return lines;
  }

  /* gpu: the snapshot's `gpu`; settings: its `settings`. Returns null or the section's view model. */
  function describeGpu(gpu, settings, nowMs = Date.now(), jt = fallbackJt) {
    if (!isObject(gpu) || !isObject(settings) || settings.gpu_warnings_enabled !== true) return null;
    const warning = isObject(gpu.warning) ? gpu.warning : null;
    if (!warning) return null;
    const dismissed = known(warning.dismissed_until) && warning.dismissed_until > nowMs;
    const unknown = warning.state === 'unknown';
    const effective = unknown ? warning.last_confirmed_state : warning.state;
    if (!TONES[effective] || dismissed) return null;
    const stale = gpu.state === 'stale' || unknown;
    const codes = Array.isArray(warning.evidence_codes) ? warning.evidence_codes.filter((code) => typeof code === 'string') : [];
    const evidence = unknown ? [] : evidenceLines(gpu, codes, jt);
    if (unknown) evidence.push(jt('healthPill.gpu.lastConfirmed', 'Last confirmed: {state}', { state: stateLine(effective, jt) }));
    else if (gpu.state === 'stale') evidence.push(jt('healthPill.gpu.stale', 'This reading is out of date.'));
    return {
      state: unknown ? 'unknown' : effective,
      tone: unknown ? 'muted' : TONES[effective],
      stateLine: stateLine(unknown ? 'unknown' : effective, jt),
      evidence,
      warningId: typeof warning.warning_id === 'string' ? warning.warning_id : null,
      stale,
      title: jt('healthPill.gpu.title', 'GPU memory'),
      caveat: jt('healthPill.gpu.caveat', 'These are observations, not a proven cause. Nothing is changed for you.'),
      hideLabel: jt('healthPill.gpu.hide', 'Hide for 10 minutes'),
    };
  }

  function buildGpuSection(view, options) {
    if (!view) return '';
    const makeButton = (options && options.actionButton) || defaultActionButton;
    const hide = view.warningId && makeButton
      ? makeButton({ label: view.hideLabel, size: 'sm', dataset: { 'health-pill-action': ACTION_HIDE } })
      : '';
    return `<div class="workbench-health-popover-gpu" data-health-gpu data-gpu-state="${escapeHtml(view.state)}" data-gpu-tone="${escapeHtml(view.tone)}">`
      + `<div class="workbench-health-popover-gpu-title">${escapeHtml(view.title)}</div>`
      + `<div class="workbench-health-popover-gpu-state">${escapeHtml(view.stateLine)}</div>`
      + view.evidence.map((line) => `<div class="workbench-health-popover-fact workbench-health-popover-gpu-evidence">${escapeHtml(line)}</div>`).join('')
      + `<div class="workbench-health-popover-gpu-caveat">${escapeHtml(view.caveat)}</div>`
      + (hide ? `<div class="workbench-health-popover-gpu-actions">${hide}</div>` : '')
      + '</div>';
  }

  function gpuSignature(view) {
    return view ? JSON.stringify([view.state, view.tone, view.warningId, view.stale, view.evidence]) : '';
  }

  function createGpuFeed(options) {
    const o = options || {};
    const win = o.window || (typeof window !== 'undefined' ? window : null);
    const jt = typeof o.jt === 'function' ? o.jt : resolveJt();
    const now = typeof o.now === 'function' ? o.now : () => Date.now();
    const bridge = o.bridge || (win && win.jennyShell && win.jennyShell.performance) || null;
    if (!bridge || typeof bridge.getSnapshot !== 'function') return null;
    const showToast = typeof o.showToastMessage === 'function' ? o.showToastMessage : () => {};
    const onChange = typeof o.onChange === 'function' ? o.onChange : () => {};
    const openPopover = typeof o.openPopover === 'function' ? o.openPopover : () => {};

    let snapshot = null;
    let current = null; // describeGpu() result for the last snapshot
    let fetching = false;
    let queued = false;
    let disposed = false;
    let unsubscribe = null;
    let lastSignature = '';
    const toasted = [];

    function evaluate() {
      current = snapshot ? describeGpu(snapshot.gpu, snapshot.settings, now(), jt) : null;
      if (current && current.warningId && current.state !== 'unknown' && !toasted.includes(current.warningId)) {
        toasted.push(current.warningId);
        if (toasted.length > MAX_TOASTED) toasted.shift();
        try {
          showToast(current.stateLine, {
            title: current.title,
            tone: 'warning', // one calm toast, whatever the popover's tone: a danger toast would stay until dismissed
            source: 'performance.gpu',
            dedupeKey: current.warningId,
            actions: [{ id: 'gpu_warning_details', label: jt('healthPill.gpu.toastAction', 'View details'), onClick: openPopover }],
          });
        } catch (_error) { /* toast presentation never breaks the pill */ }
      }
      const signature = gpuSignature(current);
      if (signature !== lastSignature) {
        lastSignature = signature;
        onChange();
      }
    }

    async function refresh() {
      if (disposed) return;
      if (fetching) { queued = true; return; }
      fetching = true;
      const response = await Promise.resolve()
        .then(() => bridge.getSnapshot({ schema_version: SCHEMA_VERSION, session_id: HOST_SESSION_ID }))
        .catch(() => null);
      fetching = false;
      if (disposed) return;
      if (isObject(response) && response.ok === true) {
        snapshot = { settings: response.settings, gpu: response.gpu };
        evaluate();
      }
      if (queued) { queued = false; void refresh(); }
    }

    function start() {
      if (disposed || unsubscribe) return;
      if (typeof bridge.onChanged === 'function') {
        try {
          const release = bridge.onChanged((event) => {
            if (isObject(event) && (event.scope === 'gpu' || event.scope === 'settings')) void refresh();
          });
          if (typeof release === 'function') unsubscribe = release;
        } catch (_error) { /* an invalidation feed is optional */ }
      }
      void refresh();
    }

    /* Hide for 10 minutes: the warning_id of THIS render. A stale id (the episode ended or was replaced)
       is not an error to show: the snapshot is re-read and the section simply follows it. */
    async function dismiss() {
      const warningId = current && current.warningId;
      if (disposed || !warningId || typeof bridge.dismissWarning !== 'function') return false;
      const response = await Promise.resolve()
        .then(() => bridge.dismissWarning({ schema_version: SCHEMA_VERSION, session_id: HOST_SESSION_ID, warning_id: warningId }))
        .catch(() => null);
      if (disposed) return false;
      if (isObject(response) && response.ok === true && snapshot) {
        snapshot = { ...snapshot, gpu: isObject(response.gpu) ? response.gpu : snapshot.gpu };
        evaluate();
        return true;
      }
      void refresh();
      return false;
    }

    // The pill's own tone follows an active warning only while it would otherwise read healthy.
    function adjustSignal(signal) {
      if (!current || current.state === 'unknown' || !signal || signal.tone !== 'success') return signal;
      return { ...signal, tone: current.tone, label: current.title, summary: current.stateLine, statusLabel: `${current.title} · ${current.stateLine}`, plain: false };
    }

    function dispose() {
      disposed = true;
      try { if (unsubscribe) unsubscribe(); } catch (_error) { /* best-effort teardown */ }
      unsubscribe = null;
    }

    return {
      start, refresh, dismiss, dispose, adjustSignal,
      view: () => current,
      signature: () => lastSignature,
      sectionHtml: () => buildGpuSection(current, { actionButton: o.actionButton }),
    };
  }

  /* ---- Row 194: the model named in the title bar, and the popover's engine and graphics-memory block ---- */
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const canon = (id) => text(id).toLowerCase().replace(/:latest$/, '');
  const gbNumber = (mb) => Math.round((Number(mb) / 1024) * 10) / 10;
  const runtimeOf = (snapshot) => (isObject(snapshot) && isObject(snapshot.runtime) ? snapshot.runtime : {});
  // A cloud model's provider by name in the pill and the popover (owner, 2026-12-25; the pill showed the wire name before).
  const providerOf = (runtime) => markup.friendlyEngineName(runtime);
  const meterBuilder = () => (globalThis.modelLibrarySectionRender || require('./model-library/model-library-section-render')).buildMemoryMeter;
  // Row 201 C1 / OD-1: the composer picker's helpers own the one team-model predicate and the formatted name.
  const pickerUtils = () => globalThis.rendererComposerModelPickerUtils || require('../chat/renderer-composer-model-picker-utils');
  const isTeamModel = (id) => pickerUtils().isTeamModel(id);
  const shownName = (id) => pickerUtils().displayModelId(id);

  // A provider model (cloud or CLI): the facts module's one residency rule.
  const isCloud = (runtime) => markup.readModelResidency(runtime).isProvider;
  const modelActions = () => globalThis.modelLibraryRuntimeActions || require('./model-library/model-library-runtime-actions');
  const localHelper = runtime => runtime.llama_server ? modelActions().cloudLlamaAlias(runtime, runtime.llama_server) : '';

  // The state the control and popover name, or '' while a warning, an error or another lifecycle state owns the words.
  function engineKind(signal, runtime) {
    if (!signal || signal.plain !== true) return '';
    if (signal.loading) return 'loading';
    if (signal.lifecycleState === 'model_unavailable' || signal.lifecycleState === 'unavailable') return 'failed';
    if (signal.lifecycleState !== 'ready') return '';
    if (isCloud(runtime)) return text(runtime.model) ? 'cloud' : '';
    if (isTeamModel(text(runtime.model))) return 'team'; // a teammate's GPU: never "On this PC", nothing here to unload
    if (runtime.model_loaded === true && text(runtime.model)) return 'loaded';
    return runtime.model_loaded === false ? 'idle' : '';
  }

  // The model the pill last named: the popover asks for team names only for a team model (row 201: a PC that never
  // joined a team builds no Team service when the popover opens).
  let lastRuntimeModel = '';
  // The signal (from combineHealthSignal, after any warning) gains kind, modelName and the control's words.
  function nameSignal(signal, snapshot) {
    const runtime = runtimeOf(snapshot);
    lastRuntimeModel = text(runtime.model);
    const kind = engineKind(signal, runtime);
    if (!kind) return signal;
    const lifecycle = isObject(runtime.lifecycle) ? runtime.lifecycle : {};
    const acquisition = isObject(lifecycle.model_acquisition) ? lifecycle.model_acquisition : {};
    const model = text(runtime.model);
    const jt = resolveJt();
    const modelName = shownName(kind === 'loading' || kind === 'failed' ? text(acquisition.requested_model || lifecycle.requested_model) || model : model);
    let words = signal.label;
    if (kind === 'loaded' || kind === 'team') words = shownName(model);
    else if (kind === 'cloud') words = providerOf(runtime) + ' · ' + shownName(model);
    else if (kind === 'loading') words = signal.label.replace(/ · (\d+:\d\d)$/, ' $1');
    else if (kind === 'idle') words = jt('healthPill.named.none', 'No model loaded');
    // The load clock as it ends the shown words, so the pill can keep it whole beside a long name.
    const clock = kind === 'loading' ? ((/ \d+:\d\d$/.exec(words) || [''])[0]) : signal.clock;
    return { ...signal, kind, modelName, words, clock, tone: kind === 'idle' ? 'muted' : signal.tone };
  }

  // "NVIDIA GeForce RTX 5090" -> "RTX 5090": the vendor words and the (R) / (TM) marks add nothing beside the memory size.
  function shortCardName(name) {
    const whole = text(name).replace(/\((?:r|tm)\)/gi, ' ').replace(/\s+/g, ' ').trim();
    let short = whole;
    for (let next = short.replace(/^(?:NVIDIA|GeForce|AMD|Radeon|Intel)\s+/i, ''); next !== short; next = short.replace(/^(?:NVIDIA|GeForce|AMD|Radeon|Intel)\s+/i, '')) short = next;
    return short || whole || text(name);
  }

  // The graphics-memory block: the bar and legend come from the builder Running now uses; a failed load is drawn past the end.
  function readMemory(reading) {
    const gpu = reading && isObject(reading.gpuMemory) ? reading.gpuMemory : {};
    const usage = markup.adapterUsageMb(gpu); // the shared adapter reading wins, as in the Technical details line
    const vramMb = gpu.available === true && usage.totalMb > 0 ? usage.totalMb : 0;
    const usedMb = vramMb ? Math.min(Math.max(usage.usedMb || 0, 0), vramMb) : 0;
    return { vramMb, usedMb, freeMb: vramMb - usedMb };
  }

  function describeMemory({ kind, name, facts, memory, needMb, overFree, jt }) {
    const { vramMb, usedMb, freeMb } = memory;
    if (!vramMb) return { card: '', cardTitle: '', size: '', barHtml: '', legendHtml: '', unknown: stateLine('unknown', jt) };
    const loading = kind === 'loading' && needMb > 0;
    const failedOver = kind === 'failed' && overFree;
    const shown = loading ? { vramRequiredMb: needMb } : usedMb > 0 ? { vramRequiredMb: usedMb, fitSource: 'observed' } : null;
    const meter = meterBuilder()({
      bar: true, loading, idle: !shown, shown, need: loading ? needMb : usedMb, vramMb,
      preview: failedOver ? { vramRequiredMb: usedMb + needMb } : null,
    });
    const legendHtml = failedOver
      ? '<span class="mm-preview mm-preview--over"><b>' + escapeHtml(name) + '</b> '
        + escapeHtml(jt('healthPill.engine.wouldUse', 'would use about {n} GB · {m} GB more than is free', { n: gbNumber(needMb), m: gbNumber(needMb - freeMb) }))
        + '</span><span class="mm-free">' + escapeHtml(jt('settings.models.running.free', '{n} free', { n: gbNumber(freeMb) + ' GB' })) + '</span>'
      : meter.legend;
    const size = gbNumber(vramMb) + ' GB';
    const cardTitle = text(facts && facts.card);
    return {
      card: cardTitle ? jt('healthPill.engine.cardShort', '{card} · {size}', { card: shortCardName(cardTitle), size }) : size,
      cardTitle,
      size,
      barHtml: '<div class="mm' + (kind === 'loading' ? ' mm--loading' : '') + '">' + meter.barHtml + '</div>',
      legendHtml,
      unknown: '',
    };
  }

  /* input: { signal (named), snapshot, reading (system stats), facts { defaultModel, card, fits, teams } }.
     Null when the control is not named; else the popover's view model (spec section 3, "States and exact copy"):
     { kind, name, idle, badge { tone, text }, meta, hint, clock, actions [{ label, action, primary, title }], memory }. */
  function describeEngine(input) {
    const { signal, snapshot, reading, facts } = input;
    if (!signal || !signal.kind) return null;
    const jt = resolveJt();
    const runtime = runtimeOf(snapshot);
    const acquisition = (isObject(runtime.lifecycle) && runtime.lifecycle.model_acquisition) || {};
    const { kind } = signal;
    const engine = markup.friendlyEngineName(runtime);
    const def = text(facts && facts.defaultModel);
    const memory = readMemory(reading);
    const { vramMb, freeMb } = memory;
    const fit = ((facts && facts.fits) || []).find((entry) => canon(entry.modelId) === canon(signal.modelName));
    const needMb = Number(fit && fit.vramRequiredMb) || 0;
    const overFree = needMb > 0 && vramMb > 0 && needMb > freeMb;
    const clock = kind === 'loading' ? (/(\d+:\d\d)$/.exec(text(signal.label)) || [])[1] || '' : '';
    const last = Number(acquisition.last_load_ms) > 0 ? markup.formatLoadClock(acquisition.last_load_ms) : '';
    const unload = { label: jt('healthPill.engine.unload', 'Unload'), action: 'unload-model' };
    const loadDefaultShort = jt('healthPill.engine.loadDefaultShort', 'Load default');
    const loadDefault = (label, primary) => (def ? [{
      label, action: 'load-default', primary: primary === true, title: jt('healthPill.engine.loadDefault', 'Load {model}', { model: def }),
    }] : []);
    const view = { kind, name: signal.modelName, idle: false, badge: { tone: 'default', text: '' }, meta: '', hint: '', clock, actions: [] };
    if (kind === 'loading') {
      view.badge = { tone: 'pending', text: jt('healthPill.engine.badgeLoading', 'Loading {clock}', { clock }).trim() };
      view.meta = last ? jt('healthPill.engine.metaUsually', '{engine} · usually about {clock}', { engine, clock: last }) : engine;
    } else if (kind === 'loaded') {
      const isDefault = Boolean(def) && canon(signal.modelName) === canon(def);
      view.badge = { tone: 'success', text: jt('healthPill.engine.badgeLoaded', 'Loaded') };
      view.meta = !def ? engine : isDefault ? jt('healthPill.engine.metaYourDefault', '{engine} · your default', { engine })
        : jt('healthPill.engine.metaDefaultIs', '{engine} · default is {model}', { engine, model: def });
      if (def && !isDefault) view.hint = jt('healthPill.engine.hintUsesLoaded', 'New chats use it while it stays loaded.');
      view.actions = [unload, ...(isDefault ? [] : loadDefault(loadDefaultShort))];
    } else if (kind === 'idle') {
      view.name = jt('healthPill.named.none', 'No model loaded');
      view.idle = true;
      view.badge = { tone: 'muted', text: jt('healthPill.engine.badgeIdle', 'Idle') };
      view.meta = def ? jt('healthPill.engine.metaNextLoads', 'Your next message loads {model}', { model: def })
        : jt('healthPill.engine.metaNextLoadsPlain', 'Your next message loads your default model');
      view.actions = loadDefault(loadDefaultShort, true);
    } else if (kind === 'failed') {
      const reason = text(acquisition.status).split(/(?<=[.!?])\s/)[0].replace(/[.!?]+$/, '');
      view.badge = { tone: 'danger', text: jt('healthPill.engine.badgeFailed', 'Failed') };
      view.meta = overFree ? jt('healthPill.engine.metaNeeds', 'Needs about {need} GB · {free} GB is free', { need: gbNumber(needMb), free: gbNumber(freeMb) })
        : reason || jt('healthPill.engine.nothingNow', 'Nothing is loaded now.');
      view.actions = [...loadDefault(jt('healthPill.engine.loadDefaultInsteadShort', 'Load default instead'), true),
        { label: jt('healthPill.popover.retry', 'Retry'), action: 'retry-model' }];
    } else if (kind === 'cloud') {
      const provider = markup.friendlyEngineName(runtime);
      view.badge = { tone: 'default', text: jt('healthPill.engine.badgeCloud', 'Cloud') };
      view.meta = def ? jt('healthPill.engine.metaDefaultIs', '{engine} · default is {model}', { engine: provider, model: def }) : provider;
      view.hint = jt('healthPill.engine.hintCloud', 'Messages in chats that picked it leave this PC.');
      view.actions = loadDefault(loadDefaultShort);
      const alias = localHelper(runtime);
      if (alias) {
        view.meta = provider + ' · llama-server · ' + alias;
        view.actions.unshift({ action: 'unload-llama', label: [unload.label, 'llama-server'].join(' · '), title: unload.label + ' · ' + alias });
      }
    } else {
      const teamId = pickerUtils().parseTeamModel(text(runtime.model)).teamId;
      const teamName = (teamId && facts && facts.teams && text(facts.teams[teamId])) || jt('settings.team.joined.unnamed', 'Unnamed team');
      view.badge = { tone: 'default', text: jt('healthPill.engine.badgeTeam', 'Team') };
      view.meta = jt('healthPill.engine.metaTeam', 'On {team} · shared GPU', { team: teamName });
      view.hint = jt('team.engine.notice', 'The team’s host and the person whose hardware responds can read your prompts and replies.');
      view.actions = loadDefault(loadDefaultShort);
    }
    view.memory = describeMemory({ kind, name: signal.modelName, facts, memory, needMb, overFree, jt });
    return view;
  }

  /* What the popover reads when it opens (the default model, the card's name, each model's fit) and the actions it
     runs. The facts outlive a close and are read again when stale, or once when the sidecar becomes ready with no card
     name. The memory reading is the controller's one stats reading, not kept here. Nothing is read until load(). */
  const FACTS_MAX_AGE_MS = 5 * 60 * 1000;
  const PENDING_MAX_MS = 60 * 1000; // a bridge call that never answers still gives the buttons back
  function createEngineFacts(o) {
    const now = typeof o.now === 'function' ? o.now : Date.now;
    const shell = () => (o.window && o.window.jennyShell) || {};
    const jt = resolveJt();
    let facts = { defaultModel: '', card: '', fits: [], teams: {} };
    let readAt = 0;
    let open = false;
    let lifecycleState = '';
    let signature = '';
    // D4 A: the one engine action in flight. It ends when the runtime moves, when its call fails, or at the first status
    // read after the call settled (a call that changed nothing still gives the buttons back).
    let pending = null; // { action, key, at, settledSeq }: settledSeq is the last status read begun when the call settled
    let runtimeKey = '';
    let helperAlias = '';
    const changed = () => {
      const next = JSON.stringify(facts);
      if (next !== signature) { signature = next; o.onChange(); }
    };
    // team id -> team name, for a team model's "On <team> (shared GPU)"; empty when Team is off or cannot answer.
    async function teamNames() {
      const answer = await Promise.resolve().then(() => shell().team.status()).catch(() => null);
      const names = {};
      for (const team of isObject(answer) && Array.isArray(answer.teams) ? answer.teams : []) {
        if (isObject(team) && text(team.team_id) && text(team.team_name)) names[team.team_id] = text(team.team_name);
      }
      return names;
    }
    async function read() {
      const answer = await Promise.resolve().then(() => shell().offline.getDiagnostics()).catch(() => null);
      if (!isObject(answer)) return;
      const teams = isTeamModel(lastRuntimeModel) ? await teamNames() : {};
      const card = isObject(answer.hardwareProfile) && isObject(answer.hardwareProfile.gpu) ? answer.hardwareProfile.gpu : {};
      facts = { defaultModel: text(answer.preferredLocalModel), card: text(card.name), fits: Array.isArray(answer.modelFitEstimates) ? answer.modelFitEstimates : [], teams };
      readAt = now();
      changed();
    }
    // Opening reads only what is missing or old.
    async function load() {
      open = true;
      const teamless = isTeamModel(lastRuntimeModel) && !Object.keys(facts.teams).length;
      if (facts.card && !teamless && now() - readAt <= FACTS_MAX_AGE_MS) return;
      await read();
    }
    // After every status read: the sidecar turning ready while the popover is open fills in a card name it lacked.
    function noteSnapshot(snapshot, seq) {
      helperAlias = localHelper(runtimeOf(snapshot));
      const previous = lifecycleState;
      const lifecycle = runtimeOf(snapshot).lifecycle;
      lifecycleState = text(isObject(lifecycle) ? lifecycle.state : '');
      if (open && previous && previous !== 'ready' && lifecycleState === 'ready' && !facts.card) void read();
      const key = keyOf(snapshot);
      const readAfterSettle = pending && pending.settledSeq !== null && !(seq <= pending.settledSeq);
      if (pending && (key !== pending.key || readAfterSettle || now() - pending.at > PENDING_MAX_MS)) { pending = null; o.onChange(); }
      runtimeKey = key;
    }
    function keyOf(snapshot) {
      const runtime = runtimeOf(snapshot);
      const lifecycle = isObject(runtime.lifecycle) ? runtime.lifecycle : {};
      const acquisition = isObject(lifecycle.model_acquisition) ? lifecycle.model_acquisition : {};
      const server = isObject(runtime.managed_server) ? runtime.managed_server : isObject(runtime.llama_server) ? runtime.llama_server : {};
      return [lifecycle.state, lifecycle.model_state, runtime.model, runtime.model_loaded, acquisition.stage, acquisition.started_at, server.state].join('|');
    }
    // A bridge answer of false (the shell's retry latch) or a throw is a failure: the buttons come back at once.
    function begin(action, call, failure) {
      const mine = pending = { action, key: runtimeKey, at: now(), settledSeq: null };
      o.onChange();
      Promise.resolve().then(call).then((ok) => {
        if (ok === false) throw new Error('rejected');
        mine.settledSeq = o.fetchSeq ? o.fetchSeq() : 0;
      }).catch(() => {
        if (failure) o.toast(failure);
        if (pending === mine) { pending = null; o.onChange(); }
      }).finally(() => o.refresh());
      o.refresh();
    }
    // true: an engine action, handled here (the popover stays open and shows it running); false: not one.
    function run(action) {
      const bridge = shell();
      const models = bridge.models || {};
      const callable = (owner, method) => (owner && typeof owner[method] === 'function' ? () => owner[method]() : null);
      let call;
      let failure = '';
      if (action === 'unload-llama') {
        const alias = helperAlias;
        if (!alias) return true;
        call = () => modelActions().unloadCloudLlama(bridge, alias);
        failure = jt('healthPill.engine.unloadFailed', 'Could not unload the model.');
      } else if (action === 'unload-model') {
        call = callable(models, 'unload');
        failure = jt('healthPill.engine.unloadFailed', 'Could not unload the model.');
      } else if (action === 'load-default') {
        const model = facts.defaultModel;
        call = typeof models.load === 'function' ? () => models.load(model) : null;
        failure = jt('healthPill.engine.loadFailed', 'Could not load {model}.', { model });
      } else if (action === 'retry-model') {
        // One retry is latched in the shell status controller (it answers false when the start was rejected).
        call = o.retryBackendStart || callable(bridge.backend, 'retryStart');
      } else if (/^restart-(llama-server|ninfer|strata)$/.test(action)) {
        // Crash policy: a managed server is never respawned on its own; this button and the next chat are the two recovery paths.
        call = callable({ 'restart-ninfer': bridge.ninfer, 'restart-strata': bridge.strata }[action] || bridge.llamaServer, 'restart');
      } else return false;
      if (call && !pending) begin(action, call, failure);
      return true;
    }
    return {
      load, run, noteSnapshot, drop: () => { open = false; }, facts: () => facts,
      pending: () => (pending ? pending.action : null), signature: () => signature + '|' + helperAlias + '|' + (pending ? pending.action : ''),
    };
  }

  // A turn's, a wake's or a helper's load ends in a push, no status read: name its model and, on a move, its engine (the old facet goes).
  function settledLoad(runtime, lifecycle, modelState, acquisition) {
    const model = text(acquisition?.requested_model), before = text(lifecycle.model_acquisition?.requested_model);
    const same = !before || before === model; // one cloud model after another can arrive with no loading push between
    if (modelState !== 'ready' || (same && lifecycle.model_state === 'ready' && runtime.model_loaded === true)) return {};
    const engine = text(acquisition?.engine);
    return model ? { model, model_loaded: true, ...(engine && engine !== text(runtime.engine) ? { engine, local_runtime: null } : {}) } : {};
  }

  // A settled push with no model (Unload, or a start that loads nothing) carries no model_loaded: say it, so the
  // pill never keeps the last name. A provider's, team's or scripted engine's model is not one held here.
  function settledUnload(runtime, modelState, backendStatus, phase) {
    if (phase !== 'ready' || modelState !== 'unloaded' || typeof backendStatus.model_loaded === 'boolean') return {};
    if (/^(mock|replay)$/.test(text(runtime.engine)) || isCloud(runtime) || (text(runtime.model) && isTeamModel(text(runtime.model)))) return {};
    return { model: '', model_loaded: false };
  }

  // A model is ready again: an earlier server's failure is over (the pushed status carries no server facet to replace it).
  function settledServers(runtime, modelState) {
    if (modelState !== 'ready') return {};
    const failed = (server) => isObject(server) && ['stopped', 'crashed', 'failed'].includes(text(server.state));
    return { ...(failed(runtime.managed_server) ? { managed_server: null } : {}), ...(failed(runtime.llama_server) ? { llama_server: null } : {}) };
  }

  // Row 203 C2: merge pushed backend.onStatus lifecycle fields into the pill's
  // snapshot so normal startup transitions paint without invoking getJennyStatus().
  function mergeBackendStatusSnapshot(prevSnapshot, backendStatus) {
    if (!backendStatus || typeof backendStatus !== 'object') return null;
    const phase = stringUtils.normalizeString(backendStatus.phase).toLowerCase();
    if (!phase) return null;
    const prevRuntime = isObject(prevSnapshot?.runtime) ? prevSnapshot.runtime : {};
    const prevLifecycle = isObject(prevRuntime.lifecycle) ? prevRuntime.lifecycle : {};
    const modelState = stringUtils.normalizeString(backendStatus.model_state || backendStatus.modelState).toLowerCase();
    const acquisition = backendStatus.model_acquisition || backendStatus.modelAcquisition || prevLifecycle.model_acquisition || null;
    const nextLifecycle = {
      ...prevLifecycle,
      state: phase === 'failed' ? 'error' : phase,
      phase,
      detail: stringUtils.normalizeString(backendStatus.detail) || prevLifecycle.detail || '',
      startup_ms: Number.isFinite(Number(backendStatus.startupMs)) ? Number(backendStatus.startupMs) : prevLifecycle.startup_ms,
      ...(modelState ? { model_state: modelState } : (prevLifecycle.model_state ? { model_state: prevLifecycle.model_state } : {})),
      ...(acquisition ? { model_acquisition: acquisition } : {}),
      ...(backendStatus.requested_model ? { requested_model: backendStatus.requested_model } : {}),
    };
    const snapshot = {
      ...(isObject(prevSnapshot) ? prevSnapshot : {}),
      runtime: {
        ...prevRuntime,
        lifecycle: nextLifecycle,
        ...settledLoad(prevRuntime, prevLifecycle, modelState, acquisition),
        ...settledUnload(prevRuntime, modelState, backendStatus, phase),
        ...settledServers(prevRuntime, modelState),
        ...(backendStatus.engine ? { engine: backendStatus.engine } : {}),
        ...(backendStatus.model ? { model: backendStatus.model } : {}),
        ...(typeof backendStatus.model_loaded === 'boolean' ? { model_loaded: backendStatus.model_loaded } : {}),
        ...(backendStatus.chromium_sandbox ? { chromium_sandbox: backendStatus.chromium_sandbox } : {}),
      },
    };
    const isFailure = phase === 'failed' || phase === 'error' || phase === 'model_unavailable' || modelState === 'unavailable';
    return { snapshot, isFailure };
  }

  return {
    HOST_SESSION_ID, ACTION_HIDE, TONES, safeBasename, stateLine, describeGpu, buildGpuSection, gpuSignature, createGpuFeed,
    nameSignal, describeEngine, createEngineFacts, mergeBackendStatusSnapshot,
  };
});
