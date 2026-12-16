/* The words and markup around a staged file's chip (audit 2026-12-14, R1 and R3), split out of renderer-team-attach.js.
 * - `shortName(name)`: a long name cut in the middle, never at the end: the start, an ellipsis, the last few characters of the name
 *   and its extension ("very-long-report…final.pdf"), so two names that differ only by extension or suffix stay apart. Cut by code
 *   point, never inside a surrogate pair.
 * - `nameHtml(name)`: the chip's name as markup. A short name is plain text; a cut one is the short form hidden from a screen reader
 *   plus the whole name in a visually hidden span, so the accessible name is always the whole name.
 * - `cueOf(file, lineText)`: what the live region says about a file now, `{ key, text }`, or null. The key makes it said once.
 * - `withReason(buttonHtml, id, reason)`: the paperclip with its reason in the page beside it (the button is described by it).
 * Names are text: escaped in markup, never part of a path, URL or selector. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamAttachChip = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const NAME_SHOWN = 28; // code points a chip shows before it cuts the middle
  const TAIL = 5; // the last characters of the name before its extension
  const EXTENSION = /\.[^.\s/\\]{1,8}$/;

  function shortName(name, max = NAME_SHOWN) {
    const chars = Array.from(String(name == null ? '' : name));
    if (chars.length <= max) return chars.join('');
    const text = chars.join('');
    const found = EXTENSION.exec(text);
    const ext = found && found[0].length < chars.length ? Array.from(found[0]) : [];
    const stem = chars.slice(0, chars.length - ext.length);
    const tail = stem.slice(-(ext.length ? TAIL : TAIL + 3));
    const head = stem.slice(0, Math.max(1, max - 1 - tail.length - ext.length));
    return head.join('') + '…' + tail.join('') + ext.join('');
  }

  function nameHtml(name) {
    const full = String(name == null ? '' : name);
    const short = shortName(full);
    if (short === full) return escapeHtml(full);
    return '<span aria-hidden="true">' + escapeHtml(short) + '</span><span class="team-staged__sr sr-only">' + escapeHtml(full) + '</span>';
  }


  // A failure or an expiry is said once for the reason it has; a Retry says it is trying again once, and the upload it started says it
  // is done. A file waiting or uploading for the first time says nothing: the chip's second line and Send's hint already carry that.
  function cueOf(file, lineText) {
    const name = file.name;
    if (file.state === 'failed' || file.state === 'expired') {
      file.retrying = false;
      return { key: file.state + '|' + (file.error && file.error.reason ? file.error.reason : ''), text: name + ': ' + lineText };
    }
    if (!file.retrying) return null;
    if (file.state === 'waiting' || file.state === 'uploading') return { key: 'retry', text: jt('team.attach.sayRetry', 'Trying {name} again', { name }) };
    if (file.state === 'ready') {
      file.retrying = false;
      return { key: 'again', text: jt('team.attach.sayUploaded', '{name} uploaded', { name }) };
    }
    return null;
  }

  // `id`: the reason's DOM id. The reason is always in the page, empty when there is none; the stylesheet shows it on hover and focus.
  function withReason(buttonHtml, id, reason) {
    return '<span class="team-attach">' + buttonHtml + '<span class="team-attach__reason" id="' + escapeHtml(id) + '" dir="auto">' + escapeHtml(reason || '') + '</span></span>';
  }

  return { shortName, nameHtml, cueOf, withReason, NAME_SHOWN };
});
