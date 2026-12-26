/**
 * Context token usage indicator — ambient composer ring rendered through the
 * inventory chip primitive. State and estimation live in the sibling model.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-context-usage-model'), require('./renderer-context-preview'));
    return;
  }
  root.rendererContextUsageUtils = factory(root.rendererContextUsageModel, root.rendererContextPreview);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (model, preview) {
  'use strict';

  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  var jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  if (!model || typeof model.createContextUsageStore !== 'function') {
    throw new Error('renderer-context-usage-utils requires renderer-context-usage-model');
  }
  if (!preview || typeof preview.latest !== 'function') {
    throw new Error('renderer-context-usage-utils requires renderer-context-preview');
  }

  var store = model.createContextUsageStore();
  var lastRingUsage = new Map();
  // Row 206: amber from 75% and red from 95% of the window, for the ring and the Session column alike.
  var CONTEXT_WARNING_RATIO = 0.75;
  var RING_DANGER_THRESHOLD = 0.95;
  var RING_RADIUS = 8;
  var RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function formatTokenCount(value) {
    var count = Math.max(Number(value || 0), 0);
    if (count >= 1000000) return (count / 1000000).toFixed(1) + 'M';
    if (count >= 1000) return (count / 1000).toFixed(1) + 'k';
    return String(Math.floor(count));
  }

  function formatMessageTokenMeta(meta) {
    var data = meta || {};
    var messageTokens = model.normalizePositiveInteger(data.messageTokens);
    var cumulativeTokens = model.normalizePositiveInteger(data.cumulativeTokens);
    var parts = [];
    if (data.wholeTurn) return jt('chat.contextUsage.visibleTurnTokenEstimate', '~{count} visible-reply tokens est. (whole turn)', { count: formatTokenCount(messageTokens) });
    if (messageTokens > 0) parts.push(jt('chat.contextUsage.messageTokenEstimate', '~{count} tokens est.', { count: formatTokenCount(messageTokens) }));
    if (cumulativeTokens > 0) parts.push(jt('chat.contextUsage.cumulativeTextEstimate', '~{count} cumulative text tokens est.', { count: formatTokenCount(cumulativeTokens) }));
    return parts.join(' · ');
  }

  // The hover row's plain token count (formatMessageTokenMeta is its tooltip).
  function formatMessageTokenMetaShort(meta) {
    var count = model.normalizePositiveInteger((meta || {}).messageTokens);
    if (count <= 0) return '';
    return jtn('chat.contextUsage.messageTokensShort', count, { count: formatTokenCount(count) }, '{count} token', '{count} tokens');
  }

  function combineMessageMetaLabels(primaryLabel, tokenLabel) {
    var primary = String(primaryLabel || '').trim();
    var token = String(tokenLabel || '').trim();
    if (primary && token) return primary + ' · ' + token;
    return primary || token;
  }

  function updateUsage(sessionId, payload) {
    return store.updateUsage(sessionId, payload);
  }

  function updateCompactionUsage(sessionId, result, metadata) {
    return store.updateCompactionUsage(sessionId, result, metadata);
  }

  function getUsage(sessionId) {
    return store.getUsage(sessionId);
  }

  function clearUsage(sessionId) {
    var key = String(sessionId || '').trim();
    store.clearUsage(key);
    preview.forget(key);
    lastRingUsage.delete(key);
  }

  function clearAllUsage() {
    store.clearAllUsage();
    lastRingUsage.clear();
  }

  function pruneUsage(options) {
    var before = new Set(lastRingUsage.keys());
    var removed = store.pruneUsage(options);
    for (var sessionId of before) {
      if (!store.getUsage(sessionId)) lastRingUsage.delete(sessionId);
    }
    return removed;
  }

  function buildContextUsageEstimate(messages, options) {
    return model.buildContextUsageEstimate(messages, options);
  }

  function buildCachedContextUsageEstimate(sessionId, messages, options) {
    return store.buildCachedEstimate(sessionId, messages, options);
  }

  function contextPercentValue(usedTokens, denominatorTokens) {
    var limit = Number(denominatorTokens || 0);
    if (!(limit > 0)) return null;
    var raw = (Number(usedTokens || 0) / limit) * 100;
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.min(100, Math.round(raw));
  }

  // The Session summary rail formats with the same rule (renderer-context-preview).
  function formatContextPercent(usedTokens, denominatorTokens) {
    return preview.formatPercent(usedTokens, denominatorTokens);
  }

  function isRenderableUsageData(data, options) {
    return Boolean(
      data
      && model.normalizePositiveInteger(data.usedTokens) > 0
      && model.resolveContextTarget(data, options).limit > 0
    );
  }

  function isAuthoritativeUsageSource(source) {
    var normalized = String(source || '').trim();
    return normalized === 'provider' || normalized === 'context';
  }

  function storedMatchesActiveModel(stored, activeModel) {
    var active = String(activeModel || '').trim().toLowerCase();
    var storedModel = String(stored && stored.model || '').trim().toLowerCase();
    return !active || !storedModel || storedModel === active;
  }

  /* The shared next-send estimate (row 63) as a usage record, the local draft included, so
   * the ring and the Session summary read one number. */
  function previewRecord(sessionId, opts) {
    var entry = preview.latest(sessionId);
    if (!entry) return null;
    var data = preview.withDraft(entry.data, opts.draftText, opts.draftAttachments);
    var projection = preview.project(data);
    if (!(projection.used > 0)) return null;
    return {
      usedTokens: projection.used,
      contextLimit: projection.capacity || 0,
      compactThresholdTokens: projection.compactAt || 0,
      model: '',
      usageSource: 'next_send',
      phase: 'terminal',
      updatedAt: entry.at,
      preview: data,
    };
  }

  function isLiveTurnRecord(record, opts) {
    return opts.turnActive === true && Boolean(record && record.phase && record.phase !== 'terminal');
  }

  /* Order: the live reading while a reply runs; else the next-send estimate (also before a
   * reply's first live reading) unless a terminal reading (a finished reply, a compaction)
   * landed after it was sampled; else the recorded and estimated fallbacks below. */
  function resolveRenderUsage(sessionId, options) {
    var opts = options || {};
    var stored = store.getUsage(sessionId);
    var fallbackEstimate = opts.fallbackEstimate || null;
    var storedUsable = isRenderableUsageData(stored, opts)
      && (isAuthoritativeUsageSource(stored.usageSource) || stored.usageSource === 'compaction')
      && storedMatchesActiveModel(stored, opts.activeModel);
    if (storedUsable && isLiveTurnRecord(stored, opts)) return stored;
    var next = previewRecord(sessionId, opts);
    if (isRenderableUsageData(next, opts) && !(storedUsable && Number(stored.updatedAt || 0) > next.updatedAt)) {
      return next;
    }
    if (
      isRenderableUsageData(stored, opts)
      && isAuthoritativeUsageSource(stored.usageSource)
      && storedMatchesActiveModel(stored, opts.activeModel)
    ) {
      return stored;
    }
    if (
      isRenderableUsageData(stored, opts)
      && stored.usageSource === 'compaction'
      && storedMatchesActiveModel(stored, opts.activeModel)
      && (!isRenderableUsageData(fallbackEstimate, opts) || fallbackEstimate.usageSource !== 'compaction')
    ) {
      return stored;
    }
    if (isRenderableUsageData(fallbackEstimate, opts)) return fallbackEstimate;
    return stored;
  }

  // Classified on the whole percent the label shows, so "75%" is always amber and "95%" always red.
  function classifyContextSeverity(ratio) {
    var normalized = Math.round(Number(ratio) * 100) / 100;
    if (!Number.isFinite(normalized)) return '';
    if (normalized >= RING_DANGER_THRESHOLD) return 'danger';
    if (normalized >= CONTEXT_WARNING_RATIO) return 'warning';
    return '';
  }

  function sourceLabel(source) {
    if (source === 'provider') return jt('chat.contextUsage.lastRequest', 'last request');
    if (source === 'context') return jt('chat.contextUsage.estimatedLastRequest', 'est. last request');
    if (source === 'compaction') return jt('chat.contextUsage.estimatedCompactedHistory', 'est. compacted history');
    if (source === 'next_send') return jt('chat.contextUsage.estimatedNextSend', 'est. next send');
    return 'est. context';
  }

  function describeContextUsage(sessionId, options) {
    var opts = options || {};
    var data = resolveRenderUsage(sessionId, opts);
    if (!isRenderableUsageData(data, opts)) return null;
    var used = model.normalizePositiveInteger(data.usedTokens);
    var target = model.resolveContextTarget(data, opts);
    var ratio = Math.max(0, Math.min(1, used / target.limit));
    return {
      used: used,
      limit: target.limit,
      ratio: ratio,
      severity: classifyContextSeverity(ratio),
      percent: contextPercentValue(used, target.limit),
      percentLabel: formatContextPercent(used, target.limit),
      source: String(data.usageSource || ''),
      sourceLabel: sourceLabel(String(data.usageSource || '')),
      targetType: target.type,
      targetExact: target.exact === true,
      // The full window, when the target is the auto-compact threshold (no window known): the
      // detail text names both so "x of 38k" is not read as the window.
      contextLimit: model.normalizePositiveInteger(data.contextLimit),
      compactAt: model.normalizePositiveInteger(data.compactThresholdTokens), // the bar's mark
      sampledAt: data.preview?.sampled_at || '',
      preview: data.preview || null,
      live: isLiveTurnRecord(data, opts),
    };
  }

  function buildDetailText(summary) {
    var usedLabel = formatTokenCount(summary.used);
    var limitLabel = formatTokenCount(summary.limit);
    var remainingLabel = formatTokenCount(Math.max(summary.limit - summary.used, 0));
    var lines = ['Context: ' + summary.percentLabel];
    if (summary.targetType === 'auto_compact') {
      lines.push(
        jt('chat.contextUsage.tokensBeforeAutoCompact', '{used} of {limit} tokens before auto-compact ({source})', { used: usedLabel, limit: limitLabel, source: summary.sourceLabel })
      );
      lines.push(remainingLabel + ' remaining');
      if (summary.contextLimit > summary.limit) {
        lines.push(
          jt('chat.contextUsage.tokenContextWindow', '{used} of {limit} token context window ({source})', { used: usedLabel, limit: formatTokenCount(summary.contextLimit), source: summary.sourceLabel })
        );
      }
      if (summary.severity === 'danger') lines.push(jt('chat.contextUsage.autoCompactionImminent', 'Nearly full — auto-compaction is imminent.'));
      else if (summary.severity === 'warning') lines.push(jt('chat.contextUsage.approachingAutoCompaction', 'Approaching auto-compaction.'));
    } else {
      lines.push(
        jt('chat.contextUsage.tokenContextWindow', '{used} of {limit} token context window ({source})', { used: usedLabel, limit: limitLabel, source: summary.sourceLabel })
      );
      lines.push(jt('chat.contextUsage.remainingInWindow', '{count} remaining in window', { count: remainingLabel }));
      if (summary.severity === 'danger') lines.push(jt('chat.contextUsage.windowNearlyFull', 'Context window is nearly full.'));
      else if (summary.severity === 'warning') lines.push(jt('chat.contextUsage.windowFillingUp', 'Context window is filling up.'));
    }
    return lines.join('\n');
  }

  /* Collapsed settings popover row (2026-09-26 spec §4 step 3): the chip also
   * carries a thin usage bar and a visible percent. The stylesheet hides both
   * on the toolbar (the ring stays) and swaps the ring for them in the popover.
   * `--usage-ratio` (0..1) sizes the bar fill. The chip primitive has no style
   * or trailing-content option, so both are spliced into its markup: every
   * attribute it writes is escaped, so the first '>' closes the opening tag. */
  function formatUsageRatio(ratio) {
    var value = Number(ratio);
    if (!Number.isFinite(value)) value = 0;
    return String(Number(Math.min(1, Math.max(0, value)).toFixed(4)));
  }

  function withUsageBar(chipHtml, ratio, percentLabel) {
    var html = String(chipHtml || '');
    var openEnd = html.indexOf('>');
    var closeStart = html.lastIndexOf('</');
    if (openEnd < 0 || closeStart <= openEnd) return html;
    return html.slice(0, openEnd) + ' style="--usage-ratio:' + formatUsageRatio(ratio) + '"'
      + html.slice(openEnd, closeStart)
      + '<span class="inv-usage-bar" aria-hidden="true"><span class="inv-usage-bar-fill"></span></span>'
      + '<span class="inv-chip-label inv-context-ring-percent">' + escapeHtml(percentLabel || '') + '</span>'
      + html.slice(closeStart);
  }

  /* The glance (row 230 C6): where the Session column cannot be shown (a docked pane), the ring opens three lines, the
   * percent with "about 288k / 400k", the bar with its tick, and "Compacts at {amount}" beside Compact now. It reads what the
   * ring already has: the next-send estimate when it is the reading, else the reading alone (no categories). 100% is the
   * window; the auto-compact point is the bar's mark. */
  function glanceProjection(summary) {
    if (summary.preview && !summary.live) return preview.project(summary.preview);
    var capacity = summary.contextLimit > summary.limit ? summary.contextLimit : summary.limit;
    return {
      used: summary.used,
      capacity: capacity,
      compactAt: summary.compactAt > 0 && summary.compactAt < capacity ? summary.compactAt : null,
      detail: null,
      draft: 0,
      estimated: summary.source !== 'provider',
      sampledAt: summary.sampledAt,
    };
  }

  function formatUsd(value) {
    var amount = Number(value);
    return '$' + (isFinite(amount) && amount > 0 ? amount : 0).toFixed(2);
  }

  // A figure from list prices is always an estimate: "about $1.84", never a bare amount.
  function aboutUsd(value) {
    var amount = Number(value);
    if (isFinite(amount) && amount > 0 && amount < 0.005) {
      return jt('chat.contextUsage.spendUnderCent', 'less than {amount}', { amount: '$0.01' });
    }
    return jt('chat.contextUsage.spendAbout', 'about {amount}', { amount: formatUsd(amount) });
  }

  /* Row 166 P2 (D4 A), drawn by the Session column (row 230): this chat's estimated spend, and the credit left on the active
   * model's instance when one is set (amber at or under the warning level, and at $0.00). Nothing for a chat with no
   * estimated turn. spend = { estimatedUsd, windowLimited }; credit = { label, estimateUsd, low }. */
  function spendBlockHtml(spend, credit) {
    var estimated = spend && Number(spend.estimatedUsd);
    if (!(estimated > 0)) return '';
    var amount = aboutUsd(estimated);
    var first = spend.windowLimited === true
      ? jt('chat.contextUsage.spendChatWindow', 'This chat, last 30 days: {amount}', { amount: amount })
      : jt('chat.contextUsage.spendChat', 'This chat so far: {amount}', { amount: amount });
    var title = jt('chat.contextUsage.spendEstimateNote', 'Estimates from list prices, not your invoice.');
    var note = '';
    if (credit && Number.isFinite(Number(credit.estimateUsd))) {
      // The plain figure (display spec 3 item 8): the note under it says these are estimates.
      var left = formatUsd(credit.estimateUsd);
      var provider = String(credit.label || '');
      var low = credit.low === true || Number(credit.estimateUsd) <= 0;
      note = '<span class="session-context-spend-note"><span class="session-context-credit' + (low ? ' session-context-credit--low' : '') + '">'
        + escapeHtml(jt('chat.contextUsage.creditLeft', '{amount} credit left on {provider}.', { amount: left, provider: provider }))
        + '</span> ' + escapeHtml(title) + '</span>';
    }
    return '<div class="session-context-spend"><span class="session-context-spend-value"'
      + (note ? '' : ' title="' + escapeHtml(title) + '"') + '>' + escapeHtml(first) + '</span>' + note + '</div>';
  }

  function glanceBodyHtml(summary, opts, actionButton) {
    var projection = glanceProjection(summary);
    var at = preview.formatTokens(projection.compactAt);
    var compact = opts.manualCompactionEnabled === true
      ? actionButton({
        id: 'context-meter-compact',
        label: opts.compactionActivity?.pending ? jt('chat.contextUsage.compacting', 'Compacting…') : jt('chat.contextUsage.compactNow', 'Compact now'),
        variant: 'secondary',
        disabled: opts.compactionActivity?.pending === true,
        title: jt('chat.contextUsage.compactTitle', 'Compact the conversation now to free context'),
      })
      : '';
    return '<div class="inv-context-details-head"><span class="inv-context-details-percent">'
      + escapeHtml(summary.percentLabel) + '</span><span class="inv-context-details-title">' + escapeHtml(preview.describeLine(projection)) + '</span></div>'
      + preview.barHtml(projection)
      // The compaction outcome is told by the inline row, the divider or a toast.
      + '<div class="inv-context-details-actions">'
      + (at ? '<span class="inv-context-details-note">' + escapeHtml(jt('chat.contextUsage.compactsAt', 'Compacts at {amount}', { amount: at })) + '</span>' : '')
      + compact + '</div>';
  }

  function formatRingAriaLabel(summary) {
    var displayText = formatTokenCount(summary.used)
      + ' / ' + formatTokenCount(summary.limit)
      + ' ' + summary.sourceLabel
      + ' · ' + summary.percentLabel;
    return jt('chat.contextUsage.ariaLabel', 'Context usage: {usage}', { usage: displayText });
  }

  function renderContextUsage(sessionId, options) {
    var opts = options || {};
    var summary = opts._precomputedSummary || describeContextUsage(sessionId, opts);
    if (!summary) return '';
    var inventory = typeof globalThis !== 'undefined' ? globalThis.inventory : null;
    var chip = inventory && inventory.chip;
    var popover = inventory && inventory.popover;
    var actionButton = inventory && inventory.actionButton;
    if (!chip) return '';

    var key = String(sessionId || '').trim();
    var previous = lastRingUsage.get(key);
    var usageChanged = key && previous !== summary.used;
    var pulse = summary.severity === 'danger' && usageChanged;
    var warnPulse = summary.severity === 'warning' && usageChanged;
    if (key) lastRingUsage.set(key, summary.used);

    var arc = (summary.ratio * RING_CIRCUMFERENCE).toFixed(2);
    var svg = '<svg class="inv-context-ring-svg" viewBox="0 0 20 20" aria-hidden="true" focusable="false">'
      + '<circle class="inv-context-ring-track" cx="10" cy="10" r="' + RING_RADIUS + '"/>'
      + '<circle class="inv-context-ring-arc" cx="10" cy="10" r="' + RING_RADIUS + '"'
      + ' stroke-dasharray="' + arc + ' ' + RING_CIRCUMFERENCE.toFixed(2) + '"/>'
      + '</svg>';
    var ringClass = 'inv-context-ring'
      + (summary.severity ? ' inv-context-ring--' + summary.severity : '')
      + (pulse ? ' inv-context-ring--pulse' : '')
      + (warnPulse ? ' inv-context-ring--warn-pulse' : '');

    var chipHtml = chip({
      id: 'composer-context-ring',
      domId: 'composerContextRing',
      iconHtml: svg,
      ariaLabel: formatRingAriaLabel(summary),
      title: buildDetailText(summary),
      hasPopup: Boolean(popover && actionButton),
      ariaControls: popover && actionButton ? 'composerContextDetailsPopover' : '',
      pressed: false,
      className: ringClass,
    });

    return '<div class="inv-context-usage inv-context-usage--ring">'
      + withUsageBar(chipHtml, summary.ratio, summary.percentLabel)
      + (popover && actionButton ? popover({
        id: 'composer-context-details',
        domId: 'composerContextDetailsPopover',
        ariaLabel: jt('chat.contextUsage.detailsAriaLabel', 'Context details'),
        className: 'inv-context-details-popover inv-context-glance',
        trustedHtml: glanceBodyHtml(summary, opts, actionButton),
      }) : '')
      + '</div>';
  }

  /* In-place ring DOM patcher (used by renderer-shell-context-ring.js):
   * mounts the chip/SVG/popover shell once and updates only changed attributes
   * on subsequent renders, avoiding innerHTML teardown, tooltip anchor loss,
   * pulse double-repaints, and hidden-popover rebuilds on every keystroke or
   * tool event. Visual arc/bar ratio is quantized to 0.5% steps (200 steps on
   * an 18px circle) so sub-pixel token ticks do not repaint the SVG. */
  function quantizeVisualRatio(ratio) {
    var value = Number(ratio);
    if (!Number.isFinite(value) || value <= 0) return 0;
    if (value >= 1) return 1;
    return Math.round(value * 200) / 200;
  }

  function applyChipTooltip(chipEl, detailText, tooltipApi) {
    if (chipEl.hasAttribute('data-tooltip')) {
      if (chipEl.getAttribute('data-tooltip') !== detailText) {
        chipEl.setAttribute('data-tooltip', detailText);
        if (tooltipApi && typeof tooltipApi.refresh === 'function') tooltipApi.refresh(chipEl);
      }
      return;
    }
    if (chipEl.getAttribute('title') !== detailText) chipEl.setAttribute('title', detailText);
  }

  function syncPulseClasses(chipEl, svgEl, summary, key, lastPulseState) {
    var pulseKey = key ? (key + ':' + summary.percent + ':' + summary.severity) : '';
    var changed = Boolean(pulseKey && lastPulseState.key !== pulseKey);
    if (pulseKey) lastPulseState.key = pulseKey;
    if (!changed) return;
    var wantDanger = summary.severity === 'danger';
    var wantWarn = summary.severity === 'warning';
    chipEl.classList.toggle('inv-context-ring--pulse', wantDanger);
    chipEl.classList.toggle('inv-context-ring--warn-pulse', wantWarn);
    if ((wantDanger || wantWarn) && svgEl && !svgEl.__invRingAnimBound) {
      svgEl.__invRingAnimBound = true;
      svgEl.addEventListener('animationend', function clearRingPulse() {
        chipEl.classList.remove('inv-context-ring--pulse', 'inv-context-ring--warn-pulse');
      });
    }
  }

  function patchContextUsageDom(slot, sessionId, summary, options) {
    if (!slot) return false;
    var opts = options || {};
    var inventory = typeof globalThis !== 'undefined' ? globalThis.inventory : null;
    var chip = inventory && inventory.chip;
    var popover = inventory && inventory.popover;
    var actionButton = inventory && inventory.actionButton;
    if (!summary || !chip) {
      if (slot.innerHTML !== '') slot.replaceChildren();
      slot.dataset.ringRendered = '1';
      slot.__contextRingState = null;
      return true;
    }

    var key = String(sessionId || '').trim();
    var wantPopover = Boolean(popover && actionButton);
    var chipEl = slot.dataset.ringRendered === '1' ? slot.querySelector('#composerContextRing') : null;
    var popoverEl = chipEl ? slot.querySelector('#composerContextDetailsPopover') : null;
    var shellMatches = Boolean(chipEl) && (Boolean(popoverEl) === wantPopover);
    var visualRatio = quantizeVisualRatio(summary.ratio);
    var arcDash = (visualRatio * RING_CIRCUMFERENCE).toFixed(2) + ' ' + RING_CIRCUMFERENCE.toFixed(2);
    var ratioCss = formatUsageRatio(visualRatio);
    var ariaLabel = formatRingAriaLabel(summary);
    var detailText = buildDetailText(summary);

    if (!shellMatches) {
      var initialHtml = renderContextUsage(sessionId, Object.assign({}, opts, { _precomputedSummary: summary })) || '';
      slot.innerHTML = initialHtml;
      slot.dataset.ringRendered = '1';
      chipEl = slot.querySelector('#composerContextRing');
      popoverEl = slot.querySelector('#composerContextDetailsPopover');
      if (chipEl) {
        var mountedArc = chipEl.querySelector('.inv-context-ring-arc');
        if (mountedArc) mountedArc.setAttribute('stroke-dasharray', arcDash);
        chipEl.style.setProperty('--usage-ratio', ratioCss);
      }
      var mountedSvg = chipEl && chipEl.querySelector('.inv-context-ring-svg');
      if (mountedSvg && !mountedSvg.__invRingAnimBound) {
        mountedSvg.__invRingAnimBound = true;
        mountedSvg.addEventListener('animationend', function clearInitialPulse() {
          chipEl.classList.remove('inv-context-ring--pulse', 'inv-context-ring--warn-pulse');
        });
      }
      slot.__contextRingState = {
        pulse: { key: key ? (key + ':' + summary.percent + ':' + summary.severity) : '' },
        glanceHtml: popoverEl ? popoverEl.innerHTML : '',
      };
      if (popoverEl) {
        popoverEl.__syncContextGlance = function noopInitialSync() {};
      }
      return true;
    }

    var state = slot.__contextRingState || { pulse: { key: '' }, glanceHtml: '' };
    slot.__contextRingState = state;
    if (key) lastRingUsage.set(key, summary.used);

    var arcEl = chipEl.querySelector('.inv-context-ring-arc');
    if (arcEl && arcEl.getAttribute('stroke-dasharray') !== arcDash) {
      arcEl.setAttribute('stroke-dasharray', arcDash);
    }
    if (chipEl.style.getPropertyValue('--usage-ratio') !== ratioCss) {
      chipEl.style.setProperty('--usage-ratio', ratioCss);
    }
    var percentEl = chipEl.querySelector('.inv-context-ring-percent');
    if (percentEl && percentEl.textContent !== summary.percentLabel) {
      percentEl.textContent = summary.percentLabel;
    }
    chipEl.classList.toggle('inv-context-ring--warning', summary.severity === 'warning');
    chipEl.classList.toggle('inv-context-ring--danger', summary.severity === 'danger');
    syncPulseClasses(chipEl, chipEl.querySelector('.inv-context-ring-svg'), summary, key, state.pulse);
    if (chipEl.getAttribute('aria-label') !== ariaLabel) chipEl.setAttribute('aria-label', ariaLabel);
    applyChipTooltip(chipEl, detailText, inventory && inventory.tooltip);

    if (popoverEl) {
      var glanceOpts = Object.assign({}, opts);
      var syncGlance = function syncGlanceBody() {
        var nextGlance = glanceBodyHtml(summary, glanceOpts, actionButton);
        if (state.glanceHtml !== nextGlance) {
          popoverEl.innerHTML = nextGlance;
          state.glanceHtml = nextGlance;
          return true;
        }
        return false;
      };
      popoverEl.__syncContextGlance = syncGlance;
      if (popoverEl.hidden === false && opts.freezeOpenGlance !== true) {
        if (syncGlance() && typeof opts.onOpenGlanceUpdated === 'function') {
          opts.onOpenGlanceUpdated(popoverEl, chipEl);
        }
      }
    }
    return true;
  }

  return {
    CONTEXT_WARNING_RATIO: CONTEXT_WARNING_RATIO,
    classifyContextSeverity: classifyContextSeverity,
    updateUsage: updateUsage,
    updateCompactionUsage: updateCompactionUsage,
    getUsage: getUsage,
    clearUsage: clearUsage,
    clearAllUsage: clearAllUsage,
    pruneUsage: pruneUsage,
    invalidateEstimate: store.invalidateEstimate,
    renderContextUsage: renderContextUsage,
    patchContextUsageDom: patchContextUsageDom,
    spendBlockHtml: spendBlockHtml,
    describeContextUsage: describeContextUsage,
    resolveContextTarget: model.resolveContextTarget,
    isAuthoritativeUsageSource: isAuthoritativeUsageSource,
    storedMatchesActiveModel: storedMatchesActiveModel,
    formatTokenCount: formatTokenCount,
    estimateTextTokens: model.estimateTextTokens,
    estimateContextMessagesTokens: model.estimateContextMessagesTokens,
    buildMessageTokenMeta: model.buildMessageTokenMeta,
    formatMessageTokenMeta: formatMessageTokenMeta,
    formatMessageTokenMetaShort: formatMessageTokenMetaShort,
    combineMessageMetaLabels: combineMessageMetaLabels,
    buildContextUsageEstimate: buildContextUsageEstimate,
    buildCachedContextUsageEstimate: buildCachedContextUsageEstimate,
  };
});
