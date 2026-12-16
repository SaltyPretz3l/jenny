/* Settings > Team markup (row 123, slice 1g-1): the status line, the You,
 * Host a team, Join, Teams you have joined and Get back in groups, built from
 * inventory primitives. Pure: a view model in, an HTML string out. The owner's
 * groups (Invite, People, Your devices, Activity, Ownership) are in
 * renderer-settings-team-owner-view.js. Design law: no side bars, no cards in
 * cards, dangerous actions behind an inline confirm. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-team-strings'));
    return;
  }
  root.rendererSettingsTeamView = factory(root.rendererSettingsTeamStrings);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  function inv() { return globalThis.inventory || {}; }
  function textFieldFn() { return globalThis.inventoryTextField || inv().textField; }

  // E64: what would host, join, reach a team or share the GPU is greyed while Force local is on, the state line its reason.
  const HELD_ACTIONS = new Set(['deploy', 'start', 'join', 'recover', 'confirm-recover', 'restore-open', 'restore-pick', 'restore-go',
    'new-open', 'new-go', 'net-save', 'net-on', 'net-code', 'share-start', 'leave', 'confirm-leave', 'cancel-request', 'enter-code',
    'reconnect', 'device-invite', 'leave-export', 'net-clear-token']);

  // One inventory button carrying its action and ids as data attributes; disabled while busy.
  function button(vm, action, label, { variant = 'secondary', ids = {}, busyKey = action, disabled = false, ariaLabel = '', title = '', ariaExpanded } = {}) {
    if (vm.forceLocal === true && HELD_ACTIONS.has(action)) { disabled = true; title = words.forceLocalText(); }
    const dataset = { 'team-action': action };
    if (ids.teamId) dataset['team-id'] = ids.teamId;
    if (ids.memberId) dataset['member-id'] = ids.memberId;
    if (ids.deviceId) dataset['device-id'] = ids.deviceId;
    if (ids.inviteId) dataset['invite-id'] = ids.inviteId;
    return inv().actionButton({ label, variant, size: 'sm', dataset, disabled: disabled || vm.isBusy(busyKey),
      ...(ariaLabel ? { ariaLabel } : {}), ...(title ? { title } : {}), ...(ariaExpanded === undefined ? {} : { ariaExpanded }) });
  }

  function groupStart(id) { return '<div class="settings-group team-set-group" role="group" aria-labelledby="teamGroup-' + id + '"'; }

  function group(id, heading, { copy = '', extra = '', body = '' } = {}) {
    const headingId = 'teamGroup-' + id;
    return groupStart(id) + ' data-team-group="' + id + '">'
      + '<h4 class="settings-group-heading" id="' + headingId + '">' + escapeHtml(heading)
      + (extra ? '<span class="team-set-count">' + escapeHtml(extra) + '</span>' : '') + '</h4>'
      + (copy ? '<p class="settings-group-copy">' + escapeHtml(copy) + '</p>' : '') + body + '</div>';
  }

  // The fold itself, for this page and a team project's page (renderer-team-project-page.js): `title` and `count` are
  // markup text already escaped (both callers lift them out of a heading they drew), `body` is what it holds.
  function foldMarkup(id, { title, count = '', body, open, summaryId = '' }) {
    return '<details class="settings-fold inv-disclosure" data-team-fold="' + id + '"' + (open ? ' open' : '') + '><summary' + (summaryId ? ' id="' + summaryId + '"' : '') + '>' + title
      + (count ? '<span class="settings-fold-count">' + count + '</span>' : '') + '</summary>' + body + '</details>';
  }

  // A rarely used group of the connected owner's page, folded under its own heading (row 168). `html` is one group's
  // markup; its heading text (and the count span after it) become the summary, and the heading itself stays inside for
  // aria-labelledby. `isOpen(id, html)` says whether it is open. A group with no heading in `html` is returned as it was.
  function fold(id, html, isOpen) {
    const match = html && /<h4 class="settings-group-heading"[^>]*>([^<]*)(?:<span class="team-set-count">([^<]*)<\/span>)?/.exec(html);
    return match ? foldMarkup(id, { title: match[1], count: match[2], body: html, open: isOpen(id, html) }) : html;
  }

  // The same for the group that ends `html` (the GPU groups arrive as one string with GPU use last).
  function foldLast(id, html, isOpen) {
    const at = html.indexOf(groupStart(id));
    return at < 0 ? html : html.slice(0, at) + fold(id, html.slice(at), isOpen);
  }

  // The summary line under the server status: one jump link per fact, `{ id, label, value }` with the group it opens.
  // `link(id)`: the link's attributes (a team project's page passes its own action).
  function summaryLine(facts, link = (id) => 'data-team-jump="' + id + '"') {
    if (!facts.length) return '';
    return '<ul class="team-set-summary">' + facts.map((fact) => '<li><a href="#" ' + link(fact.id) + '><span>' + escapeHtml(fact.label)
      + '</span><b>' + escapeHtml(fact.value) + '</b></a></li>').join('') + '</ul>';
  }

  // Scrolls a group into view for a summary link, opening the fold that holds it, and moves focus to its heading.
  // Returns the id of the fold it opened, else ''. The only DOM work in this module.
  function revealGroup(root, id) {
    const target = root && root.querySelector('[data-team-group="' + id + '"]');
    if (!target) return '';
    const holder = target.closest('details[data-team-fold]');
    const opened = holder && !holder.open ? holder.getAttribute('data-team-fold') : '';
    if (opened) holder.open = true;
    const heading = target.querySelector('.settings-group-heading');
    if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
    const win = target.ownerDocument.defaultView;
    const still = Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
    return opened;
  }

  // Audit J3: the Team tab's start page asks Settings > Team to open on its Restore button (`globalThis[LANDING]`, set by
  // renderer-team-start.js just before it opens Settings). Called after each page write: the request is used once, when
  // the button is on the page (the host status may arrive after the first write), and dropped after LANDING_MS.
  const LANDING = 'jennyTeamSettingsLanding';
  const LANDING_MS = 15000;
  // Answers the fold it opened (for the section's `live.folds`, so a redraw keeps it open), '' when it opened none, or false when
  // it did not land. The request waits while the Team card is not on screen (a render of a hidden card would use it up).
  function landOnRestore(root) {
    const ask = globalThis[LANDING];
    if (!ask || !root) return false;
    if (typeof root.checkVisibility === 'function' && !root.checkVisibility()) return false;
    if (!(Date.now() - ask.at < LANDING_MS)) { delete globalThis[LANDING]; return false; }
    const action = { restore: 'restore-open', 'join-picture': 'join-picture' }[ask.part];
    const target = action ? root.querySelector('[data-team-action="' + action + '"]') : null;
    if (!target) return false;
    delete globalThis[LANDING];
    const holder = target.closest('details[data-team-fold]');
    const opened = holder && !holder.open ? holder.getAttribute('data-team-fold') : '';
    if (holder) holder.open = true;
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    target.focus({ preventScroll: true });
    return opened || '';
  }

  // Where focus was, as a selector that outlives a redraw: a control without an id is found again by its data attributes
  // (an action and the ids it carries), inside its segmented control when it is one of its choices.
  const FOCUS_ATTRS = ['data-team-action', 'data-team-id', 'data-member-id', 'data-device-id', 'data-invite-id', 'data-set-aside-id',
    'data-team-net-fold', 'data-team-jump', 'data-inv-toggle', 'data-value'];
  const attrSelector = (el, name) => '[' + name + '="' + el.getAttribute(name).replace(/["\\]/g, '\\$&') + '"]';
  function focusSelector(el) {
    const own = FOCUS_ATTRS.filter((name) => el.hasAttribute(name)).map((name) => attrSelector(el, name)).join('');
    if (!own) return '';
    const segmented = el.closest('[data-inv-segmented]');
    return (segmented ? attrSelector(segmented, 'data-inv-segmented') + ' ' : '') + el.localName + own;
  }

  // Remembers the focused control (and the selection in a text field) inside `target`; the function it returns puts focus
  // back after `target.innerHTML` was rewritten.
  function keepFocus(target) {
    const doc = target.ownerDocument;
    const active = doc && doc.activeElement && target.contains(doc.activeElement) ? doc.activeElement : null;
    if (!active) return () => {};
    const id = active.id;
    const selector = id ? '' : focusSelector(active);
    const selection = typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
    return () => {
      const again = id ? doc.getElementById(id) : selector ? target.querySelector(selector) : null;
      if (!again || typeof again.focus !== 'function') return;
      again.focus({ preventScroll: true });
      if (selection && typeof again.setSelectionRange === 'function') { try { again.setSelectionRange(selection[0], selection[1]); } catch (_error) { /* not a text field */ } }
    };
  }

  // Enter in a form's text field presses that form's own button: the field's id, then the actions to look for in its form.
  const ENTER_ACTIONS = Object.freeze({ teamNewName: ['deploy'], teamInviteCode: ['join'], teamTeamName: ['rename'], teamExportPass: ['export-go'],
    teamExportPass2: ['export-go'], teamDeleteName: ['del-go', 'old-del-go'], teamRestoreName: ['restore-go'], teamRestorePass: ['restore-go'],
    teamStartNewName: ['new-go'], teamReconnectInput: ['reconnect'], teamNetAddr: ['net-save'], teamNetRelay: ['net-save'], teamNetToken: ['net-save'] });
  function submitOnEnter(event) {
    const field = event.target;
    const actions = event.key === 'Enter' && !event.isComposing && !event.shiftKey && field && field.tagName === 'INPUT' ? ENTER_ACTIONS[field.id] : null;
    if (!actions) return false;
    const form = field.closest('.team-set-confirm') || field.closest('[data-team-group]');
    for (const action of actions) {
      const go = form && form.querySelector('[data-team-action="' + action + '"]');
      if (!go) continue;
      event.preventDefault();
      if (!go.disabled) go.click();
      return true;
    }
    return false;
  }

  function note(text, attrs = '') {
    return text ? '<p class="settings-field-note team-set-note" role="status"' + attrs + '>' + escapeHtml(text) + '</p>' : '';
  }

  function textInput(id, value, ariaLabel, { placeholder = '', maxLength = 40 } = {}) {
    return textFieldFn()({ id, value: value || '', ariaLabel, placeholder, maxLength });
  }

  function fieldRow(id, label, help, controlHtml, labelFor = '') {
    return inv().settingsField({ id, variant: 'row', label, help, controlHtml, ...(labelFor ? { labelFor } : {}) });
  }

  // The inline confirm under a row: one sentence, the action, Cancel. `busyKey` is the key its call runs under.
  function confirmBlock(vm, sentence, action, label, { variant = 'primary', ids = {}, busyKey = action } = {}) {
    return '<div class="team-set-confirm" role="group" aria-label="' + escapeHtml(label) + '"><p>' + escapeHtml(sentence) + '</p>'
      + '<div class="team-set-inline">' + button(vm, action, label, { variant, ids, busyKey })
      + button(vm, 'confirm-cancel', jt('settings.team.cancel', 'Cancel')) + '</div></div>';
  }

  // Leave's confirm (slice 2a-6c, owner pick 15): the sentence, then the offer to export first. While the export
  // runs its button cancels it and Leave waits; offline the export cannot run and Leave still works. Leave is never
  // done for the person and never blocked by an export that failed or was cancelled. `vm.leaveExport`: the shared
  // exporter's state for this team when Leave started it, else null.
  function leaveConfirm(vm, team, name) {
    const ids = { teamId: team.team_id };
    const run = vm.leaveExport && vm.leaveExport.teamId === team.team_id ? vm.leaveExport : null;
    const running = Boolean(run && (run.phase === 'gathering' || run.phase === 'saving'));
    const offline = team.state !== 'online';
    let said = '';
    if (offline) said = jt('settings.team.leaveExport.offline', '{team} is offline, so its messages cannot be exported now.', { team: name });
    else if (run && run.phase === 'done') said = jt('settings.team.leaveExport.done', 'Exported {count} messages from {total} conversations to {path}.', { count: (run.count || 0).toLocaleString(globalThis.jennyI18n?.tag?.()), total: run.total, path: run.path });
    else if (run && vm.exportLineText) said = vm.exportLineText(run);
    const exportButton = running
      ? button(vm, 'leave-export-cancel', jt('settings.team.leaveExport.cancel', 'Cancel the export'), { ids, disabled: run.phase === 'saving' })
      : button(vm, 'leave-export', jt('settings.team.leaveExport.action', 'Export my messages first…'), { ids, disabled: offline || vm.exportBusy === true });
    return '<div class="team-set-confirm" role="group" aria-label="' + escapeHtml(jt('settings.team.joined.leaveAction', 'Leave {team}', { team: name })) + '">'
      + '<p>' + escapeHtml(jt('settings.team.joined.leaveConfirm', 'Leave {team}? This PC disconnects from it and you lose its channels and shared projects. You can only come back with a new invite.', { team: name })) + '</p>'
      + '<p>' + escapeHtml(jt('settings.team.leaveExport.offer', 'To keep a copy of the messages you can read, export them first.')) + '</p>'
      + note(said, running ? ' data-team-export-line' : '') + '<div class="team-set-inline">' + exportButton
      + button(vm, 'confirm-leave', jt('settings.team.joined.leaveAction', 'Leave {team}', { team: name }), { variant: 'danger', ids, busyKey: 'leave:' + team.team_id, disabled: running })
      + button(vm, 'confirm-cancel', jt('settings.team.cancel', 'Cancel')) + '</div></div>';
  }

  // `factHtml` is the fact as markup the caller already escaped (the admit card's key in bold).
  function row(name, fact, actionsHtml, { extraHtml = '', factHtml = '' } = {}) {
    return '<li class="team-set-person"><div class="team-set-person__who"><span class="team-set-person__name">' + escapeHtml(name)
      + '</span>' + (factHtml || fact ? '<span class="team-set-person__fact">' + (factHtml || escapeHtml(fact)) + '</span>' : '') + '</div>'
      + '<div class="team-set-person__acts">' + actionsHtml + '</div>' + extraHtml + '</li>';
  }

  // This person's own devices in a team (a device list row may omit member_id).
  function ownDevicesOf(team, devices) {
    return (devices || []).filter((device) => team && (!device.member_id || device.member_id === team.member_id));
  }

  // Stop asks first while anyone else is in the team; `where` is the control that asked.
  function stopConfirm(vm, where) {
    if (vm.confirm !== 'stop:' + where) return '';
    return confirmBlock(vm, jt('settings.team.status.stopConfirm', 'Stop the server? Everyone else in the team is disconnected now. Nothing is deleted: members, projects and history come back when you start it.'),
      'confirm-stop', jt('settings.team.ownership.stopAction', 'Stop server'), { variant: 'danger', busyKey: 'stop' });
  }

  // ------------------------------------------------------------ status line

  function statusLine(vm) {
    const s = vm.status;
    if (!s) return '';
    const action = s.action === 'stop'
      ? button(vm, 'stop', jt('settings.team.status.stop', 'Stop'))
      : s.action === 'start' ? button(vm, 'start', jt('settings.team.status.start', 'Start'), { variant: 'primary', disabled: s.actionDisabled }) : '';
    const notes = [s.note, ...(s.notes || [])].filter(Boolean).map(escapeHtml).join(' ');
    return '<div class="settings-page-status team-set-status" role="status"' + (s.tone ? ' data-state="' + s.tone + '"' : '') + '>'
      + '<span class="settings-page-status-dot" aria-hidden="true"></span>'
      + '<span class="settings-page-status-label">' + escapeHtml(jt('settings.team.status.label', 'Server')) + '</span>'
      + '<span class="settings-page-status-value">' + escapeHtml(s.value) + '</span>'
      + '<span class="settings-page-status-note">' + notes + '</span>' + action + '</div>'
      + stopConfirm(vm, 'status') + note(vm.errors.status);
  }

  // ------------------------------------------------------------------ groups

  function youGroup(vm) {
    return group('you', jt('settings.team.you.heading', 'You'), {
      copy: jt('settings.team.you.copy', 'How you appear to the people in a team.'),
      body: fieldRow('teamYourNameRow', jt('settings.team.you.name', 'Your name'), jt('settings.team.you.nameHelp', '1 to 40 characters.'),
        textInput('teamYourName', vm.names.displayName, jt('settings.team.you.name', 'Your name')), 'teamYourName')
        + fieldRow('teamPcNameRow', jt('settings.team.you.pc', 'This PC’s name'), jt('settings.team.you.pcHelp', 'Helps you tell your devices apart.'),
          textInput('teamPcName', vm.names.label, jt('settings.team.you.pc', 'This PC’s name')), 'teamPcName')
        + note(vm.errors.you),
    });
  }

  function hostGroup(vm) {
    // OD-7: where desktop hosting cannot run (macOS, a packaged Linux) the form gives way to the reason and the other route.
    if (vm.platformBlocked) {
      return group('host', jt('settings.team.host.heading', 'Host a team'), {
        copy: jt('settings.team.host.platform', 'Hosting a team from the desktop app works only on Windows for now. To host one from another computer, run the headless server: see docs/operations/team-host-docker.md in the Jenny repository.'),
        body: vm.restoreHtml || '' });
    }
    return group('host', jt('settings.team.host.heading', 'Host a team'), {
      copy: jt('settings.team.host.copy', 'This PC becomes the team’s server. Up to eight people, you included. It runs while Jenny is open.'),
      body: fieldRow('teamNewNameRow', jt('settings.team.host.name', 'Team name'), jt('settings.team.host.nameHelp', 'Members see this name.'),
        textInput('teamNewName', vm.drafts.teamName, jt('settings.team.host.name', 'Team name')), 'teamNewName')
        + fieldRow('teamDeployRow', jt('settings.team.host.server', 'Team server'),
          jt('settings.team.host.serverHelp', 'Windows may ask once to allow Jenny on your network. People on the same network can then join with an invite.'),
          button(vm, 'deploy', jt('settings.team.host.startAction', 'Start the team'), { variant: 'primary' }))
        + note(vm.errors.host) + (vm.restoreHtml || ''),
    });
  }

  function joinGroup(vm) {
    const first = vm.teamCount === 0;
    const heading = first ? jt('settings.team.join.heading', 'Join a team') : jt('settings.team.join.another', 'Join another team');
    // At the limit the field stays only for a removed team: the service still refuses any other team.
    const full = vm.teamCount >= vm.maxTeams;
    if (full && !vm.joined.some((team) => team.state === 'revoked')) {
      return group('join', heading, { copy: jt('settings.team.join.full', 'Jenny can be in four teams at once. Leave one to join another.') });
    }
    return group('join', heading, {
      copy: full ? jt('settings.team.join.fullRevoked', 'Jenny can be in four teams at once. You can still paste a new invite for a team you were removed from.')
        : jt('settings.team.join.copyReview', 'Type the code someone read to you, paste an invite, or drop a picture of one. The team owner reviews your request.'),
      body: '<div class="team-set-inline">' + textInput('teamInviteCode', vm.drafts.invite, jt('settings.team.join.codeOrInvite', 'Code or invite'),
        { placeholder: jt('settings.team.join.codePlaceholder', 'Code or invite'), maxLength: 512 })
        + button(vm, 'join', jt('settings.team.join.join', 'Join')) + button(vm, 'join-picture', jt('settings.team.join.picture', 'Use a picture…'), { variant: 'ghost' }) + '</div>'
        + vm.pair.joinSeen(vm.drafts.invite) + note(vm.errors.join),
    });
  }

  function joinedRowActions(vm, team, extra) {
    const ids = { teamId: team.team_id };
    const leave = button(vm, 'leave', jt('settings.team.joined.leave', 'Leave'), { ids, busyKey: 'leave:' + team.team_id });
    if (extra.code) return button(vm, 'enter-code', jt('settings.team.member.enterCode', 'Enter reconnect code'), { ids, busyKey: 'reconnect:' + team.team_id }) + leave;
    switch (team.state) {
      case 'pending': return button(vm, 'cancel-request', jt('settings.team.joined.cancel', 'Cancel request'), { ids, busyKey: 'leave:' + team.team_id });
      case 'deleted':
      case 'revoked':
      case 'needs_repair': return button(vm, 'remove-team', jt('settings.team.joined.remove', 'Remove this team'), { ids, busyKey: 'remove:' + team.team_id });
      case 'online':
        return button(vm, 'device-invite', jt('settings.team.joined.addDevice', 'Add a device'), { ids, busyKey: 'device-invite:' + team.team_id })
          + button(vm, 'leave', jt('settings.team.joined.leave', 'Leave'), { ids, busyKey: 'leave:' + team.team_id });
      default: return button(vm, 'leave', jt('settings.team.joined.leave', 'Leave'), { ids, busyKey: 'leave:' + team.team_id });
    }
  }

  // H20: the owner's own device on the PC that runs the server can get back in from here; any other member needs a new invite.
  function revokedFact(vm, team) {
    return vm.revokedHostedId === team.team_id
      ? jt('settings.team.joined.revokedOwner', 'This PC lost its place in the team. You can get back in from this PC: use Get back in as the owner above.')
      : words.revokedText();
  }

  function joinedGroup(vm, revealHtml) {
    if (!vm.joined.length) return '';
    const rows = vm.joined.map((team) => {
      const name = words.teamName(team);
      const repair = team.state === 'needs_repair';
      const heading = repair ? jt('settings.team.joined.unreadable', 'Unreadable team') : name;
      // A needs_repair row has no role: its state words and the sentence for its reason. Slice 5-6: a deleted row
      // has no role either; `vm.memberRow` (renderer-settings-team-network.js) adds the path, hint and code.
      const extra = vm.memberRow ? vm.memberRow(team) : {};
      const fact = repair ? words.connectionText(team.state) + ' · ' + words.repairText(team.reason) + ' · ' + jt('settings.team.joined.repairId', 'Saved as {id}', { id: name })
        : team.state === 'deleted' || team.state === 'force_local' ? words.connectionText(team.state)
          : words.roleText(team.role) + ' · ' + (team.state === 'revoked' ? revokedFact(vm, team) : extra.fact || words.connectionText(team.state));
      const ids = { teamId: team.team_id };
      let confirm = '';
      if (vm.confirm === 'leave:' + team.team_id) {
        confirm = leaveConfirm(vm, team, name);
      } else if (vm.confirm === 'remove-team:' + team.team_id) {
        confirm = confirmBlock(vm, jt('settings.team.joined.removeConfirm', 'Remove {team} from this PC? Its saved file and key here are deleted. You can only come back with a new invite.', { team: name }),
          'confirm-remove-team', jt('settings.team.joined.removeAction', 'Remove from this PC'), { variant: 'danger', ids, busyKey: 'remove:' + team.team_id });
      } else if (vm.confirm === 'code:' + team.team_id && vm.codeEntry) {
        confirm = vm.codeEntry(vm, team);
      }
      const code = revealHtml(team.team_id);
      const ownKey = words.ownKeyText(team, words.KEY_MARK);
      const hint = ownKey ? words.keyed(ownKey, words.formatFingerprint(team.device_fingerprint)) : escapeHtml(extra.hint || '');
      const keyHtml = hint ? '<p class="team-set-person__hint">' + hint + '</p>' : '';
      return row(heading, fact, joinedRowActions(vm, team, extra), { extraHtml: keyHtml + confirm + (code ? '<div class="team-set-row-wide">' + code + '</div>' : '') });
    }).join('');
    return group('joined', jt('settings.team.joined.heading', 'Teams you have joined'), {
      extra: jt('settings.team.joined.count', '{count} of {max}', { count: vm.teamCount, max: vm.maxTeams }),
      body: '<ul class="team-set-list" data-team-joined>' + rows + '</ul>' + note(vm.errors.joined),
    });
  }

  function reclaimGroup(vm) {
    const confirm = vm.confirm === 'recover'
      ? confirmBlock(vm, jt('settings.team.reclaim.confirm', 'Signs this Jenny in as the owner again and disconnects the owner’s other devices. It is written to the team’s activity log. It works only here, on the PC that runs the server.'),
        'confirm-recover', jt('settings.team.reclaim.confirmAction', 'Reclaim ownership'))
      : '';
    return group('reclaim', jt('settings.team.reclaim.heading', 'Get back in as the owner'), {
      copy: jt('settings.team.reclaim.copy', 'This PC runs the server but this Jenny has lost its place in the team (for example after its saved keys were cleared).'),
      body: fieldRow('teamReclaimRow', jt('settings.team.reclaim.row', 'Reclaim ownership on this PC'),
        jt('settings.team.reclaim.help', 'Only the PC that runs the server can do this.'),
        button(vm, 'recover', jt('settings.team.reclaim.action', 'Reclaim ownership…'), { busyKey: 'confirm-recover' }))
        + confirm + note(vm.errors.reclaim),
    });
  }

  // The one invite or device code on screen, shown once with Copy and when it expires.
  function codeBlock(vm, reveal) {
    if (!reveal) return '';
    const noteText = reveal.kind === 'device'
      ? jt('settings.team.code.deviceNote', 'Shown once. Paste it into Jenny on your other PC within 15 minutes. It adds a device to you, not a new person.')
      : jt('settings.team.code.inviteNote', 'Shown once. Works for one person until {time}. Send it privately: anyone who has it can ask to join, and you still admit them.', { time: words.formatTime(reveal.expiresAt) });
    return '<div class="team-set-code"><code>' + escapeHtml(reveal.code) + '</code>'
      + button(vm, 'copy-code', vm.copied ? jt('common.copied', 'Copied') : jt('settings.team.code.copy', 'Copy'), { variant: 'primary' })
      + (reveal.kind === 'invite' && vm.pair ? vm.pair.pictureButton(vm, reveal) : '') // the Team tab's Invite someone has no picture
      + '<p class="team-set-code__note">' + escapeHtml(noteText) + '</p></div>';
  }

  return { button, group, fold, foldMarkup, foldLast, summaryLine, revealGroup, landOnRestore, keepFocus, submitOnEnter, note, textInput, fieldRow, confirmBlock, row, codeBlock, statusLine, stopConfirm, ownDevicesOf, youGroup, hostGroup, joinGroup, joinedGroup, reclaimGroup, HELD_ACTIONS };
});
