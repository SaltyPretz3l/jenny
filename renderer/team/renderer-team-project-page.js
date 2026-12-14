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
 * is written only when its own markup changed, so a transfer push writes Home alone and the scroll stays where it is. A field someone is
 * typing in (the rename, the rule form's folder and reason) is never replaced: column.writeKeeping keeps its node. A click that replaces
 * its own button moves the focus into what replaced it. The members are read on open and when this project's own row changes (single
 * flight); Activity is read again on this project's rules, requests or a finished transfer. `dispose` leaves no timer or listener.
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
  const SVG = (paths) => '<svg viewBox="0 0 16 16" aria-hidden="true">' + paths + '</svg>';
  const BACK = SVG('<path d="M9.5 3.5L5 8l4.5 4.5"/>');
  const PEN = SVG('<path d="M10.5 3.5l2 2L6 12H4v-2z"/>');
  const ROLES = Object.freeze(['admin', 'writer', 'reader']);
  const RENAME_ID = 'teamProjectRename';
  const KEEP = Object.freeze([RENAME_ID, 'teamRuleFolder', 'teamRuleReason', 'teamReviewPath']);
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
    const live = { members: null, membersError: '', reading: false, again: false, rename: null, confirmDelete: false, confirm: null, addWho: '', addRole: 'writer',
      notes: {}, busy: new Set(), disposed: false, rowKey: '', transferState: '' };
    const last = {};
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
      if (live.rename) {
        const label = jt('team.projects.renameLabel', 'Project name');
        return '<header class="team-head">' + backButton + '<div class="team-inline-name">' + globalThis.inventoryTextField({ id: RENAME_ID, value: live.rename.value, ariaLabel: label, maxLength: 80, dataset: { 'project-input': 'rename' } })
          + button('rename-save', jt('team.projects.save', 'Save'), { variant: 'primary', disabled: live.busy.has('rename') }) + button('rename-cancel', jt('team.projects.cancel', 'Cancel')) + '</div></header>';
      }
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
      let sure = ''; // H21.1: Remove asks first; the confirm stands in the row where the button was
      const asking = admin && !me && live.confirm && live.confirm.kind === 'remove' && live.confirm.memberId === member.member_id;
      if (admin && !me) {
        const roleLabel = jt('team.projects.roleFor', 'Role for {name}', { name: shown });
        acts = inv().selectField({ id: 'teamProjectRole-' + member.member_id, ariaLabel: roleLabel, tooltip: capped ? fact : roleLabel, value: member.role, disabled: capped || live.busy.has('role:' + member.member_id),
          options: ROLES.map((role) => ({ value: role, label: roleWord(role) })), dataset: { 'project-input': 'member-role', 'member-id': member.member_id } })
          + (asking ? '' : button('member-remove', jt('team.projects.remove', 'Remove'), { variant: 'ghost', title: jt('team.projects.removeTitle', 'Remove {name} from the project', { name: shown }),
            disabled: live.busy.has('remove:' + member.member_id), dataset: { 'member-id': member.member_id } }));
        if (asking) {
          const params = { name: shown, project: name() };
          sure = column.confirmBlock(jt('team.projects.removeGo', 'Remove {name}', params), jt('team.projects.removeConfirm', 'Remove {name} from {project}? They no longer see its conversations, its channel or its files. You can add them back.', params),
            button('member-remove-go', jt('team.projects.removeGo', 'Remove {name}', params), { variant: 'danger', disabled: live.busy.has('remove:' + member.member_id), dataset: { 'member-id': member.member_id } })
            + button('member-cancel', jt('team.projects.cancel', 'Cancel'), { dataset: { 'member-id': member.member_id } }));
        }
      }
      return '<li class="team-set-person"><div class="team-set-person__who"><span class="team-set-person__name" dir="auto">' + escapeHtml(label) + '</span>'
        + (fact ? '<span class="team-set-person__fact">' + escapeHtml(fact) + '</span>' : '') + '</div><div class="team-set-person__acts">' + acts + '</div>' + sure + '</li>';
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
        if (choices.length) {
          if (!choices.some((m) => m.member_id === live.addWho)) live.addWho = choices[0].member_id;
          const capped = (personOf(live.addWho) || {}).role === 'read_only';
          const roleTip = capped ? jt('team.projects.readOnlyHere', 'read-only in the team, so Reader here') : jt('team.projects.addRole', 'Role');
          add = '<div class="team-page__acts">' + inv().selectField({ id: 'teamProjectAddWho', ariaLabel: jt('team.projects.addWho', 'Add someone'), tooltip: jt('team.projects.addWho', 'Add someone'), value: live.addWho,
            options: choices.map((m) => ({ value: m.member_id, label: column.clean(m.display_name) })), dataset: { 'project-input': 'add-who' } })
            + inv().selectField({ id: 'teamProjectAddRole', ariaLabel: jt('team.projects.addRole', 'Role'), tooltip: roleTip, value: addRoleOf(), disabled: capped,
              options: ROLES.map((r) => ({ value: r, label: roleWord(r) })), dataset: { 'project-input': 'add-role' } })
            + button('member-add', jt('team.projects.add', 'Add'), { title: jt('team.projects.addTitle', 'Add this person to the project'), disabled: live.busy.has('add') }) + '</div>';
        }
      }
      return section('members', jt('team.projects.members', 'Members'), (rows ? '<ul class="team-set-list">' + rows + '</ul>' : '') + note(live.membersError) + add + note(live.notes.members),
        live.members ? number(members.length) : '', true);
    }

    // Leave, a row of the last group (C20: a project always has an admin, so the only admin's is greyed and its reason is the row's help); its confirm and a refusal's note follow it.
    function leaveSection(role) {
      const admins = (live.members || []).filter((m) => m.role === 'admin');
      const only = role === 'admin' && admins.length === 1 && admins[0].member_id === ctx().team.member_id;
      const label = jt('team.projects.leave', 'Leave this project');
      const row = inv().settingsField({ variant: 'row', id: 'teamProjectLeave', label, className: only ? 'settings-field--unavailable' : '', help: jt('team.projects.leaveHelp', 'You stop seeing its conversations, its channel and its files until a project admin adds you back.'),
        reason: only ? jt('team.projects.leaveOnlyAdminReason', 'A project always has an admin. Make someone else its admin first.') : '',
        controlHtml: button('leave', label, { title: only ? jt('team.projects.leaveOnlyAdmin', 'A project always has an admin.') : jt('team.projects.leaveTitle', 'Stop being a member of {project}', { project: name() }), disabled: only || live.busy.has('leave') }) });
      const sure = live.confirm && live.confirm.kind === 'leave' ? column.confirmBlock(label, jt('team.projects.leaveConfirm', 'Leave {project}? You stop seeing its conversations, its channel and its files until a project admin adds you back.', { project: name() }),
        button('leave-go', jt('team.projects.leaveGo', 'Leave {project}', { project: name() }), { variant: 'danger', disabled: live.busy.has('leave') }) + button('leave-cancel', jt('team.projects.cancel', 'Cancel'))) : '';
      return '<section data-team-project-section="leave">' + row + sure + note(live.notes.leave) + '</section>';
    }

    const deleteFact = () => jt('team.projects.deleteFact', 'Deletes its conversations and archives its channel. Its files go to the host’s trash for 7 days.');
    // `conversations`: the count this client knows, or null (the owner's page for a project they are not in).
    function deleteConfirm(conversations) {
      const params = { project: name() };
      const sentence = conversations === null
        ? jt('team.projects.deleteConfirmNoCount', 'Delete {project}? Its conversations are deleted and its channel is archived for everyone. Its files stay in the host’s trash for 7 days, where only the host’s owner can get them back.', params)
        : jtn('team.projects.deleteConfirm', conversations, params, 'Delete {project}? Its {count} conversation is deleted and its channel is archived for everyone. Its files stay in the host’s trash for 7 days, where only the host’s owner can get them back.',
          'Delete {project}? Its {count} conversations are deleted and its channel is archived for everyone. Its files stay in the host’s trash for 7 days, where only the host’s owner can get them back.');
      return column.confirmBlock(jt('team.projects.deleteGo', 'Delete {project}', params), sentence,
        button('delete-go', jt('team.projects.deleteGo', 'Delete {project}', params), { variant: 'danger', disabled: live.busy.has('delete') }) + button('delete-cancel', jt('team.projects.cancel', 'Cancel')));
    }

    // Delete, a row of the last group (a project's admin, or the team owner); its confirm and a refusal's note follow it.
    function deleteRow(conversations) {
      const heading = jt('team.projects.deleteHeading', 'Delete this project');
      const row = inv().settingsField({ variant: 'row', id: 'teamProjectDelete', label: heading, help: deleteFact(),
        controlHtml: button('delete', jt('team.projects.delete', 'Delete project…'), { title: jt('team.projects.deleteTitle', 'Delete {project} for everyone', { project: name() }) }) });
      // The row's title is the group's only naming of it (as the leave row's is): no second heading for the same words.
      return '<section data-team-project-section="delete">' + row + (live.confirmDelete ? deleteConfirm(conversations) : '') + note(live.notes.delete) + '</section>';
    }

    // The owner's page for a project they are not in (its confirm stands where its button was).
    function deleteSection() {
      return section('delete', jt('team.projects.deleteHeading', 'Delete this project'), '<p class="team-page__fact">' + escapeHtml(deleteFact()) + '</p>'
        + deleteConfirm(null) + note(live.notes.delete));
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
      const conversations = s.conversations.filter((c) => c.project_id === projectId).length;
      const deleting = s.deleting.has(projectId) ? '<p class="team-note-line" role="status">' + escapeHtml(jt('team.projects.deleting', 'This project is being deleted. Nothing in it can change; the delete finishes when the team’s host next starts.')) + '</p>' : '';
      const lede = jt('team.projects.settingsLedeGroups', 'What Jenny knows here, who works in {project}, and what Jenny may do here without asking.', { project: name() });
      const admin = role === 'admin';
      const mayDelete = admin || isOwner();
      const header0 = { header: header(subLine(role), true), notes: note(live.notes.header) + deleting };
      if (view() === 'home') return { ...header0, home: home ? home.html() : '' };
      const shown = shownGroups();
      const waiting = admin && rules ? rules.waiting() : 0;
      return { ...header0, lede: '<p class="team-page__lede">' + escapeHtml(lede) + '</p>' + (admin ? summaryLine() : ''),
        groups: groups.stripHtml({ value: groups.choice(viewKey, shown), groups: shown, waiting }), ...Object.fromEntries(shown.map((g) => ['head-' + g.id, groups.headHtml(g)])),
        brain: brain ? brain.html() : '', members: membersSection(role), rules: rules ? rules.html() : '', review: review ? review.html() : '', model: review ? review.modelHtml() : '',
        pulse: pulse ? pulse.html() : '', files: review && review.filesHtml ? review.filesHtml() : '', commands: commands ? commands.html() : '', activity: activity ? activity.html() : '',
        leave: leaveSection(role), delete: mayDelete ? deleteRow(conversations) : '' };
    }

    function notMemberParts() {
      const lede = jt('team.projects.notMemberLede', 'You are not in this project, so its conversations, channel and files are not shown to you. As the team’s owner you can add yourself; that is written to the team’s activity log.');
      return { header: header(''), lede: '<p class="team-page__lede">' + escapeHtml(lede) + '</p>',
        join: '<div class="team-page__acts">' + button('join', jt('team.projects.addMyself', 'Add myself'), { variant: 'primary', title: jt('team.projects.addMyselfTitle', 'Join {project} as an admin', { project: name() }), disabled: live.busy.has('join') })
          + (live.confirmDelete ? '' : button('delete', jt('team.projects.delete', 'Delete project…'), { title: jt('team.projects.deleteTitle', 'Delete {project} for everyone', { project: name() }) })) + '</div>'
          + note(live.notes.join) + (live.confirmDelete ? deleteSection() : note(live.notes.delete)) };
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
    // The control again; else, in the part it was in, a confirm's first field or its Cancel; else the part's first
    // button; else the back button.
    function refocus(key) {
      const doc = root.ownerDocument;
      if (!key || (doc.activeElement && doc.activeElement !== doc.body && root.contains(doc.activeElement))) return;
      const part = partsEl[key.part] || root;
      const same = (key.radio && part.querySelector('.inv-segmented [data-value="' + key.radio + '"]')) || (key.id && doc.getElementById(key.id)) || [...root.querySelectorAll('[data-project-action], [data-team-tab-action]')]
        .find((el) => (el.dataset.projectAction || el.dataset.teamTabAction) === key.action && dataKey(el) === key.seq);
      const confirm = part.querySelector('.team-set-confirm');
      const next = (same && !same.disabled && same)
        || (confirm && (confirm.querySelector('input, select, textarea') || [...confirm.querySelectorAll('button:not([disabled])')].pop()))
        || part.querySelector('button:not([disabled])') || root.querySelector('.team-back');
      if (next && typeof next.focus === 'function') next.focus({ preventScroll: true });
    }

    function draw() {
      if (live.disposed) return;
      // Not listed: a page just created waits for its row; any other was left, removed or deleted.
      if (!state() || (!row() && !(unjoined() && isOwner()))) { if (!(ctx().fresh && ctx().fresh())) onClose(); return; }
      syncParts();
      const next = row() ? memberParts() : notMemberParts();
      const key = focused();
      for (const [part, el] of Object.entries(partsEl)) {
        const html = next[part] || '';
        if (last[part] === html) continue;
        column.writeKeeping(el, html, KEEP);
        last[part] = html;
        renders.page += 1;
        renders[part] = (renders[part] || 0) + 1;
      }
      // Only the chosen group of a member's Settings shows (the others are drawn all the same).
      const shownGroup = row() && view() === 'settings' ? groups.choice(viewKey, shownGroups()) : '';
      for (const [id, el] of wrappers) { const hide = id !== shownGroup; if (el.hidden !== hide) el.hidden = hide; }
      refocus(key);
    }

    // ------------------------------------------------------------ actions

    // H21.1: Remove and Leave ask first. The confirm's Cancel takes the focus; Cancel, Escape and the answer close it and give the focus back.
    function focusControl(action, memberId) {
      const el = Array.from(root.querySelectorAll('[data-project-action="' + action + '"]')).find((b) => !memberId || b.dataset.memberId === memberId);
      if (el && !el.disabled) el.focus({ preventScroll: true });
    }
    // The part that holds the open confirm: Leave's own, or Members (Remove).
    const confirmPart = (kind) => (kind === 'leave' ? partsEl.leave : partsEl.members);
    function ask(kind, memberId = '') {
      live.confirm = { kind, memberId };
      draw();
      const cancel = confirmPart(kind).querySelector('.team-set-confirm [data-project-action$="-cancel"]');
      if (cancel) cancel.focus({ preventScroll: true });
    }
    function closeConfirm() {
      const c = live.confirm;
      live.confirm = null;
      draw();
      if (c) focusControl(c.kind === 'leave' ? 'leave' : 'member-remove', c.memberId);
    }
    async function confirmed(kind, memberId, method, payload, after) {
      await run(kind === 'leave' ? 'leave' : 'remove:' + memberId, kind === 'leave' ? 'leave' : 'members', method, payload, after);
      if (live.disposed) return;
      live.confirm = null;
      draw();
      focusControl(kind === 'leave' ? 'leave' : 'member-remove', memberId);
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
        case 'rename': live.rename = { value: (row() || {}).name || '' }; draw(); { const field = root.querySelector('#' + RENAME_ID); if (field) field.focus(); } return;
        case 'rename-cancel': live.rename = null; draw(); return;
        case 'rename-save': {
          const checked = column.checkName(live.rename ? live.rename.value : '');
          if (!checked.ok) { live.notes.header = ctx().errorText({ reason: checked.reason }); draw(); return; }
          void run('rename', 'header', 'projectRename', { name: checked.name }, () => { live.rename = null; store.reread(teamId); });
          return;
        }
        case 'member-remove': ask('remove', memberId); return;
        case 'member-remove-go': void confirmed('remove', memberId, 'projectRemoveMember', { member_id: memberId }, () => readMembers()); return;
        case 'member-cancel': case 'leave-cancel': closeConfirm(); return;
        case 'member-add': void run('add', 'members', 'projectAddMember', { member_id: live.addWho, role: addRoleOf() }, () => readMembers()); return;
        case 'leave': ask('leave'); return;
        case 'leave-go': void confirmed('leave', '', 'projectLeave', {}, () => { store.reread(teamId); onClose(); }); return;
        case 'delete': live.confirmDelete = true; draw(); { const cancel = root.querySelector('[data-project-action="delete-cancel"]'); if (cancel) cancel.focus({ preventScroll: true }); } return;
        case 'delete-cancel': live.confirmDelete = false; draw(); focusControl('delete'); return;
        case 'delete-go': void run('delete', 'delete', 'projectDelete', {}, () => { store.reread(teamId); onClose(); }); return;
        case 'join': void run('join', 'join', 'projectJoin', { role: 'admin' }, () => store.reread(teamId)); return;
        case 'summary-jump': event.preventDefault(); openAt({ view: 'settings', section: target.dataset.jump }); return;
        default:
      }
    }

    function onInput(event) {
      const target = event.target;
      if (!target || !target.dataset) return;
      if (rules && rules.onInput(target)) return;
      if (brain && brain.onInput(target)) return;
      if (review && review.onInput(event)) return;
      if (target.dataset.projectInput === 'rename' && live.rename) live.rename.value = target.value;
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
      if (rules && rules.onSelect(target)) return;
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
      if (brain && brain.onKeydown(event)) return;
      if (review && review.onKeydown(event)) return;
      if (commands && commands.onKeydown(event)) return;
      const link = event.key === ' ' && event.target && event.target.closest ? event.target.closest('[data-project-action="summary-jump"]') : null;
      if (link) { event.preventDefault(); link.click(); return; } // Space presses a link like a button
      if ((event.key === 'Escape' || event.key === 'Esc') && live.confirm && event.target && event.target.closest && event.target.closest('.team-set-confirm') && confirmPart(live.confirm.kind).contains(event.target)) {
        event.preventDefault();
        closeConfirm();
        return;
      }
      if ((event.key === 'Escape' || event.key === 'Esc') && live.confirmDelete && event.target && event.target.closest && event.target.closest('.team-set-confirm')) {
        event.preventDefault();
        onClick({ target: root.querySelector('[data-project-action="delete-cancel"]') });
        return;
      }
      if (event.target && event.target.id === RENAME_ID) {
        if (event.key === 'Enter') { event.preventDefault(); onClick({ target: root.querySelector('[data-project-action="rename-save"]') }); }
        else if (event.key === 'Escape') { event.preventDefault(); live.rename = null; draw(); }
      }
    }

    const listeners = [['click', onClick], ['input', onInput], ['change', onChange], ['keydown', onKeydown], ['toggle', onToggle, true], ['inv-segmented-change', onSegment]];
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
        for (const [type, handler, capture] of listeners) root.removeEventListener(type, handler, capture);
        for (const part of [rules, activity, pulse, brain, review, commands, home]) if (part) part.dispose();
        rules = activity = pulse = brain = review = commands = home = null;
        reader.dispose();
      },
    };
  }

  return { createProjectPage };
});
