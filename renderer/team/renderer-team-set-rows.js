/* Team tab: the settings line the project page and the Daily summary share (row 273). A thing a person can set is one line: its name,
 * how it is set now in plain words, and a button that opens its controls under it. The controls are drawn all the time and hidden while
 * the line is closed, so a redraw keeps what they hold.
 *
 * `rowHtml({ id, name, now, body, open, may, dataset })`: the line (`#teamRow-<id>` is its button; `may` false: the button says Show, not
 * Change; without `body` there is no button). `choiceHtml({ name, value, checked, disabled, label, help, describedBy })`: one of a set
 * of choices, each saying what it means. `listText(items)`, `someText(items, max)`: "a, b and c", and "a, b and 3 more". */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamSetRows = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // An inventory primitive: the barrel's, else its module (a Node test builds its own inventory).
  function prim(name, global, file, key) {
    const found = (globalThis.inventory || {})[name] || globalThis[global] || (typeof require === 'function' ? require('../inventory/' + file) : null);
    return typeof found === 'function' ? found : found[key];
  }
  const button = (o) => prim('actionButton', 'inventoryActionButton', 'action-button', 'actionButton')(o);
  const radio = (o) => prim('radio', 'inventoryCheckbox', 'checkbox', 'radio')(o);
  const toggleId = (id) => 'teamRow-' + id;

  function rowHtml({ id, name, now = '', body = '', open = false, may = true, dataset = {} }) {
    const more = 'teamRowMore-' + id;
    const label = open ? jt('team.setRow.close', 'Close') : may ? jt('team.setRow.change', 'Change') : jt('team.setRow.show', 'Show');
    const said = jt('team.setRow.actionFor', '{action}: {name}', { action: label, name });
    const toggle = body ? button({ label, ariaLabel: said, title: said, variant: 'ghost', size: 'sm', domId: toggleId(id), ariaExpanded: open, ariaControls: more, dataset }) : '';
    return '<div class="team-srow" data-set-row="' + escapeHtml(id) + '"' + (open ? ' data-open="true"' : '') + '><div class="team-srow__line"><span class="team-srow__name" dir="auto">' + escapeHtml(name) + '</span>'
      + '<span class="team-srow__now" data-row-now dir="auto">' + escapeHtml(now) + '</span>' + toggle + '</div>'
      + (body ? '<div class="team-srow__more" id="' + escapeHtml(more) + '"' + (open ? '' : ' hidden') + '>' + body + '</div>' : '') + '</div>';
  }

  function choiceHtml({ name, value, checked = false, disabled = false, label, help = '', describedBy = '' }) {
    return '<label class="team-choice"' + (disabled ? ' data-off="true"' : '') + '>' + radio({ name, value, checked, disabled, describedBy })
      + '<span class="team-choice__label" dir="auto">' + escapeHtml(label) + '</span>' + (help ? '<span class="team-choice__help" dir="auto">' + escapeHtml(help) + '</span>' : '') + '</label>';
  }

  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  function listText(items) {
    try { return new Intl.ListFormat(tag(), { type: 'conjunction' }).format(items); } catch (_error) { return items.join(', '); }
  }
  const someText = (items, max = 3) => (items.length <= max ? listText(items)
    : listText(items.slice(0, max - 1).concat(jt('team.setRow.more', '{count} more', { count: items.length - max + 1 }))));

  return { rowHtml, choiceHtml, toggleId, listText, someText };
});
