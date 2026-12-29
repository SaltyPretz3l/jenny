(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.rendererUsageMarkupUtils = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, params); };
  const CSV_COLUMNS = Object.freeze([
    'record_id', 'recorded_at', 'session_id', 'stream_id', 'request_id', 'trace_id',
    'model', 'provider', 'terminal_type', 'outcome', 'outcome_detail', 'duration_ms',
    'input_tokens', 'output_tokens', 'total_tokens', 'generation_tokens',
    'generation_duration_ms', 'ttft_ms', 'estimated', 'cost_source', 'cost_usd',
    'kind', 'calls', 'unreported_calls', // set on helper-call and chat-summary rows (row 166)
  ]);

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // An API or team model by its own name; the full id stays in the cell's title.
  const modelNames = () => globalThis.rendererComposerModelPickerUtils || (typeof require === 'function' ? require('../chat/renderer-composer-model-picker-utils') : null);
  const shownModel = (id) => modelNames()?.displayModelId(id) || id;

  function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : 0;
  }

  function formatInteger(value) {
    return Math.round(finiteNumber(value)).toLocaleString(globalThis.jennyI18n?.tag?.());
  }

  function formatRate(value) {
    if (value === null || value === undefined || value === '') return '—';
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number.toFixed(1) : '—';
  }

  function formatTtft(value) {
    const number = finiteNumber(value);
    if (!number) return '—';
    const seconds = number / 1000;
    return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)}s`;
  }

  function formatDuration(value) {
    const number = finiteNumber(value);
    if (number < 1000) return `${Math.round(number)}ms`;
    if (number < 60000) return `${(number / 1000).toFixed(1)}s`;
    if (number < 3600000) return `${Math.floor(number / 60000)}m ${String(Math.floor((number % 60000) / 1000)).padStart(2, '0')}s`;
    return `${Math.floor(number / 3600000)}h ${Math.floor((number % 3600000) / 60000)}m`;
  }

  function formatTimestamp(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return jt('diagnostics.usage.unknownTime', 'Unknown time');
    const elapsed = Date.now() - date.getTime();
    if (elapsed >= 0 && elapsed < 60000) return jt('diagnostics.usage.justNow', 'just now');
    if (elapsed >= 0 && elapsed < 3600000) return jtn('diagnostics.usage.minutesAgo', Math.floor(elapsed / 60000), { count: Math.floor(elapsed / 60000) }, '{count}m ago', '{count}m ago');
    if (elapsed >= 0 && elapsed < 86400000) return jtn('diagnostics.usage.hoursAgo', Math.floor(elapsed / 3600000), { count: Math.floor(elapsed / 3600000) }, '{count}h ago', '{count}h ago');
    return date.toLocaleString(globalThis.jennyI18n?.tag?.(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...globalThis.jennyI18n?.timeOptions?.() });
  }

  function formatCost(value) {
    const number = finiteNumber(value);
    if (!number) return '$0.00';
    if (number < 0.01) return `$${number.toFixed(4)}`;
    return `$${number.toFixed(2)}`;
  }

  function plural(count, singular, pluralForm) {
    return `${formatInteger(count)} ${Number(count) === 1 ? singular : (pluralForm || `${singular}s`)}`;
  }

  // The spend surfaces show only for a scope with an estimate: a turn's, a helper call's or a chat summary's.
  function hasSpend(totals) {
    return finiteNumber(totals?.cost_coverage?.estimated_cost_turns) > 0 || finiteNumber(totals?.estimated_cost_usd) > 0;
  }

  const hasAuxiliary = (totals) => ['helper', 'summary', 'assist']
    .some((kind) => finiteNumber(totals?.auxiliary?.[kind]?.calls) > 0);

  function creditLine(credit) {
    const provider = credit.label || credit.instanceId;
    const out = Boolean(credit.outAt) && !(Number(credit.estimateUsd) > 0);
    return {
      text: out
        ? jt('usage.spend.creditOut', 'out of credit on {provider}', { provider })
        : jt('usage.spend.creditLeft', 'about {amount} credit left on {provider}', { amount: formatCost(credit.estimateUsd), provider }),
      low: out || credit.low === true,
    };
  }

  function buildSpendTileMarkup(totals, credits) {
    if (!hasSpend(totals)) return '';
    const list = Array.isArray(credits) ? credits : [];
    const pricedTurns = finiteNumber(totals.cost_coverage?.estimated_cost_turns);
    let note = pricedTurns
      ? jt('usage.spend.listPrices', '{count} cloud turns · list prices', { count: formatInteger(pricedTurns) })
      : jt('usage.spend.auxiliaryOnlyV2', 'helper calls, summaries and other small calls · list prices');
    let noteClass = '';
    let title = '';
    if (list.length) {
      const lead = creditLine(list[0]);
      note = lead.text;
      noteClass = lead.low ? ' usage-stat-note--low' : '';
      if (list.length > 1) title = jt('usage.spend.creditOthers', 'Also: {list}', { list: list.slice(1).map((credit) => creditLine(credit).text).join('; ') });
    }
    return `<div class="usage-stat usage-stat--spend"${title ? ` title="${escapeHtml(title)}"` : ''}>`
      + `<span class="usage-stat-label">${escapeHtml(jt('usage.spend.label', 'Estimated spend'))}</span>`
      + `<div class="usage-stat-value">${escapeHtml(formatCost(totals.estimated_cost_usd))}</div>`
      + `<div class="usage-stat-note${noteClass}">${escapeHtml(note)}</div></div>`;
  }

  function actionButton(inventory, options) {
    const render = inventory && inventory.actionButton;
    return typeof render === 'function' ? render(options) : '';
  }

  function buildScopeMarkup(inventory, value) {
    const render = inventory && inventory.segmentedControl;
    if (typeof render !== 'function') return '';
    return render({
      id: 'usage-scope',
      ariaLabel: jt('usage.scopeLabel', 'Usage scope'),
      value: value || 'today',
      options: [
        { value: 'session', label: jt('usage.scopeThisChat', 'This chat') },
        { value: 'today', label: jt('usage.scopeToday', 'Today') },
        { value: 'all', label: jt('usage.scopeAllRetained', 'All retained') },
      ],
    });
  }

  function outcomeCounts(totals) {
    const source = totals && totals.outcomes || {};
    return {
      failed: finiteNumber(source.error),
      stopped: ['cancelled', 'interrupted', 'preempted', 'denied', 'timeout']
        .reduce((sum, key) => sum + finiteNumber(source[key]), 0),
    };
  }

  function buildStatsMarkup(totals, outcomeOnly, options) {
    const data = totals || {};
    const speed = data.speed || {};
    const rate = speed.tokens_per_second || {};
    const firstToken = speed.ttft_ms || {};
    const outcomes = outcomeCounts(data);
    const outcomeParts = [];
    if (outcomes.stopped) outcomeParts.push(jt('diagnostics.usage.stoppedCount', '{count} stopped', { count: formatInteger(outcomes.stopped) }));
    if (outcomes.failed) outcomeParts.push(jt('diagnostics.usage.failedCount', '{count} failed', { count: formatInteger(outcomes.failed) }));
    const outcomeFilter = outcomeParts.length
      ? `<span class="usage-stat-note usage-stat-note--action" role="button" tabindex="0" data-usage-outcome-filter aria-pressed="${outcomeOnly ? 'true' : 'false'}">${escapeHtml(outcomeParts.join(' · '))}</span>`
      : '<span class="usage-stat-note">' + escapeHtml(jt('diagnostics.usage.allCompleted', 'all completed')) + '</span>';
    const measured = finiteNumber(speed.measured_turns);
    const ttftMeasured = finiteNumber(firstToken.measured_turns);
    const missingMeasured = Math.max(finiteNumber(data.turn_count) - measured, 0);
    const rateDetail = measured
      ? (missingMeasured ? jt('diagnostics.usage.speedRangeNotMeasured', 'p10–p90 {p10}–{p90} tok/s · {count} not measured', { p10: formatRate(rate.p10), p90: formatRate(rate.p90), count: formatInteger(missingMeasured) }) : `p10–p90 ${formatRate(rate.p10)}–${formatRate(rate.p90)} tok/s`)
      : jt('diagnostics.usage.notReportedByProvider', 'not reported by this provider');
    const tile = buildSpendTileMarkup(data, options && options.credits);
    return tile + [
      ['Tokens', formatInteger(data.total_tokens), '', jt('diagnostics.usage.tokensInOut', '{input} in · {output} out', { input: formatInteger(data.input_tokens), output: formatInteger(data.output_tokens) })],
      ['Speed', measured ? formatRate(rate.median) : '—', measured ? 'tok/s' : '', rateDetail],
      ['Turns', formatInteger(data.turn_count), '', outcomeFilter],
      [jt('diagnostics.usage.firstToken', 'First token'), ttftMeasured ? formatTtft(firstToken.median) : '—', '', ttftMeasured
        ? (ttftMeasured < finiteNumber(data.turn_count) ? jt('diagnostics.usage.medianWaitNotMeasured', 'median wait · {count} not measured', { count: formatInteger(finiteNumber(data.turn_count) - ttftMeasured) }) : jt('diagnostics.usage.medianWait', 'median wait'))
        : jt('diagnostics.usage.notReportedByProvider', 'not reported by this provider')],
    ].map(([label, value, unit, detail]) => (
      `<div class="usage-stat"><span class="usage-stat-label">${escapeHtml(label)}</span>`
      + `<div class="usage-stat-value${value === '—' ? ' usage-none' : ''}">${escapeHtml(value)}`
      + (unit ? ` <span class="usage-stat-unit">${escapeHtml(unit)}</span>` : '')
      + '</div>'
      + (typeof detail === 'string' && detail.startsWith('<span') ? detail : `<div class="usage-stat-note">${escapeHtml(detail)}</div>`)
      + '</div>'
    )).join('');
  }

  function sortedModels(totals) {
    return Object.entries(totals && totals.models || {}).map(([model, bucket]) => ({ model, ...bucket }))
      .sort((a, b) => finiteNumber(b.turn_count) - finiteNumber(a.turn_count)
        || String(a.model || '').localeCompare(String(b.model || '')))
      .slice(0, 8);
  }

  function buildModelTableMarkup(totals, selectedModel) {
    const rows = sortedModels(totals);
    if (!rows.length) return '<p class="usage-empty-inline">' + escapeHtml(jt('diagnostics.usage.noModelUsage', 'No model usage in this scope.')) + '</p>';
    const showSpend = hasSpend(totals);
    const spendCell = (row) => {
      if (finiteNumber(row.estimated_cost_usd) > 0) return `<td class="usage-cell-num usage-col-spend">${escapeHtml(formatCost(row.estimated_cost_usd))}</td>`;
      // The service marks a model that ran in the cloud (buildTotals); any other ran on this PC.
      const title = row.cloud === true
        ? jt('usage.spend.noListPrice', 'No list price')
        : jt('usage.spend.runsHere', 'Runs on this PC');
      return `<td class="usage-cell-num usage-col-spend usage-none" title="${escapeHtml(title)}">—</td>`;
    };
    const body = rows.map((row) => {
      const model = String(row.model || jt('diagnostics.usage.unknownModel', 'Unknown model'));
      const pressed = model === selectedModel;
      return `<tr role="button" tabindex="0" data-usage-model="${escapeHtml(model)}" aria-pressed="${pressed ? 'true' : 'false'}">`
        + `<th scope="row" title="${escapeHtml(model)}">${escapeHtml(shownModel(model))}</th>`
        + `<td class="usage-cell-num">${formatInteger(row.turn_count)}</td><td class="usage-cell-num">${formatInteger(row.total_tokens)}</td>`
        + (showSpend ? spendCell(row) : '')
        + `<td class="usage-cell-num">${escapeHtml(row.speed?.measured_turns ? formatRate(row.speed?.tokens_per_second?.median) : '—')}</td>`
        + `<td class="usage-cell-num">${escapeHtml(formatTtft(row.speed?.ttft_ms?.median))}</td>`
        + `<td class="usage-cell-num usage-col-time">${escapeHtml(formatDuration(row.duration_ms))}</td></tr>`;
    }).join('');
    const totalModels = Object.keys(totals && totals.models || {}).length;
    const overflow = totalModels > rows.length
      ? '<div class="usage-model-overflow">' + escapeHtml(jt('diagnostics.usage.moreModels', 'and {count} more models — export for the full list', { count: formatInteger(totalModels - rows.length) })) + '</div>'
      : '';
    return '<table class="usage-table usage-model-table">'
      + '<caption class="sr-only">' + escapeHtml(jt('diagnostics.usage.modelTableCaption', 'Usage by model. Select a row to filter recent turns.')) + '</caption>'
      + '<thead><tr><th scope="col">Model</th><th scope="col" class="usage-cell-num">Turns</th><th scope="col" class="usage-cell-num">Tokens</th>' + (showSpend ? '<th scope="col" class="usage-cell-num usage-col-spend">' + escapeHtml(jt('usage.spend.column', 'Est. spend')) + '</th>' : '') + '<th scope="col" class="usage-cell-num">Tok/s</th><th scope="col" class="usage-cell-num">' + escapeHtml(jt('diagnostics.usage.firstToken', 'First token')) + '</th><th scope="col" class="usage-cell-num usage-col-time">Time</th></tr></thead>'
      + `<tbody>${body}</tbody></table>${overflow}`;
  }

  function outcomeLabel(row) {
    const outcome = String(row && row.outcome || 'complete');
    if (outcome === 'complete') return '';
    if (outcome === 'error') return 'failed';
    return outcome.charAt(0).toUpperCase() + outcome.slice(1);
  }

  function buildRowActions(inventory, row) {
    const actions = [];
    if (row.session_id) {
      actions.push(actionButton(inventory, {
        label: jt('usage.chatAction', 'chat'), variant: 'ghost', size: 'sm', className: 'usage-link',
        dataset: { 'usage-action': 'chat', 'session-id': String(row.session_id) },
        ariaLabel: jt('usage.openChatLabel', 'Open chat'),
        title: jt('usage.openChatTitle', 'Open this chat'),
      }));
    }
    if (row.stream_id) {
      actions.push(actionButton(inventory, {
        label: jt('usage.traceAction', 'trace'), variant: 'ghost', size: 'sm', className: 'usage-link',
        dataset: {
          'usage-action': 'trace',
          'stream-id': String(row.stream_id),
          'trace-id': String(row.trace_id || ''),
          'session-id': String(row.session_id || ''),
        },
        ariaLabel: jt('usage.openDiagnosticsTraceLabel', 'Open diagnostics trace'),
        title: jt('usage.openDiagnosticsTraceTitle', 'Open the diagnostics trace for this turn'),
      }));
    }
    return actions.filter(Boolean).join('');
  }

  function buildRecentRowsMarkup(inventory, rows, filteredEmpty) {
    if (!rows.length) {
      const message = filteredEmpty ? jt('diagnostics.usage.noRetainedTurnsMatchFilters', 'No retained turns match these filters.') : jt('diagnostics.usage.noRetainedTurns', 'No retained turns in this scope.');
      return `<tr><td colspan="7" class="usage-table-empty">${escapeHtml(filteredEmpty ? jt('diagnostics.usage.noTurnsMatchFilter', 'No turns match this filter.') : message)}</td></tr>`;
    }
    return rows.map((row) => {
      const detail = String(row.outcome_detail || '');
      const estimated = row.estimated === true ? ' <span class="usage-est">est.</span>' : '';
      const generationDuration = finiteNumber(row.generation_duration_ms);
      const speed = generationDuration > 0 ? finiteNumber(row.generation_tokens) * 1000 / generationDuration : null;
      const outcome = outcomeLabel(row);
      const modelLabel = row.model || jt('diagnostics.usage.unknownModelCell', 'Unknown');
      return '<tr>'
        + `<td>${escapeHtml(formatTimestamp(row.recorded_at))}</td>`
        + `<td><span class="usage-model-cell"><span class="usage-model" title="${escapeHtml(modelLabel)}">${escapeHtml(shownModel(modelLabel))}</span>${outcome ? `<span class="usage-outcome" data-outcome="${escapeHtml(row.outcome)}"${detail ? ` title="${escapeHtml(detail)}"` : ''}>${escapeHtml(outcome)}</span>` : ''}</span></td>`
        + `<td class="usage-cell-num${row.estimated ? ' usage-cell-muted' : ''}">${formatInteger(row.input_tokens)} / ${formatInteger(row.output_tokens)}${estimated}</td>`
        + `<td class="usage-cell-num">${escapeHtml(formatRate(speed))}</td>`
        + `<td class="usage-cell-num usage-col-ttft">${escapeHtml(generationDuration > 0 ? formatTtft(row.ttft_ms) : '—')}</td>`
        + `<td class="usage-cell-num">${escapeHtml(formatDuration(row.duration_ms))}</td>`
        + `<td class="usage-row-actions">${buildRowActions(inventory, row)}</td></tr>`;
    }).join('');
  }

  function buildRecentTableMarkup(inventory, rows, filteredEmpty) {
    return '<table class="usage-table usage-recent-table">'
      + '<caption class="sr-only">' + escapeHtml(jt('diagnostics.usage.recentTurnsCaption', 'Recent turns, newest first.')) + '</caption>'
      + '<thead><tr><th scope="col">When</th><th scope="col">Model</th><th scope="col" class="usage-cell-num">In / out</th><th scope="col" class="usage-cell-num">Tok/s</th><th scope="col" class="usage-cell-num usage-col-ttft">' + escapeHtml(jt('diagnostics.usage.firstToken', 'First token')) + '</th><th scope="col" class="usage-cell-num">Total</th><th scope="col">Open</th></tr></thead>'
      + `<tbody data-usage-recent-body>${buildRecentRowsMarkup(inventory, rows, filteredEmpty)}</tbody></table>`;
  }

  // Helper calls, chat summaries and assist calls (row 166): what is in the figures above, and what is missing from them.
  function auxiliaryNotes(auxiliary) {
    const notes = [];
    const included = (bucket) => {
      const tokens = formatInteger(bucket.total_tokens);
      return finiteNumber(bucket.cost_usd) > 0
        ? jt('usage.auxiliary.tokensAndCost', '{tokens} tokens, {cost}', { tokens, cost: formatCost(bucket.cost_usd) })
        : jt('usage.auxiliary.tokens', '{tokens} tokens', { tokens });
    };
    const { helper = {}, summary = {}, assist = {} } = auxiliary;
    if (finiteNumber(helper.calls) > finiteNumber(helper.unreported_calls)) notes.push(jt('usage.auxiliary.helpers', 'Includes helper calls: {amount}.', { amount: included(helper) }));
    if (finiteNumber(summary.calls) > finiteNumber(summary.unreported_calls)) notes.push(jt('usage.auxiliary.summaries', 'Includes chat summaries: {amount}.', { amount: included(summary) }));
    if (finiteNumber(assist.calls) > finiteNumber(assist.unreported_calls)) notes.push(jt('usage.auxiliary.assists', 'Includes suggestions, prompt improvements and commit messages: {amount}.', { amount: included(assist) }));
    if (finiteNumber(helper.unreported_calls) + finiteNumber(summary.unreported_calls) + finiteNumber(assist.unreported_calls) > 0) {
      notes.push(jt('usage.auxiliary.notReportedV2', 'Some helper calls, chat summaries or other small calls did not report their tokens, so they are not in these totals.'));
    }
    if (finiteNumber(auxiliary.cloud_unpriced_calls) > 0) {
      notes.push(jt('usage.auxiliary.unpricedV2', 'Some helper calls, chat summaries or other small calls ran on a cloud model with no list price, so no spend is shown for them.'));
    }
    const since = new Date(auxiliary.missing_before || NaN);
    if (Number.isFinite(since.getTime())) {
      notes.push(jt('usage.auxiliary.missingBeforeV2', 'Some helper calls, chat summaries or other small calls from before {date} were not recorded.', {
        date: since.toLocaleDateString(globalThis.jennyI18n?.tag?.(), { year: 'numeric', month: 'short', day: 'numeric' }),
      }));
    }
    return notes;
  }

  function buildFootnotesMarkup(totals, options) {
    const data = totals || {};
    const total = finiteNumber(data.turn_count);
    const auxiliary = data.auxiliary || {};
    if (!total && !hasAuxiliary(data)) return '';
    const coverage = data.cost_coverage || {};
    const notes = [];
    const estimated = finiteNumber(data.estimated_turns);
    if (estimated) notes.push(jt('diagnostics.usage.estimatedTokenCounts', '{estimated} of {total} turns use estimated token counts.', { estimated: formatInteger(estimated), total: formatInteger(total) }));
    const unpriced = finiteNumber(coverage.cloud_unpriced_turns);
    if (hasSpend(data)) {
      notes.push(jt('usage.spend.estimateNote', 'Spend is estimated from each model\u2019s list price, cache savings included. It is not your invoice.'));
      if (unpriced) notes.push(jt('usage.spend.unpricedNote', '{count} cloud turns have no list price, so they are not in the estimate.', { count: formatInteger(unpriced) }));
      if (options && options.sessionWindowLimited) notes.push(jt('usage.spend.windowLimited', 'Older turns of this chat are no longer kept, so this total may be low.'));
    } else if (unpriced) {
      notes.push(jt('usage.spend.unpricedOnlyNote', '{count} cloud turns have no list price, so no spend is shown for them.', { count: formatInteger(unpriced) }));
    }
    if (finiteNumber(coverage.provider_reported_turns) > 0) {
      notes.push(jt('usage.spend.providerReported', 'Provider-reported spend: {spend} across {turns} turns.', { spend: formatCost(data.provider_cost_usd), turns: formatInteger(coverage.provider_reported_turns) }));
    }
    // Only when every turn and helper call ran locally: a turn with no known provider is not claimed as free.
    if (total && finiteNumber(coverage.local_zero_turns) === total && !finiteNumber(auxiliary.cloud_calls)) {
      notes.push(jt('usage.spend.localOnly', 'All {count} turns ran on this PC, so there is nothing to pay.', { count: formatInteger(total) }));
    }
    notes.push(...auxiliaryNotes(auxiliary));
    return notes.map((note) => `<div class="usage-footnote">${escapeHtml(note)}</div>`).join('');
  }

  // Spend by day: today first. Shown only when the scope has estimates and some day carries spend.
  function dayLabel(date, index) {
    if (index === 0) return jt('usage.spend.today', 'Today');
    const [year, month, day] = String(date).split('-').map(Number);
    const when = new Date(year, month - 1, day);
    if (!Number.isFinite(when.getTime())) return String(date);
    const tag = globalThis.jennyI18n?.tag?.();
    // English reads day before month ("Sat 5 Dec"); other locales keep their own order.
    const parts = new Intl.DateTimeFormat(!tag || tag === 'en' ? 'en-GB' : tag, { weekday: 'short', day: 'numeric', month: 'short' }).formatToParts(when);
    return parts.filter((part) => part.type !== 'literal').map((part) => part.value).join(' ');
  }

  function hasSpendByDay(days) {
    return Array.isArray(days) && days.some((entry) => finiteNumber(entry && entry.estimated_cost_usd) > 0);
  }

  function buildSpendByDayMarkup(days) {
    if (!hasSpendByDay(days)) return '';
    const cell = (text) => `<td class="usage-cell-num${text === '—' ? ' usage-none' : ''}">${escapeHtml(text)}</td>`;
    const body = days.map((entry, index) => {
      const turns = finiteNumber(entry.cloud_turns);
      const cost = finiteNumber(entry.estimated_cost_usd);
      return `<tr><th scope="row">${escapeHtml(dayLabel(entry.date, index))}</th>${cell(turns ? formatInteger(turns) : '—')}${cell(cost > 0 ? formatCost(cost) : '—')}</tr>`;
    }).join('');
    const sumTurns = days.reduce((sum, entry) => sum + finiteNumber(entry.cloud_turns), 0);
    const sumCost = days.reduce((sum, entry) => sum + finiteNumber(entry.estimated_cost_usd), 0);
    return '<table class="usage-table usage-day-table">'
      + `<caption class="sr-only">${escapeHtml(jt('usage.spend.dayCaption', 'Estimated spend for each of the last 7 days.'))}</caption>`
      + `<thead><tr><th scope="col">${escapeHtml(jt('usage.spend.dayColumn', 'Day'))}</th><th scope="col" class="usage-cell-num">${escapeHtml(jt('usage.spend.cloudTurns', 'Cloud turns'))}</th><th scope="col" class="usage-cell-num">${escapeHtml(jt('usage.spend.column', 'Est. spend'))}</th></tr></thead>`
      + `<tbody>${body}</tbody><tfoot><tr><th scope="row">${escapeHtml(jt('usage.spend.last7', 'Last 7 days'))}</th>${cell(formatInteger(sumTurns))}${cell(formatCost(sumCost))}</tr></tfoot></table>`;
  }

  function buildRecentMetaMarkup(inventory, meta) {
    const shown = finiteNumber(meta.shown);
    const matched = finiteNumber(meta.matched);
    const retained = finiteNumber(meta.retained);
    const filters = [];
    if (meta.selectedModel) filters.push(meta.selectedModel);
    if (meta.outcomeOnly) filters.push(jt('diagnostics.usage.failedOrStopped', 'failed or stopped'));
    const total = filters.length ? matched : retained;
    const copy = (shown < total
      ? jt('diagnostics.usage.shownOfTurns', '{shown} of {total} turns', { shown: formatInteger(shown), total: formatInteger(total) })
      : jt('diagnostics.usage.allShown', '{turnLabel} · all shown', { turnLabel: plural(total, 'turn') }))
      + (filters.length ? ` · ${filters.join(' · ')}` : '');
    const clear = filters.length ? actionButton(inventory, {
      label: jt('common.clear', 'Clear'), variant: 'ghost', size: 'sm', dataset: { 'usage-action': 'clear-filters' },
    }) : '';
    return `<span>${escapeHtml(copy)}</span>${clear}`;
  }

  function buildMoreMarkup(inventory, visible, matched) {
    if (visible >= matched) return '';
    return actionButton(inventory, {
      label: jt('usage.showMore', 'Show 50 more'),
      variant: 'ghost', size: 'sm', dataset: { 'usage-action': 'more' },
    });
  }

  function buildActionsMarkup(inventory, busyAction) {
    return actionButton(inventory, {
      label: busyAction === 'export' ? jt('usage.exporting', 'Exporting…') : jt('usage.exportCsv', 'Export CSV'),
      variant: 'secondary', size: 'sm', disabled: Boolean(busyAction),
      dataset: { 'usage-action': 'export' },
    }) + actionButton(inventory, {
      label: busyAction === 'clear' ? jt('usage.clearing', 'Clearing…') : jt('usage.clearHistory', 'Clear history'),
      variant: 'danger', size: 'sm', disabled: Boolean(busyAction),
      dataset: { 'usage-action': 'clear' },
    });
  }

  function csvCell(value) {
    const text = value === true ? 'true' : value === false ? 'false' : String(value == null ? '' : value);
    const safeText = /^\s*[=+\-@]/u.test(text) ? `'${text}` : text;
    return /[",\r\n]/.test(safeText) ? `"${safeText.replace(/"/g, '""')}"` : safeText;
  }

  function buildCsv(rows) {
    const lines = [CSV_COLUMNS.join(',')];
    for (const row of Array.isArray(rows) ? rows : []) {
      lines.push(CSV_COLUMNS.map((column) => csvCell(row && row[column])).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
  }

  return {
    CSV_COLUMNS,
    escapeHtml,
    formatInteger,
    formatRate,
    formatTtft,
    formatDuration,
    formatTimestamp,
    formatCost,
    buildScopeMarkup,
    hasAuxiliary,
    hasSpend,
    hasSpendByDay,
    buildSpendByDayMarkup,
    buildStatsMarkup,
    buildModelTableMarkup,
    buildRecentRowsMarkup,
    buildRecentTableMarkup,
    buildFootnotesMarkup,
    buildRecentMetaMarkup,
    buildMoreMarkup,
    buildActionsMarkup,
    buildCsv,
  };
});
