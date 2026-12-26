/* Team tab: "Jenny at work" (row 271, X2): one list of what Jenny is doing now across the project chats this member can
 * read. A section of the left column, above the team's GPUs, there only while something runs or waits. What waits for a
 * person comes first, then what runs. A row opens its chat, as the chat's own row does.
 *
 * Pure markup from the project store's live counts (`columnView`'s model); it reads nothing and holds nothing.
 * `entries(pv)` -> [{ sessionId, title, project, approvals, questions, running }]; `sectionHtml(pv, { folded })`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'));
    return;
  }
  root.rendererTeamProjectAtWork = factory(root.rendererTeamProjectColumn);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const SHOWN = 12; // a busy team's list stays short: the rest are a count, and each chat's own row still says it

  // 0: waits for a person; 1: running.
  const rank = (entry) => (entry.approvals > 0 || entry.questions > 0 ? 0 : 1);

  function entries(pv) {
    if (!pv || !pv.loaded || pv.error) return [];
    const found = [];
    for (const project of pv.projects) {
      for (const row of pv.conversationsOf(project.id)) {
        const activity = pv.activity[row.session_id];
        if (!activity) continue;
        found.push({ sessionId: row.session_id, title: column.clean(row.title) || jt('team.projects.untitled', 'Untitled conversation'),
          project: column.clean(project.name), approvals: activity.approvals || 0, questions: activity.questions || 0, running: activity.running === true });
      }
    }
    return found.sort((a, b) => rank(a) - rank(b)); // stable: the list's own order within each
  }

  function stateOf(entry) {
    if (entry.approvals > 0) return jtn('team.projects.approvalsWaiting', entry.approvals, {}, '{count} approval waiting', '{count} approvals waiting');
    if (entry.questions > 0) return jt('team.atWork.asks', 'Jenny has a question');
    return jt('team.atWork.working', 'Working');
  }

  function rowHtml(entry, current) {
    const state = stateOf(entry);
    const dot = rank(entry) === 0 ? 'pending' : 'active';
    return '<li>' + column.rowButton('conv-open', { name: entry.title, title: column.withFacts(entry.title, entry.project + ', ' + state), glyph: '<span class="status-dot status-dot--' + dot + '"></span>',
      meta: state, current: current === column.conversationPage(entry.sessionId), dataset: { 'session-id': entry.sessionId, 'at-work': 'true' } }) + '</li>';
  }

  function sectionHtml(pv, { folded = false } = {}) {
    const all = entries(pv);
    if (!all.length) return '';
    const waits = all.reduce((sum, entry) => sum + entry.approvals, 0);
    const head = column.sectionHead({ key: 'at_work', text: jt('team.atWork.heading', 'Jenny at work'), folded, waits, fact: String(all.length) });
    const rest = all.length - SHOWN;
    return '<div class="team-at-work" data-team-at-work' + (folded ? ' data-folded="true"' : '') + '>' + head
      + (folded ? '' : '<ul class="team-list">' + all.slice(0, SHOWN).map((entry) => rowHtml(entry, pv.current)).join('') + '</ul>'
        + (rest > 0 ? '<p class="team-col-empty">' + escapeHtml(jtn('team.atWork.more', rest, {}, 'and {count} more', 'and {count} more')) + '</p>' : '')) + '</div>';
  }

  return { entries, sectionHtml };
});
