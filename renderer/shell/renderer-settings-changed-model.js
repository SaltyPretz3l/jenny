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
    if (d.kind === 'boolean') return value === true ? words.on : words.off;
    if (value == null) return '';
    const described = call(input.describeValue, [Object.assign({}, d, { default: value, defaultSource: 'static' }), undefined]);
    return described || String(value);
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

  return { buildChangedModel, formatChangedText };
});
