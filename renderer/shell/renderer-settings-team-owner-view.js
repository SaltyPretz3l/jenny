/* Settings > Team, the hosted team's groups (row 123, slice 1g-1): Team name,
 * Invite someone, People, Your devices, Activity, and Ownership and shutdown.
 * Owner-only parts render only when the team snapshot says `role: 'owner'`;
 * a member of a team hosted here sees the roster read-only and their own
 * devices. Pure: the view model in, an HTML string out. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-settings-team-strings'), require('./renderer-settings-team-view'));
    return;
  }
  root.rendererSettingsTeamOwnerView = factory(root.rendererSettingsTeamStrings, root.rendererSettingsTeamView);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, view) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const { button, group, note, textInput, fieldRow, row, ownDevicesOf } = view;
  const TTL_OPTIONS = [3_600_000, 86_400_000, 604_800_000];
  const ACTIVITY_PREVIEW = 5;
  const MAX_DEVICES = 3;

  function inv() { return globalThis.inventory || {}; }
  function segmented() { return inv().segmentedControl || globalThis.inventorySegmentedControl; }

  function roleOptions() {
    return [{ value: 'member', label: words.roleText('member') }, { value: 'read_only', label: words.roleText('read_only') }];
  }

  function teamNameRow(vm, hosted) {
    const ids = { teamId: hosted.team.team_id };
    const id = groupId('teamTeamName', hosted);
    const key = hosted.remote ? 'rename:' + hosted.team.team_id : 'rename';
    return view.fieldRow(groupId('teamTeamNameRow', hosted), jt('settings.team.host.name', 'Team name'), jt('settings.team.host.nameHelp', 'Members see this name.'),
      '<div class="team-set-inline">' + textInput(id, vm.drafts[key] ?? hosted.team.team_name, jt('settings.team.host.name', 'Team name'))
      + button(vm, 'rename', jt('settings.team.rename.save', 'Save'), { ids, busyKey: key }) + '</div>', id) + note(vm.errors[key]);
  }

  // A team owned here whose server runs elsewhere gets the same groups, named after it, with its own error places.
  const groupId = (id, hosted) => (hosted.remote ? id + '-' + hosted.team.team_id : id);
  const errorAt = (vm, id, hosted) => vm.errors[hosted.remote ? id + ':' + hosted.team.team_id : id];
  const named = (hosted) => ({ team: words.teamName(hosted.team) });
  const teamIds = (hosted, ids = {}) => (hosted.remote ? { ...ids, teamId: hosted.team.team_id } : ids);

  function inviteGroup(vm, hosted) {
    const ttlLabels = {
      3600000: jt('settings.team.invite.hour', 'Expires in 1 hour'),
      86400000: jt('settings.team.invite.day', 'Expires in 1 day'),
      604800000: jt('settings.team.invite.week', 'Expires in 7 days'),
    };
    // Row 218: the role first, alone, for both ways; then one row for someone on this network (a code) and one for someone elsewhere.
    const role = '<div class="team-set-inline">'
      + segmented()({ id: groupId('teamInviteRole', hosted), ariaLabel: jt('settings.team.invite.role', 'Role for the new person'), value: vm.drafts.inviteRole, options: roleOptions() }) + '</div>';
    const elsewhere = view.fieldRow(groupId('teamElsewhereRow', hosted), jt('settings.team.invite.elsewhere', 'Someone elsewhere'),
      [jt('settings.team.invite.elsewhereHelp', 'Send an invite as text or as a picture.'), hosted.remote ? '' : vm.inviteLine].filter(Boolean).join(' '),
      '<div class="team-set-inline">' + inv().selectField({ id: groupId('teamInviteExpiry', hosted), ariaLabel: jt('settings.team.invite.expiry', 'When the invite expires'), value: String(vm.drafts.inviteTtl),
        options: TTL_OPTIONS.map((ms) => ({ value: String(ms), label: ttlLabels[ms] })) })
      + button(vm, 'invite-create', jt('settings.team.invite.create', 'Create invite'), { variant: 'primary', ids: teamIds(hosted) }) + '</div>');
    const invites = (hosted.invites || []).filter((invite) => invite.kind === 'new_member');
    const list = invites.length
      ? '<ul class="team-set-list team-set-list--follow">' + invites.map((invite) => row(
        invite.role === 'read_only' ? jt('settings.team.invite.readOnlyInvite', 'Read-only invite') : jt('settings.team.invite.memberInvite', 'Member invite'),
        jt('settings.team.invite.unused', 'not used · expires {time}', { time: words.formatTime(invite.expires_at) }),
        button(vm, 'invite-revoke', jt('settings.team.invite.revoke', 'Revoke'), { ids: teamIds(hosted, { inviteId: invite.invite_id }), busyKey: 'invite-revoke:' + invite.invite_id }),
      )).join('') + '</ul>'
      : '';
    const heading = hosted.remote ? jt('settings.team.invite.headingFor', 'Invite someone to {team}', named(hosted)) : jt('settings.team.invite.heading', 'Invite someone');
    return group(groupId('invite', hosted), heading, {
      copy: jt('settings.team.invite.copy', 'Each way lets one person ask to join. Nobody gets in until you admit them.'),
      body: role + (hosted.remote ? '' : vm.pair.pairRows(vm, hosted.team)) + elsewhere + list + note(errorAt(vm, 'invite', hosted)),
    });
  }

  function lastSeen(devices) {
    const latest = Math.max(0, ...(devices || []).map((device) => Number(device.last_seen_at) || 0));
    return latest ? jt('settings.team.people.lastSeen', 'last seen {time}', { time: words.formatTime(latest) }) : '';
  }

  function pendingRow(vm, member, teamId) {
    const device = (member.devices || [])[0] || {};
    const fact = words.keyed(jt('settings.team.people.pendingFact', 'wants to join as {role} · {label} · {key}', {
      role: words.roleText(member.role), label: device.label || '', key: words.KEY_MARK }), words.keyOf(device.fingerprint));
    const ids = { memberId: member.member_id, teamId };
    return row(member.display_name, '',
      button(vm, 'admit', jt('settings.team.people.admit', 'Admit'), { variant: 'primary', ids, busyKey: 'admit:' + member.member_id })
      + button(vm, 'decline', jt('settings.team.people.decline', 'Decline'), { ids, busyKey: 'decline:' + member.member_id }),
      { factHtml: fact, extraHtml: '<p class="team-set-person__hint">' + escapeHtml(words.admitHint(member.display_name, device.fingerprint)) + '</p>' });
  }

  function memberRow(vm, hosted, member) {
    const you = member.member_id === hosted.team.member_id;
    const name = you ? jt('settings.team.people.you', '{name} (you)', { name: member.display_name }) : member.display_name;
    const fact = [words.deviceCount((member.devices || []).length), lastSeen(member.devices)].filter(Boolean).join(' · ');
    if (!hosted.owner) return row(name, words.roleText(member.role), '');
    if (member.role === 'owner') return row(name, fact, '<span class="team-set-person__fact">' + escapeHtml(words.roleText('owner')) + '</span>');
    const ids = teamIds(hosted, { memberId: member.member_id });
    const moreLabel = jt('settings.team.people.more', 'More for {name}', { name: member.display_name });
    const acts = inv().selectField({ id: 'teamRole-' + member.member_id, ariaLabel: jt('settings.team.people.role', 'Role for {name}', { name: member.display_name }),
      value: member.role, options: roleOptions(), dataset: { 'member-id': member.member_id, ...(hosted.remote ? { 'team-id': hosted.team.team_id } : {}) }, disabled: vm.isBusy('role:' + member.member_id) })
      + button(vm, 'more', '⋯', { variant: 'ghost', ids, ariaLabel: moreLabel, title: moreLabel, busyKey: 'more:' + member.member_id });
    return row(name, fact, acts);
  }

  function peopleGroup(vm, hosted) {
    const members = hosted.roster || [];
    const pending = hosted.owner ? members.filter((member) => member.state === 'pending') : [];
    const active = members.filter((member) => member.state === 'active')
      .sort((a, b) => (b.member_id === hosted.team.member_id) - (a.member_id === hosted.team.member_id));
    const extra = jt('settings.team.people.count', '{count} of {max}', { count: members.length, max: vm.maxMembers })
      + (pending.length ? ' · ' + jt('settings.team.people.waiting', '{count} waiting', { count: pending.length }) : '');
    const solo = active.length <= 1 && !pending.length && hosted.owner;
    const heading = hosted.remote ? jt('settings.team.people.headingFor', 'People in {team}', named(hosted)) : jt('settings.team.people.heading', 'People');
    return group(groupId('people', hosted), heading, {
      extra: hosted.roster ? extra : '',
      copy: solo ? jt('settings.team.people.solo', 'Only you so far. Create an invite to bring someone in.') : '',
      body: '<ul class="team-set-list" data-team-people>' + pending.map((member) => pendingRow(vm, member, teamIds(hosted).teamId)).join('')
        + active.map((member) => memberRow(vm, hosted, member)).join('') + '</ul>' + note(errorAt(vm, 'people', hosted)),
    });
  }

  // The member row's "More" menu; `ask(kind)` opens the confirm (`owner` or `remove`).
  function openMore(anchor, member, ask) {
    const menu = inv().contextMenu || globalThis.inventoryContextMenu;
    if (!menu || typeof menu.show !== 'function') return;
    menu.show({ anchorEl: anchor, rootEl: anchor, ariaLabel: jt('settings.team.people.more', 'More for {name}', { name: member.display_name }),
      items: [
        { label: jt('settings.team.people.makeOwner', 'Make {name} the owner…', { name: member.display_name }), action: () => ask('owner') },
        { label: jt('settings.team.people.remove', 'Remove from team…'), danger: true, action: () => ask('remove') },
      ] });
  }

  function devicesGroup(vm, team, devices) {
    const own = ownDevicesOf(team, devices);
    const rows = own.map((device) => {
      const here = device.device_id === team.device_id;
      const fact = here ? jt('settings.team.devices.here', 'this PC') : lastSeen([device]);
      const ids = { teamId: team.team_id, deviceId: device.device_id };
      return row(device.label, fact, button(vm, 'device-revoke', jt('settings.team.devices.remove', 'Remove'), { ids, busyKey: 'device-revoke:' + device.device_id }));
    }).join('');
    const add = '<div class="team-set-after">' + button(vm, 'device-invite', jt('settings.team.devices.add', 'Add another device'), { ids: { teamId: team.team_id }, busyKey: 'device-invite:' + team.team_id }) + '</div>';
    return group('devices', jt('settings.team.devices.heading', 'Your devices'), {
      copy: jt('settings.team.devices.copy', 'Up to three PCs can be you in this team.'),
      body: '<ul class="team-set-list" data-team-devices>' + rows + '</ul>' + add + note(vm.errors.devices),
    });
  }

  function activityList(entries, nameOf) {
    return entries.map((entry) => '<li><time>' + escapeHtml(words.formatTime(entry.at)) + '</time>'
      + escapeHtml(words.activityText(entry, nameOf)) + '</li>').join('');
  }

  function activityGroup(vm, hosted) {
    const nameOf = (id) => {
      if (!id) return '';
      if (id === hosted.team.member_id) return jt('settings.team.activity.you', 'You');
      return (hosted.roster || []).find((member) => member.member_id === id)?.display_name || '';
    };
    const all = vm.activity.expanded && (vm.activity.teamId ? vm.activity.teamId === hosted.team.team_id : !hosted.remote);
    const entries = all ? vm.activity.pages : (hosted.audit || []).slice(-ACTIVITY_PREVIEW).reverse();
    const list = entries.length
      ? '<ul class="team-set-log" data-team-activity>' + activityList(entries, nameOf) + '</ul>'
      : inv().emptyNote({ text: jt('settings.team.activity.empty', 'Nothing has happened yet.') });
    const opts = { variant: 'ghost', busyKey: 'activity', ids: teamIds(hosted) };
    const more = all
      ? (vm.activity.nextCursor !== null ? button(vm, 'activity-more', jt('settings.team.activity.more', 'Show more'), opts) : '')
        + button(vm, 'activity-less', jt('settings.team.activity.less', 'Show less'), opts)
      : button(vm, 'activity-all', jt('settings.team.activity.all', 'Show all activity'), opts);
    const heading = hosted.remote ? jt('settings.team.activity.headingFor', 'Activity in {team}', named(hosted)) : jt('settings.team.activity.heading', 'Activity');
    return group(groupId('activity', hosted), heading, {
      body: list + '<div class="team-set-after">' + more + '</div>' + note(errorAt(vm, 'activity', hosted)),
    });
  }

  function ownershipGroup(vm) {
    return group('ownership', jt('settings.team.ownership.heading', 'Ownership and shutdown'), {
      body: fieldRow('teamHandOverRow', jt('settings.team.ownership.handOver', 'Hand over ownership'),
        jt('settings.team.ownership.handOverHelp', 'Pick a member in People, then “Make … the owner”. You stay as a member.'),
        inv().actionButton({ label: jt('settings.team.ownership.handOverJump', 'Go to People'), variant: 'secondary', size: 'sm', dataset: { 'team-jump': 'people' } }))
        + fieldRow('teamStopRow', jt('settings.team.ownership.stop', 'Stop the server'),
          jt('settings.team.ownership.stopHelp', 'Everyone is disconnected. Members, projects and history stay on this PC and come back when you start it.'),
          button(vm, 'stop', jt('settings.team.ownership.stopAction', 'Stop server'))) + (vm.exportRowHtml || ''),
    });
  }

  // The facts of the summary line under the server status (row 168), each with the group it jumps to; one that cannot be
  // told is left out. `has` says which groups the page drew: `network` (the Network group), `share` (Share this PC's GPU).
  function summaryFacts(vm, hosted, data, has) {
    const facts = [];
    if (hosted.roster) {
      const waiting = hosted.roster.filter((member) => member.state === 'pending').length;
      facts.push({ id: 'people', label: jt('settings.team.summary.people', 'People'),
        value: jt('settings.team.people.count', '{count} of {max}', { count: hosted.roster.length, max: vm.maxMembers })
          + (waiting ? ' · ' + jt('settings.team.people.waiting', '{count} waiting', { count: waiting }) : '') });
    }
    if (has.network && vm.host) {
      facts.push({ id: 'network', label: jt('settings.team.summary.joining', 'Joining'),
        value: vm.host.internet ? jt('settings.team.summary.overInternet', 'Over the internet') : jt('settings.team.summary.networkOnly', 'This network only') });
    }
    if (has.share) {
      const mine = data.sharing && (data.teams || []).find((team) => team.team_id === data.sharing.team_id);
      facts.push({ id: 'share', label: jt('settings.team.summary.gpu', 'This PC’s GPU'),
        value: mine && mine.role !== 'read_only' ? jt('settings.team.summary.shared', 'Shared') : jt('settings.team.summary.notShared', 'Not shared') });
    }
    if (hosted.devices) {
      facts.push({ id: 'devices', label: jt('settings.team.summary.devices', 'Your devices'),
        value: jt('settings.team.people.count', '{count} of {max}', { count: ownDevicesOf(hosted.team, hosted.devices).length, max: MAX_DEVICES }) });
    }
    return facts;
  }

  // The hosted team's groups in page order, up to Activity; Join and Ownership are placed by the page.
  // `gpuHtml` (slice 4e: Share this PC's GPU, Team GPUs, GPU use) goes after Your devices, before Activity.
  // `fold(id, html)` (row 168) wraps Activity on the connected owner's page.
  function hostedGroups(vm, hosted, gpuHtml = '', fold = (id, html) => html) {
    let html = '';
    if (hosted.owner) html += teamNameRow(vm, hosted) + inviteGroup(vm, hosted);
    html += peopleGroup(vm, hosted);
    if (hosted.team.state === 'online') html += devicesGroup(vm, hosted.team, hosted.devices);
    html += gpuHtml;
    if (hosted.owner) html += fold('activity', activityGroup(vm, hosted));
    return html;
  }

  // The owner's groups for each team run elsewhere (C3): its name, invite, people and activity, no server control.
  function remoteGroups(vm, fold) {
    return (vm.remoteOwned || []).map((hosted) => group(groupId('name', hosted), words.teamName(hosted.team), { body: teamNameRow(vm, hosted) })
      + inviteGroup(vm, hosted) + peopleGroup(vm, hosted) + fold(groupId('activity', hosted), activityGroup(vm, hosted))).join('');
  }

  // `pendingRow` is shared with the Team tab's "Wants to join" (slice 1g-2).
  return { openMore, remoteGroups, hostedGroups, ownershipGroup, pendingRow, summaryFacts };
});
