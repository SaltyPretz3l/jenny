/* Team tab: a shared project's Settings as one page of short lines (row 273; before that, six tabs, row 231). Five groups under their own
 * headings: What Jenny knows, What Jenny may do, Running commands, People, This project. A line says how one thing is set now and opens in
 * place (renderer-team-set-rows.js); one line is open at a time, kept per project while the app runs, never saved.
 *
 * Pure markup and that choice. The page's parts answer `rows()` -> { [row id]: { now, body, may } } (renderer-team-project-brain.js,
 * -rules.js, -review.js, -commands.js, -pulse.js, -activity.js; Members and Leave are the page's own); a row nobody answers is not drawn.
 *
 * `rowOf(section)`: the line that holds a section, for a link to it; `opened(key)`, `show(key, id)`, `toggle(key, id)`; `lineHtml({ key, id,
 * row, project, mayDelete })`; `headHtml(group)`; `frameHtml()`: the groups, each holding its lines' `[data-page-part]` containers;
 * `partNames()`; `membersText(members, { me, nameOf })`: who is in the project, in one line. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-set-rows'));
    return;
  }
  root.rendererTeamProjectGroups = factory(root.rendererTeamSetRows);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (setRows) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  const whoWriters = () => jt('team.projects.groups.whoWriters', 'Writers and admins change these');
  const whoAdmins = () => jt('team.projects.groups.whoAdmins', 'Admins change these');
  const GROUPS = Object.freeze([
    { id: 'knows', rows: ['brief', 'decisions', 'notes'], label: () => jt('team.projects.groups.knows', 'What Jenny knows'), who: whoWriters },
    { id: 'may', rows: ['review', 'rules', 'paths'], label: () => jt('team.projects.groups.may', 'What Jenny may do'), who: whoAdmins },
    { id: 'commands', rows: ['commands', 'deps'], label: () => jt('team.projects.groups.commands', 'Running commands'), who: whoAdmins },
    { id: 'people', rows: ['members'], label: () => jt('team.projects.groups.people', 'People'), who: whoAdmins },
    { id: 'project', rows: ['model', 'pulse', 'files', 'activity', 'leave'], label: () => jt('team.projects.groups.project', 'This project'), who: () => jt('team.projects.groups.whoProject', 'Admins change the model, posts and folders') },
  ]);
  const NAMES = Object.freeze({
    brief: () => jt('team.projects.row.brief', 'Brief'),
    decisions: () => jt('team.projects.row.decisions', 'Decisions'),
    notes: () => jt('team.projects.row.notes', 'Notes in the project folder'),
    review: () => jt('team.projects.row.review', 'Changing files'),
    rules: () => jt('team.projects.row.rules', 'Without asking'),
    paths: () => jt('team.projects.row.paths', 'Always ask for'),
    commands: () => jt('team.projects.row.commands', 'Commands'),
    deps: () => jt('team.projects.row.deps', 'Packages they need'),
    members: () => jt('team.projects.row.members', 'Members'),
    model: () => jt('team.projects.row.model', 'Model'),
    pulse: (o) => jt('team.projects.row.pulse', 'Posts in #{project}', { project: o.project }),
    files: () => jt('team.projects.row.files', 'Hidden folders'),
    activity: () => jt('team.projects.row.activity', 'Activity'),
    leave: (o) => (o.mayDelete ? jt('team.projects.groups.leaveDelete', 'Leave or delete') : jt('team.projects.groups.leave', 'Leave')),
  });
  const ALIAS = Object.freeze({ brain: 'brief', delete: 'leave' });
  const kept = new Map(); // `team|project` -> the open line's id

  function rowOf(section) {
    const id = typeof section === 'string' && Object.hasOwn(ALIAS, section) ? ALIAS[section] : section;
    return typeof id === 'string' && Object.hasOwn(NAMES, id) ? id : null;
  }
  const opened = (key) => kept.get(key) || '';
  function show(key, id) { if (rowOf(id)) kept.set(key, rowOf(id)); }
  function toggle(key, id) { if (opened(key) === id) kept.delete(key); else show(key, id); }

  function lineHtml({ key, id, row, project = '', mayDelete = false }) {
    if (!row) return '';
    return setRows.rowHtml({ id, name: NAMES[id]({ project, mayDelete }), now: row.now, body: row.body, may: row.may !== false, open: opened(key) === id && Boolean(row.body),
      dataset: { 'project-action': 'row-toggle', 'row-id': id } });
  }

  function headHtml(group) {
    return '<div class="team-group__head"><h3 class="team-group__heading" id="teamProjectGroup_' + group.id + '">' + escapeHtml(group.label()) + '</h3>'
      + '<p class="team-group__who">' + escapeHtml(group.who()) + '</p></div>';
  }
  const partDiv = (part) => '<div data-page-part="' + part + '"></div>';
  const frameHtml = () => GROUPS.map((g) => '<section class="team-group" data-team-group="' + g.id + '" aria-labelledby="teamProjectGroup_' + g.id + '" hidden>'
    + partDiv('head-' + g.id) + g.rows.map((id) => partDiv('row-' + id)).join('') + '</section>').join('');
  const partNames = () => GROUPS.flatMap((g) => ['head-' + g.id, ...g.rows.map((id) => 'row-' + id)]);

  function membersText(members, { me, nameOf }) {
    const names = members.map((m) => {
      const name = m.member_id === me ? jt('team.projects.row.you', 'You') : nameOf(m.member_id);
      return m.role === 'admin' ? jt('team.projects.row.memberAdmin', '{name} (admin)', { name }) : m.role === 'reader' ? jt('team.projects.row.memberReader', '{name} (can only read)', { name }) : name;
    });
    return setRows.someText(names, 5);
  }

  return { GROUPS, rowOf, opened, show, toggle, lineHtml, headHtml, frameHtml, partNames, partDiv, membersText };
});
