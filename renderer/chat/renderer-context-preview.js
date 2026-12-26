/* Shared next-send projection and refresh subscriptions. No prompt contents leave the service.

   Row 63: the composer context ring and the Session summary rail read ONE next-send estimate
   (the sidecar `context.preview`), so they cannot disagree. The rail publishes the preview its
   summary carries, the composer's feed publishes the one it asks for when a chat's inputs
   change, and the ring's glance (a docked pane) reads the shared one; every surface renders
   the same projection and the same bar from here. Row 206 C25: 100% is the model's whole window (`capacity_tokens`) on every
   surface; the auto-compact point (`compact_at_tokens`) is only the mark on the bar. The table
   itself is renderer-context-table.js (lazy), looked up at call time through contextTable(). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-context-usage-model'));
    return;
  }
  root.rendererContextPreview = factory(root.rendererContextUsageModel);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (usage) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const MAX_SESSIONS = 32;
  const REFRESH_MIN_INTERVAL_MS = 1500;
  // The nested breakdown's used categories (breakdown_detail version 1), in the table's order.
  const COMPACT_REASONS = Object.freeze(['setting', 'cost_cap', 'reply_reserve']);
  const DETAIL_KEYS = Object.freeze(['messages', 'system_tools', 'mcp_tools', 'system_prompt', 'instructions', 'memory', 'skills']);
  const canRequire = typeof module === 'object' && module.exports && typeof require === 'function';
  // The Context table (lazy). A global set to null stands for "not loaded" (tests); the app's lazy list sets the real one.
  const contextTable = () => ('rendererContextTable' in globalThis ? globalThis.rendererContextTable : (canRequire ? require('./renderer-context-table') : null)) || null;

  function markStale(summary, sectionKeys) {
    if (!summary || typeof summary !== 'object') return summary;
    const next = { ...summary };
    sectionKeys.forEach((key) => {
      if (next[key]?.state === 'available') next[key] = { ...next[key], state: 'stale' };
    });
    return next;
  }

  /* The draft's tokens join the used total and are carried apart as `draft_tokens` ("Since last update"); the
     breakdowns keep what the last count measured. */
  function withDraft(preview, text, attachments) {
    if (!preview?.breakdown || !Number.isSafeInteger(preview.used_tokens)) return preview;
    const draftTokens = usage.estimateTextTokens(text) + usage.estimateAttachmentTokens(attachments, preview.image_token_limit);
    const used = preview.used_tokens + draftTokens;
    return { ...preview, used_tokens: used, draft_tokens: draftTokens,
      available_tokens: preview.capacity_tokens == null ? null : Math.max(0, preview.capacity_tokens - used) };
  }

  function bindRefresh({ pane, win, listen, syncSession, scheduleFetch, paint, visible, options, getSessionId }) {
    const draftSelector = '[data-chat-node="chatInput"], #chatInput';
    let inputsKey = options.getSummaryKey?.() ?? null; // mount already fetched for these inputs
    let paintedDraft;
    const paintDraft = () => { paintedDraft = pane.querySelector?.(draftSelector)?.value; paint(); };
    listen(pane, 'composer-state-rendered', () => {
      const changed = syncSession();
      const next = options.getSummaryKey?.() ?? null;
      if (!changed && next !== inputsKey) scheduleFetch();
      inputsKey = next;
      paintDraft();
    });
    listen(win, 'focus', scheduleFetch);
    // A keystroke already painted by composer-state-rendered is not painted twice; a rail nobody sees paints none
    // (typing changes nothing its icon shows: the ring's own estimate reaches it through subscribe below).
    listen(pane, 'input', (event) => {
      if (visible() && event.target.matches?.(draftSelector) && event.target.value !== paintedDraft) paintDraft();
    });
    // External prompt/instruction edits have no renderer event. Resync first: a
    // rail that missed the switch event would poll a stale session (syncSession fetches on a change).
    const timer = options.refreshIntervalMs > 0 ? win.setInterval(() => {
      if (!visible() || pane.ownerDocument.visibilityState === 'hidden') return;
      if (!syncSession()) scheduleFetch();
    }, options.refreshIntervalMs) : null;
    // An estimate the ring's feed fetched repaints the rail too (one frame, coalesced).
    let frame = 0;
    const unsubscribe = subscribe((sessionId) => {
      if (frame || sessionId !== sessionKey(getSessionId?.())) return;
      frame = win.requestAnimationFrame(() => { frame = 0; paint(); });
    });
    return () => { unsubscribe(); if (frame) win.cancelAnimationFrame(frame); if (timer) win.clearInterval(timer); };
  }

  // ── Projection ─────────────────────────────────────────────────────────
  function count(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function positive(value) {
    const n = count(value);
    return n !== null && n > 0 ? n : null;
  }

  const itemId = (value) => (typeof value === 'string' && value ? value : (Number.isSafeInteger(value) ? String(value) : ''));
  function detailItems(list) {
    return (Array.isArray(list) ? list : []).filter((item) => item && itemId(item.id) && count(item.tokens) !== null)
      .map((item) => ({ id: itemId(item.id), name: typeof item.name === 'string' ? item.name : '', tokens: item.tokens }));
  }

  /* breakdown_detail version 1, checked: the known categories in DETAIL_KEYS order (each with its items or null) and
     the tools not loaded yet. Anything else reads as no detail. Names and ids stay untrusted text. */
  const checkedDetails = new WeakMap();
  function detailOf(raw) {
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.categories)) return null;
    if (!checkedDetails.has(raw)) checkedDetails.set(raw, checkDetail(raw));
    return checkedDetails.get(raw);
  }
  function checkDetail(raw) {
    const byKey = new Map(raw.categories.filter((entry) => entry && DETAIL_KEYS.includes(entry.key) && count(entry.tokens) !== null).map((entry) => [entry.key, entry]));
    const categories = DETAIL_KEYS.filter((key) => byKey.has(key))
      .map((key) => ({ key, tokens: byKey.get(key).tokens, items: Array.isArray(byKey.get(key).items) ? detailItems(byKey.get(key).items) : null }));
    const later = raw.not_loaded_tools;
    return { categories, notLoaded: { tokens: count(later?.tokens) || 0, items: detailItems(later?.items) } };
  }

  /* `{used, capacity, compactAt, compactReason, detail, ratio, model, draft, estimated, sampledAt}`: capacity is the window
     (row 206: 100% is the whole window); compactAt is only the mark (where a new turn compacts, row 230), and one at or
     past the window means none applies. compactReason names what set it: 'setting', 'cost_cap', 'reply_reserve' or ''.
     ratio is the saved auto-compact ratio, draft the tokens typed since the count. Unknown stays null. */
  function project(data) {
    const used = count(data?.used_tokens);
    const capacity = positive(data?.capacity_tokens);
    let compactAt = positive(data?.compact_at_tokens);
    if (compactAt !== null && capacity !== null && compactAt >= capacity) compactAt = null;
    const compactReason = compactAt !== null && COMPACT_REASONS.includes(data?.compact_at_reason) ? data.compact_at_reason : '';
    const ratio = typeof data?.auto_compact_ratio === 'number' && data.auto_compact_ratio > 0 && data.auto_compact_ratio <= 1 ? data.auto_compact_ratio : null;
    // model: the id the sidecar keys that ratio by (the loaded model), or '' from an older sidecar.
    return { used, capacity, compactAt, compactReason, detail: detailOf(data?.breakdown_detail), ratio,
      model: ratio !== null && typeof data?.auto_compact_model === 'string' ? data.auto_compact_model.trim().slice(0, 200) : '',
      draft: count(data?.draft_tokens) || 0, estimated: data?.measurement !== 'actual', sampledAt: typeof data?.sampled_at === 'string' ? data.sampled_at : '' };
  }

  /* The projection while a reply runs, on the ring's live count: what the turn has added since the last breakdown reads as
     "Since last update". The text being typed is not in the running request, so it is left out. The breakdown is an
     estimate and may read a little high; a count well under it means the turn compacted, and its categories are gone. */
  const COMPACTED_UNDER = 0.9;
  function withLive(projection, live) {
    if (!(live > 0) || projection.used === null) return projection;
    const base = projection.used - Math.min(projection.draft, projection.used);
    if (live < base * COMPACTED_UNDER) return { ...projection, used: live, draft: 0, detail: null };
    return { ...projection, used: live, draft: Math.max(live - base, 0) };
  }

  /* One percent rule for every context surface: '' when unknown, '<1%' under one percent,
     capped at 100%. */
  function formatPercent(used, target) {
    const limit = Number(target || 0);
    const value = Number(used || 0);
    if (!(limit > 0) || !(value >= 0)) return '';
    const raw = (value / limit) * 100;
    if (!Number.isFinite(raw) || raw < 0) return '';
    if (raw > 0 && raw < 1) return '<1%';
    return Math.min(100, Math.round(raw)) + '%';
  }

  function formatTokens(value) {
    const n = count(value);
    if (n === null) return '';
    if (n < 1000) return String(n);
    const unit = n >= 1000000 ? 1000000 : 1000;
    const scaled = n / unit;
    return `${scaled.toFixed(scaled >= 100 ? 0 : 1).replace(/\.0$/, '')}${unit === 1000000 ? 'M' : 'k'}`;
  }

  /* The amount under the percent, shared by the Session column and the ring's glance: "about 20.5k / 32k" (an
     estimate says "about"; no window, the used count alone). */
  function describeLine(projection) {
    const p = projection || {};
    if (p.used === null || p.used === undefined) return '';
    const amount = p.capacity ? `${formatTokens(p.used)} / ${formatTokens(p.capacity)}` : formatTokens(p.used);
    return p.estimated === false ? amount : jt('chat.contextUsage.aboutAmount', 'about {amount}', { amount });
  }

  /* The window bar: a fill per used category and one for the draft (one "used" fill without the nested breakdown),
     and the mark at the real auto-compact point, as percents of the window. Hidden from assistive tech: the numbers
     are in text beside it. No window, no bar. */
  function barHtml(projection) {
    const p = projection || {};
    if (!p.capacity) return '';
    const width = (tokens) => Math.min(100, Math.max(0, tokens / p.capacity * 100)).toFixed(2);
    const fill = (key, tokens) => (tokens > 0 ? `<span data-context-category="${key}" style="flex-basis:${width(tokens)}%"></span>` : '');
    const fills = p.detail
      ? p.detail.categories.map((entry) => fill(entry.key, entry.tokens)).join('') + fill('draft', p.draft || 0)
      : fill('used', p.used || 0);
    const marker = p.compactAt ? `<span class="session-context-marker" style="inset-inline-start:${width(p.compactAt)}%"></span>` : '';
    return `<div class="session-context-meter" data-row-key="meter" aria-hidden="true"><div class="session-context-bar">${fills}</div>${marker}</div>`;
  }

  // ── Per-session store ──────────────────────────────────────────────────
  const entries = new Map(); // sessionId -> { data, at }
  const listeners = new Set();
  const inFlight = new Map(); // sessionId -> promise

  function sessionKey(sessionId) {
    return String(sessionId || '').trim();
  }

  function isEstimate(data) {
    return Boolean(data && typeof data === 'object' && (data.status === undefined || data.status === 'estimated')
      && Number.isSafeInteger(data.used_tokens) && data.used_tokens > 0 && data.breakdown && typeof data.breakdown === 'object');
  }

  function sameEstimate(a, b) {
    return a.used_tokens === b.used_tokens && a.capacity_tokens === b.capacity_tokens
      && a.compact_at_tokens === b.compact_at_tokens && a.compact_at_reason === b.compact_at_reason && a.auto_compact_ratio === b.auto_compact_ratio
      && JSON.stringify(a.breakdown) === JSON.stringify(b.breakdown) && JSON.stringify(a.breakdown_detail) === JSON.stringify(b.breakdown_detail);
  }

  /* Keep the latest next-send estimate for a chat. Listeners hear only real changes. */
  function remember(sessionId, data, now = Date.now()) {
    const key = sessionKey(sessionId);
    if (!key || !isEstimate(data)) return false;
    const previous = entries.get(key);
    const sampled = Date.parse(data.sampled_at || '');
    const at = Number.isFinite(sampled) ? sampled : now;
    if (previous && previous.at > at) return false; // an older answer never replaces a newer one
    entries.delete(key);
    entries.set(key, { data, at });
    while (entries.size > MAX_SESSIONS) entries.delete(entries.keys().next().value);
    if (previous && sameEstimate(previous.data, data)) return false;
    listeners.forEach((listener) => { try { listener(key); } catch (_error) { /* a listener never blocks the others */ } });
    return true;
  }

  function latest(sessionId) {
    return entries.get(sessionKey(sessionId)) || null;
  }

  function forget(sessionId) {
    entries.delete(sessionKey(sessionId));
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /* Ask for a fresh estimate (`request(sessionId)` resolves to the next-turn context summary).
     Calls for one chat share a flight, and one answered within the last moment is reused. */
  function refresh(sessionId, request, options = {}) {
    const key = sessionKey(sessionId);
    if (!key || typeof request !== 'function') return Promise.resolve(null);
    if (inFlight.has(key)) {
      return options.force ? inFlight.get(key).then(() => refresh(key, request, options)) : inFlight.get(key);
    }
    const now = typeof options.now === 'function' ? options.now() : Date.now();
    const current = entries.get(key);
    if (!options.force && current && now - current.at < REFRESH_MIN_INTERVAL_MS) return Promise.resolve(current);
    const flight = Promise.resolve()
      .then(() => request(key))
      .then((summary) => {
        const data = summary?.preview;
        if (data?.status === 'estimated') remember(key, data, now);
        return entries.get(key) || null;
      })
      .catch(() => null)
      .finally(() => { if (inFlight.get(key) === flight) inFlight.delete(key); });
    inFlight.set(key, flight);
    return flight;
  }

  /* The composer ring's feed: repaint when this chat's estimate changes or the draft moves,
     and refresh the estimate when the chat's inputs change outside a reply. The rail does its
     own fetching; whichever answers first serves both. */
  function bindComposerFeed({ win, doc, getSessionId, getInputsKey, isTurnActive, request, paint, delayMs = 250 }) {
    let frame = 0;
    let timer = 0;
    let lastKey = null;
    const schedulePaint = () => {
      if (frame) return;
      frame = win.requestAnimationFrame(() => { frame = 0; paint(); });
    };
    const unsubscribe = subscribe((sessionId) => { if (sessionId === sessionKey(getSessionId())) schedulePaint(); });
    const onInput = (event) => {
      if (event.target?.matches?.('[data-chat-node="chatInput"], #chatInput')) schedulePaint();
    };
    doc.addEventListener('input', onInput);
    function sync() {
      const key = getInputsKey();
      if (key === lastKey || isTurnActive()) return;
      lastKey = key;
      if (timer) win.clearTimeout(timer);
      timer = win.setTimeout(() => {
        timer = 0;
        const sessionId = sessionKey(getSessionId());
        if (sessionId && !isTurnActive()) void refresh(sessionId, request, { force: true });
      }, delayMs);
    }
    return {
      sync,
      dispose() {
        unsubscribe();
        doc.removeEventListener('input', onInput);
        if (frame) win.cancelAnimationFrame(frame);
        if (timer) win.clearTimeout(timer);
      },
    };
  }

  function resetForTests() {
    entries.clear();
    listeners.clear();
    inFlight.clear();
  }

  return {
    withDraft, bindRefresh, markStale, contextTable,
    project, withLive, formatPercent, formatTokens, describeLine, barHtml,
    remember, latest, forget, subscribe, refresh, bindComposerFeed, resetForTests,
  };
});
