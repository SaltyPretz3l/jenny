(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererApprovalText = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  // Shared text helpers of the approval card modules (renderer-approval-block.js and its siblings).

  function normalizeText(value) {
    return String(value == null ? '' : value).trim();
  }

  // Free text arriving from a payload: collapse, bound, never membership-test.
  // Format controls (bidi overrides, zero-width joiners) are stripped: a
  // model-authored purpose could otherwise reorder the headline the reader
  // is approving. A clip is marked so a cut sentence does not read as whole.
  function boundedText(value, maxChars) {
    if (typeof value !== 'string') return '';
    const characters = Array.from(
      value.replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
    );
    return characters.length > maxChars
      ? characters.slice(0, maxChars - 1).join('') + '\u2026'
      : characters.join('');
  }

  // Quoted arguments keep every character, but an invisible control shows as a visible marker
  // (⟨U+202E⟩) instead of being honored: a bidi override would reorder the command the reader
  // approves, a zero-width space would hide a split. Tabs, newlines and CRLF stay as they are.
  const INVISIBLE_CHARACTER_RE = /(?![\t\n]|\r\n)[\p{Cc}\p{Cf}]/gu;

  function quotedArgumentMarkup(text, escapeHtml) {
    let markup = '';
    let last = 0;
    for (const match of text.matchAll(INVISIBLE_CHARACTER_RE)) {
      const code = match[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
      markup += escapeHtml(text.slice(last, match.index))
        + `<span class="tool-approval-invisible">\u27E8U+${code}\u27E9</span>`;
      last = match.index + match[0].length;
    }
    return markup + escapeHtml(text.slice(last));
  }

  // A sensitive file's write or edit (row 214) arrives with counts in place of its contents. A content field that is
  // present anyway is dropped here and again where the card is drawn: this card never shows a sensitive file's contents.
  const HIDDEN_CONTENT_FIELDS = new Set(['content', 'file_content', 'old_string', 'new_string', 'edits']);
  const isCount = (number) => Number.isInteger(number) && number >= 0;

  function normalizeHidden(hidden) {
    if (!hidden || typeof hidden !== 'object' || Array.isArray(hidden)) return null;
    if (hidden.kind === 'write' && isCount(hidden.lines)) return { kind: 'write', lines: hidden.lines };
    if (hidden.kind === 'edit' && isCount(hidden.edits) && isCount(hidden.removed_lines) && isCount(hidden.added_lines)) {
      return { kind: 'edit', edits: hidden.edits, removed_lines: hidden.removed_lines, added_lines: hidden.added_lines };
    }
    return null;
  }

  // A sensitive payload's small fields (never its contents) and the one line that says the contents are hidden; null otherwise.
  function hiddenContents(exact, escapeHtml) {
    if (!exact || exact.sensitive !== true) return null;
    const hidden = exact.hidden;
    let text = jt('approval.block.hiddenContents', 'Contents hidden (sensitive file)');
    if (hidden && hidden.kind === 'write') {
      text = jt('approval.block.hiddenContentsWrite', 'Contents hidden (sensitive file): {lines} lines', { lines: hidden.lines });
    } else if (hidden && hidden.kind === 'edit') {
      text = jt('approval.block.hiddenContentsEdit', 'Contents hidden (sensitive file): {edits} edits, {removed} lines removed, {added} lines added',
        { edits: hidden.edits, removed: hidden.removed_lines, added: hidden.added_lines });
    }
    return {
      fields: exact.fields.filter((field) => !HIDDEN_CONTENT_FIELDS.has(field.name)),
      noteMarkup: `<p class="tool-approval-message-note" data-approval-hidden-contents>${escapeHtml(text)}</p>`,
    };
  }

  // Each decisive argument whole, in its own scrollable block; a lone field needs no label.
  function renderExactApproval(exact, escapeHtml) {
    const hidden = hiddenContents(exact, escapeHtml);
    const fields = hidden ? hidden.fields : exact.fields;
    const labelled = fields.length > 1;
    return `<div class="tool-approval-exact" data-approval-exact-input>`
      + (hidden ? hidden.noteMarkup : '')
      + fields.map((field) => (labelled ? `<div class="tool-approval-exact-name">${escapeHtml(field.name)}</div>` : '')
        + `<pre class="tool-approval-command" data-approval-exact-field="${escapeHtml(field.name)}">`
        + `<code>${quotedArgumentMarkup(field.text, escapeHtml)}</code></pre>`).join('')
      + `</div>`;
  }

  return { normalizeText, boundedText, quotedArgumentMarkup, HIDDEN_CONTENT_FIELDS, normalizeHidden, hiddenContents,
    renderExactApproval };
});
