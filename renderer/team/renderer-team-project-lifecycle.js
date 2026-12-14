/* Team tab: a project's chat list by status (row 223 Phase 7, C10). Pure functions, no DOM state: the column and the tab
 * call them, and Project Home uses `openChats` for the same order.
 *
 * A chat row from the host has `team_status` only when it is 'needs_review' or 'resolved' (absent: active) and
 * `team_pinned` only when true; anything else reads as the default (the host's rows are untrusted text).
 *
 * - `statusOf(row)`, `pinnedOf(row)`: the two marks.
 * - `openChats(rows)`: the chats that are not resolved, the pinned ones first; the host's order inside each group.
 * - `resolvedChats(rows)`: the resolved ones, the host's order.
 * - `layout(rows, { open, current })`: `{ chats, fold, resolved }`: the open chats in order, the fold row's
 *   `{ count, open }` (null with no resolved chat) and the resolved chats to draw after it: all of them when the fold is
 *   open, otherwise only the one that is open now (`current`, a session id), so a resolved chat that is shown stays listed.
 * - `words(row)`: what the row's accessible name ends with, in words.
 * - `reviewMark()`, `PIN`, `foldLabel(count)`, `foldTip(open)`: the small parts of the list.
 * - `menu({ row, role, owner, teamRole })`: the conversation menu's three entries, before Rename:
 *   `[{ id, label, disabled, description, change }]`; `change` is the whole of what `conversationStatus` is sent besides
 *   the ids (`{ pinned }` or `{ status }`). Only a project writer, admin or owner, or the team owner, may change a
 *   chat's status; a reader and a read-only member of the team see the entries greyed with the reason. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectLifecycle = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };

  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const WRITERS = new Set(['admin', 'writer', 'owner']);
  // The small pin of a pinned chat's glyph slot (the approved mockup's own drawing).
  const PIN = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5l4 4-2.5.8-2.2 2.2.4 3-1 1L5 10.3 2.5 13.5M5 10.3l-2.5-2.5 1-1 3 .4 2.2-2.2z"></path></svg>';

  const isRow = (row) => Boolean(row) && typeof row === 'object' && typeof row.session_id === 'string';
  const rowsOf = (rows) => (Array.isArray(rows) ? rows.filter(isRow) : []);
  function statusOf(row) {
    const status = row && typeof row === 'object' ? row.team_status : null;
    return status === 'needs_review' || status === 'resolved' ? status : 'active';
  }
  const pinnedOf = (row) => Boolean(row) && typeof row === 'object' && row.team_pinned === true;

  function openChats(rows) {
    const open = rowsOf(rows).filter((row) => statusOf(row) !== 'resolved');
    return [...open.filter(pinnedOf), ...open.filter((row) => !pinnedOf(row))];
  }
  const resolvedChats = (rows) => rowsOf(rows).filter((row) => statusOf(row) === 'resolved');

  function layout(rows, { open = false, current = '' } = {}) {
    const resolved = resolvedChats(rows);
    return {
      chats: openChats(rows),
      fold: resolved.length ? { count: resolved.length, open: open === true } : null,
      resolved: open === true ? resolved : resolved.filter((row) => row.session_id === current),
    };
  }

  function words(row) {
    const out = [];
    if (pinnedOf(row)) out.push(jt('team.projects.factPinned', 'pinned'));
    const status = statusOf(row);
    if (status === 'needs_review') out.push(jt('team.projects.factReview', 'needs review'));
    if (status === 'resolved') out.push(jt('team.projects.factResolved', 'resolved'));
    return out;
  }

  // The amber dot of a chat marked Needs review: after the name, never in the trail (the trail hides on hover).
  const reviewMark = () => '<span class="team-wait" title="' + escapeHtml(jt('team.projects.needsReview', 'Needs review')) + '" aria-hidden="true"><span class="status-dot status-dot--pending"></span></span>';
  const foldLabel = (count) => jt('team.projects.resolvedFold', 'Resolved ({count})', { count });
  const foldTip = (open) => (open ? jt('team.projects.resolvedHide', 'Hide resolved chats') : jt('team.projects.resolvedShow', 'Show resolved chats'));

  function menu({ row, role = null, owner = false, teamRole = '' } = {}) {
    const may = (owner === true || WRITERS.has(role)) && teamRole !== 'read_only';
    const why = may ? '' : jt('team.projects.statusReader', 'Only writers can change a chat’s status.');
    const pinned = pinnedOf(row);
    const status = statusOf(row);
    return [
      { id: 'pin', label: pinned ? jt('team.projects.statusUnpin', 'Unpin') : jt('team.projects.statusPin', 'Pin to the top'), change: { pinned: !pinned } },
      { id: 'review', label: status === 'needs_review' ? jt('team.projects.statusClear', 'Clear “Needs review”') : jt('team.projects.statusReview', 'Mark “Needs review”'),
        change: { status: status === 'needs_review' ? 'active' : 'needs_review' } },
      { id: 'resolve', label: status === 'resolved' ? jt('team.projects.statusReopen', 'Reopen') : jt('team.projects.statusResolve', 'Resolve'),
        change: { status: status === 'resolved' ? 'active' : 'resolved' } },
    ].map((item) => ({ ...item, disabled: !may, description: why }));
  }

  return { PIN, statusOf, pinnedOf, openChats, resolvedChats, layout, words, reviewMark, foldLabel, foldTip, menu };
});
