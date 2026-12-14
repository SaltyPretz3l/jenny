/* Team tab: the groups of a shared project's Settings (row 231, C2). Settings draws one group at a time, chosen in a strip (the
 * inventory segmented control, id `teamProjectGroup`): What Jenny knows (brief and decisions), People, Approvals (always allowed,
 * review), Model, channel and files, Activity (project admins), and Leave or delete. Each group has a heading and one line saying
 * who changes it; every group is drawn all the time and only the chosen one is shown, so each part keeps its write-only-when-changed
 * redraw and a field being typed in keeps its node.
 *
 * Pure markup and the chosen group per project (kept while the app runs, never saved). `groupOf(section)` says which group holds a
 * section, for the summary links and `open({ section })`.
 *
 * `visible({ admin, mayDelete })` -> [{ id, label, who, parts }]; `choice(key, groups)` -> the kept group's id, `knows` when none is kept
 * or the viewer can no longer see it; `choose(key, id)`; `stripHtml({ value, groups, waiting })`; `headHtml(group)`; `frameHtml()` (the
 * six group wrappers, each holding its parts' `[data-page-part]` containers) and `partNames()`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererTeamProjectGroups = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const DEFAULT = 'knows';
  const whoWriters = () => jt('team.projects.groups.whoWriters', 'Writers and admins change these');
  const whoAdmins = () => jt('team.projects.groups.whoAdmins', 'Admins change these');
  // The groups in the strip's order: the parts each holds (in the order they are drawn), its label and its who-line.
  const GROUPS = Object.freeze([
    { id: 'knows', parts: ['brain'], label: () => jt('team.projects.groups.knows', 'What Jenny knows'), who: whoWriters },
    { id: 'people', parts: ['members'], label: () => jt('team.projects.groups.people', 'People'), who: whoAdmins },
    { id: 'approvals', parts: ['rules', 'review'], label: () => jt('team.projects.groups.approvals', 'Approvals'), who: whoAdmins },
    { id: 'workspace', parts: ['model', 'pulse', 'files', 'commands'], label: () => jt('team.projects.groups.workspace', 'Model, channel and files'), who: whoAdmins },
    { id: 'activity', parts: ['activity'], label: () => jt('team.projects.groups.activity', 'Activity'), who: () => '' },
    { id: 'leave', parts: ['leave', 'delete'], who: () => '',
      label: (mayDelete) => (mayDelete ? jt('team.projects.groups.leaveDelete', 'Leave or delete') : jt('team.projects.groups.leave', 'Leave')) },
  ]);
  const SECTION = Object.freeze({ brief: 'knows', brain: 'knows', decisions: 'knows', members: 'people', rules: 'approvals', review: 'approvals', model: 'workspace', pulse: 'workspace',
    files: 'workspace', commands: 'workspace', activity: 'activity', leave: 'leave', delete: 'leave' });
  const kept = new Map(); // `team|project` -> group id: the choice each project was left on while the app runs

  const groupOf = (section) => (typeof section === 'string' && Object.prototype.hasOwnProperty.call(SECTION, section) ? SECTION[section] : null);

  // What this viewer sees: every group for a project admin, all but Activity for anyone else (Activity is for admins).
  function visible({ admin = false, mayDelete = false } = {}) {
    return GROUPS.filter((g) => admin || g.id !== 'activity').map((g) => ({ id: g.id, label: g.label(mayDelete), who: g.who(), parts: g.parts }));
  }
  const choice = (key, groups) => { const id = kept.get(key); return groups.some((g) => g.id === id) ? id : DEFAULT; };
  function choose(key, id) { if (GROUPS.some((g) => g.id === id)) kept.set(key, id); }

  // The strip. An admin's Approvals option carries the number of requests that wait for them, and says so in words.
  function stripHtml({ value, groups, waiting = 0 }) {
    const inv = globalThis.inventory || {};
    return inv.segmentedControl({ id: 'teamProjectGroup', className: 'team-group-tabs', ariaLabel: jt('team.projects.groups.label', 'Settings group'), value, maxOptions: 6,
      options: groups.map((g) => (g.id === 'approvals' && waiting > 0
        ? { value: g.id, label: g.label, count: waiting, ariaLabel: jtn('team.projects.groups.waiting', waiting, { group: g.label }, '{group}, {count} request waits for you', '{group}, {count} requests wait for you') }
        : { value: g.id, label: g.label })) });
  }

  // A group's heading (it labels the group; the strip names it on screen) and its who-line.
  function headHtml(group) {
    return '<div class="team-group__head"><h3 class="team-group__heading team-sec-quiet" id="teamProjectGroup_' + group.id + '">' + escapeHtml(group.label) + '</h3>'
      + (group.who ? '<p class="team-group__who">' + escapeHtml(group.who) + '</p>' : '') + '</div>';
  }

  const partDiv = (part) => '<div data-page-part="' + part + '"></div>';
  // The wrappers, drawn once with the page's frame; each part's container is written by the page when its markup changed.
  const frameHtml = () => GROUPS.map((g) => '<section class="team-group" data-team-group="' + g.id + '" aria-labelledby="teamProjectGroup_' + g.id + '" hidden>'
    + partDiv('head-' + g.id) + g.parts.map(partDiv).join('') + '</section>').join('');
  const partNames = () => GROUPS.flatMap((g) => ['head-' + g.id, ...g.parts]);

  return { GROUPS, DEFAULT, groupOf, visible, choice, choose, stripHtml, headHtml, frameHtml, partNames, partDiv };
});
