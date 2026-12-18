/* Team tab: a shared project's page (row 123, slice 3-10; row 223 Phase 7, C9). Drawn in the project frame's region with its own header,
 * which holds a Home | Settings switch (the choice is kept for each project while the app runs; Home is the default). Home
 * (renderer-team-project-home.js) is the project's first view: actions, chats, brief, places, changes. Settings is the page as it was,
 * in six groups, one drawn at a time and chosen in a strip (renderer-team-project-groups.js, row 231): What Jenny knows (the brief and
 * decisions, renderer-team-project-brain.js), People (Members), Approvals (renderer-team-project-rules.js, Review), Model, channel and
 * files (Jenny's model, the pulse, Files, Commands), Activity for project admins (renderer-team-project-activity.js), and Leave or delete
 * (Leave for everyone, Delete for admins and the team owner). Also the new empty project, the stuck delete line, and the team owner's page for a project they are not in (its name
 * only in the header; Add myself joins as an admin, E30).
 *
 * Roles: a project admin gets rename, the role selects, Add someone and Remove; the team owner who is not an admin gets nothing beyond
 * Delete and Add myself (the registry's rule); everyone gets Leave. Every group is drawn and only the chosen one is shown. Uploads, downloads and the transfer line are Home's.
 *
 * Reads: one reader (renderer-team-project-data.js) holds the project's settings, brief and decisions for every part; the store's
 * `settings` and `brain` changes drop it before any part reads again. Redraws: the frame and its scroller are built once; each part
 * is written only when its own markup changed, so a transfer push writes Home alone and the scroll stays where it is. Rename,
 * remove, leave and delete open in the shared centered modal host (renderer-team-modal.js). The members are read on open and when this
 * project's own row changes (single flight); Activity is read again on this project's rules, requests or a finished transfer. `dispose` leaves no timer or listener.
 *
 * `createProjectPage({ root, teamId, projectId, store, ctx(), onShow(page), onClose(), renders })` -> { update(change), open(options),
 * dispose(), focusTarget(), resources() }. `open({ view: 'home' | 'settings', section, decisionId })` shows a place: a `section` (or a
 * `decisionId`, which also focuses that decision's row and tints it for 2.4 s) opens Settings first. `ctx()`: { team, roster, nameOf(id),
 * errorText(error), timeText(ms), fresh() (the page was just created and its row may not be listed yet), creating(), showList }. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-project-column'), require('./renderer-team-project-rules'), require('./renderer-team-project-activity'),
      require('../shell/renderer-settings-team-view'), require('./renderer-team-project-pulse'), require('./renderer-team-project-brain'), require('./renderer-team-project-review'),
      require('./renderer-team-project-data'), require('./renderer-team-project-home'), require('./renderer-team-project-groups'), require('./renderer-team-project-commands'));
    return;
  }
  root.rendererTeamProjectPage = factory(root.rendererTeamProjectColumn, root.rendererTeamProjectRules, root.rendererTeamProjectActivity, root.rendererSettingsTeamView, root.rendererTeamProjectPulse, root.rendererTeamProjectBrain, root.rendererTeamProjectReview,
    root.rendererTeamProjectData, root.rendererTeamProjectHome, root.rendererTeamProjectGroups, root.rendererTeamProjectCommands);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (column, rulesModule, activityModule, teamView, pulseModule, brainModule, reviewModule, dataModule, homeModule, groups, commandsModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  const SVG = (paths) => '<svg viewBox="0 0 16 16" aria-hidden="true">' + paths + '</svg>';
  const BACK = SVG('<path d="M9.5 3.5L5 8l4.5 4.5"/>');
  const PEN = SVG('<path d="M10.5 3.5l2 2L6 12H4v-2z"/>');
  const ROLES = Object.freeze(['admin', 'writer', 'reader']);
  const RENAME_ID = 'teamProjectRename';
  const ADD_REASON_ID = 'teamMembersAddReason';
  const OUTSIDE = Object.freeze(['header', 'notes']);
  const INSIDE = Object.freeze(['lede', 'home', 'groups', ...groups.partNames(), 'join']); // the group wrappers sit between `groups` and `join`
  const views = new Map(); // `team|project` -> 'home' | 'settings': the view each project was left on while the app runs

  function inv() { return globalThis.inventory || {}; }
  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  const number = (n) => Number(n || 0).toLocaleString(tag());
  function roleWord(role) {
    if (role === 'admin') return jt('team.projects.role.admin', 'Admin');
    if (role === 'writer') return jt('team.projects.role.writer', 'Writer');
    return jt('team.projects.role.reader', 'Reader');
  }
  const button = column.button;
  const note = (text) => (text ? '<p class="team-set-note" role="status">' + escapeHtml(text) + '</p>' : '');
  const section = (name, heading, body, count = '', quiet = false) => '<section data-team-project-section="' + name + '"><h4' + (quiet ? ' class="team-sec-quiet"' : '') + '>' + escapeHtml(heading)
    + (count ? ' <span class="team-set-count">' + escapeHtml(count) + '</span>' : '') + '</h4>' + body + '</section>';

  function createProjectPage({ root, teamId, projectId, store, ctx, onShow, onClose, renders = { page: 0 } }) {
    const ids = { team_id: teamId, project_id: projectId };
    const live = { members: null, membersError: '', reading: false, again: false, dialog: null, addWho: '', addRole: 'writer',
      notes: {}, busy: new Set(), disposed: false, rowKey: '', transferState: '' };
    const last = {};
    let modalSig = '';
    let lastModal = null;
    let rules = null; let activity = null; let review = null; // row 223 Phase 5: Review and Jenny’s model
    let pulse = null; // row 223 Phase 3: the milestone pulse setting
    let commands = null; // row 145 C4: Commands and Dependencies
    let brain = null; // row 223 Phase 4: Brief for Jenny and Decisions
    let home = null; // row 223 Phase 7: Home
    const viewKey = teamId + '|' + projectId;
    const view = () => views.get(viewKey) || 'home';

    const call = (method, payload) => store.call(method, payload);
    const reader = dataModule.createReader({ call }); // one read of the settings, the brief and the decisions for every part
    const state = () => store.team(teamId);
    const row = () => store.project(teamId, projectId);
    const unjoined = () => ((state() || {}).unjoined || []).find((r) => r.project_id === projectId) || null;
    const isAdmin = () => (row() || {}).role === 'admin';
    const isOwner = () => ctx().team.role === 'owner';
    // The groups this member sees, by the same role reading as the page's parts (a row's `owner` reads as admin).
    const shownGroups = () => { const r = row(); const admin = Boolean(r) && (r.role === 'admin' || r.role === 'owner'); return groups.visible({ admin, mayDelete: admin || isOwner() }); };
    const name = () => column.clean((row() || unjoined() || {}).name) || jt('team.projects.unnamed', 'A project');
    const conversationTitle = (sessionId) => { const r = ((state() || {}).conversations || []).find((c) => c.session_id === sessionId); return r ? r.title : ''; };
    const personOf = (memberId) => (ctx().roster || []).find((m) => m.member_id === memberId) || null;
    const onlyAdmin = () => {
      const r = row();
      const admins = (live.members || []).filter((m) => m.role === 'admin');
      return Boolean(r) && (r.role === 'admin' || r.role === 'owner') && admins.length === 1 && admins[0].member_id === ctx().team.member_id;
    };
    const canRename = () => Boolean(row()) && isAdmin() && !(state() || { deleting: new Set() }).deleting.has(projectId);
    const canDelete = () => { const r = row(); return r ? r.role === 'admin' || r.role === 'owner' || isOwner() : Boolean(unjoined()) && isOwner(); };
    const canRemove = (memberId, inRoster) => Boolean(row()) && isAdmin() && Boolean(memberId) && memberId !== ctx().team.member_id
      && Boolean(live.members && live.members.some((m) => m.member_id === memberId)) && (!inRoster || Boolean(personOf(memberId)));

    function readMembers() {
      if (live.disposed || !row()) return;
      if (live.reading) { live.again = true; return; }
      live.reading = true;
      void store.call('projectMembers', ids).then((answer) => {
        live.reading = false;
        if (live.disposed) return;
        if (answer.ok) { live.members = answer.members.slice(0, 256); live.membersError = ''; } else live.membersError = ctx().errorText(answer.error);
        store.note(teamId, projectId, answer);
        if (live.again) { live.again = false; readMembers(); }
        draw();
      });
    }

    // The sections that read on their own come and go with the role: rules for any member, activity for admins.
    function syncParts() {
      const c = ctx();
      const parts = { call, reader, nameOf: c.nameOf, conversationTitle, timeText: c.timeText, errorText: c.errorText, onChange: () => draw() };
      if (row() && !home) home = homeModule.createHome({ teamId, projectId, store, ctx, reader, call, role: () => (row().role === 'owner' ? 'admin' : row().role), name, onChange: () => draw(), onShow, openAt: (options) => openAt(options) });
      else if (!row() && home) { home.dispose(); home = null; }
      if (row() && !rules) rules = rulesModule.createRules({ teamId, projectId, isAdmin, ...parts }); else if (!row() && rules) { rules.dispose(); rules = null; }
      if (row() && !pulse) pulse = pulseModule.createPulse({ teamId, projectId, isAdmin, projectName: name, ...parts }); else if (!row() && pulse) { pulse.dispose(); pulse = null; }
      if (row() && !review) review = reviewModule.createReview({ teamId, projectId, isAdmin, projectName: name, ...parts }); else if (!row() && review) { review.dispose(); review = null; }
      if (row() && !commands) commands = commandsModule.createCommands({ teamId, projectId, isAdmin, projectName: name, ...parts }); else if (!row() && commands) { commands.dispose(); commands = null; }
      if (row() && !brain) brain = brainModule.createBrain({ teamId, projectId, isAdmin, canWrite: () => isAdmin() || (row() || {}).role === 'writer', projectName: name, ...parts }); else if (!row() && brain) { brain.dispose(); brain = null; }
      if (isAdmin() && !activity) activity = activityModule.createActivity({ teamId, projectId, ...parts }); else if (!isAdmin() && activity) { activity.dispose(); activity = null; }
    }

    async function run(key, place, method, payload, after) {
      if (live.busy.has(key) || live.disposed) return;
      live.busy.add(key);
      live.notes[place] = '';
      draw();
      // A transfer's cancel names the team only (one transfer a team at a time).
      const answer = await store.call(method, { ...ids, ...payload });
      if (live.disposed) return;
      live.busy.delete(key);
      store.note(teamId, projectId, answer);
      if (!answer.ok) live.notes[place] = deleteRefusal(method, answer) || ctx().errorText(answer.error);
      else if (after) after(answer);
      draw();
    }

    // E24 with the running conversation named, when this client knows one; else the landed sentence.
    function deleteRefusal(method, answer) {
      if (method !== 'projectDelete' || !answer.error || answer.error.reason !== 'team_project_busy') return '';
      const s = state();
      const busy = s ? s.conversations.find((c) => c.project_id === projectId && s.activity[c.session_id]) : null;
      return busy ? jt('team.projects.deleteBusy', '{project} cannot be deleted while a turn is running or an approval is waiting in it (“{conversation}” is running). Try again when they have finished.',
        { project: name(), conversation: column.clean(busy.title) || jt('team.projects.untitled', 'Untitled conversation') }) : '';
    }

    // ------------------------------------------------------------ markup

    function switchHtml() {
      return inv().segmentedControl({ id: 'teamProjectView', className: 'team-page-switch', ariaLabel: jt('team.projects.viewLabel', 'Project view'), value: view(),
        options: [{ value: 'home', label: jt('team.projects.viewHome', 'Home'), tooltip: jt('team.projects.viewHomeTitle', 'Chats, brief, places and changes') },
          { value: 'settings', label: jt('team.projects.viewSettings', 'Settings'), tooltip: jt('team.projects.viewSettingsTitle', 'Members, rules, review and commands') }] });
    }

    function header(sub, switcher = false) {
      const back = jt('team.chat.back', 'Back to the list');
      const backButton = inv().actionButton({ plain: true, className: 'team-icon-btn team-back', ariaLabel: back, title: back, dataset: { 'team-tab-action': 'back' }, trustedHtml: BACK }) + (ctx().showList || '');
      const rename = jt('team.projects.rename', 'Rename {project}', { project: name() });
      const pen = isAdmin() && !(state() || { deleting: new Set() }).deleting.has(projectId)
        ? inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: rename, title: rename, dataset: { 'project-action': 'rename' }, trustedHtml: PEN }) : '';
      return '<header class="team-head">' + backButton + '<h2 class="team-head__name" dir="auto" title="' + escapeHtml(name()) + '">' + escapeHtml(name()) + '</h2>'
        + (sub ? '<span class="team-head__sub">' + escapeHtml(sub) + '</span>' : '') + '<div class="team-head__actions">' + (switcher ? switchHtml() : '') + pen + '</div></header>';
    }

    function subLine(role) {
      const count = live.members ? live.members.length : 0;
      if (count === 1 && role === 'admin') return jt('team.projects.subJustYou', 'Shared project · just you · you are its admin');
      const you = role === 'admin' ? jt('team.projects.youAdmin', 'you are an admin') : role === 'writer' ? jt('team.projects.youWriter', 'you are a writer') : jt('team.projects.youReader', 'you are a reader');
      if (!count) return jt('team.projects.subNoCount', 'Shared project · {you}', { you });
      return jtn('team.projects.sub', count, { you }, 'Shared project · {count} member · {you}', 'Shared project · {count} members · {you}');
    }

    function memberRow(member, admin) {
      const c = ctx();
      const me = member.member_id === c.team.member_id;
      const person = personOf(member.member_id);
      const shown = c.nameOf(member.member_id);
      const label = me ? jt('settings.team.people.you', '{name} (you)', { name: shown }) : shown;
      const capped = person && person.role === 'read_only';
      const fact = capped ? jt('team.projects.readOnlyHere', 'read-only in the team, so Reader here') : '';
      let acts = '<span class="team-set-person__fact">' + escapeHtml(roleWord(member.role)) + '</span>';
      if (admin && !me) {
        const roleLabel = jt('team.projects.roleFor', 'Role for {name}', { name: shown });
        acts = inv().selectField({ id: 'teamProjectRole-' + member.member_id, ariaLabel: roleLabel, tooltip: capped ? fact : roleLabel, value: member.role, disabled: capped || live.busy.has('role:' + member.member_id),
          options: ROLES.map((role) => ({ value: role, label: roleWord(role) })), dataset: { 'project-input': 'member-role', 'member-id': member.member_id } })
          + button('member-remove', jt('team.projects.remove', 'Remove'), { variant: 'ghost', title: jt('team.projects.removeTitle', 'Remove {name} from the project', { name: shown }),
            disabled: live.busy.has('remove:' + member.member_id), dataset: { 'member-id': member.member_id } });
      }
      return '<li class="team-set-person"><div class="team-set-person__who"><span class="team-set-person__name" dir="auto">' + escapeHtml(label) + '</span>'
        + (fact ? '<span class="team-set-person__fact">' + escapeHtml(fact) + '</span>' : '') + '</div><div class="team-set-person__acts">' + acts + '</div></li>';
    }

    // Add someone: a person who is read-only in the team joins as a reader (the role is fixed and says why).
    const addRoleOf = () => ((personOf(live.addWho) || {}).role === 'read_only' ? 'reader' : live.addRole);

    function membersSection(role) {
      const admin = role === 'admin';
      const members = live.members || [];
      const rows = members.map((member) => memberRow(member, admin)).join('');
      let add = '';
      if (admin) {
        const inside = new Set(members.map((m) => m.member_id));
        const choices = (ctx().roster || []).filter((m) => !inside.has(m.member_id));
        const full = choices.length === 0;
        if (!full && !choices.some((m) => m.member_id === live.addWho)) live.addWho = choices[0].member_id;
        const fullReason = jt('team.projects.addEveryoneInReason', 'Everyone on the team is already in this project.');
        const describedBy = full ? ADD_REASON_ID : '';
        const capped = !full && (personOf(live.addWho) || {}).role === 'read_only';
        const roleTip = full ? fullReason : capped ? jt('team.projects.readOnlyHere', 'read-only in the team, so Reader here') : jt('team.projects.addRole', 'Role');
        const whoOptions = full ? [{ value: '', label: jt('team.projects.addEveryoneIn', 'Everyone is in this project') }]
          : choices.map((m) => ({ value: m.member_id, label: column.clean(m.display_name) }));
        add = '<div class="team-members-add">'
          + inv().selectField({ id: 'teamProjectAddWho', ariaLabel: jt('team.projects.addWho', 'Add someone'), tooltip: full ? fullReason : jt('team.projects.addWho', 'Add someone'),
            value: full ? '' : live.addWho, disabled: full, describedBy, options: whoOptions, dataset: { 'project-input': 'add-who' } })
          + inv().selectField({ id: 'teamProjectAddRole', ariaLabel: jt('team.projects.addRole', 'Role'), tooltip: roleTip,
            value: full ? live.addRole : addRoleOf(), disabled: full || capped, describedBy, options: ROLES.map((r) => ({ value: r, label: roleWord(r) })), dataset: { 'project-input': 'add-role' } })
          + inv().actionButton({ label: jt('team.projects.add', 'Add'), variant: 'secondary', size: 'sm', title: full ? fullReason : jt('team.projects.addTitle', 'Add this person to the project'),
            disabled: full || live.busy.has('add'), dataset: { 'project-action': 'member-add' }, ...(full ? { attrs: { 'aria-describedby': ADD_REASON_ID } } : {}) })
          + '</div><p class="team-set-reason" id="' + ADD_REASON_ID + '">' + (full ? escapeHtml(fullReason) : '') + '</p>';
      }
      return section('members', jt('team.projects.members', 'Members'), add + (rows ? '<ul class="team-set-list team-members-list">' + rows + '</ul>' : '') + note(live.membersError) + note(live.notes.members),
        live.members ? number(members.length) : '', true);
    }

    // Leave, a row of the last group (C20: a project always has an admin, so the only admin's is greyed and its reason is the row's help); a refusal's note follows it.
    function leaveSection() {
      const only = onlyAdmin();
      const label = jt('team.projects.leave', 'Leave this project');
      const r = inv().settingsField({ variant: 'row', id: 'teamProjectLeave', label, className: only ? 'settings-field--unavailable' : '', help: jt('team.projects.leaveHelp', 'You stop seeing its conversations, its channel and its files until a project admin adds you back.'),
        reason: only ? jt('team.projects.leaveOnlyAdminReason', 'A project always has an admin. Make someone else its admin first.') : '',
        controlHtml: button('leave', label, { title: only ? jt('team.projects.leaveOnlyAdmin', 'A project always has an admin.') : jt('team.projects.leaveTitle', 'Stop being a member of {project}', { project: name() }), disabled: only || live.busy.has('leave') }) });
      return '<section data-team-project-section="leave">' + r + note(live.notes.leave) + '</section>';
    }

    const deleteFact = () => jt('team.projects.deleteFact', 'Deletes its conversations and archives its channel. Its files go to the host’s trash for 7 days.');
    // Delete, a row of the last group (a project's admin, or the team owner); a refusal's note follows it when the modal is closed.
    function deleteRow() {
      const heading = jt('team.projects.deleteHeading', 'Delete this project');
      const r = inv().settingsField({ variant: 'row', id: 'teamProjectDelete', label: heading, help: deleteFact(),
        controlHtml: button('delete', jt('team.projects.delete', 'Delete project…'), { title: jt('team.projects.deleteTitle', 'Delete {project} for everyone', { project: name() }) }) });
      return '<section data-team-project-section="delete">' + r + (live.dialog && live.dialog.kind === 'delete' ? '' : note(live.notes.delete)) + '</section>';
    }

    // D2, C4: members, approvals (the review mode and the rules) and the latest activity in one line, each fact a link to its group; only when all are known.
    function summaryLine() {
      const count = rules ? rules.count() : null;
      const latest = activity ? activity.latest() : null;
      const mode = review ? review.mode() : null; // '' after a failed read: the fact says the rules only
      if (!live.members || count === null || latest === null || mode === null) return '';
      const word = mode === 'second_eyes' ? jt('team.review.mode.secondEyes', 'Second Eyes') + ' · ' : mode ? jt('team.review.mode.standard', 'Standard') + ' · ' : '';
      const facts = [{ id: 'members', label: jt('team.projects.members', 'Members'), value: number(live.members.length) + ' · ' + jt('team.projects.youAdmin', 'you are an admin') },
        { id: 'rules', label: jt('team.projects.summaryApprovals', 'Approvals'), value: word + (count ? jtn('team.rules.count', count, {}, '{count} rule', '{count} rules') : jt('team.projects.summaryNoRules', 'No rules')) },
        { id: 'activity', label: jt('team.activity.heading', 'Activity'), value: latest ? jt('team.projects.summaryLatest', 'latest {time}', { time: ctx().timeText(latest) }) : jt('team.projects.summaryNothing', 'Nothing yet') }];
      return teamView.summaryLine(facts, (id) => 'data-project-action="summary-jump" data-jump="' + id + '"');
    }

    // A place in Settings: its group is shown, then its heading takes the focus.
    function jump(id) {
      groups.choose(viewKey, groups.groupOf(id));
      draw();
      const heading = root.querySelector('[data-team-project-section="' + id + '"] > h4');
      if (!heading) return;
      heading.setAttribute('tabindex', '-1');
      heading.focus({ preventScroll: true });
      if (typeof heading.scrollIntoView === 'function') heading.scrollIntoView({ block: 'nearest' });
    }

    function memberParts() {
      const r = row();
      const s = state();
      const role = r.role === 'owner' ? 'admin' : r.role;
      const deleting = s.deleting.has(projectId) ? '<p class="team-note-line" role="status">' + escapeHtml(jt('team.projects.deleting', 'This project is being deleted. Nothing in it can change; the delete finishes when the team’s host next starts.')) + '</p>' : '';
      const lede = jt('team.projects.settingsLedeGroups', 'What Jenny knows here, who works in {project}, and what Jenny may do here without asking.', { project: name() });
      const admin = role === 'admin';
      const mayDelete = admin || isOwner();
      const header0 = { header: header(subLine(role), true), notes: note(live.dialog && live.dialog.kind === 'rename' ? '' : live.notes.header) + deleting };
      if (view() === 'home') return { ...header0, home: home ? home.html() : '' };
      const shown = shownGroups();
      const waiting = admin && rules ? rules.waiting() : 0;
      return { ...header0, lede: '<p class="team-page__lede">' + escapeHtml(lede) + '</p>' + (admin ? summaryLine() : ''),
        groups: groups.stripHtml({ value: groups.choice(viewKey, shown), groups: shown, waiting }), ...Object.fromEntries(shown.map((g) => ['head-' + g.id, groups.headHtml(g)])),
        brain: brain ? brain.html() : '', members: membersSection(role), rules: rules ? rules.html() : '', review: review ? review.html() : '', model: review ? review.modelHtml() : '',
        pulse: pulse ? pulse.html() : '', files: review && review.filesHtml ? review.filesHtml() : '', commands: commands ? commands.html() : '', activity: activity ? activity.html() : '',
        leave: leaveSection(), delete: mayDelete ? deleteRow() : '' };
    }

    function notMemberParts() {
      const lede = jt('team.projects.notMemberLede', 'You are not in this project, so its conversations, channel and files are not shown to you. As the team’s owner you can add yourself; that is written to the team’s activity log.');
      return { header: header(''), lede: '<p class="team-page__lede">' + escapeHtml(lede) + '</p>',
        join: '<div class="team-page__acts">' + button('join', jt('team.projects.addMyself', 'Add myself'), { variant: 'primary', title: jt('team.projects.addMyselfTitle', 'Join {project} as an admin', { project: name() }), disabled: live.busy.has('join') })
          + button('delete', jt('team.projects.delete', 'Delete project…'), { title: jt('team.projects.deleteTitle', 'Delete {project} for everyone', { project: name() }) }) + '</div>'
          + note(live.notes.join) + (live.dialog && live.dialog.kind === 'delete' ? '' : note(live.notes.delete)) };
    }

    // ------------------------------------------------------------ drawing

    root.innerHTML = OUTSIDE.map(groups.partDiv).join('') + '<div class="team-page"><div class="team-page__inner">' + ['lede', 'home', 'groups'].map(groups.partDiv).join('')
      + groups.frameHtml() + groups.partDiv('join') + '</div></div>';
    const partsEl = Object.fromEntries([...OUTSIDE, ...INSIDE].map((part) => [part, root.querySelector('[data-page-part="' + part + '"]')]));
    const wrappers = groups.GROUPS.map((g) => [g.id, root.querySelector('[data-team-group="' + g.id + '"]')]);

    const dataKey = (el) => (el.dataset ? el.dataset.requestSeq || el.dataset.ruleSeq || el.dataset.memberId || '' : '');
    function focused() {
      const active = root.ownerDocument.activeElement;
      if (!active || !root.contains(active)) return null;
      const part = active.closest('[data-page-part]');
      const radio = active.closest('.team-page-switch, .team-group-tabs') ? active.dataset.value : '';
      return { id: active.id, action: active.dataset ? active.dataset.projectAction || active.dataset.teamTabAction || '' : '', seq: dataKey(active), part: part ? part.dataset.pagePart : '', radio };
    }
    const busyKey = (d) => (d.kind === 'remove' ? 'remove:' + d.memberId : d.kind);
    const dialogValid = (d) => (d.kind === 'rename' ? canRename() : d.kind === 'remove' ? canRemove(d.memberId, d.inRoster) : d.kind === 'leave' ? Boolean(row()) && !onlyAdmin() : canDelete());
    function pruneModal() {
      if (live.dialog && !live.busy.has(busyKey(live.dialog)) && !dialogValid(live.dialog)) live.dialog = null;
    }

    function modalEntry() {
      const d = live.dialog;
      if (!d) return null;
      const busy = live.busy.has(busyKey(d));
      const cancel = jt('team.projects.cancel', 'Cancel');
      const danger = (key, title, summary, label, bodyHtml = '') => ({ key, tone: 'danger', title, summary, bodyHtml,
        actions: [{ id: 'cancel', label: cancel, disabled: busy }, { id: d.kind, label, variant: 'primary', disabled: busy }] });
      if (d.kind === 'rename') {
        const label = jt('team.projects.renameLabel', 'Project name');
        return { sig: ['rename', name(), busy, live.notes.header].join('\0'), meta: { kind: 'rename' }, spec: { key: 'rename',
          title: jt('team.projects.rename', 'Rename {project}', { project: name() }),
          bodyHtml: '<div class="team-modal-form">' + globalThis.inventoryTextField({ id: RENAME_ID, label, value: d.value, maxLength: 80, disabled: busy, dataset: { 'project-input': 'rename' } }) + note(live.notes.header) + '</div>',
          initialFocus: '#' + RENAME_ID, selectText: true, submitAction: 'save',
          actions: [{ id: 'cancel', label: cancel, disabled: busy }, { id: 'save', label: jt('team.projects.save', 'Save'), variant: 'primary', disabled: busy }] } };
      }
      if (d.kind === 'remove') {
        const shown = ctx().nameOf(d.memberId);
        const params = { name: shown, project: name() };
        const go = jt('team.projects.removeGo', 'Remove {name}', params);
        return { sig: ['remove', d.memberId, shown, name(), busy].join('\0'), meta: { kind: 'remove', memberId: d.memberId, index: d.index },
          spec: danger('remove:' + d.memberId, go, jt('team.projects.removeConfirm', 'Remove {name} from {project}? They no longer see its conversations, its channel or its files. You can add them back.', params), go) };
      }
      if (d.kind === 'leave') {
        return { sig: ['leave', name(), busy].join('\0'), meta: { kind: 'leave' },
          spec: danger('leave', jt('team.projects.leave', 'Leave this project'), jt('team.projects.leaveConfirm', 'Leave {project}? You stop seeing its conversations, its channel and its files until a project admin adds you back.', { project: name() }), jt('team.projects.leaveGo', 'Leave {project}', { project: name() })) };
      }
      const s = state();
      const conversations = row() ? (s ? s.conversations.filter((c) => c.project_id === projectId).length : 0) : null;
      const params = { project: name() };
      const go = jt('team.projects.deleteGo', 'Delete {project}', params);
      const sentence = conversations === null
        ? jt('team.projects.deleteConfirmNoCount', 'Delete {project}? Its conversations are deleted and its channel is archived for everyone. Its files stay in the host’s trash for 7 days, where only the host’s owner can get them back.', params)
        : jtn('team.projects.deleteConfirm', conversations, params, 'Delete {project}? Its {count} conversation is deleted and its channel is archived for everyone. Its files stay in the host’s trash for 7 days, where only the host’s owner can get them back.',
          'Delete {project}? Its {count} conversations are deleted and its channel is archived for everyone. Its files stay in the host’s trash for 7 days, where only the host’s owner can get them back.');
      return { sig: ['delete', name(), conversations, busy, live.notes.delete].join('\0'), meta: { kind: 'delete' }, spec: danger('delete', go, sentence, go, note(live.notes.delete)) };
    }

    const controlOf = (action, memberId) => {
      const el = [...root.querySelectorAll('[data-project-action="' + action + '"]')].find((b) => !memberId || b.dataset.memberId === memberId);
      return el && !el.disabled ? el : null;
    };
    function restoreFocus() {
      const prev = lastModal;
      lastModal = null;
      if (!prev || live.disposed) return null;
      if (prev.kind !== 'remove') return controlOf(prev.kind) || root.querySelector('.team-back');
      const keep = (el) => !el.disabled && (!prev.removed || el.dataset.memberId !== prev.memberId);
      const list = [...root.querySelectorAll('[data-project-action="member-remove"]')].filter(keep);
      const role = [...root.querySelectorAll('select[data-project-input="member-role"]')].find(keep);
      const pick = (!prev.removed && controlOf('member-remove', prev.memberId)) || list[Math.min(Math.max(0, prev.index || 0), list.length - 1)] || role || root.querySelector('#teamProjectAddWho:not([disabled])');
      if (pick) return pick;
      const heading = root.querySelector('[data-team-project-section="members"] > h4');
      if (heading) { heading.setAttribute('tabindex', '-1'); return heading; }
      return root.querySelector('.team-back');
    }

    const modal = teamModal().createModalHost({
      id: 'team-project-page-modal',
      doc: () => root.ownerDocument,
      canClose: () => !live.dialog || !live.busy.has(busyKey(live.dialog)),
      onAction(actionId) {
        const d = live.dialog;
        if (!d || actionId !== (d.kind === 'rename' ? 'save' : d.kind)) return;
        if (!dialogValid(d)) { live.dialog = null; draw(); return; }
        if (d.kind === 'rename') {
          const checked = column.checkName(d.value);
          if (!checked.ok) { live.notes.header = ctx().errorText({ reason: checked.reason }); draw(); return; }
          void run('rename', 'header', 'projectRename', { name: checked.name }, () => { live.dialog = null; store.reread(teamId); });
        } else if (d.kind === 'remove') {
          void confirmed('remove', d.memberId, 'projectRemoveMember', { member_id: d.memberId }, () => { if (lastModal && lastModal.memberId === d.memberId) lastModal.removed = true; readMembers(); });
        } else if (d.kind === 'leave') {
          void confirmed('leave', '', 'projectLeave', {}, () => { store.reread(teamId); onClose(); });
        } else {
          void run('delete', 'delete', 'projectDelete', {}, () => { live.dialog = null; store.reread(teamId); onClose(); });
        }
      },
      onClose() {
        if (live.dialog && live.dialog.kind === 'rename') live.notes.header = '';
        if (live.dialog && live.dialog.kind === 'delete') live.notes.delete = '';
        live.dialog = null;
        modalSig = '';
        draw();
      },
      onInput: ({ target }) => {
        if (target && target.dataset && target.dataset.projectInput === 'rename' && live.dialog && live.dialog.kind === 'rename') live.dialog.value = target.value;
      },
      restoreFocus,
    });

    function syncModal() {
      if (live.disposed) return;
      pruneModal();
      const entry = modalEntry();
      if (!entry) { modalSig = ''; if (modal.isOpen()) modal.sync(null); return; }
      if (modal.isOpen() && entry.sig === modalSig) return;
      const removed = lastModal && lastModal.kind === entry.meta.kind && lastModal.memberId === entry.meta.memberId && lastModal.removed;
      lastModal = removed ? { ...entry.meta, removed: true } : entry.meta;
      modalSig = entry.sig;
      modal.open(entry.spec);
    }

    // The control again; else the part's first enabled button; else the back button.
    function refocus(key) {
      const doc = root.ownerDocument;
      if (!key || (doc.activeElement && doc.activeElement !== doc.body && root.contains(doc.activeElement))) return;
      const part = partsEl[key.part] || root;
      const same = (key.radio && part.querySelector('.inv-segmented [data-value="' + key.radio + '"]')) || (key.id && doc.getElementById(key.id)) || [...root.querySelectorAll('[data-project-action], [data-team-tab-action]')]
        .find((el) => (el.dataset.projectAction || el.dataset.teamTabAction) === key.action && dataKey(el) === key.seq);
      const next = (same && !same.disabled && same) || part.querySelector('button:not([disabled])') || root.querySelector('.team-back');
      if (next && typeof next.focus === 'function') next.focus({ preventScroll: true });
    }

    function draw() {
      if (live.disposed) return;
      // Not listed: a page just created waits for its row; any other was left, removed or deleted.
      if (!state() || (!row() && !(unjoined() && isOwner()))) {
        live.dialog = null;
        modalSig = '';
        modal.close({ restore: false, reason: 'gone' });
        if (!(ctx().fresh && ctx().fresh())) onClose();
        return;
      }
      syncParts();
      pruneModal();
      const next = row() ? memberParts() : notMemberParts();
      const key = focused();
      for (const [part, el] of Object.entries(partsEl)) {
        const html = next[part] || '';
        if (last[part] === html) continue;
        el.innerHTML = html;
        last[part] = html;
        renders.page += 1;
        renders[part] = (renders[part] || 0) + 1;
      }
      // Only the chosen group of a member's Settings shows (the others are drawn all the same).
      const shownGroup = row() && view() === 'settings' ? groups.choice(viewKey, shownGroups()) : '';
      for (const [id, el] of wrappers) { const hide = id !== shownGroup; if (el.hidden !== hide) el.hidden = hide; }
      const active = root.ownerDocument.activeElement;
      if (!modal.isOpen() && !(active && active.closest && active.closest('[data-step-modal]'))) refocus(key);
      syncModal();
      for (const part of [rules, review, brain, commands]) if (part && part.sync) part.sync();
    }

    // ------------------------------------------------------------ actions

    async function confirmed(kind, memberId, method, payload, after) {
      await run(kind === 'leave' ? 'leave' : 'remove:' + memberId, kind === 'leave' ? 'leave' : 'members', method, payload, after);
      if (live.disposed) return;
      live.dialog = null;
      draw();
    }

    function onClick(event) {
      if (pulse && pulse.onClick(event)) return;
      if (review && review.onClick(event)) return;
      if (commands && commands.onClick(event)) return;
      if (brain && brain.onClick(event)) return;
      const target = event.target && event.target.closest ? event.target.closest('[data-project-action]') : null;
      if (!target || target.disabled || !root.contains(target)) return;
      if (rules && rules.onClick(target)) return;
      if (activity && activity.onClick(target)) return;
      if (home && home.onClick(target, event)) return;
      const memberId = target.dataset.memberId;
      switch (target.dataset.projectAction) {
        case 'rename': if (canRename()) { live.notes.header = ''; live.dialog = { kind: 'rename', value: (row() || {}).name || '' }; draw(); } return;
        case 'member-remove': {
          if (!canRemove(memberId, false)) return;
          const index = [...root.querySelectorAll('[data-project-action="member-remove"]')].findIndex((b) => b.dataset.memberId === memberId);
          live.dialog = { kind: 'remove', memberId, index: Math.max(0, index), inRoster: Boolean(personOf(memberId)) };
          draw();
          return;
        }
        case 'member-add': if (live.addWho && !(live.members || []).some((m) => m.member_id === live.addWho)) void run('add', 'members', 'projectAddMember', { member_id: live.addWho, role: addRoleOf() }, () => readMembers()); return;
        case 'leave': if (row() && !onlyAdmin()) { live.dialog = { kind: 'leave' }; draw(); } return;
        case 'delete': if (canDelete()) { live.notes.delete = ''; live.dialog = { kind: 'delete' }; draw(); } return;
        case 'join': void run('join', 'join', 'projectJoin', { role: 'admin' }, () => store.reread(teamId)); return;
        case 'summary-jump': event.preventDefault(); openAt({ view: 'settings', section: target.dataset.jump }); return;
        default:
      }
    }

    function setView(next) {
      if (next !== 'home' && next !== 'settings') return;
      if (view() !== next) { views.set(viewKey, next); draw(); }
    }
    // A place on the page: a section or a decision is in Settings, so it shows Settings first.
    function openAt(options) {
      const o = options && typeof options === 'object' ? options : {};
      setView(o.view === 'settings' || o.section || o.decisionId ? 'settings' : o.view === 'home' ? 'home' : view());
      if (typeof o.decisionId === 'string' && o.decisionId && brain) { groups.choose(viewKey, 'knows'); draw(); brain.reveal(o.decisionId); }
      else if (typeof o.section === 'string' && o.section) jump(o.section === 'brain' ? 'brief' : o.section);
    }
    function onSegment(event) {
      const d = event.detail;
      if (d && d.id === 'teamProjectView') setView(d.value);
      else if (d && d.id === 'teamProjectGroup') { groups.choose(viewKey, d.value); draw(); }
    }

    function onChange(event) {
      const target = event.target;
      if (!target || !target.dataset) return;
      if (pulse && pulse.onChange(event)) return;
      if (review && review.onChange(event)) return;
      const key = target.dataset.projectInput;
      if (key === 'add-who') { live.addWho = target.value; draw(); } else if (key === 'add-role') live.addRole = target.value;
      else if (key === 'member-role') {
        const memberId = target.dataset.memberId;
        void run('role:' + memberId, 'members', 'projectSetMember', { member_id: memberId, role: target.value }, () => readMembers());
      }
    }

    // Decisions' Archived fold keeps its own `toggle` (it does not bubble).
    const onToggle = (event) => { if (brain) brain.onToggle(event); };

    function onKeydown(event) {
      if (review && review.onKeydown(event)) return;
      if (commands && commands.onKeydown(event)) return;
      const link = event.key === ' ' && event.target && event.target.closest ? event.target.closest('[data-project-action="summary-jump"]') : null;
      if (link) { event.preventDefault(); link.click(); } // Space presses a link like a button
    }

    const listeners = [['click', onClick], ['change', onChange], ['keydown', onKeydown], ['toggle', onToggle, true], ['inv-segmented-change', onSegment]];
    for (const [type, handler, capture] of listeners) root.addEventListener(type, handler, capture);
    if (inv().segmentedControl && inv().segmentedControl.initSegmentedHandlers) inv().segmentedControl.initSegmentedHandlers(root);
    live.rowKey = JSON.stringify(row());
    readMembers();
    draw();

    return {
      // Only a change of this team moves the page: its own row reads the members again; its rules, requests or a
      // finished transfer read the rules and the activity again.
      update(change) {
        if (!change || change.team_id !== teamId || live.disposed) return;
        reader.hear(change); // before any part reads again
        if (home) home.update(change);
        if (change.type === 'projects') {
          const key = JSON.stringify(row());
          if (key !== live.rowKey) { live.rowKey = key; readMembers(); }
        }
        if (change.type === 'settings' && change.project_id === projectId) { for (const part of [pulse, review, commands, rules]) if (part) void part.refresh(); return; }
        if (change.type === 'brain' && change.project_id === projectId) { if (brain) void brain.refresh(change.rev); return; }
        if ((change.type === 'rules' || change.type === 'requests') && change.project_id === projectId) {
          if (rules) void rules.refresh();
          if (activity) void activity.refresh();
          draw();
          return;
        }
        if (change.type === 'transfer') {
          const transfer = (state() || {}).transfer;
          const now = transfer && transfer.project_id === projectId ? transfer.state : '';
          if (now === 'done' && live.transferState !== 'done' && activity) void activity.refresh();
          live.transferState = now;
        }
        if (['projects', 'transfer', 'activity', 'unjoined', 'roster', 'gone', 'list'].includes(change.type)) draw();
      },
      open: openAt,
      focusTarget: () => root.querySelector('.team-page button:not([disabled]), .team-back'),
      resources: () => ({ listeners: live.disposed ? 0 : listeners.length, rules: Boolean(rules), activity: Boolean(activity), home: Boolean(home) }),
      dispose() {
        if (live.disposed) return;
        live.disposed = true;
        modalSig = '';
        modal.dispose();
        for (const [type, handler, capture] of listeners) root.removeEventListener(type, handler, capture);
        for (const part of [rules, activity, pulse, brain, review, commands, home]) if (part) part.dispose();
        rules = activity = pulse = brain = review = commands = home = null;
        reader.dispose();
      },
    };
  }

  return { createProjectPage };
});
