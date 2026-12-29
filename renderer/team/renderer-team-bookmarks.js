/* The Bookmark entry of both Team message menus (renderer-team-message-actions.js: channels, direct messages, threads;
 * renderer-team-project-actions.js: Project Chats). A bookmark is the member's own, kept on this PC only
 * (services/team/team-bookmarks.js): it works offline and for a read-only member, and is listed in the Chats sidebar's
 * Bookmarks tab (renderer/shell/renderer-message-bookmarks.js). What is marked is read once per view and after each
 * change, so a menu is built without waiting. Lazy with the Team tab. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamBookmarks = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const EXCERPT_MAX = 80;
  const PLACE_MAX = 200;
  const TEAM_TOKEN = /jenny-team:[A-Za-z0-9_/-]+/gu; // a link to another message means nothing in a name
  let marked = new Set();

  const bridge = (win) => win?.jennyShell?.team;
  const keyOf = (teamId, target) => teamId + '\u0000' + (target.session_id || target.channel_id) + '\u0000' + target.message_id;

  // Not there without the bridge method (the hosted browser) or with the message_bookmarks flag off.
  function available(win) {
    if (typeof bridge(win)?.bookmarkSet !== 'function') return false;
    const chat = globalThis.rendererChatMessageActionBindings;
    return !chat || chat.bookmarkState({ id: '' }) !== null;
  }

  /** Reads what is marked again (a view opening, or a change made in the Bookmarks tab). A failed read keeps what is known. */
  async function refresh(win) {
    if (!available(win) || typeof bridge(win).bookmarksList !== 'function') return;
    let answer;
    try { answer = await bridge(win).bookmarksList({}); } catch (_error) { return; }
    if (answer?.ok !== true || !Array.isArray(answer.bookmarks)) return;
    marked = new Set(answer.bookmarks.filter((entry) => entry?.target).map((entry) => keyOf(entry.team_id, entry.target)));
  }

  function clip(text, max) {
    const chars = [...String(text || '').replace(/\p{Cs}/gu, '\ufffd').replace(/[\s\p{Cc}]+/gu, ' ').trim()];
    return chars.length > max ? chars.slice(0, max - 1).join('').trim() + '\u2026' : chars.join('');
  }
  // The message's first sentence, as plain text.
  function excerptOf(text) {
    const line = String(text || '').replace(TEAM_TOKEN, '').split(/\r\n|\r|\n/u).find((part) => part.trim()) || '';
    return clip(/^.*?[.!?\u3002\uff01\uff1f](?=\s|$)/u.exec(line.trim())?.[0] || line, EXCERPT_MAX);
  }
  function placeOf(teamId, where) {
    const store = globalThis.rendererTeamStore || (typeof require === 'function' ? require('./renderer-team-store') : null);
    const team = (store?.getTeamStore().snapshot().teams || []).find((row) => row?.team_id === teamId);
    return clip((team?.team_name || jt('team.conv.thisTeam', 'this team')) + ' \u00b7 ' + where, PLACE_MAX);
  }

  async function toggle(win, teamId, entry, on, say) {
    const at = new Date(entry.messageAt || NaN);
    const payload = { team_id: teamId, target: entry.target, on };
    if (on) Object.assign(payload, { excerpt: excerptOf(entry.text()), place: placeOf(teamId, entry.where()) }, Number.isNaN(at.getTime()) ? {} : { message_at: at.toISOString() });
    let answer = null;
    try { answer = await bridge(win).bookmarkSet(payload); } catch (_error) { /* said below */ }
    if (answer?.ok !== true) {
      say(answer?.error?.reason === 'full' ? jt('team.bookmarks.full', 'This team already has 200 bookmarks. Remove one first.')
        : jt('chat.bookmarks.notSaved', 'Couldn\u2019t save the bookmark. Try again.'));
      return;
    }
    if (on) marked.add(keyOf(teamId, entry.target)); else marked.delete(keyOf(teamId, entry.target));
    say(on ? jt('team.bookmarks.added', 'Bookmarked. Find it in Chats, under Bookmarks.') : jt('chat.bookmarks.removed', 'Bookmark removed.'));
    win.rendererMessageBookmarks?.teamChanged?.();
  }

  /**
   * The menu entry, or null where there are no bookmarks. `entry`: { target, messageAt, text(), where() }, the last two
   * read only on a click; `say` is the menu's own short toast.
   */
  function menuItem(win, teamId, entry, say) {
    if (!available(win)) return null;
    const on = marked.has(keyOf(teamId, entry.target));
    return { value: 'bookmark', label: on ? jt('chat.transcript.removeBookmark', 'Remove bookmark') : jt('team.bookmarks.add', 'Bookmark'),
      action: () => { void toggle(win, teamId, entry, !on, say); } };
  }

  return { menuItem, refresh };
});
