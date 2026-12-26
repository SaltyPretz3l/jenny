/* What Jenny suggests about tickets, as markup and nothing else (row 272, slice S4): the tray on a ticket ("Jenny suggests: move
 * this to In review"), the drafts under a reply of hers, and the one quiet line her `tickets` block is drawn as.
 *
 * She never changes a ticket: every button here asks the host in the name of the member who pressed it. The clicks are handled by who
 * draws it (renderer-team-ticket.js, renderer-team-ticket-links.js). The block is only read to say what it asks for; the host reads the
 * reply itself (server/team/tickets/ticket-block.js). Her words are untrusted: escaped, one line. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-tickets-data'), require('./renderer-team-avatars'));
    return;
  }
  root.rendererTeamTicketSuggest = factory(root.stringUtils, root.rendererTeamTicketsData, root.rendererTeamAvatars);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, data, avatars) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const button = (label, options) => (globalThis.inventory || {}).actionButton({ label, size: 'sm', variant: 'ghost', ...options });
  const FENCE = /^ {0,3}```[ \t]*tickets[ \t]*\r?\n([\s\S]*?)^ {0,3}```[ \t]*$/imu;
  const LINE = /^(state|because|new|more)[ \t]*:[ \t]*(.*)$/iu;
  const DRAFTS_MAX = 5;
  const isBlank = (value) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim() === '';

  // ---------------------------------------------------------------- the block in a reply

  /** What a reply's finished block asks for: { state, count }, or null when it has none or the host refuses it: one odd line is enough. */
  function blockOf(text) {
    const match = String(text || '').includes('```') ? FENCE.exec(text) : null;
    if (!match) return null;
    let state = '';
    let count = 0;
    let next = ''; // the one line the last item may still have
    for (const raw of match[1].split('\n')) {
      if (!raw.trim()) continue;
      const found = LINE.exec(raw.trim());
      if (!found) return null;
      const word = found[1].toLowerCase();
      const value = found[2].trim();
      if (word === 'state') {
        if (state || !data.STATES.includes(value.toLowerCase())) return null;
        state = value.toLowerCase();
        next = 'because';
      } else if (word === 'new') {
        if (isBlank(value)) return null;
        count += 1;
        next = 'more';
      } else {
        if (word !== next) return null;
        if (!isBlank(value)) next = '';
      }
    }
    return state || count ? { state, count: Math.min(count, DRAFTS_MAX) } : null;
  }
  /** The reply without its block, which `blockLine` stands for. */
  const hideBlock = (text) => (blockOf(text) ? String(text).replace(FENCE, '').trimEnd() : text);

  function blockLine(block) {
    if (block.state) return jt('team.tickets.suggestedMove', 'Suggested moving the ticket to {state}', { state: data.stateWord(block.state) });
    return block.count === 1 ? jt('team.tickets.draftedOne', 'Drafted 1 ticket') : jt('team.tickets.draftedMany', 'Drafted {count} tickets', { count: block.count });
  }

  // ---------------------------------------------------------------- the drafts under a reply

  // `drafts`: this message's, waiting. `why(draft)`: why this member may not answer it, or ''. `busy`: one of them is on its way.
  function draftsHtml(drafts, { why, busy, note }) {
    if (!drafts.length) return '';
    const barred = why(drafts[0]);
    const off = Boolean(barred) || busy;
    const row = (draft) => '<div class="tk-draft"><span class="tk-draft__title" dir="auto" title="' + escapeHtml(draft.text || draft.title) + '">' + escapeHtml(draft.title) + '</span>'
      + (draft.looks_like ? button(jt('team.tickets.looksLike', 'Looks like #{number}', { number: draft.looks_like }), { variant: undefined, plain: true, className: 'tk-link',
        dataset: { 'tkl-act': 'open', project: draft.project_id, n: String(draft.looks_like) } }) : '')
      + button(jt('team.tickets.draftAdd', 'Add'), { disabled: off, title: barred || jt('team.tickets.draftAddTitle', 'Read it first, then add it'), ariaLabel: jt('team.tickets.draftAddLabel', 'Add {title}', { title: draft.title }),
        dataset: { 'tkl-act': 'draft', draft: draft.id } }) + '</div>';
    const all = drafts.length === 2 ? jt('team.tickets.draftBoth', 'Add both') : jt('team.tickets.draftAll', 'Add all');
    return '<div class="tk-drafts" role="group" aria-label="' + escapeHtml(jt('team.tickets.draftsLabel', 'Tickets Jenny drafted')) + '">' + drafts.map(row).join('')
      + '<div class="tk-draft tk-draft--all">' + button(jt('team.tickets.noThanks', 'No thanks'), { disabled: off, title: barred || undefined, dataset: { 'tkl-act': 'drafts-none' } })
      + (drafts.length > 1 ? button(all, { variant: 'primary', disabled: off, title: barred || undefined, dataset: { 'tkl-act': 'drafts-all' } }) : '') + '</div>'
      + (note ? '<p class="team-set-note" role="status">' + escapeHtml(note) + '</p>' : '') + '</div>';
  }

  // ---------------------------------------------------------------- the tray on a ticket

  // `ticket.suggestion`: { id, state, because, at } or null. `barred`: why this member may not answer it, or ''.
  function trayHtml(ticket, barred) {
    const suggestion = ticket.suggestion;
    if (!suggestion) return '';
    return '<div class="tk-suggest" data-tk-suggest>' + avatars.avatarHtml({ jenny: true, name: 'Jenny', initial: 'J' })
      + '<p>' + escapeHtml(jt('team.tickets.suggests', 'Jenny suggests: move this to {state}.', { state: data.stateWord(suggestion.state) }))
      + (suggestion.because ? '<span dir="auto">' + escapeHtml(suggestion.because) + '</span>' : '') + '</p>'
      + button(jt('team.tickets.noThanks', 'No thanks'), { disabled: Boolean(barred), title: barred || undefined, dataset: { 'tk-act': 'suggest-dismiss' } })
      + button(jt('team.tickets.moveIt', 'Move it'), { variant: 'primary', disabled: Boolean(barred), title: barred || undefined, dataset: { 'tk-act': 'suggest-accept' } }) + '</div>';
  }

  return { blockOf, blockLine, draftsHtml, hideBlock, trayHtml };
});
