/**
 * renderer/inventory/text-field.js
 *
 * Inventory text-field primitive — labeled <input type="text|password|number"> or <textarea> (UMD).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.inventoryTextField = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  var jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  // Kept local: uninstall.html loads this primitive without renderer/shared/string-utils.js.
  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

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

  // Fields that hold one value per line pass each value on exactly as typed, so a space left at an end is invisible and
  // still reaches the program ("-u " is not "-u"). 'lines' checks both ends of every line; 'env' checks what follows the
  // first '=' of a NAME=value line, for a form that already trims the line itself. Blank lines are never values.
  var EDGE_SPACE = {
    lines: { start: /^[\s\u200b\u2060]+/, end: /[\s\u200b\u2060]+$/, keep: '' },
    env: { start: /^([^=]*=)[\s\u200b\u2060]+/, end: null, keep: '$1' },
  };
  var EDGE_SPACE_DELAY_MS = 600; // long enough that the space between two typed words never raises the note

  // [{ line, start, end }] for each value with a stray space, 1-based.
  function edgeSpaces(values, mode) {
    var rule = EDGE_SPACE[mode] || EDGE_SPACE.lines;
    return values.map(function (value, index) {
      var blank = !String(value).trim();
      return { line: index + 1, start: !blank && rule.start.test(value), end: !blank && Boolean(rule.end && rule.end.test(value)) };
    }).filter(function (row) { return row.start || row.end; });
  }

  function edgeSpaceText(rows) {
    if (!rows.length) return '';
    if (rows.length > 1) return jt('inventory.textField.edgeSpaceMany', 'Lines {lines} have extra spaces, which are sent as typed.', { lines: rows.map(function (row) { return row.line; }).join(', ') });
    return rows[0].end
      ? jt('inventory.textField.edgeSpaceEnd', 'Line {line} ends with a space, which is sent as typed.', { line: rows[0].line })
      : jt('inventory.textField.edgeSpaceStart', 'Line {line} has a space before its value, which is sent as typed.', { line: rows[0].line });
  }

  function edgeSpaceNoteFor(value, mode) { return edgeSpaceText(edgeSpaces(String(value).split(/\r?\n/), mode)); }

  function stripEdgeSpaces(value, mode) {
    var rule = EDGE_SPACE[mode] || EDGE_SPACE.lines;
    return String(value).split(/\r?\n/).map(function (line) {
      var kept = line.replace(rule.start, rule.keep);
      return rule.end ? kept.replace(rule.end, '') : kept;
    }).join('\n');
  }

  // Bound once per document; every field rendered with `edgeSpaces` is then covered.
  function initEdgeSpaceHandlers(doc) {
    if (!doc || doc.__invEdgeSpaceBound) return;
    doc.__invEdgeSpaceBound = true;
    var timers = new WeakMap();
    var paint = function (control) {
      var note = control.closest('.inv-text-field')?.querySelector('[data-inv-edge-note]');
      if (!note) return;
      var text = edgeSpaceNoteFor(control.value, control.dataset.invEdgeSpaces);
      var words = note.querySelector('[data-inv-edge-text]');
      if (words.textContent !== text) words.textContent = text;
      note.hidden = !text;
    };
    doc.addEventListener('input', function (event) {
      var control = event.target;
      if (!control?.dataset?.invEdgeSpaces) return;
      clearTimeout(timers.get(control));
      // A fixed line clears its note at once; a new note waits for a pause in the typing.
      if (!edgeSpaceNoteFor(control.value, control.dataset.invEdgeSpaces)) { paint(control); return; }
      timers.set(control, setTimeout(function () { if (control.isConnected) paint(control); }, EDGE_SPACE_DELAY_MS));
    });
    doc.addEventListener('click', function (event) {
      var button = event.target?.closest?.('[data-inv-edge-fix]');
      var control = button?.closest('.inv-text-field')?.querySelector('[data-inv-edge-spaces]');
      if (!control) return;
      event.preventDefault();
      control.value = stripEdgeSpaces(control.value, control.dataset.invEdgeSpaces);
      control.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
      control.focus();
    });
  }

  /**
   * Render a labeled text field.
   * @param {Object} opts
   * @param {string} opts.id - DOM id (sanitized token)
   * @param {string} [opts.label] - Visible label text
   * @param {string} [opts.value] - Current value
   * @param {string} [opts.placeholder] - Placeholder text
   * @param {boolean} [opts.multiline] - Render as <textarea> when true
   * @param {number} [opts.rows=3] - textarea rows. The AUTOSIZE FLOOR, not a
   *   ceiling: callers that grow the field from one line pass 1 so it never
   *   flashes a three-row box before their autosize runs. Ignored for <input>.
   * @param {boolean} [opts.spellcheck] - Emit an explicit spellcheck attribute.
   *   Omitted entirely when not a boolean, which leaves the platform default.
   * @param {string} [opts.type] - Input type: 'text' (default), 'password' or
   *   'number'. Any other value (or multiline:true) falls back to 'text'. Ignored
   *   for textarea.
   * @param {number} [opts.min] - number only: min attribute
   * @param {number} [opts.max] - number only: max attribute
   * @param {number} [opts.step] - number only: step attribute (a whole step
   *   also sets inputmode="numeric")
   * @param {number} [opts.maxLength] - maxlength attribute
   * @param {boolean} [opts.disabled] - Disabled state
   * @param {boolean} [opts.readonly] - Read-only state
   * @param {string} [opts.hint] - Help text rendered below the field
   * @param {string} [opts.ariaLabel] - Optional aria-label override
   * @param {string} [opts.describedBy] - Id of the help text, written as aria-describedby on the control
   * @param {string} [opts.className] - Extra class names
   * @param {Object<string,string>} [opts.dataset] - Extra data-* attrs
   * @param {string} [opts.edgeSpaces] - multiline only: 'lines' or 'env'. Says under the field when a value carries a
   *   stray space, with a button that removes it. The caller runs textField.initEdgeSpaceHandlers(document) once.
   * @returns {string} HTML string
   */
  function textField(opts) {
    var o = opts || {};
    var id = sanitizeToken(o.id, '');
    var label = String(o.label || '').trim();
    var value = String(o.value == null ? '' : o.value);
    var placeholder = String(o.placeholder || '');
    var hint = String(o.hint || '').trim();
    var inputType = o.type === 'password' || o.type === 'number' ? o.type : 'text';
    var numberAttr = function (name) {
      var raw = o[name];
      return inputType === 'number' && raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw))
        ? ' ' + name + '="' + Number(raw) + '"' : '';
    };
    var numberAttrs = numberAttr('min') + numberAttr('max') + numberAttr('step')
      + (inputType === 'number' && Number.isInteger(Number(o.step)) ? ' inputmode="numeric"' : '');
    var maxLength = Number.isFinite(Number(o.maxLength)) && Number(o.maxLength) > 0
      ? Math.floor(Number(o.maxLength))
      : null;
    var ariaLabel = String(o.ariaLabel || label || jt('inventory.textField.inputLabel', 'Text input'));
    var rows = Number.isFinite(Number(o.rows)) && Number(o.rows) >= 1
      ? Math.floor(Number(o.rows))
      : 3;
    var spellcheck = typeof o.spellcheck === 'boolean'
      ? ' spellcheck="' + (o.spellcheck ? 'true' : 'false') + '"'
      : '';
    var cls = 'inv-text-field';
    if (o.multiline) cls += ' inv-text-field--multiline';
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

    var edgeMode = o.multiline && Object.prototype.hasOwnProperty.call(EDGE_SPACE, o.edgeSpaces) ? o.edgeSpaces : '';
    var edgeText = edgeMode ? edgeSpaceNoteFor(value, edgeMode) : '';
    if (edgeMode) dataset += ' data-inv-edge-spaces="' + edgeMode + '"';

    var control;
    if (o.multiline) {
      control = '<textarea'
        + (id ? ' id="' + id + '"' : '')
        + ' dir="auto"'
        + ' class="inv-text-field-control"'
        + ' aria-label="' + escapeHtml(ariaLabel) + '"'
        + (o.describedBy ? ' aria-describedby="' + escapeHtml(String(o.describedBy)) + '"' : '')
        + (placeholder ? ' placeholder="' + escapeHtml(placeholder) + '"' : '')
        + (maxLength ? ' maxlength="' + maxLength + '"' : '')
        + (o.disabled === true ? ' disabled' : '')
        + (o.readonly === true ? ' readonly' : '')
        + spellcheck
        + ' rows="' + rows + '"'
        + dataset
        + '>'
        // The HTML parser drops one line feed right after <textarea>, so a value
        // that starts with one needs a sacrificial LF to keep it.
        + (/^\r?\n/.test(value) ? '\n' : '')
        + escapeHtml(value)
        + '</textarea>';
    } else {
      control = '<input'
        + (id ? ' id="' + id + '"' : '')
        + ' type="' + inputType + '"'
        + (inputType === 'text' ? ' dir="auto"' : '')
        + ' class="inv-text-field-control"'
        + ' value="' + escapeHtml(value) + '"'
        + ' aria-label="' + escapeHtml(ariaLabel) + '"'
        + (o.describedBy ? ' aria-describedby="' + escapeHtml(String(o.describedBy)) + '"' : '')
        + (placeholder ? ' placeholder="' + escapeHtml(placeholder) + '"' : '')
        + (maxLength && inputType !== 'number' ? ' maxlength="' + maxLength + '"' : '')
        + numberAttrs
        + (o.disabled === true ? ' disabled' : '')
        + (o.readonly === true ? ' readonly' : '')
        + spellcheck
        + dataset
        + '>';
    }

    return '<label class="' + cls + '"' + (id ? ' for="' + id + '"' : '') + '>'
      + (label ? '<span class="inv-text-field-label">' + escapeHtml(label) + '</span>' : '')
      + control
      + (hint ? '<span class="inv-text-field-hint">' + escapeHtml(hint) + '</span>' : '')
      + (edgeMode ? '<span class="inv-text-field-hint" role="status" data-inv-edge-note' + (edgeText ? '' : ' hidden') + '>'
        + '<span data-inv-edge-text>' + escapeHtml(edgeText) + '</span> <button type="button" class="btn btn--ghost btn--sm" data-inv-edge-fix>'
        + escapeHtml(jt('inventory.textField.edgeSpaceFix', 'Remove spaces')) + '</button></span>' : '')
      + '</label>';
  }

  textField.escapeHtml = escapeHtml;
  textField.sanitizeToken = sanitizeToken;
  textField.sanitizeClassName = sanitizeClassName;
  textField.edgeSpaces = edgeSpaces;
  textField.initEdgeSpaceHandlers = initEdgeSpaceHandlers;
  return textField;
});
