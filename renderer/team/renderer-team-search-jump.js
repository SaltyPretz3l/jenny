/* Team search, the "Jump to" group (row 221, list spec D4 A and C6): the names in the left column that hold what is
 * typed, drawn above the message results. Pure and stateless, no DOM.
 *
 * - `match(query, entries, max)`: `entries` is `[{ name, html }]`, the list's own rows (`html` is built and escaped by
 *   whoever holds the list, as text or as a function that answers it, called only for the rows drawn; `name` is only
 *   compared, never written into markup). A name matches when it holds every
 *   word of the query, case-insensitively (NFKC first, a leading `#` on a word is ignored). A name that starts with the
 *   query comes before one that only holds it, the given order otherwise; at most `max` (6). An empty query answers
 *   nothing; an entry without a text name and text markup is skipped.
 * - `groupHtml(matches)`: the "Jump to" heading and the rows, or '' for none.
 * - `messagesHeadHtml()`: the "Messages" heading that follows the group (no number: only a page is loaded). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamSearchJump = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const MAX = 6;

  const fold = (text) => String(text).normalize('NFKC').toLocaleLowerCase();
  const bare = (text) => text.replace(/^#+/, '');

  function match(query, entries, max = MAX) {
    const limit = Number.isInteger(max) && max > 0 ? max : MAX;
    const text = fold(query === undefined || query === null ? '' : query).trim();
    const whole = bare(text);
    const words = text.split(/\s+/).map(bare).filter(Boolean);
    if (!words.length || !Array.isArray(entries)) return [];
    const found = [];
    entries.forEach((entry, index) => {
      if (!entry || typeof entry.name !== 'string' || !['string', 'function'].includes(typeof entry.html)) return;
      const name = fold(entry.name);
      if (!words.every((word) => name.includes(word))) return;
      found.push({ entry, index, first: bare(name).startsWith(whole) ? 0 : 1 });
    });
    found.sort((a, b) => a.first - b.first || a.index - b.index);
    return found.slice(0, limit).map((item) => item.entry);
  }

  const heading = (text) => '<h3 class="team-panel__label"><span>' + escapeHtml(text) + '</span></h3>';

  function groupHtml(matches) {
    if (!Array.isArray(matches) || !matches.length) return '';
    const label = jt('team.search.jump', 'Jump to');
    return '<div class="team-goto" role="group" aria-label="' + escapeHtml(label) + '">' + heading(label)
      + matches.map((entry) => (typeof entry.html === 'function' ? entry.html() : entry.html)).join('') + '</div>';
  }

  function messagesHeadHtml() { return heading(jt('team.search.heading', 'Messages')); }

  return { match, groupHtml, messagesHeadHtml };
});
