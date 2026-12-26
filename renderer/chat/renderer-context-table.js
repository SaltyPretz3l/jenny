/* renderer/chat/renderer-context-table.js - the Context table (UMD, lazy).

   Row 206 C25 (spec 3.7). The Chat workbench's script list loads it; renderer-context-preview.js's contextTable()
   finds it at call time, and the Session column draws the percent and the bar without it.

   - tableModel(projection, ui)      one row per category with tokens in it (its items, with tokens and percent of the window),
                                     then "Since last update", "Auto-compact buffer" and "Free space", and the tools not
                                     loaded yet. The used rows add up to the used total; used, buffer and free to the
                                     window. Without the nested breakdown no category row is drawn.
   - autoCompactModel(projection, ui) the "Auto-compact at [85%]" choice: 70 to 90, a saved value off that list as a
                                     sixth, and the real point when the model summarizes earlier than the setting.
   - sessionBodyHtml(row)            the Session column's open Context section (the model's `context` row): the head, the bar,
                                     the past-the-point line, the auto-compact line with Compact now, the real point, the
                                     table, the spend block and the footer (row 230).
   - createTableUi(options)          one mounted column's state and its delegated clicks: the open rows (kept across
                                     repaints, not persisted), the choice's menu and its call to the model tuning
                                     bridge, the memory titles (read when Memory opens, for the ids in the preview), and the
                                     reads the spend block and the live footer need (this chat's estimated spend, the credit
                                     left, the live reading).

   Every name, id and title is untrusted text and is escaped. Copy goes through jt(). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('./renderer-context-preview'), require('../shared/log-view-utils'));
    return;
  }
  root.rendererContextTable = factory(root.stringUtils, root.inventoryActionButton, root.rendererContextPreview, root.logViewUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButtonRef, preview, logView) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = stringUtils.escapeHtml;
  const canRequire = typeof module === 'object' && module.exports && typeof require === 'function';
  // The ring's usage module (lazy, looked up at call time): the spend block's words and the live reading.
  const usageUtils = () => ('rendererContextUsageUtils' in globalThis ? globalThis.rendererContextUsageUtils : (canRequire ? require('./renderer-context-usage-utils') : null)) || null;
  const button = (options) => (actionButtonRef || globalThis.inventoryActionButton)(options);
  const CHOICES = Object.freeze([70, 75, 80, 85, 90]);
  const MAX_TITLE_CHARS = 200;
  const API_MODEL_PREFIX = 'api-provider/'; // only an API-key chat asks for a spend figure (as the ring does)
  const CHEVRON = '<span class="session-context-chevron inv-disclosure-chevron" aria-hidden="true"></span>';
  const CARET = '<span class="session-context-caret inv-disclosure-chevron inv-disclosure-chevron--trailing" aria-hidden="true"></span>';
  const SEP = ' · ';

  function label(key) {
    switch (key) {
      case 'messages': return jt('chat.messages.review.eyebrow', 'Messages');
      case 'system_tools': return jt('chat.sessionRail.context.systemTools', 'System tools');
      case 'mcp_tools': return jt('chat.sessionRail.context.mcpTools', 'MCP tools');
      case 'system_prompt': return jt('chat.sessionRail.context.systemPrompt', 'System prompt');
      case 'instructions': return jt('sessionRail.scope.instructions', 'Instructions');
      case 'memory': return jt('sessionRail.memory', 'Memory');
      case 'skills': return jt('composer.slash.skills', 'Skills');
      case 'draft': return jt('chat.sessionRail.context.sinceUpdate', 'Since last update');
      case 'buffer': return jt('chat.sessionRail.context.buffer', 'Auto-compact buffer');
      case 'free': return jt('chat.sessionRail.context.free', 'Free space');
      default: return jt('chat.sessionRail.context.notLoaded', 'Tools not loaded yet');
    }
  }

  // One decimal of the window; a share under 0.1% reads "<0.1%"; no window, a dash.
  function share(tokens, capacity) {
    if (!capacity || tokens === null) return '—';
    const raw = tokens / capacity * 100;
    return raw > 0 && raw < 0.1 ? '<0.1%' : `${raw.toFixed(1)}%`;
  }

  function memoryLabel(id, known) {
    const title = typeof known?.[id] === 'string' ? known[id].trim() : '';
    return title || jt('chat.sessionRail.context.memoryUntitled', 'Memory {id}', { id: id.slice(0, 8) });
  }

  function tableModel(projection, ui) {
    const p = projection || {};
    const capacity = p.capacity || null;
    const used = p.used ?? null;
    const known = ui?.titles || {};
    const itemRows = (key, items) => items.map((item) => ({ id: item.id, label: key === 'memory' ? memoryLabel(item.id, known) : (item.name || item.id),
      tokens: item.tokens, share: key === 'not_loaded' ? '—' : share(item.tokens, capacity) }));
    const row = (key, tokens, items) => ({ key, label: label(key), tokens, share: share(tokens, capacity), ...(items?.length ? { items: itemRows(key, items) } : {}) });
    const rows = [];
    for (const entry of p.detail?.categories || []) {
      if (!entry.tokens) continue; // nothing in it (no connected tools, no instructions): no row
      rows.push(row(entry.key, entry.tokens, entry.items));
    }
    if (p.draft > 0) rows.push(row('draft', p.draft));
    if (capacity && used !== null) {
      // The buffer is the fixed span past the compact point; it never shrinks as used grows past it.
      const free = Math.max(0, (p.compactAt ?? capacity) - used);
      if (p.compactAt) rows.push(row('buffer', Math.max(0, capacity - p.compactAt)));
      rows.push(row('free', free));
    }
    const later = p.detail?.notLoaded;
    const notLoaded = later?.items.length ? { count: later.items.length, tokens: later.tokens, items: itemRows('not_loaded', later.items) } : null;
    return { rows, notLoaded };
  }

  function autoCompactModel(projection, ui) {
    const p = projection || {};
    const state = ui || {};
    const saved = p.ratio === null || p.ratio === undefined ? null : Math.round(p.ratio * 100);
    const value = Number.isFinite(state.picked) ? state.picked : saved;
    const choices = saved !== null && !CHOICES.includes(saved) ? [...CHOICES, saved].sort((a, b) => a - b) : [...CHOICES];
    const reason = state.offReason || (saved === null ? jt('chat.sessionRail.context.autoCompactUnknown', 'This model has no auto-compact point.') : '');
    const real = p.compactAt && p.capacity ? Math.round(p.compactAt / p.capacity * 100) : null;
    return { value, saved, choices, reason, disabled: Boolean(reason) || state.pending === true, effective: saved !== null && real !== null && real < saved ? real : null };
  }

  /* ── Markup ── */
  const swatch = (key) => `<span class="session-context-swatch" data-context-category="${escapeHtml(key)}" aria-hidden="true"></span>`;
  const cells = (row) => `<span class="session-context-num">${escapeHtml(row.tokens === null ? '—' : preview.formatTokens(row.tokens))}</span>`
    + `<span class="session-context-num">${escapeHtml(row.share)}</span>`;
  const caption = (text, extra = '') => `<p class="session-context-caption${extra}">${escapeHtml(text)}</p>`;

  const itemRowsHtml = (row) => row.items.map((item) => '<div class="session-context-row session-context-row--item"><span class="session-context-cell session-context-cell--indent">'
    + `<span class="session-context-label">${escapeHtml(item.label)}</span></span>${cells(item)}</div>`).join('');
  // A row's items are built only while it is open (a closed row costs one empty element).
  function itemsHtml(row, id, open) {
    return `<div class="session-context-items" id="${escapeHtml(id)}"${open ? '' : ' hidden'}>${open ? itemRowsHtml(row) : ''}</div>`;
  }

  // A category with items is a disclosure (a button with aria-expanded); one without is a plain row.
  function rowHtml(row, view) {
    const lead = `${swatch(row.key)}<span class="session-context-label">${escapeHtml(row.label)}</span>`;
    if (!row.items) return `<div class="session-context-row" data-row-key="context:row:${row.key}"><span class="session-context-cell">${lead}</span>${cells(row)}</div>`;
    const open = view.open.includes(row.key);
    const id = `${view.idPrefix}-items-${row.key}`;
    return `<div class="session-context-row" data-row-key="context:row:${row.key}">`
      + button({ plain: true, className: 'session-context-cell session-context-fold', ariaExpanded: open, ariaControls: id,
        dataset: { 'row-key': `context:fold:${row.key}`, 'context-fold': row.key },
        trustedHtml: `${lead}${CHEVRON}<span class="session-context-count">${escapeHtml(`${SEP}${row.items.length}`)}</span>` })
      + `${cells(row)}</div>${itemsHtml(row, id, open)}`;
  }

  function tableHtml(projection, view) {
    const model = tableModel(projection, view);
    const later = model.notLoaded
      ? '<div class="session-context-rule" role="separator"></div>'
        + rowHtml({ key: 'not_loaded', label: label('not_loaded'), tokens: model.notLoaded.tokens, share: '—', items: model.notLoaded.items }, view)
        + caption(jt('chat.sessionRail.context.notLoadedNote', 'Loaded only when Jenny needs one. Not counted above.'))
      : '';
    return `<div class="session-context-table">${model.rows.map((row) => rowHtml(row, view)).join('')}${later}</div>`;
  }

  /* Where the next turn compacts: the mark on the bar, in numbers. It is always a little under the setting (the sidecar's
     NEW_TURN_COMPACT_SHARE), so the line says the real point and the tooltip says why it is not the chosen percent. */
  function pointLine(projection) {
    const p = projection || {};
    if (!p.compactAt || !p.capacity) return null;
    const why = [];
    if (p.compactReason === 'cost_cap') why.push(jt('chat.sessionRail.context.pointCostCap', 'The API cost limit for this model sets this point. Change it in Settings › Models.'));
    else if (p.compactReason === 'reply_reserve') why.push(jt('chat.sessionRail.context.pointReserve', "The rest of this model's window is kept for its reply, so your setting does not apply."));
    why.push(jt('chat.sessionRail.context.pointWhy', 'Jenny makes room before a turn starts, a little under the limit. A turn already running can go on to about 10% more.'));
    return { why: why.join(' '), text: jt('chat.sessionRail.context.pointLine', 'Next turn compacts at {amount} ({percent}%)',
      { amount: preview.formatTokens(p.compactAt), percent: Math.round(p.compactAt / p.capacity * 100) }) };
  }

  function autoHtml(row, ui) {
    const auto = autoCompactModel(row.projection, ui);
    const name = jt('chat.sessionRail.context.autoCompactAt', 'Auto-compact at');
    const shown = auto.value === null ? '—' : `${auto.value}%`;
    const control = button({ plain: true, className: 'session-context-choice', ariaLabel: auto.value === null ? name : `${name} ${shown}`, ariaHaspopup: 'menu',
      ariaExpanded: ui.menuOpen === true, disabled: auto.disabled, title: auto.reason, dataset: { 'row-key': 'context:auto', 'context-auto': 'true' },
      trustedHtml: `<span>${escapeHtml(shown)}</span>${CARET}` });
    const refusal = ui.refusal ? `<span class="session-context-refusal" role="status">${escapeHtml(ui.refusal)}</span>` : '';
    const s = row.summarize || {};
    const summarize = button({ plain: true, className: 'session-hub-action session-context-summarize', label: s.label, title: s.reason || '', disabled: s.disabled === true,
      dataset: { 'row-key': 'summarize', 'rail-summarize': 'true' } });
    const point = pointLine(row.projection);
    return `<div class="session-context-auto"><span>${escapeHtml(name)}</span>`
      + `<span class="session-context-choice-wrap"${auto.reason ? ` title="${escapeHtml(auto.reason)}"` : ''}>${control}</span>${refusal}${summarize}</div>`
      + (point ? `<p class="session-context-caption session-context-point" tabindex="0" title="${escapeHtml(point.why)}">${escapeHtml(point.text)}</p>` : '');
  }

  // The one line under the bar when the chat is at or past the point a new turn compacts.
  function overHtml(projection) {
    const p = projection || {};
    if (!(p.compactAt && p.used !== null && p.used >= p.compactAt)) return '';
    if (p.used === p.compactAt) {
      return caption(jt('chat.sessionRail.context.atCompactPoint', 'At the compact point. This chat compacts when the next turn starts.'), ' session-context-over');
    }
    return caption(jt('chat.sessionRail.context.pastCompactPoint', 'Past the compact point by {amount}. This chat compacts when the next turn starts.',
      { amount: preview.formatTokens(p.used - p.compactAt) }), ' session-context-over');
  }

  // This chat's estimated spend and the credit left.
  const spendHtml = (ui) => usageUtils()?.spendBlockHtml?.(ui.spend, ui.credit) || '';

  function footerHtml(row) {
    const live = row.running && Number(row.ui?.liveTokens) > 0 ? row.ui.liveTokens : 0;
    if (live) {
      return caption(jt('chat.sessionRail.context.countedLive', 'Counted live. The breakdown updates when this turn ends.'), ' session-context-foot');
    }
    const sampled = row.projection?.sampledAt;
    const age = sampled && Number.isFinite(Date.parse(sampled)) ? logView?.formatRelativeTime?.(sampled) || jt('app.logs.justNow', 'just now') : '';
    const parts = [];
    if (age) parts.push(jt('chat.sessionRail.context.lastUpdated', 'Last updated {age}.', { age }));
    if (row.running) parts.push(jt('chat.sessionRail.context.refreshesAfterTurn', 'Refreshes when this turn ends.'));
    return parts.length ? caption(parts.join(' '), ' session-context-foot') : '';
  }

  const viewOf = (ui, prefix) => ({ idPrefix: ui?.idPrefix || prefix, open: Array.isArray(ui?.open) ? ui.open : [], titles: ui?.titles || {} });

  /* The Session column's open Context section: "64% used" and "about 20.5k / 32k", the bar, the past-the-point line, the
     auto-compact line with Compact now and the real point, the table, the spend block and the footer. */
  function sessionBodyHtml(row) {
    const ui = row.ui || {};
    return `<div class="session-context-head"><span class="session-context-used">${escapeHtml(row.usedText || '')}</span>`
      + `<span class="session-context-amount">${escapeHtml(row.amountText || '')}</span></div>`
      + preview.barHtml(row.projection) + overHtml(row.projection) + autoHtml(row, ui) + tableHtml(row.projection, viewOf(ui, 'session-context'))
      + spendHtml(ui) + footerHtml(row);
  }

  /* ── One mounted column ──
     options: { win, root (the column), getSessionId(), port(name) -> getModelTuning | getActiveModel | readMemoryTitles,
     paint(), refresh() (asks for a fresh preview) }. */
  let uiSequence = 0;
  function createTableUi({ win, root, getSessionId, port, paint, refresh }) {
    const idPrefix = `context-table-${uiSequence += 1}`;
    const open = new Set();
    const known = new Map();
    let sessionId = null;
    let pending = false; let picked = null; let ratioAtPick = null; let refusal = ''; let menuOpen = false; let disposed = false;
    let lastRatio = null; let lastModel = ''; let lastIds = []; let lastChoices = [...CHOICES]; let shownValue = null;
    let spend = null; // { sid, key, value }: this chat's estimated spend, read again only after a finished turn
    let terminalStamp = ''; let unsubscribeCost = null;
    const asked = new Set(); // memory ids asked for since Memory opened
    const read = (name, ...args) => { try { return port?.(name)?.(...args); } catch (_error) { return undefined; } };
    const repaint = () => { if (!disposed) paint?.(); };
    // The model the shown point belongs to: the one the preview names (the sidecar's own key), else the chat's.
    const modelId = () => lastModel || String(read('getActiveModel', sessionId) || '').trim();

    function offReason() {
      if (typeof read('getModelTuning')?.update !== 'function') return jt('chat.sessionRail.context.autoCompactMissing', 'Changing this is not available here.');
      if (!modelId()) return jt('chat.sessionRail.context.autoCompactNoModel', 'No model is chosen for this chat.');
      return '';
    }

    // The titles of the memories in the preview, once per set of ids not read yet; an id with none keeps its short id.
    function fetchTitles() {
      const ids = lastIds.filter((id) => !known.has(id) && !asked.has(id));
      if (!ids.length) return;
      ids.forEach((id) => asked.add(id));
      Promise.resolve().then(() => read('readMemoryTitles', ids)).catch(() => null).then((found) => {
        if (disposed) return;
        for (const id of ids) {
          const title = typeof found?.[id] === 'string' ? found[id].trim().slice(0, MAX_TITLE_CHARS) : '';
          if (!title) continue; // not found or not read: asked again the next time Memory opens
          known.set(id, title);
        }
        repaint();
      });
    }

    /* Spend, credit and the live reading: the usage history for this chat, the shared credit reader, and the usage module's
       own live reading. Only an API-key chat asks for a figure; a local chat makes no extra call. This column is the only
       place that reads them (the composer ring shows none). */
    function usageStamp(sid) { // the last finished reading's time: a mid-turn reading is not a new turn
      const record = usageUtils()?.getUsage?.(sid);
      if (record && record.phase === 'terminal') terminalStamp = String(record.updatedAt || '');
      return terminalStamp;
    }

    function spendFor(sid, model) {
      const getSnapshot = win?.jennyShell?.usage?.getSnapshot;
      const entry = spend && spend.sid === sid ? spend : null;
      if (!(read('getMessageCount', sid) > 0) || typeof getSnapshot !== 'function') return null;
      if (!model.startsWith(API_MODEL_PREFIX) && !entry?.value) return null;
      const key = usageStamp(sid);
      if (entry && entry.key === key) return entry.value;
      const next = { sid, key, value: entry ? entry.value : null };
      spend = next;
      Promise.resolve().then(() => getSnapshot({ mode: 'interactive', sessionId: sid, limit: 1 })).then((found) => {
        const totals = found && found.session;
        const estimated = Number(totals?.estimated_cost_usd) || 0;
        const turns = Number(totals?.cost_coverage?.estimated_cost_turns) || 0;
        next.value = estimated > 0 || turns > 0 ? { estimatedUsd: estimated, windowLimited: found.session_window_limited === true } : null;
        if (!disposed && spend === next && sid === sessionId) repaint();
      }).catch(() => null); // no figure: the block stays hidden
      return next.value;
    }

    function creditFor(model) {
      const notice = win?.rendererApiProviderNotice;
      if (!model.startsWith(API_MODEL_PREFIX) || !notice) return null;
      if (!unsubscribeCost && typeof notice.subscribe === 'function') unsubscribeCost = notice.subscribe(() => repaint()) || null; // the provider's credit moved
      return notice.creditForModel?.(model) || null;
    }

    // The reply's token count so far, only while a reply runs and the usage module holds a live reading (the ring's own rule).
    function liveTokensFor(sid, model) {
      if (read('isStreaming', sid) !== true) return null;
      try {
        const summary = usageUtils()?.describeContextUsage?.(sid, { turnActive: true, activeModel: model });
        return summary?.live === true && summary.used > 0 ? summary.used : null;
      } catch (_error) { return null; }
    }

    function snapshot(data) {
      const sid = String(getSessionId?.() || '');
      if (sid !== sessionId) { sessionId = sid; pending = false; picked = null; refusal = ''; spend = null; terminalStamp = ''; }
      const p = preview.project(data);
      lastRatio = p.ratio;
      lastModel = p.model || '';
      if (picked !== null && !pending && p.ratio !== ratioAtPick) picked = null; // the fresh preview carries the change
      lastIds = (p.detail?.categories.find((entry) => entry.key === 'memory')?.items || []).map((item) => item.id);
      if (open.has('memory')) fetchTitles();
      const auto = autoCompactModel(p, { picked });
      lastChoices = auto.choices;
      shownValue = auto.value;
      const chatModel = String(read('getActiveModel', sid) || '').trim();
      return { idPrefix, open: [...open].sort(), pending, picked, refusal, menuOpen, offReason: offReason(), titles: Object.fromEntries(known),
        spend: sid ? spendFor(sid, chatModel) : null, credit: creditFor(chatModel), liveTokens: sid ? liveTokensFor(sid, chatModel) : null };
    }

    function refusalWords(result) {
      if (!result) return jt('chat.sessionRail.context.autoCompactFailed', 'The change could not be saved.');
      const words = globalThis.rendererModelTuningEngineUtils?.applyStatusMessage?.(result); // the words Settings shows
      return typeof words === 'string' && words ? words
        : jt('chat.sessionRail.context.autoCompactRefused', 'Not saved: {reason}.', { reason: String(result.reason || result.status || '').replaceAll('_', ' ') });
    }

    // Only the ratio, for the active model, through the bridge Settings uses. While it runs the control is disabled.
    async function pick(percent) {
      const api = read('getModelTuning');
      const model = modelId();
      if (pending || disposed || typeof api?.update !== 'function' || !model) return;
      const sid = sessionId;
      pending = true; picked = percent; refusal = ''; ratioAtPick = lastRatio;
      repaint();
      const result = await Promise.resolve().then(() => api.update({ modelId: model, ratio: percent / 100 })).catch(() => null);
      if (disposed || sid !== sessionId) return;
      pending = false;
      if (result?.status === 'applied') refresh?.();
      else { picked = null; refusal = refusalWords(result); }
      repaint();
    }

    function openMenu(control) {
      const menu = win?.inventoryContextMenu;
      if (typeof menu?.show !== 'function' || control.disabled) return;
      menuOpen = true;
      control.setAttribute('aria-expanded', 'true');
      menu.show({
        items: lastChoices.map((percent) => ({ label: `${percent}%`, value: percent, checked: percent === shownValue, action: () => pick(percent) })),
        anchorEl: control, restoreFocusTo: control, rootEl: root, ariaLabel: jt('chat.sessionRail.context.autoCompactAt', 'Auto-compact at'), focusChecked: true,
        onHide: () => { // a repaint may have replaced the control while the menu was open: the live one takes over
          menuOpen = false;
          const live = control.isConnected ? control : root?.querySelector?.('[data-context-auto]');
          live?.setAttribute('aria-expanded', 'false');
          if (live && live !== control) live.focus?.();
        },
      });
    }

    function handleClick(event) {
      const target = event?.target?.closest ? event.target : null;
      const fold = target?.closest('[data-context-fold]');
      if (fold) {
        event.preventDefault();
        const key = fold.getAttribute('data-context-fold');
        if (open.has(key)) open.delete(key); else open.add(key);
        if (key === 'memory') { if (open.has(key)) fetchTitles(); else asked.clear(); }
        repaint();
        return true;
      }
      const control = target?.closest('[data-context-auto]');
      if (!control) return false;
      event.preventDefault();
      if (menuOpen) win?.inventoryContextMenu?.hide?.(); else openMenu(control);
      return true;
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (unsubscribeCost) { try { unsubscribeCost(); } catch (_error) { /* gone with the notice */ } unsubscribeCost = null; }
      if (menuOpen) win?.inventoryContextMenu?.hide?.({ restoreFocus: false });
    }

    return { snapshot, handleClick, dispose };
  }

  return { CHOICES, tableModel, autoCompactModel, sessionBodyHtml, createTableUi };
});
