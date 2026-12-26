/**
 * renderer/inventory/select-field.js
 *
 * Inventory select-field primitive — labeled <select> (UMD).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.inventorySelectField = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function sanitizeToken(value, fallback) {
    var normalized = String(value || '').trim();
    return /^[A-Za-z0-9_-]+$/.test(normalized) ? normalized : fallback;
  }

  function sanitizeClassName(value) {
    return String(value || '')
      .trim()
      .split(/\s+/)
      .filter(function (token) {
        return /^[A-Za-z0-9_-]+$/.test(token);
      })
      .join(' ');
  }

  /**
   * Render just the <option> list. Split out so a caller that repopulates a
   * LIVE select in place (rather than rebuilding the whole field) produces
   * byte-identical markup to the initial render.
   *
   * Row 255: the list opens with the customizable-select trigger (Chromium's
   * appearance: base-select), whose <selectedcontent> mirrors the chosen option,
   * so a long label ellipsizes beside the shared chevron. A parser without
   * customizable select drops it as a parse error and keeps the options.
   * @param {Array<{value:string,label:string,disabled?:boolean}>} options
   * @param {string} current - The selected value
   * @returns {string} HTML string
   */
  var TRIGGER = '<button class="inv-select-field-trigger"><selectedcontent></selectedcontent></button>';

  function optionsMarkup(options, current) {
    return TRIGGER + listMarkup(options, current);
  }

  function listMarkup(options, current) {
    var list = Array.isArray(options) ? options : [];
    var selected = String(current == null ? '' : current);
    var rendered = '';
    for (var j = 0; j < list.length; j += 1) {
      var opt = list[j] || {};
      if (Array.isArray(opt.options)) {
        rendered += '<optgroup label="' + escapeHtml(opt.label || '') + '">' + listMarkup(opt.options, selected) + '</optgroup>';
        continue;
      }
      var optValue = String(opt.value == null ? '' : opt.value);
      var optLabel = String(opt.label == null ? optValue : opt.label);
      rendered += '<option'
        + ' value="' + escapeHtml(optValue) + '"'
        + (optValue === selected ? ' selected' : '')
        + (opt.disabled === true ? ' disabled' : '')
        + '>'
        + escapeHtml(optLabel)
        + '</option>';
    }
    return rendered;
  }

  /**
   * Render a labeled select field.
   * @param {Object} opts
   * @param {string} opts.id
   * @param {string} [opts.label]
   * @param {string} [opts.tooltip] - Optional tooltip on the labeled control
   * @param {string} [opts.value] - Currently selected value
   * @param {Array<{value:string,label:string,disabled?:boolean}>} [opts.options]
   * @param {boolean} [opts.disabled]
   * @param {string} [opts.hint]
   * @param {string} [opts.ariaLabel]
   * @param {string} [opts.describedBy] - Id of the help text, written as aria-describedby on the select
   * @param {string} [opts.className]
   * @param {Object<string,string>} [opts.dataset]
   * @returns {string} HTML string
   */
  function selectField(opts) {
    var o = opts || {};
    var id = sanitizeToken(o.id, '');
    var label = String(o.label || '').trim();
    var tooltip = typeof o.tooltip === 'string' ? escapeHtml(o.tooltip) : null;
    var hint = String(o.hint || '').trim();
    var ariaLabel = String(o.ariaLabel || label || 'Select');
    var current = String(o.value == null ? '' : o.value);
    var options = Array.isArray(o.options) ? o.options : [];
    var cls = 'inv-select-field';
    var extraClassName = sanitizeClassName(o.className);
    if (extraClassName) cls += ' ' + extraClassName;
    var dataset = '';
    if (o.dataset && typeof o.dataset === 'object') {
      var keys = Object.keys(o.dataset);
      for (var i = 0; i < keys.length; i += 1) {
        var rawKey = keys[i];
        if (!/^[a-z][a-z0-9-]*$/.test(rawKey)) continue;
        dataset += ' data-' + rawKey + '="' + escapeHtml(o.dataset[rawKey]) + '"';
      }
    }
    var rendered = optionsMarkup(options, current);
    var control = '<select'
      + (id ? ' id="' + id + '"' : '')
      + ' class="inv-select-field-control"'
      + ' aria-label="' + escapeHtml(ariaLabel) + '"'
      + (o.describedBy ? ' aria-describedby="' + escapeHtml(String(o.describedBy)) + '"' : '')
      + (o.disabled === true ? ' disabled' : '')
      + dataset
      + '>'
      + rendered
      + '</select>';
    return '<label class="' + cls + '"' + (id ? ' for="' + id + '"' : '')
      + (tooltip != null ? ' title="' + tooltip + '"' : '') + '>'
      + (label ? '<span class="inv-select-field-label">' + escapeHtml(label) + '</span>' : '')
      + control
      + (hint ? '<span class="inv-select-field-hint">' + escapeHtml(hint) + '</span>' : '')
      + '</label>';
  }

  var CUT_MARK = 'data-cut-tooltip';

  /* Row text the closed control cannot show in full becomes its tooltip; an authored one is left alone. */
  function syncCutTooltip(select, overList) {
    var ours = select.hasAttribute(CUT_MARK);
    if (!ours && select.hasAttribute('data-tooltip')) return;
    var shown = select.querySelector('selectedcontent') || select;
    var chosen = select.selectedOptions && select.selectedOptions[0];
    if (!overList && chosen && shown.scrollWidth > shown.clientWidth) {
      select.setAttribute('data-tooltip', chosen.textContent);
      select.setAttribute(CUT_MARK, '');
    } else if (ours) {
      select.removeAttribute('data-tooltip');
      select.removeAttribute(CUT_MARK);
    }
  }

  /* Delegated for every select. Install before the tooltip handlers on the same root:
   * they read the attribute in the same capture pass. */
  function initCutTooltipHandlers(rootEl) {
    function onEvent(e) {
      var select = e.target && e.target.closest ? e.target.closest('select') : null;
      if (!select || select.multiple || select.size > 1) return;
      syncCutTooltip(select, Boolean(e.target.closest('option, optgroup')));
      if (e.type === 'change' && globalThis.inventoryTooltip) globalThis.inventoryTooltip.refresh(select);
    }
    ['mouseenter', 'focusin', 'change'].forEach(function (type) { rootEl.addEventListener(type, onEvent, true); });
  }

  selectField.initCutTooltipHandlers = initCutTooltipHandlers;
  selectField.optionsMarkup = optionsMarkup;
  selectField.escapeHtml = escapeHtml;
  selectField.sanitizeToken = sanitizeToken;
  selectField.sanitizeClassName = sanitizeClassName;
  return selectField;
});
