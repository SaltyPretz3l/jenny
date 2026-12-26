/**
 * renderer/shell/renderer-settings-changed-model.js
 *
 * Pure logic for the "Changed settings" page: which settings differ from the way
 * Jenny ships them, grouped by Settings page, and the text "Copy as text" puts on
 * the clipboard. No DOM, no I/O, no state. The caller supplies every reader and
 * every word; "is it changed" and "what is the value called" stay with
 * isSettingModified / describeSettingDefaultValue (renderer-settings-field-descriptors.js),
 * which the caller passes in.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererSettingsChangedModel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function call(fn, args) {
    return typeof fn === 'function' ? fn.apply(null, args) : undefined;
  }

  function valueTextOf(d, value, input, words) {
    // An older row can hold the switch a choice used to be.
    if (d.kind === 'boolean' || typeof value === 'boolean') return value === true ? words.on : words.off;
    const described = call(input.describeValue, [Object.assign({}, d, { default: value, defaultSource: 'static', noMeta: false }), undefined]);
    if (described) return described;
    return value == null ? '' : String(value);
  }

  function buildEntry(d, index, pageIndex, input, words) {
    const page = call(input.pageOf, [d]);
    const order = pageIndex.get(page);
    if (order === undefined) return null;
    const live = call(input.liveDefault, [d]);
    const defaultText = d.kind === 'boolean' ? (d.default ? words.on : words.off) : (call(input.describeValue, [d, live]) || '');
    if (defaultText === '') return null;
    const read = call(input.readValue, [d]);
    if (!read || read.known !== true) return null;
    if (call(input.isModified, [d, read.value, live]) !== true) return null;
    return {
      order,
      index,
      entry: {
        id: d.id,
        descriptor: d,
        page,
        pageLabel: call(input.pageLabel, [page]),
        label: call(input.labelOf, [d]),
        value: read.value,
        liveDefault: live,
        defaultText,
        valueText: valueTextOf(d, read.value, input, words),
        reason: String(call(input.reasonFor, [d]) || '').trim(),
        restart: Boolean(call(input.restartOwed, [d])),
        typed: d.kind === 'text',
      },
    };
  }

  function buildChangedModel(input) {
    const empty = { entries: [], groups: [], count: 0, resettable: 0 };
    if (!input || !Array.isArray(input.descriptors) || !Array.isArray(input.pageOrder)) return empty;
    const words = Object.assign({ on: 'On', off: 'Off' }, input.words);
    const pageIndex = new Map();
    input.pageOrder.forEach((pageId, i) => { if (!pageIndex.has(pageId)) pageIndex.set(pageId, i); });
    const found = [];
    input.descriptors.forEach((d, index) => {
      if (!d) return;
      try {
        const built = buildEntry(d, index, pageIndex, input, words);
        if (built) found.push(built);
      } catch (_error) { /* one unreadable record never hides the others */ }
    });
    found.sort((a, b) => (a.order - b.order) || (a.index - b.index));
    const entries = found.map((item) => item.entry);
    const groups = [];
    for (const entry of entries) {
      const last = groups[groups.length - 1];
      if (last && last.page === entry.page) last.entries.push(entry);
      else groups.push({ page: entry.page, label: entry.pageLabel, entries: [entry] });
    }
    return {
      entries,
      groups,
      count: entries.length,
      resettable: entries.filter((entry) => entry.reason === '').length,
    };
  }

  function formatChangedText(model, options) {
    const opts = options || {};
    const lines = [String(opts.header == null ? '' : opts.header)];
    for (const entry of (model && model.entries) || []) {
      const shown = entry.typed ? opts.typedText : entry.valueText;
      lines.push(entry.pageLabel + ' > ' + entry.label + ': ' + entry.defaultText + ' → ' + shown);
    }
    return lines.join('\n');
  }

  function localDayKey(date) {
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
  }

  function formatDayLabel(date, nowDate, localeTag, dayLabels) {
    const labels = dayLabels || { today: 'Today', yesterday: 'Yesterday' };
    const key = localDayKey(date);
    if (key === localDayKey(nowDate)) return labels.today;
    const prev = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1);
    if (key === localDayKey(prev)) return labels.yesterday;
    const sameYear = date.getFullYear() === nowDate.getFullYear();
    const opts = sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' };
    try {
      return new Intl.DateTimeFormat(localeTag || undefined, opts).format(date);
    } catch (_error) {
      return key;
    }
  }

  function formatTimeLabel(date, localeTag, use24HourTime) {
    try {
      return new Intl.DateTimeFormat(localeTag || undefined, {
        hour: '2-digit',
        minute: '2-digit',
        ...(use24HourTime ? { hourCycle: 'h23' } : {}), // off means the system's own format
      }).format(date);
    } catch (_error) {
      return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
    }
  }

  function buildRecentChangesModel(input) {
    const empty = { entries: [], days: [], count: 0 };
    if (!input || !Array.isArray(input.rawEntries) || !Array.isArray(input.pageOrder)) return empty;
    const words = Object.assign({ on: 'On', off: 'Off' }, input.words);
    const allowedPages = new Set(input.pageOrder);
    const nowDate = input.now instanceof Date ? input.now : new Date(input.now == null ? Date.now() : input.now);
    const entries = [];
    for (const raw of input.rawEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const d = call(input.getDescriptor, [raw.settingId]);
      if (!d) continue;
      const page = call(input.pageOf, [d]);
      if (!allowedPages.has(page)) continue;
      const date = new Date(raw.at);
      if (!Number.isFinite(date.getTime())) continue;
      let read;
      try { read = call(input.readValue, [d]); } catch (_error) { read = null; }
      const reason = String(call(input.reasonFor, [d]) || '').trim();
      const nonRestorable = raw.truncated === true || (d.id === 'appearanceThemeBundleSelect' && raw.before === 'custom');
      const canPutBack = raw.who !== 'put_back' && !nonRestorable && !reason && Boolean(read && read.known === true && read.value === raw.after);
      const dayKey = localDayKey(date);
      entries.push({
        id: String(raw.id || ''),
        at: raw.at,
        dayKey,
        dayLabel: formatDayLabel(date, nowDate, input.localeTag, input.dayLabels),
        timeLabel: formatTimeLabel(date, input.localeTag, Boolean(input.use24HourTime)),
        settingId: d.id,
        descriptor: d,
        page,
        pageLabel: call(input.pageLabel, [page]),
        label: call(input.labelOf, [d]),
        before: raw.before,
        after: raw.after,
        beforeText: valueTextOf(d, raw.before, input, words),
        afterText: valueTextOf(d, raw.after, input, words),
        who: raw.who,
        canPutBack,
      });
    }
    const days = [];
    for (const entry of entries) {
      const last = days[days.length - 1];
      if (last && last.dayKey === entry.dayKey) last.entries.push(entry);
      else days.push({ dayKey: entry.dayKey, dayLabel: entry.dayLabel, entries: [entry] });
    }
    return { entries, days, count: entries.length };
  }

  return { buildChangedModel, buildRecentChangesModel, formatChangedText };
});
