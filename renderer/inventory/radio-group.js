/**
 * renderer/inventory/radio-group.js
 *
 * Inventory choice-input and inline text-input primitives (UMD) for structured
 * question groups, search/filter inputs, and opt-in checkboxes rendered via HTML strings.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.inventoryRadioGroup = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const escapeHtml = (globalThis.stringUtils || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function sanitizeClassName(value) {
    return String(value || '')
      .trim()
      .split(/\s+/)
      .filter(function (token) { return /^[A-Za-z0-9_-]+$/.test(token); })
      .join(' ');
  }

  function sanitizeDomId(value) {
    var normalized = String(value || '').trim();
    return /^[A-Za-z][A-Za-z0-9_.:-]*$/.test(normalized) ? normalized : '';
  }

  function renderAttrs(attrs) {
    if (!attrs || typeof attrs !== 'object') return '';
    var out = '';
    var keys = Object.keys(attrs);
    for (var i = 0; i < keys.length; i += 1) {
      var name = String(keys[i] || '').trim();
      if (!/^(?:data-|aria-)[a-z][a-z0-9-]*$/.test(name)) continue;
      var val = attrs[name];
      if (val === false || val == null) continue;
      if (val === true) out += name.indexOf('aria-') === 0 ? ' ' + name + '="true"' : ' ' + name;
      else out += ' ' + name + '="' + escapeHtml(val) + '"';
    }
    return out;
  }

  /**
   * Render a radio or checkbox `<input>` element.
   */
  function choiceInput(opts) {
    var o = opts || {};
    var type = o.type === 'checkbox' ? 'checkbox' : 'radio';
    var domId = sanitizeDomId(o.id || o.domId);
    var cls = sanitizeClassName(o.className);
    return '<input type="' + type + '"'
      + (domId ? ' id="' + escapeHtml(domId) + '"' : '')
      + (cls ? ' class="' + escapeHtml(cls) + '"' : '')
      + (o.name ? ' name="' + escapeHtml(o.name) + '"' : '')
      + (o.value !== undefined ? ' value="' + escapeHtml(o.value) + '"' : '')
      + (o.checked === true ? ' checked' : '')
      + (o.disabled === true ? ' disabled' : '')
      + (o.ariaLabel ? ' aria-label="' + escapeHtml(o.ariaLabel) + '"' : '')
      + renderAttrs(o.attrs)
      + '>';
  }

  /**
   * Render an inline text/search `<input>` element.
   */
  function textInput(opts) {
    var o = opts || {};
    var type = o.type === 'search' ? 'search' : 'text';
    var domId = sanitizeDomId(o.id || o.domId);
    var cls = sanitizeClassName(o.className);
    return '<input type="' + type + '"'
      + (domId ? ' id="' + escapeHtml(domId) + '"' : '')
      + (cls ? ' class="' + escapeHtml(cls) + '"' : '')
      + (o.name ? ' name="' + escapeHtml(o.name) + '"' : '')
      + (o.value !== undefined ? ' value="' + escapeHtml(o.value) + '"' : '')
      + (o.placeholder ? ' placeholder="' + escapeHtml(o.placeholder) + '"' : '')
      + (typeof o.spellcheck === 'boolean' ? ' spellcheck="' + String(o.spellcheck) + '"' : '')
      + (o.autocomplete ? ' autocomplete="' + escapeHtml(o.autocomplete) + '"' : '')
      + (Number.isInteger(o.maxlength) && o.maxlength > 0 ? ' maxlength="' + o.maxlength + '"' : '')
      + (o.disabled === true ? ' disabled' : '')
      + (o.ariaLabel ? ' aria-label="' + escapeHtml(o.ariaLabel) + '"' : '')
      + renderAttrs(o.attrs)
      + '>';
  }

  return Object.freeze({
    choiceInput: choiceInput,
    textInput: textInput,
  });
});
