/* Team search, the unified results (row 223 Phase 7, C11; spec 3.3): what one result is and how each kind draws. The search
 * (renderer-team-search.js) holds the state; this module is the part that does not change with it.
 *
 * - `fromResult(result)`: one row of the host's `search` answer as an item `{ kind, key, data }`, or null for a shape that is
 *   not exactly one of the five (message, chat, decision, brief, file; the host is untrusted). `key` is unique per row (`kind:`
 *   and its ids). A message's `data` is the match the channel jump reads (`channel_id, message_id, seq, root_id, author,
 *   created_at, excerpt`: no `kind`, which the tab reads as an intent); the others keep their fields. A date that is not one
 *   draws without it.
 * - `fromMatch(match)`: one match of today's `chatSearch` flow as the same kind of item (null when it is malformed).
 * - `rowHtml(item, { c, mark })`: the row, the list's own button (`.team-result`, `data-result-key`, `data-message-id` for
 *   a message or a chat's row). `c` is the frame's context (`author`, `channelId`, `channelTitleOf`); `mark(text)` the text
 *   escaped with the query marked. A channel message is as it was; a Project Chat message names its author, day and time,
 *   the chat's title as its place and the excerpt; a decision its author, date, "Decision" and the title (the excerpt when
 *   the title does not hold the match); the brief its date, "Brief" and the excerpt; a file the folder as its lead, "File"
 *   and the name. Titles and paths are one-line labels.
 * - `intentOf(item, teamId)`: what choosing the row asks of the tab, a plain object (null for a channel message, which
 *   jumps as it always did): `{ kind: 'conversation', teamId, projectId, sessionId, messageId }`, `{ kind: 'project', teamId,
 *   projectId, view: 'settings', decisionId }` (the brief: `section: 'brain'` in place of the decision),
 *   `{ kind: 'files', teamId, projectId, path }`.
 * - `KINDS`, `kindsHtml(value)`: the kinds control (All, Messages, Chats, Decisions, Files) as inventory markup. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-message-row'));
    return;
  }
  root.rendererTeamSearchRows = factory(root.rendererTeamMessageRow);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (rows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const KINDS = Object.freeze(['all', 'messages', 'chats', 'decisions', 'files']);
  const SEGMENT_ID = 'teamSearchKinds';
  const boundDocs = new WeakSet();
  let nodeButton;
  let nodeSegmented;

  function inv() { return globalThis.inventory || {}; }
  function panelMenus() {
    if (globalThis.rendererTeamPanelMenus) return globalThis.rendererTeamPanelMenus;
    try { return typeof require === 'function' ? require('./renderer-team-panel-menus') : null; } catch (_e) { return null; }
  }
  function actionButton(options) {
    if (typeof inv().actionButton === 'function') return inv().actionButton(options);
    if (!nodeButton) { const m = require('../inventory/action-button'); nodeButton = m.actionButton || m; }
    return nodeButton(options);
  }
  function segmented(options) {
    if (typeof inv().segmentedControl === 'function') return inv().segmentedControl(options);
    if (!nodeSegmented) nodeSegmented = require('../inventory/segmented-control');
    return nodeSegmented(options);
  }

  const text = (value) => typeof value === 'string';
  const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const oneLine = (value) => String(value).replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ').trim();

  function item(kind, key, data) { return { kind, key, data }; }

  function fromMatch(match) {
    if (!plain(match) || !text(match.message_id) || !text(match.channel_id) || !Number.isSafeInteger(match.seq)) return null;
    return item('message', 'message:' + match.message_id, match);
  }

  const authorOk = (author) => plain(author) && (author.kind === 'jenny' || (author.kind === 'member' && (author.member_id === null || text(author.member_id))));

  function fromResult(result) {
    if (!plain(result)) return null;
    const at = text(result.at) ? result.at : '';
    if (result.kind === 'message') {
      if (!text(result.channel_id) || !text(result.message_id) || !Number.isSafeInteger(result.seq) || !text(result.excerpt) || !plain(result.author)) return null;
      if (result.root_id !== null && result.root_id !== undefined && !text(result.root_id)) return null;
      return fromMatch({ channel_id: result.channel_id, message_id: result.message_id, seq: result.seq, root_id: result.root_id || null, author: result.author, created_at: at, excerpt: result.excerpt });
    }
    if (!text(result.project_id) || !result.project_id) return null;
    if (result.kind === 'chat') {
      if (!text(result.session_id) || !text(result.message_id) || !authorOk(result.author) || !text(result.title) || !text(result.excerpt)) return null;
      return item('chat', 'chat:' + result.session_id + ':' + result.message_id, { project_id: result.project_id, session_id: result.session_id, message_id: result.message_id, author: result.author, title: result.title, excerpt: result.excerpt, at });
    }
    if (result.kind === 'decision') {
      const by = result.author_member_id;
      if (!text(result.decision_id) || !text(result.title) || !text(result.excerpt) || !(by === null || by === undefined || text(by))) return null;
      return item('decision', 'decision:' + result.decision_id, { project_id: result.project_id, decision_id: result.decision_id, author_member_id: by || null, title: result.title, excerpt: result.excerpt, at });
    }
    if (result.kind === 'brief') {
      if (!text(result.excerpt)) return null;
      return item('brief', 'brief:' + result.project_id, { project_id: result.project_id, excerpt: result.excerpt, at });
    }
    if (result.kind === 'file') {
      if (!text(result.path) || !result.path || /[\r\n\p{Zl}\p{Zp}]/u.test(result.path)) return null;
      return item('file', 'file:' + result.project_id + ':' + result.path, { project_id: result.project_id, path: result.path });
    }
    return null;
  }

  function intentOf(it, teamId) {
    const d = it.data;
    if (it.kind === 'chat') return { kind: 'conversation', teamId, projectId: d.project_id, sessionId: d.session_id, messageId: d.message_id };
    if (it.kind === 'decision') return { kind: 'project', teamId, projectId: d.project_id, view: 'settings', decisionId: d.decision_id };
    if (it.kind === 'brief') return { kind: 'project', teamId, projectId: d.project_id, view: 'settings', section: 'brain' };
    if (it.kind === 'file') return { kind: 'files', teamId, projectId: d.project_id, path: d.path };
    return null;
  }

  const dayOf = (at) => rows.dayLabel(rows.dayKey(at));
  const dayTime = (at) => [dayOf(at), rows.timeText(at)].filter(Boolean).join(' ');

  // The pieces of a row: who leads, when, the place, the text (already escaped, the match marked) and the tooltip.
  function parts(it, { c, mark }) {
    const d = it.data;
    if (it.kind === 'message') {
      const where = [];
      if (d.channel_id !== c.channelId) where.push(c.channelTitleOf(d.channel_id));
      if (d.root_id) where.push(jt('team.search.inThread', 'in a thread'));
      return { who: c.author(d.author).name, when: dayTime(d.created_at), where: where.join(' · '), html: mark(d.excerpt), title: jt('team.link.go', 'Go to this message'), always: true };
    }
    if (it.kind === 'chat') {
      return { who: c.author(d.author).name, when: dayTime(d.at), where: oneLine(d.title) || jt('team.projects.untitled', 'Untitled conversation'), html: mark(d.excerpt), title: jt('team.link.go', 'Go to this message') };
    }
    if (it.kind === 'decision') {
      const title = oneLine(d.title);
      const marked = mark(title);
      return { who: d.author_member_id ? c.author({ kind: 'member', member_id: d.author_member_id }).name : '', when: dayOf(d.at), where: jt('team.search.placeDecision', 'Decision'),
        html: title && marked.includes('<mark>') ? marked : mark(oneLine(d.excerpt)), title: jt('team.search.openDecision', 'Open this decision') };
    }
    if (it.kind === 'brief') {
      return { who: '', when: dayOf(d.at), where: jt('team.search.placeBrief', 'Brief'), html: mark(oneLine(d.excerpt)), title: jt('team.search.openBrief', 'Open the project brief') };
    }
    const cut = d.path.lastIndexOf('/');
    return { who: cut < 0 ? '' : d.path.slice(0, cut), when: null, where: jt('team.search.placeFile', 'File'), html: mark(d.path.slice(cut + 1)), title: jt('team.search.openFile', 'Open this file') };
  }

  function openResultMenu(event, rowEl) {
    const pm = panelMenus();
    if (!pm || !rowEl) return false;
    const doc = rowEl.ownerDocument || (event && event.target && event.target.ownerDocument) || (typeof document !== 'undefined' ? document : null);
    const kind = (rowEl.dataset && rowEl.dataset.resultKind) || '';
    const textNode = typeof rowEl.querySelector === 'function' ? rowEl.querySelector('.team-result__text') : null;
    const textVal = String((textNode ? textNode.textContent : rowEl.textContent) || '').trim();
    let pathVal = '';
    if (kind === 'file') {
      pathVal = (rowEl.dataset && rowEl.dataset.resultPath) || '';
      if (!pathVal) {
        const who = typeof rowEl.querySelector === 'function' ? rowEl.querySelector('.team-result__who') : null;
        const dir = who ? String(who.textContent || '').trim() : '';
        pathVal = dir && textVal ? dir + '/' + textVal : textVal;
      }
    }
    const items = [
      { value: 'open', label: jt('team.search.menu.open', 'Open'), action: () => { if (typeof rowEl.click === 'function') rowEl.click(); } },
    ];
    if (textVal) items.push({ value: 'copy-text', label: jt('team.search.menu.copyText', 'Copy text'), action: () => { void pm.copyText(textVal, doc); } });
    if (pathVal) items.push({ value: 'copy-path', label: jt('team.search.menu.copyPath', 'Copy path'), action: () => { void pm.copyText(pathVal, doc); } });
    return pm.openMenu(event, items, { ariaLabel: jt('team.search.menu.label', 'Search result actions'), restoreFocusTo: rowEl, stopPropagation: true });
  }

  function bindContextMenu(rootEl) {
    if (!rootEl || typeof rootEl.addEventListener !== 'function') return () => {};
    function onContextMenu(event) {
      if (!event || event.defaultPrevented) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function' || !rootEl.contains(target)) return;
      if (target.closest('.team-pop--pins')) return;
      const row = target.closest('.team-result[data-result-key]');
      if (!row || !rootEl.contains(row)) return;
      openResultMenu(event, row);
    }
    rootEl.addEventListener('contextmenu', onContextMenu);
    return function dispose() { rootEl.removeEventListener('contextmenu', onContextMenu); };
  }

  function ensureDocListener() {
    const doc = typeof globalThis !== 'undefined' ? globalThis.document : null;
    if (!doc || typeof doc.addEventListener !== 'function' || boundDocs.has(doc)) return;
    boundDocs.add(doc);
    doc.addEventListener('contextmenu', (event) => {
      if (!event || event.defaultPrevented) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      const row = target.closest('.team-results__rows .team-result[data-result-key]');
      if (row) openResultMenu(event, row);
    });
  }

  function rowHtml(it, o) {
    ensureDocListener();
    const p = parts(it, o);
    const top = (p.who || p.always ? '<span class="team-result__who" dir="auto">' + escapeHtml(p.who) + '</span>' : '')
      + (p.when === null ? '' : '<time class="team-result__when">' + escapeHtml(p.when) + '</time>')
      + (p.where ? '<span class="team-result__where" dir="auto">' + escapeHtml(p.where) + '</span>' : '');
    const dataset = { 'result-key': it.key, 'result-kind': it.kind };
    if (it.kind === 'message' || it.kind === 'chat') dataset['message-id'] = it.data.message_id;
    if (it.kind === 'file') dataset['result-path'] = it.data.path;
    return actionButton({ plain: true, className: 'team-row--link team-result', tabIndex: -1, title: p.title, dataset,
      trustedHtml: '<span class="team-result__top">' + top + '</span><span class="team-result__text" dir="auto">' + p.html + '</span>' });
  }

  function kindsHtml(value) {
    const label = { all: jt('team.search.kindAll', 'All'), messages: jt('team.search.kindMessages', 'Messages'), chats: jt('team.search.kindChats', 'Chats'),
      decisions: jt('team.search.kindDecisions', 'Decisions'), files: jt('team.search.kindFiles', 'Files') };
    return segmented({ id: SEGMENT_ID, ariaLabel: jt('team.search.kindsLabel', 'Kind of result'), value, maxOptions: 5, className: 'team-results__kinds',
      options: KINDS.map((kind) => ({ value: kind, label: label[kind] })) });
  }

  return { KINDS, SEGMENT_ID, fromResult, fromMatch, intentOf, rowHtml, kindsHtml, bindContextMenu, openResultMenu };
});
