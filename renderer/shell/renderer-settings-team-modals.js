/* Settings > Team (C8–C11): single centered modal coordinator over renderer-team-modal.js.
 * Builds the active step-modal spec (or null) from the current view model, store snapshot,
 * and sub-module descriptors, clears stale confirmations/reveals when their target disappears,
 * and applies accessible title/aria-label attributes to footer action buttons. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./renderer-settings-team-strings'),
      require('./renderer-settings-team-view'),
      require('./renderer-settings-team-gpu'),
      require('./renderer-settings-team-network'),
      require('./renderer-settings-team-lifecycle'),
      require('./renderer-settings-team-models'),
      require('./renderer-settings-team-execution'),
      require('./renderer-settings-team-pairing'),
    );
    return;
  }
  root.rendererSettingsTeamModals = factory(
    root.rendererSettingsTeamStrings,
    root.rendererSettingsTeamView,
    root.rendererSettingsTeamGpu,
    root.rendererSettingsTeamNetwork,
    root.rendererSettingsTeamLifecycle,
    root.rendererSettingsTeamModels,
    root.rendererSettingsTeamExecution,
    root.rendererSettingsTeamPairing,
  );
})(typeof globalThis !== 'undefined' ? globalThis : this, function (words, view, gpu, network, lifecycle, models, projectGroups, pairing) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof module === 'object' && module.exports ? require('../../shared/string-utils') : null)).escapeHtml;
  const teamModal = () => globalThis.rendererTeamModal
    || (typeof module === 'object' && module.exports ? require('../team/renderer-team-modal') : null);
  const NO_LEAVE = new Set(['pending', 'deleted', 'revoked', 'needs_repair']);
  // No removal from the offline window: the row is online again (the ordinary Leave), or has its own Remove.
  const NO_OFFLINE_REMOVAL = new Set(['online', 'deleted', 'revoked', 'needs_repair']);
  // The team this PC's own server holds: it is stopped or deleted from here, never dropped from under itself.
  const hostsIt = (host, teamId) => Boolean(host && host.deployed === true && host.team_id === teamId);

  function escAttr(value) {
    return String(value == null ? '' : value).replace(/["\\\n\r\f]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' ');
  }

  function makeAction(vm, id, label, { variant = 'secondary', busyKey = id, disabled = false, title = '', ariaLabel = '' } = {}) {
    const locked = vm.forceLocal === true && view.HELD_ACTIONS.has(id);
    const tip = locked ? words.forceLocalText() : title;
    return {
      id,
      label,
      variant,
      disabled: Boolean(disabled || locked || (busyKey && vm.isBusy(busyKey))),
      ...(tip ? { title: tip } : {}),
      ...(ariaLabel ? { ariaLabel } : {}),
    };
  }

  function focusAny(ctx, selectors) {
    return () => {
      const root = ctx.body();
      if (!root) return null;
      for (const sel of selectors) {
        const el = sel ? root.querySelector(sel) : null;
        if (el && !el.disabled && typeof el.focus === 'function') {
          if (el.matches && el.matches('.settings-group-heading') && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
          return el;
        }
      }
      return null;
    };
  }

  function helpers(vm, ctx) {
    return {
      action: (id, label, opts) => makeAction(vm, id, label, opts),
      cancel: (busyKey = '') => makeAction(vm, 'cancel', jt('settings.team.cancel', 'Cancel'), { busyKey }),
      close: () => ({ id: 'close', label: jt('common.close', 'Close'), variant: 'secondary' }),
      focusAny: (selectors) => focusAny(ctx, selectors),
      escAttr,
    };
  }

  function actHandler(ctx, expected, ids) {
    return (id) => {
      if (id !== expected) return undefined;
      ctx.act(expected, ids);
      return true;
    };
  }

  // Leave while the host cannot be reached (C1): it cannot be told, so what goes is this PC's copy and key.
  function offlineLeaveSpec(vm, ctx, m, team) {
    const name = words.teamName(team);
    // An owner has nobody to invite them back: a server that is only off would be left without its owner here.
    const owner = team.role === 'owner';
    return {
      key: 'leave-offline:' + team.team_id,
      tone: 'danger',
      title: jt('settings.team.joined.leaveAction', 'Leave {team}', { team: name }),
      summary: owner ? jt('settings.team.joined.offlineLeaveOwner', 'You own {team} and it is offline. Remove it only if its host is gone for good.', { team: name })
        : jt('settings.team.joined.offlineLeave', '{team} is offline, so it cannot be told that you left. If its host is only switched off, wait and leave later.', { team: name }),
      bodyHtml: '<p>' + escapeHtml(owner ? jt('settings.team.joined.offlineRemovalOwner', 'Removing it takes its channels, shared projects and your owner key for it off this PC. If the host comes back, nobody can invite you in again.')
        : jt('settings.team.joined.offlineRemoval', 'Removing it takes its channels, shared projects and your key for it off this PC. You stay on its member list until its owner removes you, and you can only come back with a new invite.')) + '</p>',
      actions: [m.cancel(), m.action('confirm-remove-offline', jt('settings.team.joined.removeAction', 'Remove from this PC'), { variant: 'primary', busyKey: 'leave:' + team.team_id })],
      initialFocus: 'cancel',
      onAction: actHandler(ctx, 'confirm-remove-offline', { teamId: team.team_id }),
      restoreFocus: m.focusAny(['[data-team-action="leave"][data-team-id="' + escAttr(team.team_id) + '"]', '[data-team-action="cancel-request"][data-team-id="' + escAttr(team.team_id) + '"]', '[data-team-joined] button', '#teamGroup-joined']),
    };
  }

  // The two Settings actions that end with a team's record: Cancel request (which offers the offline removal when the
  // host cannot be reached) and that removal. True when `action` was one of them.
  function leaveAction(action, teamId, ctx) {
    if (action !== 'cancel-request' && action !== 'confirm-remove-offline') return false;
    const snap = ctx.data();
    const done = async () => { ctx.setConfirm(''); await ctx.refreshAll(); };
    const key = 'leave:' + teamId;
    if (action === 'cancel-request') {
      let reply = null;
      void ctx.run(key, 'joined', async () => (reply = await ctx.call('leave', { team_id: teamId }))).then((answer) => {
        if (answer) return done();
        // A CMP-TEAM failure is this PC's own: the host never answered. Its refusals carry other codes.
        const error = reply && reply.error;
        if (!error || !String(error.code).startsWith('CMP-TEAM-') || error.reason === 'team_busy') return undefined;
        ctx.setConfirm('unreachable:' + teamId);
        ctx.render();
        return undefined;
      });
      return true;
    }
    const row = snap.teams.find((team) => team.team_id === teamId);
    const asked = ctx.confirm() === key || ctx.confirm() === 'unreachable:' + teamId;
    if (!asked || !row || NO_OFFLINE_REMOVAL.has(row.state) || hostsIt(snap.host, teamId)) { ctx.cancelConfirm(); return true; }
    void ctx.run(key, 'joined', () => ctx.call('removeTeam', { team_id: teamId })).then((answer) => (answer ? done() : undefined));
    return true;
  }

  function leaveSpec(vm, ctx, m, team) {
    if (team.state !== 'online' && !hostsIt(vm.host, team.team_id)) return offlineLeaveSpec(vm, ctx, m, team);
    const name = words.teamName(team);
    const ids = { teamId: team.team_id };
    const run = vm.leaveExport && vm.leaveExport.teamId === team.team_id ? vm.leaveExport : null;
    const running = Boolean(run && (run.phase === 'gathering' || run.phase === 'saving'));
    const offline = team.state !== 'online';
    let said = '';
    if (offline) said = jt('settings.team.leaveExport.offline', '{team} is offline, so its messages cannot be exported now.', { team: name });
    else if (run && run.phase === 'done') said = jt('settings.team.leaveExport.done', 'Exported {count} messages from {total} conversations to {path}.', { count: (run.count || 0).toLocaleString(globalThis.jennyI18n?.tag?.()), total: run.total, path: run.path });
    else if (run && vm.exportLineText) said = vm.exportLineText(run);
    const exportButton = running
      ? view.button(vm, 'leave-export-cancel', jt('settings.team.leaveExport.cancel', 'Cancel the export'), { ids, disabled: run.phase === 'saving' })
      : view.button(vm, 'leave-export', jt('settings.team.leaveExport.action', 'Export my messages first…'), { ids, disabled: offline || vm.exportBusy === true });
    const title = jt('settings.team.joined.leaveAction', 'Leave {team}', { team: name });
    return {
      key: 'leave:' + team.team_id,
      tone: 'danger',
      title,
      summary: jt('settings.team.joined.leaveConfirm', 'Leave {team}? This PC disconnects from it and you lose its channels and shared projects. You can only come back with a new invite.', { team: name }),
      bodyHtml: '<p>' + escapeHtml(jt('settings.team.leaveExport.offer', 'To keep a copy of the messages you can read, export them first.')) + '</p>'
        + view.note(said, running ? ' data-team-export-line' : '')
        + '<div class="team-set-after">' + exportButton + '</div>',
      actions: [m.cancel(), m.action('confirm-leave', title, { variant: 'primary', busyKey: 'leave:' + team.team_id, disabled: running })],
      initialFocus: 'cancel',
      onAction: actHandler(ctx, 'confirm-leave', ids),
      restoreFocus: m.focusAny(['[data-team-action="leave"][data-team-id="' + escAttr(team.team_id) + '"]', '[data-team-joined] button', '#teamGroup-joined']),
    };
  }

  function ownConfirmSpec(vm, ctx, m) {
    const confirm = vm.confirm || '';
    if (confirm === 'stop:status' || confirm === 'stop:ownership') {
      if (!vm.host || vm.host.state !== 'running') return null;
      const where = confirm.slice('stop:'.length);
      const label = jt('settings.team.ownership.stopAction', 'Stop server');
      return {
        key: confirm,
        tone: 'danger',
        title: label,
        summary: jt('settings.team.status.stopConfirm', 'Stop the server? Everyone else in the team is disconnected now. Nothing is deleted: members, projects and history come back when you start it.'),
        actions: [m.cancel(), m.action('confirm-stop', label, { variant: 'primary', busyKey: 'stop' })],
        initialFocus: 'cancel',
        onAction: actHandler(ctx, 'confirm-stop', {}),
        restoreFocus: m.focusAny([where === 'ownership' ? '[data-team-group="ownership"] [data-team-action="stop"]' : '.team-set-status [data-team-action="stop"]', '.team-set-status [data-team-action="start"]']),
      };
    }
    if (confirm.startsWith('decline:')) {
      const memberId = confirm.slice('decline:'.length);
      const found = view.managedMember(vm, (item) => item.state === 'pending' && item.member_id === memberId);
      if (!found) return null;
      const { member, entry } = found;
      const label = jt('settings.team.people.declineAction', 'Decline {name}', { name: member.display_name });
      return {
        key: confirm,
        tone: 'danger',
        title: label,
        summary: jt('settings.team.people.declineConfirm', 'Decline {name}? Their invite is used up; invite them again to let them in.', { name: member.display_name }),
        actions: [m.cancel(), m.action('confirm-decline', label, { variant: 'primary', busyKey: 'decline:' + memberId })],
        initialFocus: 'cancel',
        onAction: actHandler(ctx, 'confirm-decline', { memberId, teamId: entry.team.team_id }),
        restoreFocus: m.focusAny(['[data-team-action="decline"][data-member-id="' + escAttr(memberId) + '"]', '[data-team-people] button', '#teamGroup-people']),
      };
    }
    if (confirm.startsWith('remove:') || confirm.startsWith('owner:')) {
      const isRemove = confirm.startsWith('remove:');
      const memberId = confirm.slice(isRemove ? 'remove:'.length : 'owner:'.length);
      const found = view.managedMember(vm, (item) => item.state === 'active' && item.role !== 'owner' && item.member_id === memberId);
      if (!found) return null;
      const { member, entry } = found;
      const actionId = isRemove ? 'confirm-remove' : 'confirm-owner';
      const label = isRemove
        ? jt('settings.team.people.removeAction', 'Remove {name}', { name: member.display_name })
        : jt('settings.team.people.ownerAction', 'Make {name} the owner', { name: member.display_name });
      const summary = isRemove
        ? jt('settings.team.people.removeConfirm', 'Remove {name} from the team? Their devices are disconnected at once and they lose the team’s channels and shared projects. They can only come back with a new invite.', { name: member.display_name })
        : entry.remote ? jt('settings.team.people.ownerConfirmElsewhere', 'Make {name} the owner? You become a member. Only the owner can invite, admit, remove people and change roles, and only {name} can hand ownership back. The server stays where it runs.', { name: member.display_name })
          : jt('settings.team.people.ownerConfirm', 'Make {name} the owner? You become a member. Only the owner can invite, admit, remove people and change roles, and only {name} can hand ownership back. The server keeps running on this PC.', { name: member.display_name });
      return {
        key: confirm,
        tone: isRemove ? 'danger' : 'default',
        title: label,
        summary,
        actions: [m.cancel(), m.action(actionId, label, { variant: 'primary', busyKey: confirm })],
        initialFocus: 'cancel',
        onAction: actHandler(ctx, actionId, { memberId, teamId: entry.team.team_id }),
        restoreFocus: m.focusAny(['[data-team-action="more"][data-member-id="' + escAttr(memberId) + '"]', '[data-team-people] button', '#teamGroup-people']),
      };
    }
    if (confirm.startsWith('device:')) {
      if (!vm.hosted || vm.hosted.team.state !== 'online') return null;
      const deviceId = confirm.slice('device:'.length);
      const team = vm.hosted.team;
      const own = view.ownDevicesOf(team, vm.hosted.devices);
      const device = own.find((item) => item.device_id === deviceId);
      if (!device) return null;
      const here = device.device_id === team.device_id;
      const summary = own.length <= 1
        ? (team.role === 'owner'
          ? jt('settings.team.devices.lastConfirmOwner', 'This is your only device in this team. You can get back in from this PC with Get back in as the owner.')
          : jt('settings.team.devices.lastConfirm', 'This is your only device in this team. Only the owner can bring you back.'))
        : here
          ? jt('settings.team.devices.hereConfirm', 'This is the PC you are using now. It leaves the team at once; to use the team here again, add it from one of your other devices.')
          : jt('settings.team.devices.otherConfirm', 'This device leaves the team at once. To use the team on it again, add it from one of your other devices.');
      const label = jt('settings.team.devices.removeAction', 'Remove this device');
      return {
        key: confirm,
        tone: 'danger',
        title: label,
        summary,
        actions: [m.cancel(), m.action('confirm-device', label, { variant: 'primary', busyKey: 'device-revoke:' + deviceId })],
        initialFocus: 'cancel',
        onAction: actHandler(ctx, 'confirm-device', { teamId: team.team_id, deviceId }),
        restoreFocus: m.focusAny(['[data-team-action="device-revoke"][data-device-id="' + escAttr(deviceId) + '"]', '[data-team-action="device-revoke"]', '[data-team-action="device-invite"]', '#teamGroup-devices']),
      };
    }
    if (confirm.startsWith('leave:') || confirm.startsWith('unreachable:')) {
      const teamId = confirm.slice(confirm.indexOf(':') + 1);
      const gone = confirm.startsWith('unreachable:'); // a cancel the host never answered: a pending row may be dropped
      const team = (vm.joined || []).find((item) => item.team_id === teamId && !(gone ? NO_OFFLINE_REMOVAL : NO_LEAVE).has(item.state));
      return team ? leaveSpec(vm, ctx, m, team) : null;
    }
    if (confirm.startsWith('remove-team:')) {
      const teamId = confirm.slice('remove-team:'.length);
      const team = (vm.joined || []).find((item) => item.team_id === teamId && item.state === 'needs_repair');
      if (!team) return null;
      const name = words.teamName(team);
      const label = jt('settings.team.joined.removeAction', 'Remove from this PC');
      return {
        key: confirm,
        tone: 'danger',
        title: label,
        summary: jt('settings.team.joined.removeConfirm', 'Remove {team} from this PC? Its saved file and key here are deleted. You can only come back with a new invite.', { team: name }),
        actions: [m.cancel(), m.action('confirm-remove-team', label, { variant: 'primary', busyKey: 'remove:' + teamId })],
        initialFocus: 'cancel',
        onAction: actHandler(ctx, 'confirm-remove-team', { teamId }),
        restoreFocus: m.focusAny(['[data-team-action="remove-team"][data-team-id="' + escAttr(teamId) + '"]', '[data-team-joined] button', '#teamGroup-joined']),
      };
    }
    if (confirm === 'recover') {
      if (!vm.reclaim) return null;
      const label = jt('settings.team.reclaim.confirmAction', 'Reclaim ownership');
      return {
        key: 'recover',
        tone: 'default',
        title: label,
        summary: jt('settings.team.reclaim.confirm', 'Signs this Jenny in as the owner again and disconnects the owner’s other devices. It is written to the team’s activity log. It works only here, on the PC that runs the server.'),
        actions: [m.cancel(), m.action('confirm-recover', label, { variant: 'primary', busyKey: 'confirm-recover' })],
        initialFocus: 'cancel',
        onAction: actHandler(ctx, 'confirm-recover', {}),
        restoreFocus: m.focusAny(['[data-team-action="recover"]', '.team-set-status .btn']),
      };
    }
    return null;
  }

  function revealSpec(vm, ctx, m) {
    const reveal = vm.reveal;
    if (!reveal) return null;
    if (reveal.kind === 'invite') {
      if (!view.managedViews(vm).some((entry) => entry.team.team_id === reveal.teamId)) return null;
      return {
        key: 'reveal:invite',
        title: jt('settings.team.invite.heading', 'Invite someone'),
        bodyHtml: view.codeBlock(vm, reveal) + (vm.pair ? vm.pair.pictureBlock(vm, reveal) : ''),
        actions: [m.close()],
        initialFocus: 'copy',
        onClose: () => { ctx.closeReveal(); },
        restoreFocus: m.focusAny(['[data-team-action="invite-create"][data-team-id="' + escAttr(reveal.teamId) + '"]', '[data-team-action="invite-create"]', '#teamGroup-invite']),
      };
    }
    if (reveal.kind === 'device') {
      const hostedOk = Boolean(vm.hosted && vm.hosted.team.state === 'online' && reveal.teamId === vm.hosted.team.team_id);
      const joinedOk = (vm.joined || []).some((team) => team.team_id === reveal.teamId);
      if (!hostedOk && !joinedOk) return null;
      return {
        key: 'reveal:device',
        title: jt('settings.team.joined.addDevice', 'Add a device'),
        bodyHtml: view.codeBlock(vm, reveal),
        actions: [m.close()],
        initialFocus: 'copy',
        onClose: () => { ctx.closeReveal(); },
        restoreFocus: m.focusAny(['[data-team-action="device-invite"][data-team-id="' + escAttr(reveal.teamId) + '"]', '[data-team-action="device-invite"]']),
      };
    }
    return null;
  }

  function createHost(doc, ctx, handlers) {
    const mod = teamModal();
    if (!mod || typeof mod.createModalHost !== 'function') return null;
    return mod.createModalHost({
      id: 'team-settings-modal',
      doc,
      onClose: () => { ctx.cancelConfirm(); },
      onClick: handlers.onClick,
      onInput: handlers.onInput,
      onChange: handlers.onChange,
      onKeydown: handlers.onKeydown,
    });
  }

  function sync(host, vm, data, ctx) {
    if (!host) return;
    const m = helpers(vm, ctx);
    let spec = lifecycle.modalSpec(vm, data, ctx, m);
    if (!spec && vm.confirm) {
      spec = network.confirmSpec(vm, data, ctx, m)
        || gpu.modalSpec(vm, data, ctx, m)
        || models.modalSpec(vm, data, ctx, m)
        || projectGroups.modalSpec(vm, data, ctx, m)
        || ownConfirmSpec(vm, ctx, m);
      if (!spec) ctx.clearStaleConfirm();
    }
    if (!spec) {
      spec = pairing.modalSpec(vm, data, ctx, m)
        || network.codeModalSpec(vm, data, ctx, m)
        || revealSpec(vm, ctx, m);
      if (!spec && vm.reveal) ctx.clearStaleReveal();
    }
    host.sync(spec);
    const mount = host.mount();
    if (mount && spec && Array.isArray(spec.actions)) {
      for (const item of spec.actions) {
        const btn = mount.querySelector('[data-step-modal-action="' + item.id + '"]');
        if (!btn) continue;
        if (item.title) btn.setAttribute('title', item.title); else btn.removeAttribute('title');
        if (item.ariaLabel) btn.setAttribute('aria-label', item.ariaLabel); else btn.removeAttribute('aria-label');
      }
    }
  }

  return { createHost, sync, leaveAction };
});
