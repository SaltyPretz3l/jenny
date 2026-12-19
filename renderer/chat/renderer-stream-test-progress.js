(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-tool-test-summary'), require('../inventory/action-button'));
    return;
  }
  root.rendererStreamTestProgress = factory(root.rendererToolTestSummary, root.inventoryActionButton);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (summary, actionButton) {
  'use strict';
  /* Live progress of a running test command (row 96): tool_test_progress events
     paint a bar, a counts line, the per-file grid and the failures under the
     run_command row, and its header shows the %. Like the live output tail these
     events are EPHEMERAL: this module patches the DOM directly, never the row
     model or render cache. A timeline observer repaints a row a re-render
     replaced; the tool_result render shows the finished record (from
     metadata.test_summary) and settle() removes the live block. */

  // Interrupted turns may never settle a call: keep only the newest few.
  const MAX_TRACKED_RUNS = 4;
  const KEY_SEPARATOR = '\u001f';
  const LIVE_STATUSES = new Set(['running', 'executing']);
  const SAFE_ID = /^[\w.:-]+$/;

  function normalizeId(value) {
    return String(value == null ? '' : value).trim();
  }

  function readIdentity(source) {
    const payload = source || {};
    return {
      sessionId: normalizeId(payload.sessionId || payload.session_id),
      streamId: normalizeId(payload.streamId || payload.stream_id),
      callId: normalizeId(payload.callId || payload.tool_call_id),
    };
  }

  function rowsFor(timeline, callId) {
    return [...(SAFE_ID.test(callId)
      ? timeline.querySelectorAll(`.tool-call-row--minimal[data-tool-call-id="${callId}"]`)
      : [...timeline.querySelectorAll('.tool-call-row--minimal[data-tool-call-id]')].filter((row) => row.getAttribute('data-tool-call-id') === callId))];
  }

  function findLiveRow(timeline, callId) {
    const live = rowsFor(timeline, callId).filter((row) => LIVE_STATUSES.has(row.getAttribute('data-tool-status')));
    return live[live.length - 1] || null;
  }

  // A background job's row is the run_command row that started it: it completed at once.
  function findCallRow(timeline, callId) {
    const rows = rowsFor(timeline, callId);
    return rows[rows.length - 1] || null;
  }

  const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

  /* The view main already re-bounded (background-job-progress.js), checked again
     for the shapes paint() reads: a malformed one paints nothing. */
  function backgroundData(view) {
    if (!isRecord(view) || typeof view.runner !== 'string' || !view.runner) return null;
    const grid = isRecord(view.grid) && Number.isSafeInteger(view.grid.count) && view.grid.count > 0
      && typeof view.grid.states === 'string' ? view.grid : null;
    return { ...view, percent: Number.isFinite(view.percent) ? view.percent : null, grid,
      failures: Array.isArray(view.failures) ? view.failures.filter(isRecord) : [] };
  }

  function ensureBlock(row) {
    let block = row.querySelector(':scope > .tool-test-progress[data-test-progress-state="live"]');
    if (block) return block;
    const doc = row.ownerDocument;
    block = doc.createElement('div');
    block.className = 'tool-test-progress';
    block.setAttribute('data-test-progress-state', 'live');
    block.setAttribute('data-grid-open', 'true');
    block.innerHTML = '<div data-test-progress-slot="bar"></div>'
      + '<div class="tool-test-progress-line"><span data-test-progress-slot="counts"></span><span class="tool-test-progress-links" data-test-progress-slot="links"></span></div>'
      + '<div class="tool-test-progress-grid-wrap" data-test-progress-slot="grid"></div>'
      + '<div data-test-progress-slot="fails"></div>';
    const header = row.querySelector(':scope > .tool-call-row-header');
    if (header) header.after(block);
    else row.prepend(block);
    return block;
  }

  function paintMeta(row, data) {
    const cluster = row.querySelector(':scope > .tool-call-row-header .tool-call-status-cluster');
    let meta = cluster?.querySelector('[data-test-progress-meta]') || null;
    if (data.percent == null) {
      meta?.remove();
      return;
    }
    if (!cluster) return;
    if (!meta) {
      meta = row.ownerDocument.createElement('span');
      meta.className = 'tool-call-meta';
      meta.setAttribute('data-test-progress-meta', '');
      cluster.insertBefore(meta, cluster.querySelector('.tool-call-status'));
    }
    const text = summary.percentText(data.percent);
    if (meta.textContent !== text) meta.textContent = text;
  }

  function paintBar(slot, data) {
    if (data.percent == null) {
      if (slot.firstChild) slot.textContent = '';
      return;
    }
    const failures = data.failures || [];
    const fill = slot.querySelector('.inv-progress-fill');
    if (!fill || slot.querySelectorAll('.tool-test-progress-tick').length !== failures.length) {
      slot.innerHTML = summary.barHtml(data.percent, failures);
      return;
    }
    // Keep the element so the fill's width transition runs between updates.
    fill.style.setProperty('--progress', `${Math.min(100, Math.max(0, data.percent)).toFixed(2)}%`);
    slot.firstElementChild.setAttribute('aria-valuenow', String(Math.floor(data.percent)));
  }

  function paintLinks(slot, row, data, block) {
    const outputOpen = row.getAttribute('data-expanded') === 'true';
    const key = `${data.grid ? 1 : 0}:${block.getAttribute('data-grid-open')}:${outputOpen}`;
    if (slot.getAttribute('data-painted') === key) return;
    slot.setAttribute('data-painted', key);
    slot.innerHTML = (data.grid ? summary.linkHtml('grid', summary.gridToggleLabel(block.getAttribute('data-grid-open') === 'true')) : '')
      + summary.linkHtml('output', summary.outputToggleLabel(outputOpen));
  }

  function paintGrid(slot, run) {
    const { grid, unit, total } = run.data;
    const cells = slot.querySelector('.tool-test-progress-grid');
    if (!grid) {
      if (slot.firstChild) slot.textContent = '';
      return;
    }
    // The stage is part of the key: a new stage's same-size grid must not keep old titles.
    const shape = `${unit}:${grid.group}:${Number(run.data.stage) || 0}`;
    if (!cells || cells.children.length !== grid.count || cells.getAttribute('data-px') !== String(grid.px)
      || slot.getAttribute('data-unit') !== shape) {
      slot.innerHTML = summary.gridHtml(unit, grid, total, run.labels);
      slot.setAttribute('data-unit', shape);
      slot.__states = grid.states;
      slot.__labelled = run.labels.length;
      return;
    }
    // Only the cells whose state changed are touched.
    const previous = slot.__states || '';
    const children = cells.children;
    for (let index = 0; index < grid.count; index += 1) {
      if (previous[index] !== grid.states[index]) {
        children[index].setAttribute('data-s', summary.CELL_STATES[grid.states[index]] || '');
      }
    }
    slot.__states = grid.states;
    for (let index = slot.__labelled || 0; index < Math.min(run.labels.length, grid.count); index += 1) {
      if (run.labels[index]) children[index].setAttribute('title', run.labels[index]);
    }
    slot.__labelled = run.labels.length;
  }

  function paintFails(slot, data) {
    const failures = data.failures || [];
    if (slot.getAttribute('data-painted') === String(failures.length)) return;
    slot.setAttribute('data-painted', String(failures.length));
    slot.innerHTML = summary.failuresHtml(failures);
  }

  function paint(row, run) {
    const block = ensureBlock(row);
    const slot = (name) => block.querySelector(`[data-test-progress-slot="${name}"]`);
    // The output link follows the row's expansion, which changes without a new event.
    paintLinks(slot('links'), row, run.data, block);
    const metaShown = run.data.percent == null || row.querySelector('[data-test-progress-meta]');
    // Painting mutates the timeline and re-enters the observer: skip a row that shows this version.
    if (block.getAttribute('data-painted-version') === String(run.version) && metaShown) return;
    block.setAttribute('data-painted-version', String(run.version));
    paintMeta(row, run.data);
    paintBar(slot('bar'), run.data);
    const counts = summary.countsText(run.data);
    if (slot('counts').innerHTML !== counts) slot('counts').innerHTML = counts;
    paintGrid(slot('grid'), run);
    paintFails(slot('fails'), run.data);
  }

  // This module's own paint (the block, its slots, the header %) must not re-enter the observer.
  const OWN_NODES = '.tool-test-progress, [data-test-progress-meta]';
  function isOwnMutation(record) {
    if (record.target?.closest?.(OWN_NODES)) return true;
    return record.type === 'childList' && !record.removedNodes.length && [...record.addedNodes].every((node) => node.matches?.(OWN_NODES));
  }

  function removeLive(row) {
    row.querySelector(':scope > .tool-test-progress[data-test-progress-state="live"]')?.remove();
    row.querySelector('[data-test-progress-meta]')?.remove();
  }

  function createToolTestProgress(options = {}) {
    const { getChatTimeline = () => null, maxTrackedRuns = MAX_TRACKED_RUNS } = options;
    // key (session + stream + call id) -> latest progress of that run.
    const runs = new Map();
    let observer = null;
    let observedTimeline = null;
    let frame = 0;
    let disposed = false;
    let paintVersion = 0;
    // 2026-12-14 F3: jobId -> a live background test job of the visible chat
    // (backgroundJobs.onChanged), painted on the row anchored by its call id.
    const jobs = new Map();
    let stopWatching = null;
    let jobVisible = () => true;

    function disconnectObserver() {
      if (!observer) return;
      observer.disconnect();
      observer = null;
      observedTimeline = null;
    }

    function reconcile() {
      frame = 0;
      const timeline = getChatTimeline();
      if ((!runs.size && !jobs.size) || !timeline || typeof timeline.querySelectorAll !== 'function') return;
      const byCall = new Map();
      for (const run of runs.values()) byCall.set(run.callId, run);
      for (const run of byCall.values()) {
        // The row is remembered: an event costs a timeline-wide query only after a re-render or status flip.
        if (!run.row?.isConnected || !LIVE_STATUSES.has(run.row.getAttribute('data-tool-status'))) run.row = findLiveRow(timeline, run.callId);
        if (run.row) paint(run.row, run);
      }
      for (const job of jobs.values()) {
        // A foreground run keeps priority on its own row; another chat's job waits until its chat is shown
        // (the timeline observer runs this again when that chat's rows arrive).
        if (byCall.has(job.callId) || jobVisible(job.sessionId) !== true) continue;
        if (!job.row?.isConnected) job.row = findCallRow(timeline, job.callId);
        try { if (job.row) paint(job.row, job); } catch (_error) { /* ephemeral UI only */ }
      }
    }

    // One paint per frame however fast events arrive.
    function schedule() {
      const win = getChatTimeline()?.ownerDocument?.defaultView;
      if (frame) return;
      if (win && typeof win.requestAnimationFrame === 'function') frame = win.requestAnimationFrame(reconcile);
      else reconcile();
    }

    function ensureObserver() {
      const timeline = getChatTimeline();
      if (observer && observedTimeline === timeline) return;
      disconnectObserver();
      const MutationObserverImpl = timeline?.ownerDocument?.defaultView?.MutationObserver;
      if (!timeline || typeof MutationObserverImpl !== 'function') return;
      // A re-rendered row (new nodes) or a row whose status flipped needs its block back.
      observer = new MutationObserverImpl((records) => {
        if (records.some((record) => (record.addedNodes.length || record.type === 'attributes') && !isOwnMutation(record))) schedule();
      });
      observedTimeline = timeline;
      observer.observe(timeline, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-tool-status', 'data-expanded'] });
    }

    function apply(payload) {
      if (disposed || !payload || payload.type !== 'tool_test_progress') return false;
      const identity = readIdentity(payload);
      if (!identity.callId) return false;
      const key = [identity.sessionId, identity.streamId, identity.callId].join(KEY_SEPARATOR);
      // A newer stream of the same session supersedes an older run with a reused call id.
      for (const [otherKey, other] of [...runs]) {
        if (otherKey !== key && other.sessionId === identity.sessionId && other.callId === identity.callId) runs.delete(otherKey);
      }
      const previous = runs.get(key);
      // Batches leave the sidecar from several threads: an older one must not paint over a newer one.
      if (previous && (Number(payload.sequence) || 0) < (Number(previous.data.sequence) || 0)) return false;
      // A multi-stage command (run_ci.py, test:affected) moved on: drop the old stage's grid labels.
      const sameStage = previous && (Number(previous.data.stage) || 0) === (Number(payload.stage) || 0);
      const labels = sameStage ? previous.labels : [];
      // The hosted browser wire (server/backend-events.js) is snake_case; the desktop event is camelCase.
      const data = { ...payload, totalUnit: payload.totalUnit ?? payload.total_unit, elapsedMs: payload.elapsedMs ?? payload.elapsed_ms,
        etaMs: payload.etaMs ?? payload.eta_ms, labelsFrom: payload.labelsFrom ?? payload.labels_from };
      if (Array.isArray(data.labels) && Number.isSafeInteger(data.labelsFrom)) {
        data.labels.forEach((label, offset) => { labels[data.labelsFrom + offset] = String(label || ''); });
      }
      runs.delete(key);
      runs.set(key, { ...identity, version: paintVersion += 1, data, labels, row: previous ? previous.row : null });
      while (runs.size > maxTrackedRuns) runs.delete(runs.keys().next().value);
      ensureObserver();
      schedule();
      return true;
    }

    function dropWhere(match) {
      const timeline = getChatTimeline();
      for (const [key, run] of [...runs]) {
        if (!match(run)) continue;
        runs.delete(key);
        const row = timeline && typeof timeline.querySelectorAll === 'function'
          ? [...timeline.querySelectorAll('.tool-call-row--minimal[data-tool-call-id]')].filter((node) => node.getAttribute('data-tool-call-id') === run.callId)
          : [];
        row.forEach(removeLive);
      }
      if (!runs.size && !jobs.size) disconnectObserver();
    }

    function removeJobBlock(job) {
      const timeline = getChatTimeline();
      if (!timeline || typeof timeline.querySelectorAll !== 'function'
        || [...runs.values()].some((run) => run.callId === job.callId)) return;
      rowsFor(timeline, job.callId).forEach(removeLive);
    }

    /* One backgroundJobs.onChanged payload ({ jobs }): every live job with a
       `progress.view` and a call id is kept, and painted while its chat is the
       visible one; a job that left the payload or the live set takes its block with it. */
    function applyBackgroundJobs(snapshot) {
      if (disposed) return false;
      const next = new Map();
      for (const job of (Array.isArray(snapshot?.jobs) ? snapshot.jobs : [])) {
        const jobId = normalizeId(job?.jobId);
        const callId = normalizeId(job?.toolCallId);
        const data = backgroundData(job?.progress?.view);
        if (!jobId || !callId || !data) continue;
        const sessionId = normalizeId(job.sessionId);
        const previous = jobs.get(jobId);
        const key = JSON.stringify(data);
        const same = previous && previous.callId === callId && previous.sessionId === sessionId && previous.key === key;
        next.set(jobId, same ? previous : { callId, sessionId, data, key, labels: [], version: paintVersion += 1,
          row: previous?.callId === callId ? previous.row : null });
      }
      for (const [jobId, job] of jobs) if (next.get(jobId)?.callId !== job.callId) removeJobBlock(job);
      jobs.clear();
      next.forEach((job, jobId) => jobs.set(jobId, job));
      if (!jobs.size) {
        if (!runs.size) disconnectObserver();
        return false;
      }
      ensureObserver();
      schedule();
      return true;
    }

    // Subscribes to the background-jobs bridge push (window.jennyShell.backgroundJobs); dispose() unsubscribes.
    function watchBackgroundJobs(bridge, isVisibleSession) {
      if (disposed || stopWatching || typeof bridge?.onChanged !== 'function') return false;
      if (typeof isVisibleSession === 'function') jobVisible = isVisibleSession;
      const onSnapshot = (snapshot) => {
        try { applyBackgroundJobs(snapshot); } catch (_error) { /* ephemeral UI only */ }
      };
      const stop = bridge.onChanged(onSnapshot);
      stopWatching = typeof stop === 'function' ? stop : () => {};
      // A run already going when the chat loads sends no event until its progress moves.
      Promise.resolve().then(() => bridge.getState?.()).then((snapshot) => {
        if (snapshot && !disposed) onSnapshot(snapshot);
      }, () => {});
      return true;
    }

    function settle(identity) {
      const parsed = readIdentity(identity !== null && typeof identity === 'object' ? identity : { callId: identity });
      dropWhere((run) => run.callId === parsed.callId && (!parsed.streamId || run.streamId === parsed.streamId));
    }

    function settleStream(streamId) {
      const normalized = normalizeId(streamId);
      dropWhere((run) => run.streamId === normalized);
    }

    function dispose() {
      disposed = true;
      runs.clear();
      jobs.clear();
      disconnectObserver();
      try { stopWatching?.(); } catch (_error) { /* the bridge is going away too */ }
      stopWatching = null;
    }

    return { apply, applyBackgroundJobs, watchBackgroundJobs, settle, settleStream, dispose };
  }

  /* Inline Stop control for long-running foreground commands (row 259):
     watches backgroundJobs.onChanged for promoted foreground:true jobs (>= 4 s)
     and patches an inventoryActionButton Stop control onto the matching live
     tool row header without touching the row-model render cache. */
  function createForegroundCommandStop(options = {}) {
    const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t)
      || globalThis.jennyI18nFallback
      || function (k, d, p) {
        return p ? String(d).replace(/\{(\w+)\}/g, (m, n) => (Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m)) : d;
      };
    const getChatTimeline = typeof options.getChatTimeline === 'function' ? options.getChatTimeline : () => null;
    const renderButton = typeof options.actionButton === 'function' ? options.actionButton : (actionButton || globalThis.inventoryActionButton);
    const SLOT_ATTR = 'data-fg-stop-slot';
    const JOB_ATTR = 'data-fg-stop-job';
    const active = new Map();
    let bridgeRef = null;
    let isVisibleSession = () => true;
    let stopWatching = null;
    let observer = null;
    let observedTimeline = null;
    let pendingFrame = null;
    let painting = false;
    let disposed = false;

    function cancelScheduledPaint() {
      if (!pendingFrame) return;
      const { id, cancel } = pendingFrame;
      pendingFrame = null;
      cancel(id);
    }

    function disconnectObserver() { if (observer) { observer.disconnect(); observer = null; } observedTimeline = null; }

    function findLiveToolRows(timeline, callId) {
      if (!timeline || typeof timeline.querySelectorAll !== 'function' || !callId) return [];
      const selector = SAFE_ID.test(callId)
        ? `.tool-call-row--minimal[data-tool-call-id="${callId}"], .tool-call-block[data-call-id="${callId}"]`
        : '.tool-call-row--minimal[data-tool-call-id], .tool-call-block[data-call-id]';
      return [...timeline.querySelectorAll(selector)].filter((row) => {
        const id = row.getAttribute('data-tool-call-id') || row.getAttribute('data-call-id');
        if (id !== callId) return false;
        const status = row.getAttribute('data-tool-status') || row.getAttribute('data-status') || '';
        return !status || LIVE_STATUSES.has(status);
      });
    }

    function removeSlotForCall(callId) {
      const timeline = getChatTimeline();
      if (!timeline || typeof timeline.querySelectorAll !== 'function') return;
      for (const slot of timeline.querySelectorAll(`[${SLOT_ATTR}]`)) {
        if (!callId || slot.getAttribute(SLOT_ATTR) === callId) slot.remove();
      }
    }

    function mountOnRow(row, entry) {
      const host = row.querySelector(':scope > .tool-call-row-header .tool-call-status-cluster')
        || row.querySelector(':scope > .tool-call-header')
        || null;
      if (!host || typeof renderButton !== 'function') return;
      let slot = host.querySelector(`[${SLOT_ATTR}]`);
      if (!slot) {
        slot = row.ownerDocument.createElement('span');
        slot.className = 'tool-call-fg-stop-slot';
        slot.setAttribute(SLOT_ATTR, entry.callId);
        host.appendChild(slot);
      }
      const nextState = `${entry.jobId}:${entry.stopping ? '1' : '0'}`;
      if (slot.getAttribute('data-fg-stop-state') === nextState) return;
      slot.setAttribute('data-fg-stop-state', nextState);
      const stopping = entry.stopping === true;
      slot.innerHTML = renderButton({
        plain: true,
        className: 'session-rail-job-stop tool-call-fg-stop',
        label: stopping ? jt('backgroundTasks.status.stopping', 'Stopping…') : jt('chat.backgroundJobs.stop', 'Stop'),
        ariaLabel: jt('chat.backgroundJobs.stopAriaLabel', 'Stop background job: {command}', { command: entry.command }),
        title: jt('chat.backgroundJobs.stopTitle', 'Stop this background job'),
        disabled: stopping,
        dataset: { 'fg-stop-job': entry.jobId },
      });
      const btn = slot.querySelector(`[${JOB_ATTR}]`);
      if (btn && !stopping) {
        btn.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (disposed || !bridgeRef || typeof bridgeRef.kill !== 'function') return;
          const live = active.get(entry.callId);
          if (!live || live.stopping) return;
          live.stopping = true;
          paintAll();
          Promise.resolve(bridgeRef.kill(live.jobId)).then((result) => {
            if (!disposed && result && result.ok === false && active.has(entry.callId)) {
              active.get(entry.callId).stopping = false;
              paintAll();
            }
          }, () => {
            if (!disposed && active.has(entry.callId)) {
              active.get(entry.callId).stopping = false;
              paintAll();
            }
          });
        });
      }
    }

    function paintAll() {
      const timeline = getChatTimeline();
      if (!timeline || painting) return;
      painting = true;
      try {
        const activeIds = new Set();
        for (const entry of active.values()) {
          if (!isVisibleSession(entry.sessionId)) continue;
          activeIds.add(entry.callId);
          for (const row of findLiveToolRows(timeline, entry.callId)) mountOnRow(row, entry);
        }
        if (typeof timeline.querySelectorAll === 'function') {
          for (const slot of timeline.querySelectorAll(`[${SLOT_ATTR}]`)) {
            if (!activeIds.has(slot.getAttribute(SLOT_ATTR))) slot.remove();
          }
        }
      } finally {
        painting = false;
      }
    }

    function schedulePaint() {
      if (disposed || pendingFrame) return;
      const view = getChatTimeline()?.ownerDocument?.defaultView;
      if (view && typeof view.requestAnimationFrame === 'function') {
        const entry = {
          id: null,
          cancel: (fid) => { if (typeof view.cancelAnimationFrame === 'function') view.cancelAnimationFrame(fid); },
        };
        pendingFrame = entry;
        entry.id = view.requestAnimationFrame(() => {
          if (pendingFrame !== entry) return;
          pendingFrame = null;
          if (!disposed && active.size) paintAll();
        });
        return;
      }
      if (active.size) paintAll();
    }

    function ensureObserver() {
      const timeline = getChatTimeline();
      const ObserverCtor = timeline?.ownerDocument?.defaultView?.MutationObserver || globalThis.MutationObserver;
      if (!timeline || typeof ObserverCtor !== 'function') return;
      if (observer && observedTimeline === timeline) return;
      disconnectObserver();
      observedTimeline = timeline;
      observer = new ObserverCtor(() => {
        if (!disposed && !painting && active.size) schedulePaint();
      });
      observer.observe(timeline, { childList: true, subtree: true });
    }

    function applySnapshot(snapshot) {
      if (disposed) return false;
      const next = new Map();
      for (const job of (Array.isArray(snapshot?.jobs) ? snapshot.jobs : [])) {
        if (!job || job.foreground !== true) continue;
        const state = String(job.state || '');
        if (state !== 'running' && state !== 'killing') continue;
        const jobId = normalizeId(job.jobId);
        const callId = normalizeId(job.toolCallId);
        const sessionId = normalizeId(job.sessionId);
        if (jobId && callId && sessionId) {
          next.set(callId, { jobId, callId, sessionId, command: String(job.command || '').trim() || jt('chat.backgroundJobs.backgroundJob', 'background job'), stopping: !job.stopRetryable && (state === 'killing' || job.stopRequested === true) });
        }
      }
      for (const callId of [...active.keys()]) if (!next.has(callId)) removeSlotForCall(callId);
      active.clear();
      next.forEach((entry, callId) => active.set(callId, entry));
      if (!active.size) { cancelScheduledPaint(); disconnectObserver(); return false; }
      ensureObserver();
      paintAll();
      return true;
    }

    function watchBackgroundJobs(bridge, visibleFn) {
      if (disposed || stopWatching || typeof bridge?.onChanged !== 'function') return false;
      bridgeRef = bridge;
      if (typeof visibleFn === 'function') isVisibleSession = visibleFn;
      const onSnapshot = (snapshot) => {
        try { applySnapshot(snapshot); } catch (_error) { /* ephemeral UI only */ }
      };
      const stop = bridge.onChanged(onSnapshot);
      stopWatching = typeof stop === 'function' ? stop : () => {};
      Promise.resolve().then(() => bridge.getState?.()).then((snapshot) => {
        if (snapshot && !disposed) onSnapshot(snapshot);
      }, () => {});
      return true;
    }

    function dispose() {
      disposed = true;
      try { stopWatching?.(); } catch (_error) { /* ignore */ }
      stopWatching = null;
      cancelScheduledPaint();
      disconnectObserver();
      removeSlotForCall('');
      active.clear();
      bridgeRef = null;
    }

    return { applySnapshot, watchBackgroundJobs, dispose };
  }

  return { createToolTestProgress, createForegroundCommandStop };
});
